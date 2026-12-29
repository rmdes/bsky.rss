import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import type {Server} from 'node:http';
import {readFileSync} from 'node:fs';
import {join} from 'node:path';
import {createFeedSource} from './index.ts';
import type {NormalizedItem} from './types.ts';

function fixture(path: string): string {
  return readFileSync(join(import.meta.dirname, '../../test-fixtures', path), 'utf-8');
}

function startFeedServer(body: string): Promise<{server: Server; port: number}> {
  return new Promise(resolve => {
    const server = createServer((_req, res) => {
      res.writeHead(200, {'Content-Type': 'application/rss+xml'});
      res.end(body);
    });
    server.listen(0, () => {
      const port = (server.address() as {port: number}).port;
      resolve({server, port});
    });
  });
}

test('createFeedSource polls immediately on start and delivers every item', async t => {
  const {server, port} = await startFeedServer(fixture('rss/sample-feed.xml'));
  t.after(() => server.close());

  const source = createFeedSource(new URL(`http://127.0.0.1:${port}/feed.xml`), 60);
  t.after(() => source.stop());

  const items: NormalizedItem[] = [];
  const batches: NormalizedItem[][] = [];
  await new Promise<void>(resolve => {
    source.start({
      onItems: batch => {
        batches.push(batch);
        resolve();
      },
      onItem: async item => {
        items.push(item);
      },
      onError: err => assert.fail(`unexpected error: ${err.message}`),
    });
  });

  assert.equal(batches.length, 1);
  assert.equal(batches[0]?.length, 3);
  assert.equal(items.length, 3);
});

test('createFeedSource reports a fetch failure via onError, not a thrown/unhandled rejection', async t => {
  // Port 1 is unroutable - matches the existing feedReader.test.ts convention for
  // simulating a feed-fetch failure without a flaky real network dependency.
  const source = createFeedSource(
    new URL('http://127.0.0.1:1/feed.xml'),
    60,
    {},
    {fetchTimeoutMs: 500},
  );
  t.after(() => source.stop());

  await new Promise<void>(resolve => {
    source.start({
      onItems: () => assert.fail('should not reach onItems on a fetch failure'),
      onItem: async () => assert.fail('should not reach onItem on a fetch failure'),
      onError: err => {
        // A fetch failure is poll-level, not item-level - callers (e.g. FeedReader)
        // rely on this to know it's safe to record as a real feed-health failure.
        assert.equal(err.scope, 'poll');
        resolve();
      },
    });
  });
});

test('createFeedSource reports one bad item via onError without stopping the batch', async t => {
  const {server, port} = await startFeedServer(fixture('rss/sample-feed.xml'));
  t.after(() => server.close());

  const source = createFeedSource(new URL(`http://127.0.0.1:${port}/feed.xml`), 60);
  t.after(() => source.stop());

  const processed: string[] = [];
  const errors: string[] = [];
  const scopes: string[] = [];
  await new Promise<void>(resolve => {
    source.start({
      onItems: () => undefined,
      onItem: async item => {
        if (item.title === 'Second Test Article') throw new Error('simulated bad item');
        processed.push(item.title ?? '');
      },
      onError: err => {
        errors.push(err.message);
        scopes.push(err.scope);
      },
    });
    // The poller awaits all 3 items sequentially, in order, on this one poll cycle
    // (the interval is 60 minutes, so a second cycle cannot fire during this test) -
    // a short delay is enough for that in-memory sequential loop to finish.
    setTimeout(resolve, 100);
  });

  assert.deepEqual(processed, ['First Test Article', 'Article with Image']);
  assert.equal(errors.length, 1);
  assert.ok(errors[0]?.includes('Item handling failed'));
  // A per-item failure must be scoped 'item', not 'poll' - callers (e.g. FeedReader)
  // rely on this to avoid treating one malformed item as a feed-health outage.
  assert.deepEqual(scopes, ['item']);
});

test('a slow onItem handler does not let a second poll overlap the first', async t => {
  // Break caught: per-item work (Open Graph fetch + image download) outlasting the
  // poll interval let setInterval start a concurrent second pass over the same items.
  let fetchCount = 0;
  const {server, port} = await startFeedServer(fixture('rss/sample-feed.xml'));
  server.on('request', () => fetchCount++);
  t.after(() => server.close());

  // 0.002 minutes = 120ms; three items x 100ms of onItem work = ~300ms per poll, so
  // at least two interval ticks fire while the first poll is still in flight.
  const source = createFeedSource(new URL(`http://127.0.0.1:${port}/feed.xml`), 0.002);
  t.after(() => source.stop());

  let inFlight = 0;
  let maxInFlight = 0;
  source.start({
    onItems: () => undefined,
    onItem: async () => {
      inFlight++;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await new Promise(resolve => setTimeout(resolve, 100));
      inFlight--;
    },
    onError: err => assert.fail(`unexpected error: ${err.message}`),
  });

  await new Promise(resolve => setTimeout(resolve, 350));
  source.stop();

  assert.equal(maxInFlight, 1, 'two polls processed items concurrently');
  assert.equal(fetchCount, 1, `the feed was fetched ${fetchCount} times during one slow poll`);
});

