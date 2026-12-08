import { readFile } from 'node:fs/promises';
import path from 'node:path';
import type { StorageProviderKind } from '@cwos/domain';

export interface ExtractionResult {
  readonly inferredApplication: string | null;
  readonly metadataOnly: boolean;
  readonly extractedTextPreview: string | null;
  readonly cloudProcessingPermitted: boolean;
  readonly coverageStatus: 'metadata_only' | 'indexed_text' | 'unsupported_binary';
}

const APP_MAP: Record<string, string> = {
  '.dwg': 'AutoCAD',
  '.rvt': 'Revit',
  '.skp': 'SketchUp',
  '.3dm': 'Rhino',
  '.psd': 'Adobe Photoshop',
  '.ai': 'Adobe Illustrator',
  '.indd': 'Adobe InDesign',
  '.pdf': 'PDF',
  '.docx': 'Microsoft Word',
  '.xlsx': 'Microsoft Excel',
  '.txt': 'Plain Text',
  '.md': 'Markdown',
};

const TEXT_SAFE_EXTS = new Set(['.txt', '.md', '.csv', '.json']);

/**
 * Bounded indexing extractor honoring AI-DATA-01:
 * - NAS/SMB sources default to metadata-only unless explicit cloud/content consent is granted.
 * - CAD/BIM proprietary binaries (.dwg, .rvt, .skp, .3dm) are never misrepresented as text-understood.
 */
export async function extractSourceIndexMetadata(params: {
  readonly filePath: string;
  readonly providerKind: StorageProviderKind;
  readonly explicitContentConsentGranted: boolean;
  readonly maxBytesToRead?: number;
}): Promise<ExtractionResult> {
  const ext = path.extname(params.filePath).toLowerCase();
  const inferredApplication = APP_MAP[ext] ?? null;

  const isNasOrLocalMetadataDefault =
    params.providerKind === 'nas_smb' && !params.explicitContentConsentGranted;

  if (isNasOrLocalMetadataDefault) {
    return {
      inferredApplication,
      metadataOnly: true,
      extractedTextPreview: null,
      cloudProcessingPermitted: false,
      coverageStatus: 'metadata_only',
    };
  }

  if (!TEXT_SAFE_EXTS.has(ext)) {
    return {
      inferredApplication,
      metadataOnly: true,
      extractedTextPreview: null,
      cloudProcessingPermitted: params.explicitContentConsentGranted,
      coverageStatus: 'unsupported_binary',
    };
  }

  const maxBytes = params.maxBytesToRead ?? 64 * 1024;
  const raw = await readFile(params.filePath);
  const sliced = raw.subarray(0, maxBytes).toString('utf8');

  return {
    inferredApplication,
    metadataOnly: false,
    extractedTextPreview: sliced,
    cloudProcessingPermitted: params.explicitContentConsentGranted,
    coverageStatus: 'indexed_text',
  };
}
