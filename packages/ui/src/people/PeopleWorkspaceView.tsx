import { useCallback, useEffect, useState } from 'react';
import type {
  ActiveMemberSummaryDto,
  MemberDetailsDto,
  OffboardingImpactSummaryDto,
  UpdateMemberProfileRequest,
} from '@cwos/api-contracts';
import type { OrganisationRole } from '@cwos/domain';
import { Button } from '../components/Button.js';
import { ContextualState, Panel, Tabs } from '../components/DataDisplay.js';
import { Dialog } from '../components/Overlays.js';
import { StructuredForm } from '../components/StructuredForm.js';
import { TextField } from '../components/TextField.js';
import { ManageMembersPanel } from './ManageMembersPanel.js';
import { TeamsWorkspacePanel } from './TeamsWorkspacePanel.js';
import type { PeopleTransportPort } from './types.js';

export interface PeopleWorkspaceViewProps {
  readonly orgId: string;
  readonly organisationName: string;
  readonly userRole: OrganisationRole;
  readonly isOffline: boolean;
  readonly readOnlyRestricted: boolean;
  readonly localStoreLocked?: boolean;
  readonly people: PeopleTransportPort;
  readonly onLeftOrganisation: () => void;
}

type PeopleTabId = 'members' | 'teams';
type ViewDensityMode = 'list' | 'grid';

function getInitials(name: string): string {
  const parts = name.trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) return '?';
  if (parts.length === 1) return (parts[0] ?? '?').slice(0, 2).toUpperCase();
  return `${(parts[0] ?? '')[0] ?? ''}${(parts[parts.length - 1] ?? '')[0] ?? ''}`.toUpperCase();
}

