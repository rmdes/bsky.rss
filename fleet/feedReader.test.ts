import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import type {Server} from 'node:http';
import {mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {
  removeHTMLTags,
  decodeHTMLTwice,
  fixMalformedUrl,
  parseString,
  FeedReader,
  type ParsedItem,
} from './feedReader.ts';
import type {NormalizedItem} from '../shared/feedSource/index.ts';
import {computeDedupeKey} from './dedupeKey.ts';
import {BotStore} from './botStore.ts';
import {SharedLimiters} from './sharedLimiters.ts';
import {BotOperations} from './botOperations.ts';
import {Logger, type LogRecord} from '../shared/logging/logger.ts';
import {Jimp, JimpMime} from 'jimp';
import {WEBP_4X4} from '../shared/feedSource/test-helpers.ts';

// handleItem is private; these tests drive it directly to exercise item-processing
// behavior without going through a real feed poll.
function handleItem(reader: FeedReader, item: NormalizedItem): Promise<void> {
  return (reader as unknown as {handleItem: (item: NormalizedItem) => Promise<void>}).handleItem(
    item,
  );
}

function normalizedItem(overrides: Partial<NormalizedItem> = {}): NormalizedItem {
  return {
    id: 'https://example.com/default-item',
    title: 'Default Title',
    link: 'https://example.com/default-item',
    date: '2026-08-05T09:00:00.000Z',
    description: undefined,
    content: undefined,
    imageUrl: undefined,
    geo: undefined,
    mappedValues: {},
    ...overrides,
  };
}

const fixedNow = new Date('2026-08-03T12:00:00.000Z');

function createRuntime(
  botId = 'test-bot',
  fetchOpenGraph?: (url: string, userAgent: string, timeoutMs: number) => Promise<unknown>,
  fetchYouTubeOembed?: typeof fetch,
  fetchCardService?: typeof fetch,
  now: () => Date = () => fixedNow,
): {
  operations: BotOperations;
  logger: Logger;
  records: LogRecord[];
  fetchOpenGraph?: typeof fetchOpenGraph;
  fetchYouTubeOembed?: typeof fetch;
  fetchCardService?: typeof fetch;
  cardServiceFallback?: boolean;
} {
  const records: LogRecord[] = [];
  return {
    operations: new BotOperations(botId, now),
    logger: new Logger({
      defaultLevel: 'debug',
      now,
      sink: (_line, record) => records.push(record),
    }),
    records,
    fetchOpenGraph,
    fetchYouTubeOembed,
    // The card service fallback is on only when a test injects it.
    ...(fetchCardService ? {fetchCardService, cardServiceFallback: true} : {}),
  };
}

function createInstrumentedReader(
  t: {after(callback: () => void): void},
  options: {
    botId?: string;
    identifier?: string;
    identityStore?: BotStore;
    config?: Record<string, unknown>;
    fetchOpenGraph?: (url: string, userAgent: string, timeoutMs: number) => Promise<unknown>;
    fetchYouTubeOembed?: typeof fetch;
    fetchCardService?: typeof fetch;
    fetchFeedBody?: (url: string, timeoutMs: number) => Promise<string>;
    feedFetchTimeoutMs?: number;
    feedUrl?: URL;
    fetchIntervalMinutes?: number;
    now?: () => Date;
  } = {},
) {
  const botId = options.botId ?? 'test-bot';
  const identifier = options.identifier ?? botId;
  const dir = mkdtempSync(join(tmpdir(), 'feedreader-test-'));
  t.after(() => rmSync(dir, {recursive: true, force: true}));
  const store = new BotStore(join(dir, 'state.sqlite'));
  t.after(() => store.close());
  const identityStore = options.identityStore ?? new BotStore(join(dir, 'identity.sqlite'));
  if (!options.identityStore) t.after(() => identityStore.close());
  const runtime = {
    ...createRuntime(
      botId,
      options.fetchOpenGraph,
      options.fetchYouTubeOembed,
      options.fetchCardService,
      options.now,
    ),
    fetchFeedBody: options.fetchFeedBody,
  };
  const reader = new FeedReader(
    botId,
    identifier,
    options.feedUrl ?? new URL('http://127.0.0.1:1/feed.xml'),
    options.fetchIntervalMinutes ?? 5,
    {string: '$title', ...options.config},
    store,
    identityStore,
    new SharedLimiters({
      maxConcurrentOpenGraphFetches: 1,
      maxConcurrentImageJobs: 1,
      maxImageDownloadBytes: 10_000_000,
      httpTimeoutMs: 5000,
      ...(options.feedFetchTimeoutMs === undefined
        ? {}
        : {feedFetchTimeoutMs: options.feedFetchTimeoutMs}),
    }),
    runtime,
  );
  return {reader, runtime, store, identityStore};
}

test('removeHTMLTags strips tags and collapses whitespace', () => {
  assert.equal(removeHTMLTags('<p>Hello <b>world</b></p>'), 'Hello world');
});

test('removeHTMLTags converts &nbsp; to a plain space', () => {
  assert.equal(removeHTMLTags('Hello&nbsp;world'), 'Hello world');
});

test('removeHTMLTags collapses multiple spaces into one', () => {
  assert.equal(removeHTMLTags('Hello   world'), 'Hello world');
});

test('decodeHTMLTwice handles double-encoded entities', () => {
  // &amp;#233; -> &#233; -> é, matching today's rssHandler.ts comment/behavior exactly
  assert.equal(decodeHTMLTwice('&amp;#233;'), 'é');
});

test('fixMalformedUrl fixes a missing colon after https', () => {
  assert.equal(fixMalformedUrl('https//example.com/a'), 'https://example.com/a');
});

test('fixMalformedUrl fixes a missing colon after http', () => {
  assert.equal(fixMalformedUrl('http//example.com/a'), 'http://example.com/a');
});

test('fixMalformedUrl leaves a well-formed URL unchanged', () => {
  assert.equal(fixMalformedUrl('https://example.com/a'), 'https://example.com/a');
});

test('parseString substitutes $title, $link, $description', () => {
  const item = normalizedItem({
    title: 'My Title',
    link: 'https://example.com/post',
    description: 'My description',
  });
  const result = parseString('$title - $link ($description)', item, false, false, false);
  assert.equal(result.text, 'My Title - https://example.com/post (My description)');
});

test('parseString truncates past 300 chars to 280 chars when truncate is true', () => {
  const longTitle = 'x'.repeat(400);
  const item = normalizedItem({title: longTitle, link: 'https://example.com', description: ''});
  const result = parseString('$title', item, true, false, false);
  assert.equal(result.text.length, 280);
  assert.ok(result.text.endsWith('...'));
});

test('parseString does not truncate when truncate is false', () => {
  const longTitle = 'x'.repeat(400);
  const item = normalizedItem({title: longTitle, link: 'https://example.com', description: ''});
  const result = parseString('$title', item, false, false, false);
  assert.equal(result.text.length, 400);
});

test('parseString cleans HTML from the title when titleClearHTML is true', () => {
  const item = normalizedItem({
    title: '<b>Bold</b> Title',
    link: 'https://example.com',
    description: '',
  });
  const result = parseString('$title', item, false, true, false);
  assert.equal(result.text, 'Bold Title');
});

test('parseString substitutes $georss with an OpenStreetMap link built from geo', () => {
  const item = normalizedItem({geo: {lat: 47.391, lng: -70.2406}});
  const result = parseString('$georss', item, false, false, false);
  assert.equal(result.text, 'https://www.openstreetmap.org/?mlat=47.391&mlon=-70.2406');
});

test('parseString substitutes $georss with an empty string when geo is absent', () => {
  const item = normalizedItem({geo: undefined});
  const result = parseString('Location: $georss', item, false, false, false);
  assert.equal(result.text, 'Location: ');
});

test('parseString substitutes a $key placeholder from mappedValues', () => {
  const item = normalizedItem({mappedValues: {author: 'Jane Doe'}});
  const result = parseString('By $author', item, false, false, false);
  assert.equal(result.text, 'By Jane Doe');
});

test('parseString substitutes multiple $key placeholders from mappedValues', () => {
  const item = normalizedItem({mappedValues: {author: 'Jane Doe', duration: '2416'}});
  const result = parseString('$author - $duration seconds', item, false, false, false);
  assert.equal(result.text, 'Jane Doe - 2416 seconds');
});

test('parseString leaves a template placeholder with no matching mappedValues key untouched', () => {
  const item = normalizedItem({mappedValues: {}});
  const result = parseString('$unmapped stays literal', item, false, false, false);
  assert.equal(result.text, '$unmapped stays literal');
});

test('parseString substitutes $authorName correctly even when the shorter "author" key is declared first', () => {
  // Confirmed bug: substitution order followed Object.entries insertion order. The
  // template here only uses $authorName (no separate $author). But when "author" is
  // processed first, its placeholder "$author" is a literal prefix substring of
  // "$authorName" in the template text, so `.includes('$author')` falsely matches and
  // `.replace('$author', ...)` eats the front of $authorName - corrupting the output to
  // "By JaneName" instead of resolving $authorName to its own mapped value.
  const item = normalizedItem({
    mappedValues: {author: 'Jane', authorName: 'Jane Smith'},
  });
  const result = parseString('By $authorName', item, false, false, false);
  assert.equal(result.text, 'By Jane Smith');
});

test('parseString substitutes $authorName correctly when it is declared before the shorter "author" key', () => {
  const item = normalizedItem({
    mappedValues: {authorName: 'Jane Smith', author: 'Jane'},
  });
  const result = parseString('By $authorName', item, false, false, false);
  assert.equal(result.text, 'By Jane Smith');
});

test('parseString does not let the mappedValues loop touch a $key-shaped placeholder leaked from feed content', () => {
  // Confirmed bug: the mappedValues loop guarded its substitution with
  // `.includes()` on the string-in-progress (already containing $description's
  // substituted content), unlike every other branch which guards against the
  // original template. So feed-supplied content that happens to literally contain
  // "$author" (e.g. "buy now $author") got treated as a real placeholder and
  // substituted, corrupting the description text - only the operator's real
  // $author placeholder (declared separately in the template) should ever resolve.
  const item = normalizedItem({
    description: 'buy now $author',
    mappedValues: {author: 'Real Author'},
  });
  const result = parseString('$description | $author', item, false, false, false);
  assert.equal(result.text, 'buy now $author | Real Author');
});

test('parseString leaves a $key-shaped substring inside feed content untouched when the operator never declared that placeholder in the template', () => {
  const item = normalizedItem({
    description: 'buy now $author',
    mappedValues: {author: 'Real Author'},
  });
  const result = parseString('$description', item, false, false, false);
  assert.equal(result.text, 'buy now $author');
});

test('parseString resolves [$title]($link) into text plus a facet with correct byte offsets', () => {
  const item = {
    id: '1',
    title: 'Breaking',
    link: 'https://example.com/1',
    date: '2026-08-08T00:00:00Z',
    description: undefined,
    content: undefined,
    imageUrl: undefined,
    geo: undefined,
    mappedValues: {},
  };
  const result = parseString('[$title]($link)', item, false, false, false);
  assert.equal(result.text, 'Breaking');
  assert.deepEqual(result.facets, [{byteStart: 0, byteEnd: 8, uri: 'https://example.com/1'}]);
});

test('parseString throws when [$title](...) is used but the item has no title, matching bare $title', () => {
  const item = {
    id: '1',
    title: undefined,
    link: 'https://example.com/1',
    date: '2026-08-08T00:00:00Z',
    description: undefined,
    content: undefined,
    imageUrl: undefined,
    geo: undefined,
    mappedValues: {},
  };
  assert.throws(
    () => parseString('[$title]($link)', item, false, false, false),
    /No title provided/,
  );
});

test('parseString returns an empty facets array for a template with no bracket syntax', () => {
  const item = {
    id: '1',
    title: 'T',
    link: 'https://example.com/1',
    date: '2026-08-08T00:00:00Z',
    description: undefined,
    content: undefined,
    imageUrl: undefined,
    geo: undefined,
    mappedValues: {},
  };
  const result = parseString('$title - $link', item, false, false, false);
  assert.equal(result.text, 'T - https://example.com/1');
  assert.deepEqual(result.facets, []);
});

test('parseString drops a facet entirely when truncation cuts into its byte range', () => {
  const longTitle = 'x'.repeat(320);
  const item = {
    id: '1',
    title: longTitle,
    link: 'https://example.com/1',
    date: '2026-08-08T00:00:00Z',
    description: undefined,
    content: undefined,
    imageUrl: undefined,
    geo: undefined,
    mappedValues: {},
  };
  const result = parseString('[$title]($link)', item, true, false, false);
  assert.equal(result.text.length, 280);
  assert.deepEqual(result.facets, []);
});

test('parseString drops a facet whose byteEnd lands just past the 277-byte cutoff instead of letting it survive covering part of the appended ellipsis', () => {
  // Regression test for Finding 1: computing the truncation byte-length ceiling on the
  // string that ALREADY has '...' appended let a facet whose byteEnd fell 1-3 bytes past
  // the real 277-byte cutoff survive, ending up covering the appended ellipsis. Facet
  // here spans bytes [270, 279) - 2 bytes past the cutoff.
  const item = {
    id: '1',
    title: undefined,
    link: 'https://example.com/1',
    date: '2026-08-08T00:00:00Z',
    description: undefined,
    content: undefined,
    imageUrl: undefined,
    geo: undefined,
    mappedValues: {},
  };
  const template = 'y'.repeat(270) + '[CLICKHERE]($link)' + 'z'.repeat(100);
  const result = parseString(template, item, true, false, false);
  assert.equal(result.text.length, 280);
  assert.ok(result.text.endsWith('...'));
  assert.deepEqual(result.facets, []); // byteEnd 279 > 277-byte cutoff - dropped, not partially retained
});

test('parseString computes correct facet byte offsets when a bare placeholder precedes a bracket span', () => {
  // Regression test for a real bug found and fixed in Task 2's rssHandler.ts equivalent:
  // a single-pass resolver computed facet offsets before the bare-placeholder loop below
  // it mutated the string's length further, staling every facet positioned after it.
  const item = {
    id: '1',
    title: 'A much longer title than the placeholder',
    link: 'https://x.com',
    date: '2026-08-08T00:00:00Z',
    description: undefined,
    content: undefined,
    imageUrl: undefined,
    geo: undefined,
    mappedValues: {},
  };
  const result = parseString('$title - [text]($link)', item, false, false, false);
  assert.equal(result.text, 'A much longer title than the placeholder - text');
  const bytes = Buffer.from(result.text, 'utf8');
  const facetText = bytes
    .slice(result.facets[0]!.byteStart, result.facets[0]!.byteEnd)
    .toString('utf8');
  assert.equal(facetText, 'text');
});

test('parseString resolves [$georss](...) used as DISPLAY text to an empty, vanished span on a geo-less item, not the literal string "$georss"', () => {
  // Regression test for Finding 5: the bracket-resolver closure returned undefined for
  // $georss with no geo data, so resolve(token) ?? token left the literal text "$georss"
  // behind. The bare substitution path already correctly used '' for this same case.
  const item = {
    id: '1',
    title: 'T',
    link: 'https://example.com/1',
    date: '2026-08-08T00:00:00Z',
    description: undefined,
    content: undefined,
    imageUrl: undefined,
    geo: undefined,
    mappedValues: {},
  };
  const result = parseString('before [$georss]($link) after', item, false, false, false);
  assert.equal(result.text, 'before  after');
  assert.deepEqual(result.facets, []);
});

test('parseString does not throw or corrupt when resolved feed content inside a bracket happens to contain a $-shaped substring', () => {
  const item = {
    id: '1',
    title: undefined,
    link: 'https://x.com',
    date: '2026-08-08T00:00:00Z',
    description: 'Remember to set $title in your config',
    content: undefined,
    imageUrl: undefined,
    geo: undefined,
    mappedValues: {},
  };
  const result = parseString('[$description]($link)', item, false, false, false);
  assert.equal(result.text, 'Remember to set $title in your config');
  assert.deepEqual(result.facets, [{byteStart: 0, byteEnd: 37, uri: 'https://x.com'}]);
});

test('computeDedupeKey matches what a FeedReader-computed dedupeKey should look like for a known URL', () => {
  // Guards the FeedReader <-> dedupeKey.ts integration contract: FeedReader must call
  // computeDedupeKey(botId, itemUrl) with the item's link, not some other string.
  const key = computeDedupeKey('bot-1', 'https://example.com/a');
  assert.equal(typeof key, 'string');
  assert.equal(key.length, 64);
});

test('handleItem derives the dedupe key from the item link, not its guid-derived id', async t => {
  // Break caught: NormalizedItem.id is guid-first (guid ?? link), but the pre-migration
  // dedupe key was link-first. On any feed where guid !== link (WordPress's
  // <guid isPermaLink="false">, UUID guids), switching precedence recomputes a new key
  // for every already-queued item at cutover - dedupe_key is a persisted UNIQUE column
  // and the AT-Proto record key, so the item stops colliding with its own queued row
  // and gets posted twice.
  const {reader} = createInstrumentedReader(t);
  const emitted: ParsedItem[] = [];
  reader.onItem(item => emitted.push(item));

  await handleItem(
    reader,
    normalizedItem({
      id: 'https://example.test/?p=123',
      link: 'https://example.test/the-article',
      date: '2026-08-03T12:01:00.000Z',
    }),
  );

  assert.equal(emitted.length, 1);
  assert.equal(
    emitted[0]?.dedupeKey,
    computeDedupeKey('test-bot', 'https://example.test/the-article'),
  );
  assert.notEqual(
    emitted[0]?.dedupeKey,
    computeDedupeKey('test-bot', 'https://example.test/?p=123'),
  );
});

test('handleItem falls back to the item id for the dedupe key when there is no link', async t => {
  const {reader} = createInstrumentedReader(t);
  const emitted: ParsedItem[] = [];
  reader.onItem(item => emitted.push(item));

  await handleItem(
    reader,
    normalizedItem({
      id: 'urn:uuid:abc-123',
      link: undefined,
      date: '2026-08-03T12:01:00.000Z',
    }),
  );

  assert.equal(emitted[0]?.dedupeKey, computeDedupeKey('test-bot', 'urn:uuid:abc-123'));
});

test('two bot configs sharing one Bluesky identifier compute the same dedupeKey for the same item, even with different botIds', async t => {
  // Real production bug: multiple bot configs (different feeds - e.g. separate FreshRSS
  // category exports) can deliberately share one Bluesky identifier so several feeds post
  // to one logical account. The same story appearing in both feeds must dedupe against
  // that shared identity, not against whichever bot config happened to discover it first.
  // Before this fix, dedupeKey was computed from botId, so two differently-configured
  // bots sharing one identifier never recognized each other's posts as duplicates - the
  // same story got posted twice to the same account.
  const {reader: readerA} = createInstrumentedReader(t, {
    botId: 'trumpwatch-en',
    identifier: 'trumpwatch.skyfleet.blue',
  });
  const {reader: readerB} = createInstrumentedReader(t, {
    botId: 'trumpnews-en',
    identifier: 'trumpwatch.skyfleet.blue',
  });
  const emittedA: ParsedItem[] = [];
  const emittedB: ParsedItem[] = [];
  readerA.onItem(item => emittedA.push(item));
  readerB.onItem(item => emittedB.push(item));

  const item = normalizedItem({
    id: 'https://example.test/shared-story',
    link: 'https://example.test/shared-story',
    date: '2026-08-03T12:01:00.000Z',
  });

  await handleItem(readerA, item);
  await handleItem(readerB, item);

  assert.equal(emittedA[0]?.dedupeKey, emittedB[0]?.dedupeKey);
});

test('two bot configs with different identifiers compute different dedupeKeys for the same item', async t => {
  const {reader: readerA} = createInstrumentedReader(t, {identifier: 'accountA.example'});
  const {reader: readerB} = createInstrumentedReader(t, {identifier: 'accountB.example'});
  const emittedA: ParsedItem[] = [];
  const emittedB: ParsedItem[] = [];
  readerA.onItem(item => emittedA.push(item));
  readerB.onItem(item => emittedB.push(item));

  const item = normalizedItem({link: 'https://example.test/same-story'});

  await handleItem(readerA, item);
  await handleItem(readerB, item);

  assert.notEqual(emittedA[0]?.dedupeKey, emittedB[0]?.dedupeKey);
});

test('an item whose handling throws is not marked seen, so the next poll retries it', async t => {
  // Live 2026-11-11: reloading a bot mid-poll made 39 items throw after both seen marks were
  // written; every later poll skipped them as "already published" though none was queued.
  const {reader} = createInstrumentedReader(t, {
    config: {publishEmbed: true, removeDuplicate: true},
    fetchOpenGraph: async () => {
      throw new Error('offline');
    },
  });
  const item = normalizedItem({date: '2026-08-03T12:01:00.000Z'});

  reader.onItem(() => {
    throw new Error('database is not open');
  });
  await assert.rejects(handleItem(reader, item), /database is not open/);

  const emitted: ParsedItem[] = [];
  reader.onItem(parsed => emitted.push(parsed));
  await handleItem(reader, item);

  assert.equal(emitted.length, 1);
});

// The poll-complete hook (the poller's onItems), driven directly like handleItem.
function completePoll(reader: FeedReader): void {
  (reader as unknown as {completePoll: () => void}).completePoll();
}

test('with freshnessFrom firstSeen, the first poll records what the feed already lists without posting it', async t => {
  // Without this, a feed's whole backlog would look brand new and post (up to the catch-up cap).
  const {reader, store} = createInstrumentedReader(t, {config: {freshnessFrom: 'firstSeen'}});
  const emitted: ParsedItem[] = [];
  reader.onItem(item => emitted.push(item));
  const old = normalizedItem({link: 'https://example.test/old', date: '2026-08-01T00:00:00.000Z'});

  await handleItem(reader, old);
  completePoll(reader);
  assert.equal(emitted.length, 0);
  assert.equal(store.hasDedupeKey(computeDedupeKey('test-bot', 'https://example.test/old')), true);

  await handleItem(reader, normalizedItem({link: 'https://example.test/new'}));
  await handleItem(reader, old);
  assert.deepEqual(
    emitted.map(item => item.title),
    ['Default Title'],
  );
});

test('with freshnessFrom firstSeen, an item dated before the cursor is still taken', async t => {
  // A folder of feeds that lag each other: one source's item can arrive after a newer one posted.
  const {reader, store} = createInstrumentedReader(t, {config: {freshnessFrom: 'firstSeen'}});
  const emitted: ParsedItem[] = [];
  reader.onItem(item => emitted.push(item));
  completePoll(reader);
  store.writeCursor(new Date('2026-08-05T12:00:00.000Z'));

  await handleItem(reader, normalizedItem({date: '2026-08-05T10:00:00.000Z'}));

  assert.equal(emitted.length, 1);
});

test('with freshnessFrom firstSeen, a queued item is not taken again after its account record expires', async t => {
  // Account seen records are pruned after 96 h; queue rows are kept, so they are the lasting guard.
  const dir = mkdtempSync(join(tmpdir(), 'feedreader-test-'));
  t.after(() => rmSync(dir, {recursive: true, force: true}));
  const identityStore = new BotStore(join(dir, 'identity.sqlite'));
  t.after(() => identityStore.close());
  const {reader, store} = createInstrumentedReader(t, {
    identityStore,
    config: {freshnessFrom: 'firstSeen'},
  });
  const emitted: ParsedItem[] = [];
  reader.onItem(item => {
    emitted.push(item);
    store.enqueue({...item, embedJson: null, languagesJson: null, facetsJson: null});
  });
  completePoll(reader);
  const item = normalizedItem({date: '2026-08-01T00:00:00.000Z'});

  await handleItem(reader, item);
  identityStore.deleteSeenValue(emitted[0]!.dedupeKey);
  await handleItem(reader, item);

  assert.equal(emitted.length, 1);
});

test('a duplicate item posted through one FeedReader is skipped by a second FeedReader sharing its identity', async t => {
  // The actual production bug this feature fixes: two bot configs (different feeds,
  // different botIds) sharing one Bluesky identifier must recognize a story the OTHER
  // bot already saw as a duplicate, before either one calls itemHandler for it - not
  // just compute a matching dedupeKey (that's the a435f52 backstop, already covered
  // by the tests above).
  const dir = mkdtempSync(join(tmpdir(), 'feedreader-test-'));
  t.after(() => rmSync(dir, {recursive: true, force: true}));
  const identityStore = new BotStore(join(dir, 'identity.sqlite'));
  t.after(() => identityStore.close());

  const {reader: readerA} = createInstrumentedReader(t, {
    botId: 'trumpwatch-en',
    identifier: 'trumpwatch.skyfleet.blue',
    identityStore,
  });
  const {reader: readerB} = createInstrumentedReader(t, {
    botId: 'trumpnews-en',
    identifier: 'trumpwatch.skyfleet.blue',
    identityStore,
  });
  const emittedA: ParsedItem[] = [];
  const emittedB: ParsedItem[] = [];
  readerA.onItem(item => emittedA.push(item));
  readerB.onItem(item => emittedB.push(item));

  const item = normalizedItem({
    id: 'https://example.test/shared-story',
    link: 'https://example.test/shared-story',
    date: '2026-08-03T12:01:00.000Z',
  });

  await handleItem(readerA, item);
  await handleItem(readerB, item);

  assert.equal(emittedA.length, 1);
  assert.equal(emittedB.length, 0);
});

test('two FeedReaders with different identities sharing one identity store do not cross-block a shared URL', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'feedreader-test-'));
  t.after(() => rmSync(dir, {recursive: true, force: true}));
  const identityStore = new BotStore(join(dir, 'identity.sqlite'));
  t.after(() => identityStore.close());

  const {reader: readerA} = createInstrumentedReader(t, {
    identifier: 'accountA.example',
    identityStore,
  });
  const {reader: readerB} = createInstrumentedReader(t, {
    identifier: 'accountB.example',
    identityStore,
  });
  const emittedA: ParsedItem[] = [];
  const emittedB: ParsedItem[] = [];
  readerA.onItem(item => emittedA.push(item));
  readerB.onItem(item => emittedB.push(item));

  const item = normalizedItem({link: 'https://example.test/same-story'});

  await handleItem(readerA, item);
  await handleItem(readerB, item);

  assert.equal(emittedA.length, 1);
  assert.equal(emittedB.length, 1);
});

