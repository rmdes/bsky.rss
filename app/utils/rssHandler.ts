import {Jimp} from '../../shared/feedSource/jimp.ts';
import {MIN_SHARP_WIDTH, toCardJpeg} from '../../shared/feedSource/cardImage.ts';
import axios from 'axios';
import type {QueueHandler} from './queueHandler.ts';
import type {DbHandler} from './dbHandler.ts';
import og from 'open-graph-scraper';
import {decode} from 'html-entities';
import {
  createFeedSource,
  linkForLog,
  MissingItemFieldError,
} from '../../shared/feedSource/index.ts';
import type {FeedSource, NormalizedItem} from '../../shared/feedSource/index.ts';
import {
  extractMarkdownLinks,
  finalizeMarkdownLinks,
} from '../../shared/feedSource/markdownLinks.ts';
import {
  absolutizeImageUrl,
  isYouTubeUrl,
  youtubeThumbnail,
} from '../../shared/feedSource/imageUrl.ts';
import type {Logger} from '../../shared/logging/index.ts';
import {retryOnce} from '../../shared/http/retryOnce.ts';

// fetchOpenGraph is injectable only so tests can stand in for it: open-graph-scraper >= 6.13
// refuses non-public hosts, so a local test server can no longer serve it a page.
// fetchYouTubeOembed is injectable for the same reason: tests must not reach youtube.com.
export function createRssHandler(
  queue: QueueHandler,
  db: DbHandler,
  logger: Logger,
  fetchOpenGraph: typeof og = og,
  fetchYouTubeOembed: typeof fetch = fetch,
) {
  let reader: FeedSource | null = null;
  let lastDate: string = '';
  // Tracks the newest date seen *within the batch currently being processed*, committed
  // into lastDate only once the whole batch finishes (see onItems below). Advancing
  // lastDate per-item instead would drop every item but the first in a newest-first
  // feed: after queueing item 1 (the newest), lastDate would already be past item 2's
  // date, so item 2 would fail the staleness guard and be silently dropped forever -
  // not merely delayed, since lastDate never rewinds.
  let batchMax: string = '';

  let config: Config = {
    string: '',
    publishEmbed: false,
    languages: ['en'],
    truncate: true,
    runInterval: 60,
    publishDate: false,
    dateField: '',
    imageField: '',
    ogUserAgent: 'bsky.rss/1.0 (Open Graph Scraper)',
    descriptionClearHTML: true,
    forceDescriptionEmbed: false,
    removeDuplicate: false,
    titleClearHTML: false,
    adaptiveSpacing: false,
    spacingWindow: 600,
    minSpacing: 1,
    maxSpacing: 60,
  };

  async function start() {
    if (!reader) throw new Error('Reader not initialized.');

    reader.start({
      onItems: () => {
        if (batchMax && (!lastDate || new Date(batchMax) > new Date(lastDate))) {
          lastDate = batchMax;
        }
        batchMax = '';
      },
      onItem: handleItem,
      onError: err => {
        logger.summary(
          'FETCH',
          `Feed error: ${err.message}${err.cause ? ` (${String(err.cause)})` : ''}`,
        );
      },
    });
  }

  async function handleItem(item: NormalizedItem): Promise<void> {
    // dateField historically pointed at an arbitrary raw feedme tag name (feedme kept
    // every tag from the source feed as a flat property). NormalizedItem no longer
    // carries arbitrary per-feed fields - only its own fixed shape - so dateField now
    // only resolves against NormalizedItem's own field names. All 59 live bot configs
    // leave dateField empty today, so this has no real-world effect; kept for config
    // compatibility per the migration spec's Non-goals, not redesigned.
    const useDate = config.dateField
      ? (item as unknown as Record<string, string | undefined>)[config.dateField]
      : item.date;
    if (!useDate) {
      logger.debug('RSS', 'No date provided by RSS reader for post.');
      return;
    }
    // Before any Open Graph/image/oEmbed fetch: a stale item is dropped either way.
    if (new Date(useDate) <= new Date(lastDate)) return;

    let parsed: ParseResult;
    try {
      parsed = parseString(config.string, item, config.truncate === true);
    } catch (error) {
      if (!(error instanceof MissingItemFieldError)) throw error;
      // Can never be posted as-is: count it as handled (lastDate moves past it once the batch
      // ends, like a queued item), so the next poll drops it as stale instead of failing again.
      logger.summary('FETCH', `Skipping item without a ${error.field}: ${linkForLog(item.link)}`);
      if (!batchMax || new Date(useDate) > new Date(batchMax)) batchMax = useDate;
      return;
    }
    let embed: Embed | undefined = undefined;
    let title: string | undefined = undefined;

    if (config.publishEmbed) {
      if (!item.link) throw new Error('No link provided from RSS reader to fetch Open Graph data.');
      const url = item.link;

      if (config.removeDuplicate) {
        if (await db.valueExists(url)) return;
        else await db.writeValue(url);
      }

      const feedImage = item.imageUrl ? await downloadImage(item.imageUrl) : undefined;
      let image: Buffer | undefined = feedImage?.data;
      let description: string | undefined = undefined;
      let imageAlt: string | undefined = undefined;

      if (image === undefined && item.imageUrl) {
        logger.debug('FETCH', `Error fetching image for ${item.title} (${item.imageUrl})`);
      }

      if (config.forceDescriptionEmbed) {
        description = item.description ? item.description : item.content ? item.content : undefined;

        if (description && config.descriptionClearHTML) {
          description = removeHTMLTags(description);
        }
      }

      if (config.embedType === 'image' && config.imageAlt) {
        imageAlt = parseString(config.imageAlt, item, false).text;
      }

      const defaultUserAgent =
        'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';
      const userAgent = config.ogUserAgent || defaultUserAgent;

      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const openGraphData: any = await fetchOpenGraph({
        url,
        timeout: 10, // seconds: open-graph-scraper multiplies this by 1000
        fetchOptions: {
          headers: {
            'user-agent': userAgent,
            accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
            'accept-language': 'en-US,en;q=0.9',
          },
        },
      })
        // pageUrl: the page actually fetched, after redirects (open-graph-scraper follows them
        // hop by hop, so response.url is the last one); a relative og:image belongs to it.
        .then(res =>
          res.error
            ? {error: true}
            : {...res.result, pageUrl: (res.response as {url?: string} | undefined)?.url},
        )
        .catch(() => ({
          error: true,
        }));

      if (!openGraphData.error) {
        if (image === undefined && openGraphData.ogImage) {
          const imageUrl = absolutizeImageUrl(
            openGraphData.ogImage[0]?.url,
            openGraphData.pageUrl || url,
          );

          if (imageUrl !== undefined) {
            image = await fetchImage(imageUrl);

            if (image === undefined) {
              logger.debug('FETCH', `Error fetching image for ${item.title} (${imageUrl})`);
            }
          }

          if (description === undefined) {
            description = openGraphData.ogDescription
              ? openGraphData.ogDescription
              : item.description
                ? item.description
                : item.content
                  ? item.content
                  : undefined;
          }
        } else if (feedImage && feedImage.width < MIN_SHARP_WIDTH && openGraphData.ogImage) {
          // A small feed image: the page's og:image may be a sharper version of it.
          const ogImageUrl = absolutizeImageUrl(
            openGraphData.ogImage[0]?.url,
            openGraphData.pageUrl || url,
          );
          const ogImage =
            ogImageUrl && ogImageUrl !== item.imageUrl
              ? await downloadImage(ogImageUrl)
              : undefined;
          if (ogImage && ogImage.width > feedImage.width) {
            image = ogImage.data;
            logger.verbose(
              'FETCH',
              `Card image ${ogImage.width}px from og:image (${new URL(ogImageUrl!).hostname}) instead of ${feedImage.width}px feed image`,
            );
          }
        }

        if (description !== undefined && config.descriptionClearHTML) {
          description = removeHTMLTags(description);
        }

        let uri = openGraphData.ogUrl ? fixMalformedUrl(openGraphData.ogUrl) : url;

        if (openGraphData.ogUrl) {
          const regexURL = new RegExp(
            '^(h|H)(t|T)(t|T)(p|P)(s|S)?:\\/\\/[-a-zA-Z0-9@:%._\\+~#=]{1,256}\\.[a-zA-Z0-9()]{1,6}\\b([-a-zA-Z0-9()@:%_\\+.~#?&//=]*)',
          );

          if (!regexURL.test(uri)) uri = url;
        }

        if (!uri || (!openGraphData.ogTitle && !item.title)) {
          embed = undefined;
        } else {
          embed = {
            uri: uri,
            title: openGraphData.ogTitle ? openGraphData.ogTitle : (item.title ?? ''),
            description: description,
            image: image,
            imageAlt: imageAlt,
            type: config.embedType,
          };
        }
      } else {
        logger.debug('FETCH', `Error fetching Open Graph data for ${item.title} (${url})`);

        description = item.description || item.content;
        if (description && config.descriptionClearHTML) {
          description = removeHTMLTags(description);
        }

        embed = {
          uri: url,
          title: item.title ?? '',
          description: description,
          image: image,
          imageAlt: imageAlt,
          type: config.embedType,
        };
      }

      // YouTube shows scrapers a consent page (no og:image); its oEmbed endpoint has the thumbnail.
      if (embed && embed.image === undefined && isYouTubeUrl(url)) {
        const thumbnail = await youtubeThumbnail(url, {
          userAgent,
          timeoutMs: 10000,
          fetchFn: fetchYouTubeOembed,
          onFailure: reason =>
            logger.debug('FETCH', `No YouTube thumbnail for ${item.title} (${url}): ${reason}`),
        });
        if (thumbnail) {
          embed.image = await fetchImage(thumbnail);
          if (!embed.image) {
            logger.debug('FETCH', `Error fetching image for ${item.title} (${thumbnail})`);
          }
        }
      }
    }

    title = item.title ?? '';

    if (title && config.titleClearHTML) {
      title = decodeHTML(removeHTMLTags(title));
    }

    await queue.writeQueue({
      content: parsed.text,
      title: title,
      embed: config.publishEmbed ? embed : undefined,
      languages: config.languages ? config.languages : undefined,
      date: useDate,
      facets: parsed.facets,
    });

    // Track the newest queued date in this batch; committed into lastDate once the whole
    // batch finishes (onItems, above) - not here, and not re-read from db.readLast():
    // last.txt only advances on a successful *publish*, so a slow queue drain would let
    // the poller re-queue items that are already waiting in the queue.
    if (!batchMax || new Date(useDate) > new Date(batchMax)) batchMax = useDate;
  }

  async function init({fetch_interval, fetch_url}: {fetch_interval: number; fetch_url: URL}) {
    config = await db.initConfig();
    if (!config.string) throw new Error('No string provided.');

    lastDate = await db.readLast();
    reader = createFeedSource(fetch_url, fetch_interval, {
      imageField: config.imageField,
      mappedValues: config.mappedValues,
    });
    return reader;
  }

  async function launch() {
    return reader;
  }

  function parseString(string: string, item: NormalizedItem, truncate: boolean) {
    const result: ParseResult = {
      text: '',
      facets: [],
    };

    function resolveToken(token: string): string | undefined {
      if (token === '$title') {
        if (!item.title) throw new MissingItemFieldError('title');
        return config.titleClearHTML ? decodeHTML(removeHTMLTags(item.title)) : item.title;
      }
      if (token === '$link') {
        if (!item.link) throw new MissingItemFieldError('link');
        return item.link;
      }
      if (token === '$description') {
        let description = item.description ? item.description : item.content;
        if (config.descriptionClearHTML && description) description = removeHTMLTags(description);
        return description;
      }
      if (token === '$georss') {
        // '' rather than undefined, matching the bare-substitution path below: an
        // undefined return leaves the literal "$georss" text behind when this token is used
        // as bracket DISPLAY text (resolve(token) ?? token) instead of vanishing like the
        // ungeotagged bare-$georss case does. An empty string still fails the URL-side
        // http(s):// check, so url-side usage ([Map]($georss)) keeps degrading correctly.
        return item.geo
          ? `https://www.openstreetmap.org/?mlat=${item.geo.lat}&mlon=${item.geo.lng}`
          : '';
      }
      const key = token.slice(1);
      return Object.hasOwn(item.mappedValues, key) ? item.mappedValues[key] : undefined;
    }

    const extracted = extractMarkdownLinks(string, resolveToken);
    let parsedString = extracted.text;
    const templateForPresenceChecks = extracted.text;

    // Runs before $title/$link/$description/$georss (which all splice arbitrary
    // feed-supplied content into parsedString) and guards against `templateForPresenceChecks`
    // (the marker-bearing carrier text from extractMarkdownLinks, not the original raw
    // template but not yet feed-content-spliced either) - otherwise feed content that
    // happens to literally contain a "$key"-shaped substring (e.g. a
    // $description value containing "$author") could get mistaken for a real
    // mappedValues placeholder and substituted, corrupting the feed content and
    // potentially leaving the operator's real placeholder elsewhere in the
    // template unsubstituted. Bracket-consumed placeholders were already replaced with
    // opaque markers in extractMarkdownLinks, so this text can never contain a literal
    // "$title"-shaped substring from resolved feed content sitting inside a bracket span.
    for (const [key, value] of Object.entries(item.mappedValues).sort(
      (a, b) => b[0].length - a[0].length,
    )) {
      const placeholder = `$${key}`;
      if (templateForPresenceChecks.includes(placeholder)) {
        parsedString = parsedString.replace(placeholder, value);
      }
    }

    if (templateForPresenceChecks.includes('$title')) {
      if (!item.title) throw new MissingItemFieldError('title');

      if (config.titleClearHTML) {
        parsedString = parsedString.replace('$title', decodeHTML(removeHTMLTags(item.title)));
      } else {
        parsedString = parsedString.replace('$title', item.title);
      }
    }

    if (templateForPresenceChecks.includes('$link')) {
      if (!item.link) throw new MissingItemFieldError('link');
      parsedString = parsedString.replace('$link', item.link);
    }

    let description = item.description ? item.description : item.content;

    if (templateForPresenceChecks.includes('$description')) {
      if (config.descriptionClearHTML && description) description = removeHTMLTags(description);
      parsedString = parsedString.replace('$description', description ?? '');
    }

    if (templateForPresenceChecks.includes('$georss')) {
      const coords = item.geo
        ? `https://www.openstreetmap.org/?mlat=${item.geo.lat}&mlon=${item.geo.lng}`
        : '';
      parsedString = parsedString.replace('$georss', coords);
    }

    const finalized = finalizeMarkdownLinks(parsedString, extracted.pending);
    parsedString = finalized.text;
    result.facets = finalized.facets;

    if (parsedString.length > 300 && truncate) {
      // Measure the byte length of the KEPT text only, before '...' is appended - measuring
      // after appending it would let a facet whose byteEnd lands in the ellipsis's own 3
      // bytes survive, covering part of "..." as if it were still clickable link text.
      const kept = parsedString.slice(0, 277);
      const keptByteLength = Buffer.byteLength(kept, 'utf8');
      result.facets = result.facets.filter(facet => facet.byteEnd <= keptByteLength);
      parsedString = kept + '...';
    }
    result.text = parsedString;
    return result;
  }

  async function fetchImage(imageUrl: string): Promise<Buffer | undefined> {
    return (await downloadImage(imageUrl))?.data;
  }

  // The card JPEG and the width the image decoded at, before any resize.
  async function downloadImage(
    imageUrl: string,
  ): Promise<{data: Buffer; width: number} | undefined> {
    let image: {data: Buffer; width: number} | undefined = undefined;

    try {
      // Only the download is retried: a decode failure would fail the same way twice.
      const fetchBuffer = await retryOnce(() =>
        axios.get(imageUrl, {
          headers: {
            'User-Agent': config.ogUserAgent,
          },
          responseType: 'arraybuffer',
          timeout: 10_000, // ms; axios has no timeout by default, so a stalled server hung the item
        }),
      );
      image = await resizeImageToBuffer(fetchBuffer.data);
    } catch (error) {
      // Image fetch/resize failures are non-fatal; caller falls back to no image
      logger.debug(
        'FETCH',
        `Failed to fetch/resize image from ${imageUrl}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }

    return image;
  }

  return {
    start,
    init,
    launch,
    parseString,
  };
}

export type RssHandler = ReturnType<typeof createRssHandler>;

function removeHTMLTags(htmlString: string) {
  return htmlString
    ?.replace(/<\/?[^>]+(>|$)/g, ' ')
    .replaceAll('&nbsp;', ' ')
    .trim()
    .replace(/  +/g, ' ');
}

function decodeHTML(htmlString: string) {
  // From my tests, some HTML strings needs to be double-decoded.
  // Ex.: &amp;#233; -> &#233; -> é
  return decode(decode(htmlString));
}

function fixMalformedUrl(urlString: string): string {
  // Fix malformed protocols like "https//" or "http//" (missing colon)
  // These get treated as relative URLs and cause concatenation bugs
  return urlString.replace(/^https\/\//i, 'https://').replace(/^http\/\//i, 'http://');
}

async function resizeImageToBuffer(bufferData: Buffer) {
  const image = await Jimp.read(bufferData);
  const width = image.bitmap.width;
  return {data: await toCardJpeg(image), width};
}
