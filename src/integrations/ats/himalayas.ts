import * as v from 'valibot';
import type { ExtractedListing, ExtractionOptions } from '../extraction.ts';
import type { AtsDefinition } from './types.ts';
import { parseListingUrl } from './url.ts';

const hosts = ['himalayas.app'] as const;
const slug = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

export function normalizeHimalayasUrl(raw: string): string | null {
  const parsed = parseListingUrl(raw, hosts);
  if (
    parsed?.parts.length !== 4 ||
    parsed.parts[0] !== 'companies' ||
    parsed.parts[2] !== 'jobs' ||
    !slug.test(parsed.parts[1]) ||
    !slug.test(parsed.parts[3])
  )
    return null;
  return parsed.url.href;
}

export const himalayas = {
  selector: 'himalayas',
  hosts,
  normalizeUrl: normalizeHimalayasUrl,
  extract: fetchHimalayasListing,
} as const satisfies AtsDefinition;

const McpResponse = v.looseObject({
  jsonrpc: v.literal('2.0'),
  id: v.literal(1),
  result: v.looseObject({
    isError: v.optional(v.boolean()),
    content: v.array(
      v.looseObject({ type: v.string(), text: v.optional(v.string()) }),
    ),
  }),
});

export async function fetchHimalayasListing(
  url: string,
  options: ExtractionOptions = {},
): Promise<ExtractedListing> {
  const validated = normalizeHimalayasUrl(url);
  if (!validated) throw new Error('Invalid Himalayas listing URL');
  const [, companySlug, , jobSlug] = new URL(validated).pathname
    .split('/')
    .slice(1);
  const timeout = AbortSignal.timeout(75_000);
  const response = await (options.fetch ?? fetch)(
    'https://mcp.himalayas.app/mcp',
    {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: {
          name: 'get_job_details',
          arguments: { company_slug: companySlug, job_slug: jobSlug },
        },
      }),
      redirect: 'error',
      signal: options.signal
        ? AbortSignal.any([options.signal, timeout])
        : timeout,
    },
  );
  if (!response.ok) throw new Error(`Himalayas MCP HTTP ${response.status}`);
  const contentType = response.headers
    .get('content-type')
    ?.split(';')[0]
    .trim();
  let body: unknown;
  if (contentType === 'application/json') {
    body = await response.json();
  } else if (contentType === 'text/event-stream') {
    const events = (await response.text()).split(/\r?\n\r?\n/);
    const messages = events
      .map((event) =>
        event
          .split(/\r?\n/)
          .filter((line) => line.startsWith('data:'))
          .map((line) => line.slice(5).replace(/^ /, ''))
          .join('\n'),
      )
      .filter(Boolean);
    if (messages.length !== 1)
      throw new Error('Invalid Himalayas MCP event stream');
    body = JSON.parse(messages[0]);
  } else {
    throw new Error('Invalid Himalayas MCP content type');
  }
  const { result } = v.parse(McpResponse, body, {
    message: 'Invalid Himalayas MCP response',
  });
  if (result.isError) throw new Error('Himalayas MCP tool error');
  if (
    result.content.length !== 1 ||
    result.content[0].type !== 'text' ||
    !result.content[0].text?.trim()
  )
    throw new Error('Invalid Himalayas MCP job details');
  const text = result.content[0].text.trim();
  const jobPage = text.match(/^📄 \*\*Job Page:\*\* (\S+)\s*$/m)?.[1];
  if (!jobPage) throw new Error('Invalid Himalayas MCP job details');
  if (normalizeHimalayasUrl(jobPage) !== validated)
    throw new Error('Himalayas listing identity mismatch');
  const description = text
    .match(/^## Job Description\s*\n([\s\S]*?)(?=^## Links\s*$)/m)?.[1]
    .trim();
  if (!description) throw new Error('Empty Himalayas description');
  return { text };
}
