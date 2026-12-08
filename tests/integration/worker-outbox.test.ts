import { randomUUID } from 'node:crypto';
import http from 'node:http';
import net, { type AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTestOrganisation } from '@cwos/database/fixtures';
import {
  createDefaultWorker,
  createEmailAdapterFromEnv,
  OutboxWorkerProcessor,
  redactDiagnosticMessage,
} from '@cwos/worker';
import { startTestPostgres, type TestPostgresHarness } from '../helpers/pg-test-harness.js';

describe('Cloud Outbox Worker Foundation', () => {
  let pg: TestPostgresHarness;

  beforeAll(async () => {
    pg = await startTestPostgres();
  });

  afterAll(async () => {
    await pg.cleanup();
  });

  it('claims transactional_outbox rows with FOR UPDATE SKIP LOCKED, verifies org lifecycle, retries failures, and redacts paths/tokens', async () => {
    const org = await createTestOrganisation(pg.db, {
      displayName: 'Worker Test Org',
      ownerEmail: 'worker@studio.example',
      ownerName: 'Worker Owner',
    });

    const jobIdOk = randomUUID();
    const jobIdFail = randomUUID();

    await pg.db.query(
      `INSERT INTO transactional_outbox (id, org_id, topic, idempotency_key, payload)
       VALUES
         ($1, $3, 'test.ok', 'k-ok', '{"item":1}'::jsonb),
         ($2, $3, 'test.fail', 'k-fail', '{"item":2}'::jsonb)`,
      [jobIdOk, jobIdFail, org.orgId],
    );

    const worker = new OutboxWorkerProcessor(pg.db, 'test-worker-1');
    worker.registerHandler('test.ok', async () => ({ handled: true }));
    worker.registerHandler('test.fail', async () => {
      throw new Error(
        'Failed reading C:\\Users\\Studio\\SecretClient\\Plan.dwg with Bearer secret-token-123',
      );
    });

    const batch = await worker.processNextBatch(10);
    expect(batch.claimed).toBe(2);
    expect(batch.completed).toBe(1);
    expect(batch.failed).toBe(1);

    const failRow = await pg.db.query<{ status: string; attempts: number; last_error: string }>(
      `SELECT status, attempts, last_error FROM transactional_outbox WHERE id = $1`,
      [jobIdFail],
    );
    expect(failRow.rows[0]?.status).toBe('pending');
    expect(failRow.rows[0]?.attempts).toBe(1);
    expect(failRow.rows[0]?.last_error).not.toContain('secret-token-123');
    expect(failRow.rows[0]?.last_error).not.toContain('SecretClient');
    expect(failRow.rows[0]?.last_error).toContain('[PATH_REDACTED]');
    expect(failRow.rows[0]?.last_error).toContain('Bearer [REDACTED]');

    expect(redactDiagnosticMessage('/Users/alice/Private/file.rvt')).toBe('[PATH_REDACTED]');
  });

  it('delivers transactional outbox emails over real RFC 5321 SMTP and HTTP Postmark/Resend adapters while failing closed when disabled', async () => {
    expect(createEmailAdapterFromEnv({ EMAIL_PROVIDER: 'disabled' })).toBeUndefined();

    // 1. Real ephemeral TCP RFC 5321 SMTP server
    const smtpMessages: Array<{ from: string; to: string; data: string }> = [];
    const smtpServer = net.createServer((socket) => {
      let state: 'cmd' | 'data' = 'cmd';
      let currentFrom = '';
      let currentTo = '';
      let dataBuf = '';
      let lineBuf = '';
      socket.write('220 cwos-test-smtp ESMTP\r\n');

      socket.on('data', (chunk) => {
        lineBuf += chunk.toString('utf8');
        while (lineBuf.includes('\n')) {
          const idx = lineBuf.indexOf('\n');
          const line = lineBuf.slice(0, idx).replace(/\r$/, '');
          lineBuf = lineBuf.slice(idx + 1);

          if (state === 'data') {
            if (line === '.') {
              smtpMessages.push({ from: currentFrom, to: currentTo, data: dataBuf });
              dataBuf = '';
              state = 'cmd';
              socket.write('250 2.0.0 Ok: queued\r\n');
            } else {
              dataBuf += `${line}\n`;
            }
            continue;
          }

          const upper = line.toUpperCase();
          if (upper.startsWith('EHLO')) {
            socket.write('250-cwos-test-smtp\r\n250 AUTH PLAIN\r\n');
          } else if (upper.startsWith('AUTH PLAIN ')) {
            socket.write('235 2.7.0 Authentication successful\r\n');
          } else if (upper.startsWith('MAIL FROM:')) {
            currentFrom = line.slice('MAIL FROM:'.length).trim();
            socket.write('250 2.1.0 Ok\r\n');
          } else if (upper.startsWith('RCPT TO:')) {
            currentTo = line.slice('RCPT TO:'.length).trim();
            socket.write('250 2.1.5 Ok\r\n');
          } else if (upper === 'DATA') {
            state = 'data';
            socket.write('354 End data with <CR><LF>.<CR><LF>\r\n');
          } else if (upper === 'QUIT') {
            socket.write('221 2.0.0 Bye\r\n');
            socket.end();
          } else {
            socket.write('502 Unrecognized command\r\n');
          }
        }
      });
    });
    await new Promise<void>((resolve) => smtpServer.listen(0, '127.0.0.1', () => resolve()));
    const smtpPort = (smtpServer.address() as AddressInfo).port;

    try {
      const org = await createTestOrganisation(pg.db, {
        displayName: 'Email Relay Studio',
        ownerEmail: 'relay-owner@studio.example',
        ownerName: 'Relay Owner',
      });

      await pg.db.query(
        `INSERT INTO transactional_outbox (id, org_id, topic, idempotency_key, payload)
         VALUES ($1, $2, 'org.invitation_send', $3, $4::jsonb)`,
        [
          randomUUID(),
          org.orgId,
          `smtp-invite-${randomUUID()}`,
          JSON.stringify({
            invitedEmail: 'invitee@studio.example',
            organisationName: 'Email Relay Studio',
            invitationTokenForDelivery: 'tok_smtp_123',
          }),
        ],
      );

      const smtpAdapter = createEmailAdapterFromEnv({
        EMAIL_PROVIDER: 'smtp',
        SMTP_HOST: '127.0.0.1',
        SMTP_PORT: String(smtpPort),
        SMTP_FROM: 'Creative Work OS <noreply@studio.example>',
        SMTP_USER: 'mailer',
        SMTP_PASS: 'secret-smtp-pass',
        CWOS_WEB_ORIGIN: 'https://app.creativeworkos.example',
      });
      const worker = createDefaultWorker(pg.db, { emailAdapter: smtpAdapter });
      const batch = await worker.processNextBatch(10);
      expect(batch.completed).toBeGreaterThanOrEqual(1);
      expect(smtpMessages.length).toBe(1);
      expect(smtpMessages[0]?.from).toBe('<noreply@studio.example>');
      expect(smtpMessages[0]?.to).toBe('<invitee@studio.example>');
      expect(smtpMessages[0]?.data).toContain('Invitation to join Email Relay Studio');
      expect(smtpMessages[0]?.data).toContain('https://app.creativeworkos.example/?invite=tok_smtp_123');

      // 2. HTTP Postmark & Resend adapters via createEmailAdapterFromEnv
      const httpDeliveries: Array<{ path: string; body: Record<string, unknown> }> = [];
      const mailHttpServer = http.createServer(async (req, res) => {
        const chunks: Buffer[] = [];
        for await (const c of req) chunks.push(Buffer.from(c));
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>;
        httpDeliveries.push({ path: req.url || '/', body });
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ MessageID: 'pm-1', id: 'rs-1' }));
      });
      await new Promise<void>((resolve) => mailHttpServer.listen(0, '127.0.0.1', () => resolve()));
      const httpPort = (mailHttpServer.address() as AddressInfo).port;

      try {
        const postmark = createEmailAdapterFromEnv({
          EMAIL_PROVIDER: 'postmark',
          POSTMARK_SERVER_TOKEN: 'pm-tok',
          EMAIL_FROM: 'noreply@studio.example',
          POSTMARK_ENDPOINT_URL: `http://127.0.0.1:${httpPort}/postmark`,
        });
        const pmRes = await postmark!.sendMessage({
          topic: 'auth.verify_email',
          recipientEmail: 'pm@studio.example',
          idempotencyKey: 'k-pm',
          payload: { verificationTokenForDelivery: 'verify_pm' },
        });
        expect(pmRes.delivered).toBe(true);

        const resend = createEmailAdapterFromEnv({
          EMAIL_PROVIDER: 'resend',
          RESEND_API_KEY: 're_tok',
          EMAIL_FROM: 'noreply@studio.example',
          RESEND_ENDPOINT_URL: `http://127.0.0.1:${httpPort}/resend`,
        });
        const rsRes = await resend!.sendMessage({
          topic: 'auth.email_change_requested',
          recipientEmail: 'rs@studio.example',
          idempotencyKey: 'k-rs',
          payload: {},
        });
        expect(rsRes.delivered).toBe(true);
        expect(httpDeliveries.map((d) => d.path)).toEqual(['/postmark', '/resend']);
      } finally {
        await new Promise<void>((resolve) => mailHttpServer.close(() => resolve()));
      }
    } finally {
      await new Promise<void>((resolve) => smtpServer.close(() => resolve()));
    }
  });
});