function startFeedResponseServer(
  status: number,
  body: string,
): Promise<{server: Server; port: number}> {
  return new Promise(resolve => {
    const server = createServer((_req, res) => {
      res.writeHead(status, {'Content-Type': 'application/rss+xml'});
      res.end(body);
    });
    server.listen(0, () => {
      const port = (server.address() as {port: number}).port;
      resolve({server, port});
    });
  });
}

const sampleFeedWithOneItem =
  '<?xml version="1.0"?><rss version="2.0"><channel><title>T</title><description>D</description><link>https://example.com</link><item><title>one</title><link>https://example.com/one</link><guid>https://example.com/one</guid><pubDate>Wed, 05 Aug 2026 09:00:00 GMT</pubDate></item></channel></rss>';
const emptyFeed =
  '<?xml version="1.0"?><rss version="2.0"><channel><title>T</title><description>D</description><link>https://example.com</link></channel></rss>';

// These three tests construct FeedReader with a real feedUrl pointed at a local test
// server (matching the existing resolveEmbedImage tests' own pattern below) and drive
// it through the real reader.start()/reader.stop(), since there is no longer a private
// EventEmitter to reach into and emit synthetic 'items'/'error' events on directly.
test('a poll with items records a successful feed poll', async t => {
  const {server, port} = await startFeedResponseServer(200, sampleFeedWithOneItem);
  t.after(() => server.close());

  const dir = mkdtempSync(join(tmpdir(), 'feedreader-test-'));
  t.after(() => rmSync(dir, {recursive: true, force: true}));
  const store = new BotStore(join(dir, 'state.sqlite'));
  t.after(() => store.close());
  const identityStore = new BotStore(join(dir, 'identity.sqlite'));
  t.after(() => identityStore.close());
  const runtime = createRuntime();

  const reader = new FeedReader(
    'test-bot',
    'test-bot',
    new URL(`http://127.0.0.1:${port}/feed.xml`),
    60,
    {string: '$title'},
    store,
    identityStore,
    new SharedLimiters({
      maxConcurrentOpenGraphFetches: 1,
      maxConcurrentImageJobs: 1,
      maxImageDownloadBytes: 10_000_000,
      httpTimeoutMs: 5000,
    }),
    runtime,
  );
  t.after(() => reader.stop());
  reader.onItem(() => undefined);
  reader.start();

  await new Promise<void>(resolve => {
    const check = setInterval(() => {
      if (runtime.operations.snapshot().counters.feedPollSucceeded > 0) {
        clearInterval(check);
        resolve();
      }
    }, 10);
  });

  const snapshot = runtime.operations.snapshot();
  assert.equal(snapshot.feedState, 'ok');
  assert.equal(snapshot.counters.feedPollSucceeded, 1);
});

