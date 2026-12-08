import { randomUUID } from 'node:crypto';
import net from 'node:net';
import tls from 'node:tls';
import type { TransactionalEmailAdapterPort } from './worker.js';

export interface RenderedTransactionalEmail {
  readonly subject: string;
  readonly text: string;
  readonly html: string;
}

function escapeHtml(raw: string): string {
  return raw
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function getSafeWebBaseUrl(baseUrl?: string): string {
  const candidate = baseUrl?.trim() || process.env.CWOS_WEB_ORIGIN?.trim() || 'http://localhost:5173';
  return candidate.replace(/\/+$/, '');
}

/**
 * Renders calm, domain-accurate plain-text and HTML transactional messages for CW OS outbox topics.
 */
export function renderCwosTransactionalEmail(
  topic: string,
  payload: Record<string, unknown>,
  webBaseUrl?: string,
): RenderedTransactionalEmail {
  const baseUrl = getSafeWebBaseUrl(webBaseUrl);

  switch (topic) {
    case 'auth.verify_email': {
      const token = String(payload.verificationTokenForDelivery ?? '');
      const purpose = payload.purpose === 'email_change' ? 'confirm your new email address' : 'verify your email address';
      const verifyUrl = `${baseUrl}/?verifyToken=${encodeURIComponent(token)}`;
      return {
        subject: 'Verify your Creative Work OS email',
        text: [
          `Hello,`,
          ``,
          `Use the link below to ${purpose}:`,
          verifyUrl,
          ``,
          `If you did not request this, you can safely ignore this message.`,
        ].join('\n'),
        html: `<p>Hello,</p><p>Use the link below to ${escapeHtml(purpose)}:</p><p><a href="${escapeHtml(verifyUrl)}">Verify Email Address</a></p><p>If you did not request this, you can safely ignore this message.</p>`,
      };
    }

    case 'auth.email_change_requested':
      return {
        subject: 'Creative Work OS canonical email change requested',
        text: [
          'A request was received to change the canonical email address on your Creative Work OS account.',
          'Your existing email remains active until the new address is verified.',
          'If you did not initiate this request, sign in and review your Account & Security settings.',
        ].join('\n\n'),
        html: '<p>A request was received to change the canonical email address on your Creative Work OS account.</p><p>Your existing email remains active until the new address is verified.</p>',
      };

    case 'auth.email_changed_previous_notice': {
      const nextEmail = String(payload.newEmail ?? 'your new verified address');
      return {
        subject: 'Your Creative Work OS account email has changed',
        text: `Your Creative Work OS canonical email has been updated to ${nextEmail}.`,
        html: `<p>Your Creative Work OS canonical email has been updated to <strong>${escapeHtml(nextEmail)}</strong>.</p>`,
      };
    }

    case 'org.invitation_send': {
      const orgName = String(payload.organisationName ?? 'a studio Organisation');
      const token = String(payload.invitationTokenForDelivery ?? '');
      const inviteUrl = `${baseUrl}/?invite=${encodeURIComponent(token)}`;
      return {
        subject: `Invitation to join ${orgName} on Creative Work OS`,
        text: [
          `You have been invited to join ${orgName} on Creative Work OS.`,
          ``,
          `Review and accept the invitation here:`,
          inviteUrl,
        ].join('\n'),
        html: `<p>You have been invited to join <strong>${escapeHtml(orgName)}</strong> on Creative Work OS.</p><p><a href="${escapeHtml(inviteUrl)}">Review Invitation</a></p>`,
      };
    }

    default:
      return {
        subject: `Creative Work OS notification (${topic})`,
        text: `Notification topic: ${topic}`,
        html: `<p>Notification topic: <code>${escapeHtml(topic)}</code></p>`,
      };
  }
}

export interface SmtpAdapterOptions {
  readonly host: string;
  readonly port: number;
  readonly secure?: boolean;
  readonly fromAddress: string;
  readonly username?: string;
  readonly password?: string;
  readonly webBaseUrl?: string;
  readonly timeoutMs?: number;
}

/**
 * Zero-dependency RFC 5321/5322 SMTP transport adapter (`EMAIL-VENDOR-01`).
 * Supports plain SMTP, STARTTLS upgrades, and implicit TLS + AUTH PLAIN so any standards-compliant
 * relay (AWS SES SMTP, Postmark SMTP, Resend SMTP, Google Workspace, Mailpit) can be wired via env.
 */
export class SmtpTransactionalEmailAdapter implements TransactionalEmailAdapterPort {
  public readonly providerName = 'smtp' as const;

  constructor(private readonly options: SmtpAdapterOptions) {}

  public async sendMessage(params: {
    readonly topic: string;
    readonly recipientEmail: string;
    readonly idempotencyKey: string;
    readonly payload: Record<string, unknown>;
  }): Promise<{ readonly delivered: boolean; readonly providerMessageId: string | null }> {
    if (!params.recipientEmail || !params.recipientEmail.includes('@')) {
      return { delivered: false, providerMessageId: null };
    }

    const rendered = renderCwosTransactionalEmail(params.topic, params.payload, this.options.webBaseUrl);
    const messageId = `<${randomUUID()}@creativeworkos.mail>`;
    const rawHeaders = [
      `From: ${this.options.fromAddress}`,
      `To: ${params.recipientEmail}`,
      `Subject: ${rendered.subject.replace(/[\r\n]+/g, ' ')}`,
      `Message-ID: ${messageId}`,
      `X-Idempotency-Key: ${params.idempotencyKey}`,
      `MIME-Version: 1.0`,
      `Content-Type: text/plain; charset=utf-8`,
    ];
    const bodyLines = rendered.text.replace(/\r?\n/g, '\r\n');
    const escapedBody = bodyLines.replace(/^\./gm, '..');
    const fullData = `${rawHeaders.join('\r\n')}\r\n\r\n${escapedBody}\r\n.\r\n`;

    const timeoutMs = this.options.timeoutMs ?? 15000;
    let socket: net.Socket | tls.TLSSocket = this.options.secure
      ? tls.connect({ host: this.options.host, port: this.options.port, servername: this.options.host })
      : net.connect({ host: this.options.host, port: this.options.port });

    socket.setTimeout(timeoutMs);

    try {
      await waitForConnect(socket);
      await expectSmtpCode(socket, [220]);

      let ehloLines = await sendSmtpCommand(socket, `EHLO creativeworkos.local`, [250]);
      if (!this.options.secure && ehloLines.some((l) => l.toUpperCase().includes('STARTTLS'))) {
        await sendSmtpCommand(socket, 'STARTTLS', [220]);
        socket = await upgradeToTls(socket, this.options.host);
        socket.setTimeout(timeoutMs);
        ehloLines = await sendSmtpCommand(socket, `EHLO creativeworkos.local`, [250]);
      }

      if (this.options.username && this.options.password) {
        const authPayload = Buffer.from(
          `\u0000${this.options.username}\u0000${this.options.password}`,
          'utf8',
        ).toString('base64');
        await sendSmtpCommand(socket, `AUTH PLAIN ${authPayload}`, [235]);
      }

      const envelopeFrom = extractBareEmail(this.options.fromAddress);
      await sendSmtpCommand(socket, `MAIL FROM:<${envelopeFrom}>`, [250]);
      await sendSmtpCommand(socket, `RCPT TO:<${params.recipientEmail}>`, [250, 251]);
      await sendSmtpCommand(socket, `DATA`, [354]);
      socket.write(fullData);
      await expectSmtpCode(socket, [250]);
      await sendSmtpCommand(socket, `QUIT`, [221]).catch(() => []);

      return { delivered: true, providerMessageId: messageId };
    } finally {
      socket.destroy();
    }
  }
}

export class PostmarkEmailAdapter implements TransactionalEmailAdapterPort {
  public readonly providerName = 'postmark' as const;
  private readonly endpointUrl: string;

  constructor(
    private readonly options: {
      readonly serverToken: string;
      readonly fromAddress: string;
      readonly endpointUrl?: string;
      readonly webBaseUrl?: string;
    },
  ) {
    this.endpointUrl = options.endpointUrl ?? 'https://api.postmarkapp.com/email';
  }

  public async sendMessage(params: {
    readonly topic: string;
    readonly recipientEmail: string;
    readonly idempotencyKey: string;
    readonly payload: Record<string, unknown>;
  }) {
    const rendered = renderCwosTransactionalEmail(params.topic, params.payload, this.options.webBaseUrl);
    const res = await fetch(this.endpointUrl, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json',
        'x-postmark-server-token': this.options.serverToken,
      },
      body: JSON.stringify({
        From: this.options.fromAddress,
        To: params.recipientEmail,
        Subject: rendered.subject,
        TextBody: rendered.text,
        HtmlBody: rendered.html,
        Tag: params.topic,
        Metadata: { idempotencyKey: params.idempotencyKey },
      }),
    });
    if (!res.ok) {
      return { delivered: false, providerMessageId: null };
    }
    const body = (await res.json().catch(() => ({}))) as { MessageID?: string };
    return { delivered: true, providerMessageId: body.MessageID ?? randomUUID() };
  }
}

