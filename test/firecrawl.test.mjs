import assert from 'node:assert/strict';
import { test } from 'node:test';
import { PageError } from '../src/integrations/extraction.ts';
import { scrapeListing } from '../src/integrations/firecrawl.ts';

function setConcurrency(t, value) {
  const original = process.env.FIRECRAWL_CONCURRENCY;
  if (value === undefined) delete process.env.FIRECRAWL_CONCURRENCY;
  else process.env.FIRECRAWL_CONCURRENCY = value;
  t.after(() => {
    if (original === undefined) delete process.env.FIRECRAWL_CONCURRENCY;
    else process.env.FIRECRAWL_CONCURRENCY = original;
  });
}

test('Firecrawl defaults to one active request', async (t) => {
  setConcurrency(t, undefined);
  const gate = Promise.withResolvers();
  t.after(() => gate.resolve());
  const started = [];
  const fetch = async (_endpoint, init) => {
    started.push(JSON.parse(init.body).url);
    await gate.promise;
    return Response.json({ success: true, data: { markdown: 'Listing' } });
  };
  const calls = [1, 2].map((id) =>
    scrapeListing(`https://example.test/${id}`, { fetch }),
  );
  await Promise.resolve();
  assert.deepEqual(started, ['https://example.test/1']);
  gate.resolve();
  await Promise.all(calls);
  assert.equal(started.length, 2);
});

test('concurrent Firecrawl calls wait for one of two active requests', async (t) => {
  setConcurrency(t, '2');
  const gate = Promise.withResolvers();
  t.after(() => gate.resolve());
  const started = [];
  const fetch = async (_endpoint, init) => {
    started.push(JSON.parse(init.body).url);
    await gate.promise;
    return Response.json({ success: true, data: { markdown: 'Listing' } });
  };
  const calls = [1, 2, 3].map((id) =>
    scrapeListing(`https://example.test/${id}`, { fetch }),
  );
  await Promise.resolve();
  assert.deepEqual(started, [
    'https://example.test/1',
    'https://example.test/2',
  ]);
  gate.resolve();
  await Promise.all(calls);
  assert.deepEqual(started, [
    'https://example.test/1',
    'https://example.test/2',
    'https://example.test/3',
  ]);
});

for (const value of ['', '0', '-1', '1.5', 'abc', '9007199254740992']) {
  test(`rejects invalid FIRECRAWL_CONCURRENCY ${JSON.stringify(value)}`, async (t) => {
    setConcurrency(t, value);
    await assert.rejects(
      scrapeListing('https://example.test/job', {
        fetch: async () =>
          assert.fail('invalid configuration reached Firecrawl'),
      }),
      /FIRECRAWL_CONCURRENCY/,
    );
  });
}

test('a cancelled waiting request never reaches Firecrawl or consumes a permit', async (t) => {
  const gate = Promise.withResolvers();
  t.after(() => gate.resolve());
  const fetch = async () => {
    await gate.promise;
    return Response.json({ success: true, data: { markdown: 'Listing' } });
  };
  const first = scrapeListing('https://example.test/1', { fetch });
  const second = scrapeListing('https://example.test/2', { fetch });
  const controller = new AbortController();
  const failure = new Error('cancelled while waiting');
  const waiting = scrapeListing('https://example.test/3', {
    signal: controller.signal,
    fetch: async () => assert.fail('cancelled request reached Firecrawl'),
  });
  controller.abort(failure);
  await assert.rejects(waiting, (error) => error === failure);
  gate.resolve();
  await Promise.all([first, second]);
  assert.deepEqual(await scrapeListing('https://example.test/4', { fetch }), {
    text: 'Listing',
  });
});

test('a failed Firecrawl request releases its permit to a waiting request', async (t) => {
  const gate = Promise.withResolvers();
  t.after(() => gate.resolve());
  const failure = new Error('network failure');
  const first = scrapeListing('https://example.test/1', {
    fetch: async () => {
      await gate.promise;
      throw failure;
    },
  });
  const second = scrapeListing('https://example.test/2', {
    fetch: async () => {
      await gate.promise;
      return Response.json({ success: true, data: { markdown: 'Listing' } });
    },
  });
  const third = scrapeListing('https://example.test/3', {
    fetch: async () =>
      Response.json({ success: true, data: { markdown: 'Third' } }),
  });
  gate.resolve();
  await assert.rejects(first, (error) => error === failure);
  await second;
  assert.deepEqual(await third, { text: 'Third' });
});

test('extraction returns usable Markdown unchanged', async () => {
  // Arrange: provide a listing URL and the Markdown returned by the scraper.
  const url = 'https://example.test/job';
  const markdown = '# Backend developer\nWorldwide Laravel role';
  // Act: extract the listing through a successful mocked service response.
  const { text } = await scrapeListing(url, {
    fetch: async () => Response.json({ success: true, data: { markdown } }),
  });
  // Assert: return the extracted Markdown unchanged.
  assert.equal(text, markdown);
});

test('extraction rejects unsuccessful and empty responses', async () => {
  for (const response of [
    Response.json({ success: false }),
    Response.json({ success: true, data: { markdown: '  ' } }),
  ]) {
    // Act / Assert: reject extraction for each invalid service response.
    await assert.rejects(
      scrapeListing('https://example.test', { fetch: async () => response }),
      /Firecrawl/,
    );
  }
});

test('page errors quote extracted messages or fall back to status and distinguish retryable failures', async () => {
  // Arrange: cover permanent and retryable page statuses.
  for (const status of [400, 401, 403, 404, 410, 408, 425, 429, 500, 503]) {
    // Arrange: pair each status with present, empty and missing page text.
    for (const markdown of [
      'The job board you were viewing is no longer active.',
      '',
      undefined,
    ]) {
      // Act / Assert: reject the extracted page with a classified page error.
      await assert.rejects(
        scrapeListing('https://example.test', {
          fetch: async () =>
            Response.json({
              success: true,
              data: { markdown, metadata: { statusCode: status } },
            }),
        }),
        (error) => {
          // Assert: preserve retryability and quote page text only when present.
          assert.ok(error instanceof PageError);
          assert.equal(
            error.retryable,
            [408, 425, 429].includes(status) || status >= 500,
          );
          assert.equal(
            error.message,
            `Page returned ${status} status${markdown ? `: “${markdown}”` : ''}`,
          );
          return true;
        },
      );
    }
  }
  // Act / Assert: use metadata error text when the service reports failure.
  await assert.rejects(
    scrapeListing('https://example.test', {
      fetch: async () =>
        Response.json({
          success: false,
          data: { metadata: { statusCode: 404, error: 'Not Found' } },
        }),
    }),
    /“Not Found”/,
  );
});
