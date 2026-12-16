import { randomUUID } from 'node:crypto';
import type { Pool } from 'pg';
import { AppError } from '../lib/errors.js';
import { withTransaction } from '../lib/transaction.js';
import { writeAuditEvent } from '../repositories/audit.js';
import { findAnyVersion } from '../repositories/document-versions.js';
import {
  decide,
  ensureDraft,
  findLivePublished,
  publish,
  retire,
  type VersionControlRow,
} from '../repositories/version-control.js';

export interface GovernanceDeps {
  db: Pool;
}

export interface VersionView {
  version_id: string;
  document_id: string;
  approval_state: VersionControlRow['approval_state'];
  decided_by: string | null;
  decided_at: Date | null;
  decision_note: string | null;
  effective_from: Date | null;
  published_by: string | null;
  published_at: Date | null;
  retired_at: Date | null;
}

function view(row: VersionControlRow): VersionView {
  return {
    version_id: row.version_id,
    document_id: row.document_id,
    approval_state: row.approval_state,
    decided_by: row.decided_by,
    decided_at: row.decided_at,
    decision_note: row.decision_note,
    effective_from: row.effective_from,
    published_by: row.published_by,
    published_at: row.published_at,
    retired_at: row.retired_at,
  };
}

async function loadVersion(
  db: Pool,
  workspaceId: string,
  versionId: string,
): Promise<{ id: string; document_id: string }> {
  const version = await findAnyVersion(db, workspaceId, versionId);
  if (!version) throw AppError.notFound('No such version in this workspace.');
  return { id: version.id, document_id: version.document_id };
}

async function audit(
  db: Parameters<typeof writeAuditEvent>[0],
  workspaceId: string,
  input: {
    eventKey: string;
    memberId: string;
    documentId: string;
    versionId: string;
    details?: Record<string, unknown>;
  },
): Promise<void> {
  await writeAuditEvent(db, workspaceId, {
    id: randomUUID(),
    actorKind: 'member',
    actorMemberId: input.memberId,
    eventKey: input.eventKey,
    targetType: 'document_version',
    targetKey: { document_id: input.documentId, version_id: input.versionId },
    documentId: input.documentId,
    versionId: input.versionId,
    details: input.details ?? null,
  });
}

export async function submitVersion(
  deps: GovernanceDeps,
  input: { workspaceId: string; memberId: string; versionId: string; note: string | null },
): Promise<VersionView> {
  const version = await loadVersion(deps.db, input.workspaceId, input.versionId);

  return withTransaction(deps.db, async (db) => {
    const control = await ensureDraft(db, input.workspaceId, version.id, version.document_id);
    if (control.published_at || control.retired_at) {
      throw AppError.conflict('version_already_published', 'This version is already published.');
    }
    await audit(db, input.workspaceId, {
      eventKey: 'version.submitted',
      memberId: input.memberId,
      documentId: version.document_id,
      versionId: version.id,
      details: { note: input.note, approval_state: control.approval_state },
    });
    return view(control);
  });
}

export async function decideVersion(
  deps: GovernanceDeps,
  input: {
    workspaceId: string;
    memberId: string;
    versionId: string;
    decision: 'approved' | 'rejected';
    note: string | null;
  },
): Promise<VersionView> {
  const version = await loadVersion(deps.db, input.workspaceId, input.versionId);

  return withTransaction(deps.db, async (db) => {
    const control = await ensureDraft(db, input.workspaceId, version.id, version.document_id);
    if (control.published_at || control.retired_at) {
      throw AppError.conflict(
        'version_already_published',
        'A published or retired version cannot be decided again.',
      );
    }

    const updated = await decide(db, input.workspaceId, {
      versionId: version.id,
      state: input.decision,
      decidedBy: input.memberId,
      note: input.note,
    });

    await audit(db, input.workspaceId, {
      eventKey: input.decision === 'approved' ? 'version.approved' : 'version.rejected',
      memberId: input.memberId,
      documentId: version.document_id,
      versionId: version.id,
      details: { from: control.approval_state, to: input.decision, note: input.note },
    });

    return view(updated);
  });
}

export async function publishVersion(
  deps: GovernanceDeps,
  input: {
    workspaceId: string;
    memberId: string;
    versionId: string;
    effectiveFrom: Date | null;
  },
): Promise<VersionView> {
  const version = await loadVersion(deps.db, input.workspaceId, input.versionId);

  return withTransaction(deps.db, async (db) => {
    const control = await ensureDraft(db, input.workspaceId, version.id, version.document_id);
    if (control.approval_state !== 'approved') {
      throw AppError.conflict(
        'version_not_approved',
        `Only an approved version can be published; this one is ${control.approval_state}.`,
      );
    }
    if (control.retired_at) {
      throw AppError.conflict('version_retired', 'A retired version cannot be published.');
    }
    if (control.published_at) {
      throw AppError.conflict('version_already_published', 'This version is already published.');
    }

    const superseded = await findLivePublished(db, input.workspaceId, version.document_id, version.id);
    for (const old of superseded) {
      await retire(db, input.workspaceId, old.version_id);
      await audit(db, input.workspaceId, {
        eventKey: 'version.retired',
        memberId: input.memberId,
        documentId: version.document_id,
        versionId: old.version_id,
        details: { reason: 'superseded', superseded_by: version.id },
      });
    }

    const published = await publish(db, input.workspaceId, {
      versionId: version.id,
      publishedBy: input.memberId,
      effectiveFrom: input.effectiveFrom ?? new Date(),
    });

    await audit(db, input.workspaceId, {
      eventKey: 'version.published',
      memberId: input.memberId,
      documentId: version.document_id,
      versionId: version.id,
      details: {
        effective_from: published.effective_from,
        superseded_version_ids: superseded.map((row) => row.version_id),
      },
    });

    return view(published);
  });
}

export async function retireVersion(
  deps: GovernanceDeps,
  input: { workspaceId: string; memberId: string; versionId: string; reason: string },
): Promise<VersionView> {
  const version = await loadVersion(deps.db, input.workspaceId, input.versionId);

  return withTransaction(deps.db, async (db) => {
    const control = await ensureDraft(db, input.workspaceId, version.id, version.document_id);
    if (!control.published_at) {
      throw AppError.conflict('version_not_published', 'Only a published version can be retired.');
    }
    if (control.retired_at) {
      throw AppError.conflict('version_already_retired', 'This version is already retired.');
    }

    const retired = await retire(db, input.workspaceId, version.id);
    await audit(db, input.workspaceId, {
      eventKey: 'version.retired',
      memberId: input.memberId,
      documentId: version.document_id,
      versionId: version.id,
      details: { reason: input.reason },
    });
    return view(retired);
  });
}
