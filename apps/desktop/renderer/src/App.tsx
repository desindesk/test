import { useMemo } from 'react';
import type { CreativeWorkDesktop } from '@cwos/desktop-contracts';
import {
  ContextualState,
  PreHomeWorkspaceFlow,
  type PreHomeTransportAdapter,
} from '@cwos/ui';
import { createDesktopPeopleAdapter } from './desktop-people-adapter.js';

declare global {
  interface Window {
    readonly creativeWorkDesktop?: CreativeWorkDesktop;
  }
}

/**
 * Sandboxed Electron React Renderer (Technical Spec §40.1, Phase 01 §23):
 * - Zero Node integration, zero ipcRenderer, zero raw filesystem paths, zero stored tokens.
 * - Routes Pre-Home entry, verification, Organisation creation, Invitation acceptance, and
 *   Home shell strictly through the allowlisted `window.creativeWorkDesktop` IPC bridge.
 */
export function App() {
  const bridge = typeof window !== 'undefined' ? window.creativeWorkDesktop : undefined;

  const adapter = useMemo<PreHomeTransportAdapter | null>(() => {
    if (!bridge) return null;
    return {
      getBootstrapState: () => bridge.getAuthBootstrapState(),
      startProviderAuth: async (params) => {
        const res = await bridge.startPkceLogin({
          provider: params.provider,
          mode: params.mode,
          deepLink: params.deepLink,
          invitationToken: params.invitationToken,
        });
        return { started: res.started };
      },
      signInWithEmail: (params) => bridge.signInWithEmail(params),
      signUpWithEmail: (params) => bridge.signUpWithEmail(params),
      resendVerification: (email) => bridge.resendVerificationEmail(email),
      verifyEmailToken: (token) => bridge.verifyEmailToken({ token }),
      requestPasswordReset: (email) => bridge.requestPasswordReset(email),
      confirmPasswordReset: (params) => bridge.confirmPasswordReset(params),
      createOrganisation: (params) => bridge.createOrganisation(params),
      previewInvitation: (token) => bridge.previewInvitation(token),
      acceptInvitation: (params) => bridge.acceptInvitation(params),
      signOut: () => bridge.signOut(),
      subscribeBootstrapUpdates: (listener) => bridge.onAuthStateChanged(listener),
      people: createDesktopPeopleAdapter(bridge),
    };
  }, [bridge]);

  if (!adapter) {
    return (
      <div style={{ padding: 'var(--cwos-space-6)' }}>
        <ContextualState
          tone="danger"
          title="Desktop Runtime Error"
          description="Desktop preload bridge is unavailable."
        />
      </div>
    );
  }

  return (
    <PreHomeWorkspaceFlow
      adapter={adapter}
      platformLabel="Creative Work OS Desktop"
    />
  );
}
