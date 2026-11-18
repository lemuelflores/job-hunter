import { convert } from 'html-to-text';
import * as v from 'valibot';
import {
  type ExtractedListing,
  type ExtractionOptions,
  PageError,
} from '../extraction.ts';
import type { AtsDefinition } from './types.ts';
import { parseListingUrl } from './url.ts';

const hosts = ['arc.dev'] as const;
const listingSlug = /^[a-z0-9]+(?:-[a-z0-9]+)*-([a-z0-9]{10})$/;

export function normalizeArcUrl(raw: string): string | null {
  const parsed = parseListingUrl(raw, hosts);
  if (
    parsed?.parts.length !== 3 ||
    parsed.parts[0] !== 'remote-jobs' ||
    parsed.parts[1] !== 'j' ||
    !listingSlug.test(parsed.parts[2])
  )
    return null;
  return parsed.url.href;
}

export const arc = {
  selector: 'arc',
  hosts,
  normalizeUrl: normalizeArcUrl,
  extract: fetchArcListing,
} as const satisfies AtsDefinition;

const JobResponse = v.looseObject({
  random_key: v.pipe(v.string(), v.regex(/^[a-z0-9]{10}$/)),
  description: v.string(),
  title: v.optional(v.nullable(v.string())),
  company_name: v.optional(v.nullable(v.string())),
  posted_at: v.optional(
    v.nullable(
      v.pipe(v.number(), v.integer(), v.minValue(0), v.maxValue(8640000000000)),
    ),
  ),
});

export async function fetchArcListing(
  url: string,
  options: ExtractionOptions = {},
): Promise<ExtractedListing> {
  const validated = normalizeArcUrl(url);
  if (!validated) throw new Error('Invalid Arc listing URL');
  const slug = new URL(validated).pathname.split('/')[3];
  const id = slug.slice(-10);
  const timeout = AbortSignal.timeout(75_000);
  const response = await (options.fetch ?? fetch)(
    `https://api.arc.dev/p/job-posts/${id}`,
    {
      redirect: 'error',
      signal: options.signal
        ? AbortSignal.any([options.signal, timeout])
        : timeout,
    },
  );
  if ([404, 410].includes(response.status))
    throw new PageError(response.status, `Arc listing ${id} unavailable`);
  if (!response.ok) throw new Error(`Arc API HTTP ${response.status}`);
  const job = v.parse(JobResponse, await response.json(), {
    message: 'Invalid Arc job response',
  });
  if (job.random_key !== id) throw new Error('Arc listing identity mismatch');
  const { description, ...metadata } = job;
  const text = convert(description, { wordwrap: false }).trim();
  if (!text) throw new Error('Empty Arc description');
  return {
    text: `Arc listing metadata:\n${JSON.stringify(metadata, null, 2)}\n\nDescription:\n${text}`,
    title: job.title ?? null,
    company: job.company_name ?? null,
    postedAt:
      job.posted_at == null
        ? null
        : new Date(job.posted_at * 1000).toISOString(),
  };
}
