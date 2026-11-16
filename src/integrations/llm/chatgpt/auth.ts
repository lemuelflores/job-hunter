import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createLocalJWKSet, jwtVerify } from 'jose';
import * as v from 'valibot';
import { retryAfterMs } from '../classify.ts';
import {
  AuthenticationError,
  type AuthOptions,
  RateLimitError,
} from '../types.ts';

const ISSUER = 'https://auth.openai.com';
const RESOURCE = 'https://api.openai.com/v1';
const SIGN_IN = 'Run job-hunter auth to sign in with ChatGPT';
const AUTH_PATH = fileURLToPath(
  new URL('../../../../.auth.json', import.meta.url),
);

export interface Credentials {
  type: 'oauth';
  access: string;
}

export interface CredentialOptions extends AuthOptions {
  fetch?: typeof fetch;
  authPath?: string;
  callbackPort?: number;
}

const nonempty = v.pipe(v.string(), v.nonEmpty());
const PlanCredentialsSchema = v.object({
  type: v.literal('chatgpt-plan'),
  version: v.literal(1),
  access: nonempty,
  refresh: nonempty,
  expires: v.pipe(v.number(), v.finite()),
  earliestRefreshAt: v.optional(v.pipe(v.number(), v.finite())),
  clientId: nonempty,
  hostId: nonempty,
  subject: nonempty,
  idToken: nonempty,
  scopes: v.array(v.string()),
});
type PlanCredentials = v.InferOutput<typeof PlanCredentialsSchema>;
const ObjectSchema = v.pipe(
  v.unknown(),
  v.check((value) => !Array.isArray(value)),
  v.record(v.string(), v.unknown()),
);
const TokenSchema = v.object({
  access_token: nonempty,
  refresh_token: nonempty,
  id_token: v.optional(nonempty),
  expires_in: v.pipe(v.number(), v.finite(), v.gtValue(0)),
  scope: nonempty,
  token_type: nonempty,
  earliest_refresh_at: v.optional(
    v.union([v.string(), v.pipe(v.number(), v.finite())]),
  ),
});

async function readAuth(path: string): Promise<Record<string, unknown>> {
  try {
    return v.parse(ObjectSchema, JSON.parse(await readFile(path, 'utf8')));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return {};
    throw new AuthenticationError(
      `Cannot read ChatGPT credentials at ${path}. ${SIGN_IN}`,
      { cause: error },
    );
  }
}

async function saveAuth(
  path: string,
  credentials: PlanCredentials,
): Promise<void> {
  const saved = await readAuth(path);
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const temporary = `${path}.${randomBytes(12).toString('hex')}.tmp`;
  try {
    await writeFile(
      temporary,
      `${JSON.stringify({ ...saved, openai: credentials })}\n`,
      { mode: 0o600, flag: 'wx' },
    );
    await rename(temporary, path);
  } finally {
    await rm(temporary, { force: true });
  }
}

async function hostIdentity(path: string): Promise<string> {
  const hostPath = `${path}.host-id`;
  await mkdir(dirname(hostPath), { recursive: true, mode: 0o700 });
  try {
    await writeFile(hostPath, `urn:uuid:${randomUUID()}\n`, {
      mode: 0o600,
      flag: 'wx',
    });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
  }
  const host = (await readFile(hostPath, 'utf8')).trim();
  if (
    !/^urn:uuid:[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(
      host,
    )
  )
    throw new AuthenticationError('Invalid saved ChatGPT host identity');
  return host;
}

async function exchange(
  parameters: Record<string, string>,
  options: CredentialOptions,
) {
  const timeout = AbortSignal.timeout(30_000);
  const response = await (options.fetch ?? fetch)(
    `${ISSUER}/api/accounts/oauth/token`,
    {
      method: 'POST',
      redirect: 'error',
      signal: options.signal
        ? AbortSignal.any([options.signal, timeout])
        : timeout,
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ ...parameters, resource: RESOURCE }),
    },
  );
  if (response.status === 429)
    throw new RateLimitError(
      'ChatGPT token exchange HTTP 429',
      'UNKNOWN',
      retryAfterMs('chatgpt', response.headers, null, Date.now()),
    );
  if (response.status >= 500)
    throw new Error(`ChatGPT token exchange HTTP ${response.status}`);
  if (!response.ok)
    throw new AuthenticationError(
      `ChatGPT token exchange HTTP ${response.status}. ${SIGN_IN}`,
    );
  let value: unknown;
  try {
    value = await response.json();
  } catch (error) {
    throw new AuthenticationError('Invalid ChatGPT token response', {
      cause: error,
    });
  }
  const parsed = v.safeParse(TokenSchema, value);
  if (!parsed.success || parsed.output.token_type.toLowerCase() !== 'bearer')
    throw new AuthenticationError('Invalid ChatGPT token response');
  if (!parsed.output.scope.split(/\s+/).includes('chatgpt.tokens.use.direct'))
    throw new AuthenticationError('ChatGPT plan permission was not granted');
  return parsed.output;
}

