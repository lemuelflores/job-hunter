import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  ATS_DEFINITIONS,
  GOOGLE_ATS,
  normalizeJobUrl,
} from '../src/entrypoints/compose.ts';
import {
  fetchArcListing,
  normalizeArcUrl,
} from '../src/integrations/ats/arc.ts';
import { PageError } from '../src/integrations/extraction.ts';
import { checkAvailability } from '../src/workflow/stale-check.ts';

const id = 'pyvw0951qo';
const url = `https://arc.dev/remote-jobs/j/seez-senior-full-stack-engineer-${id}`;
const job = {
  random_key: id,
  url_string: 'seez-senior-full-stack-engineer',
  company_name: 'Seez',
  title: 'Senior Full-Stack Engineer',
  description: '<strong>Requirements</strong>\n\n* Build &amp; ship',
  required_countries: ['CZ'],
  posted_at: 1794414257,
  closed: false,
};

test('Arc registers and normalizes safe job detail URLs', () => {
  assert.equal(normalizeArcUrl(`${url}/?ref=search#details`), url);
  assert.equal(normalizeJobUrl(url), url);
  assert.ok(GOOGLE_ATS.includes('arc'));
  assert.equal(
    ATS_DEFINITIONS.find((item) => item.selector === 'arc').extract,
    fetchArcListing,
  );
  for (const invalid of [
    url.replace('https:', 'http:'),
    url.replace('arc.dev', 'evil.arc.dev'),
    url.replace('arc.dev', 'user@arc.dev'),
    url.replace('arc.dev', 'arc.dev:444'),
    url.replace('/j/', '/j/redirect/'),
    url.replace(id, 'invalid'),
    url.replace('seez-', 'seez%2f'),
    `${url}/apply`,
  ])
    assert.equal(normalizeArcUrl(invalid), null, invalid);
});

test('Arc fetches the matching public job and preserves description and metadata', async () => {
  const listing = await fetchArcListing(`${url}?source=search`, {
    fetch: async (endpoint, options) => {
      assert.equal(endpoint, `https://api.arc.dev/p/job-posts/${id}`);
      assert.equal(options.redirect, 'error');
      assert.ok(options.signal instanceof AbortSignal);
      return Response.json(job);
    },
  });
  assert.equal(listing.title, job.title);
  assert.equal(listing.company, job.company_name);
  assert.equal(listing.postedAt, '2026-11-11T16:24:17.000Z');
  assert.match(listing.text, /Build & ship/);
  assert.match(listing.text, /"required_countries": \[\s*"CZ"/);
  assert.doesNotMatch(listing.text, /<strong>|&amp;/);
});

test('Arc rejects wrong identity, malformed data and empty descriptions', async () => {
  for (const response of [
    null,
    {},
    { ...job, random_key: 'n0987um6am' },
    { ...job, description: null },
    { ...job, posted_at: 'yesterday' },
    { ...job, description: '<p>&nbsp;</p>' },
  ]) {
    await assert.rejects(
      fetchArcListing(url, { fetch: async () => Response.json(response) }),
    );
  }
  await assert.rejects(
    fetchArcListing('https://arc.dev/remote-jobs', {
      fetch: async () => assert.fail('unexpected fetch'),
    }),
    /Invalid Arc listing URL/,
  );
});

test('Arc handles missing pages without treating other HTTP failures as stale', async () => {
  for (const status of [404, 410, 409, 429, 500]) {
    const fetch = async () => new Response(null, { status });
    await assert.rejects(fetchArcListing(url, { fetch }), (error) =>
      [404, 410].includes(status)
        ? error instanceof PageError && error.status === status
        : !(error instanceof PageError) &&
          error.message.includes(String(status)),
    );
    const outcome = await checkAvailability(url, fetchArcListing, fetch);
    assert.equal(
      outcome.kind,
      [404, 410].includes(status)
        ? 'missing'
        : status === 429
          ? 'rate-limited'
          : 'inconclusive',
    );
  }
});

test('Arc forwards cancellation and network errors', async () => {
  const controller = new AbortController();
  controller.abort(new Error('Cancelled'));
  await assert.rejects(
    fetchArcListing(url, {
      signal: controller.signal,
      fetch: async (_endpoint, options) => options.signal.throwIfAborted(),
    }),
    /Cancelled/,
  );
  await assert.rejects(
    fetchArcListing(url, {
      fetch: async () => {
        throw new Error('Offline');
      },
    }),
    /Offline/,
  );
});