export function PeopleWorkspaceView({
  orgId,
  organisationName,
  userRole,
  isOffline,
  readOnlyRestricted,
  localStoreLocked,
  people,
  onLeftOrganisation,
}: PeopleWorkspaceViewProps) {
  const isAdminOrOwner = userRole === 'owner' || userRole === 'admin';
  const [manageOpen, setManageOpen] = useState(false);
  const [activeTab, setActiveTab] = useState<PeopleTabId>('members');
  const [selectedTeamIdForTab, setSelectedTeamIdForTab] = useState<string | null>(null);

  const [search, setSearch] = useState('');
  const [viewMode, setViewMode] = useState<ViewDensityMode>('list');
  const [members, setMembers] = useState<readonly ActiveMemberSummaryDto[]>([]);
  const [loadingMembers, setLoadingMembers] = useState(true);
  const [listError, setListError] = useState<string | null>(null);

  const [selectedMembershipId, setSelectedMembershipId] = useState<string | null>(null);
  const [memberDetails, setMemberDetails] = useState<MemberDetailsDto | null>(null);
  const [loadingDetails, setLoadingDetails] = useState(false);
  const [detailError, setDetailError] = useState<string | null>(null);

  // Member profile editing state (StructuredForm Edit -> Save / Cancel)
  const [editing, setEditing] = useState(false);
  const [savingProfile, setSavingProfile] = useState(false);
  const [profileError, setProfileError] = useState<string | null>(null);
  const [draftName, setDraftName] = useState('');
  const [draftDesignation, setDraftDesignation] = useState('');
  const [draftPhone, setDraftPhone] = useState('');
  const [draftAvatarUrl, setDraftAvatarUrl] = useState('');
  const [draftExtension, setDraftExtension] = useState('');
  const [draftEmployeeId, setDraftEmployeeId] = useState('');

  // Unsaved dirty switch guard
  const [pendingSelectMembershipId, setPendingSelectMembershipId] = useState<string | null>(null);

  // Leave Organisation dialog
  const [leaveImpact, setLeaveImpact] = useState<OffboardingImpactSummaryDto | null>(null);
  const [leaving, setLeaving] = useState(false);
  const [leaveError, setLeaveError] = useState<string | null>(null);

  const loadMembers = useCallback(async () => {
    setLoadingMembers(true);
    setListError(null);
    try {
      const list = await people.listMembers(orgId, search.trim() || undefined);
      setMembers(list);
    } catch (err) {
      setListError(err instanceof Error ? err.message : 'Unable to load Members.');
    } finally {
      setLoadingMembers(false);
    }
  }, [orgId, people, search]);

  const hydrateDrafts = (details: MemberDetailsDto) => {
    setDraftName(details.displayName);
    setDraftDesignation(details.designation ?? '');
    setDraftPhone(details.phone ?? '');
    setDraftAvatarUrl(details.avatarUrl ?? '');
    setDraftExtension(details.extension ?? '');
    setDraftEmployeeId(details.employeeId ?? '');
  };

  const loadMemberDetails = useCallback(
    async (membershipId: string) => {
      setLoadingDetails(true);
      setDetailError(null);
      setEditing(false);
      setProfileError(null);
      setLeaveError(null);
      try {
        const details = await people.getMemberDetails(orgId, membershipId);
        setMemberDetails(details);
        hydrateDrafts(details);
      } catch (err) {
        setDetailError(err instanceof Error ? err.message : 'Unable to load Member Details.');
        setMemberDetails(null);
      } finally {
        setLoadingDetails(false);
      }
    },
    [orgId, people],
  );

  useEffect(() => {
    if (!manageOpen && activeTab === 'members') {
      void loadMembers();
    }
  }, [manageOpen, activeTab, loadMembers]);

  useEffect(() => {
    if (selectedMembershipId) {
      void loadMemberDetails(selectedMembershipId);
    } else {
      setMemberDetails(null);
    }
  }, [selectedMembershipId, loadMemberDetails]);

  const isDirty = Boolean(
    editing &&
      memberDetails &&
      ((memberDetails.editableFields.includes('displayName') &&
        draftName.trim() !== memberDetails.displayName) ||
        (memberDetails.editableFields.includes('designation') &&
          draftDesignation.trim() !== (memberDetails.designation ?? '')) ||
        (memberDetails.editableFields.includes('phone') &&
          draftPhone.trim() !== (memberDetails.phone ?? '')) ||
        (memberDetails.editableFields.includes('avatarUrl') &&
          draftAvatarUrl.trim() !== (memberDetails.avatarUrl ?? '')) ||
        (memberDetails.editableFields.includes('extension') &&
          draftExtension.trim() !== (memberDetails.extension ?? '')) ||
        (memberDetails.editableFields.includes('employeeId') &&
          draftEmployeeId.trim() !== (memberDetails.employeeId ?? ''))),
  );

  const handleRequestSelectMember = (membershipId: string) => {
    if (membershipId === selectedMembershipId) {
      return;
    }
    if (isDirty) {
      setPendingSelectMembershipId(membershipId);
      return;
    }
    setSelectedMembershipId(membershipId);
  };

  const handleSaveProfile = async () => {
    if (!memberDetails) {
      return;
    }
    setSavingProfile(true);
    setProfileError(null);
    try {
      const editable = memberDetails.editableFields;
      const patch: Record<string, unknown> = {
        expectedProfileRevision: memberDetails.profileRevision,
      };
      if (editable.includes('displayName')) {
        const nextName = draftName.trim();
        if (!nextName) {
          setProfileError('Name cannot be empty.');
          setSavingProfile(false);
          return;
        }
        if (nextName !== memberDetails.displayName) {
          patch.displayName = nextName;
        }
      }
      if (editable.includes('designation')) {
        const nextVal = draftDesignation.trim() || null;
        if (nextVal !== memberDetails.designation) {
          patch.designation = nextVal;
        }
      }
      if (editable.includes('phone')) {
        const nextVal = draftPhone.trim() || null;
        if (nextVal !== memberDetails.phone) {
          patch.phone = nextVal;
        }
      }
      if (editable.includes('avatarUrl')) {
        const nextVal = draftAvatarUrl.trim() || null;
        if (nextVal !== memberDetails.avatarUrl) {
          patch.avatarUrl = nextVal;
        }
      }
      if (editable.includes('extension')) {
        const nextVal = draftExtension.trim() || null;
        if (nextVal !== memberDetails.extension) {
          patch.extension = nextVal;
        }
      }
      if (editable.includes('employeeId')) {
        const nextVal = draftEmployeeId.trim() || null;
        if (nextVal !== memberDetails.employeeId) {
          patch.employeeId = nextVal;
        }
      }

      const updated = await people.updateMemberProfile(
        orgId,
        memberDetails.membershipId,
        patch as UpdateMemberProfileRequest,
      );
      setMemberDetails(updated);
      hydrateDrafts(updated);
      setEditing(false);
      await loadMembers();
    } catch (err) {
      setProfileError(err instanceof Error ? err.message : 'Unable to save Member Details.');
    } finally {
      setSavingProfile(false);
    }
  };

  const handleOpenLeaveDialog = async () => {
    if (!memberDetails) {
      return;
    }
    setLeaveError(null);
    try {
      const impact = await people.previewOffboard(orgId, memberDetails.membershipId);
      setLeaveImpact(impact);
    } catch (err) {
      setLeaveError(err instanceof Error ? err.message : 'Unable to review departure impact.');
    }
  };

  const handleConfirmLeave = async () => {
    setLeaving(true);
    setLeaveError(null);
    try {
      await people.leaveOrganisation(orgId);
      setLeaveImpact(null);
      onLeftOrganisation();
    } catch (err) {
      setLeaveError(err instanceof Error ? err.message : 'Unable to leave Organisation.');
      setLeaveImpact(null);
    } finally {
      setLeaving(false);
    }
  };

  if (localStoreLocked) {
    return (
      <ContextualState
        tone="warning"
        title="Local People cache locked"
        description="Sign in online to unlock cached Organisation People and Teams data on this device."
      />
    );
  }

  if (manageOpen && isAdminOrOwner) {
    return (
      <ManageMembersPanel
        orgId={orgId}
        organisationName={organisationName}
        isOffline={isOffline}
        readOnlyRestricted={readOnlyRestricted}
        people={people}
        onBack={() => setManageOpen(false)}
        onMembersChanged={() => {
          void loadMembers();
          if (selectedMembershipId) {
            void loadMemberDetails(selectedMembershipId);
          }
        }}
      />
    );
  }

  const canEditSelectedMember = Boolean(
    memberDetails && !isOffline && !readOnlyRestricted && memberDetails.editableFields.length > 0,
  );

  return (
    <section
      aria-label="People"
      data-testid="people-workspace-view"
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
        <div>
          <h1 style={{ margin: 0, fontSize: 'var(--cwos-text-xl)' }} data-testid="people-heading">
            People
          </h1>
          <p style={{ margin: '2px 0 0', fontSize: 'var(--cwos-text-xs)', color: 'var(--cwos-fg-muted)' }}>
            {organisationName} directory and Organisation Teams
          </p>
        </div>

        {isAdminOrOwner && (
          <Button
            variant="secondary"
            size="sm"
            disabled={isOffline}
            onClick={() => setManageOpen(true)}
            data-testid="open-manage-members-btn"
          >
            Manage Members
          </Button>
        )}
      </div>

      {isOffline && (
        <ContextualState
          tone="info"
          title="Offline read mode"
          description="Showing synced Organisation Members and Teams cached within your 14-day offline lease. Profile edits, Teams changes, and Manage Members require an internet connection."
        />
      )}

      {!isOffline && readOnlyRestricted && (
        <ContextualState
          tone="warning"
          title="Restricted mode"
          description={
            isAdminOrOwner
              ? 'Organisation access is currently restricted. Members and Teams are read-only, while email invitations remain accessible under Manage Members.'
              : 'Organisation access is currently restricted. Members and Teams remain readable while profile and membership changes are paused.'
          }
        />
      )}

      <Tabs
        label="People sections"
        activeTabId={activeTab}
        onTabChange={(id) => {
          setActiveTab(id as PeopleTabId);
          if (id !== 'teams') {
            setSelectedTeamIdForTab(null);
          }
        }}
        tabs={[
          { id: 'members', label: 'Members' },
          { id: 'teams', label: 'Teams' },
        ]}
      />

      {activeTab === 'members' ? (
        <div style={{ display: 'grid', gap: 'var(--cwos-space-4)' }} data-testid="members-directory-tab">
          <div
            style={{
              display: 'flex',
              flexWrap: 'wrap',
              alignItems: 'center',
              justifyContent: 'space-between',
              gap: 12,
            }}
          >
            <input
              aria-label="Search members"
              type="search"
              placeholder="Search members by name or designation..."
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              style={{
                height: 34,
                padding: '0 10px',
                minWidth: 260,
                borderRadius: 'var(--cwos-radius-md)',
                border: '1px solid var(--cwos-border-strong)',
                background: 'var(--cwos-bg-canvas)',
                color: 'var(--cwos-fg-primary)',
              }}
            />
            <div style={{ display: 'flex', gap: 6 }}>
              <Button
                size="sm"
                variant={viewMode === 'list' ? 'secondary' : 'quiet'}
                onClick={() => setViewMode('list')}
              >
                List
              </Button>
              <Button
                size="sm"
                variant={viewMode === 'grid' ? 'secondary' : 'quiet'}
                onClick={() => setViewMode('grid')}
              >
                Grid
              </Button>
            </div>
          </div>

          {listError && <ContextualState tone="danger" title="Directory error" description={listError} />}

          <div
            style={{
              display: 'grid',
              gridTemplateColumns: selectedMembershipId
                ? 'minmax(280px, 1.1fr) minmax(320px, 1.3fr)'
                : '1fr',
              gap: 'var(--cwos-space-4)',
              alignItems: 'start',
            }}
          >
            <div
              style={{
                display: 'grid',
                gridTemplateColumns:
                  viewMode === 'grid' && !selectedMembershipId
                    ? 'repeat(auto-fill, minmax(220px, 1fr))'
                    : '1fr',
                gap: 8,
              }}
            >
              {loadingMembers ? (
                <p style={{ margin: 0, color: 'var(--cwos-fg-muted)', fontSize: 'var(--cwos-text-sm)' }}>
                  Loading active Members...
                </p>
              ) : members.length === 0 ? (
                <ContextualState
                  title="No active members found"
                  description="Only active Organisation Members appear in this directory."
                />
              ) : (
                members.map((member) => {
                  const isSelected = member.membershipId === selectedMembershipId;
                  return (
                    <button
                      key={member.membershipId}
                      type="button"
                      onClick={() => handleRequestSelectMember(member.membershipId)}
                      data-testid={`member-card-${member.membershipId}`}
                      style={{
                        display: 'flex',
                        alignItems: 'center',
                        gap: 12,
                        padding: '10px 14px',
                        borderRadius: 'var(--cwos-radius-md)',
                        border: isSelected
                          ? '1px solid var(--cwos-accent)'
                          : '1px solid var(--cwos-border-subtle)',
                        background: isSelected ? 'var(--cwos-accent-soft)' : 'var(--cwos-bg-elevated)',
                        textAlign: 'left',
                        cursor: 'pointer',
                      }}
                    >
                      <span
                        aria-hidden="true"
                        style={{
                          width: 34,
                          height: 34,
                          borderRadius: 'var(--cwos-radius-pill)',
                          background: 'var(--cwos-bg-muted)',
                          color: 'var(--cwos-fg-primary)',
                          display: 'inline-flex',
                          alignItems: 'center',
                          justifyContent: 'center',
                          fontSize: 'var(--cwos-text-xs)',
                          fontWeight: 600,
                          flexShrink: 0,
                        }}
                      >
                        {getInitials(member.displayName)}
                      </span>
                      <span style={{ display: 'grid', gap: 2 }}>
                        <strong style={{ color: 'var(--cwos-fg-primary)', fontSize: 'var(--cwos-text-md)' }}>
                          {member.resolvedDisplayName}
                        </strong>
                        {member.designation && (
                          <span style={{ color: 'var(--cwos-fg-muted)', fontSize: 'var(--cwos-text-xs)' }}>
                            {member.designation}
                          </span>
                        )}
                      </span>
                    </button>
                  );
                })
              )}
            </div>

            {selectedMembershipId && (
              <Panel
                title={memberDetails?.resolvedDisplayName ?? 'Member Details'}
                onClose={() => {
                  if (isDirty) {
                    setPendingSelectMembershipId('__CLOSE__');
                    return;
                  }
                  setSelectedMembershipId(null);
                  setMemberDetails(null);
                }}
              >
                {loadingDetails ? (
                  <p style={{ margin: 0, color: 'var(--cwos-fg-muted)', fontSize: 'var(--cwos-text-sm)' }}>
                    Loading Member Details...
                  </p>
                ) : detailError || !memberDetails ? (
                  <ContextualState
                    tone="danger"
                    title="Member Details unavailable"
                    description={detailError ?? 'Record could not be loaded.'}
                  />
                ) : (
                  <div style={{ display: 'grid', gap: 'var(--cwos-space-4)' }} data-testid="member-details-panel">
                    {!editing ? (
                      <>
                        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                          <span style={{ fontSize: 'var(--cwos-text-xs)', color: 'var(--cwos-fg-muted)' }}>
                            Authoritative Member Record
                          </span>
                          {canEditSelectedMember && (
                            <Button
                              size="sm"
                              variant="secondary"
                              onClick={() => {
                                hydrateDrafts(memberDetails);
                                setProfileError(null);
                                setEditing(true);
                              }}
                              data-testid="edit-member-profile-btn"
                            >
                              Edit
                            </Button>
                          )}
                        </div>

                        <dl
                          style={{
                            margin: 0,
                            display: 'grid',
                            gridTemplateColumns: '120px 1fr',
                            rowGap: 10,
                            columnGap: 12,
                            fontSize: 'var(--cwos-text-sm)',
                          }}
                        >
                          <dt style={{ color: 'var(--cwos-fg-muted)' }}>Name</dt>
                          <dd style={{ margin: 0, fontWeight: 500 }}>{memberDetails.displayName}</dd>

                          <dt style={{ color: 'var(--cwos-fg-muted)' }}>Email</dt>
                          <dd style={{ margin: 0 }}>
                            {memberDetails.canonicalEmail}
                            <div style={{ fontSize: 'var(--cwos-text-xs)', color: 'var(--cwos-fg-muted)' }}>
                              Verified identity email cannot be edited here
                            </div>
                          </dd>

                          <dt style={{ color: 'var(--cwos-fg-muted)' }}>Designation</dt>
                          <dd style={{ margin: 0 }}>{memberDetails.designation ?? '—'}</dd>

                          <dt style={{ color: 'var(--cwos-fg-muted)' }}>Phone</dt>
                          <dd style={{ margin: 0 }}>{memberDetails.phone ?? '—'}</dd>

                          <dt style={{ color: 'var(--cwos-fg-muted)' }}>Extension</dt>
                          <dd style={{ margin: 0 }}>{memberDetails.extension ?? '—'}</dd>

                          <dt style={{ color: 'var(--cwos-fg-muted)' }}>Employee ID</dt>
                          <dd style={{ margin: 0 }}>{memberDetails.employeeId ?? '—'}</dd>

                          <dt style={{ color: 'var(--cwos-fg-muted)' }}>Teams</dt>
                          <dd style={{ margin: 0, display: 'flex', flexWrap: 'wrap', gap: 6 }}>
                            {memberDetails.teams.length === 0 ? (
                              '—'
                            ) : (
                              memberDetails.teams.map((t) => (
                                <button
                                  key={t.teamId}
                                  type="button"
                                  onClick={() => {
                                    setSelectedTeamIdForTab(t.teamId);
                                    setActiveTab('teams');
                                  }}
                                  style={{
                                    padding: '2px 8px',
                                    borderRadius: 'var(--cwos-radius-pill)',
                                    border: '1px solid var(--cwos-border-subtle)',
                                    background: 'var(--cwos-bg-subtle)',
                                    color: 'var(--cwos-fg-primary)',
                                    fontSize: 'var(--cwos-text-xs)',
                                    cursor: 'pointer',
                                  }}
                                >
                                  {t.name}
                                </button>
                              ))
                            )}
                          </dd>
                        </dl>

                        {memberDetails.isCurrentUser && (
                          <div
                            style={{
                              paddingTop: 12,
                              borderTop: '1px solid var(--cwos-border-subtle)',
                              display: 'grid',
                              gap: 8,
                            }}
                          >
                            {leaveError && (
                              <ContextualState tone="danger" title="Departure blocked" description={leaveError} />
                            )}
                            {memberDetails.isPrimaryOwner ? (
                              <p
                                data-testid="primary-owner-leave-barrier"
                                style={{
                                  margin: 0,
                                  fontSize: 'var(--cwos-text-xs)',
                                  color: 'var(--cwos-fg-muted)',
                                }}
                              >
                                As Primary Owner of {organisationName}, you must transfer primary ownership to
                                another active Member before leaving.
                              </p>
                            ) : memberDetails.canLeaveOrganisation && !isOffline && !readOnlyRestricted ? (
                              <div>
                                <Button
                                  size="sm"
                                  variant="quiet"
                                  onClick={() => void handleOpenLeaveDialog()}
                                  data-testid="leave-org-btn"
                                >
                                  Leave {organisationName}
                                </Button>
                              </div>
                            ) : null}
                          </div>
                        )}
                      </>
                    ) : (
                      <StructuredForm
                        title="Edit Member Details"
                        isDirty={isDirty}
                        isSubmitting={savingProfile}
                        canSave={isDirty}
                        onSave={handleSaveProfile}
                        onCancel={() => {
                          hydrateDrafts(memberDetails);
                          setProfileError(null);
                          setEditing(false);
                        }}
                        errorMessage={profileError}
                      >
                        {memberDetails.editableFields.includes('displayName') && (
                          <TextField
                            label="Name"
                            value={draftName}
                            onChange={(e) => setDraftName(e.target.value)}
                            required
                          />
                        )}
                        <div style={{ fontSize: 'var(--cwos-text-xs)', color: 'var(--cwos-fg-muted)' }}>
                          Email: {memberDetails.canonicalEmail} (read-only)
                        </div>
                        {memberDetails.editableFields.includes('designation') && (
                          <TextField
                            label="Designation"
                            value={draftDesignation}
                            onChange={(e) => setDraftDesignation(e.target.value)}
                          />
                        )}
                        {memberDetails.editableFields.includes('phone') && (
                          <TextField
                            label="Phone"
                            value={draftPhone}
                            onChange={(e) => setDraftPhone(e.target.value)}
                          />
                        )}
                        {memberDetails.editableFields.includes('avatarUrl') && (
                          <TextField
                            label="Avatar URL"
                            value={draftAvatarUrl}
                            onChange={(e) => setDraftAvatarUrl(e.target.value)}
                          />
                        )}
                        {memberDetails.editableFields.includes('extension') && (
                          <TextField
                            label="Extension"
                            value={draftExtension}
                            onChange={(e) => setDraftExtension(e.target.value)}
                          />
                        )}
                        {memberDetails.editableFields.includes('employeeId') && (
                          <TextField
                            label="Employee ID"
                            value={draftEmployeeId}
                            onChange={(e) => setDraftEmployeeId(e.target.value)}
                          />
                        )}
                      </StructuredForm>
                    )}
                  </div>
                )}
              </Panel>
            )}
          </div>
        </div>
      ) : (
        <TeamsWorkspacePanel
          orgId={orgId}
          userRole={userRole}
          isOffline={isOffline}
          readOnlyRestricted={readOnlyRestricted}
          people={people}
          initialSelectedTeamId={selectedTeamIdForTab}
          onSelectMemberInDirectory={(membershipId) => {
            setActiveTab('members');
            setSelectedMembershipId(membershipId);
          }}
        />
      )}

      {/* Unsaved Member Details Navigation Guard */}
      <Dialog
        open={pendingSelectMembershipId !== null}
        title="Unsaved Member Details Changes"
        onClose={() => setPendingSelectMembershipId(null)}
        footer={
          <>
            <Button variant="quiet" onClick={() => setPendingSelectMembershipId(null)}>
              Stay
            </Button>
            <Button
              variant="secondary"
              onClick={() => {
                const target = pendingSelectMembershipId;
                setPendingSelectMembershipId(null);
                setEditing(false);
                if (target === '__CLOSE__') {
                  setSelectedMembershipId(null);
                  setMemberDetails(null);
                } else if (target) {
                  setSelectedMembershipId(target);
                }
              }}
            >
              Discard changes
            </Button>
            <Button
              variant="primary"
              onClick={() => {
                const target = pendingSelectMembershipId;
                setPendingSelectMembershipId(null);
                void handleSaveProfile().then(() => {
                  if (target === '__CLOSE__') {
                    setSelectedMembershipId(null);
                  } else if (target) {
                    setSelectedMembershipId(target);
                  }
                });
              }}
            >
              Save changes
            </Button>
          </>
        }
      >
        <p style={{ margin: 0, fontSize: 'var(--cwos-text-sm)', color: 'var(--cwos-fg-secondary)' }}>
          You have unsaved edits to this Member&apos;s details. Choose whether to save, discard, or stay.
        </p>
      </Dialog>

      {/* Self Leave Organisation Impact Dialog */}
      <Dialog
        open={leaveImpact !== null}
        title={`Leave ${organisationName}?`}
        onClose={() => setLeaveImpact(null)}
        footer={
          <>
            <Button variant="quiet" onClick={() => setLeaveImpact(null)}>
              Cancel
            </Button>
            <Button
              variant="danger"
              disabled={leaving}
              onClick={() => void handleConfirmLeave()}
              data-testid="confirm-leave-org-btn"
            >
              {leaving ? 'Leaving...' : `Leave ${organisationName}`}
            </Button>
          </>
        }
      >
        {leaveImpact && (
          <div style={{ display: 'grid', gap: 8, fontSize: 'var(--cwos-text-sm)' }}>
            <p style={{ margin: 0, color: 'var(--cwos-fg-secondary)' }}>
              Leaving {organisationName} ends your Organisation membership, deactivates your Team
              assignments and Project grants, and keeps your personal account intact.
            </p>
            <ul style={{ margin: 0, paddingLeft: 18, color: 'var(--cwos-fg-secondary)' }}>
              <li>
                Active Teams removed:{' '}
                {leaveImpact.activeTeamNames.length > 0
                  ? leaveImpact.activeTeamNames.join(', ')
                  : 'None'}
              </li>
              <li>Project direct grants revoked: {leaveImpact.revokedDirectGrantCount}</li>
            </ul>
          </div>
        )}
      </Dialog>
    </section>
  );
}