const sampleFeedWithOneBadItem =
  '<?xml version="1.0"?><rss version="2.0"><channel><title>T</title><description>D</description><link>https://example.com</link><item><description>no title, only description</description><link>https://example.com/bad</link><guid>https://example.com/bad</guid><pubDate>Wed, 05 Aug 2026 09:00:00 GMT</pubDate></item></channel></rss>';

test('a single bad item is logged but does not affect feed health state', async t => {
  // Break caught: routing a per-item onItem failure through classifyFeedFailure/
  // recordFeedFailure would flip a healthy bot's feedState to 'failing' over one
  // malformed item, producing a false "Feed unavailable" alert - matching the
  // pre-migration feedsub-based behavior, where an 'item' handler rejection was
  // always a plain summary log, never a feed-health signal.
  const {server, port} = await startFeedResponseServer(200, sampleFeedWithOneBadItem);
  t.after(() => server.close());

  const dir = mkdtempSync(join(tmpdir(), 'feedreader-test-'));
  t.after(() => rmSync(dir, {recursive: true, force: true}));
  const store = new BotStore(join(dir, 'state.sqlite'));
  t.after(() => store.close());
  const identityStore = new BotStore(join(dir, 'identity.sqlite'));
  t.after(() => identityStore.close());
  const runtime = createRuntime();

  const reader = new FeedReader(
    'test-bot',
    'test-bot',
    new URL(`http://127.0.0.1:${port}/feed.xml`),
    60,
    {string: '$link'},
    store,
    identityStore,
    new SharedLimiters({
      maxConcurrentOpenGraphFetches: 1,
      maxConcurrentImageJobs: 1,
      maxImageDownloadBytes: 10_000_000,
      httpTimeoutMs: 5000,
    }),
    runtime,
  );
  t.after(() => reader.stop());
  // A title-less item is now skipped on purpose (see the MissingItemFieldError tests), so the
  // bad item here is one whose handling throws.
  reader.onItem(() => {
    throw new Error('database is not open');
  });
  reader.start();

  await new Promise<void>(resolve => {
    const check = setInterval(() => {
      if (runtime.operations.snapshot().counters.feedPollSucceeded > 0) {
        clearInterval(check);
        resolve();
      }
    }, 10);
  });

  const snapshot = runtime.operations.snapshot();
  assert.equal(snapshot.feedState, 'ok');
  assert.equal(snapshot.counters.feedPollFailed, 0);
  assert.equal(snapshot.counters.feedPollSucceeded, 1);
  assert.deepEqual(
    runtime.records.filter(record => record.level === 'summary').map(record => record.message),
    ['Item handling failed'],
  );
});

