export type RateClassification = 'TRANSIENT' | 'HARD_LIMIT' | 'UNKNOWN';
export type RateProvider = 'chatgpt' | 'gemini' | 'groq';

export async function readErrorBody(response: Response): Promise<unknown> {
  if (!response.body) return null;
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > 65_536) return null;
      chunks.push(value);
    }
    const bytes = new Uint8Array(size);
    let offset = 0;
    for (const chunk of chunks) {
      bytes.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return JSON.parse(new TextDecoder().decode(bytes));
  } catch {
    return null;
  } finally {
    await reader.cancel();
    reader.releaseLock();
  }
}

export function providerHardStop(
  provider: RateProvider,
  body: unknown,
): boolean {
  const error = record(record(body).error);
  if (provider === 'groq') return error.code === 'blocked_api_access';
  if (provider !== 'gemini') return false;
  return (
    error.status === 'FAILED_PRECONDITION' ||
    error.code === 'failed_precondition' ||
    details(body).some((item) => item.reason === 'API_KEY_INVALID')
  );
}

function record(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? Object.fromEntries(Object.entries(value))
    : {};
}

function details(body: unknown): Record<string, unknown>[] {
  const value = record(record(body).error).details;
  return Array.isArray(value) ? value.map(record) : [];
}

export function classifyRateLimit(
  provider: RateProvider,
  headers: Headers,
  body: unknown,
): RateClassification {
  const error = record(record(body).error);
  const code = error.code;
  if (provider === 'chatgpt') return classifyChatgpt(error);
  if (provider === 'groq') {
    if (headers.get('x-ratelimit-remaining-requests') === '0')
      return 'HARD_LIMIT';
    if (headers.get('x-ratelimit-remaining-tokens') === '0') return 'TRANSIENT';
    return 'UNKNOWN';
  }
  const violations = details(body).flatMap((item) =>
    Array.isArray(item.violations) ? item.violations.map(record) : [],
  );
  if (
    code === 'quota_exceeded' ||
    violations.some(
      (item) =>
        /PerDay/i.test(String(item.quotaId)) || String(item.quotaValue) === '0',
    )
  )
    return 'HARD_LIMIT';
  if (
    ['rate_limit_exceeded', 'too_many_requests'].includes(String(code)) ||
    (violations.length > 0 &&
      violations.every((item) => /PerMinute/i.test(String(item.quotaId))))
  )
    return 'TRANSIENT';
  return 'UNKNOWN';
}

function classifyChatgpt(error: Record<string, unknown>): RateClassification {
  const code = error.code;
  if (
    [
      'subscription_sharing_usage_limit_exceeded',
      'insufficient_quota',
      'credit_balance_exhausted',
      'organization_spend_limit_exceeded',
      'project_spend_limit_exceeded',
      'organization_usage_limit_exceeded',
      'usage_not_included',
    ].includes(String(code)) ||
    [
      'usage_limit_reached',
      'usage_not_included',
      'insufficient_quota',
    ].includes(String(error.type))
  )
    return 'HARD_LIMIT';
  if (
    ['rate_limit_exceeded', 'slow_down'].includes(String(code)) ||
    error.type === 'rate_limit_error'
  )
    return 'TRANSIENT';
  return 'UNKNOWN';
}

function duration(value: unknown): number | null {
  if (typeof value !== 'string') return null;
  const text = value.trim();
  const matches = [...text.matchAll(/(\d+(?:\.\d+)?)(ms|s|m|h)/g)];
  if (!matches.length || matches.map((match) => match[0]).join('') !== text)
    return null;
  const units: Record<string, number> = {
    ms: 1,
    s: 1000,
    m: 60_000,
    h: 3_600_000,
  };
  const result = matches.reduce(
    (sum, match) => sum + Number(match[1]) * units[match[2]],
    0,
  );
  return Number.isFinite(result) && result > 0 ? result : null;
}

function messageDelay(message: unknown): number | null {
  if (typeof message !== 'string') return null;
  const match = message.match(/try again in\s+(\d+(?:\.\d+)?(?:ms|s))\b/i);
  return match ? duration(match[1].toLowerCase()) : null;
}

export function retryAfterMs(
  provider: RateProvider,
  headers: Headers,
  body: unknown,
  now: number,
): number | null {
  const hints: number[] = [];
  const add = (value: number | null) => {
    if (
      value !== null &&
      Number.isFinite(value) &&
      value > 0 &&
      now + value <= 8_640_000_000_000_000
    )
      hints.push(value);
  };
  const header = headers.get('retry-after');
  if (header) {
    add(
      /^\d+$/.test(header.trim())
        ? Number(header) * 1000
        : Date.parse(header) - now,
    );
  }
  const error = record(record(body).error);
  if (provider === 'chatgpt' && typeof error.resets_at === 'number')
    add(error.resets_at * 1000 - now);
  if (provider === 'chatgpt') add(messageDelay(error.message));
  if (provider === 'gemini')
    for (const item of details(body)) add(duration(item.retryDelay));
  if (provider === 'groq') {
    if (headers.get('x-ratelimit-remaining-requests') === '0')
      add(duration(headers.get('x-ratelimit-reset-requests')));
    if (headers.get('x-ratelimit-remaining-tokens') === '0')
      add(duration(headers.get('x-ratelimit-reset-tokens')));
  }
  return hints.length ? Math.max(...hints) : null;
}
