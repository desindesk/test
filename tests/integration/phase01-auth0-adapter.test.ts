import 'reflect-metadata';
import {
  createHash,
  createSign,
  generateKeyPairSync,
  type JsonWebKey as NodeJsonWebKey,
  randomUUID,
} from 'node:crypto';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import {
  Auth0IdentityAdapter,
  Auth0JwksTokenVerifier,
} from '@cwos/api';
import { Auth0PkceCoordinator } from '@cwos/desktop/auth';

function toBase64Url(input: Buffer | string): string {
  return Buffer.from(input)
    .toString('base64')
    .replace(/=/g, '')
    .replace(/\+/g, '-')
    .replace(/\//g, '_');
}

function signRs256Jwt(
  payload: Record<string, unknown>,
  privateKey: ReturnType<typeof generateKeyPairSync>['privateKey'],
  kid: string,
): string {
  const header = toBase64Url(JSON.stringify({ alg: 'RS256', typ: 'JWT', kid }));
  const body = toBase64Url(JSON.stringify(payload));
  const signer = createSign('RSA-SHA256');
  signer.update(`${header}.${body}`);
  signer.end();
  const sig = toBase64Url(signer.sign(privateKey));
  return `${header}.${body}.${sig}`;
}

describe('Auth0 Identity & Management HTTP/JWKS Adapter Integration (AUTH-01)', () => {
  const kid = 'cwos-test-rsa-1';
  const keys = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const publicJwk = {
    ...(keys.publicKey.export({ format: 'jwk' }) as NodeJsonWebKey),
    kid,
    use: 'sig',
    alg: 'RS256',
  };

  const clientId = 'cwos_live_test_client';
  const apiAudience = 'https://api.creativeworkos.local';
  const mgmtClientId = 'cwos_m2m_client';
  const mgmtClientSecret = 'cwos_m2m_secret';

  const dbUsers = new Map<string, { id: string; email: string; password: string; verified: boolean }>();
  const authCodes = new Map<
    string,
    {
      subject: string;
      email: string;
      emailVerified: boolean;
      nonce?: string;
      codeChallenge?: string;
      redirectUri: string;
    }
  >();
  const mgmtUsers = new Map<string, { user_id: string; email: string; email_verified: boolean }>();
  let expectedMgmtBearer = '';
  let resetRequestedEmails: string[] = [];

  let server: http.Server;
  let issuerBaseUrl = '';
  const prevEnv: Record<string, string | undefined> = {};

  function setEnv(k: string, v: string | undefined) {
    if (!(k in prevEnv)) {
      prevEnv[k] = process.env[k];
    }
    if (v === undefined) {
      delete process.env[k];
    } else {
      process.env[k] = v;
    }
  }

  beforeAll(async () => {
    server = http.createServer(async (req, res) => {
      const url = new URL(req.url || '/', 'http://127.0.0.1');
      const chunks: Buffer[] = [];
      for await (const chunk of req) {
        chunks.push(Buffer.from(chunk));
      }
      const rawBody = Buffer.concat(chunks).toString('utf8');
      const body = rawBody ? (JSON.parse(rawBody) as Record<string, unknown>) : {};

      if (req.method === 'GET' && url.pathname === '/.well-known/jwks.json') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ keys: [publicJwk] }));
        return;
      }

      if (req.method === 'POST' && url.pathname === '/dbconnections/signup') {
        const email = String(body.email || '').trim().toLowerCase();
        const password = String(body.password || '');
        if (password.length < 8) {
          res.writeHead(400, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: 'PasswordStrengthError', description: 'Weak password' }));
          return;
        }
        if (dbUsers.has(email)) {
          res.writeHead(400, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: 'user_exists' }));
          return;
        }
        const id = randomUUID().replace(/-/g, '').slice(0, 24);
        dbUsers.set(email, { id, email, password, verified: true });
        mgmtUsers.set(`auth0|${id}`, { user_id: `auth0|${id}`, email, email_verified: true });
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ _id: id, email, email_verified: true }));
        return;
      }

      if (req.method === 'POST' && url.pathname === '/dbconnections/change_password') {
        resetRequestedEmails.push(String(body.email || '').trim().toLowerCase());
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true }));
        return;
      }

      if (req.method === 'POST' && url.pathname === '/oauth/token') {
        const grantType = String(body.grant_type || '');
        if (grantType === 'client_credentials') {
          if (
            body.client_id !== mgmtClientId ||
            body.client_secret !== mgmtClientSecret ||
            body.audience !== `${issuerBaseUrl}api/v2/`
          ) {
            res.writeHead(401, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ error: 'access_denied' }));
            return;
          }
          expectedMgmtBearer = `m2m_${randomUUID()}`;
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(
            JSON.stringify({
              access_token: expectedMgmtBearer,
              token_type: 'Bearer',
              expires_in: 3600,
            }),
          );
          return;
        }

        if (grantType === 'password') {
          const email = String(body.username || '').trim().toLowerCase();
          const rec = dbUsers.get(email);
          if (!rec || rec.password !== String(body.password || '')) {
            res.writeHead(403, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ error: 'invalid_grant' }));
            return;
          }
          const now = Math.floor(Date.now() / 1000);
          const idToken = signRs256Jwt(
            {
              iss: issuerBaseUrl,
              aud: clientId,
              sub: `auth0|${rec.id}`,
              email: rec.email,
              email_verified: rec.verified,
              iat: now,
              exp: now + 300,
            },
            keys.privateKey,
            kid,
          );
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ id_token: idToken }));
          return;
        }

        if (grantType === 'authorization_code') {
          const code = String(body.code || '');
          const rec = authCodes.get(code);
          if (!rec || body.redirect_uri !== rec.redirectUri) {
            res.writeHead(401, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ error: 'invalid_grant' }));
            return;
          }
          if (rec.codeChallenge) {
            const verifier = String(body.code_verifier || '');
            const derivedChallenge = toBase64Url(createHash('sha256').update(verifier).digest());
            if (derivedChallenge !== rec.codeChallenge) {
              res.writeHead(401, { 'content-type': 'application/json' });
              res.end(JSON.stringify({ error: 'invalid_grant' }));
              return;
            }
          }
          authCodes.delete(code);
          const now = Math.floor(Date.now() / 1000);
          const idToken = signRs256Jwt(
            {
              iss: issuerBaseUrl,
              aud: clientId,
              sub: rec.subject,
              email: rec.email,
              email_verified: rec.emailVerified,
              nonce: rec.nonce,
              iat: now,
              exp: now + 300,
            },
            keys.privateKey,
            kid,
          );
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ id_token: idToken }));
          return;
        }
      }

      if (req.method === 'GET' && url.pathname.startsWith('/api/v2/users/')) {
        if (req.headers.authorization !== `Bearer ${expectedMgmtBearer}`) {
          res.writeHead(401, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: 'unauthorized' }));
          return;
        }
        const subject = decodeURIComponent(url.pathname.slice('/api/v2/users/'.length));
        const user = mgmtUsers.get(subject);
        if (!user) {
          res.writeHead(404, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ statusCode: 404, message: 'User not found' }));
          return;
        }
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify(user));
        return;
      }

      res.writeHead(404).end();
    });

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const addr = server.address() as AddressInfo;
    issuerBaseUrl = `http://127.0.0.1:${addr.port}/`;
  });

  afterEach(() => {
    for (const [k, v] of Object.entries(prevEnv)) {
      if (v === undefined) {
        delete process.env[k];
      } else {
        process.env[k] = v;
      }
    }
    resetRequestedEmails = [];
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  it('fails closed with 503 when Auth0 tenant env vars are unconfigured', async () => {
    setEnv('AUTH0_DOMAIN', 'example.us.auth0.com');
    setEnv('AUTH0_CLIENT_ID', 'replace-with-client-id');
    const adapter = new Auth0IdentityAdapter();

    await expect(
      adapter.signInWithEmailPassword({ email: 'a@studio.com', password: 'password123' }),
    ).rejects.toMatchObject({ code: 'TRANSIENT_UNAVAILABLE', statusCode: 503 });
  });

  it('executes full Auth0 OIDC signup, RS256 JWKS sign-in, PKCE S256 code exchange, and Management API lookup over HTTP', async () => {
    setEnv('NODE_ENV', 'test');
    setEnv('AUTH0_DOMAIN', 'cwos-test.auth0.local');
    setEnv('AUTH0_ISSUER_BASE_URL', issuerBaseUrl);
    setEnv('AUTH0_CLIENT_ID', clientId);
    setEnv('AUTH0_AUDIENCE', apiAudience);
    setEnv('AUTH0_MGMT_CLIENT_ID', mgmtClientId);
    setEnv('AUTH0_MGMT_CLIENT_SECRET', mgmtClientSecret);
    setEnv('AUTH0_MICROSOFT_CONNECTION', 'waad');

    const adapter = new Auth0IdentityAdapter();

    // 1. Signup + password login + RS256 JWKS verification
    const signedUp = await adapter.signUpWithEmailPassword({
      email: 'director@studio.example',
      password: 'StrongPassword!2026',
    });
    expect(signedUp.provider).toBe('email_password');
    expect(signedUp.issuer).toBe(issuerBaseUrl);

    const signedIn = await adapter.signInWithEmailPassword({
      email: 'director@studio.example',
      password: 'StrongPassword!2026',
    });
    expect(signedIn.providerSubject).toBe(signedUp.providerSubject);
    expect(signedIn.email).toBe('director@studio.example');

    // 2. Desktop PKCE S256 flow + configurable Microsoft Entra connection ('waad') + nonce validation
    const pkce = new Auth0PkceCoordinator();
    const loginReq = pkce.createLoginRequest({
      auth0Domain: 'cwos-test.auth0.local',
      issuerBaseUrl,
      clientId,
      audience: apiAudience,
      redirectUri: 'cwos://auth/callback',
      provider: 'microsoft',
    });
    const authorizeParsed = new URL(loginReq.authorizeUrl);
    expect(authorizeParsed.searchParams.get('connection')).toBe('waad');

    const authCode = 'code-pkce-valid-1';
    authCodes.set(authCode, {
      subject: 'waad|ms-user-42',
      email: 'director.ms@studio.example',
      emailVerified: true,
      nonce: loginReq.nonce,
      codeChallenge: loginReq.codeChallenge,
      redirectUri: 'cwos://auth/callback',
    });
    mgmtUsers.set('waad|ms-user-42', {
      user_id: 'waad|ms-user-42',
      email: 'director.ms@studio.example',
      email_verified: true,
    });

    const callbackData = pkce.validateCallback(
      `cwos://auth/callback?code=${authCode}&state=${loginReq.state}`,
    );
    const exchanged = await adapter.exchangeAuthorizationCode({
      provider: callbackData.provider!,
      authorizationCode: callbackData.code,
      redirectUri: callbackData.redirectUri,
      codeVerifier: callbackData.codeVerifier,
      nonce: callbackData.nonce,
    });
    expect(exchanged.providerSubject).toBe('waad|ms-user-42');
    expect(exchanged.email).toBe('director.ms@studio.example');

    // 3. Management API M2M client_credentials ownership verification (valid + 404 missing user)
    const verifiedSubject = await adapter.verifyExternalSubjectOwnership({
      provider: 'microsoft',
      issuer: issuerBaseUrl,
      providerSubject: 'waad|ms-user-42',
    });
    expect(verifiedSubject).toEqual({
      verified: true,
      providerEmail: 'director.ms@studio.example',
      emailVerified: true,
    });

    const missingSubject = await adapter.verifyExternalSubjectOwnership({
      provider: 'google',
      issuer: issuerBaseUrl,
      providerSubject: 'google-oauth2|nonexistent',
    });
    expect(missingSubject).toEqual({
      verified: false,
      providerEmail: null,
      emailVerified: false,
    });

    // 4. Password reset triggers /dbconnections/change_password + API JWKS verifier validates issuer tokens
    await adapter.requestPasswordReset('director@studio.example');
    expect(resetRequestedEmails).toEqual(['director@studio.example']);

    const jwksVerifier = new Auth0JwksTokenVerifier({
      issuer: issuerBaseUrl,
      audience: apiAudience,
    });
    const now = Math.floor(Date.now() / 1000);
    const apiJwt = signRs256Jwt(
      {
        iss: issuerBaseUrl,
        aud: apiAudience,
        sub: signedUp.providerSubject,
        exp: now + 300,
        'https://creativeworkos.app/account_id': randomUUID(),
        'https://creativeworkos.app/session_id': randomUUID(),
      },
      keys.privateKey,
      kid,
    );
    const jwtClaims = await jwksVerifier.verifyJwt(apiJwt, now);
    expect(jwtClaims.subject).toBe(signedUp.providerSubject);
  });
});