test('an empty feed still records a successful feed poll', async t => {
  const {server, port} = await startFeedResponseServer(200, emptyFeed);
  t.after(() => server.close());

  const dir = mkdtempSync(join(tmpdir(), 'feedreader-test-'));
  t.after(() => rmSync(dir, {recursive: true, force: true}));
  const store = new BotStore(join(dir, 'state.sqlite'));
  t.after(() => store.close());
  const identityStore = new BotStore(join(dir, 'identity.sqlite'));
  t.after(() => identityStore.close());
  const runtime = createRuntime();

  const reader = new FeedReader(
    'test-bot',
    'test-bot',
    new URL(`http://127.0.0.1:${port}/feed.xml`),
    60,
    {string: '$title'},
    store,
    identityStore,
    new SharedLimiters({
      maxConcurrentOpenGraphFetches: 1,
      maxConcurrentImageJobs: 1,
      maxImageDownloadBytes: 10_000_000,
      httpTimeoutMs: 5000,
    }),
    runtime,
  );
  t.after(() => reader.stop());
  reader.onItem(() => undefined);
  reader.start();

  await new Promise<void>(resolve => {
    const check = setInterval(() => {
      if (runtime.operations.snapshot().counters.feedPollSucceeded > 0) {
        clearInterval(check);
        resolve();
      }
    }, 10);
  });

  assert.equal(runtime.operations.snapshot().counters.feedPollSucceeded, 1);
});

test('a feed-fetch failure is recorded and logged per-bot, not an uncaught exception', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'feedreader-test-'));
  t.after(() => rmSync(dir, {recursive: true, force: true}));
  const store = new BotStore(join(dir, 'state.sqlite'));
  t.after(() => store.close());
  const identityStore = new BotStore(join(dir, 'identity.sqlite'));
  t.after(() => identityStore.close());
  const runtime = createRuntime();

  const reader = new FeedReader(
    'test-bot',
    'test-bot',
    new URL('http://127.0.0.1:1/feed.xml'), // unroutable port - always fails to fetch
    60,
    {string: '$title'},
    store,
    identityStore,
    new SharedLimiters({
      maxConcurrentOpenGraphFetches: 1,
      maxConcurrentImageJobs: 1,
      maxImageDownloadBytes: 10_000_000,
      httpTimeoutMs: 500,
      feedFetchTimeoutMs: 500,
    }),
    runtime,
  );
  t.after(() => reader.stop());
  reader.onItem(() => undefined);

  await assert.doesNotReject(async () => {
    reader.start();
    await new Promise<void>(resolve => {
      const check = setInterval(() => {
        if (runtime.operations.snapshot().counters.feedPollFailed > 0) {
          clearInterval(check);
          resolve();
        }
      }, 10);
    });
  });

  const snapshot = runtime.operations.snapshot();
  assert.equal(snapshot.feedState, 'failing');
  assert.equal(snapshot.counters.feedPollFailed, 1);
});

function startFailThenSucceedServer(
  failCount: number,
  successBody: string,
): Promise<{server: Server; port: number}> {
  let requests = 0;
  return new Promise(resolve => {
    const server = createServer((_req, res) => {
      requests++;
      if (requests <= failCount) {
        res.writeHead(500);
        res.end('fail');
      } else {
        res.writeHead(200, {'Content-Type': 'application/rss+xml'});
        res.end(successBody);
      }
    });
    server.listen(0, () => {
      const port = (server.address() as {port: number}).port;
      resolve({server, port});
    });
  });
}

test('feed failures are summarized once and a later poll records the exact recovery count', async t => {
  // Break caught: logging every failed poll creates an incident flood, while losing
  // the prior count makes a recovery impossible to assess from the summary line.
  const {server, port} = await startFailThenSucceedServer(2, sampleFeedWithOneItem);
  t.after(() => server.close());

  const dir = mkdtempSync(join(tmpdir(), 'feedreader-test-'));
  t.after(() => rmSync(dir, {recursive: true, force: true}));
  const store = new BotStore(join(dir, 'state.sqlite'));
  t.after(() => store.close());
  const identityStore = new BotStore(join(dir, 'identity.sqlite'));
  t.after(() => identityStore.close());
  const runtime = createRuntime();

  const reader = new FeedReader(
    'test-bot',
    'test-bot',
    new URL(`http://127.0.0.1:${port}/feed.xml`),
    1 / 300, // 200ms - a fractional-minute interval used only to make this test's
    // multiple poll cycles observable within a normal test timeout. Must stay >=
    // 0.002 minutes (120ms) - shared/feedSource/poller.ts now rejects anything smaller.
    {string: '$title'},
    store,
    identityStore,
    new SharedLimiters({
      maxConcurrentOpenGraphFetches: 1,
      maxConcurrentImageJobs: 1,
      maxImageDownloadBytes: 10_000_000,
      httpTimeoutMs: 500,
    }),
    runtime,
  );
  t.after(() => reader.stop());
  reader.onItem(() => undefined);

  await new Promise<void>(resolve => {
    const check = setInterval(() => {
      if (runtime.operations.snapshot().counters.feedPollSucceeded > 0) {
        clearInterval(check);
        resolve();
      }
    }, 10);
    reader.start();
  });

  const snapshot = runtime.operations.snapshot();
  assert.equal(snapshot.feedState, 'ok');
  assert.equal(snapshot.counters.feedPollFailed, 2);
  assert.equal(snapshot.counters.feedPollSucceeded, 1);
  assert.equal(snapshot.consecutiveFeedFailures, 0);
  assert.deepEqual(
    runtime.records.filter(record => record.level === 'summary').map(record => record.message),
    ['Feed unavailable (http-500)', 'Feed recovered after 2 failed poll(s)'],
  );
});

test('a successful Open Graph fetch records success', async t => {
  // Break caught: accepting the fetched Open Graph result without recording its
  // outcome makes the operations snapshot undercount successful enrichment.
  const {reader, runtime} = createInstrumentedReader(t, {
    config: {publishEmbed: true, embedType: 'card'},
    fetchOpenGraph: async () => ({
      ogTitle: 'Open Graph title',
      ogDescription: 'Open Graph description',
      ogUrl: 'https://example.test/canonical',
    }),
  });
  const emitted: unknown[] = [];
  reader.onItem(item => emitted.push(item));

  await handleItem(
    reader,
    normalizedItem({
      id: 'https://example.test/article',
      title: 'RSS title',
      link: 'https://example.test/article',
      description: 'RSS description',
      date: '2026-08-03T12:01:00.000Z',
    }),
  );

  assert.equal(runtime.operations.snapshot().counters.openGraphSucceeded, 1);
  assert.equal(runtime.operations.snapshot().counters.openGraphFallback, 0);
  assert.ok(
    runtime.records.some(
      record =>
        record.level === 'debug' && /Open Graph fetch completed in \d+ms/.test(record.message),
    ),
  );
  assert.deepEqual(emitted, [
    {
      title: 'RSS title',
      content: 'RSS title',
      facets: [],
      embed: {
        uri: 'https://example.test/canonical',
        title: 'Open Graph title',
        description: 'Open Graph description',
        imageUrl: undefined,
        imageAlt: undefined,
        type: 'card',
      },
      languages: undefined,
      itemDate: '2026-08-03T12:01:00.000Z',
      dedupeKey: computeDedupeKey('test-bot', 'https://example.test/article'),
    },
  ]);
});

