import { type FormEvent, useCallback, useEffect, useState } from 'react';
import type {
  ActiveSeatSummaryDto,
  FormerMemberRowDto,
  ManageInvitationRowDto,
  ManageMemberRowDto,
  OffboardingImpactSummaryDto,
} from '@cwos/api-contracts';
import { Button } from '../components/Button.js';
import { ContextualState, DataTable, type TableColumn, Tabs } from '../components/DataDisplay.js';
import { Dialog } from '../components/Overlays.js';
import { TextField } from '../components/TextField.js';
import type { PeopleTransportPort } from './types.js';

export interface ManageMembersPanelProps {
  readonly orgId: string;
  readonly organisationName: string;
  readonly isOffline: boolean;
  readonly readOnlyRestricted: boolean;
  readonly people: PeopleTransportPort;
  readonly onBack: () => void;
  readonly onMembersChanged: () => void;
}

type ManageTabId = 'members' | 'invitations' | 'former';

function formatRoleLabel(role: ManageMemberRowDto['role'], isPrimaryOwner: boolean): string {
  if (role === 'owner') {
    return isPrimaryOwner ? 'Primary Owner' : 'Owner';
  }
  return role === 'admin' ? 'Admin' : 'Member';
}

function formatDeliveryLabel(status: ManageInvitationRowDto['outboxDeliveryStatus']): string {
  switch (status) {
    case 'delivered':
      return 'Email delivered';
    case 'retrying':
      return 'Retrying delivery';
    case 'failed_unconfigured':
      return 'Queued (SMTP not configured)';
    case 'queued':
      return 'Queued for delivery';
  }
}

function formatSeatBandLabel(band: ActiveSeatSummaryDto['seatBand']): string {
  switch (band) {
    case 'band_1':
      return '1 active seat';
    case 'band_up_to_5':
      return 'Up to 5 seats';
    case 'band_up_to_10':
      return 'Up to 10 seats';
    case 'band_up_to_20':
      return 'Up to 20 seats';
    case 'band_21_to_50':
      return '21 to 50 seats';
    case 'contact_us_51_plus':
      return '51+ seats (Contact us)';
  }
}

