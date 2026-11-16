import * as v from 'valibot';
import {
  AuthenticationError,
  type ModelOptions,
  RateLimitError,
} from '../types.ts';
import {
  type CredentialOptions,
  type Credentials,
  getCredentials,
} from './auth.ts';

export interface RequestDependencies {
  getCredentials?: (options: CredentialOptions) => Promise<Credentials>;
  fetch?: typeof fetch;
  authPath?: string;
}

export type ChatgptRequest = (
  options: ModelOptions,
  instructions: string,
  input: string,
  name: string,
  schema: object,
) => Promise<string>;

export function createRequest({
  getCredentials: credentials = getCredentials,
  fetch: fetchRequest = (...args) => fetch(...args),
  authPath,
}: RequestDependencies = {}): ChatgptRequest {
  return async function request(options, instructions, input, name, schema) {
    options.signal?.throwIfAborted();
    const effort = options.effort ?? process.env.MODEL_EFFORT ?? 'medium';
    if (!['none', 'minimal', 'low', 'medium', 'high', 'xhigh'].includes(effort))
      throw new Error('Invalid MODEL_EFFORT');
    const auth = await credentials({
      authPath,
      signal: options.signal,
      fetch: fetchRequest,
    });
    const timeout = AbortSignal.timeout(120_000);
    const signal = options.signal
      ? AbortSignal.any([options.signal, timeout])
      : timeout;
    const model = (options.model ?? process.env.MODEL_NAME ?? 'gpt-6-luna')
      .replace(/^openai\//, '')
      .split('#')[0]
      .trim();
    await validateModel(model, auth.access, signal, fetchRequest);
    const response = await fetchRequest('https://api.openai.com/v1/responses', {
      method: 'POST',
      redirect: 'error',
      signal,
      headers: {
        Authorization: `Bearer ${auth.access}`,
        'Content-Type': 'application/json',
        Accept: 'text/event-stream',
      },
      body: JSON.stringify({
        model,
        reasoning: { effort },
        instructions,
        input: [
          {
            role: 'user',
            content: [{ type: 'input_text', text: input }],
          },
        ],
        store: false,
        stream: true,
        text: {
          format: { type: 'json_schema', name, strict: true, schema },
        },
      }),
    });
    if (!response.ok) await rejectHttpError(response);
    return readResponse(response);
  };
}

export const request = createRequest();

async function rejectHttpError(response: Response): Promise<never> {
  const parsed = v.safeParse(
    v.object({ error: v.optional(v.object({ code: v.optional(v.string()) })) }),
    await response.json().catch(() => null),
  );
  const code = parsed.success ? parsed.output.error?.code : undefined;
  const safeCode = code && /^[a-z0-9_]{1,100}$/.test(code) ? `; ${code}` : '';
  const requestId = response.headers.get('x-request-id');
  const safeId =
    requestId && /^[A-Za-z0-9_-]{1,100}$/.test(requestId)
      ? `; request ${requestId}`
      : '';
  const message = `ChatGPT HTTP ${response.status}${safeCode}${safeId}`;
  if (response.status === 401) throw new AuthenticationError(message);
  if (response.status === 429) throw new RateLimitError(message);
  throw new Error(message);
}

async function validateModel(
  model: string,
  access: string,
  signal: AbortSignal,
  fetchRequest: typeof fetch,
): Promise<void> {
  if (!model) throw new Error('Invalid MODEL_NAME');
  const catalog = await fetchRequest('https://api.openai.com/v1/models', {
    redirect: 'error',
    signal,
    headers: { Authorization: `Bearer ${access}` },
  });
  if (!catalog.ok)
    throw new Error(`ChatGPT model catalog HTTP ${catalog.status}`);
  const parsed = v.safeParse(
    v.object({
      models: v.array(v.object({ slug: v.string(), visibility: v.string() })),
    }),
    await catalog.json(),
  );
  if (!parsed.success) throw new Error('Invalid ChatGPT model catalog');
  const models = parsed.output.models
    .filter((item) => item.visibility === 'list')
    .map((item) => item.slug);
  if (!models.includes(model))
    throw new Error(
      `ChatGPT model ${model} unavailable; available models: ${models.join(', ')}`,
    );
}

function rejectStreamError(type: string, code: unknown): never {
  const safeCode =
    typeof code === 'string' && /^[a-z0-9_]{1,100}$/.test(code)
      ? `: ${code}`
      : '';
  if (code === 'subscription_sharing_usage_limit_exceeded')
    throw new RateLimitError(`ChatGPT ${type}${safeCode}`);
  throw new Error(`ChatGPT ${type}${safeCode}`);
}

async function readResponse(response: Response): Promise<string> {
  if (!response.body) throw new Error('Empty ChatGPT response');
  let buffer = '',
    text = '';
  let completed = false;
  const consume = (line: string) => {
    if (!line.startsWith('data:')) return;
    const data = line.slice(5).trim();
    if (!data || data === '[DONE]') return;
    const event = JSON.parse(data);
    if (
      ['error', 'response.failed', 'response.incomplete'].includes(event.type)
    ) {
      rejectStreamError(event.type, event.response?.error?.code ?? event.code);
    }
    if (
      event.type === 'response.refusal.delta' ||
      event.type === 'response.refusal.done'
    )
      throw new Error('ChatGPT refused the request');
    if (event.type === 'response.output_text.delta') text += event.delta;
    if (event.type === 'response.completed') completed = true;
  };
  const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += value;
      const lines = buffer.split('\n');
      buffer = lines.pop() ?? '';
      for (const line of lines) consume(line);
    }
  } finally {
    await reader.cancel();
    reader.releaseLock();
  }
  consume(buffer);
  if (!completed) throw new Error('ChatGPT did not complete response');
  if (!text.trim()) throw new Error('Empty ChatGPT response');
  return text;
}