test('a relative og:image is resolved against the page URL', async t => {
  const {reader} = createInstrumentedReader(t, {
    config: {publishEmbed: true, embedType: 'card'},
    fetchOpenGraph: async () => ({
      ogTitle: 'Open Graph title',
      ogImage: [{url: '/static/card.webp'}],
    }),
  });
  const emitted: ParsedItem[] = [];
  reader.onItem(item => emitted.push(item));

  await handleItem(
    reader,
    normalizedItem({
      id: 'https://example.test/article',
      title: 'RSS title',
      link: 'https://example.test/article',
      date: '2026-08-03T12:01:00.000Z',
    }),
  );

  assert.equal(emitted[0]?.embed?.imageUrl, 'https://example.test/static/card.webp');
});

const youtubeThumb = 'https://i.ytimg.com/vi/abc/hqdefault.jpg';

function oembedStub() {
  const calls: string[] = [];
  const fetchYouTubeOembed: typeof fetch = async input => {
    calls.push(String(input));
    return new Response(JSON.stringify({thumbnail_url: youtubeThumb}), {status: 200});
  };
  return {calls, fetchYouTubeOembed};
}

async function queuedImageUrl(
  t: {after(callback: () => void): void},
  link: string,
  fetchOpenGraph: () => Promise<unknown>,
  fetchYouTubeOembed: typeof fetch,
): Promise<string | undefined> {
  const {reader} = createInstrumentedReader(t, {
    config: {publishEmbed: true, embedType: 'card'},
    fetchOpenGraph,
    fetchYouTubeOembed,
  });
  const emitted: ParsedItem[] = [];
  reader.onItem(item => emitted.push(item));
  await handleItem(
    reader,
    normalizedItem({id: link, title: 'RSS title', link, date: '2026-08-03T12:01:00.000Z'}),
  );
  return emitted[0]?.embed?.imageUrl;
}

test('a YouTube link with no og:image gets the oEmbed thumbnail', async t => {
  const {calls, fetchYouTubeOembed} = oembedStub();
  const imageUrl = await queuedImageUrl(
    t,
    'https://www.youtube.com/watch?v=abc',
    async () => ({ogTitle: 'Consent'}),
    fetchYouTubeOembed,
  );
  assert.equal(imageUrl, youtubeThumb);
  assert.equal(calls.length, 1);
});

test('a YouTube link with an og:image keeps it and skips oEmbed', async t => {
  const {calls, fetchYouTubeOembed} = oembedStub();
  const imageUrl = await queuedImageUrl(
    t,
    'https://www.youtube.com/watch?v=abc',
    async () => ({ogTitle: 'T', ogImage: [{url: '/og.jpg'}]}),
    fetchYouTubeOembed,
  );
  assert.equal(imageUrl, 'https://www.youtube.com/og.jpg');
  assert.equal(calls.length, 0);
});

test('a YouTube link whose Open Graph fetch rejects still gets the oEmbed thumbnail', async t => {
  const {calls, fetchYouTubeOembed} = oembedStub();
  const imageUrl = await queuedImageUrl(
    t,
    'https://www.youtube.com/watch?v=abc',
    async () => {
      throw new Error('og down');
    },
    fetchYouTubeOembed,
  );
  assert.equal(imageUrl, youtubeThumb);
  assert.equal(calls.length, 1);
});

test('a non-YouTube link with no image does not call oEmbed', async t => {
  const {calls, fetchYouTubeOembed} = oembedStub();
  const imageUrl = await queuedImageUrl(
    t,
    'https://example.test/article',
    async () => ({ogTitle: 'T'}),
    fetchYouTubeOembed,
  );
  assert.equal(imageUrl, undefined);
  assert.equal(calls.length, 0);
});

test('a relative og:image resolves against the page Open Graph landed on, not the pre-redirect link', async t => {
  const imageUrl = await queuedImageUrl(
    t,
    'https://feeds.example.test/~r/article',
    async () => ({
      ogTitle: 'T',
      ogImage: [{url: '/img/card.jpg'}],
      pageUrl: 'https://site.example.test/post',
    }),
    oembedStub().fetchYouTubeOembed,
  );
  assert.equal(imageUrl, 'https://site.example.test/img/card.jpg');
});

test('a stale item is skipped before any Open Graph or oEmbed request', async t => {
  let openGraphCalls = 0;
  const {calls, fetchYouTubeOembed} = oembedStub();
  const {reader, store} = createInstrumentedReader(t, {
    // removeDuplicate used to skip the early staleness check entirely.
    config: {publishEmbed: true, embedType: 'card', removeDuplicate: true},
    fetchOpenGraph: async () => {
      openGraphCalls++;
      return {ogTitle: 'T'};
    },
    fetchYouTubeOembed,
  });
  store.writeCursor(new Date('2026-08-03T12:00:00.000Z'));
  const emitted: ParsedItem[] = [];
  reader.onItem(item => emitted.push(item));

  const link = 'https://www.youtube.com/watch?v=old';
  await handleItem(
    reader,
    normalizedItem({id: link, title: 'old', link, date: '2026-08-01T00:00:00.000Z'}),
  );

  assert.equal(openGraphCalls, 0);
  assert.equal(calls.length, 0);
  assert.equal(emitted.length, 0);
});

test('the oEmbed lookup runs under the shared Open Graph limit and logs why it failed', async t => {
  const fetchYouTubeOembed: typeof fetch = async () => new Response('{}', {status: 500});
  const {reader, runtime} = createInstrumentedReader(t, {
    config: {publishEmbed: true, embedType: 'card'},
    fetchOpenGraph: async () => ({ogTitle: 'Consent'}),
    fetchYouTubeOembed,
  });
  const limiters = (reader as unknown as {sharedLimiters: SharedLimiters}).sharedLimiters;
  const withOgLimit = limiters.withOgLimit.bind(limiters);
  let limited = 0;
  limiters.withOgLimit = (fn, debug) => {
    limited++;
    return withOgLimit(fn, debug);
  };

  const link = 'https://www.youtube.com/watch?v=abc';
  await handleItem(
    reader,
    normalizedItem({id: link, title: 'T', link, date: '2026-08-03T12:01:00.000Z'}),
  );

  assert.equal(limited, 2); // the Open Graph fetch, then the oEmbed lookup
  assert.ok(
    runtime.records.some(
      r => r.message.includes('No YouTube thumbnail') && r.message.includes('HTTP 500'),
    ),
  );
});

const cardImage = 'https://cardyb.bsky.app/v1/image?url=https%3A%2F%2Fimages.example.test%2Fa.jpg';

// Bluesky's card service (cardyb): what the Bluesky app asks when a link is pasted.
function cardServiceStub(body: Record<string, unknown> | null, status = 200) {
  const calls: string[] = [];
  const fetchCardService: typeof fetch = async input => {
    calls.push(String(input));
    return new Response(body === null ? 'not json' : JSON.stringify(body), {status});
  };
  return {calls, fetchCardService};
}

async function queuedEmbed(
  t: {after(callback: () => void): void},
  fetchOpenGraph: () => Promise<unknown>,
  fetchCardService: typeof fetch,
) {
  const {reader} = createInstrumentedReader(t, {
    config: {publishEmbed: true, embedType: 'card'},
    fetchOpenGraph,
    fetchCardService,
  });
  const emitted: ParsedItem[] = [];
  reader.onItem(item => emitted.push(item));
  await handleItem(
    reader,
    normalizedItem({
      id: 'https://www.lecho.be/r/t/1/id/1',
      title: 'Feed title',
      link: 'https://www.lecho.be/r/t/1/id/1',
      date: '2026-08-03T12:01:00.000Z',
    }),
  );
  return emitted[0]?.embed;
}

test('when the page refuses the bot, the card takes title, description and image from the card service', async t => {
  // Live: lecho.be and demorgen.be answer 403 to the fleet while the Bluesky app gets full cards.
  const {calls, fetchCardService} = cardServiceStub({
    error: '',
    url: 'https://www.lecho.behttps//garbled',
    title: 'Real headline',
    description: 'Real summary',
    image: cardImage,
  });
  const embed = await queuedEmbed(
    t,
    async () => {
      throw new Error('403 Forbidden');
    },
    fetchCardService,
  );

  assert.equal(embed?.uri, 'https://www.lecho.be/r/t/1/id/1'); // never the service's url field
  assert.equal(embed?.title, 'Real headline');
  assert.equal(embed?.description, 'Real summary');
  assert.equal(embed?.imageUrl, cardImage);
  assert.equal(calls.length, 1);
  assert.match(
    calls[0]!,
    /^https:\/\/cardyb\.bsky\.app\/v1\/extract\?url=https%3A%2F%2Fwww\.lecho\.be/,
  );
});

test('when the page loads but has no image, only the image comes from the card service', async t => {
  const {calls, fetchCardService} = cardServiceStub({error: '', title: 'Other', image: cardImage});
  const embed = await queuedEmbed(t, async () => ({ogTitle: 'Page title'}), fetchCardService);

  assert.equal(embed?.title, 'Page title');
  assert.equal(embed?.imageUrl, cardImage);
  assert.equal(calls.length, 1);
});

test('the card service is not asked when the page already gives an image', async t => {
  const {calls, fetchCardService} = cardServiceStub({error: '', image: cardImage});
  const embed = await queuedEmbed(
    t,
    async () => ({ogTitle: 'T', ogImage: [{url: 'https://www.lecho.be/og.jpg'}]}),
    fetchCardService,
  );

  assert.equal(embed?.imageUrl, 'https://www.lecho.be/og.jpg');
  assert.equal(calls.length, 0);
});

test('a failing or empty card service answer leaves today’s fallback card unchanged', async t => {
  for (const stub of [
    cardServiceStub({error: 'blocked'}),
    cardServiceStub(null),
    cardServiceStub({error: ''}, 500),
    cardServiceStub({error: '', image: 'javascript:alert(1)'}), // only https images are used
  ]) {
    const embed = await queuedEmbed(
      t,
      async () => {
        throw new Error('403');
      },
      stub.fetchCardService,
    );
    assert.equal(embed?.title, 'Feed title');
    assert.equal(embed?.imageUrl, undefined);
  }
});

