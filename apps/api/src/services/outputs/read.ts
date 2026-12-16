import type { Pool } from 'pg';
import { AppError } from '../../lib/errors.js';
import {
  findOutput,
  listCitations,
  listClaims,
  listInputs,
  listOutputs,
  type ClaimSupportState,
  type OutputLifecycle,
  type OutputListFilters,
} from '../../repositories/outputs.js';
import { visibleVersionIdsAmong } from '../../repositories/search.js';

/**
 read the generated answer that saved, and make sure user still have permission
 */

export interface OutputCitation {
  citation_no: number;
  anchor_id: string;
  document_version_id: string;
  processing_run_id: string;
  start_offset: number | null;
  end_offset: number | null;
}

export interface OutputClaim {
  id: string;
  ordinal: number;
  body: string;
  support_state: ClaimSupportState;
  citations: OutputCitation[];
}

export interface OutputView {
  id: string;
  output_kind: string;
  template_key: string | null;
  title: string | null;
  prompt: string;
  model_key: string | null;
  requested_by: string;
  collection_id: string | null;
  lifecycle: OutputLifecycle;
  result_version_id: string | null;
  created_at: Date;
  finished_at: Date | null;
  inputs: { document_version_id: string; processing_run_id: string }[];
  claims: OutputClaim[];
}
export async function loadOutputView(
  db: Pool,
  workspaceId: string,
  outputId: string,
): Promise<OutputView> {
  const output = await findOutput(db, workspaceId, outputId);
  if (!output) throw AppError.notFound('No such output in this workspace.');

  const [inputs, claims, citations] = await Promise.all([
    listInputs(db, workspaceId, outputId),
    listClaims(db, workspaceId, outputId),
    listCitations(db, workspaceId, outputId),
  ]);

  return {
    id: output.id,
    output_kind: output.output_kind,
    template_key: output.template_key,
    title: output.title,
    prompt: output.prompt,
    model_key: output.model_key,
    requested_by: output.requested_by,
    collection_id: output.collection_id,
    lifecycle: output.lifecycle,
    result_version_id: output.result_version_id,
    created_at: output.created_at,
    finished_at: output.finished_at,
    inputs: inputs.map((input) => ({
      document_version_id: input.version_id,
      processing_run_id: input.processing_run_id,
    })),
    claims: claims.map((claim) => ({
      id: claim.id,
      ordinal: claim.ordinal,
      body: claim.body,
      support_state: claim.support_state,
      citations: citations
        .filter((citation) => citation.claim_id === claim.id)
        .map((citation) => ({
          citation_no: citation.citation_no,
          anchor_id: citation.anchor_id,
          document_version_id: citation.version_id,
          processing_run_id: citation.processing_run_id,
          start_offset: citation.start_offset,
          end_offset: citation.end_offset,
        })),
    })),
  };
}

export interface OpenInput {
  workspaceId: string;
  memberId: string;
  roleIds: string[];
  outputId: string;
}

export async function openOutput(db: Pool, input: OpenInput): Promise<OutputView> {
  const view = await loadOutputView(db, input.workspaceId, input.outputId);
  await assertInputsVisible(db, input.workspaceId, input.memberId, input.roleIds, view);
  return view;
}

async function assertInputsVisible(
  db: Pool,
  workspaceId: string,
  memberId: string,
  roleIds: string[],
  view: OutputView,
): Promise<void> {
  const versionIds = view.inputs.map((input) => input.document_version_id);
  if (versionIds.length === 0) return;
  const visible = await visibleVersionIdsAmong(db, workspaceId, memberId, roleIds, versionIds);
  const visibleSet = new Set(visible);
  const hidden = versionIds.filter((versionId) => !visibleSet.has(versionId));
  if (hidden.length > 0) {
    throw new AppError(
      'output_not_visible',
      'This answer was built on documents you can no longer read.',
      403,
      { hidden_version_ids: hidden },
    );
  }
}

export interface ListInput {
  workspaceId: string;
  memberId: string;
  roleIds: string[];
  requestedBy: string | null;
  outputKind: string | null;
  createdFrom: string | null;
  createdTo: string | null;
  limit: number;
  offset: number;
}

export async function listSavedOutputs(db: Pool, input: ListInput): Promise<OutputView[]> {
  const filters: OutputListFilters = {
    requestedBy: input.requestedBy,
    outputKind: input.outputKind,
    createdFrom: input.createdFrom,
    createdTo: input.createdTo,
    limit: input.limit,
    offset: input.offset,
  };
  const rows = await listOutputs(
    db,
    input.workspaceId,
    input.memberId,
    input.roleIds,
    filters,
  );
  return Promise.all(
    rows.map((row) => loadOutputView(db, input.workspaceId, row.id)),
  );
}
