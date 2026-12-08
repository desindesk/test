import { useState, type FormEvent } from 'react';
import type { OrganisationLifecycle, OrganisationRole } from '@cwos/domain';
import { ADMIN_HOME_DESTINATION, HOME_DESTINATIONS } from '../tokens.js';
import { Button } from '../components/Button.js';
import { ContextualState } from '../components/DataDisplay.js';
import { GlobalShellBar, type GlobalShellBarProps } from './GlobalShellBar.js';

export type HomeDestinationId =
  | (typeof HOME_DESTINATIONS)[number]['id']
  | typeof ADMIN_HOME_DESTINATION.id;

export interface HomeShellProps extends Omit<GlobalShellBarProps, 'showPrimaryNav' | 'activeTopNav'> {
  readonly userRole: OrganisationRole;
  readonly orgLifecycle: OrganisationLifecycle;
  readonly onSelectDestination: (destination: HomeDestinationId) => void;
  readonly onSubmitAskSearch: (query: string) => void;
  readonly onReviewSubscription?: () => void;
}

const DESTINATION_GLYPHS: Record<HomeDestinationId, string> = {
  'my-work': '◫',
  projects: '◰',
  library: '▤',
  people: '◎',
  contacts: '☷',
  'organisation-settings': '⚙',
};

/**
 * Locked Home Shell (Product §4, UX §§1–9, 15, 17):
 * - No visible "Home" title or duplicated top nav.
 * - Prominent combined Ask / Search (no mode switch, no resting prompt chips).
 * - Fixed destination row: My Work · Projects · Library · People · Contacts (+ Organisation Settings for Admin/Owner).
 * - No counts, no Needs Attention, no recent items, no + New Project button.
 */
export function HomeShell({
  userRole,
  orgLifecycle,
  onSelectDestination,
  onSubmitAskSearch,
  onReviewSubscription,
  ...shellProps
}: HomeShellProps) {
  const [query, setQuery] = useState('');
  const isAdminOrOwner = userRole === 'admin' || userRole === 'owner';

  const destinations = isAdminOrOwner
    ? [...HOME_DESTINATIONS, ADMIN_HOME_DESTINATION]
    : [...HOME_DESTINATIONS];

  const handleSubmit = (e: FormEvent) => {
    e.preventDefault();
    const trimmed = query.trim();
    if (!trimmed) return;
    onSubmitAskSearch(trimmed);
  };

  return (
    <div style={{ minHeight: '100vh', display: 'flex', flexDirection: 'column', background: 'var(--cwos-bg-canvas)' }}>
      <GlobalShellBar {...shellProps} userRole={userRole} showPrimaryNav={false} />

      <main
        style={{
          flex: 1,
          maxWidth: '920px',
          width: '100%',
          margin: '0 auto',
          padding: '64px var(--cwos-space-6)',
          display: 'flex',
          flexDirection: 'column',
          gap: 'var(--cwos-space-8)',
        }}
      >
        {orgLifecycle === 'restricted' ? (
          <ContextualState
            tone="warning"
            title="This organisation is read-only. You can still view and search existing work."
            action={
              isAdminOrOwner && onReviewSubscription ? (
                <Button size="sm" onClick={onReviewSubscription}>
                  Review subscription →
                </Button>
              ) : undefined
            }
          />
        ) : null}

        <form onSubmit={handleSubmit} role="search" aria-label="Ask or search workspace">
          <div
            style={{
              display: 'flex',
              gap: '8px',
              padding: '6px',
              borderRadius: 'var(--cwos-radius-lg)',
              border: '1px solid var(--cwos-border-strong)',
              background: 'var(--cwos-bg-elevated)',
              boxShadow: 'var(--cwos-shadow-sm)',
            }}
          >
            <input
              type="search"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="Ask anything or search your workspace..."
              aria-label="Ask anything or search your workspace"
              style={{
                flex: 1,
                border: 'none',
                background: 'transparent',
                padding: '10px 12px',
                fontSize: 'var(--cwos-text-md)',
                color: 'var(--cwos-fg-primary)',
                fontFamily: 'inherit',
                outline: 'none',
              }}
            />
            <Button type="submit" variant="primary">
              Ask / Search
            </Button>
          </div>
        </form>

        <nav aria-label="Workspace destinations">
          <div
            style={{
              display: 'grid',
              gridTemplateColumns: 'repeat(auto-fit, minmax(120px, 1fr))',
              gap: 'var(--cwos-space-4)',
            }}
          >
            {destinations.map((dest) => (
              <button
                key={dest.id}
                type="button"
                onClick={() => onSelectDestination(dest.id)}
                style={{
                  display: 'flex',
                  flexDirection: 'column',
                  alignItems: 'center',
                  justifyContent: 'center',
                  gap: '10px',
                  padding: '20px 12px',
                  background: 'transparent',
                  border: '1px solid transparent',
                  borderRadius: 'var(--cwos-radius-lg)',
                  color: 'var(--cwos-fg-primary)',
                  cursor: 'pointer',
                  fontFamily: 'inherit',
                }}
              >
                <span
                  aria-hidden="true"
                  style={{
                    width: '44px',
                    height: '44px',
                    borderRadius: 'var(--cwos-radius-lg)',
                    background: 'var(--cwos-bg-subtle)',
                    border: '1px solid var(--cwos-border-subtle)',
                    display: 'inline-flex',
                    alignItems: 'center',
                    justifyContent: 'center',
                    fontSize: '20px',
                    color: 'var(--cwos-fg-secondary)',
                  }}
                >
                  {DESTINATION_GLYPHS[dest.id]}
                </span>
                <span style={{ fontSize: 'var(--cwos-text-sm)', fontWeight: 500 }}>
                  {dest.label}
                </span>
              </button>
            ))}
          </div>
        </nav>
      </main>
    </div>
  );
}
