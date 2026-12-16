import { createHash, randomUUID } from 'node:crypto';
import type { Pool } from 'pg';
import { AppError } from '../../lib/errors.js';
import { objectKeyFor, type ObjectStorage } from '../../lib/storage.js';
import { withTransaction } from '../../lib/transaction.js';
import {
  createVersion,
  createVersionControlDraft,
  nextRevisionNo,
} from '../../repositories/document-versions.js';
import { createDocument, findDocument } from '../../repositories/documents.js';
import { writeAuditEvent } from '../../repositories/audit.js';
import { listCitationLocators, markSaved } from '../../repositories/outputs.js';
import { openOutput, type OutputView } from './read.js';

/**
save the generated answer as a real doc
 */

export interface SaveDeps {
  db: Pool;
  storage: ObjectStorage;
}

export interface SaveInput {
  workspaceId: string;
  memberId: string;
  roleIds: string[];
  outputId: string;
  documentId: string | null;
  typeId: string | null;
  title: string | null;
}

export interface SaveResult {
  output_id: string;
  document_id: string;
  document_version_id: string;
  revision_no: number;
  approval_state: 'draft';
}

export async function saveOutputAsDocument(
  deps: SaveDeps,
  input: SaveInput,
): Promise<SaveResult> {
  // Saving is opening the same permission re-check runs first.
  const view = await openOutput(deps.db, {
    workspaceId: input.workspaceId,
    memberId: input.memberId,
    roleIds: input.roleIds,
    outputId: input.outputId,
  });

  if (view.result_version_id) {
    throw AppError.conflict(
      'output_already_saved',
      'This answer has already been saved as a document version.',
      { document_version_id: view.result_version_id },
    );
  }

  const anchorIds = view.claims.flatMap((claim) => claim.citations.map((c) => c.anchor_id));
  const locators = await listCitationLocators(deps.db, input.workspaceId, anchorIds);
  const locatorById = new Map(locators.map((locator) => [locator.anchor_id, locator]));

  const markdown = renderMarkdown(view, locatorById);
  const bytes = Buffer.from(markdown, 'utf8');
  const sha256Hex = createHash('sha256').update(bytes).digest('hex');
  const fileRef = objectKeyFor(input.workspaceId, sha256Hex);
  await deps.storage.put(fileRef, bytes, 'text/markdown');

  const title = input.title ?? view.title ?? firstLineOfQuestion(view.prompt);

  return withTransaction(deps.db, async (db) => {
    let documentId = input.documentId;
    if (documentId) {
      const existing = await findDocument(db, input.workspaceId, documentId);
      if (!existing) throw AppError.notFound('No such document in this workspace.');
    } else {
      if (!input.typeId) {
        throw AppError.badRequest(
          'type_required',
          'Saving a new document needs type_id; pass document_id to add a revision to an existing one.',
        );
      }
      const created = await createDocument(db, input.workspaceId, {
        id: randomUUID(),
        typeId: input.typeId,
        title,
        visibility: 'normal',
        createdBy: input.memberId,
      });
      documentId = created.id;
    }

    const revisionNo = await nextRevisionNo(db, input.workspaceId, documentId);
    const versionId = randomUUID();
    await createVersion(db, input.workspaceId, {
      id: versionId,
      documentId,
      revisionNo,
      origin: 'generated',
      fileRef,
      filename: `${slug(title)}.md`,
      mediaType: 'text/markdown',
      byteSize: bytes.byteLength,
      sha256Hex,
      documentDate: new Date().toISOString().slice(0, 10),
      createdBy: input.memberId,
    });
    await createVersionControlDraft(db, input.workspaceId, versionId, documentId);
    await markSaved(db, input.workspaceId, input.outputId, versionId, title);

    await writeAuditEvent(db, input.workspaceId, {
      id: randomUUID(),
      actorKind: 'member',
      actorMemberId: input.memberId,
      eventKey: 'output.saved',
      targetType: 'derived_output',
      targetKey: { output_id: input.outputId },
      documentId,
      versionId,
      details: { revision_no: revisionNo, approval_state: 'draft' },
    });

    return {
      output_id: input.outputId,
      document_id: documentId,
      document_version_id: versionId,
      revision_no: revisionNo,
      approval_state: 'draft' as const,
    };
  });
}
function renderMarkdown(
  view: OutputView,
  locatorById: Map<
    string,
    { document_title: string; page_no: number | null; sheet_name: string | null; cell_range: string | null }
  >,
): string {
  const lines: string[] = [];
  lines.push(`# ${view.title ?? firstLineOfQuestion(view.prompt)}`);
  lines.push('');
  lines.push(`Question: ${view.prompt}`);
  lines.push('');
  lines.push(`Generated ${view.created_at instanceof Date ? view.created_at.toISOString() : String(view.created_at)}`);

  for (const claim of view.claims) {
    lines.push('');
    lines.push(`## Claim ${claim.ordinal} (${claim.support_state})`);
    lines.push('');
    lines.push(claim.body);
    if (claim.citations.length > 0) {
      lines.push('');
      for (const citation of claim.citations) {
        const locator = locatorById.get(citation.anchor_id);
        const where = locator
          ? [locator.document_title, locator.page_no ? `page ${locator.page_no}` : null, locator.sheet_name, locator.cell_range]
              .filter(Boolean)
              .join(', ')
          : citation.anchor_id;
        lines.push(`- [${citation.citation_no}] ${where}`);
      }
    } else {
      lines.push('');
      lines.push('_No source: this claim rests on nothing the documents say._');
    }
  }

  lines.push('');
  lines.push('## Inputs');
  lines.push('');
  for (const input of view.inputs) {
    lines.push(`- version ${input.document_version_id} (run ${input.processing_run_id})`);
  }
  lines.push('');
  return lines.join('\n');
}

function firstLineOfQuestion(question: string): string {
  return question.split('\n')[0]?.slice(0, 120) || 'Answer';
}

function slug(title: string): string {
  const cleaned = title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60);
  return cleaned || 'answer';
}
