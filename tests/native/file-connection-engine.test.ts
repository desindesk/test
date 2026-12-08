import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  capturePhysicalIdentity,
  comparePhysicalIdentity,
  executeSafeCopy,
  executeSafeMove,
  extractSourceIndexMetadata,
  reconcileDirectoryState,
  scanDirectoryBounded,
} from '@cwos/desktop/utility';
import { FileOperationCoordinator } from '../../apps/desktop/main/operations/coordinator.js';
import { MainSourceRegistry } from '../../apps/desktop/main/source-registry/registry.js';

describe('File Connection Engine Native Validation Harness (FILE-NAS-01 / AI-DATA-01)', () => {
  const tempDirs: string[] = [];

  function makeTempFixture(): string {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'cwos-file-engine-'));
    tempDirs.push(dir);
    return dir;
  }

  afterEach(() => {
    for (const d of tempDirs.splice(0)) {
      rmSync(d, { recursive: true, force: true });
    }
  });

  it('scans nested directories within bounds and identifies temp artefacts', async () => {
    const root = makeTempFixture();
    mkdirSync(path.join(root, '01 Drawings'));
    writeFileSync(path.join(root, '01 Drawings', 'Plan.dwg'), 'DWG-BINARY-FIXTURE');
    writeFileSync(path.join(root, '01 Drawings', '~$Plan.dwg'), 'TEMP-LOCK');

    const scan = await scanDirectoryBounded({ rootPath: root });
    expect(scan.status).toBe('completed');
    expect(scan.folderCount).toBe(1);
    expect(scan.fileCount).toBe(2);
    const tempEntry = scan.entries.find((e) => e.name === '~$Plan.dwg');
    expect(tempEntry?.isHiddenTempArtefact).toBe(true);
  });

  it('tracks verified physical rename by volume+inode+header and refuses filename-only replacement', async () => {
    const root = makeTempFixture();
    const originalPath = path.join(root, 'Concept_v1.md');
    writeFileSync(originalPath, 'Architectural concept brief v1');

    const beforeScan = await scanDirectoryBounded({ rootPath: root });
    const movedPath = path.join(root, 'Concept_Renamed.md');
    renameSync(originalPath, movedPath);

    const report = await reconcileDirectoryState(root, beforeScan.entries);
    expect(report.verifiedMovedOrRenamed).toHaveLength(1);
    expect(report.verifiedMovedOrRenamed[0]?.currentEntry.name).toBe('Concept_Renamed.md');

    // Different file created with same name -> ambiguous, NEVER guessed as same identity
    const otherPath = path.join(root, 'Concept_v1.md');
    writeFileSync(otherPath, 'Completely different file');
    const origEv = beforeScan.entries[0]!.evidence;
    const fakeEv = await capturePhysicalIdentity(otherPath, 'Concept_v1.md');
    expect(comparePhysicalIdentity(origEv, fakeEv).confidence).toBe('ambiguous');
  });

  it('enforces Keep Both collision policy and prevents destructive source delete on verification failure', async () => {
    const root = makeTempFixture();
    const srcDir = path.join(root, 'src');
    const dstDir = path.join(root, 'dst');
    mkdirSync(srcDir);
    mkdirSync(dstDir);

    const srcFile = path.join(srcDir, 'Elevation.pdf');
    writeFileSync(srcFile, 'PDF-CONTENT-A');
    writeFileSync(path.join(dstDir, 'Elevation.pdf'), 'EXISTING-DEST-PDF');

    const copyRes = await executeSafeCopy({
      sourcePath: srcFile,
      destinationDir: dstDir,
      collisionPolicy: 'keep_both',
    });
    expect(copyRes.state).toBe('confirmed');
    expect(copyRes.collisionOutcome).toBe('kept_both');
    expect(path.basename(copyRes.destinationPath!)).toBe('Elevation (Copy).pdf');

    // Simulated verification failure during move must NOT delete source!
    const moveRes = await executeSafeMove({
      sourcePath: srcFile,
      destinationDir: dstDir,
      collisionPolicy: 'keep_both',
      sourceDeleteAuthorised: true,
      simulateVerificationFailure: true,
    });
    expect(moveRes.state).toBe('partial_requires_review');
    expect(existsSync(srcFile)).toBe(true);
  });

  it('enforces Project View / Full Access permission boundaries on physical file operations', async () => {
    const root = makeTempFixture();
    const filePath = path.join(root, 'Permit.pdf');
    writeFileSync(filePath, 'PERMIT-BYTES');

    const registry = new MainSourceRegistry();
    const cap = await registry.registerSelectionCapability({
      accountId: 'acc-1',
      orgId: 'org-1',
      sectionKind: 'project_documents',
      resolvedPath: filePath,
    });
    const conn = await registry.connectSelection({
      selectionId: cap.selectionId,
      accountId: 'acc-1',
      orgId: 'org-1',
      contextId: 'proj-1',
      sectionKind: 'project_documents',
    });

    const coordinator = new FileOperationCoordinator(registry);

    // Project View cannot prepare copy/move/delete
    await expect(
      coordinator.prepare({
        accountId: 'acc-1',
        projectAccessLevel: 'view',
        isOrgRestricted: false,
        input: {
          sourceIdentityId: conn.physicalSourceIdentityId,
          destinationContainerId: null,
          operation: 'copy',
          collisionPolicy: 'keep_both',
        },
      }),
    ).rejects.toThrow(/read-only/i);

    // Project Edit cannot delete_from_storage
    await expect(
      coordinator.prepare({
        accountId: 'acc-1',
        projectAccessLevel: 'edit',
        isOrgRestricted: false,
        input: {
          sourceIdentityId: conn.physicalSourceIdentityId,
          destinationContainerId: null,
          operation: 'delete_from_storage',
          collisionPolicy: 'keep_both',
        },
      }),
    ).rejects.toThrow(/Full Access/i);

    // Project Full Access can prepare & execute Delete from Storage with confirmation
    const prepared = await coordinator.prepare({
      accountId: 'acc-1',
      projectAccessLevel: 'full',
      isOrgRestricted: false,
      input: {
        sourceIdentityId: conn.physicalSourceIdentityId,
        destinationContainerId: null,
        operation: 'delete_from_storage',
        collisionPolicy: 'keep_both',
      },
    });
    const execRes = await coordinator.execute({
      accountId: 'acc-1',
      resolveProjectAccess: async () => 'full',
      input: {
        preparedActionId: prepared.preparedActionId,
        confirmationId: prepared.confirmationId,
      },
    });
    expect(execRes.state).toBe('confirmed');
    expect(existsSync(filePath)).toBe(false);
  });

  it('keeps NAS indexing metadata-only by default unless explicit content consent is granted (AI-DATA-01)', async () => {
    const root = makeTempFixture();
    const notesPath = path.join(root, 'ClientNotes.md');
    writeFileSync(notesPath, 'Secret Studio Budget Constraints');

    const defaultNas = await extractSourceIndexMetadata({
      filePath: notesPath,
      providerKind: 'nas_smb',
      explicitContentConsentGranted: false,
    });
    expect(defaultNas.metadataOnly).toBe(true);
    expect(defaultNas.extractedTextPreview).toBeNull();
    expect(defaultNas.cloudProcessingPermitted).toBe(false);

    const consentedNas = await extractSourceIndexMetadata({
      filePath: notesPath,
      providerKind: 'nas_smb',
      explicitContentConsentGranted: true,
    });
    expect(consentedNas.metadataOnly).toBe(false);
    expect(consentedNas.extractedTextPreview).toContain('Secret Studio Budget Constraints');

    // CAD binary remains unsupported for text regardless
    const dwgPath = path.join(root, 'Site.dwg');
    writeFileSync(dwgPath, 'AC1032');
    const dwgRes = await extractSourceIndexMetadata({
      filePath: dwgPath,
      providerKind: 'nas_smb',
      explicitContentConsentGranted: true,
    });
    expect(dwgRes.inferredApplication).toBe('AutoCAD');
    expect(dwgRes.coverageStatus).toBe('unsupported_binary');
    expect(readFileSync(dwgPath, 'utf8')).toBe('AC1032');
  });
});
