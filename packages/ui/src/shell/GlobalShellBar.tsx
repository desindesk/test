import { useState } from 'react';
import type { OrganisationRole } from '@cwos/domain';
import { PERSISTENT_TOP_NAV_ITEMS } from '../tokens.js';
import { Button } from '../components/Button.js';
import { Menu, Popover } from '../components/Overlays.js';

export type TopNavDestination = (typeof PERSISTENT_TOP_NAV_ITEMS)[number]['id'];

export interface ShellNotificationItem {
  readonly id: string;
  readonly title: string;
  readonly timestampLabel: string;
  readonly read: boolean;
}

export interface GlobalShellBarProps {
  readonly organisationName: string;
  readonly organisationLogoUrl?: string | null;
  readonly showPrimaryNav: boolean;
  readonly activeTopNav?: TopNavDestination | null;
  readonly onNavigateTopNav?: (destination: TopNavDestination) => void;
  readonly isOffline: boolean;
  readonly unreadNotificationCount: number;
  readonly notifications?: readonly ShellNotificationItem[];
  readonly onMarkAllNotificationsRead?: () => void;
  readonly onClearReadNotifications?: () => void;
  readonly userDisplayName: string;
  readonly userEmailFallback?: string;
  readonly userRole?: OrganisationRole;
  readonly onOpenProfile?: () => void;
  readonly onOpenHelpGuides?: () => void;
  readonly onSignOut?: () => void;
  readonly sidebarCollapsed?: boolean;
  readonly onToggleSidebar?: () => void;
}

function getInitials(name: string): string {
  const parts = name.trim().split(/\s+/);
  if (parts.length === 0 || !parts[0]) return '?';
  if (parts.length === 1) return parts[0].slice(0, 2).toUpperCase();
  return `${parts[0][0] ?? ''}${parts[parts.length - 1]?.[0] ?? ''}`.toUpperCase();
}

