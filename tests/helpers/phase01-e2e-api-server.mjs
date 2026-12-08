import 'reflect-metadata';
import { randomUUID } from 'node:crypto';
import http from 'node:http';
import { Test } from '@nestjs/testing';
import {
  AppModule,
  CompositeAuthTokenVerifier,
  IDENTITY_PROVIDER_PORT,
} from '@cwos/api';
import { DomainError } from '@cwos/domain';
import { createDefaultWorker } from '@cwos/worker';
import { startTestPostgres } from './pg-test-harness.ts';

class BrowserTestAuth0Adapter {
  providerName = 'auth0';
  users = new Map();

  async verifyExternalSubjectOwnership() {
    return { verified: true, providerEmail: null, emailVerified: true };
  }

  async signUpWithEmailPassword(params) {
    const email = params.email.trim().toLowerCase();
    if (this.users.has(email)) {
      throw new DomainError('CONFLICT', 'Exists', 409);
    }
    const subject = `auth0|${randomUUID()}`;
    this.users.set(email, { subject, password: params.password });
    return {
      provider: 'email_password',
      issuer: 'https://auth.creativeworkos.test/',
      providerSubject: subject,
      email,
      emailVerified: false,
      displayName: null,
    };
  }

  async signInWithEmailPassword(params) {
    const email = params.email.trim().toLowerCase();
    const rec = this.users.get(email);
    if (!rec || rec.password !== params.password) {
      throw new DomainError('UNAUTHENTICATED', 'Invalid email or password.', 401);
    }
    return {
      provider: 'email_password',
      issuer: 'https://auth.creativeworkos.test/',
      providerSubject: rec.subject,
      email,
      emailVerified: true,
      displayName: null,
    };
  }

  async exchangeAuthorizationCode() {
    throw new DomainError('UNAUTHENTICATED', 'Not used in browser email test', 401);
  }

  async requestPasswordReset() {
    return;
  }

  async confirmPasswordReset() {
    return null;
  }
}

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
  .useValue(new BrowserTestAuth0Adapter())
  .compile();

const apiApp = modRef.createNestApplication(undefined, { rawBody: true });
apiApp.enableCors({ origin: true });
await apiApp.init();
await apiApp.listen(0, '127.0.0.1');
const addr = apiApp.getHttpServer().address();
const apiBaseUrl = `http://127.0.0.1:${addr.port}`;

const delivered = [];
const emailAdapter = {
  providerName: 'e2e-sink',
  async sendMessage(params) {
    delivered.push({
      topic: params.topic,
      recipientEmail: params.recipientEmail,
      payload: params.payload,
    });
    return { delivered: true, providerMessageId: `e2e-${randomUUID()}` };
  },
};

const controlServer = http.createServer(async (req, res) => {
  const url = new URL(req.url || '/', 'http://127.0.0.1');
  if (url.pathname === '/run-outbox') {
    const worker = createDefaultWorker(pg.db, { emailAdapter });
    await worker.processNextBatch(20);
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ delivered }));
    return;
  }
  if (url.pathname === '/org-id') {
    const name = url.searchParams.get('name') || '';
    const rowRes = await pg.db.query(
      'SELECT id FROM organisations WHERE display_name = $1 LIMIT 1',
      [name],
    );
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ id: rowRes.rows[0]?.id ?? null }));
    return;
  }
  if (url.pathname === '/shutdown') {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end('{"closing":true}');
    setImmediate(async () => {
      controlServer.close();
      await apiApp.close();
      await pg.cleanup();
      process.exit(0);
    });
    return;
  }
  res.writeHead(404);
  res.end();
});

await new Promise((resolve) => controlServer.listen(0, '127.0.0.1', resolve));
const ctrlAddr = controlServer.address();
const controlBaseUrl = `http://127.0.0.1:${ctrlAddr.port}`;

console.log(JSON.stringify({ ready: true, apiBaseUrl, controlBaseUrl }));
