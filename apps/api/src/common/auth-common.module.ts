import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { type DynamicModule, Global, Module } from '@nestjs/common';
import type { Request } from 'express';
import {
  SessionAuthGuard,
  TOKEN_VERIFIER,
  type TokenVerifierPort,
} from './auth-context.js';

const EPHEMERAL_FALLBACK_SIGNING_KEY = randomBytes(32).toString('hex');

function getSessionSigningSecret(): string {
  const configured = process.env.CWOS_SESSION_SIGNING_SECRET?.trim();
  if (configured && configured.length >= 16) {
    return configured;
  }
  if (process.env.NODE_ENV === 'production') {
    throw new Error('CWOS_SESSION_SIGNING_SECRET (min 16 chars) is required in production.');
  }
  return EPHEMERAL_FALLBACK_SIGNING_KEY;
}

export function signCwosSessionToken(params: {
  readonly accountId: string;
  readonly sessionId: string;
  readonly deviceId: string | null;
  readonly ttlSeconds?: number;
}): string {
  const exp = Math.floor(Date.now() / 1000) + (params.ttlSeconds ?? 86400 * 7);
  const payload = Buffer.from(
    JSON.stringify({
      sub: params.accountId,
      sid: params.sessionId,
      did: params.deviceId,
      exp,
    }),
    'utf8',
  ).toString('base64url');
  const sig = createHmac('sha256', getSessionSigningSecret())
    .update(`cwos_s1.${payload}`)
    .digest('hex');
  return `cwos_s1.${payload}.${sig}`;
}

export function verifyCwosSessionToken(
  token: string,
  nowSeconds = Math.floor(Date.now() / 1000),
): {
  readonly accountId: string;
  readonly sessionId: string;
  readonly deviceId: string | null;
} | null {
  if (!token.startsWith('cwos_s1.')) {
    return null;
  }
  const parts = token.split('.');
  if (parts.length !== 3) {
    return null;
  }
  const [, payloadB64, sigHex] = parts as [string, string, string];
  if (!payloadB64 || !/^[0-9a-f]{64}$/i.test(sigHex)) {
    return null;
  }
  const expectedHex = createHmac('sha256', getSessionSigningSecret())
    .update(`cwos_s1.${payloadB64}`)
    .digest('hex');
  if (!timingSafeEqual(Buffer.from(sigHex, 'hex'), Buffer.from(expectedHex, 'hex'))) {
    return null;
  }
  try {
    const parsed = JSON.parse(Buffer.from(payloadB64, 'base64url').toString('utf8')) as {
      sub?: string;
      sid?: string;
      did?: string | null;
      exp?: number;
    };
    if (
      typeof parsed.sub !== 'string' ||
      typeof parsed.sid !== 'string' ||
      typeof parsed.exp !== 'number' ||
      nowSeconds >= parsed.exp
    ) {
      return null;
    }
    return {
      accountId: parsed.sub,
      sessionId: parsed.sid,
      deviceId: typeof parsed.did === 'string' ? parsed.did : null,
    };
  } catch {
    return null;
  }
}

export class FailClosedAuth0TokenVerifier implements TokenVerifierPort {
  public async verifyRequest(req: Request) {
    const authHeader = req.headers.authorization;
    if (typeof authHeader === 'string' && authHeader.startsWith('Bearer cwos_s1.')) {
      return verifyCwosSessionToken(authHeader.slice('Bearer '.length).trim());
    }
    // External Auth0 RS256 JWKS tokens require Auth0JwksTokenVerifier configuration.
    return null;
  }
}

export class CompositeAuthTokenVerifier implements TokenVerifierPort {
  constructor(private readonly externalVerifier: TokenVerifierPort | null) {}

  public async verifyRequest(req: Request) {
    const authHeader = req.headers.authorization;
    if (typeof authHeader === 'string' && authHeader.startsWith('Bearer cwos_s1.')) {
      return verifyCwosSessionToken(authHeader.slice('Bearer '.length).trim());
    }
    if (this.externalVerifier) {
      return this.externalVerifier.verifyRequest(req);
    }
    return null;
  }
}

@Global()
@Module({})
export class AuthCommonModule {
  public static forVerifier(tokenVerifier?: TokenVerifierPort): DynamicModule {
    return {
      module: AuthCommonModule,
      providers: [
        {
          provide: TOKEN_VERIFIER,
          useValue: tokenVerifier ?? new FailClosedAuth0TokenVerifier(),
        },
        SessionAuthGuard,
      ],
      exports: [TOKEN_VERIFIER, SessionAuthGuard],
    };
  }
}