const credentialRequests = new Map<string, Promise<Credentials>>();

export async function getCredentials(
  options: CredentialOptions = {},
): Promise<Credentials> {
  const path = options.authPath ?? AUTH_PATH;
  const pending = credentialRequests.get(path);
  if (pending) return pending;
  const request = loadCredentials(options);
  credentialRequests.set(path, request);
  try {
    return await request;
  } finally {
    credentialRequests.delete(path);
  }
}

async function loadCredentials(
  options: CredentialOptions,
): Promise<Credentials> {
  const path = options.authPath ?? AUTH_PATH;
  const result = v.safeParse(
    PlanCredentialsSchema,
    (await readAuth(path)).openai,
  );
  if (
    !result.success ||
    !result.output.scopes.includes('chatgpt.tokens.use.direct')
  ) {
    throw new AuthenticationError(`No valid ChatGPT plan login. ${SIGN_IN}`);
  }
  const auth = result.output;
  if (auth.expires > Date.now() + 30_000)
    return { type: 'oauth', access: auth.access };
  if (auth.earliestRefreshAt && auth.earliestRefreshAt > Date.now()) {
    if (auth.expires > Date.now())
      return { type: 'oauth', access: auth.access };
    throw new Error('ChatGPT token refresh is not yet permitted; retry later');
  }
  const token = await exchange(
    {
      grant_type: 'refresh_token',
      client_id: auth.clientId,
      refresh_token: auth.refresh,
    },
    options,
  );
  const updated: PlanCredentials = {
    ...auth,
    access: token.access_token,
    refresh: token.refresh_token,
    expires: Date.now() + token.expires_in * 1000,
    earliestRefreshAt: refreshTime(token.earliest_refresh_at),
    scopes: token.scope.split(/\s+/),
  };
  await saveAuth(path, updated);
  return { type: 'oauth', access: updated.access };
}

function refreshTime(value: string | number | undefined): number | undefined {
  if (value === undefined) return undefined;
  const time =
    typeof value === 'string'
      ? Date.parse(value)
      : value < 1e12
        ? value * 1000
        : value;
  if (!Number.isFinite(time))
    throw new AuthenticationError('Invalid ChatGPT refresh time');
  return time;
}

async function verifyIdentity(
  token: string,
  clientId: string,
  nonce: string,
  options: CredentialOptions,
): Promise<string> {
  const response = await (options.fetch ?? fetch)(
    `${ISSUER}/.well-known/jwks.json`,
    {
      redirect: 'error',
      signal: options.signal
        ? AbortSignal.any([options.signal, AbortSignal.timeout(30_000)])
        : AbortSignal.timeout(30_000),
    },
  );
  if (!response.ok)
    throw new Error(`ChatGPT identity keys HTTP ${response.status}`);
  const data: unknown = await response.json();
  const parsed = v.safeParse(
    v.object({ keys: v.array(v.record(v.string(), v.unknown())) }),
    data,
  );
  if (!parsed.success)
    throw new AuthenticationError('Invalid ChatGPT identity keys');
  try {
    const { payload } = await jwtVerify(
      token,
      createLocalJWKSet(parsed.output),
      {
        issuer: ISSUER,
        audience: clientId,
        algorithms: ['RS256'],
        requiredClaims: ['sub', 'exp', 'iat', 'nonce'],
      },
    );
    if (
      !payload.sub ||
      payload.nonce !== nonce ||
      typeof payload.iat !== 'number' ||
      payload.iat > Math.floor(Date.now() / 1000) + 5
    )
      throw new Error('Invalid identity claims');
    return payload.sub;
  } catch (error) {
    throw new AuthenticationError('Invalid ChatGPT identity token', {
      cause: error,
    });
  }
}