test('resolveCardImage tries the card service image when the stored image fails to download', async t => {
  const {calls, fetchCardService} = cardServiceStub({error: '', image: cardImage});
  const {reader} = createInstrumentedReader(t, {fetchCardService});
  const downloads: string[] = [];
  reader.resolveEmbedImage = async url => {
    downloads.push(url);
    return url === cardImage ? {data: Buffer.from('card'), width: 800} : undefined;
  };

  const image = await reader.resolveCardImage({
    uri: 'https://www.demorgen.be/a',
    title: 'T',
    imageUrl: 'https://dead.example.test/x.jpg',
  });

  assert.equal(image?.toString(), 'card');
  assert.deepEqual(downloads, ['https://dead.example.test/x.jpg', cardImage]);
  assert.equal(calls.length, 1);
});

test('resolveCardImage falls back to the YouTube thumbnail when the stored image fails to download', async t => {
  const {calls, fetchYouTubeOembed} = oembedStub();
  const {reader} = createInstrumentedReader(t, {fetchYouTubeOembed});
  const downloads: string[] = [];
  reader.resolveEmbedImage = async url => {
    downloads.push(url);
    return url === youtubeThumb ? {data: Buffer.from('thumb'), width: 800} : undefined;
  };

  const image = await reader.resolveCardImage({
    uri: 'https://www.youtube.com/watch?v=abc',
    title: 'T',
    imageUrl: 'https://dead.example.test/x.jpg',
  });

  assert.equal(image?.toString(), 'thumb');
  assert.deepEqual(downloads, ['https://dead.example.test/x.jpg', youtubeThumb]);
  assert.equal(calls.length, 1);
});

test('resolveCardImage does not retry a failed thumbnail or look up non-YouTube cards', async t => {
  const {calls, fetchYouTubeOembed} = oembedStub();
  const {reader} = createInstrumentedReader(t, {fetchYouTubeOembed});
  const downloads: string[] = [];
  reader.resolveEmbedImage = async url => {
    downloads.push(url);
    return undefined;
  };

  const youtube = await reader.resolveCardImage({
    uri: 'https://www.youtube.com/watch?v=abc',
    title: 'T',
    imageUrl: youtubeThumb,
  });
  const other = await reader.resolveCardImage({
    uri: 'https://example.test/article',
    title: 'T',
    imageUrl: 'https://example.test/x.jpg',
  });

  assert.equal(youtube, undefined);
  assert.equal(other, undefined);
  assert.deepEqual(downloads, [youtubeThumb, 'https://example.test/x.jpg']);
  assert.equal(calls.length, 1); // only the YouTube card asked oEmbed
});

const feedImage = 'https://media.example.test/140.jpg';
const ogImage = 'https://www.example.test/og.jpg';

async function queuedSmallImageEmbed(
  t: {after(callback: () => void): void},
  options: {
    imageWidth?: number;
    fetchOpenGraph: () => Promise<unknown>;
    fetchCardService?: typeof fetch;
  },
) {
  const {reader} = createInstrumentedReader(t, {
    config: {publishEmbed: true, embedType: 'card'},
    fetchOpenGraph: options.fetchOpenGraph,
    fetchCardService: options.fetchCardService,
  });
  const emitted: ParsedItem[] = [];
  reader.onItem(item => emitted.push(item));
  await handleItem(
    reader,
    normalizedItem({
      link: 'https://www.example.test/a',
      date: '2026-08-03T12:01:00.000Z',
      imageUrl: feedImage,
      ...(options.imageWidth === undefined ? {} : {imageWidth: options.imageWidth}),
    }),
  );
  return emitted[0]?.embed;
}

test('a small feed image keeps first place and records the og:image as an alternative', async t => {
  const embed = await queuedSmallImageEmbed(t, {
    imageWidth: 140,
    fetchOpenGraph: async () => ({ogTitle: 'T', ogImage: [{url: ogImage}]}),
  });

  assert.equal(embed?.imageUrl, feedImage);
  assert.deepEqual(embed?.altImageUrls, [ogImage]);
});

test('a feed image with no declared width records the og:image and never asks the card service', async t => {
  const {calls, fetchCardService} = cardServiceStub({error: '', image: cardImage});
  const embed = await queuedSmallImageEmbed(t, {
    fetchOpenGraph: async () => ({ogTitle: 'T', ogImage: [{url: ogImage}]}),
    fetchCardService,
  });

  assert.equal(embed?.imageUrl, feedImage);
  assert.deepEqual(embed?.altImageUrls, [ogImage]);
  assert.equal(calls.length, 0);
});

test('a declared-small feed image with Open Graph ok makes no card-service call', async t => {
  const {calls, fetchCardService} = cardServiceStub({error: '', image: cardImage});
  const embed = await queuedSmallImageEmbed(t, {
    imageWidth: 140,
    fetchOpenGraph: async () => ({ogTitle: 'T', ogImage: [{url: ogImage}]}),
    fetchCardService,
  });

  assert.deepEqual(embed?.altImageUrls, [ogImage]);
  assert.equal(calls.length, 0);
});

test('a large declared feed image records no alternatives and never asks the card service', async t => {
  const {calls, fetchCardService} = cardServiceStub({error: '', image: cardImage});
  const embed = await queuedSmallImageEmbed(t, {
    imageWidth: 1200,
    fetchOpenGraph: async () => ({ogTitle: 'T', ogImage: [{url: ogImage}]}),
    fetchCardService,
  });

  assert.equal(embed?.imageUrl, feedImage);
  assert.equal(embed?.altImageUrls, undefined);
  assert.equal(calls.length, 0);
});

test('a small feed image on a page that refuses the bot gets the card service image as alternative', async t => {
  const {calls, fetchCardService} = cardServiceStub({error: '', image: cardImage});
  const embed = await queuedSmallImageEmbed(t, {
    imageWidth: 140,
    fetchOpenGraph: async () => {
      throw new Error('403 Forbidden');
    },
    fetchCardService,
  });

  assert.equal(embed?.imageUrl, feedImage);
  assert.deepEqual(embed?.altImageUrls, [cardImage]);
  assert.equal(calls.length, 1);
});

test('alternatives are de-duplicated against the feed image and each other', async t => {
  const sameAsOg = cardServiceStub({error: '', image: ogImage});
  const embed = await queuedSmallImageEmbed(t, {
    imageWidth: 140,
    fetchOpenGraph: async () => ({ogTitle: 'T', ogImage: [{url: ogImage}]}),
    fetchCardService: sameAsOg.fetchCardService,
  });
  assert.deepEqual(embed?.altImageUrls, [ogImage]);

  const sameAsFeed = cardServiceStub({error: '', image: feedImage});
  const none = await queuedSmallImageEmbed(t, {
    imageWidth: 140,
    fetchOpenGraph: async () => ({ogTitle: 'T', ogImage: [{url: feedImage}]}),
    fetchCardService: sameAsFeed.fetchCardService,
  });
  assert.equal(none?.altImageUrls, undefined);
});

// Serves solid JPEGs whose width is the request path: /140.jpg is 140 px wide.
async function startSizedImageServer(t: {after(callback: () => void): void}) {
  const requests: string[] = [];
  const server = createServer(async (req, res) => {
    requests.push(req.url ?? '');
    const width = Number(/^\/(\d+)\.jpg$/.exec(req.url ?? '')?.[1]);
    if (!width) {
      res.writeHead(404);
      res.end();
      return;
    }
    const body = await new Jimp({width, height: 50, color: 0x336699ff}).getBuffer(JimpMime.jpeg);
    res.writeHead(200, {'Content-Type': 'image/jpeg'});
    res.end(body);
  });
  await new Promise<void>(resolve => server.listen(0, resolve));
  t.after(() => server.close());
  const base = `http://127.0.0.1:${(server.address() as {port: number}).port}`;
  return {base, requests};
}

async function jpegWidth(image: Buffer | undefined): Promise<number | undefined> {
  return image ? (await Jimp.read(image)).bitmap.width : undefined;
}

test('resolveCardImage replaces a 140-px feed image with a wide alternative, shrunk to 800 px', async t => {
  const {base, requests} = await startSizedImageServer(t);
  const {reader, runtime} = createInstrumentedReader(t);

  const image = await reader.resolveCardImage({
    uri: 'https://www.example.test/a',
    title: 'T',
    imageUrl: `${base}/140.jpg`,
    altImageUrls: [`${base}/1100.jpg`, `${base}/2000.jpg`],
  });

  assert.equal(await jpegWidth(image), 800);
  assert.deepEqual(requests, ['/140.jpg', '/1100.jpg']); // stops at the first sharp one
  const log = runtime.records.find(record => /^Card image/.test(record.message));
  assert.equal(log?.level, 'verbose');
  assert.equal(
    log?.message,
    'Card image 1100px from og:image (127.0.0.1) instead of 140px feed image',
  );
});

test('resolveCardImage keeps the widest image when no alternative is sharp, at its native size', async t => {
  const {base, requests} = await startSizedImageServer(t);
  const {reader} = createInstrumentedReader(t);

  const image = await reader.resolveCardImage({
    uri: 'https://www.example.test/a',
    title: 'T',
    imageUrl: `${base}/140.jpg`,
    altImageUrls: [`${base}/300.jpg`, `${base}/200.jpg`],
  });

  assert.equal(await jpegWidth(image), 300);
  assert.deepEqual(requests, ['/140.jpg', '/300.jpg', '/200.jpg']);
});

test('resolveCardImage downloads no alternative when the feed image is already sharp', async t => {
  const {base, requests} = await startSizedImageServer(t);
  const {reader} = createInstrumentedReader(t);

  const image = await reader.resolveCardImage({
    uri: 'https://www.example.test/a',
    title: 'T',
    imageUrl: `${base}/700.jpg`,
    altImageUrls: [`${base}/1100.jpg`],
  });

  assert.equal(await jpegWidth(image), 700);
  assert.deepEqual(requests, ['/700.jpg']);
});

