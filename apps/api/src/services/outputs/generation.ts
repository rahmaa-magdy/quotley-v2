import { randomUUID } from 'node:crypto';
import type { Pool } from 'pg';
import { AppError } from '../../lib/errors.js';
import { withTransaction } from '../../lib/transaction.js';
import { writeAuditEvent } from '../../repositories/audit.js';
import {
  createOutput,
  insertClaims,
  insertInputs,
  markGenerated,
  type ClaimSupportState,
  type InputRow,
} from '../../repositories/outputs.js';
import { runSearch } from '../search/search.js';
import type { AiServiceClient } from '../ai/types.js';
import type { SearchServiceClient } from '../search/types.js';
import { loadOutputView, type OutputView } from './read.js';

export type { OutputView };

/**
 * Generation answer, report,comparison or a timeline
 */

export const EVIDENCE_PASSAGES = 8;

export const OUTPUT_KINDS = ['answer', 'report', 'comparison', 'timeline'] as const;
export type OutputKind = (typeof OUTPUT_KINDS)[number];

/** The template each kind accepts. The first is the default */
export const TEMPLATES: Record<OutputKind, readonly string[]> = {
  answer: ['answer.default'],
  report: ['report.standard', 'report.executive'],
  comparison: ['comparison.side_by_side'],
  timeline: ['timeline.chronological'],
};

const DEFAULT_PROMPTS: Record<OutputKind, string> = {
  answer: 'Answer the question from the documents in scope.',
  report: 'Write a report over the documents in scope.',
  comparison: 'Compare the documents in scope.',
  timeline: 'Put the documents in scope in date order.',
};

const SUPPORT_STATES: readonly ClaimSupportState[] = [
  'supported',
  'partial',
  'conflicting',
  'insufficient',
];

export interface GenerationScope {
  collectionIds: string[] | null;
  documentIds: string[] | null;
  typeIds: string[] | null;
  documentDateFrom: string | null;
  documentDateTo: string | null;
}

export interface GenerateOutputInput {
  workspaceId: string;
  memberId: string;
  roleIds: string[];
  outputKind: string;
  templateKey: string | null;
  question: string | null;
  title: string | null;
  scope: GenerationScope;
}

export interface GenerationDeps {
  db: Pool;
  ai: AiServiceClient;
  search: SearchServiceClient;
}

export function resolveKind(outputKind: string): OutputKind {
  if (!(OUTPUT_KINDS as readonly string[]).includes(outputKind)) {
    throw AppError.badRequest(
      'unsupported_output_kind',
      `output_kind must be one of ${OUTPUT_KINDS.join(', ')}.`,
    );
  }
  return outputKind as OutputKind;
}

export function resolveTemplate(kind: OutputKind, templateKey: string | null): string {
  const allowed = TEMPLATES[kind];
  if (!templateKey) return allowed[0] as string;
  if (!allowed.includes(templateKey)) {
    throw AppError.badRequest(
      'unknown_template',
      `${kind} accepts ${allowed.join(', ')}.`,
    );
  }
  return templateKey;
}

