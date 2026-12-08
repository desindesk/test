import { randomUUID } from 'node:crypto';
import { deflateRawSync } from 'node:zlib';
import {
  Body,
  Controller,
  Get,
  Inject,
  Injectable,
  Module,
  Param,
  Post,
  Res,
  StreamableFile,
  UseGuards,
} from '@nestjs/common';
import type { Response } from 'express';
import { DomainError } from '@cwos/domain';
import {
  PrepareExportRequestSchema,
  type PrepareExportRequest,
} from '@cwos/api-contracts';
import { PostgresDatabase } from '@cwos/database';
import { AuthCtx, type AuthenticatedRequestContext, SessionAuthGuard } from '../../common/auth-context.js';
import { ZodValidationPipe } from '../../common/zod-validation.pipe.js';
import { AuthorizationService } from '../policy-engine/authorization.service.js';
import { AuditJobsService } from '../audit-jobs/audit-jobs.module.js';

export interface ExportManifest {
  readonly exportVersion: number;
  readonly scope: 'project' | 'organisation' | 'personal';
  readonly principalAccountId: string;
  readonly createdAtIso: string;
  readonly excludedPhysicalBinaries: true;
  readonly partialOrCompleteStatus: 'complete' | 'partial_with_omissions';
  readonly omissions: readonly { readonly reason: string; readonly count: number }[];
}

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[n] = c >>> 0;
  }
  return table;
})();

function computeCrc32(buf: Buffer): number {
  let crc = 0xffffffff;
  for (const byte of buf) {
    crc = CRC32_TABLE[(crc ^ byte) & 0xff]! ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

/**
 * Pure Node ZIP writer producing valid PKZIP archives (DEFLATE compression, CRC-32 verified).
 */
export function buildZipArchive(
  entries: readonly { readonly name: string; readonly content: Buffer }[],
): Buffer {
  const localParts: Buffer[] = [];
  const centralParts: Buffer[] = [];
  let offset = 0;

  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.name, 'utf8');
    const crc = computeCrc32(entry.content);
    const compressed = deflateRawSync(entry.content);

    const localHeader = Buffer.alloc(30 + nameBuf.length);
    localHeader.writeUInt32LE(0x04034b50, 0);
    localHeader.writeUInt16LE(20, 4);
    localHeader.writeUInt16LE(0, 6);
    localHeader.writeUInt16LE(8, 8); // deflate
    localHeader.writeUInt16LE(0, 10);
    localHeader.writeUInt16LE(0, 12);
    localHeader.writeUInt32LE(crc, 14);
    localHeader.writeUInt32LE(compressed.length, 18);
    localHeader.writeUInt32LE(entry.content.length, 22);
    localHeader.writeUInt16LE(nameBuf.length, 26);
    localHeader.writeUInt16LE(0, 28);
    nameBuf.copy(localHeader, 30);

    localParts.push(localHeader, compressed);

    const centralHeader = Buffer.alloc(46 + nameBuf.length);
    centralHeader.writeUInt32LE(0x02014b50, 0);
    centralHeader.writeUInt16LE(20, 4);
    centralHeader.writeUInt16LE(20, 6);
    centralHeader.writeUInt16LE(0, 8);
    centralHeader.writeUInt16LE(8, 10); // deflate
    centralHeader.writeUInt16LE(0, 12);
    centralHeader.writeUInt16LE(0, 14);
    centralHeader.writeUInt32LE(crc, 16);
    centralHeader.writeUInt32LE(compressed.length, 20);
    centralHeader.writeUInt32LE(entry.content.length, 24);
    centralHeader.writeUInt16LE(nameBuf.length, 28);
    centralHeader.writeUInt16LE(0, 30);
    centralHeader.writeUInt16LE(0, 32);
    centralHeader.writeUInt16LE(0, 34);
    centralHeader.writeUInt16LE(0, 36);
    centralHeader.writeUInt32LE(0, 38);
    centralHeader.writeUInt32LE(offset, 42);
    nameBuf.copy(centralHeader, 46);

    centralParts.push(centralHeader);
    offset += localHeader.length + compressed.length;
  }

  const centralDirSize = centralParts.reduce((acc, b) => acc + b.length, 0);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralDirSize, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localParts, ...centralParts, eocd]);
}

