import { type FormEvent, useCallback, useEffect, useState } from 'react';
import type {
  ActiveMemberSummaryDto,
  ArchiveTeamPreviewDto,
  OrgTeamDetailsDto,
  OrgTeamSummaryDto,
  TeamMembershipImpactSummaryDto,
} from '@cwos/api-contracts';
import type { OrganisationRole } from '@cwos/domain';
import { Button } from '../components/Button.js';
import { ContextualState, Panel } from '../components/DataDisplay.js';
import { Dialog } from '../components/Overlays.js';
import { StructuredForm } from '../components/StructuredForm.js';
import { TextField } from '../components/TextField.js';
import type { PeopleTransportPort } from './types.js';

export interface TeamsWorkspacePanelProps {
  readonly orgId: string;
  readonly userRole: OrganisationRole;
  readonly isOffline: boolean;
  readonly readOnlyRestricted: boolean;
  readonly people: PeopleTransportPort;
  readonly initialSelectedTeamId?: string | null;
  readonly onSelectMemberInDirectory?: (membershipId: string) => void;
}

function formatRetainedByPath(
  path: TeamMembershipImpactSummaryDto['memberImpacts'][number]['projectDeltas'][number]['retainedByPath'],
): string {
  switch (path) {
    case 'org_role':
      return 'Retained by Owner/Admin role';
    case 'direct_grant':
      return 'Retained by direct project grant';
    case 'other_linked_team':
      return 'Retained via another linked Team';
    case 'changed_team':
      return 'Granted via this Team';
    case 'none':
      return 'Will lose all project access';
  }
}