export async function generateOutput(
  deps: GenerationDeps,
  input: GenerateOutputInput,
): Promise<OutputView> {
  const kind = resolveKind(input.outputKind);
  const templateKey = resolveTemplate(kind, input.templateKey);
  const prompt = input.question?.trim() || DEFAULT_PROMPTS[kind];
  const outputId = randomUUID();
  const collectionId =
    input.scope.collectionIds?.length === 1 ? (input.scope.collectionIds[0] as string) : null;

  await createOutput(deps.db, input.workspaceId, {
    id: outputId,
    outputKind: kind,
    templateKey,
    title: input.title,
    prompt,
    requestedBy: input.memberId,
    collectionId,
  });

  const found = await runSearch(deps, {
    workspaceId: input.workspaceId,
    memberId: input.memberId,
    roleIds: input.roleIds,
    query: prompt,
    filters: {
      collectionIds: input.scope.collectionIds,
      documentIds: input.scope.documentIds,
      typeIds: input.scope.typeIds,
      documentDateFrom: input.scope.documentDateFrom,
      documentDateTo: input.scope.documentDateTo,
    },
    limit: EVIDENCE_PASSAGES,
    offset: 0,
  });

  if (found.results.length === 0 && kind !== 'answer') {
    throw AppError.badRequest(
      'no_evidence',
      'Nothing in the documents you may read matches that scope, so there is nothing to generate from.',
    );
  }

  const distinctDocuments = new Set(found.results.map((hit) => hit.document_id));
  if (kind === 'comparison' && distinctDocuments.size < 2) {
    throw AppError.badRequest(
      'comparison_needs_two_documents',
      'A comparison needs at least two documents in scope.',
    );
  }

  const dates = await documentDates(deps.db, input.workspaceId, [
    ...new Set(found.results.map((hit) => hit.document_version_id)),
  ]);

  const ordered =
    kind === 'timeline'
      ? [...found.results].sort((left, right) => {
          const leftDate = dates.get(left.document_version_id) ?? null;
          const rightDate = dates.get(right.document_version_id) ?? null;
          if (leftDate && rightDate && leftDate !== rightDate) return leftDate < rightDate ? -1 : 1;
          if (leftDate && !rightDate) return -1;
          if (!leftDate && rightDate) return 1;
          return left.document_title.localeCompare(right.document_title);
        })
      : found.results;

  const evidence = new Map(
    ordered.map((hit) => [
      hit.anchor_id,
      {
        anchorId: hit.anchor_id,
        versionId: hit.document_version_id,
        documentId: hit.document_id,
        documentTitle: hit.document_title,
        documentDate: dates.get(hit.document_version_id) ?? null,
        processingRunId: hit.processing_run_id,
        pageNo: hit.page_no,
        sheetName: hit.sheet_name,
        cellRange: hit.cell_range,
        text: hit.passage,
      },
    ]),
  );

  const generated = await deps.ai.generate({
    workspaceId: input.workspaceId,
    question: prompt,
    outputKind: kind,
    templateKey,
    evidence: [...evidence.values()].map((passage) => ({
      anchorId: passage.anchorId,
      versionId: passage.versionId,
      documentId: passage.documentId,
      documentTitle: passage.documentTitle,
      documentDate: passage.documentDate,
      pageNo: passage.pageNo,
      sheetName: passage.sheetName,
      cellRange: passage.cellRange,
      text: passage.text,
    })),
  });

  if (generated.claims.length === 0) {
    throw new AppError(
      'generation_empty',
      'The Intelligence Service returned no claims, so there is nothing to store.',
      502,
    );
  }

  const validated = generated.claims.map((claim, index) => {
    const cited = new Set<string>();
    for (const anchorId of claim.citations) {
      if (evidence.has(anchorId)) cited.add(anchorId);
    }
    const claimed = SUPPORT_STATES.includes(claim.supportState) ? claim.supportState : 'insufficient';
    const supportState: ClaimSupportState = cited.size === 0 ? 'insufficient' : claimed;
    return {
      id: randomUUID(),
      ordinal: index + 1,
      body: claim.body.trim(),
      supportState,
      citationAnchorIds: [...cited],
    };
  });

  // A timeline is in date order whatever order the service wrote it in.
  const claims =
    kind === 'timeline'
      ? [...validated].sort((left, right) => {
          const leftDate = earliestDate(left.citationAnchorIds, evidence);
          const rightDate = earliestDate(right.citationAnchorIds, evidence);
          if (leftDate && rightDate && leftDate !== rightDate) return leftDate < rightDate ? -1 : 1;
          if (leftDate && !rightDate) return -1;
          if (!leftDate && rightDate) return 1;
          return left.ordinal - right.ordinal;
        })
      : validated;

  const persisted = claims.map((claim, index) => ({
    id: claim.id,
    ordinal: index + 1,
    body: claim.body,
    supportState: claim.supportState,
    citations: claim.citationAnchorIds.map((anchorId, citationIndex) => {
      const passage = evidence.get(anchorId);
      return {
        citationNo: citationIndex + 1,
        versionId: passage?.versionId as string,
        processingRunId: passage?.processingRunId as string,
        anchorId,
        startOffset: null,
        endOffset: null,
      };
    }),
  }));

  const inputs: InputRow[] = [...evidence.values()]
    .map((passage) => ({ version_id: passage.versionId, processing_run_id: passage.processingRunId }))
    .filter(
      (row, index, all) => all.findIndex((other) => other.version_id === row.version_id) === index,
    );

  await withTransaction(deps.db, async (db) => {
    await insertInputs(db, input.workspaceId, outputId, inputs);
    await insertClaims(db, input.workspaceId, outputId, persisted);
    await markGenerated(db, input.workspaceId, outputId, generated.modelKey);

    await writeAuditEvent(db, input.workspaceId, {
      id: randomUUID(),
      actorKind: 'member',
      actorMemberId: input.memberId,
      eventKey: 'output.generated',
      targetType: 'derived_output',
      targetKey: { output_id: outputId },
      details: {
        output_kind: kind,
        template_key: templateKey,
        model_key: generated.modelKey,
        claims: persisted.length,
        inputs: inputs.length,
      },
    });
  });

  return loadOutputView(deps.db, input.workspaceId, outputId);
}

function earliestDate(
  anchorIds: string[],
  evidence: Map<string, { documentDate: string | null }>,
): string | null {
  let best: string | null = null;
  for (const anchorId of anchorIds) {
    const date = evidence.get(anchorId)?.documentDate ?? null;
    if (date && (!best || date < best)) best = date;
  }
  return best;
}
async function documentDates(
  db: Pool,
  workspaceId: string,
  versionIds: string[],
): Promise<Map<string, string | null>> {
  if (versionIds.length === 0) return new Map();
  const rows = await db.query<{ id: string; document_date: string | null }>(
    `SELECT id, document_date::text AS document_date
       FROM document_version
      WHERE workspace_id = $1 AND id = ANY($2::uuid[])`,
    [workspaceId, versionIds],
  );
  return new Map(rows.rows.map((row) => [row.id, row.document_date]));
}