export async function authenticate(
  options: CredentialOptions = {},
): Promise<void> {
  const signal = AbortSignal.any([
    AbortSignal.timeout(5 * 60_000),
    ...(options.signal ? [options.signal] : []),
  ]);
  signal.throwIfAborted();
  const path = options.authPath ?? AUTH_PATH;
  const port = options.callbackPort ?? 1455;
  const redirectUri = `http://127.0.0.1:${port}/auth/callback`;
  const saved = v.safeParse(
    PlanCredentialsSchema,
    (await readAuth(path)).openai,
  );
  const previous = saved.success ? saved.output : undefined;
  const hostId = previous?.hostId ?? (await hostIdentity(path));
  const verifier = randomBytes(32).toString('base64url');
  const state = randomBytes(32).toString('base64url');
  const nonce = randomBytes(32).toString('base64url');
  const url = new URL(`${ISSUER}/api/accounts/authorize`);
  url.search = new URLSearchParams({
    response_type: 'code',
    client_id: previous?.clientId ?? 'dynamic_agent_client',
    ...(!previous ? { agent_name_hint: 'Job Hunter' } : {}),
    ext_agent_host_id: hostId,
    redirect_uri: redirectUri,
    scope:
      'openid profile email offline_access resource.invoke chatgpt.tokens.use.direct',
    resource: RESOURCE,
    state,
    nonce,
    code_challenge: createHash('sha256').update(verifier).digest('base64url'),
    code_challenge_method: 'S256',
  }).toString();
  let resolveLogin!: () => void;
  let rejectLogin!: (error: unknown) => void;
  const completed = new Promise<void>((resolve, reject) => {
    resolveLogin = resolve;
    rejectLogin = reject;
  });
  let exchanging = false;
  const server = createServer((request, response) => {
    response.setHeader('Content-Type', 'text/plain; charset=utf-8');
    response.setHeader('Cache-Control', 'no-store');
    response.setHeader('Connection', 'close');
    let callback: URL;
    try {
      callback = new URL(request.url ?? '/', redirectUri);
    } catch {
      response.writeHead(400).end('Invalid URL');
      return;
    }
    if (callback.pathname !== '/auth/callback') {
      response.writeHead(404).end('Not found');
      return;
    }
    if (
      request.method !== 'GET' ||
      request.headers.host !== `127.0.0.1:${port}` ||
      callback.searchParams.get('state') !== state
    ) {
      response.writeHead(400).end('Invalid OAuth callback');
      return;
    }
    if (exchanging) {
      response.writeHead(409).end('Sign-in already in progress');
      return;
    }
    const code = callback.searchParams.get('code');
    const callbackClient = callback.searchParams.get('client_id');
    const clientId = previous?.clientId ?? callbackClient;
    if (
      callback.searchParams.has('error') ||
      !code ||
      !clientId ||
      clientId === 'dynamic_agent_client' ||
      (previous && callbackClient && callbackClient !== previous.clientId)
    ) {
      response.writeHead(400).end('Invalid or denied sign-in.');
      rejectLogin(new AuthenticationError('ChatGPT sign-in denied or invalid'));
      return;
    }
    exchanging = true;
    void (async () => {
      try {
        const token = await exchange(
          {
            grant_type: 'authorization_code',
            client_id: clientId,
            code,
            redirect_uri: redirectUri,
            code_verifier: verifier,
          },
          { ...options, signal },
        );
        if (!token.id_token)
          throw new AuthenticationError('ChatGPT identity token missing');
        const subject = await verifyIdentity(token.id_token, clientId, nonce, {
          ...options,
          signal,
        });
        if (previous && subject !== previous.subject)
          throw new AuthenticationError(
            'ChatGPT account does not match saved registration',
          );
        signal.throwIfAborted();
        await saveAuth(path, {
          type: 'chatgpt-plan',
          version: 1,
          access: token.access_token,
          refresh: token.refresh_token,
          expires: Date.now() + token.expires_in * 1000,
          earliestRefreshAt: refreshTime(token.earliest_refresh_at),
          clientId,
          hostId,
          subject,
          idToken: token.id_token,
          scopes: token.scope.split(/\s+/),
        });
        response.end('Signed in to Job Hunter. You can close this window.');
        resolveLogin();
      } catch (error) {
        response
          .writeHead(500)
          .end('Sign-in failed. See the Job Hunter terminal.');
        rejectLogin(error);
      }
    })();
  });
  const abort = () => rejectLogin(signal.reason);
  signal.addEventListener('abort', abort, { once: true });
  server.on('error', rejectLogin);
  try {
    server.listen(port, '127.0.0.1', () => {
      if (signal.aborted) {
        abort();
        return;
      }
      try {
        options.onAuthorize?.(url.toString());
      } catch (error) {
        rejectLogin(error);
      }
    });
    await completed;
  } finally {
    signal.removeEventListener('abort', abort);
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
      server.closeAllConnections();
    });
  }
}
