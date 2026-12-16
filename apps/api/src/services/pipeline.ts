import type { Pool } from 'pg';
import { AppError } from '../lib/errors.js';
import { stableUuid } from '../lib/ids.js';
import type { ObjectStorage } from '../lib/storage.js';
import type { SearchServiceClient } from './search/types.js';
import { withTransaction } from '../lib/transaction.js';
import { writeAuditEvent } from '../repositories/audit.js';
import {
  addDocumentToCollection,
  createCollection,
  listCollections,
} from '../repositories/collections.js';
import { findDocument, updateDocumentType } from '../repositories/documents.js';
import { findVersion } from '../repositories/document-versions.js';
import {
  findDocumentType,
  findOrCreateTypeByKey,
  listDocumentTypes,
  listTypeProfiles,
} from '../repositories/document-types.js';
import {
  countForVersion as countFields,
  insertFields,
  type NewExtractedField,
} from '../repositories/extracted-fields.js';
import {
  advanceStep,
  failRun,
  publishRun,
  startRun,
} from '../repositories/processing-runs.js';
import {
  countForVersion as countAnchors,
  deleteForVersion,
  insertAnchors,
  type NewAnchor,
} from '../repositories/source-anchors.js';
import type { AiServiceClient } from './ai/types.js';

/** Document Processing Pipeline ==> run the actual proressing for docs 
 read, extract , embeddings, classify and record it
 */
export interface PipelineDeps {
  db: Pool;
  ai: AiServiceClient;
  search: SearchServiceClient;
  storage: ObjectStorage;
  embeddingModel: string;
  enqueueReprocess?: (input: PipelineInput) => Promise<void>;
}

export interface PipelineInput {
  workspaceId: string;
  documentId: string;
  versionId: string;
}

