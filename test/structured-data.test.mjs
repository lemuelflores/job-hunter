import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fetchStructuredListing } from '../src/integrations/structured-data.ts';
import { extractListing } from '../src/workflow/crawl.ts';

const url = 'https://example.com/jobs/1';
const job = {
  '@type': ['Thing', 'JobPosting'],
  title: 'Engineer',
  hiringOrganization: { name: 'Acme' },
  datePosted: '2026-01-03',
  description: '<p>Build &amp; ship software.</p>',
  employmentType: 'FULL_TIME',
};
const html = (data) =>
  `<script type="application/ld+json">${JSON.stringify(data)}</script>`;
const fetchHtml = (body) => async () =>
  new Response(body, { headers: { 'content-type': 'text/html' } });

test('extracts a job from JSON-LD graphs and preserves useful metadata', async () => {
  const result = await fetchStructuredListing(url, {
    fetch: fetchHtml(
      `<script type="application/ld+json">invalid</script>${html({ '@graph': [{ '@type': 'Organization' }, job] })}`,
    ),
  });
  assert.equal(result.title, 'Engineer');
  assert.equal(result.company, 'Acme');
  assert.equal(result.postedAt, '2026-01-03');
  assert.match(result.text, /Build & ship software/);
  assert.match(result.text, /FULL_TIME/);
  assert.doesNotMatch(result.text, /<p>/);
});

test('uses structured data without calling Firecrawl', async () => {
  const result = await extractListing(url, {
    ats: [],
    structured: (value, options) =>
      fetchStructuredListing(value, {
        ...options,
        fetch: fetchHtml(html(job)),
      }),
    fallback: async () => assert.fail('unexpected fallback'),
  });
  assert.equal(result.company, 'Acme');
  assert.match(result.text, /Build & ship software/);
});

test('bounds the HTML fetch and does not follow redirects', async () => {
  await assert.rejects(
    fetchStructuredListing(url, {
      fetch: async (_url, options) => {
        assert.equal(options.redirect, 'error');
        assert.ok(options.signal instanceof AbortSignal);
        return new Response('x'.repeat(2 * 1024 * 1024 + 1));
      },
    }),
    /size limit/,
  );
});

for (const [name, body] of [
  ['missing job', html({ '@type': 'Organization' })],
  ['empty description', html({ ...job, description: '<p>&nbsp;</p>' })],
  ['ambiguous jobs', html([job, { ...job, title: 'Other' }])],
]) {
  test(`falls back when structured data has ${name}`, async () => {
    const result = await extractListing(url, {
      ats: [],
      structured: (value, options) =>
        fetchStructuredListing(value, { ...options, fetch: fetchHtml(body) }),
      fallback: async () => ({ text: 'Firecrawl text' }),
    });
    assert.equal(result.text, 'Firecrawl text');
  });
}

test('falls back after a failed HTML request', async () => {
  const result = await extractListing(url, {
    ats: [],
    structured: (value, options) =>
      fetchStructuredListing(value, {
        ...options,
        fetch: async () => new Response(null, { status: 503 }),
      }),
    fallback: async () => ({ text: 'Firecrawl text' }),
  });
  assert.equal(result.text, 'Firecrawl text');
});

test('does not start Firecrawl after cancellation', async () => {
  const controller = new AbortController();
  await assert.rejects(
    extractListing(
      url,
      {
        ats: [],
        structured: async () => {
          controller.abort(new Error('cancelled'));
          throw new Error('fetch failed');
        },
        fallback: async () => assert.fail('unexpected fallback'),
      },
      controller.signal,
    ),
    /cancelled/,
  );
});

test('native ATS failures never invoke either fallback', async () => {
  await assert.rejects(
    extractListing(url, {
      ats: [
        {
          hosts: ['example.com'],
          extract: async () => {
            throw new Error('ATS failed');
          },
        },
      ],
      structured: async () => assert.fail('unexpected structured fetch'),
      fallback: async () => assert.fail('unexpected fallback'),
    }),
    /ATS failed/,
  );
});
