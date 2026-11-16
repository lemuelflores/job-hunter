import {
  classifyRateLimit,
  providerHardStop,
  readErrorBody,
  retryAfterMs,
} from './classify.ts';
import { AuthenticationError, RateLimitError } from './types.ts';

export async function rejectKeyProviderError(
  provider: 'gemini' | 'groq',
  response: Response,
): Promise<never> {
  const body = await readErrorBody(response);
  const name = provider === 'gemini' ? 'Gemini' : 'Groq';
  const key = provider === 'gemini' ? 'GEMINI_API_KEY' : 'GROQ_API_KEY';
  if (
    [401, 403].includes(response.status) ||
    (provider === 'gemini' && response.status === 402) ||
    (response.status === 400 && providerHardStop(provider, body))
  )
    throw new AuthenticationError(
      `${name} HTTP ${response.status}; check ${key}`,
    );
  if (response.status === 429)
    throw new RateLimitError(
      `${name} HTTP 429; quota/rate limit reached`,
      classifyRateLimit(provider, response.headers, body),
      retryAfterMs(provider, response.headers, body, Date.now()),
    );
  throw new Error(`${name} HTTP ${response.status}`);
}
