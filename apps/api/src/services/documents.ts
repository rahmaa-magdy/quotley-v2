import { createHash, randomUUID } from 'node:crypto';
import type { Pool } from 'pg';
import type { PgBoss } from 'pg-boss';
import type { DocumentVisibility } from '@quotely/db';
import { AppError } from '../lib/errors.js';
import { describeBytes, sniffFile } from '../lib/file-signature.js';
import { objectKeyFor, type ObjectStorage } from '../lib/storage.js';
import { withTransaction } from '../lib/transaction.js';
import { DOCUMENT_QUEUE } from '../plugins/queue.js';
import { writeAuditEvent } from '../repositories/audit.js';
import { addDocumentToCollection, findCollection } from '../repositories/collections.js';
import { archiveDocument as archiveDocumentRow, createDocument, findDocument } from '../repositories/documents.js';
import { createVersion, findVersionBySha256 } from '../repositories/document-versions.js';
import { findDocumentType, findOrCreateTypeByKey } from '../repositories/document-types.js';

/** upload and Archive documents , validate file, store it and save his data */
export interface UploadDeps {
  db: Pool;
  storage: ObjectStorage;
  boss: PgBoss;
  maxBytes: number;
}

export interface UploadFile {
  buffer: Buffer;
  filename: string;
  declaredMediaType?: string | null;
}

export interface UploadInput {
  workspaceId: string;
  memberId: string;
  file: UploadFile;
  typeId?: string | null;
  title?: string | null;
  visibility?: DocumentVisibility;
  documentDate?: string | null;
  collectionId?: string | null;
}

export interface UploadResult {
  document_id: string;
  version_id: string;
  job_id: string | null;
  revision_no: number;
  sha256: string;
  byte_size: number;
  media_type: string;
}
export async function uploadDocument(deps: UploadDeps, input: UploadInput): Promise<UploadResult> {
  const { buffer, filename, declaredMediaType } = input.file;

  if (buffer.length === 0) {
    throw AppError.badRequest('empty_file', 'The upload is empty.');
  }
  if (buffer.length > deps.maxBytes) {
    throw new AppError(
      'file_too_large',
      `The file is ${buffer.length} bytes; the limit is ${deps.maxBytes}.`,
      413,
    );
  }

  const signature = sniffFile(buffer, declaredMediaType ?? undefined);
  if (!signature) {
    throw new AppError(
      'unsupported_file_type',
      `This file is ${describeBytes(buffer)}, which is not a document type we accept.`,
      415,
    );
  }

  const declared = declaredMediaType?.split(';')[0]?.trim().toLowerCase();
  const declaredIsPlaceholder = !declared || declared === 'application/octet-stream';
  if (!declaredIsPlaceholder && declared !== signature.mediaType) {
    throw new AppError(
      'file_type_mismatch',
      `The file was sent as ${declared} but its content is ${signature.mediaType}.`,
      415,
    );
  }
  const type = input.typeId
    ? await findDocumentType(deps.db, input.workspaceId, input.typeId)
    : await findOrCreateTypeByKey(deps.db, input.workspaceId, 'unclassified');

  if (!type) {
    throw AppError.badRequest('unknown_document_type', 'That document type is not in this workspace.');
  }

  if (input.collectionId) {
    const collection = await findCollection(deps.db, input.workspaceId, input.collectionId);
    if (!collection) {
      throw AppError.badRequest('unknown_collection', 'That collection is not in this workspace.');
    }
  }

  const sha256 = createHash('sha256').update(buffer).digest('hex');

  const duplicate = await findVersionBySha256(deps.db, input.workspaceId, sha256);
  if (duplicate) {
    throw AppError.conflict(
      'duplicate_document',
      'These exact bytes are already in this workspace.',
      { document_id: duplicate.document_id, version_id: duplicate.version_id, title: duplicate.title },
    );
  }

  const fileRef = objectKeyFor(input.workspaceId, sha256);
  await deps.storage.put(fileRef, buffer, signature.mediaType);

  const documentId = randomUUID();
  const versionId = randomUUID();
  const title = input.title?.trim() || filename.replace(/\.[^.]+$/, '') || 'Untitled document';

  await withTransaction(deps.db, async (db) => {
    await createDocument(db, input.workspaceId, {
      id: documentId,
      typeId: type.id,
      title,
      visibility: input.visibility ?? 'normal',
      createdBy: input.memberId,
    });

    await createVersion(db, input.workspaceId, {
      id: versionId,
      documentId,
      revisionNo: 1,
      origin: 'upload',
      fileRef,
      filename,
      mediaType: signature.mediaType,
      byteSize: buffer.length,
      sha256Hex: sha256,
      documentDate: input.documentDate ?? null,
      createdBy: input.memberId,
    });

    if (input.collectionId) {
      await addDocumentToCollection(db, input.workspaceId, {
        collectionId: input.collectionId,
        documentId,
        resolutionNote: null,
      });
    }
  });
  const jobId = await deps.boss.send(
    DOCUMENT_QUEUE,
    { workspace_id: input.workspaceId, document_id: documentId, version_id: versionId },
    { singletonKey: versionId, retryLimit: 5, retryBackoff: true },
  );

  return {
    document_id: documentId,
    version_id: versionId,
    job_id: jobId,
    revision_no: 1,
    sha256,
    byte_size: buffer.length,
    media_type: signature.mediaType,
  };
}

export async function archiveDocument(
  deps: { db: Pool },
  input: { workspaceId: string; memberId: string; documentId: string },
): Promise<{ id: string; archived_at: Date }> {
  const existing = await findDocument(deps.db, input.workspaceId, input.documentId);
  if (!existing) {
    throw AppError.notFound('No such document in this workspace.');
  }

  return withTransaction(deps.db, async (db) => {
    const archived = await archiveDocumentRow(db, input.workspaceId, input.documentId);
    if (!archived || !archived.archived_at) {
      throw AppError.notFound('No such document in this workspace.');
    }

    await writeAuditEvent(db, input.workspaceId, {
      id: randomUUID(),
      actorKind: 'member',
      actorMemberId: input.memberId,
      eventKey: 'document.archived',
      targetType: 'document',
      targetKey: { document_id: input.documentId },
      documentId: input.documentId,
      details: { archived_at: archived.archived_at.toISOString() },
    });

    return { id: archived.id, archived_at: archived.archived_at };
  });
}
