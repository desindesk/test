import { useCallback, useEffect, useState } from 'react';
import type { ConsolidatedNotificationDto } from '@cwos/api-contracts';
import type { OrganisationLifecycle, OrganisationRole, PostAuthDestinationKind } from '@cwos/domain';
import { PeopleWorkspaceView } from '../people/PeopleWorkspaceView.js';
import type { PeopleTransportPort } from '../people/types.js';
import type { ShellNotificationItem } from '../shell/GlobalShellBar.js';
import { type HomeDestinationId, HomeShell } from '../shell/HomeShell.js';
import { WorkspaceShell } from '../shell/WorkspaceShell.js';

export interface PostAuthWorkspaceContainerProps {
  readonly orgId: string;
  readonly organisationName: string;
  readonly userDisplayName: string;
  readonly userEmailFallback?: string;
  readonly userRole: OrganisationRole;
  readonly orgLifecycle: OrganisationLifecycle;
  readonly isOffline: boolean;
  readonly localStoreLocked: boolean;
  readonly readOnlyRestricted: boolean;
  readonly routeDestination: PostAuthDestinationKind;
  readonly routePath: string;
  readonly people?: PeopleTransportPort;
  readonly onSignOut: () => void;
  readonly onOrganisationLeft: () => void;
}

function toShellNotification(n: ConsolidatedNotificationDto): ShellNotificationItem {
  return {
    id: n.id,
    title: n.title,
    timestampLabel: new Date(n.createdAtIso).toLocaleString(),
    read: n.readAtIso !== null,
  };
}

export function PostAuthWorkspaceContainer({
  orgId,
  organisationName,
  userDisplayName,
  userEmailFallback,
  userRole,
  orgLifecycle,
  isOffline,
  localStoreLocked,
  readOnlyRestricted,
  routeDestination,
  routePath,
  people,
  onSignOut,
  onOrganisationLeft,
}: PostAuthWorkspaceContainerProps) {
  const initialPeopleRoute =
    Boolean(people) &&
    routeDestination === 'deep_link_target' &&
    routePath.startsWith('/people');

  const [activeDestination, setActiveDestination] = useState<'home' | 'people'>(
    initialPeopleRoute ? 'people' : 'home',
  );
  const [unreadCount, setUnreadCount] = useState(0);
  const [notifications, setNotifications] = useState<readonly ShellNotificationItem[]>([]);

  useEffect(() => {
    if (
      Boolean(people) &&
      routeDestination === 'deep_link_target' &&
      routePath.startsWith('/people')
    ) {
      setActiveDestination('people');
    }
  }, [people, routeDestination, routePath]);

  const refreshNotifications = useCallback(async () => {
    if (!people || isOffline) {
      return;
    }
    try {
      const result = await people.listNotifications(orgId);
      setUnreadCount(result.unreadCount);
      setNotifications(result.notifications.map(toShellNotification));
    } catch {
      // Ignore transient notification fetch failures in shell chrome.
    }
  }, [isOffline, orgId, people]);

  useEffect(() => {
    void refreshNotifications();
  }, [refreshNotifications, activeDestination]);

  const handleMarkAllRead = () => {
    if (!people || isOffline) {
      return;
    }
    void people.markNotificationsRead(orgId).then(() => {
      setUnreadCount(0);
      setNotifications((prev) => prev.map((item) => ({ ...item, read: true })));
    });
  };

  if (activeDestination === 'people' && people) {
    return (
      <WorkspaceShell
        organisationName={organisationName}
        userDisplayName={userDisplayName}
        {...(userEmailFallback ? { userEmailFallback } : {})}
        userRole={userRole}
        isOffline={isOffline}
        unreadNotificationCount={unreadCount}
        notifications={notifications}
        onMarkAllNotificationsRead={handleMarkAllRead}
        activeTopNav={null}
        onNavigateTopNav={(dest) => {
          if (dest === 'home') {
            setActiveDestination('home');
          }
        }}
        activeSidebarItem={null}
        onSelectSidebarItem={() => undefined}
        onSignOut={onSignOut}
      >
        <PeopleWorkspaceView
          orgId={orgId}
          organisationName={organisationName}
          userRole={userRole}
          isOffline={isOffline}
          readOnlyRestricted={readOnlyRestricted}
          localStoreLocked={localStoreLocked}
          people={people}
          onLeftOrganisation={() => {
            setActiveDestination('home');
            onOrganisationLeft();
          }}
        />
      </WorkspaceShell>
    );
  }

  return (
    <HomeShell
      organisationName={organisationName}
      userDisplayName={userDisplayName}
      {...(userEmailFallback ? { userEmailFallback } : {})}
      userRole={userRole}
      orgLifecycle={orgLifecycle}
      isOffline={isOffline}
      unreadNotificationCount={unreadCount}
      notifications={notifications}
      onMarkAllNotificationsRead={handleMarkAllRead}
      onSelectDestination={(dest: HomeDestinationId) => {
        if (dest === 'people' && people) {
          setActiveDestination('people');
        }
      }}
      onSubmitAskSearch={() => undefined}
      onSignOut={onSignOut}
    />
  );
}