function escapeCsvCell(value: unknown): string {
  const s = value === null || value === undefined ? '' : String(value);
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

@Injectable()
export class ExportLifecycleService {
  constructor(
    @Inject(PostgresDatabase) private readonly db: PostgresDatabase,
    @Inject(AuthorizationService) private readonly authz: AuthorizationService,
    @Inject(AuditJobsService) private readonly auditJobs: AuditJobsService,
  ) {}

  public async prepareExport(params: {
    readonly accountId: string;
    readonly input: PrepareExportRequest;
  }): Promise<{ readonly exportId: string; readonly manifest: ExportManifest }> {
    return this.authz.withAuthorisedTx(params.accountId, async ({ client, actor, org }) => {
      if (org.lifecycle === 'deleted') {
        throw new DomainError('FORBIDDEN', 'Organisation no longer accessible.', 403);
      }

      if (params.input.scope === 'organisation' && actor.role !== 'admin' && actor.role !== 'owner') {
        throw new DomainError(
          'FORBIDDEN',
          'Only Organisation Admin or Owner may prepare an Organisation export.',
          403,
        );
      }

      if (params.input.scope === 'project') {
        if (!params.input.projectId) {
          throw new DomainError('VALIDATION_ERROR', 'projectId is required for project export.', 400);
        }
        await this.authz.requireProjectActionInTx(
          client,
          actor,
          org,
          params.input.projectId,
          'export_project_data',
        );
      }

      const omissions: { readonly reason: string; readonly count: number }[] = [];
      if (params.input.scope === 'organisation') {
        const privRes = await client.query<{ cnt: string }>(
          `SELECT count(*)::text AS cnt
             FROM personal_board_drafts
            WHERE org_id = $1 AND owner_account_id <> $2`,
          [org.orgId, actor.accountId],
        );
        const otherPrivateCount = Number(privRes.rows[0]?.cnt ?? 0);
        if (otherPrivateCount > 0) {
          omissions.push({
            reason: 'OTHER_MEMBERS_ACCOUNT_PRIVATE_RECORDS_EXCLUDED',
            count: otherPrivateCount,
          });
        }
      }

      const exportId = randomUUID();
      const manifest: ExportManifest = {
        exportVersion: 1,
        scope: params.input.scope,
        principalAccountId: actor.accountId,
        createdAtIso: new Date().toISOString(),
        excludedPhysicalBinaries: true,
        partialOrCompleteStatus: omissions.length > 0 ? 'partial_with_omissions' : 'complete',
        omissions,
      };

      await client.query(
        `INSERT INTO export_jobs (
           id, org_id, requested_by_account_id, scope, target_project_id, status, omissions, manifest
         ) VALUES ($1, $2, $3, $4, $5, 'prepared', $6::jsonb, $7::jsonb)`,
        [
          exportId,
          org.orgId,
          actor.accountId,
          params.input.scope,
          params.input.projectId,
          JSON.stringify(omissions),
          JSON.stringify(manifest),
        ],
      );

      await this.auditJobs.recordAuditInTx(client, {
        orgId: org.orgId,
        actorAccountId: actor.accountId,
        actorMembershipId: actor.membershipId,
        eventType: 'export.prepared',
        targetKind: 'export_job',
        targetId: exportId,
        metadata: { scope: params.input.scope, partial: omissions.length > 0 },
      });

      return { exportId, manifest };
    });
  }

  /**
   * Revalidates membership, role, and target Project access AT DOWNLOAD TIME (EXP-01 / Product §25).
   * If access was revoked between prepare and download, records `denied_on_recheck` and rejects 403.
   */
  public async downloadExportZip(params: {
    readonly accountId: string;
    readonly exportId: string;
  }): Promise<{
    readonly filename: string;
    readonly zipBuffer: Buffer;
    readonly manifest: ExportManifest;
  }> {
    const denyAndThrow = async (reason: string): Promise<never> => {
      await this.db.query(
        `UPDATE export_jobs SET status = 'denied_on_recheck' WHERE id = $1`,
        [params.exportId],
      );
      throw new DomainError('FORBIDDEN', reason, 403);
    };

    const result = await this.db.withTransaction<
      | { readonly deniedReason: string }
      | {
          readonly deniedReason: null;
          readonly filename: string;
          readonly zipBuffer: Buffer;
          readonly manifest: ExportManifest;
        }
    >(async (client) => {
      const jobRes = await client.query<{
        id: string;
        org_id: string;
        requested_by_account_id: string;
        scope: 'project' | 'organisation' | 'personal';
        target_project_id: string | null;
        manifest: ExportManifest;
      }>(
        `SELECT id, org_id, requested_by_account_id, scope, target_project_id, manifest
           FROM export_jobs
          WHERE id = $1
          FOR UPDATE`,
        [params.exportId],
      );
      const job = jobRes.rows[0];
      if (!job || job.requested_by_account_id !== params.accountId) {
        throw new DomainError('NOT_FOUND_OR_HIDDEN', 'Export job not found.', 404);
      }

      const actorContext = await this.authz.loadActorAndOrgInTx(client, params.accountId);
      if (
        !actorContext ||
        actorContext.actor.orgId !== job.org_id ||
        actorContext.org.lifecycle === 'deleted'
      ) {
        return {
          deniedReason: 'Membership or Organisation access revoked prior to export download.',
        };
      }

      const { actor, org } = actorContext;
      if (job.scope === 'organisation' && actor.role !== 'admin' && actor.role !== 'owner') {
        return {
          deniedReason: 'Admin/Owner role revoked prior to Organisation export download.',
        };
      }

      const records: Record<string, unknown>[] = [];
      if (job.scope === 'project' && job.target_project_id) {
        try {
          await this.authz.requireProjectActionInTx(
            client,
            actor,
            org,
            job.target_project_id,
            'export_project_data',
          );
        } catch {
          return {
            deniedReason: 'Project access revoked prior to export download.',
          };
        }

        const pRes = await client.query<{
          id: string;
          name: string;
          lifecycle: string;
          row_revision: string;
        }>(`SELECT id, name, lifecycle, row_revision::text FROM projects WHERE id = $1 AND org_id = $2`, [
          job.target_project_id,
          org.orgId,
        ]);
        for (const p of pRes.rows) {
          records.push({ kind: 'project', id: p.id, name: p.name, lifecycle: p.lifecycle, revision: Number(p.row_revision) });
        }
      } else if (job.scope === 'organisation') {
        const pRes = await client.query<{
          id: string;
          name: string;
          lifecycle: string;
          row_revision: string;
        }>(
          `SELECT id, name, lifecycle, row_revision::text FROM projects WHERE org_id = $1 ORDER BY created_at ASC`,
          [org.orgId],
        );
        for (const p of pRes.rows) {
          records.push({ kind: 'project', id: p.id, name: p.name, lifecycle: p.lifecycle, revision: Number(p.row_revision) });
        }
      } else {
        const dRes = await client.query<{
          id: string;
          title: string;
          description: string | null;
          row_revision: string;
        }>(
          `SELECT id, title, description, row_revision::text
             FROM personal_board_drafts
            WHERE org_id = $1 AND owner_account_id = $2
            ORDER BY created_at ASC`,
          [org.orgId, actor.accountId],
        );
        for (const d of dRes.rows) {
          records.push({
            kind: 'personal_board_draft',
            id: d.id,
            title: d.title,
            description: d.description,
            revision: Number(d.row_revision),
          });
        }
      }

      const csvLines = [
        'kind,id,label,revision',
        ...records.map((r) =>
          [
            escapeCsvCell(r.kind),
            escapeCsvCell(r.id),
            escapeCsvCell(r.name ?? r.title ?? ''),
            escapeCsvCell(r.revision),
          ].join(','),
        ),
      ];

      const markdownSummary = [
        `# Creative Work OS Native Data Export`,
        '',
        `- Export ID: \`${job.id}\``,
        `- Scope: \`${job.scope}\``,
        `- Principal Account: \`${actor.accountId}\``,
        `- Excluded Physical Binaries: \`true\` (Customer storage stays outside CW OS)`,
        `- Record Count: ${records.length}`,
        '',
        '## Omissions',
        ...(job.manifest.omissions.length === 0
          ? ['- None']
          : job.manifest.omissions.map((o) => `- ${o.reason}: ${o.count}`)),
      ].join('\n');

      const zipBuffer = buildZipArchive([
        { name: 'manifest.json', content: Buffer.from(JSON.stringify(job.manifest, null, 2), 'utf8') },
        { name: 'data/records.json', content: Buffer.from(JSON.stringify(records, null, 2), 'utf8') },
        { name: 'data/records.csv', content: Buffer.from(`${csvLines.join('\n')}\n`, 'utf8') },
        { name: 'README.md', content: Buffer.from(`${markdownSummary}\n`, 'utf8') },
      ]);

      await client.query(
        `UPDATE export_jobs SET status = 'downloaded', downloaded_at = now() WHERE id = $1`,
        [job.id],
      );

      await this.auditJobs.recordAuditInTx(client, {
        orgId: org.orgId,
        actorAccountId: actor.accountId,
        actorMembershipId: actor.membershipId,
        eventType: 'export.downloaded',
        targetKind: 'export_job',
        targetId: job.id,
        metadata: { scope: job.scope, recordCount: records.length },
      });

      return {
        deniedReason: null,
        filename: `cwos-export-${job.scope}-${job.id.slice(0, 8)}.zip`,
        zipBuffer,
        manifest: job.manifest,
      };
    });

    if (result.deniedReason !== null) {
      return denyAndThrow(result.deniedReason);
    }

    return {
      filename: result.filename,
      zipBuffer: result.zipBuffer,
      manifest: result.manifest,
    };
  }
}

@Controller('v1/exports')
@UseGuards(SessionAuthGuard)
export class ExportLifecycleController {
  constructor(private readonly exportService: ExportLifecycleService) {}

  @Post('prepare')
  public async prepare(
    @AuthCtx() auth: AuthenticatedRequestContext,
    @Body(new ZodValidationPipe(PrepareExportRequestSchema)) body: PrepareExportRequest,
  ) {
    return this.exportService.prepareExport({ accountId: auth.accountId, input: body });
  }

  @Get(':exportId/download')
  public async download(
    @AuthCtx() auth: AuthenticatedRequestContext,
    @Param('exportId') exportId: string,
    @Res({ passthrough: true }) res: Response,
  ) {
    const result = await this.exportService.downloadExportZip({
      accountId: auth.accountId,
      exportId,
    });
    res.setHeader('Content-Type', 'application/zip');
    res.setHeader('Content-Disposition', `attachment; filename="${result.filename}"`);
    return new StreamableFile(result.zipBuffer);
  }
}

/**
 * Module boundary: Archive/Trash/Restore lifecycle and protected ZIP/JSON/CSV/Markdown export.
 * Authority MUST be rechecked at both preparation and download time (Product §25).
 */
@Module({
  controllers: [ExportLifecycleController],
  providers: [ExportLifecycleService],
  exports: [ExportLifecycleService],
})
export class ExportLifecycleModule {}