test('resolveCardImage downloads at most two alternatives', async t => {
  const {base, requests} = await startSizedImageServer(t);
  const {reader} = createInstrumentedReader(t);

  await reader.resolveCardImage({
    uri: 'https://www.example.test/a',
    title: 'T',
    imageUrl: `${base}/140.jpg`,
    altImageUrls: [`${base}/200.jpg`, `${base}/300.jpg`, `${base}/1100.jpg`],
  });

  assert.deepEqual(requests, ['/140.jpg', '/200.jpg', '/300.jpg']);
});

test('resolveCardImage ignores a malformed stored altImageUrls and filters non-strings', async t => {
  const {base, requests} = await startSizedImageServer(t);
  const {reader} = createInstrumentedReader(t);
  const embed = (altImageUrls: unknown) => ({
    uri: 'https://www.example.test/a',
    title: 'T',
    imageUrl: `${base}/140.jpg`,
    altImageUrls: altImageUrls as string[],
  });

  assert.equal(await jpegWidth(await reader.resolveCardImage(embed(42))), 140);
  assert.equal(await jpegWidth(await reader.resolveCardImage(embed({length: 3}))), 140);
  assert.deepEqual(requests, ['/140.jpg', '/140.jpg']);

  requests.length = 0;
  const mixed = await reader.resolveCardImage(embed([null, 7, '', `${base}/1100.jpg`]));
  assert.equal(await jpegWidth(mixed), 800);
  assert.deepEqual(requests, ['/140.jpg', '/1100.jpg']);
});

test('resolveCardImage with a failing primary ignores altImageUrls and asks the card service', async t => {
  const {base, requests} = await startSizedImageServer(t);
  const {calls, fetchCardService} = cardServiceStub({error: '', image: cardImage});
  const {reader} = createInstrumentedReader(t, {fetchCardService});

  const image = await reader.resolveCardImage({
    uri: 'https://www.example.test/a',
    title: 'T',
    imageUrl: `${base}/missing.jpg`,
    altImageUrls: [`${base}/1100.jpg`],
  });

  // Frozen fallback path: the stored alternative is never tried; a fresh card lookup is made
  // (its https image is not downloadable offline here, so the result is undefined).
  assert.equal(image, undefined);
  assert.equal(calls.length, 1);
  assert.ok(!requests.includes('/1100.jpg'));
});

test('a javascript: og:image is dropped, not queued', async t => {
  const {reader} = createInstrumentedReader(t, {
    config: {publishEmbed: true, embedType: 'card'},
    fetchOpenGraph: async () => ({
      ogTitle: 'Open Graph title',
      ogImage: [{url: 'javascript:alert(1)'}],
    }),
  });
  const emitted: ParsedItem[] = [];
  reader.onItem(item => emitted.push(item));

  await handleItem(
    reader,
    normalizedItem({
      id: 'https://example.test/article-2',
      title: 'RSS title',
      link: 'https://example.test/article-2',
      date: '2026-08-03T12:01:00.000Z',
    }),
  );

  assert.equal(emitted[0]?.embed?.imageUrl, undefined);
});

test('a rejected Open Graph fetch records fallback without leaking item details to summary logs', async t => {
  // Break caught: a rejected enrichment request must retain today's RSS-derived
  // embed fallback, but leaking its URL/title/error to summary logs exposes noisy
  // operational detail and makes a harmless fallback look like a feed outage.
  const itemUrl = 'https://private.example.test/article';
  const itemTitle = 'Sensitive RSS title';
  const rawError = 'upstream token should stay debug-only';
  const {reader, runtime} = createInstrumentedReader(t, {
    config: {publishEmbed: true, embedType: 'card'},
    fetchOpenGraph: async () => {
      throw new Error(rawError);
    },
  });
  const emitted: ParsedItem[] = [];
  reader.onItem(item => emitted.push(item));

  await handleItem(
    reader,
    normalizedItem({
      id: itemUrl,
      title: itemTitle,
      link: itemUrl,
      description: 'RSS fallback description',
      date: '2026-08-03T12:01:00.000Z',
    }),
  );

  assert.deepEqual(emitted[0]!.embed, {
    uri: itemUrl,
    title: itemTitle,
    description: 'RSS fallback description',
    imageUrl: undefined,
    imageAlt: undefined,
    type: 'card',
  });
  assert.equal(runtime.operations.snapshot().counters.openGraphSucceeded, 0);
  assert.equal(runtime.operations.snapshot().counters.openGraphFallback, 1);

  const summaries = runtime.records.filter(record => record.level === 'summary');
  assert.equal(summaries.length, 0);
  assert.equal(
    summaries.some(record =>
      [itemUrl, itemTitle, rawError].some(sensitiveDetail =>
        record.message.includes(sensitiveDetail),
      ),
    ),
    false,
  );
  assert.ok(
    runtime.records.some(
      record =>
        record.level === 'verbose' &&
        record.message.includes(itemUrl) &&
        record.message.includes(itemTitle),
    ),
  );
  assert.ok(
    runtime.records.some(record => record.level === 'debug' && record.message.includes(rawError)),
  );
});

test('an Open Graph rejection with undefined still records fallback and returns the RSS embed', async t => {
  // Break caught: using an optional error field as the result discriminant turns
  // Promise.reject(undefined) into a false success, so fallback data is lost.
  const itemUrl = 'https://example.test/undefined-rejection';
  const {reader, runtime} = createInstrumentedReader(t, {
    config: {publishEmbed: true, embedType: 'card'},
    fetchOpenGraph: async () => Promise.reject(undefined),
  });
  const emitted: ParsedItem[] = [];
  reader.onItem(item => emitted.push(item));

  await handleItem(
    reader,
    normalizedItem({
      id: itemUrl,
      title: 'RSS fallback title',
      link: itemUrl,
      description: 'RSS fallback description',
      date: '2026-08-03T12:01:00.000Z',
    }),
  );

  assert.deepEqual(emitted[0]!.embed, {
    uri: itemUrl,
    title: 'RSS fallback title',
    description: 'RSS fallback description',
    imageUrl: undefined,
    imageAlt: undefined,
    type: 'card',
  });
  const counters = runtime.operations.snapshot().counters;
  assert.equal(counters.openGraphSucceeded, 0);
  assert.equal(counters.openGraphFallback, 1);
});

function startFixedResponseServer(body: Buffer): Promise<{server: Server; port: number}> {
  return new Promise(resolve => {
    const server = createServer((_req, res) => {
      res.writeHead(200, {'Content-Type': 'image/jpeg'});
      res.end(body);
    });
    server.listen(0, () => {
      const port = (server.address() as {port: number}).port;
      resolve({server, port});
    });
  });
}

test('resolveEmbedImage returns undefined when the response exceeds maxImageDownloadBytes', async t => {
  const {server, port} = await startFixedResponseServer(Buffer.alloc(2000));
  t.after(() => server.close());

  const dir = mkdtempSync(join(tmpdir(), 'feedreader-test-'));
  t.after(() => rmSync(dir, {recursive: true, force: true}));
  const store = new BotStore(join(dir, 'state.sqlite'));
  t.after(() => store.close());
  const identityStore = new BotStore(join(dir, 'identity.sqlite'));
  t.after(() => identityStore.close());

  const sharedLimiters = new SharedLimiters({
    maxConcurrentOpenGraphFetches: 1,
    maxConcurrentImageJobs: 1,
    maxImageDownloadBytes: 1000,
    httpTimeoutMs: 5000,
  });

  const runtime = createRuntime();
  const reader = new FeedReader(
    'test-bot',
    'test-bot',
    new URL(`http://127.0.0.1:${port}/feed.xml`),
    5,
    {string: '$title'},
    store,
    identityStore,
    sharedLimiters,
    runtime,
  );

  const result = await reader.resolveEmbedImage(`http://127.0.0.1:${port}/image.jpg`);
  assert.equal(result, undefined);
  assert.ok(
    runtime.records.some(
      record => record.level === 'debug' && /image download failed/i.test(record.message),
    ),
  );
  assert.ok(
    runtime.records.some(
      record =>
        record.level === 'debug' && /image download completed in \d+ms/i.test(record.message),
    ),
  );
});

test('resolveEmbedImage succeeds when the response is within maxImageDownloadBytes', async t => {
  // Must be real, decodable JPEG bytes: resolveEmbedImage feeds the response body
  // through jimp to resize it, and jimp rejects arbitrary/zero-filled bytes as
  // "Could not find MIME for Buffer" regardless of whether the size cap passed.
  const image = new Jimp({width: 2, height: 2, color: 0xff0000ff});
  const imageBuffer = await image.getBuffer(JimpMime.jpeg);

  const {server, port} = await startFixedResponseServer(imageBuffer);
  t.after(() => server.close());

  const dir = mkdtempSync(join(tmpdir(), 'feedreader-test-'));
  t.after(() => rmSync(dir, {recursive: true, force: true}));
  const store = new BotStore(join(dir, 'state.sqlite'));
  t.after(() => store.close());
  const identityStore = new BotStore(join(dir, 'identity.sqlite'));
  t.after(() => identityStore.close());

  const sharedLimiters = new SharedLimiters({
    maxConcurrentOpenGraphFetches: 1,
    maxConcurrentImageJobs: 1,
    maxImageDownloadBytes: 10_000_000,
    httpTimeoutMs: 5000,
  });

  const reader = new FeedReader(
    'test-bot',
    'test-bot',
    new URL(`http://127.0.0.1:${port}/feed.xml`),
    5,
    {string: '$title'},
    store,
    identityStore,
    sharedLimiters,
    createRuntime(),
  );

  const result = await reader.resolveEmbedImage(`http://127.0.0.1:${port}/image.jpg`);
  assert.ok(result, 'a within-cap image should resolve to a Buffer, not undefined');
});

