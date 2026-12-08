import { useState, type FormEvent, type ReactNode } from 'react';
import { PROJECT_WORKING_DESTINATIONS } from '../tokens.js';
import { Button } from '../components/Button.js';
import { Menu } from '../components/Overlays.js';

export type ProjectDestinationId =
  | Exclude<(typeof PROJECT_WORKING_DESTINATIONS)[number]['id'], 'more'>
  | 'team'
  | 'contacts';

export interface ProjectShellProps {
  readonly projectName: string;
  readonly activeDestination: ProjectDestinationId;
  readonly dashboardOpen: boolean;
  readonly onToggleDashboard: (open: boolean) => void;
  readonly onSelectDestination: (destination: ProjectDestinationId) => void;
  readonly onSubmitDashboardSearch?: (query: string) => void;
  readonly dashboardContent?: ReactNode;
  readonly children: ReactNode;
}

/**
 * Full Project Shell (Product §8.4–8.5, UX §21):
 * - Separate prominent Project Dashboard control beside the Project name.
 * - Normal destinations: Work Space · Overview · Project Tasks · Project Schedule · Project Meetings · Project Library · More (Team, Contacts).
 * - When Dashboard is open: normal destination row is hidden and Ask or search this Project… sits at the top.
 */
export function ProjectShell({
  projectName,
  activeDestination,
  dashboardOpen,
  onToggleDashboard,
  onSelectDestination,
  onSubmitDashboardSearch,
  dashboardContent,
  children,
}: ProjectShellProps) {
  const [dashQuery, setDashQuery] = useState('');

  const handleDashSubmit = (e: FormEvent) => {
    e.preventDefault();
    const trimmed = dashQuery.trim();
    if (!trimmed) return;
    onSubmitDashboardSearch?.(trimmed);
  };

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 'var(--cwos-space-4)' }}>
      <div
        style={{
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          gap: 'var(--cwos-space-4)',
          flexWrap: 'wrap',
        }}
      >
        <div style={{ display: 'flex', alignItems: 'center', gap: 'var(--cwos-space-3)' }}>
          <h1 style={{ margin: 0, fontSize: 'var(--cwos-text-xl)', fontWeight: 600 }}>
            {projectName}
          </h1>
          <Button
            size="sm"
            variant={dashboardOpen ? 'primary' : 'secondary'}
            onClick={() => onToggleDashboard(!dashboardOpen)}
          >
            {dashboardOpen ? 'Close Dashboard' : 'Project Dashboard'}
          </Button>
        </div>
      </div>

      {dashboardOpen ? (
        <section aria-label="Project Dashboard" style={{ display: 'flex', flexDirection: 'column', gap: 'var(--cwos-space-5)' }}>
          <form onSubmit={handleDashSubmit} role="search" aria-label="Ask or search this Project">
            <div style={{ display: 'flex', gap: '8px' }}>
              <input
                type="search"
                value={dashQuery}
                onChange={(e) => setDashQuery(e.target.value)}
                placeholder="Ask or search this Project…"
                aria-label="Ask or search this Project…"
                style={{
                  flex: 1,
                  padding: '10px 12px',
                  borderRadius: 'var(--cwos-radius-md)',
                  border: '1px solid var(--cwos-border-strong)',
                  background: 'var(--cwos-bg-elevated)',
                  color: 'var(--cwos-fg-primary)',
                  fontSize: 'var(--cwos-text-sm)',
                  fontFamily: 'inherit',
                }}
              />
              <Button type="submit" variant="primary">
                Ask / Search
              </Button>
            </div>
          </form>
          {dashboardContent}
        </section>
      ) : (
        <>
          <nav
            aria-label="Project working destinations"
            style={{
              display: 'flex',
              alignItems: 'center',
              gap: 'var(--cwos-space-4)',
              borderBottom: '1px solid var(--cwos-border-subtle)',
              overflowX: 'auto',
            }}
          >
            {PROJECT_WORKING_DESTINATIONS.filter((d) => d.id !== 'more').map((dest) => {
              const isActive = activeDestination === dest.id;
              return (
                <button
                  key={dest.id}
                  type="button"
                  aria-current={isActive ? 'page' : undefined}
                  onClick={() => onSelectDestination(dest.id as ProjectDestinationId)}
                  style={{
                    background: 'transparent',
                    border: 'none',
                    borderBottom: isActive ? '2px solid var(--cwos-accent)' : '2px solid transparent',
                    padding: '8px 2px',
                    fontSize: 'var(--cwos-text-sm)',
                    fontWeight: isActive ? 600 : 500,
                    color: isActive ? 'var(--cwos-fg-primary)' : 'var(--cwos-fg-secondary)',
                    cursor: 'pointer',
                    whiteSpace: 'nowrap',
                    fontFamily: 'inherit',
                  }}
                >
                  {dest.label}
                </button>
              );
            })}
            <Menu
              triggerLabel="More ▾"
              align="left"
              items={[
                {
                  id: 'team',
                  label: 'Team',
                  onSelect: () => onSelectDestination('team'),
                },
                {
                  id: 'contacts',
                  label: 'Contacts',
                  onSelect: () => onSelectDestination('contacts'),
                },
              ]}
            />
          </nav>
          <div>{children}</div>
        </>
      )}
    </div>
  );
}