export function GlobalShellBar({
  organisationName,
  organisationLogoUrl,
  showPrimaryNav,
  activeTopNav,
  onNavigateTopNav,
  isOffline,
  unreadNotificationCount,
  notifications = [],
  onMarkAllNotificationsRead,
  onClearReadNotifications,
  userDisplayName,
  userEmailFallback,
  onOpenProfile,
  onOpenHelpGuides,
  onSignOut,
  onToggleSidebar,
}: GlobalShellBarProps) {
  const [notifOpen, setNotifOpen] = useState(false);
  const [notifFilter, setNotifFilter] = useState<'all' | 'unread'>('all');

  const resolvedUserName = userDisplayName.trim() || userEmailFallback || 'User';
  const badgeText =
    unreadNotificationCount > 99 ? '99+' : unreadNotificationCount > 0 ? String(unreadNotificationCount) : null;

  const visibleNotifications =
    notifFilter === 'unread' ? notifications.filter((n) => !n.read) : notifications;

  return (
    <header
      style={{
        height: 'var(--cwos-shell-height)',
        borderBottom: '1px solid var(--cwos-border-subtle)',
        background: 'var(--cwos-bg-canvas)',
        padding: '0 var(--cwos-space-4)',
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'space-between',
        gap: 'var(--cwos-space-4)',
      }}
    >
      <div style={{ display: 'flex', alignItems: 'center', gap: 'var(--cwos-space-4)', minWidth: 0 }}>
        {showPrimaryNav && onToggleSidebar ? (
          <Button
            size="sm"
            variant="quiet"
            aria-label="Toggle personal sidebar"
            onClick={onToggleSidebar}
          >
            ☰
          </Button>
        ) : null}

        {/* Organisation identity: non-interactive in MVP; no placeholder prompt if logo missing */}
        <div
          data-testid="shell-org-identity"
          style={{
            display: 'flex',
            alignItems: 'center',
            gap: '8px',
            minWidth: 0,
            fontWeight: 600,
            fontSize: 'var(--cwos-text-md)',
            color: 'var(--cwos-fg-primary)',
          }}
        >
          {organisationLogoUrl ? (
            <img
              src={organisationLogoUrl}
              alt=""
              style={{ width: '22px', height: '22px', borderRadius: '4px', objectFit: 'cover' }}
            />
          ) : null}
          <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
            {organisationName}
          </span>
        </div>

        {/* Non-Home persistent primary navigation: text-only labels, no icons (UX §18.1) */}
        {showPrimaryNav ? (
          <nav aria-label="Primary workspace navigation" style={{ display: 'flex', gap: '16px' }}>
            {PERSISTENT_TOP_NAV_ITEMS.map((item) => {
              const isActive = activeTopNav === item.id;
              return (
                <button
                  key={item.id}
                  type="button"
                  aria-current={isActive ? 'page' : undefined}
                  onClick={() => onNavigateTopNav?.(item.id)}
                  style={{
                    background: 'transparent',
                    border: 'none',
                    borderBottom: isActive ? '2px solid var(--cwos-accent)' : '2px solid transparent',
                    padding: '14px 2px',
                    fontSize: 'var(--cwos-text-sm)',
                    fontWeight: isActive ? 600 : 500,
                    color: isActive ? 'var(--cwos-fg-primary)' : 'var(--cwos-fg-secondary)',
                    cursor: 'pointer',
                    fontFamily: 'inherit',
                  }}
                >
                  {item.label}
                </button>
              );
            })}
          </nav>
        ) : null}
      </div>

      <div style={{ display: 'flex', alignItems: 'center', gap: 'var(--cwos-space-3)' }}>
        {/* Conditional Offline indicator ONLY when offline; never Online/Synced/Syncing (UX §2.4) */}
        {isOffline ? (
          <span
            role="status"
            data-testid="shell-offline-indicator"
            style={{
              padding: '3px 10px',
              borderRadius: 'var(--cwos-radius-pill)',
              background: 'var(--cwos-status-warn-bg)',
              color: 'var(--cwos-status-warn-fg)',
              fontSize: 'var(--cwos-text-xs)',
              fontWeight: 600,
            }}
          >
            Offline
          </span>
        ) : null}

        {/* Separate Notifications control with numeric unread badge */}
        <div style={{ position: 'relative' }}>
          <Button
            size="sm"
            variant="quiet"
            aria-label={
              unreadNotificationCount > 0
                ? `Notifications (${unreadNotificationCount} unread)`
                : 'Notifications'
            }
            aria-expanded={notifOpen}
            onClick={() => setNotifOpen((v) => !v)}
          >
            <span aria-hidden="true">🔔</span>
            {badgeText ? (
              <span
                data-testid="shell-notifications-badge"
                style={{
                  padding: '1px 6px',
                  borderRadius: 'var(--cwos-radius-pill)',
                  background: 'var(--cwos-accent)',
                  color: '#ffffff',
                  fontSize: '11px',
                  fontWeight: 600,
                }}
              >
                {badgeText}
              </span>
            ) : null}
          </Button>
          <Popover open={notifOpen} label="Notifications" onClose={() => setNotifOpen(false)}>
            <div style={{ display: 'flex', flexDirection: 'column', gap: '8px' }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                <strong style={{ fontSize: 'var(--cwos-text-sm)' }}>Notifications</strong>
                <div style={{ display: 'flex', gap: '4px' }}>
                  <Button
                    size="sm"
                    variant={notifFilter === 'all' ? 'secondary' : 'quiet'}
                    onClick={() => setNotifFilter('all')}
                  >
                    All
                  </Button>
                  <Button
                    size="sm"
                    variant={notifFilter === 'unread' ? 'secondary' : 'quiet'}
                    onClick={() => setNotifFilter('unread')}
                  >
                    Unread
                  </Button>
                </div>
              </div>
              {visibleNotifications.length === 0 ? (
                <p style={{ margin: '8px 0', fontSize: 'var(--cwos-text-xs)', color: 'var(--cwos-fg-muted)' }}>
                  No notifications to display.
                </p>
              ) : (
                <ul style={{ listStyle: 'none', margin: 0, padding: 0, display: 'flex', flexDirection: 'column', gap: '6px' }}>
                  {visibleNotifications.map((n) => (
                    <li
                      key={n.id}
                      style={{
                        padding: '6px 8px',
                        borderRadius: 'var(--cwos-radius-sm)',
                        background: n.read ? 'transparent' : 'var(--cwos-accent-soft)',
                        fontSize: 'var(--cwos-text-xs)',
                      }}
                    >
                      <div>{n.title}</div>
                      <div style={{ color: 'var(--cwos-fg-muted)' }}>{n.timestampLabel}</div>
                    </li>
                  ))}
                </ul>
              )}
              <div style={{ display: 'flex', justifyContent: 'space-between', paddingTop: '4px', borderTop: '1px solid var(--cwos-border-subtle)' }}>
                <Button size="sm" variant="quiet" onClick={() => onMarkAllNotificationsRead?.()}>
                  Mark all as read
                </Button>
                <Button size="sm" variant="quiet" onClick={() => onClearReadNotifications?.()}>
                  Clear read
                </Button>
              </div>
            </div>
          </Popover>
        </div>

        {/* User identity & avatar menu (no Org role beside name per UX §2.2) */}
        <div style={{ display: 'flex', alignItems: 'center', gap: '6px' }}>
          <span
            aria-hidden="true"
            style={{
              width: '26px',
              height: '26px',
              borderRadius: '50%',
              background: 'var(--cwos-bg-muted)',
              color: 'var(--cwos-fg-primary)',
              display: 'inline-flex',
              alignItems: 'center',
              justifyContent: 'center',
              fontSize: '11px',
              fontWeight: 600,
            }}
          >
            {getInitials(resolvedUserName)}
          </span>
          <Menu
            triggerLabel={resolvedUserName}
            items={[
              { id: 'profile', label: 'Profile', onSelect: () => onOpenProfile?.() },
              { id: 'help', label: 'Help & Guides', onSelect: () => onOpenHelpGuides?.() },
              { id: 'sign-out', label: 'Sign out', onSelect: () => onSignOut?.() },
            ]}
          />
        </div>
      </div>
    </header>
  );
}