export function TeamsWorkspacePanel({
  orgId,
  userRole,
  isOffline,
  readOnlyRestricted,
  people,
  initialSelectedTeamId,
  onSelectMemberInDirectory,
}: TeamsWorkspacePanelProps) {
  const canManage = userRole === 'owner' || userRole === 'admin';
  const canMutate = canManage && !isOffline && !readOnlyRestricted;

  const [showArchived, setShowArchived] = useState(false);
  const [search, setSearch] = useState('');
  const [teams, setTeams] = useState<readonly OrgTeamSummaryDto[]>([]);
  const [selectedTeamId, setSelectedTeamId] = useState<string | null>(initialSelectedTeamId ?? null);
  const [teamDetails, setTeamDetails] = useState<OrgTeamDetailsDto | null>(null);

  const [loadingList, setLoadingList] = useState(true);
  const [loadingDetails, setLoadingDetails] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [statusMessage, setStatusMessage] = useState<string | null>(null);

  // Create team dialog
  const [createOpen, setCreateOpen] = useState(false);
  const [newTeamName, setNewTeamName] = useState('');
  const [creating, setCreating] = useState(false);

  // Rename structured form
  const [renaming, setRenaming] = useState(false);
  const [renameDraft, setRenameDraft] = useState('');
  const [renameError, setRenameError] = useState<string | null>(null);
  const [savingRename, setSavingRename] = useState(false);

  // Add members dialog
  const [addOpen, setAddOpen] = useState(false);
  const [eligibleSearch, setEligibleSearch] = useState('');
  const [eligibleMembers, setEligibleMembers] = useState<readonly ActiveMemberSummaryDto[]>([]);
  const [selectedAddIds, setSelectedAddIds] = useState<readonly string[]>([]);
  const [loadingEligible, setLoadingEligible] = useState(false);

  // Consolidated impact preview dialog (for add or remove)
  const [impactSummary, setImpactSummary] = useState<TeamMembershipImpactSummaryDto | null>(null);
  const [pendingAddIds, setPendingAddIds] = useState<readonly string[]>([]);
  const [pendingRemoveMemberId, setPendingRemoveMemberId] = useState<string | null>(null);
  const [retainProjectIds, setRetainProjectIds] = useState<readonly string[]>([]);
  const [submittingImpact, setSubmittingImpact] = useState(false);

  // Archive preview dialog
  const [archivePreview, setArchivePreview] = useState<ArchiveTeamPreviewDto | null>(null);
  const [archiving, setArchiving] = useState(false);
  const [restoring, setRestoring] = useState(false);

  useEffect(() => {
    if (initialSelectedTeamId) {
      setSelectedTeamId(initialSelectedTeamId);
    }
  }, [initialSelectedTeamId]);

  const loadTeams = useCallback(async () => {
    setLoadingList(true);
    setErrorMessage(null);
    try {
      const rows = await people.listTeams(orgId, {
        archived: showArchived,
        ...(search.trim() ? { search: search.trim() } : {}),
      });
      setTeams(rows);
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : 'Unable to load Teams.');
    } finally {
      setLoadingList(false);
    }
  }, [orgId, people, search, showArchived]);

  const loadDetails = useCallback(
    async (teamId: string) => {
      setLoadingDetails(true);
      setErrorMessage(null);
      setRenaming(false);
      setRenameError(null);
      try {
        const detail = await people.getTeamDetails(orgId, teamId);
        setTeamDetails(detail);
        setRenameDraft(detail.name);
      } catch (err) {
        setErrorMessage(err instanceof Error ? err.message : 'Unable to load Team details.');
        setTeamDetails(null);
      } finally {
        setLoadingDetails(false);
      }
    },
    [orgId, people],
  );

  useEffect(() => {
    void loadTeams();
  }, [loadTeams]);

  useEffect(() => {
    if (selectedTeamId) {
      void loadDetails(selectedTeamId);
    } else {
      setTeamDetails(null);
    }
  }, [selectedTeamId, loadDetails]);

  const handleCreateSubmit = async (e: FormEvent) => {
    e.preventDefault();
    const trimmed = newTeamName.trim();
    if (!trimmed) {
      return;
    }
    setCreating(true);
    setErrorMessage(null);
    setStatusMessage(null);
    try {
      const created = await people.createTeam(orgId, trimmed);
      setCreateOpen(false);
      setNewTeamName('');
      setShowArchived(false);
      setStatusMessage(`Team "${created.name}" created.`);
      await loadTeams();
      setSelectedTeamId(created.teamId);
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : 'Unable to create Team.');
    } finally {
      setCreating(false);
    }
  };

  const handleSaveRename = async () => {
    if (!teamDetails) {
      return;
    }
    const trimmed = renameDraft.trim();
    if (!trimmed) {
      setRenameError('Team name is required.');
      return;
    }
    setSavingRename(true);
    setRenameError(null);
    try {
      const updated = await people.renameTeam(orgId, teamDetails.teamId, {
        name: trimmed,
        expectedRevision: teamDetails.rowRevision,
      });
      setRenaming(false);
      setStatusMessage(`Renamed Team to "${updated.name}".`);
      await Promise.all([loadTeams(), loadDetails(teamDetails.teamId)]);
    } catch (err) {
      setRenameError(err instanceof Error ? err.message : 'Unable to rename Team.');
    } finally {
      setSavingRename(false);
    }
  };

  const loadEligible = useCallback(
    async (teamId: string, q: string) => {
      setLoadingEligible(true);
      try {
        const list = await people.listEligibleTeamMembers(orgId, teamId, q.trim() || undefined);
        setEligibleMembers(list);
      } catch (err) {
        setErrorMessage(err instanceof Error ? err.message : 'Unable to list eligible members.');
      } finally {
        setLoadingEligible(false);
      }
    },
    [orgId, people],
  );

  const handleOpenAddMembers = () => {
    if (!teamDetails) {
      return;
    }
    setSelectedAddIds([]);
    setEligibleSearch('');
    setAddOpen(true);
    void loadEligible(teamDetails.teamId, '');
  };

  const toggleAddSelection = (membershipId: string) => {
    setSelectedAddIds((prev) =>
      prev.includes(membershipId) ? prev.filter((id) => id !== membershipId) : [...prev, membershipId],
    );
  };

  const handleReviewAddMembers = async () => {
    if (!teamDetails || selectedAddIds.length === 0) {
      return;
    }
    setSubmittingImpact(true);
    setErrorMessage(null);
    try {
      const preview = await people.previewTeamImpact(orgId, teamDetails.teamId, {
        operation: 'add_members',
        membershipIds: [...selectedAddIds],
      });
      setAddOpen(false);
      if (preview.requiresMaterialImpactConfirmation) {
        setPendingAddIds(selectedAddIds);
        setPendingRemoveMemberId(null);
        setRetainProjectIds([]);
        setImpactSummary(preview);
      } else {
        await people.addTeamMembers(orgId, teamDetails.teamId, selectedAddIds);
        const count = selectedAddIds.length;
        setSelectedAddIds([]);
        setStatusMessage(`Added ${count} member(s) to ${teamDetails.name}.`);
        await Promise.all([loadTeams(), loadDetails(teamDetails.teamId)]);
      }
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : 'Unable to add members to Team.');
    } finally {
      setSubmittingImpact(false);
    }
  };

  const handleOpenRemoveMember = async (membershipId: string) => {
    if (!teamDetails) {
      return;
    }
    setSubmittingImpact(true);
    setErrorMessage(null);
    try {
      const preview = await people.previewTeamImpact(orgId, teamDetails.teamId, {
        operation: 'remove_member',
        membershipIds: [membershipId],
      });
      setPendingRemoveMemberId(membershipId);
      setPendingAddIds([]);
      setRetainProjectIds([]);
      setImpactSummary(preview);
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : 'Unable to preview removal impact.');
    } finally {
      setSubmittingImpact(false);
    }
  };

  const handleConfirmImpact = async () => {
    if (!teamDetails || !impactSummary) {
      return;
    }
    setSubmittingImpact(true);
    setErrorMessage(null);
    try {
      if (impactSummary.operation === 'add_members' && pendingAddIds.length > 0) {
        await people.addTeamMembers(orgId, teamDetails.teamId, pendingAddIds);
        setStatusMessage(`Added ${pendingAddIds.length} member(s) to ${teamDetails.name}.`);
      } else if (impactSummary.operation === 'remove_member' && pendingRemoveMemberId) {
        await people.removeTeamMember(orgId, teamDetails.teamId, {
          membershipId: pendingRemoveMemberId,
          confirm: true,
          retainOnProjectIds: [...retainProjectIds],
        });
        setStatusMessage(`Updated Team membership for ${teamDetails.name}.`);
      }
      setImpactSummary(null);
      setPendingAddIds([]);
      setPendingRemoveMemberId(null);
      setRetainProjectIds([]);
      await Promise.all([loadTeams(), loadDetails(teamDetails.teamId)]);
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : 'Unable to apply Team membership update.');
    } finally {
      setSubmittingImpact(false);
    }
  };

  const handleOpenArchive = async () => {
    if (!teamDetails) {
      return;
    }
    setErrorMessage(null);
    try {
      const preview = await people.previewArchiveTeam(orgId, teamDetails.teamId);
      setArchivePreview(preview);
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : 'Unable to load archive impact.');
    }
  };

  const handleConfirmArchive = async () => {
    if (!archivePreview) {
      return;
    }
    setArchiving(true);
    setErrorMessage(null);
    try {
      const updated = await people.archiveTeam(orgId, archivePreview.teamId);
      setArchivePreview(null);
      setStatusMessage(`Archived Team "${updated.name}".`);
      await Promise.all([loadTeams(), loadDetails(updated.teamId)]);
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : 'Unable to archive Team.');
    } finally {
      setArchiving(false);
    }
  };

  const handleRestore = async () => {
    if (!teamDetails) {
      return;
    }
    setRestoring(true);
    setErrorMessage(null);
    try {
      const restored = await people.restoreTeam(orgId, teamDetails.teamId);
      setShowArchived(false);
      setStatusMessage(
        `Restored Team "${restored.name}". Active Org members were revalidated; former Project links and assignments were not automatically restored.`,
      );
      await Promise.all([loadTeams(), loadDetails(restored.teamId)]);
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : 'Unable to restore Team.');
    } finally {
      setRestoring(false);
    }
  };

  return (
    <div style={{ display: 'grid', gap: 'var(--cwos-space-4)' }} data-testid="teams-workspace">
      <div
        style={{
          display: 'flex',
          flexWrap: 'wrap',
          alignItems: 'center',
          justifyContent: 'space-between',
          gap: 12,
        }}
      >
        <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 10, flex: '1 1 320px' }}>
          <input
            aria-label="Search teams"
            type="search"
            placeholder="Search teams by name..."
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            style={{
              height: 34,
              padding: '0 10px',
              minWidth: 220,
              borderRadius: 'var(--cwos-radius-md)',
              border: '1px solid var(--cwos-border-strong)',
              background: 'var(--cwos-bg-canvas)',
              color: 'var(--cwos-fg-primary)',
            }}
          />
          <Button
            size="sm"
            variant={!showArchived ? 'secondary' : 'quiet'}
            onClick={() => {
              setShowArchived(false);
              setSelectedTeamId(null);
            }}
          >
            Active Teams
          </Button>
          <Button
            size="sm"
            variant={showArchived ? 'secondary' : 'quiet'}
            onClick={() => {
              setShowArchived(true);
              setSelectedTeamId(null);
            }}
          >
            Archived Teams
          </Button>
        </div>

        {canManage && (
          <Button
            variant="primary"
            size="sm"
            disabled={!canMutate}
            onClick={() => {
              setNewTeamName('');
              setCreateOpen(true);
            }}
            data-testid="new-team-btn"
          >
            + New Team
          </Button>
        )}
      </div>

      {errorMessage && <ContextualState tone="danger" title="Team error" description={errorMessage} />}
      {statusMessage && <ContextualState tone="info" title="Team updated" description={statusMessage} />}

      <div
        style={{
          display: 'grid',
          gridTemplateColumns: selectedTeamId ? 'minmax(260px, 1fr) minmax(320px, 1.3fr)' : '1fr',
          gap: 'var(--cwos-space-4)',
          alignItems: 'start',
        }}
      >
        <div style={{ display: 'grid', gap: 8 }}>
          {loadingList ? (
            <p style={{ margin: 0, color: 'var(--cwos-fg-muted)', fontSize: 'var(--cwos-text-sm)' }}>
              Loading Teams...
            </p>
          ) : teams.length === 0 ? (
            <ContextualState
              title={showArchived ? 'No archived Teams' : 'No Organisation Teams yet'}
              description={
                showArchived
                  ? 'Archived Teams appear here and can be restored without auto-reactivating old Project links.'
                  : canManage
                    ? 'Create an Organisation Team with + New Team to group active Members.'
                    : 'Teams created by your Organisation Owners or Admins will appear here.'
              }
            />
          ) : (
            teams.map((team) => {
              const selected = team.teamId === selectedTeamId;
              return (
                <button
                  key={team.teamId}
                  type="button"
                  onClick={() => setSelectedTeamId(team.teamId)}
                  data-testid={`team-row-${team.teamId}`}
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    gap: 12,
                    padding: '12px 14px',
                    borderRadius: 'var(--cwos-radius-md)',
                    border: selected
                      ? '1px solid var(--cwos-accent)'
                      : '1px solid var(--cwos-border-subtle)',
                    background: selected ? 'var(--cwos-accent-soft)' : 'var(--cwos-bg-elevated)',
                    textAlign: 'left',
                    cursor: 'pointer',
                  }}
                >
                  <div style={{ display: 'grid', gap: 2 }}>
                    <strong style={{ color: 'var(--cwos-fg-primary)', fontSize: 'var(--cwos-text-md)' }}>
                      {team.name}
                    </strong>
                    <span style={{ fontSize: 'var(--cwos-text-xs)', color: 'var(--cwos-fg-muted)' }}>
                      {team.activeMemberCount} active{' '}
                      {team.activeMemberCount === 1 ? 'member' : 'members'}
                      {team.archivedAtIso ? ' · Archived' : ''}
                    </span>
                  </div>
                </button>
              );
            })
          )}
        </div>

        {selectedTeamId && (
          <Panel
            title={teamDetails?.name ?? 'Team Details'}
            onClose={() => {
              setSelectedTeamId(null);
              setTeamDetails(null);
            }}
          >
            {loadingDetails ? (
              <p style={{ margin: 0, color: 'var(--cwos-fg-muted)', fontSize: 'var(--cwos-text-sm)' }}>
                Loading Team details...
              </p>
            ) : !teamDetails ? (
              <ContextualState
                tone="warning"
                title="Team unavailable"
                description="This Team could not be loaded."
              />
            ) : (
              <div style={{ display: 'grid', gap: 'var(--cwos-space-4)' }} data-testid="team-details-panel">
                <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, alignItems: 'center' }}>
                  {teamDetails.archivedAtIso ? (
                    <>
                      <span
                        style={{
                          padding: '2px 8px',
                          borderRadius: 'var(--cwos-radius-pill)',
                          background: 'var(--cwos-status-warn-bg)',
                          color: 'var(--cwos-status-warn-fg)',
                          fontSize: 'var(--cwos-text-xs)',
                          fontWeight: 600,
                        }}
                      >
                        Archived
                      </span>
                      {canManage && (
                        <Button
                          size="sm"
                          variant="primary"
                          disabled={!canMutate || restoring}
                          onClick={() => void handleRestore()}
                          data-testid="restore-team-btn"
                        >
                          {restoring ? 'Restoring...' : 'Restore Team'}
                        </Button>
                      )}
                    </>
                  ) : (
                    canManage && (
                      <>
                        {!renaming && (
                          <Button
                            size="sm"
                            variant="secondary"
                            disabled={!canMutate}
                            onClick={() => {
                              setRenameDraft(teamDetails.name);
                              setRenameError(null);
                              setRenaming(true);
                            }}
                            data-testid="rename-team-btn"
                          >
                            Rename Team
                          </Button>
                        )}
                        <Button
                          size="sm"
                          variant="primary"
                          disabled={!canMutate}
                          onClick={handleOpenAddMembers}
                          data-testid="add-team-members-btn"
                        >
                          + Add Members
                        </Button>
                        <Button
                          size="sm"
                          variant="danger"
                          disabled={!canMutate}
                          onClick={() => void handleOpenArchive()}
                          data-testid="archive-team-btn"
                        >
                          Archive Team
                        </Button>
                      </>
                    )
                  )}
                </div>

                {renaming && !teamDetails.archivedAtIso && (
                  <StructuredForm
                    title="Rename Team"
                    isDirty={renameDraft.trim() !== teamDetails.name}
                    isSubmitting={savingRename}
                    canSave={Boolean(renameDraft.trim())}
                    onSave={handleSaveRename}
                    onCancel={() => {
                      setRenameDraft(teamDetails.name);
                      setRenameError(null);
                      setRenaming(false);
                    }}
                    errorMessage={renameError}
                  >
                    <TextField
                      label="Team Name"
                      value={renameDraft}
                      onChange={(e) => setRenameDraft(e.target.value)}
                      required
                    />
                  </StructuredForm>
                )}

                <div style={{ display: 'grid', gap: 8 }}>
                  <h3 style={{ margin: 0, fontSize: 'var(--cwos-text-sm)', color: 'var(--cwos-fg-primary)' }}>
                    Members ({teamDetails.members.length})
                  </h3>
                  {teamDetails.members.length === 0 ? (
                    <p style={{ margin: 0, fontSize: 'var(--cwos-text-xs)', color: 'var(--cwos-fg-muted)' }}>
                      No active members assigned to this Team yet.
                    </p>
                  ) : (
                    <ul style={{ listStyle: 'none', margin: 0, padding: 0, display: 'grid', gap: 6 }}>
                      {teamDetails.members.map((member) => (
                        <li
                          key={member.membershipId}
                          style={{
                            display: 'flex',
                            alignItems: 'center',
                            justifyContent: 'space-between',
                            gap: 8,
                            padding: '8px 10px',
                            borderRadius: 'var(--cwos-radius-sm)',
                            background: 'var(--cwos-bg-subtle)',
                          }}
                        >
                          <div style={{ display: 'grid', gap: 2 }}>
                            {onSelectMemberInDirectory ? (
                              <button
                                type="button"
                                onClick={() => onSelectMemberInDirectory(member.membershipId)}
                                style={{
                                  border: 'none',
                                  background: 'transparent',
                                  padding: 0,
                                  textAlign: 'left',
                                  fontWeight: 600,
                                  color: 'var(--cwos-fg-primary)',
                                  cursor: 'pointer',
                                  fontSize: 'var(--cwos-text-sm)',
                                }}
                              >
                                {member.resolvedDisplayName}
                              </button>
                            ) : (
                              <strong style={{ fontSize: 'var(--cwos-text-sm)' }}>
                                {member.resolvedDisplayName}
                              </strong>
                            )}
                            {member.designation && (
                              <span style={{ fontSize: 'var(--cwos-text-xs)', color: 'var(--cwos-fg-muted)' }}>
                                {member.designation}
                              </span>
                            )}
                          </div>
                          {canManage && !teamDetails.archivedAtIso && (
                            <Button
                              size="sm"
                              variant="quiet"
                              disabled={!canMutate || submittingImpact}
                              onClick={() => void handleOpenRemoveMember(member.membershipId)}
                              data-testid={`remove-team-member-${member.membershipId}`}
                            >
                              Remove
                            </Button>
                          )}
                        </li>
                      ))}
                    </ul>
                  )}
                </div>

                <div style={{ display: 'grid', gap: 8 }}>
                  <h3 style={{ margin: 0, fontSize: 'var(--cwos-text-sm)', color: 'var(--cwos-fg-primary)' }}>
                    Linked Projects ({teamDetails.linkedProjects.length})
                  </h3>
                  {teamDetails.linkedProjects.length === 0 ? (
                    <p style={{ margin: 0, fontSize: 'var(--cwos-text-xs)', color: 'var(--cwos-fg-muted)' }}>
                      No accessible Projects linked to this Team.
                    </p>
                  ) : (
                    <ul style={{ listStyle: 'none', margin: 0, padding: 0, display: 'grid', gap: 6 }}>
                      {teamDetails.linkedProjects.map((project) => (
                        <li
                          key={project.projectId}
                          style={{
                            display: 'flex',
                            alignItems: 'center',
                            justifyContent: 'space-between',
                            padding: '8px 10px',
                            borderRadius: 'var(--cwos-radius-sm)',
                            border: '1px solid var(--cwos-border-subtle)',
                            fontSize: 'var(--cwos-text-sm)',
                          }}
                        >
                          <span>{project.name}</span>
                          <span style={{ fontSize: 'var(--cwos-text-xs)', color: 'var(--cwos-fg-muted)' }}>
                            {project.linkLevel === 'edit' ? 'Edit access' : 'View access'}
                          </span>
                        </li>
                      ))}
                    </ul>
                  )}
                </div>
              </div>
            )}
          </Panel>
        )}
      </div>

      {/* Create Team Dialog (Name only) */}
      <Dialog
        open={createOpen}
        title="New Organisation Team"
        onClose={() => setCreateOpen(false)}
        footer={
          <>
            <Button variant="quiet" onClick={() => setCreateOpen(false)}>
              Cancel
            </Button>
            <Button
              type="submit"
              form="create-team-form"
              variant="primary"
              disabled={creating || !newTeamName.trim()}
              data-testid="confirm-create-team-btn"
            >
              {creating ? 'Creating...' : 'Create Team'}
            </Button>
          </>
        }
      >
        <form id="create-team-form" onSubmit={(e) => void handleCreateSubmit(e)}>
          <TextField
            label="Team Name"
            placeholder="e.g., Post Production or Compositing"
            hint="Only a Team name is required. Members can be added anytime."
            value={newTeamName}
            onChange={(e) => setNewTeamName(e.target.value)}
            required
          />
        </form>
      </Dialog>

      {/* Searchable Multi-Select Add Members Dialog */}
      <Dialog
        open={addOpen}
        title={teamDetails ? `Add Members to ${teamDetails.name}` : 'Add Members'}
        onClose={() => setAddOpen(false)}
        footer={
          <>
            <Button variant="quiet" onClick={() => setAddOpen(false)}>
              Cancel
            </Button>
            <Button
              variant="primary"
              disabled={selectedAddIds.length === 0 || submittingImpact}
              onClick={() => void handleReviewAddMembers()}
              data-testid="submit-add-team-members-btn"
            >
              {submittingImpact ? 'Checking...' : `Add Selected (${selectedAddIds.length})`}
            </Button>
          </>
        }
      >
        <div style={{ display: 'grid', gap: 10 }}>
          <TextField
            label="Filter active Organisation members"
            placeholder="Search by name or designation..."
            value={eligibleSearch}
            onChange={(e) => {
              const next = e.target.value;
              setEligibleSearch(next);
              if (teamDetails) {
                void loadEligible(teamDetails.teamId, next);
              }
            }}
          />
          {loadingEligible ? (
            <p style={{ margin: 0, fontSize: 'var(--cwos-text-xs)', color: 'var(--cwos-fg-muted)' }}>
              Searching active members...
            </p>
          ) : eligibleMembers.length === 0 ? (
            <p style={{ margin: 0, fontSize: 'var(--cwos-text-xs)', color: 'var(--cwos-fg-muted)' }}>
              No additional active Organisation members match your filter.
            </p>
          ) : (
            <div style={{ display: 'grid', gap: 6, maxHeight: 240, overflowY: 'auto' }}>
              {eligibleMembers.map((m) => (
                <label
                  key={m.membershipId}
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    gap: 8,
                    padding: '6px 8px',
                    borderRadius: 'var(--cwos-radius-sm)',
                    background: 'var(--cwos-bg-subtle)',
                    cursor: 'pointer',
                    fontSize: 'var(--cwos-text-sm)',
                  }}
                >
                  <input
                    type="checkbox"
                    checked={selectedAddIds.includes(m.membershipId)}
                    onChange={() => toggleAddSelection(m.membershipId)}
                  />
                  <span>
                    <strong>{m.resolvedDisplayName}</strong>
                    {m.designation ? ` · ${m.designation}` : ''}
                  </span>
                </label>
              ))}
            </div>
          )}
        </div>
      </Dialog>

      {/* Consolidated Team Membership Impact Confirmation Dialog */}
      <Dialog
        open={impactSummary !== null}
        title={
          impactSummary?.operation === 'add_members'
            ? `Review Project Access Changes for ${impactSummary.teamName}`
            : `Remove Member from ${impactSummary?.teamName ?? 'Team'}?`
        }
        onClose={() => setImpactSummary(null)}
        footer={
          <>
            <Button variant="quiet" onClick={() => setImpactSummary(null)}>
              Cancel
            </Button>
            <Button
              variant={impactSummary?.operation === 'remove_member' ? 'danger' : 'primary'}
              disabled={submittingImpact}
              onClick={() => void handleConfirmImpact()}
              data-testid="confirm-team-impact-btn"
            >
              {submittingImpact
                ? 'Applying...'
                : impactSummary?.operation === 'remove_member'
                  ? 'Confirm Removal'
                  : 'Confirm Add'}
            </Button>
          </>
        }
      >
        {impactSummary && (
          <div style={{ display: 'grid', gap: 12, fontSize: 'var(--cwos-text-sm)' }}>
            {impactSummary.memberImpacts.map((mi) => (
              <div
                key={mi.membershipId}
                style={{
                  padding: 10,
                  borderRadius: 'var(--cwos-radius-sm)',
                  border: '1px solid var(--cwos-border-subtle)',
                  display: 'grid',
                  gap: 8,
                }}
              >
                <strong>{mi.displayName}</strong>
                {mi.projectDeltas.length === 0 ? (
                  <p style={{ margin: 0, fontSize: 'var(--cwos-text-xs)', color: 'var(--cwos-fg-muted)' }}>
                    No linked Project access changes.
                  </p>
                ) : (
                  <ul style={{ margin: 0, paddingLeft: 18, display: 'grid', gap: 6 }}>
                    {mi.projectDeltas.map((delta) => (
                      <li key={delta.projectId} style={{ display: 'grid', gap: 4 }}>
                        <span>
                          <strong>{delta.projectName}</strong>:{' '}
                          {(delta.beforeLevel ?? 'none').toUpperCase()} &rarr;{' '}
                          {(delta.afterLevel ?? 'none').toUpperCase()} (
                          {formatRetainedByPath(delta.retainedByPath)})
                        </span>
                        {impactSummary.operation === 'remove_member' &&
                          delta.losesAllAccess &&
                          delta.actorCanRetainIndividually && (
                            <label
                              style={{
                                display: 'flex',
                                alignItems: 'center',
                                gap: 6,
                                fontSize: 'var(--cwos-text-xs)',
                                color: 'var(--cwos-fg-secondary)',
                              }}
                            >
                              <input
                                type="checkbox"
                                checked={retainProjectIds.includes(delta.projectId)}
                                onChange={(e) => {
                                  const checked = e.target.checked;
                                  setRetainProjectIds((prev) =>
                                    checked
                                      ? [...prev, delta.projectId]
                                      : prev.filter((id) => id !== delta.projectId),
                                  );
                                }}
                                data-testid={`retain-project-${delta.projectId}`}
                              />
                              Retain individual {(delta.beforeLevel ?? 'view').toUpperCase()} access on{' '}
                              {delta.projectName}
                            </label>
                          )}
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            ))}
          </div>
        )}
      </Dialog>

      {/* Archive Team Impact Dialog */}
      <Dialog
        open={archivePreview !== null}
        title={archivePreview ? `Archive "${archivePreview.teamName}"?` : 'Archive Team?'}
        onClose={() => setArchivePreview(null)}
        footer={
          <>
            <Button variant="quiet" onClick={() => setArchivePreview(null)}>
              Cancel
            </Button>
            <Button
              variant="danger"
              disabled={archiving}
              onClick={() => void handleConfirmArchive()}
              data-testid="confirm-archive-team-btn"
            >
              {archiving ? 'Archiving...' : 'Archive Team'}
            </Button>
          </>
        }
      >
        {archivePreview && (
          <div style={{ display: 'grid', gap: 8, fontSize: 'var(--cwos-text-sm)' }}>
            <p style={{ margin: 0, color: 'var(--cwos-fg-secondary)' }}>
              Archiving disables Project links for this Team immediately. Restoring later will never
              auto-reactivate old Project links or assignments.
            </p>
            <ul style={{ margin: 0, paddingLeft: 18, color: 'var(--cwos-fg-secondary)' }}>
              <li>Active members in Team: {archivePreview.activeMemberCount}</li>
              <li>Linked Projects affected: {archivePreview.linkedProjectCount}</li>
            </ul>
          </div>
        )}
      </Dialog>
    </div>
  );
}