test('a feed body over the size cap is rejected via onError, not a hang or crash', async t => {
  const oversized = Buffer.alloc(20_000_001, 'a');
  const {server, port} = await startFeedServer(oversized.toString());
  t.after(() => server.close());

  const source = createFeedSource(new URL(`http://127.0.0.1:${port}/feed.xml`), 60);
  t.after(() => source.stop());

  await new Promise<void>(resolve => {
    source.start({
      onItems: () => assert.fail('should not reach onItems when the body exceeds the cap'),
      onItem: async () => assert.fail('should not reach onItem when the body exceeds the cap'),
      onError: err => {
        // Same poll-level scope as any other fetch failure - callers must not treat
        // this as a parse/item problem.
        assert.equal(err.scope, 'poll');
        resolve();
      },
    });
  });
});

test('createFeedSource.stop() prevents further polls', async t => {
  const {server, port} = await startFeedServer(fixture('rss/sample-feed.xml'));
  t.after(() => server.close());

  let pollCount = 0;
  const source = createFeedSource(new URL(`http://127.0.0.1:${port}/feed.xml`), 60);
  await new Promise<void>(resolve => {
    source.start({
      onItems: () => {
        pollCount++;
        resolve();
      },
      onItem: async () => undefined,
      onError: () => undefined,
    });
  });
  source.stop();

  const countAfterStop = pollCount;
  await new Promise(resolve => setTimeout(resolve, 50));
  assert.equal(pollCount, countAfterStop);
});

test('relative feed-provided image URLs resolve against the item link, else the feed URL', async t => {
  const feed = `<?xml version="1.0"?>
<rss version="2.0" xmlns:media="http://search.yahoo.com/mrss/"><channel>
<title>T</title><link>https://site.example.test/</link><description>D</description>
<item><title>linked</title><link>https://site.example.test/posts/a</link>
  <media:content url="/images/a.jpg" medium="image"/></item>
<item><title>unlinked</title><guid isPermaLink="false">b</guid>
  <media:content url="img/b.jpg" medium="image"/></item>
<item><title>absolute</title><link>https://site.example.test/posts/c</link>
  <media:content url="https://cdn.example.test/c.jpg" medium="image"/></item>
</channel></rss>`;
  // Served by an aggregator host, as FreshRSS feeds are: the item link must win.
  const source = createFeedSource(
    new URL('https://reader.example.test/feeds/x.xml'),
    60,
    {imageField: 'media:content'},
    {fetchBody: async () => feed},
  );
  t.after(() => source.stop());

  const items: NormalizedItem[] = [];
  await new Promise<void>(resolve => {
    source.start({
      onItems: () => resolve(),
      onItem: async item => {
        items.push(item);
      },
      onError: err => assert.fail(`unexpected error: ${err.message}`),
    });
  });

  assert.deepEqual(
    items.map(item => item.imageUrl),
    [
      'https://site.example.test/images/a.jpg',
      'https://reader.example.test/feeds/img/b.jpg',
      'https://cdn.example.test/c.jpg',
    ],
  );
});

test('createFeedSource gives the feed fetch 30 s unless fetchTimeoutMs is set', async t => {
  for (const [options, expected] of [
    [{}, 30_000],
    [{fetchTimeoutMs: 1234}, 1234],
  ] as const) {
    const timeouts: number[] = [];
    const source = createFeedSource(
      new URL('http://127.0.0.1:1/feed.xml'),
      60,
      {},
      {
        ...options,
        fetchBody: async (_url, timeoutMs) => {
          timeouts.push(timeoutMs);
          return '<?xml version="1.0"?><rss version="2.0"><channel><title>T</title></channel></rss>';
        },
      },
    );
    t.after(() => source.stop());
    await new Promise<void>(resolve =>
      source.start({onItems: () => resolve(), onItem: async () => {}, onError: () => resolve()}),
    );
    assert.deepEqual(timeouts, [expected]);
  }
});
