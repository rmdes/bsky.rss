import {Jimp} from '../shared/feedSource/jimp.ts';
import {MIN_SHARP_WIDTH, toCardJpeg} from '../shared/feedSource/cardImage.ts';
import axios from 'axios';
import http from 'node:http';
import https from 'node:https';
import og from 'open-graph-scraper';
import {decode} from 'html-entities';
import {BotStore} from './botStore.ts';
import {computeDedupeKey} from './dedupeKey.ts';
import {SharedLimiters} from './sharedLimiters.ts';
import {BotOperations, classifyFeedFailure} from './botOperations.ts';
import {Logger, formatDebugError} from '../shared/logging/logger.ts';
import {retryOnce} from '../shared/http/retryOnce.ts';
import {createFeedSource, linkForLog, MissingItemFieldError} from '../shared/feedSource/index.ts';
import type {FeedSource, NormalizedItem} from '../shared/feedSource/index.ts';
import type {FetchFeedBody} from '../shared/feedSource/types.ts';
import {absolutizeImageUrl, isYouTubeUrl, youtubeThumbnail} from '../shared/feedSource/imageUrl.ts';
import {fetchServiceCard, type ServiceCard} from './cardService.ts';
import {
  extractMarkdownLinks,
  finalizeMarkdownLinks,
  type MarkdownFacet,
} from '../shared/feedSource/markdownLinks.ts';

// HTTP agent pools to limit concurrent connections
const httpAgent = new http.Agent({
  maxSockets: 50,
  maxFreeSockets: 10,
  timeout: 60000,
});

const httpsAgent = new https.Agent({
  maxSockets: 50,
  maxFreeSockets: 10,
  timeout: 60000,
});

export interface FeedReaderConfig {
  string: string;
  publishEmbed?: boolean;
  embedType?: string;
  languages?: string[];
  truncate?: boolean;
  dateField?: string;
  imageField?: string;
  mappedValues?: Array<{key: string; value: string}>;
  imageAlt?: string;
  ogUserAgent?: string;
  descriptionClearHTML?: boolean;
  forceDescriptionEmbed?: boolean;
  removeDuplicate?: boolean;
  titleClearHTML?: boolean;
  // 'firstSeen': trust when the bot first sees an item, not the feed's date (see FreshnessConfig).
  freshnessFrom?: 'itemDate' | 'firstSeen';
}

// Set once a firstSeen bot has recorded what its feed listed before it started taking items.
const FIRST_SEEN_BASELINE = 'firstSeenBaselineAt';

export interface FeedReaderRuntime {
  operations: BotOperations;
  logger: Logger;
  fetchOpenGraph?: (url: string, userAgent: string, timeoutMs: number) => Promise<unknown>;
  // Injectable only so tests can stand in for YouTube's oEmbed endpoint; default is global fetch.
  fetchYouTubeOembed?: typeof fetch;
  // Last-resort link cards from Bluesky's card service (fleet.json "cardServiceFallback").
  cardServiceFallback?: boolean;
  fetchCardService?: typeof fetch; // injectable for tests; default is global fetch
  fetchFeedBody?: FetchFeedBody; // injectable for tests; default is the poller's axios fetch
}

const DEFAULT_OG_USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';

type OpenGraphFetchOutcome = {ok: true; result: unknown} | {ok: false; error: unknown};

export interface ParsedEmbed {
  uri: string;
  title: string;
  description?: string;
  imageUrl?: string;
  imageAlt?: string;
  type?: string;
  // Tried at post time when imageUrl decodes narrower than MIN_SHARP_WIDTH: the page's og:image,
  // then the card service image. Stored with the rest of the embed in queue_items.embed_json.
  altImageUrls?: string[];
}

// A downloaded card image: the JPEG to upload and the width it decoded at, before any resize.
export interface CardImage {
  data: Buffer;
  width: number;
}

const CARD_SERVICE_HOST = 'cardyb.bsky.app';

export interface ParsedItem {
  title: string;
  content: string;
  facets: MarkdownFacet[];
  embed?: ParsedEmbed;
  languages: string[] | undefined;
  itemDate: string;
  dedupeKey: string;
}

export function removeHTMLTags(htmlString: string): string {
  return htmlString
    ?.replace(/<\/?[^>]+(>|$)/g, ' ')
    .replaceAll('&nbsp;', ' ')
    .trim()
    .replace(/ +/g, ' ');
}