export interface PipelineOutcome {
  runId: string;
  attemptNo: number;
  anchors: number;
  fields: number;
  typeKey: string | null;
  collectionId: string | null;
  reprocessQueued: boolean;
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export async function processVersion(
  deps: PipelineDeps,
  input: PipelineInput,
): Promise<PipelineOutcome> {
  const version = await findVersion(deps.db, input.workspaceId, input.documentId, input.versionId);
  if (!version) {
    throw AppError.notFound('No such version in this workspace.');
  }

  const document = await findDocument(deps.db, input.workspaceId, input.documentId);
  if (!document) {
    throw AppError.notFound('No such document in this workspace.');
  }

  const profiles = await listTypeProfiles(deps.db, input.workspaceId, document.type_id);
  const profile = profiles[0];
  if (!profile) {
    throw AppError.badRequest(
      'type_profile_missing',
      'This document type has no profile, so there is nothing to extract.',
    );
  }

  const run = await startRun(deps.db, input.workspaceId, {
    id: stableUuid(`${input.versionId}:run:${Date.now()}:${Math.random()}`),
    versionId: input.versionId,
    profileId: profile.id,
    pipelineKey: 'ocr',
    embeddingModel: deps.embeddingModel,
  });

  try {
    const bytes = await deps.storage.get(version.file_ref);
    const ocr = await deps.ai.ocr({
      workspaceId: input.workspaceId,
      documentId: input.documentId,
      versionId: input.versionId,
      filename: version.filename,
      mediaType: version.media_type,
      bytes,
    });

    await advanceStep(deps.db, input.workspaceId, run.id, 'extract');
    const extracted = await deps.ai.extract({
      workspaceId: input.workspaceId,
      versionId: input.versionId,
      fieldSchema: profile.field_schema,
      passages: ocr.passages,
    });

    await advanceStep(deps.db, input.workspaceId, run.id, 'embed');
    const vectors = await deps.ai.embed(ocr.passages.map((passage) => passage.text));

    const anchors: NewAnchor[] = ocr.passages.map((passage, index) => {
      const chunkNo = index + 1;
      return {
        id: stableUuid(`${input.versionId}:anchor:${chunkNo}`),
        versionId: input.versionId,
        runId: run.id,
        chunkNo,
        locatorKind: passage.sheetName ? 'sheet' : passage.pageNo ? 'page' : 'section',
        pageNo: passage.pageNo ?? null,
        sheetName: passage.sheetName ?? null,
        cellRange: passage.cellRange ?? null,
        sectionLabel: passage.sectionLabel ?? null,
        passage: passage.text,
        qdrantPointId: stableUuid(`${input.versionId}:point:${chunkNo}`),
        textByteStart: 0,
        textByteLength: Buffer.byteLength(passage.text, 'utf8'),
      };
    });

    await deps.search.replaceVersion(
      input.versionId,
      anchors.map((anchor, index) => ({
        pointId: anchor.qdrantPointId as string,
        anchorId: anchor.id,
        workspaceId: input.workspaceId,
        versionId: input.versionId,
        documentId: input.documentId,
        chunkNo: anchor.chunkNo,
        vector: vectors[index] ?? [],
        locatorKind: anchor.locatorKind,
        pageNo: anchor.pageNo,
        sheetName: anchor.sheetName,
      })),
    );

    const fields: NewExtractedField[] = extracted.map((field, index) => {
      const anchor = anchors[field.passageIndex] ?? anchors[0];
      return {
        id: stableUuid(`${input.versionId}:field:${field.fieldKey}:${field.occurrence ?? 1}:${index}`),
        versionId: input.versionId,
        runId: run.id,
        anchorId: anchor?.id ?? null,
        itemKey: field.itemKey ?? null,
        fieldKey: field.fieldKey,
        occurrence: field.occurrence ?? 1,
        rawValue: field.rawValue,
        valueText: field.valueText ?? null,
        valueNumber: field.valueNumber ?? null,
        valueDate: field.valueDate ?? null,
        valueBoolean: field.valueBoolean ?? null,
        unitCode: field.unitCode ?? null,
        currencyCode: field.currencyCode ?? null,
        confidence: field.confidence ?? null,
      };
    });
    await withTransaction(deps.db, async (db) => {
      await deleteForVersion(db, input.workspaceId, input.versionId);
      await insertAnchors(db, input.workspaceId, anchors);
      await insertFields(db, input.workspaceId, fields);
    });

    await advanceStep(deps.db, input.workspaceId, run.id, 'organize');
    const typeKeys = (await listDocumentTypes(deps.db, input.workspaceId))
      .map((type) => type.type_key)
      .filter((key) => key !== 'unclassified');
    const classification = await deps.ai.classify({
      workspaceId: input.workspaceId,
      versionId: input.versionId,
      filename: version.filename,
      passages: ocr.passages,
      typeKeys,
    });

    let typeKey: string | null = null;
    let collectionId: string | null = null;
    let typeChanged = false;

    if (classification.typeKey && classification.confidence >= 0.5) {
      const match = await findOrCreateTypeByKey(deps.db, input.workspaceId, classification.typeKey);
      typeKey = match.type_key;

      if (match.id !== document.type_id) {
        await updateDocumentType(deps.db, input.workspaceId, input.documentId, match.id);
        typeChanged = true;
      }

      const existingCollections = await listCollections(deps.db, input.workspaceId);
      const collection =
        existingCollections.find(
          (candidate) => candidate.collection_kind === 'auto_organized' && candidate.name === match.name,
        ) ??
        (await createCollection(deps.db, input.workspaceId, {
          id: stableUuid(`${input.workspaceId}:collection:${match.type_key}`),
          parentId: null,
          collectionKind: 'auto_organized',
          customCategoryKey: match.type_key,
          referenceCode: null,
          name: match.name,
          createdBy: version.created_by,
        }));

      collectionId = collection.id;
      await addDocumentToCollection(deps.db, input.workspaceId, {
        collectionId: collection.id,
        documentId: input.documentId,
        resolutionNote: null,
      });
    }

    await withTransaction(deps.db, async (db) => {
      await writeAuditEvent(db, input.workspaceId, {
        id: stableUuid(`${input.versionId}:audit:${run.id}`),
        actorKind: 'system',
        actorMemberId: null,
        eventKey: 'document.classified',
        targetType: 'document',
        targetKey: { document_id: input.documentId },
        documentId: input.documentId,
        versionId: input.versionId,
        details: {
          run_id: run.id,
          attempt_no: run.attempt_no,
          type_key: typeKey,
          collection_id: collectionId,
          confidence: classification.confidence,
        },
      });

      await publishRun(db, input.workspaceId, input.versionId, run.id);
    });

    if (typeChanged && deps.enqueueReprocess) {
      await deps.enqueueReprocess(input);
    }

    return {
      runId: run.id,
      attemptNo: run.attempt_no,
      anchors: anchors.length,
      fields: fields.length,
      typeKey,
      collectionId,
      reprocessQueued: typeChanged,
    };
  } catch (error) {
    await failRun(deps.db, input.workspaceId, run.id, errorText(error));
    throw error;
  }
}

export { countAnchors, countFields };
