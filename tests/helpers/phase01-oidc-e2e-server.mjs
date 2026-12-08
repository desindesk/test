import 'reflect-metadata';
import { createHash, createSign, generateKeyPairSync, randomUUID } from 'node:crypto';
import http from 'node:http';
import { Test } from '@nestjs/testing';
import {
  AppModule,
  Auth0IdentityAdapter,
  CompositeAuthTokenVerifier,
  IDENTITY_PROVIDER_PORT,
} from '@cwos/api';
import { startTestPostgres } from './pg-test-harness.ts';

function toBase64Url(input) {
  return Buffer.from(input)
    .toString('base64')
    .replace(/=/g, '')
    .replace(/\+/g, '-')
    .replace(/\//g, '_');
}

function signRs256Jwt(payload, privateKey, kid) {
  const header = toBase64Url(JSON.stringify({ alg: 'RS256', typ: 'JWT', kid }));
  const body = toBase64Url(JSON.stringify(payload));
  const signer = createSign('RSA-SHA256');
  signer.update(`${header}.${body}`);
  signer.end();
  return `${header}.${body}.${toBase64Url(signer.sign(privateKey))}`;
}

const kid = 'cwos-e2e-rsa';
const keys = generateKeyPairSync('rsa', { modulusLength: 2048 });
const publicJwk = {
  ...keys.publicKey.export({ format: 'jwk' }),
  kid,
  use: 'sig',
  alg: 'RS256',
};

const clientId = 'cwos_e2e_desktop_client';
const audience = 'https://api.creativeworkos.local';
const authCodes = new Map();

let oidcBaseUrl = '';

const oidcServer = http.createServer(async (req, res) => {
  const url = new URL(req.url || '/', 'http://127.0.0.1');
  const chunks = [];
  for await (const chunk of req) chunks.push(Buffer.from(chunk));
  const rawBody = Buffer.concat(chunks).toString('utf8');
  const body = rawBody ? JSON.parse(rawBody) : {};

  if (req.method === 'GET' && url.pathname === '/.well-known/jwks.json') {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ keys: [publicJwk] }));
    return;
  }

  if (req.method === 'POST' && url.pathname === '/oauth/token') {
    const code = String(body.code || '');
    const rec = authCodes.get(code);
    if (!rec || body.redirect_uri !== rec.redirectUri) {
      res.writeHead(401, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'invalid_grant' }));
      return;
    }
    if (rec.codeChallenge) {
      const derived = toBase64Url(createHash('sha256').update(String(body.code_verifier || '')).digest());
      if (derived !== rec.codeChallenge) {
        res.writeHead(401, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: 'invalid_grant' }));
        return;
      }
    }
    authCodes.delete(code);
    const now = Math.floor(Date.now() / 1000);
    const idToken = signRs256Jwt(
      {
        iss: oidcBaseUrl,
        aud: clientId,
        sub: rec.subject,
        email: rec.email,
        email_verified: true,
        nonce: rec.nonce,
        name: 'Desktop Studio Lead',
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

  res.writeHead(404).end();
});

await new Promise((resolve) => oidcServer.listen(0, '127.0.0.1', resolve));
oidcBaseUrl = `http://127.0.0.1:${oidcServer.address().port}/`;

process.env.NODE_ENV = 'test';
process.env.AUTH0_DOMAIN = 'cwos-e2e.auth0.local';
process.env.AUTH0_ISSUER_BASE_URL = oidcBaseUrl;
process.env.AUTH0_CLIENT_ID = clientId;
process.env.AUTH0_AUDIENCE = audience;

const pg = await startTestPostgres();
const modRef = await Test.createTestingModule({
  imports: [
    AppModule.register({
      databaseUrl: pg.databaseUrl,
      tokenVerifier: new CompositeAuthTokenVerifier(null),
    }),
  ],
})
  .overrideProvider(IDENTITY_PROVIDER_PORT)
  .useClass(Auth0IdentityAdapter)
  .compile();

const apiApp = modRef.createNestApplication(undefined, { rawBody: true });
apiApp.enableCors({ origin: true });
await apiApp.init();
await apiApp.listen(0, '127.0.0.1');
const apiBaseUrl = `http://127.0.0.1:${apiApp.getHttpServer().address().port}`;

const controlServer = http.createServer(async (req, res) => {
  const url = new URL(req.url || '/', 'http://127.0.0.1');
  if (req.method === 'POST' && url.pathname === '/issue-code') {
    const chunks = [];
    for await (const c of req) chunks.push(Buffer.from(c));
    const params = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    const code = `cwos_auth_code_${randomUUID()}`;
    authCodes.set(code, {
      subject: params.subject || 'google-oauth2|e2e-lead-1',
      email: params.email || 'lead.desktop@studio.example',
      nonce: params.nonce,
      codeChallenge: params.codeChallenge,
      redirectUri: params.redirectUri || 'cwos://auth/callback',
    });
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ code }));
    return;
  }

  if (url.pathname === '/shutdown') {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end('{"closing":true}');
    setImmediate(async () => {
      controlServer.close();
      oidcServer.close();
      await apiApp.close();
      await pg.cleanup();
      process.exit(0);
    });
    return;
  }

  res.writeHead(404).end();
});

await new Promise((resolve) => controlServer.listen(0, '127.0.0.1', resolve));
const controlBaseUrl = `http://127.0.0.1:${controlServer.address().port}`;

console.log(
  JSON.stringify({
    ready: true,
    apiBaseUrl,
    oidcBaseUrl,
    controlBaseUrl,
    clientId,
    audience,
    domain: 'cwos-e2e.auth0.local',
  }),
);
