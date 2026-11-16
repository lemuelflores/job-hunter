import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';
import {
  authenticate,
  getCredentials,
} from '../src/integrations/llm/chatgpt/auth.ts';

test('registers, verifies and saves a ChatGPT plan identity', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'job-hunter-plan-auth-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const authPath = join(directory, 'auth.json');
  const controller = new AbortController();
  t.after(() => controller.abort());
  const { publicKey, privateKey } = await generateKeyPair('RS256');
  const key = {
    ...(await exportJWK(publicKey)),
    kid: 'test',
    alg: 'RS256',
    use: 'sig',
  };
  let authorize;
  let ready;
  const authorization = new Promise((resolve) => {
    ready = resolve;
  });
  const login = authenticate({
    authPath,
    callbackPort: 1456,
    signal: controller.signal,
    onAuthorize: (url) => {
      authorize = new URL(url);
      ready();
    },
    fetch: async (url, options) => {
      if (url.endsWith('/.well-known/jwks.json'))
        return Response.json({ keys: [key] });
      assert.equal(url, 'https://auth.openai.com/api/accounts/oauth/token');
      const body = new URLSearchParams(options.body);
      assert.equal(body.get('client_id'), 'issued-client');
      assert.equal(body.get('resource'), 'https://api.openai.com/v1');
      const idToken = await new SignJWT({
        nonce: authorize.searchParams.get('nonce'),
      })
        .setProtectedHeader({ alg: 'RS256', kid: 'test' })
        .setIssuer('https://auth.openai.com')
        .setAudience('issued-client')
        .setSubject('subject')
        .setIssuedAt()
        .setExpirationTime('1h')
        .sign(privateKey);
      return Response.json({
        access_token: 'access',
        refresh_token: 'refresh',
        id_token: idToken,
        expires_in: 3600,
        token_type: 'Bearer',
        scope:
          'openid offline_access resource.invoke chatgpt.tokens.use.direct',
      });
    },
  });
  login.catch(() => {});
  await Promise.race([authorization, login]);
  assert.equal(authorize.pathname, '/api/accounts/authorize');
  assert.equal(authorize.searchParams.get('client_id'), 'dynamic_agent_client');
  const callback = new URL(authorize.searchParams.get('redirect_uri'));
  callback.searchParams.set('state', authorize.searchParams.get('state'));
  callback.searchParams.set('code', 'code');
  callback.searchParams.set('client_id', 'issued-client');
  assert.equal((await fetch(callback)).status, 200);
  await login;
  assert.equal((await getCredentials({ authPath })).access, 'access');
  assert.equal(
    JSON.parse(await readFile(authPath, 'utf8')).openai.clientId,
    'issued-client',
  );
});

test('concurrent callers refresh once and save rotated tokens', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'job-hunter-plan-refresh-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const authPath = join(directory, 'auth.json');
  const saved = {
    type: 'chatgpt-plan',
    version: 1,
    access: 'old',
    refresh: 'refresh-old',
    expires: 1,
    clientId: 'client',
    hostId: 'host',
    subject: 'subject',
    idToken: 'identity',
    scopes: ['chatgpt.tokens.use.direct'],
  };
  await writeFile(
    authPath,
    JSON.stringify({ openai: saved, unrelated: 'preserved' }),
  );
  let calls = 0;
  const options = {
    authPath,
    fetch: async (url, init) => {
      calls++;
      assert.equal(url, 'https://auth.openai.com/api/accounts/oauth/token');
      const body = new URLSearchParams(init.body);
      assert.equal(body.get('client_id'), 'client');
      assert.equal(body.get('refresh_token'), 'refresh-old');
      assert.equal(body.get('resource'), 'https://api.openai.com/v1');
      return Response.json({
        access_token: 'new',
        refresh_token: 'refresh-new',
        expires_in: 3600,
        token_type: 'Bearer',
        scope: 'chatgpt.tokens.use.direct',
      });
    },
  };
  const [first, second] = await Promise.all([
    getCredentials(options),
    getCredentials(options),
  ]);
  assert.equal(calls, 1);
  assert.equal(first.access, 'new');
  assert.deepEqual(first, second);
  const result = JSON.parse(await readFile(authPath, 'utf8'));
  assert.equal(result.unrelated, 'preserved');
  assert.equal(result.openai.refresh, 'refresh-new');
});