export class ResendEmailAdapter implements TransactionalEmailAdapterPort {
  public readonly providerName = 'resend' as const;
  private readonly endpointUrl: string;

  constructor(
    private readonly options: {
      readonly apiKey: string;
      readonly fromAddress: string;
      readonly endpointUrl?: string;
      readonly webBaseUrl?: string;
    },
  ) {
    this.endpointUrl = options.endpointUrl ?? 'https://api.resend.com/emails';
  }

  public async sendMessage(params: {
    readonly topic: string;
    readonly recipientEmail: string;
    readonly idempotencyKey: string;
    readonly payload: Record<string, unknown>;
  }) {
    const rendered = renderCwosTransactionalEmail(params.topic, params.payload, this.options.webBaseUrl);
    const res = await fetch(this.endpointUrl, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${this.options.apiKey}`,
        'idempotency-key': params.idempotencyKey,
      },
      body: JSON.stringify({
        from: this.options.fromAddress,
        to: [params.recipientEmail],
        subject: rendered.subject,
        text: rendered.text,
        html: rendered.html,
      }),
    });
    if (!res.ok) {
      return { delivered: false, providerMessageId: null };
    }
    const body = (await res.json().catch(() => ({}))) as { id?: string };
    return { delivered: true, providerMessageId: body.id ?? randomUUID() };
  }
}

/**
 * Builds the configured transactional email adapter from environment variables.
 * Returns `undefined` when `EMAIL_PROVIDER=disabled` or omitted so worker fails retryably
 * rather than falsely marking outbox emails as delivered (EMAIL-VENDOR-01).
 */
export function createEmailAdapterFromEnv(
  env: Record<string, string | undefined> = process.env,
): TransactionalEmailAdapterPort | undefined {
  const provider = (env.EMAIL_PROVIDER?.trim().toLowerCase() || 'disabled');
  if (provider === 'disabled' || provider === '') {
    return undefined;
  }

  const webBaseUrl = env.CWOS_WEB_ORIGIN?.trim();

  if (provider === 'smtp') {
    const host = env.SMTP_HOST?.trim();
    const fromAddress = (env.SMTP_FROM || env.EMAIL_FROM)?.trim();
    if (!host || !fromAddress) {
      throw new Error('EMAIL_PROVIDER=smtp requires SMTP_HOST and SMTP_FROM (or EMAIL_FROM).');
    }
    const port = Number(env.SMTP_PORT || '587');
    return new SmtpTransactionalEmailAdapter({
      host,
      port: Number.isFinite(port) ? port : 587,
      secure: env.SMTP_SECURE === 'true' || port === 465,
      fromAddress,
      ...(env.SMTP_USER ? { username: env.SMTP_USER } : {}),
      ...(env.SMTP_PASS ? { password: env.SMTP_PASS } : {}),
      ...(webBaseUrl ? { webBaseUrl } : {}),
    });
  }

  if (provider === 'postmark') {
    const serverToken = env.POSTMARK_SERVER_TOKEN?.trim();
    const fromAddress = env.EMAIL_FROM?.trim();
    if (!serverToken || !fromAddress) {
      throw new Error('EMAIL_PROVIDER=postmark requires POSTMARK_SERVER_TOKEN and EMAIL_FROM.');
    }
    return new PostmarkEmailAdapter({
      serverToken,
      fromAddress,
      ...(env.POSTMARK_ENDPOINT_URL ? { endpointUrl: env.POSTMARK_ENDPOINT_URL } : {}),
      ...(webBaseUrl ? { webBaseUrl } : {}),
    });
  }

  if (provider === 'resend') {
    const apiKey = env.RESEND_API_KEY?.trim();
    const fromAddress = env.EMAIL_FROM?.trim();
    if (!apiKey || !fromAddress) {
      throw new Error('EMAIL_PROVIDER=resend requires RESEND_API_KEY and EMAIL_FROM.');
    }
    return new ResendEmailAdapter({
      apiKey,
      fromAddress,
      ...(env.RESEND_ENDPOINT_URL ? { endpointUrl: env.RESEND_ENDPOINT_URL } : {}),
      ...(webBaseUrl ? { webBaseUrl } : {}),
    });
  }

  throw new Error(`Unsupported EMAIL_PROVIDER "${provider}". Expected disabled | smtp | postmark | resend.`);
}

function extractBareEmail(fromHeader: string): string {
  const match = fromHeader.match(/<([^>]+)>/);
  return (match?.[1] ?? fromHeader).trim();
}

function waitForConnect(socket: net.Socket | tls.TLSSocket): Promise<void> {
  return new Promise((resolve, reject) => {
    const event = socket instanceof tls.TLSSocket ? 'secureConnect' : 'connect';
    const onErr = (err: Error) => {
      socket.off(event, onReady);
      reject(err);
    };
    const onReady = () => {
      socket.off('error', onErr);
      resolve();
    };
    socket.once('error', onErr);
    socket.once(event, onReady);
  });
}

function upgradeToTls(socket: net.Socket, servername: string): Promise<tls.TLSSocket> {
  return new Promise((resolve, reject) => {
    const secureSocket = tls.connect({ socket, servername }, () => resolve(secureSocket));
    secureSocket.once('error', reject);
  });
}

function expectSmtpCode(socket: net.Socket | tls.TLSSocket, acceptedCodes: readonly number[]): Promise<string[]> {
  return new Promise((resolve, reject) => {
    let buffer = '';
    const lines: string[] = [];

    const cleanup = () => {
      socket.off('data', onData);
      socket.off('error', onError);
      socket.off('timeout', onTimeout);
      socket.off('close', onClose);
    };
    const onError = (err: Error) => {
      cleanup();
      reject(err);
    };
    const onTimeout = () => {
      cleanup();
      reject(new Error('SMTP connection timed out waiting for server response.'));
    };
    const onClose = () => {
      cleanup();
      reject(new Error('SMTP socket closed unexpectedly.'));
    };

    const onData = (chunk: Buffer) => {
      buffer += chunk.toString('utf8');
      while (buffer.includes('\n')) {
        const idx = buffer.indexOf('\n');
        const line = buffer.slice(0, idx).replace(/\r$/, '');
        buffer = buffer.slice(idx + 1);
        lines.push(line);
        const match = line.match(/^(\d{3})([ -])(.*)$/);
        if (match && match[2] === ' ') {
          const code = Number(match[1]);
          cleanup();
          if (!acceptedCodes.includes(code)) {
            reject(new Error(`Unexpected SMTP reply ${code}: ${line}`));
          } else {
            resolve(lines);
          }
          return;
        }
      }
    };

    socket.on('data', onData);
    socket.once('error', onError);
    socket.once('timeout', onTimeout);
    socket.once('close', onClose);
  });
}

async function sendSmtpCommand(
  socket: net.Socket | tls.TLSSocket,
  command: string,
  acceptedCodes: readonly number[],
): Promise<string[]> {
  const wait = expectSmtpCode(socket, acceptedCodes);
  socket.write(`${command}\r\n`);
  return wait;
}
