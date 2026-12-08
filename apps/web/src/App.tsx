import { useEffect, useMemo, useState } from 'react';
import {
  ContextualState,
  HomeShell,
  PreHomeWorkspaceFlow,
  ProjectShell,
  WorkspaceShell,
  type HomeDestinationId,
  type MyWorkSectionId,
  type ProjectDestinationId,
} from '@cwos/ui';
import type { OrganisationLifecycle, OrganisationRole } from '@cwos/domain';
import { WebPreHomeAuthAdapter } from './api/web-auth-adapter.js';
import {
  runBrowserPersistenceProbe,
  type BrowserStorageHealth,
} from './storage/indexeddb-probe.js';

/**
 * Phase 00 Web Foundation Entry:
 * - Default view renders the calm Pre-Home Sign-in / Sign-up boundary (no mock auth or fake demo data).
 * - In development/test verification harnesses (`?shellHarness=1` when not production), renders
 *   the locked Home / Workspace / Project layout shells for automated accessibility & Playwright QA.
 */
export function App() {
  const isDevOrTestHarness =
    !import.meta.env.PROD &&
    typeof window !== 'undefined' &&
    new URLSearchParams(window.location.search).get('shellHarness') === '1';

  if (isDevOrTestHarness) {
    return <ShellLayoutVerificationHarness />;
  }

  return <PreHomeEntryBoundary />;
}

function PreHomeEntryBoundary() {
  const [storageHealth, setStorageHealth] = useState<BrowserStorageHealth | null>(null);

  const search = typeof window !== 'undefined' ? window.location.search : '';
  const queryParams = useMemo(() => new URLSearchParams(search), [search]);
  const initialInvite = queryParams.get('invite');
  const initialVerifyToken = queryParams.get('verifyToken');
  const initialResetToken = queryParams.get('resetToken');
  const initialDeepLink = queryParams.get('deepLink');

  const adapter = useMemo(
    () =>
      new WebPreHomeAuthAdapter({
        deepLink: initialDeepLink,
        invitationToken: initialInvite,
      }),
    [initialDeepLink, initialInvite],
  );

  useEffect(() => {
    void runBrowserPersistenceProbe().then(setStorageHealth);
  }, []);

  return (
    <PreHomeWorkspaceFlow
      adapter={adapter}
      initialInvitationToken={initialInvite}
      initialVerifyToken={initialVerifyToken}
      initialResetToken={initialResetToken}
      initialDeepLink={initialDeepLink}
      platformLabel="Creative Work OS"
      footerSlot={
        storageHealth ? (
          <ContextualState
            tone={storageHealth.writeVerified ? 'neutral' : 'warning'}
            title="Browser Persistence Status (MOBILE-01)"
            description={storageHealth.diagnosticMessage}
          />
        ) : null
      }
    />
  );
}

/**
 * Isolated non-production shell contract harness for Playwright layout/role/accessibility verification.
 */
function ShellLayoutVerificationHarness() {
  const params = new URLSearchParams(window.location.search);
  const roleParam = (params.get('role') as OrganisationRole) || 'member';
  const lifecycleParam = (params.get('lifecycle') as OrganisationLifecycle) || 'active';
  const offlineParam = params.get('offline') === '1';

  const [surface, setSurface] = useState<'home' | 'workspace' | 'project'>('home');
  const [sidebarItem, setSidebarItem] = useState<MyWorkSectionId>('my-projects');
  const [projectDest, setProjectDest] = useState<ProjectDestinationId>('work-space');
  const [dashboardOpen, setDashboardOpen] = useState(false);

  if (surface === 'home') {
    return (
      <HomeShell
        organisationName="Test Studio"
        userDisplayName="Asha Rao"
        userRole={roleParam}
        orgLifecycle={lifecycleParam}
        isOffline={offlineParam}
        unreadNotificationCount={3}
        onSelectDestination={(dest: HomeDestinationId) => {
          if (dest === 'my-work') setSurface('workspace');
          if (dest === 'projects') setSurface('project');
        }}
        onReviewSubscription={() => setSurface('workspace')}
        onSubmitAskSearch={() => setSurface('workspace')}
      />
    );
  }

  if (surface === 'project') {
    return (
      <WorkspaceShell
        organisationName="Test Studio"
        userDisplayName="Asha Rao"
        userRole={roleParam}
        activeTopNav="projects"
        onNavigateTopNav={(nav) => {
          if (nav === 'home') setSurface('home');
          if (nav === 'my-work') setSurface('workspace');
        }}
        activeSidebarItem={null}
        onSelectSidebarItem={(item) => {
          setSidebarItem(item);
          setSurface('workspace');
        }}
        isOffline={offlineParam}
        unreadNotificationCount={3}
        hideBottomSearchComposer={dashboardOpen}
      >
        <ProjectShell
          projectName="Harbour Pavilion"
          activeDestination={projectDest}
          dashboardOpen={dashboardOpen}
          onToggleDashboard={setDashboardOpen}
          onSelectDestination={setProjectDest}
          dashboardContent={
            <ContextualState
              tone="neutral"
              title="Project Dashboard Shell Contract"
              description="Resting layout order: Ask/Search -> Up Next -> Work Space -> Tasks + Responsibility -> conditional Needs Attention."
            />
          }
        >
          <ContextualState
            tone="neutral"
            title={`Project Destination: ${projectDest}`}
            description="Project shell navigation contract active."
          />
        </ProjectShell>
      </WorkspaceShell>
    );
  }

  return (
    <WorkspaceShell
      organisationName="Test Studio"
      userDisplayName="Asha Rao"
      userRole={roleParam}
      activeTopNav="my-work"
      onNavigateTopNav={(nav) => {
        if (nav === 'home') setSurface('home');
        if (nav === 'projects') setSurface('project');
      }}
      activeSidebarItem={sidebarItem}
      onSelectSidebarItem={setSidebarItem}
      isOffline={offlineParam}
      unreadNotificationCount={3}
    >
      <ContextualState
        tone="neutral"
        title={`My Work · ${sidebarItem}`}
        description="Non-Home persistent navigation and personal sidebar contract active."
      />
    </WorkspaceShell>
  );
}
