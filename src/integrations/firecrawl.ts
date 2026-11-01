import * as v from 'valibot';
import {
  type ExtractedListing,
  type ExtractionOptions,
  PageError,
} from './extraction.ts';

const PageUrl = v.pipe(
  v.string(),
  v.url(),
  v.check((url) => url.startsWith('http://') || url.startsWith('https://')),
);
const ScrapeResponse = v.object({
  success: v.boolean(),
  data: v.optional(
    v.object({
      markdown: v.optional(v.string()),
      metadata: v.optional(
        v.object({
          statusCode: v.optional(v.number()),
          error: v.optional(v.unknown()),
        }),
      ),
    }),
  ),
});

export type FirecrawlScrape = v.InferOutput<typeof ScrapeResponse>;

interface Waiter {
  grant: () => void;
}

let activeRequests = 0;
const waiters: Waiter[] = [];

async function acquireRequest(signal?: AbortSignal): Promise<void> {
  signal?.throwIfAborted();
  const configured = process.env.FIRECRAWL_CONCURRENCY ?? '1';
  const limit = Number(configured);
  if (!/^[1-9]\d*$/.test(configured) || !Number.isSafeInteger(limit))
    throw new Error('FIRECRAWL_CONCURRENCY must be a positive integer');
  if (activeRequests < limit) {
    activeRequests++;
    return;
  }
  await new Promise<void>((resolve, reject) => {
    const waiter: Waiter = {
      grant: () => {
        signal?.removeEventListener('abort', abort);
        resolve();
      },
    };
    const abort = () => {
      const index = waiters.indexOf(waiter);
      if (index !== -1) waiters.splice(index, 1);
      reject(signal?.reason);
    };
    waiters.push(waiter);
    signal?.addEventListener('abort', abort, { once: true });
  });
}

function releaseRequest(): void {
  const next = waiters.shift();
  if (next) next.grant();
  else activeRequests--;
}

export async function scrapePage(
  url: string,
  options: ExtractionOptions = {},
): Promise<FirecrawlScrape> {
  const pageUrl = v.parse(PageUrl, url, {
    message: 'Invalid Firecrawl page URL',
  });
  const baseUrl = v.parse(
    PageUrl,
    process.env.FIRECRAWL_URL || 'http://127.0.0.1:3002',
    { message: 'Invalid FIRECRAWL_URL' },
  );
  const apiKey = process.env.FIRECRAWL_API_KEY;
  await acquireRequest(options.signal);
  try {
    options.signal?.throwIfAborted();
    const timeout = AbortSignal.timeout(75_000);
    const response = await (options.fetch ?? fetch)(
      `${baseUrl.replace(/\/$/, '')}/v2/scrape`,
      {
        method: 'POST',
        redirect: 'error',
        headers: {
          'Content-Type': 'application/json',
          ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}),
        },
        body: JSON.stringify({
          url: pageUrl,
          formats: ['markdown'],
          timeout: 60_000,
          maxAge: 0,
        }),
        signal: options.signal
          ? AbortSignal.any([options.signal, timeout])
          : timeout,
      },
    );
    if (!response.ok) throw new Error(`Firecrawl HTTP ${response.status}`);
    return v.parse(ScrapeResponse, await response.json(), {
      message: 'Invalid Firecrawl scrape response',
    });
  } finally {
    releaseRequest();
  }
}

export async function scrapeListing(
  url: string,
  options: ExtractionOptions = {},
): Promise<ExtractedListing> {
  console.info(`[firecrawl] Scraping: ${url}`);
  const scrape = await scrapePage(url, options);
  const status = scrape.data?.metadata?.statusCode ?? 200;
  if (status >= 400) {
    const message = scrape.data?.markdown?.trim()
      ? scrape.data.markdown
      : scrape.data?.metadata?.error;
    throw new PageError(status, typeof message === 'string' ? message : '');
  }
  if (!scrape.success || !scrape.data?.markdown?.trim()) {
    throw new Error(
      'Firecrawl extraction failed or returned empty/error-page Markdown',
    );
  }
  console.info(`[firecrawl] Scraped: ${url}`);
  return { text: scrape.data.markdown };
}