export function decodeHTMLTwice(htmlString: string): string {
  return decode(decode(htmlString));
}

export function fixMalformedUrl(urlString: string): string {
  return urlString.replace(/^https\/\//i, 'https://').replace(/^http\/\//i, 'http://');
}

export function isPastCursor(useDate: string, lastCursor: string): boolean {
  return new Date(useDate) <= new Date(lastCursor);
}

export function parseString(
  template: string,
  item: NormalizedItem,
  truncate: boolean,
  titleClearHTML: boolean,
  descriptionClearHTML: boolean,
): {text: string; facets: MarkdownFacet[]} {
  function resolveToken(token: string): string | undefined {
    if (token === '$title') {
      if (!item.title) throw new MissingItemFieldError('title');
      return titleClearHTML ? decodeHTMLTwice(removeHTMLTags(item.title)) : item.title;
    }
    if (token === '$link') {
      if (!item.link) throw new MissingItemFieldError('link');
      return item.link;
    }
    if (token === '$description') {
      let description = item.description ?? item.content ?? '';
      if (descriptionClearHTML) description = removeHTMLTags(description);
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

  const extracted = extractMarkdownLinks(template, resolveToken);
  let result = extracted.text;
  const templateForPresenceChecks = extracted.text;

  // Guards against templateForPresenceChecks (the marker-bearing carrier text from
  // extractMarkdownLinks), not the original raw template - bracket-consumed placeholders
  // were already replaced with opaque markers, so this text can never contain a literal
  // "$key"-shaped substring from resolved feed content sitting inside a bracket span.
  for (const [key, value] of Object.entries(item.mappedValues).sort(
    (a, b) => b[0].length - a[0].length,
  )) {
    const placeholder = `$${key}`;
    if (templateForPresenceChecks.includes(placeholder)) {
      result = result.replace(placeholder, value);
    }
  }

  if (templateForPresenceChecks.includes('$title')) {
    if (!item.title) throw new MissingItemFieldError('title');
    result = result.replace(
      '$title',
      titleClearHTML ? decodeHTMLTwice(removeHTMLTags(item.title)) : item.title,
    );
  }

  if (templateForPresenceChecks.includes('$link')) {
    if (!item.link) throw new MissingItemFieldError('link');
    result = result.replace('$link', item.link);
  }

  if (templateForPresenceChecks.includes('$description')) {
    // Deliberate improvement over app/utils/rssHandler.ts, which leaves
    // `description` undefined here and lets String.replace stringify it to
    // the literal text "undefined" in the post - a real bug in production.
    let description = item.description ?? item.content ?? '';
    if (descriptionClearHTML) description = removeHTMLTags(description);
    result = result.replace('$description', description);
  }

  if (templateForPresenceChecks.includes('$georss')) {
    const coords = item.geo
      ? `https://www.openstreetmap.org/?mlat=${item.geo.lat}&mlon=${item.geo.lng}`
      : '';
    result = result.replace('$georss', coords);
  }

  const finalized = finalizeMarkdownLinks(result, extracted.pending);
  result = finalized.text;
  let facets = finalized.facets;

  if (result.length > 300 && truncate) {
    // Measure the byte length of the KEPT text only, before '...' is appended - measuring
    // after appending it would let a facet whose byteEnd lands in the ellipsis's own 3
    // bytes survive, covering part of "..." as if it were still clickable link text.
    const kept = result.slice(0, 277);
    const keptByteLength = Buffer.byteLength(kept, 'utf8');
    facets = facets.filter(facet => facet.byteEnd <= keptByteLength);
    result = kept + '...';
  }

  return {text: result, facets};
}

export class FeedReader {
  private reader: FeedSource;
  private itemHandler: ((parsed: ParsedItem) => void) | null = null;
  private baselineCount = 0;

  constructor(
    private botId: string,
    // The Bluesky handle this bot config publishes to - deliberately separate from botId.
    // Multiple bot configs (different feeds) can share one identifier, and dedupeKey must
    // be scoped to that shared publishing identity, not to whichever bot config happened
    // to discover an item first - see dedupeKey.ts.
    private identifier: string,
    feedUrl: URL,
    fetchIntervalMinutes: number,
    private config: FeedReaderConfig,
    private store: BotStore,
    // A second BotStore instance, shared by every FeedReader/BotWorker publishing to the
    // same `identifier` (built once per identity in runFleet.ts, not per bot config) - see
    // documentation/specs/2026-08-09-fleet-identity-dedup-design.md. Distinct from `store`,
    // which is this bot config's own private per-bot state.
    private identityStore: BotStore,
    private sharedLimiters: SharedLimiters,
    private runtime: FeedReaderRuntime,
  ) {
    this.reader = createFeedSource(
      feedUrl,
      fetchIntervalMinutes,
      {imageField: config.imageField, mappedValues: config.mappedValues},
      {fetchTimeoutMs: sharedLimiters.feedFetchTimeoutMs, fetchBody: runtime.fetchFeedBody},
    );
  }

  onItem(handler: (parsed: ParsedItem) => void): void {
    this.itemHandler = handler;
  }

  // After every item of a successful poll was handled. A failed poll never ends the baseline.
  private completePoll(): void {
    if (this.config.freshnessFrom !== 'firstSeen' || this.store.readMeta(FIRST_SEEN_BASELINE))
      return;
    this.store.writeMeta(FIRST_SEEN_BASELINE, new Date().toISOString());
    this.runtime.logger.summary(
      'FEED',
      `firstSeen: recorded ${this.baselineCount} item(s) already in the feed, not posted; new items post from now on`,
      this.botId,
    );
  }

  start(): void {
    this.reader.start({
      onItems: () => {
        const {recoveredFailures} = this.runtime.operations.recordFeedSuccess();
        if (recoveredFailures > 0) {
          this.runtime.logger.summary(
            'FEED',
            `Feed recovered after ${recoveredFailures} failed poll(s)`,
            this.botId,
          );
        }
        this.completePoll();
      },
      onItem: (item: NormalizedItem) => this.handleItem(item),
      onError: err => {
        // A single item's onItem handler rejecting is not a feed outage - keep it out
        // of classifyFeedFailure/recordFeedFailure so it can't flip feedState to
        // 'failing' for what's really just one malformed item, matching the
        // pre-migration behavior where item-handler failures were a plain summary log
        // and only real feed-fetch/parse errors affected feed health state.
        if (err.scope === 'item') {
          this.runtime.logger.summary('FEED', 'Item handling failed', this.botId);
          this.runtime.logger.debug('FEED', formatDebugError(err.cause ?? err), this.botId);
          return;
        }
        const category = classifyFeedFailure(err.cause ?? err);
        const {becameFailing, remind, consecutiveFailures} =
          this.runtime.operations.recordFeedFailure(category);
        if (becameFailing) {
          this.runtime.logger.summary('FEED', `Feed unavailable (${category})`, this.botId);
        } else if (remind) {
          this.runtime.logger.summary(
            'FEED',
            `Feed still failing after ${consecutiveFailures} polls (${category})`,
            this.botId,
          );
        }
        this.runtime.logger.debug('FEED', formatDebugError(err.cause ?? err), this.botId);
      },
    });
  }

  stop(): void {
    this.reader.stop();
  }

  async resolveEmbedImage(imageUrl: string): Promise<CardImage | undefined> {
    const startedAt = Date.now();
    try {
      return await this.sharedLimiters.withImageLimit(
        async () => {
          // Only the download is retried: a decode failure would fail the same way twice.
          const response = await retryOnce(() =>
            axios.get(imageUrl, {
              headers: {
                'User-Agent': this.config.ogUserAgent ?? 'bsky.rss/1.0 (Open Graph Scraper)',
              },
              responseType: 'arraybuffer',
              maxContentLength: this.sharedLimiters.maxImageDownloadBytes,
              timeout: this.sharedLimiters.httpTimeoutMs,
              httpAgent,
              httpsAgent,
            }),
          );

          // Validate buffer size before processing to prevent OOM
          const buffer = Buffer.from(response.data);
          const MAX_RAW_BUFFER_SIZE = 5_000_000; // 5MB raw limit
          if (buffer.length > MAX_RAW_BUFFER_SIZE) {
            this.runtime.logger.debug(
              'FETCH',
              `Image buffer too large: ${buffer.length} bytes, skipping`,
              this.botId,
            );
            return undefined;
          }

          // Check estimated decompressed size to prevent OOM
          const image = await Jimp.read(buffer);
          const estimatedSize = image.bitmap.width * image.bitmap.height * 4; // RGBA
          const MAX_DECOMPRESSED_SIZE = 100_000_000; // 100MB decompressed limit
          if (estimatedSize > MAX_DECOMPRESSED_SIZE) {
            this.runtime.logger.debug(
              'FETCH',
              `Image too large when decompressed: ${estimatedSize} bytes (${image.bitmap.width}x${image.bitmap.height}), skipping`,
              this.botId,
            );
            return undefined;
          }

          const width = image.bitmap.width;
          return {data: await toCardJpeg(image), width};
        },
        {logger: this.runtime.logger, botId: this.botId},
      );
    } catch (error) {
      this.runtime.logger.debug(
        'FETCH',
        `Image download failed\n${formatDebugError(error)}`,
        this.botId,
      );
      return undefined;
    } finally {
      this.runtime.logger.debug(
        'TIMING',
        `Image download completed in ${Math.max(0, Date.now() - startedAt)}ms`,
        this.botId,
      );
    }
  }

  private async handleItem(item: NormalizedItem): Promise<void> {
    const itemUrl = item.link;
    // dateField historically pointed at an arbitrary raw feedme tag name (feedme kept
    // every tag from the source feed as a flat property). NormalizedItem no longer
    // carries arbitrary per-feed fields - only its own fixed shape - so dateField now
    // only resolves against NormalizedItem's own field names. All 59 live bot configs
    // leave dateField empty today, so this has no real-world effect; kept for config
    // compatibility per the migration spec's Non-goals, not redesigned.
    const useDate: string | undefined = this.config.dateField
      ? (item as unknown as Record<string, string | undefined>)[this.config.dateField]
      : item.date;
    if (!useDate) {
      this.runtime.logger.verbose(
        'FEED',
        `Skipping item without a date: ${item.title ?? '(untitled)'} (${itemUrl ?? 'no URL'})`,
        this.botId,
      );
      return;
    }

    // Link first, then NormalizedItem.id (which is guid-first) - this is the
    // pre-migration precedence. dedupe_key is a persisted UNIQUE column in queue_items
    // and the AT-Proto record key, so flipping to guid-first would recompute a new key
    // for every already-queued item on any feed where guid !== link (e.g. WordPress's
    // <guid isPermaLink="false">), letting it enqueue and post a second time at cutover.
    const dedupeKey = computeDedupeKey(this.identifier, item.link || item.id);
    // Already found unusable by this bot (see the MissingItemFieldError catch below).
    if (this.store.seenValueExists(dedupeKey)) return;

    if (this.config.freshnessFrom === 'firstSeen') {
      // Freshness counts from first sight here, so an item must never be "first seen" twice:
      // the queue row (kept forever) is the record, not the seen records pruned after 96 h.
      if (this.store.hasDedupeKey(dedupeKey)) return;
      if (!this.store.readMeta(FIRST_SEEN_BASELINE)) {
        // First poll: what the feed already lists is the backlog, recorded but never posted.
        const id = this.store.enqueue({
          title: item.title ?? '',
          content: '',
          embedJson: null,
          languagesJson: null,
          facetsJson: null,
          itemDate: useDate,
          dedupeKey,
        });
        if (id) this.store.setQueueItemStatus(id, 'skipped');
        this.baselineCount++;
        return;
      }
    }

    // Identity-scoped duplicate check - runs unconditionally (regardless of this bot's
    // own publishEmbed/removeDuplicate settings), before any OG/image work, so two bot
    // configs sharing one Bluesky identity (different feeds, same account) never both
    // post the same story. See documentation/specs/2026-08-09-fleet-identity-dedup-
    // design.md. The existing per-bot removeDuplicate/staleness logic below is
    // unchanged - this is a second, earlier gate in front of it.
    //
    // This is the FIRST check to see a repeat item now, for every bot - not just bots
    // sharing an identity. For a bot with no shared identity, this fires just as often
    // as the old per-bot check used to (same item reappearing on a normal re-poll), not
    // a new/extra event - it's simply relabeled since this check now wins the race to
    // catch it. The log message stays identity-neutral (doesn't say "cross-bot") since
    // this check has no way to know whether a second bot was actually involved.
    if (this.identityStore.seenValueExists(dedupeKey)) {
      this.runtime.logger.verbose(
        'FEED',
        `Skipping duplicate item (already published to this identity): ${item.title ?? '(untitled)'} (${itemUrl ?? item.id})`,
        this.botId,
      );
      return;
    }
    this.identityStore.writeSeenValue(dedupeKey);
    try {
      await this.handleClaimedItem(item, itemUrl, useDate, dedupeKey);
    } catch (error) {
      // Not queued (e.g. the bot's store closed under a reload): release the claim so the next
      // poll retries the item instead of skipping it as already published.
      this.identityStore.deleteSeenValue(dedupeKey);
      if (!(error instanceof MissingItemFieldError)) throw error;
      // This bot's template can never be built from this item: remember that on this bot
      // only (another bot on the identity may not need the field), and say so once.
      this.store.writeSeenValue(dedupeKey);
      this.runtime.logger.summary(
        'FEED',
        `Skipping item without a ${error.field}: ${linkForLog(itemUrl)}`,
        this.botId,
      );
    }
  }

  // The rest of handleItem, once this identity has claimed the item's dedupe key.
  private async handleClaimedItem(
    item: NormalizedItem,
    itemUrl: string | undefined,
    useDate: string,
    dedupeKey: string,
  ): Promise<void> {
    const lastCursor = this.store.readCursor();
    // Before any Open Graph/image/oEmbed fetch: a stale item is dropped either way. firstSeen bots
    // skip this: their feed dates can't be ordered against the cursor (see FreshnessConfig).
    if (this.config.freshnessFrom !== 'firstSeen' && isPastCursor(useDate, lastCursor)) {
      this.runtime.logger.verbose(
        'FEED',
        `Skipping stale item: ${item.title} (${itemUrl ?? 'no URL'})`,
        this.botId,
      );
      return;
    }
    // Before any network work: an item the template can't be built from throws
    // MissingItemFieldError here, not after an Open Graph fetch.
    const parsed = parseString(
      this.config.string,
      item,
      this.config.truncate === true,
      this.config.titleClearHTML === true,
      this.config.descriptionClearHTML === true,
    );
    let embed: ParsedEmbed | undefined;

    if (this.config.publishEmbed) {
      const url = itemUrl;
      if (!url) throw new Error('No link provided from RSS reader to fetch Open Graph data.');

      // Dedup check runs before any network fetch, matching rssHandler.ts's real
      // ordering today — avoids the expensive OG/image fetch for known duplicates.
      if (this.config.removeDuplicate) {
        if (this.store.seenValueExists(url)) {
          this.runtime.logger.verbose(
            'FEED',
            `Skipping duplicate item: ${item.title} (${url})`,
            this.botId,
          );
          return;
        }
      }

      let imageUrl: string | undefined = item.imageUrl;
      // Only the feed's own image gets alternatives: one known to be wide enough needs none.
      const feedImageMaybeSmall =
        imageUrl !== undefined && (item.imageWidth ?? 0) < MIN_SHARP_WIDTH;
      let ogImageUrl: string | undefined;

      let description: string | undefined;
      if (this.config.forceDescriptionEmbed) {
        description = item.description ?? item.content;
        if (description && this.config.descriptionClearHTML)
          description = removeHTMLTags(description);
      }

      let imageAlt: string | undefined;
      if (this.config.embedType === 'image' && this.config.imageAlt) {
        imageAlt = parseString(this.config.imageAlt, item, false, false, false).text;
      }

      const openGraphFetch = await this.fetchOpenGraph(
        url,
        this.config.ogUserAgent || DEFAULT_OG_USER_AGENT,
      );

      if (openGraphFetch.ok) {
        const openGraphResult = openGraphFetch.result as {
          ogImage?: {url: string}[];
          ogDescription?: string;
          ogUrl?: string;
          ogTitle?: string;
          // The page actually fetched, after redirects (see fetchOpenGraph).
          pageUrl?: string;
        };
        this.runtime.operations.recordOpenGraphSuccess();
        ogImageUrl = absolutizeImageUrl(
          openGraphResult.ogImage?.[0]?.url,
          openGraphResult.pageUrl || url,
        );
        imageUrl ??= ogImageUrl;
        if (!description) {
          description = openGraphResult.ogDescription ?? item.description ?? item.content;
        }
        if (description && this.config.descriptionClearHTML)
          description = removeHTMLTags(description);

        let uri = openGraphResult.ogUrl ? fixMalformedUrl(openGraphResult.ogUrl) : url;
        if (openGraphResult.ogUrl) {
          const validUrl =
            /^(h|H)(t|T)(t|T)(p|P)(s|S)?:\/\/[-a-zA-Z0-9@:%._+~#=]{1,256}\.[a-zA-Z0-9()]{1,6}\b([-a-zA-Z0-9()@:%_+.~#?&//=]*)/;
          if (!validUrl.test(uri)) uri = url;
        }

        if (uri && (openGraphResult.ogTitle || item.title)) {
          embed = {
            uri,
            title: openGraphResult.ogTitle ?? item.title ?? '',
            description,
            imageUrl,
            imageAlt,
            type: this.config.embedType,
          };
        }
      } else {
        this.runtime.operations.recordOpenGraphFallback();
        this.runtime.logger.verbose(
          'FETCH',
          `Open Graph fallback for ${item.title} (${url})`,
          this.botId,
        );
        this.runtime.logger.debug('FETCH', formatDebugError(openGraphFetch.error), this.botId);
        description = item.description ?? item.content;
        if (description && this.config.descriptionClearHTML)
          description = removeHTMLTags(description);
        embed = {
          uri: url,
          title: item.title ?? '',
          description,
          imageUrl,
          imageAlt,
          type: this.config.embedType,
        };
      }

      // YouTube shows scrapers a consent page (no og:image); its oEmbed endpoint has the thumbnail.
      // An image URL that fails to download is covered at post time by resolveCardImage.
      if (embed && !embed.imageUrl && isYouTubeUrl(url)) {
        embed.imageUrl = await this.youtubeThumbnailUrl(url);
      }

      // Last resort: Bluesky's card service, which some publishers serve while refusing the bot.
      // A refused page also gets the service's title and description instead of the feed's.
      let card: ServiceCard | undefined;
      if (embed && (!openGraphFetch.ok || !embed.imageUrl)) {
        card = await this.serviceCard(url);
        if (card && !openGraphFetch.ok) {
          embed.title = card.title ?? embed.title;
          embed.description = card.description ?? embed.description;
        }
        if (card?.image && !embed.imageUrl) embed.imageUrl = card.image;
      }
      // A small or unknown-width feed image may have a sharper twin: the og:image is free, and the
      // card service's image only joins when it was asked anyway (no extra lookups for this).
      if (embed && feedImageMaybeSmall) {
        const alternatives = [...new Set([ogImageUrl, card?.image])].filter(
          (alt): alt is string => alt !== undefined && alt !== embed?.imageUrl,
        );
        if (alternatives.length > 0) embed.altImageUrls = alternatives;
      }
    }

    const title =
      item.title && this.config.titleClearHTML
        ? decodeHTMLTwice(removeHTMLTags(item.title))
        : item.title;

    this.itemHandler?.({
      title,
      content: parsed.text,
      facets: parsed.facets,
      embed: this.config.publishEmbed ? embed : undefined,
      languages: this.config.languages,
      itemDate: useDate,
      dedupeKey,
    } as ParsedItem);
    // Only once queued: marking before a failure would skip the item on every later poll.
    if (this.config.publishEmbed && this.config.removeDuplicate && itemUrl) {
      this.store.writeSeenValue(itemUrl);
    }
  }

  /**
   * Downloads the card image for a queued embed. If that fails and the card links to YouTube,
   * falls back to the oEmbed thumbnail, matching single-bot mode, which falls back whenever the
   * image bytes can't be fetched (not only when there was no image URL).
   */
  async resolveCardImage(embed: ParsedEmbed): Promise<Buffer | undefined> {
    const image = embed.imageUrl ? await this.resolveEmbedImage(embed.imageUrl) : undefined;
    // Stored JSON is untrusted: keep only non-empty strings, at most 2.
    const alternatives = Array.isArray(embed.altImageUrls)
      ? embed.altImageUrls.filter(u => typeof u === 'string' && u !== '').slice(0, 2)
      : [];
    if (image) return (await this.sharperAlternative(image, alternatives)).data;
    if (isYouTubeUrl(embed.uri)) {
      const thumbnail = await this.youtubeThumbnailUrl(embed.uri);
      // Already tried: the parse-time fallback may have put this very thumbnail in imageUrl.
      if (!thumbnail || thumbnail === embed.imageUrl) return undefined;
      return (await this.resolveEmbedImage(thumbnail))?.data;
    }
    // A stored image that won't download: last try, the card service's image for this link.
    if (!embed.imageUrl) return undefined;
    const card = await this.serviceCard(embed.uri);
    if (!card?.image || card.image === embed.imageUrl) return undefined;
    return (await this.resolveEmbedImage(card.image))?.data;
  }

  // A primary narrower than MIN_SHARP_WIDTH: try up to 2 alternatives in order, stop at the first
  // sharp one, else keep the widest (the primary wins ties).
  private async sharperAlternative(primary: CardImage, alternatives: string[]): Promise<CardImage> {
    let best = primary;
    let bestUrl: string | undefined;
    for (const url of alternatives.slice(0, 2)) {
      if (best.width >= MIN_SHARP_WIDTH) break;
      const alternative = await this.resolveEmbedImage(url);
      if (alternative && alternative.width > best.width) {
        best = alternative;
        bestUrl = url;
      }
    }
    if (bestUrl) {
      const host = new URL(bestUrl).hostname;
      const kind = host === CARD_SERVICE_HOST ? 'card service' : `og:image (${host})`;
      this.runtime.logger.verbose(
        'FETCH',
        `Card image ${best.width}px from ${kind} instead of ${primary.width}px feed image`,
        this.botId,
      );
    }
    return best;
  }

  // Shares the Open Graph concurrency limit and timeout; never throws (undefined = no card).
  private async serviceCard(url: string): Promise<ServiceCard | undefined> {
    if (!this.runtime.cardServiceFallback) return undefined;
    try {
      const card = await this.sharedLimiters.withOgLimit(
        () =>
          fetchServiceCard(url, {
            timeoutMs: this.sharedLimiters.httpTimeoutMs,
            fetchFn: this.runtime.fetchCardService,
          }),
        {logger: this.runtime.logger, botId: this.botId},
      );
      if (card) {
        this.runtime.logger.verbose(
          'FETCH',
          `Card from Bluesky card service for ${url}`,
          this.botId,
        );
      }
      return card;
    } catch (error) {
      this.runtime.logger.debug(
        'FETCH',
        `Card service lookup failed\n${formatDebugError(error)}`,
        this.botId,
      );
      return undefined;
    }
  }

  // Shares the Open Graph concurrency limit: it's the same kind of per-item link lookup.
  private async youtubeThumbnailUrl(url: string): Promise<string | undefined> {
    const startedAt = Date.now();
    try {
      return await this.sharedLimiters.withOgLimit(
        () =>
          youtubeThumbnail(url, {
            userAgent: this.config.ogUserAgent || DEFAULT_OG_USER_AGENT,
            timeoutMs: this.sharedLimiters.httpTimeoutMs,
            fetchFn: this.runtime.fetchYouTubeOembed,
            onFailure: reason =>
              this.runtime.logger.debug(
                'FETCH',
                `No YouTube thumbnail for ${url}: ${reason}`,
                this.botId,
              ),
          }),
        {logger: this.runtime.logger, botId: this.botId},
      );
    } catch (error) {
      this.runtime.logger.debug(
        'FETCH',
        `YouTube thumbnail lookup failed\n${formatDebugError(error)}`,
        this.botId,
      );
      return undefined;
    } finally {
      this.runtime.logger.debug(
        'TIMING',
        `YouTube oEmbed lookup completed in ${Math.max(0, Date.now() - startedAt)}ms`,
        this.botId,
      );
    }
  }

  private async fetchOpenGraph(url: string, userAgent: string): Promise<OpenGraphFetchOutcome> {
    const startedAt = Date.now();
    try {
      const result = await this.sharedLimiters.withOgLimit(
        async () => {
          if (this.runtime.fetchOpenGraph) {
            return this.runtime.fetchOpenGraph(url, userAgent, this.sharedLimiters.httpTimeoutMs);
          }
          const response = await og({
            url,
            timeout: this.sharedLimiters.httpTimeoutMs / 1000,
            fetchOptions: {
              headers: {
                'user-agent': userAgent,
                accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
                'accept-language': 'en-US,en;q=0.9',
              },
            },
          });
          // pageUrl: open-graph-scraper follows redirects hop by hop, so response.url is the
          // page actually fetched; a relative og:image belongs to it, not to the feed's link.
          return response.error
            ? {error: response.error}
            : {...response.result, pageUrl: (response.response as {url?: string}).url};
        },
        {logger: this.runtime.logger, botId: this.botId},
      );
      if (result && typeof result === 'object' && 'error' in result && result.error) {
        return {ok: false, error: result.error};
      }
      return {ok: true, result};
    } catch (error) {
      return {ok: false, error};
    } finally {
      this.runtime.logger.debug(
        'TIMING',
        `Open Graph fetch completed in ${Math.max(0, Date.now() - startedAt)}ms`,
        this.botId,
      );
    }
  }
}