test('does not refresh a still-valid token before the provider permits it', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'job-hunter-plan-timing-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const authPath = join(directory, 'auth.json');
  await writeFile(
    authPath,
    JSON.stringify({
      openai: {
        type: 'chatgpt-plan',
        version: 1,
        access: 'still-valid',
        refresh: 'refresh',
        expires: Date.now() + 20_000,
        earliestRefreshAt: Date.now() + 10_000,
        clientId: 'client',
        hostId: 'host',
        subject: 'subject',
        idToken: 'identity',
        scopes: ['chatgpt.tokens.use.direct'],
      },
    }),
  );
  const credential = await getCredentials({
    authPath,
    fetch: async () => assert.fail('refresh was attempted too early'),
  });
  assert.equal(credential.access, 'still-valid');
});

for (const invalid of [
  'nonce',
  'issuer',
  'audience',
  'expired',
  'signature',
  'key',
]) {
  test(`rejects an identity token with invalid ${invalid} without saving credentials`, async (t) => {
    const directory = await mkdtemp(join(tmpdir(), 'job-hunter-plan-invalid-'));
    t.after(() => rm(directory, { recursive: true, force: true }));
    const authPath = join(directory, 'auth.json');
    const controller = new AbortController();
    t.after(() => controller.abort());
    const { publicKey, privateKey } = await generateKeyPair('RS256');
    const otherKey = await generateKeyPair('RS256');
    const key = {
      ...(await exportJWK(publicKey)),
      kid: 'test',
      alg: 'RS256',
      use: 'sig',
    };
    let ready;
    let authorize;
    const authorization = new Promise((resolve) => {
      ready = resolve;
    });
    const login = authenticate({
      authPath,
      callbackPort: 1456,
      signal: controller.signal,
      onAuthorize: (url) => ready(new URL(url)),
      fetch: async (url) => {
        if (url.endsWith('/.well-known/jwks.json'))
          return Response.json({ keys: [key] });
        const idToken = await new SignJWT({
          nonce:
            invalid === 'nonce' ? 'wrong' : authorize.searchParams.get('nonce'),
        })
          .setProtectedHeader({
            alg: 'RS256',
            kid: invalid === 'key' ? 'unknown' : 'test',
          })
          .setIssuer(
            invalid === 'issuer'
              ? 'https://wrong.example'
              : 'https://auth.openai.com',
          )
          .setAudience(
            invalid === 'audience' ? 'another-client' : 'issued-client',
          )
          .setSubject('subject')
          .setIssuedAt()
          .setExpirationTime(invalid === 'expired' ? '1 second ago' : '1h')
          .sign(invalid === 'signature' ? otherKey.privateKey : privateKey);
        return Response.json({
          access_token: 'access',
          refresh_token: 'refresh',
          id_token: idToken,
          expires_in: 3600,
          token_type: 'Bearer',
          scope:
            'openid offline_access resource.invoke chatgpt.tokens.use.direct',
        });
      },
    });
    login.catch(() => {});
    authorize = await Promise.race([authorization, login]);
    const callback = new URL(authorize.searchParams.get('redirect_uri'));
    callback.searchParams.set('state', authorize.searchParams.get('state'));
    callback.searchParams.set('code', 'code');
    callback.searchParams.set('client_id', 'issued-client');
    assert.equal((await fetch(callback)).status, 500);
    await assert.rejects(login, /Invalid ChatGPT identity token/);
    await assert.rejects(readFile(authPath), { code: 'ENOENT' });
  });
}
