import { convert } from 'html-to-text';
import { Parser } from 'htmlparser2';
import type { ExtractedListing, ExtractionOptions } from './extraction.ts';

const MAX_HTML_BYTES = 2 * 1024 * 1024;

function objects(value: unknown): Record<string, unknown>[] {
  const pending: unknown[] = [value];
  const result: Record<string, unknown>[] = [];
  while (pending.length) {
    const current = pending.pop();
    if (Array.isArray(current)) {
      pending.push(...current);
    } else if (current !== null && typeof current === 'object') {
      const entries = Object.fromEntries(Object.entries(current));
      result.push(entries);
      if (entries['@graph']) pending.push(entries['@graph']);
    }
  }
  return result;
}

function isJob(value: Record<string, unknown>): boolean {
  const type = value['@type'];
  const types: unknown[] = Array.isArray(type) ? type : [type];
  return types.some(
    (item) =>
      item === 'JobPosting' ||
      item === 'https://schema.org/JobPosting' ||
      item === 'http://schema.org/JobPosting',
  );
}

async function readHtml(response: Response): Promise<string> {
  if (!response.body) throw new Error('Empty HTML response');
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let bytes = 0;
  let html = '';
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > MAX_HTML_BYTES)
        throw new Error('HTML response exceeds size limit');
      html += decoder.decode(value, { stream: true });
    }
    return html + decoder.decode();
  } finally {
    await reader.cancel();
  }
}

function extractJob(html: string): Record<string, unknown> {
  const scripts: string[] = [];
  let script: string | null = null;
  const parser = new Parser({
    onopentag(name, attributes) {
      if (
        name === 'script' &&
        attributes.type?.split(';')[0].trim().toLowerCase() ===
          'application/ld+json'
      )
        script = '';
    },
    ontext(text) {
      if (script !== null) script += text;
    },
    onclosetag(name) {
      if (name === 'script' && script !== null) {
        scripts.push(script);
        script = null;
      }
    },
  });
  parser.end(html);
  const jobs: Record<string, unknown>[] = [];
  for (const text of scripts) {
    try {
      const value: unknown = JSON.parse(text);
      jobs.push(...objects(value).filter(isJob));
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error;
      // A malformed block does not invalidate other independent scripts.
    }
  }
  if (jobs.length !== 1) throw new Error('No unambiguous JobPosting found');
  return jobs[0];
}

export async function fetchStructuredListing(
  url: string,
  options: ExtractionOptions = {},
): Promise<ExtractedListing> {
  const timeout = AbortSignal.timeout(15_000);
  // A browser-rendered HTML source could be added here for JavaScript-only pages.
  const response = await (options.fetch ?? fetch)(url, {
    redirect: 'error',
    signal: options.signal
      ? AbortSignal.any([options.signal, timeout])
      : timeout,
    headers: { accept: 'text/html' },
  });
  if (!response.ok) {
    await response.body?.cancel();
    throw new Error(`HTML request returned ${response.status}`);
  }
  const { description, ...metadata } = extractJob(await readHtml(response));
  if (typeof description !== 'string')
    throw new Error('Missing job description');
  const text = convert(description, { wordwrap: false }).trim();
  if (!text) throw new Error('Empty job description');
  const organization = metadata.hiringOrganization;
  const company =
    organization &&
    typeof organization === 'object' &&
    'name' in organization &&
    typeof organization.name === 'string'
      ? organization.name.trim()
      : '';
  const title = typeof metadata.title === 'string' ? metadata.title.trim() : '';
  const date =
    typeof metadata.datePosted === 'string' &&
    !Number.isNaN(Date.parse(metadata.datePosted))
      ? metadata.datePosted
      : null;
  return {
    text: `JobPosting metadata:\n${JSON.stringify(metadata, null, 2)}\n\nDescription:\n${text}`,
    ...(company ? { company } : {}),
    ...(title ? { title } : {}),
    postedAt: date,
  };
}