export function ManageMembersPanel({
  orgId,
  organisationName,
  isOffline,
  readOnlyRestricted,
  people,
  onBack,
  onMembersChanged,
}: ManageMembersPanelProps) {
  const [activeTab, setActiveTab] = useState<ManageTabId>('members');
  const [loading, setLoading] = useState(true);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [statusMessage, setStatusMessage] = useState<string | null>(null);

  const [seatSummary, setSeatSummary] = useState<ActiveSeatSummaryDto | null>(null);
  const [members, setMembers] = useState<readonly ManageMemberRowDto[]>([]);
  const [invitations, setInvitations] = useState<readonly ManageInvitationRowDto[]>([]);
  const [formerMembers, setFormerMembers] = useState<readonly FormerMemberRowDto[]>([]);

  const [inviteEmail, setInviteEmail] = useState('');
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [offboardImpact, setOffboardImpact] = useState<OffboardingImpactSummaryDto | null>(null);

  const loadAll = useCallback(async () => {
    if (isOffline) {
      setLoading(false);
      return;
    }
    setLoading(true);
    setErrorMessage(null);
    try {
      const [seatData, memberRows, invitationRows, formerRows] = await Promise.all([
        people.getSeatSummary(orgId),
        people.listManageMembers(orgId),
        people.listInvitations(orgId),
        people.listFormerMembers(orgId),
      ]);
      setSeatSummary(seatData);
      setMembers(memberRows);
      setInvitations(invitationRows);
      setFormerMembers(formerRows);
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : 'Unable to load membership management.');
    } finally {
      setLoading(false);
    }
  }, [isOffline, orgId, people]);

  useEffect(() => {
    void loadAll();
  }, [loadAll]);

  const handleInviteSubmit = async (e: FormEvent) => {
    e.preventDefault();
    const trimmed = inviteEmail.trim();
    if (!trimmed) {
      return;
    }
    setBusyKey('invite');
    setErrorMessage(null);
    setStatusMessage(null);
    try {
      const created = await people.inviteMember(orgId, trimmed);
      setInviteEmail('');
      setStatusMessage(
        `Invitation sent to ${created.invitedEmail} as a Member. Pending invitations do not consume paid seats.`,
      );
      setActiveTab('invitations');
      await loadAll();
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : 'Unable to send invitation.');
    } finally {
      setBusyKey(null);
    }
  };

  const handleRoleChange = async (row: ManageMemberRowDto, targetRole: 'member' | 'admin') => {
    setBusyKey(`role:${row.membershipId}`);
    setErrorMessage(null);
    setStatusMessage(null);
    try {
      await people.changeMemberRole(orgId, row.membershipId, targetRole);
      setStatusMessage(
        `${row.resolvedDisplayName} is now ${targetRole === 'admin' ? 'an Admin' : 'a Member'}.`,
      );
      await loadAll();
      onMembersChanged();
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : 'Unable to update member role.');
    } finally {
      setBusyKey(null);
    }
  };

  const handleOpenOffboardDialog = async (row: ManageMemberRowDto) => {
    setBusyKey(`preview:${row.membershipId}`);
    setErrorMessage(null);
    try {
      const preview = await people.previewOffboard(orgId, row.membershipId);
      setOffboardImpact(preview);
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : 'Unable to inspect removal impact.');
    } finally {
      setBusyKey(null);
    }
  };

  const handleConfirmOffboard = async () => {
    if (!offboardImpact) {
      return;
    }
    setBusyKey(`offboard:${offboardImpact.targetMembershipId}`);
    setErrorMessage(null);
    setStatusMessage(null);
    try {
      const targetName = offboardImpact.targetDisplayName;
      await people.offboardMember(orgId, offboardImpact.targetMembershipId);
      setOffboardImpact(null);
      setStatusMessage(
        `${targetName} was removed from ${organisationName}. They remain recorded under Former Members.`,
      );
      await loadAll();
      onMembersChanged();
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : 'Unable to remove member.');
    } finally {
      setBusyKey(null);
    }
  };

  const handleResendInvite = async (row: ManageInvitationRowDto) => {
    setBusyKey(`resend:${row.invitationId}`);
    setErrorMessage(null);
    setStatusMessage(null);
    try {
      await people.resendInvitation(orgId, row.invitationId);
      setStatusMessage(`Resent invitation to ${row.invitedEmail}.`);
      await loadAll();
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : 'Unable to resend invitation.');
    } finally {
      setBusyKey(null);
    }
  };

  const handleCancelInvite = async (row: ManageInvitationRowDto) => {
    setBusyKey(`cancel:${row.invitationId}`);
    setErrorMessage(null);
    setStatusMessage(null);
    try {
      await people.cancelInvitation(orgId, row.invitationId);
      setStatusMessage(`Cancelled invitation for ${row.invitedEmail}.`);
      await loadAll();
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : 'Unable to cancel invitation.');
    } finally {
      setBusyKey(null);
    }
  };

  const handleReinviteFormer = async (row: FormerMemberRowDto) => {
    setBusyKey(`reinvite:${row.membershipId}`);
    setErrorMessage(null);
    setStatusMessage(null);
    try {
      const created = await people.inviteMember(orgId, row.canonicalEmail);
      setStatusMessage(
        `Sent reactivation invitation to ${created.invitedEmail}. Prior roles, Teams, and Project grants will not be restored automatically.`,
      );
      await loadAll();
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : 'Unable to reinvite former member.');
    } finally {
      setBusyKey(null);
    }
  };

  if (isOffline) {
    return (
      <section aria-label="Manage Members" style={{ display: 'grid', gap: 'var(--cwos-space-4)' }}>
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12 }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
            <Button variant="quiet" size="sm" onClick={onBack}>
              Back to People
            </Button>
            <h1 style={{ margin: 0, fontSize: 'var(--cwos-text-xl)' }}>Manage Members</h1>
          </div>
        </div>
        <ContextualState
          tone="warning"
          title="Internet connection required for Manage Members"
          description="You can read cached Members and Teams offline, but inviting, role management, and offboarding require an active connection."
        />
      </section>
    );
  }

  const memberColumns: readonly TableColumn<ManageMemberRowDto>[] = [
    {
      key: 'name',
      header: 'Member',
      render: (row) => (
        <div style={{ display: 'grid', gap: 2 }}>
          <strong style={{ color: 'var(--cwos-fg-primary)' }}>{row.resolvedDisplayName}</strong>
          <span style={{ fontSize: 'var(--cwos-text-xs)', color: 'var(--cwos-fg-muted)' }}>
            {row.canonicalEmail}
          </span>
        </div>
      ),
    },
    {
      key: 'designation',
      header: 'Designation',
      render: (row) => row.designation ?? '—',
    },
    {
      key: 'role',
      header: 'Role',
      render: (row) => formatRoleLabel(row.role, row.isPrimaryOwner),
    },
    {
      key: 'actions',
      header: 'Actions',
      render: (row) => (
        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
          {row.canPromoteToAdmin && (
            <Button
              size="sm"
              variant="secondary"
              disabled={readOnlyRestricted || busyKey !== null}
              onClick={() => void handleRoleChange(row, 'admin')}
            >
              Make Admin
            </Button>
          )}
          {row.canDemoteToMember && (
            <Button
              size="sm"
              variant="secondary"
              disabled={readOnlyRestricted || busyKey !== null}
              onClick={() => void handleRoleChange(row, 'member')}
            >
              Make Member
            </Button>
          )}
          {row.canRemoveFromOrg && (
            <Button
              size="sm"
              variant="danger"
              disabled={readOnlyRestricted || busyKey !== null}
              onClick={() => void handleOpenOffboardDialog(row)}
            >
              Remove from Organisation
            </Button>
          )}
          {!row.canPromoteToAdmin && !row.canDemoteToMember && !row.canRemoveFromOrg && (
            <span style={{ fontSize: 'var(--cwos-text-xs)', color: 'var(--cwos-fg-muted)' }}>
              {row.role === 'owner' ? 'Protected Owner governance' : 'Self via Member Details'}
            </span>
          )}
        </div>
      ),
    },
  ];

  const invitationColumns: readonly TableColumn<ManageInvitationRowDto>[] = [
    {
      key: 'email',
      header: 'Invited Email',
      render: (row) => <strong style={{ color: 'var(--cwos-fg-primary)' }}>{row.invitedEmail}</strong>,
    },
    {
      key: 'status',
      header: 'Status',
      render: (row) => (row.status === 'expired' ? 'Expired' : 'Pending'),
    },
    {
      key: 'invitedBy',
      header: 'Invited By',
      render: (row) => row.invitedByDisplayName,
    },
    {
      key: 'delivery',
      header: 'Delivery',
      render: (row) => formatDeliveryLabel(row.outboxDeliveryStatus),
    },
    {
      key: 'actions',
      header: 'Actions',
      render: (row) => (
        <div style={{ display: 'flex', gap: 6 }}>
          <Button
            size="sm"
            variant="secondary"
            disabled={busyKey !== null}
            onClick={() => void handleResendInvite(row)}
          >
            Resend
          </Button>
          <Button
            size="sm"
            variant="quiet"
            disabled={busyKey !== null}
            onClick={() => void handleCancelInvite(row)}
          >
            Cancel
          </Button>
        </div>
      ),
    },
  ];

  const formerColumns: readonly TableColumn<FormerMemberRowDto>[] = [
    {
      key: 'name',
      header: 'Former Member',
      render: (row) => (
        <div style={{ display: 'grid', gap: 2 }}>
          <strong style={{ color: 'var(--cwos-fg-primary)' }}>{row.resolvedDisplayName}</strong>
          <span style={{ fontSize: 'var(--cwos-text-xs)', color: 'var(--cwos-fg-muted)' }}>
            {row.canonicalEmail}
          </span>
        </div>
      ),
    },
    {
      key: 'employeeId',
      header: 'Employee ID',
      render: (row) => row.employeeId ?? '—',
    },
    {
      key: 'reason',
      header: 'Departure',
      render: (row) =>
        `${row.endedReason === 'left' ? 'Left Organisation' : 'Removed'}${
          row.endedAtIso ? ` · ${new Date(row.endedAtIso).toLocaleDateString()}` : ''
        }`,
    },
    {
      key: 'actions',
      header: 'Reinvite',
      render: (row) =>
        row.hasPendingReinvite ? (
          <span style={{ fontSize: 'var(--cwos-text-xs)', color: 'var(--cwos-fg-muted)' }}>
            Pending reinvite
          </span>
        ) : (
          <Button
            size="sm"
            variant="secondary"
            disabled={busyKey !== null}
            onClick={() => void handleReinviteFormer(row)}
          >
            Reinvite
          </Button>
        ),
    },
  ];

  return (
    <section
      aria-label="Manage Members"
      data-testid="manage-members-panel"
      style={{ display: 'grid', gap: 'var(--cwos-space-4)' }}
    >
      <div
        style={{
          display: 'flex',
          flexWrap: 'wrap',
          alignItems: 'center',
          justifyContent: 'space-between',
          gap: 12,
        }}
      >
        <div style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
          <Button variant="quiet" size="sm" onClick={onBack} data-testid="back-to-people-btn">
            Back to People
          </Button>
          <div>
            <h1 style={{ margin: 0, fontSize: 'var(--cwos-text-xl)' }}>Manage Members</h1>
            <p style={{ margin: '2px 0 0', fontSize: 'var(--cwos-text-xs)', color: 'var(--cwos-fg-muted)' }}>
              {organisationName} membership lifecycle, invitations, and roles
            </p>
          </div>
        </div>
      </div>

      {seatSummary && (
        <div
          data-testid="manage-seat-summary"
          style={{
            display: 'flex',
            flexWrap: 'wrap',
            gap: 16,
            padding: '12px 16px',
            borderRadius: 'var(--cwos-radius-md)',
            border: '1px solid var(--cwos-border-subtle)',
            background: 'var(--cwos-bg-subtle)',
            fontSize: 'var(--cwos-text-sm)',
          }}
        >
          <span>
            <strong>{seatSummary.activeMemberCount}</strong> active{' '}
            {seatSummary.activeMemberCount === 1 ? 'member' : 'members'}
          </span>
          <span>
            <strong>{seatSummary.pendingInvitationCount}</strong> pending invitations (unbilled)
          </span>
          <span>
            <strong>{seatSummary.formerMemberCount}</strong> former
          </span>
          <span style={{ color: 'var(--cwos-fg-secondary)' }}>
            Seat band: {formatSeatBandLabel(seatSummary.seatBand)}
          </span>
        </div>
      )}

      {readOnlyRestricted && (
        <ContextualState
          tone="warning"
          title="Restricted Organisation mode"
          description="You can review members and send, resend, or cancel email invitations. Role changes and member removals are disabled until billing access is restored."
        />
      )}

      {errorMessage && <ContextualState tone="danger" title="Action failed" description={errorMessage} />}
      {statusMessage && <ContextualState tone="info" title="Updated" description={statusMessage} />}

      <form
        onSubmit={(e) => void handleInviteSubmit(e)}
        style={{
          display: 'flex',
          flexWrap: 'wrap',
          alignItems: 'flex-end',
          gap: 10,
          padding: 14,
          borderRadius: 'var(--cwos-radius-md)',
          border: '1px solid var(--cwos-border-subtle)',
          background: 'var(--cwos-bg-elevated)',
        }}
      >
        <div style={{ flex: '1 1 260px' }}>
          <TextField
            label="Invite Member by Email"
            type="email"
            placeholder="teammate@studio.example"
            hint="Invited users join as Members without Teams, Projects, or Files."
            value={inviteEmail}
            onChange={(e) => setInviteEmail(e.target.value)}
            required
          />
        </div>
        <Button
          type="submit"
          variant="primary"
          disabled={busyKey === 'invite' || !inviteEmail.trim()}
          data-testid="send-invite-btn"
        >
          {busyKey === 'invite' ? 'Sending...' : 'Send Invitation'}
        </Button>
      </form>

      <Tabs
        label="Manage Members views"
        activeTabId={activeTab}
        onTabChange={(id) => setActiveTab(id as ManageTabId)}
        tabs={[
          { id: 'members', label: `Members (${members.length})` },
          { id: 'invitations', label: `Invitations (${invitations.length})` },
          { id: 'former', label: `Former Members (${formerMembers.length})` },
        ]}
      />

      {loading ? (
        <p style={{ margin: 0, color: 'var(--cwos-fg-muted)', fontSize: 'var(--cwos-text-sm)' }}>
          Loading membership records...
        </p>
      ) : activeTab === 'members' ? (
        <DataTable
          columns={memberColumns}
          rows={members}
          rowKey={(row) => row.membershipId}
          emptyState={
            <ContextualState
              title="No active members"
              description="Active Organisation members will appear here."
            />
          }
        />
      ) : activeTab === 'invitations' ? (
        <DataTable
          columns={invitationColumns}
          rows={invitations}
          rowKey={(row) => row.invitationId}
          emptyState={
            <ContextualState
              title="No open invitations"
              description="Send an email invitation above to invite someone as a Member."
            />
          }
        />
      ) : (
        <DataTable
          columns={formerColumns}
          rows={formerMembers}
          rowKey={(row) => row.membershipId}
          emptyState={
            <ContextualState
              title="No former members"
              description="Members who leave or are removed remain listed here for audit continuity and reinvitation."
            />
          }
        />
      )}

      <Dialog
        open={offboardImpact !== null}
        title={
          offboardImpact ? `Remove ${offboardImpact.targetDisplayName} from ${organisationName}?` : ''
        }
        onClose={() => setOffboardImpact(null)}
        footer={
          <>
            <Button variant="quiet" onClick={() => setOffboardImpact(null)}>
              Cancel
            </Button>
            <Button
              variant="danger"
              disabled={busyKey !== null}
              onClick={() => void handleConfirmOffboard()}
              data-testid="confirm-offboard-btn"
            >
              Confirm Removal
            </Button>
          </>
        }
      >
        {offboardImpact && (
          <div style={{ display: 'grid', gap: 10, fontSize: 'var(--cwos-text-sm)' }}>
            <p style={{ margin: 0, color: 'var(--cwos-fg-secondary)' }}>
              Removing this member revokes Organisation workspace access, Teams, and offline leases
              while preserving shared Organisation records and their personal account.
            </p>
            <ul style={{ margin: 0, paddingLeft: 18, color: 'var(--cwos-fg-secondary)', display: 'grid', gap: 4 }}>
              <li>
                Active Teams deactivated:{' '}
                <strong>
                  {offboardImpact.activeTeamNames.length > 0
                    ? offboardImpact.activeTeamNames.join(', ')
                    : 'None'}
                </strong>
              </li>
              <li>
                Project Team memberships &amp; direct grants removed:{' '}
                <strong>
                  {offboardImpact.removedProjectTeamCount} project teams,{' '}
                  {offboardImpact.revokedDirectGrantCount} direct grants
                </strong>
              </li>
              <li>
                Tasks impact:{' '}
                <strong>
                  {offboardImpact.affectedTasks.soleAssigneeBecomingUnassignedCount} unassigned,{' '}
                  {offboardImpact.affectedTasks.teamDynamicRecalculatedCount} team-recalculated
                </strong>
              </li>
              <li>
                Meetings &amp; Schedule:{' '}
                <strong>
                  {offboardImpact.affectedMeetings.futureItemsFlaggedForReviewCount} future items flagged
                </strong>{' '}
                (external invitations untouched)
              </li>
            </ul>
          </div>
        )}
      </Dialog>
    </section>
  );
}