test('resolveEmbedImage retries once when the first download fails (flaky CDN edge)', async t => {
  // Mirrors middleeasteye.net: the first request gets a 404 although the image exists, the next
  // identical request gets it from cache.
  const jpeg = await new Jimp({width: 2, height: 2, color: 0xff0000ff}).getBuffer(JimpMime.jpeg);
  let requests = 0;
  const server = createServer((_req, res) => {
    requests++;
    if (requests === 1) {
      res.writeHead(404, {'cache-control': 'no-store'});
      res.end();
      return;
    }
    res.writeHead(200, {'Content-Type': 'image/jpeg'});
    res.end(jpeg);
  });
  await new Promise<void>(resolve => server.listen(0, resolve));
  t.after(() => server.close());
  const port = (server.address() as {port: number}).port;
  const {reader} = createInstrumentedReader(t);

  const result = await reader.resolveEmbedImage(`http://127.0.0.1:${port}/image.jpg`);

  assert.ok(result, 'the retried download should resolve to a Buffer');
  assert.equal(requests, 2);
});

test('resolveEmbedImage gives up after one retry for an image that is really gone', async t => {
  let requests = 0;
  const server = createServer((_req, res) => {
    requests++;
    res.writeHead(404);
    res.end();
  });
  await new Promise<void>(resolve => server.listen(0, resolve));
  t.after(() => server.close());
  const port = (server.address() as {port: number}).port;
  const {reader} = createInstrumentedReader(t);

  assert.equal(await reader.resolveEmbedImage(`http://127.0.0.1:${port}/gone.jpg`), undefined);
  assert.equal(requests, 2);
});

test('resolveEmbedImage decodes a WebP image and returns a JPEG buffer', async t => {
  const {server, port} = await startFixedResponseServer(WEBP_4X4);
  t.after(() => server.close());

  const dir = mkdtempSync(join(tmpdir(), 'feedreader-test-'));
  t.after(() => rmSync(dir, {recursive: true, force: true}));
  const store = new BotStore(join(dir, 'state.sqlite'));
  t.after(() => store.close());
  const identityStore = new BotStore(join(dir, 'identity.sqlite'));
  t.after(() => identityStore.close());

  const sharedLimiters = new SharedLimiters({
    maxConcurrentOpenGraphFetches: 1,
    maxConcurrentImageJobs: 1,
    maxImageDownloadBytes: 10_000_000,
    httpTimeoutMs: 5000,
  });

  const reader = new FeedReader(
    'test-bot',
    'test-bot',
    new URL(`http://127.0.0.1:${port}/feed.xml`),
    5,
    {string: '$title'},
    store,
    identityStore,
    sharedLimiters,
    createRuntime(),
  );

  const result = await reader.resolveEmbedImage(`http://127.0.0.1:${port}/image.webp`);
  assert.ok(result, 'a WebP image should resolve to a Buffer, not undefined');
  assert.equal(result.data[0], 0xff); // re-encoded as JPEG
  assert.equal(result.data[1], 0xd8);
});

function summaries(records: LogRecord[]): string[] {
  return records.filter(record => record.level === 'summary').map(record => record.message);
}

async function waitFor(done: () => boolean, timeoutMs = 5000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!done()) {
    if (Date.now() > deadline) throw new Error('waitFor timed out');
    await new Promise(resolve => setTimeout(resolve, 10));
  }
}

test('the feed fetch uses feedFetchTimeoutMs (30 s by default), not httpTimeoutMs', async t => {
  for (const [configured, expected] of [
    [undefined, 30_000],
    [45_000, 45_000],
  ] as const) {
    const timeouts: number[] = [];
    const {reader} = createInstrumentedReader(t, {
      feedFetchTimeoutMs: configured,
      fetchFeedBody: async (_url, timeoutMs) => {
        timeouts.push(timeoutMs);
        return sampleFeedWithOneItem;
      },
    });
    t.after(() => reader.stop());
    reader.onItem(() => undefined);
    reader.start();
    await waitFor(() => timeouts.length > 0);
    reader.stop();
    assert.deepEqual(timeouts, [expected]);
  }
});

test('the Open Graph fetch keeps httpTimeoutMs when feedFetchTimeoutMs is set', async t => {
  const timeouts: number[] = [];
  const {reader} = createInstrumentedReader(t, {
    feedFetchTimeoutMs: 45_000,
    config: {publishEmbed: true, embedType: 'card'},
    fetchOpenGraph: async (_url, _userAgent, timeoutMs) => {
      timeouts.push(timeoutMs);
      return {ogTitle: 'T'};
    },
  });
  reader.onItem(() => undefined);
  await handleItem(reader, normalizedItem({date: '2026-08-03T12:01:00.000Z'}));
  assert.deepEqual(timeouts, [5000]);
});

test('a feed that keeps failing logs one reminder per hour, then its recovery', async t => {
  const start = Date.parse('2026-12-29T10:00:00.000Z');
  let now = new Date(start);
  let fetches = 0;
  const {reader, runtime} = createInstrumentedReader(t, {
    now: () => now,
    fetchIntervalMinutes: 1 / 300, // 200 ms: the poller's floor is 0.002 minutes
    fetchFeedBody: async () => {
      // Each poll lands 25 minutes after the previous one: 0, 25, 50, 75, ... minutes.
      now = new Date(start + fetches * 25 * 60_000);
      fetches++;
      if (fetches <= 7) {
        // The shape axios really throws on a timeout.
        throw Object.assign(new Error('timeout of 30000ms exceeded'), {code: 'ECONNABORTED'});
      }
      return sampleFeedWithOneItem;
    },
  });
  t.after(() => reader.stop());
  reader.onItem(() => undefined);
  reader.start();
  await waitFor(() => runtime.operations.snapshot().counters.feedPollSucceeded > 0);
  reader.stop();

  assert.deepEqual(summaries(runtime.records), [
    'Feed unavailable (timeout)',
    'Feed still failing after 4 polls (timeout)',
    'Feed still failing after 7 polls (timeout)',
    'Feed recovered after 7 failed poll(s)',
  ]);
});

test('an item without a title is skipped before any Open Graph fetch, logged once, and not retried', async t => {
  let openGraphCalls = 0;
  const {reader, runtime, store} = createInstrumentedReader(t, {
    config: {string: '$title $link', publishEmbed: true, embedType: 'card'},
    fetchOpenGraph: async () => {
      openGraphCalls++;
      return {ogTitle: 'T'};
    },
  });
  const emitted: ParsedItem[] = [];
  reader.onItem(parsed => emitted.push(parsed));
  const link = 'https://news.example.org/en/item-1?utm_source=feed&token=abc';
  const item = normalizedItem({
    id: link,
    title: undefined,
    link,
    date: '2026-08-03T12:01:00.000Z',
  });

  await handleItem(reader, item);
  assert.equal(openGraphCalls, 0);
  assert.equal(emitted.length, 0);
  assert.deepEqual(summaries(runtime.records), [
    'Skipping item without a title: news.example.org/en/item-1',
  ]);
  assert.equal(store.seenValueExists(computeDedupeKey('test-bot', link)), true);

  await handleItem(reader, item);
  assert.equal(openGraphCalls, 0);
  assert.equal(emitted.length, 0);
  assert.equal(summaries(runtime.records).length, 1);
  assert.equal(
    runtime.records.some(record => record.message.includes('Item handling failed')),
    false,
  );
});

test('a link-less item with publishEmbed is skipped before any Open Graph fetch, logged once', async t => {
  let openGraphCalls = 0;
  const {reader, runtime} = createInstrumentedReader(t, {
    config: {string: '$title', publishEmbed: true, embedType: 'card'},
    fetchOpenGraph: async () => {
      openGraphCalls++;
      return {ogTitle: 'T'};
    },
  });
  const emitted: ParsedItem[] = [];
  reader.onItem(parsed => emitted.push(parsed));
  const item = normalizedItem({
    id: 'guid-without-link',
    title: 'Has a title',
    link: undefined,
    date: '2026-08-03T12:01:00.000Z',
  });

  await handleItem(reader, item);
  await handleItem(reader, item);
  assert.equal(openGraphCalls, 0);
  assert.equal(emitted.length, 0);
  assert.equal(summaries(runtime.records).length, 1);
  assert.match(summaries(runtime.records)[0] ?? '', /^Skipping item without a link/);
  assert.equal(
    runtime.records.some(record => record.message.includes('Item handling failed')),
    false,
  );
});

test('an item skipped for its missing title does not block a bot sharing the identity', async t => {
  const first = createInstrumentedReader(t, {botId: 'bot-a', identifier: 'shared.example'});
  const second = createInstrumentedReader(t, {
    botId: 'bot-b',
    identifier: 'shared.example',
    identityStore: first.identityStore,
    config: {string: '$link'},
  });
  const emitted: ParsedItem[] = [];
  first.reader.onItem(parsed => emitted.push(parsed));
  second.reader.onItem(parsed => emitted.push(parsed));
  const item = normalizedItem({title: undefined, date: '2026-08-03T12:01:00.000Z'});

  await handleItem(first.reader, item);
  await handleItem(second.reader, item);

  assert.deepEqual(
    emitted.map(parsed => parsed.content),
    ['https://example.com/default-item'],
  );
});

test('an item with a title whose handling fails transiently is retried, Open Graph included', async t => {
  let openGraphCalls = 0;
  const {reader, runtime} = createInstrumentedReader(t, {
    config: {publishEmbed: true, embedType: 'card'},
    fetchOpenGraph: async () => {
      openGraphCalls++;
      throw new Error('socket hang up');
    },
  });
  const item = normalizedItem({date: '2026-08-03T12:01:00.000Z'});
  reader.onItem(() => {
    throw new Error('database is not open');
  });
  await assert.rejects(handleItem(reader, item), /database is not open/);

  const emitted: ParsedItem[] = [];
  reader.onItem(parsed => emitted.push(parsed));
  await handleItem(reader, item);

  assert.equal(openGraphCalls, 2);
  assert.equal(emitted.length, 1);
  assert.equal(emitted[0]?.embed?.title, 'Default Title');
  assert.equal(
    summaries(runtime.records).some(message => message.startsWith('Skipping item')),
    false,
  );
});
