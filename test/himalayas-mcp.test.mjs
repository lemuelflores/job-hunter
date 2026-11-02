import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fetchHimalayasListing } from '../src/integrations/ats/himalayas.ts';

const url =
  'https://himalayas.app/companies/ghost-sherpa/jobs/vehicle-wrap-designer';
const detail = `# Vehicle Wrap Designer
🏢 **Ghost Sherpa**

**Posted:** 2026-11-02

## Job Description
Create production-ready vehicle wraps.

## Links
📄 **Job Page:** ${url}?utm_source=mcp`;
const envelope = (text) => ({
  jsonrpc: '2.0',
  id: 1,
  result: { content: [{ type: 'text', text }] },
});
const event = (body) =>
  new Response(`event: message\ndata: ${JSON.stringify(body)}\n\n`, {
    headers: { 'content-type': 'text/event-stream' },
  });

test('Himalayas fetches complete job details using the public MCP tool', async () => {
  const listing = await fetchHimalayasListing(`${url}?ref=search`, {
    fetch: async (endpoint, options) => {
      assert.equal(endpoint, 'https://mcp.himalayas.app/mcp');
      assert.equal(options.method, 'POST');
      assert.equal(options.redirect, 'error');
      assert.ok(options.signal instanceof AbortSignal);
      assert.deepEqual(JSON.parse(options.body), {
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: {
          name: 'get_job_details',
          arguments: {
            company_slug: 'ghost-sherpa',
            job_slug: 'vehicle-wrap-designer',
          },
        },
      });
      return event(envelope(detail));
    },
  });
  assert.match(listing.text, /Create production-ready vehicle wraps/);
  assert.match(listing.text, /Ghost Sherpa/);
});

test('Himalayas refuses mismatched MCP job identities', async () => {
  await assert.rejects(
    fetchHimalayasListing(url, {
      fetch: async () =>
        event(envelope(detail.replace('ghost-sherpa/jobs/', 'other/jobs/'))),
    }),
    /identity mismatch/,
  );
});

for (const [name, body] of [
  [
    'not found',
    envelope('Job not found. Check the company slug and job slug.'),
  ],
  [
    'tool error',
    {
      ...envelope(detail),
      result: { ...envelope(detail).result, isError: true },
    },
  ],
  [
    'JSON-RPC error',
    { jsonrpc: '2.0', id: 1, error: { code: -32603, message: 'failed' } },
  ],
  ['wrong response ID', { ...envelope(detail), id: 2 }],
  ['empty content', { ...envelope(detail), result: { content: [] } }],
]) {
  test(`Himalayas treats ${name} as a retryable failure`, async () => {
    await assert.rejects(
      fetchHimalayasListing(url, { fetch: async () => event(body) }),
      (error) => error.name !== 'PageError',
    );
  });
}

test('Himalayas rejects an incomplete event stream', async () => {
  await assert.rejects(
    fetchHimalayasListing(url, {
      fetch: async () =>
        new Response('event: message\n\n', {
          headers: { 'content-type': 'text/event-stream' },
        }),
    }),
    /Invalid Himalayas MCP event stream/,
  );
});
