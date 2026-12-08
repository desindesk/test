import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { sanitizeProtectedDeepLink } from '@cwos/domain';

export interface ProductionWebPreferencesContract {
  readonly nodeIntegration: false;
  readonly contextIsolation: true;
  readonly sandbox: true;
  readonly webSecurity: true;
  readonly allowRunningInsecureContent: false;
  readonly webviewTag: false;
  readonly preload: string;
}

/**
 * Mandatory hardened BrowserWindow webPreferences (Prompt §9, Technical Spec §40.1).
 */
export function buildProductionWebPreferences(
  preloadPath: string,
): ProductionWebPreferencesContract {
  return Object.freeze({
    nodeIntegration: false,
    contextIsolation: true,
    sandbox: true,
    webSecurity: true,
    allowRunningInsecureContent: false,
    webviewTag: false,
    preload: preloadPath,
  });
}

export function buildStrictRendererCsp(allowedApiOrigins: readonly string[] = []): string {
  const connectSources = ["'self'", ...allowedApiOrigins].join(' ');
  return [
    "default-src 'self'",
    "script-src 'self'",
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data: blob:",
    "font-src 'self' data:",
    `connect-src ${connectSources}`,
    "object-src 'none'",
    "base-uri 'none'",
    "form-action 'none'",
    "frame-ancestors 'none'",
  ].join('; ');
}

export function isTrustedRendererUrl(
  candidateUrl: string,
  options: { readonly rendererIndexHtmlPath: string; readonly devServerOrigin?: string | null },
): boolean {
  try {
    const parsed = new URL(candidateUrl);
    if (options.devServerOrigin && parsed.origin === options.devServerOrigin) {
      return true;
    }
    if (parsed.protocol === 'file:') {
      const expectedFileUrl = pathToFileURL(path.resolve(options.rendererIndexHtmlPath));
      return path.resolve(parsed.pathname) === path.resolve(expectedFileUrl.pathname);
    }
    return false;
  } catch {
    return false;
  }
}

export type CwosProtocolAction =
  | { readonly kind: 'pkce_callback'; readonly callbackUrl: string }
  | { readonly kind: 'invitation'; readonly token: string }
  | { readonly kind: 'deep_link'; readonly deepLink: string }
  | { readonly kind: 'ignored' };

/**
 * Extracts a `cwos://` URL from OS command-line arguments (Windows/Linux cold start & `second-instance`).
 */
export function extractCwosProtocolUrl(args: readonly string[]): string | null {
  for (const arg of args) {
    if (typeof arg !== 'string') continue;
    const trimmed = arg.trim();
    if (trimmed.toLowerCase().startsWith('cwos://') && trimmed.length <= 4096) {
      return trimmed;
    }
  }
  return null;
}

/**
 * Parses and validates an incoming `cwos://` URL scheme activation (T-DESK-01, Phase 01 §23).
 */
export function parseCwosProtocolAction(rawUrl: string): CwosProtocolAction {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return { kind: 'ignored' };
  }
  if (parsed.protocol !== 'cwos:') {
    return { kind: 'ignored' };
  }

  const host = parsed.hostname.toLowerCase();
  if (host === 'auth' && parsed.pathname === '/callback') {
    return { kind: 'pkce_callback', callbackUrl: rawUrl };
  }

  if (host === 'invite') {
    const token = parsed.searchParams.get('token')?.trim();
    if (token && token.length <= 512) {
      return { kind: 'invitation', token };
    }
    return { kind: 'ignored' };
  }

  const candidatePath =
    host === 'app'
      ? `${parsed.pathname}${parsed.search}`
      : `/${host}${parsed.pathname}${parsed.search}`;
  const safeDeepLink = sanitizeProtectedDeepLink(candidatePath);
  if (safeDeepLink) {
    return { kind: 'deep_link', deepLink: safeDeepLink };
  }

  return { kind: 'ignored' };
}
