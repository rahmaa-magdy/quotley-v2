import { randomUUID } from 'node:crypto';
import type { Pool } from 'pg';
import { AppError } from '../../lib/errors.js';
import { withTransaction } from '../../lib/transaction.js';
import {
  createRun,
  finishRun,
  findRule,
  insertEvidence,
  insertFinding,
  insertInputs,
  listScopedVersions,
  type RunRow,
} from '../../repositories/detection.js';
import { listEffectiveFields } from '../../repositories/extracted-fields.js';
import { evaluateRule, type DocumentScope } from './engine.js';
import type { IssueKind } from './rules.js';

/** Detection Run ==> run the lifecycle */
export interface DetectionDeps {
  db: Pool;
}

export interface StartRunInput {
  workspaceId: string;
  memberId: string;
  ruleIds: string[];
  collectionIds: string[];
  documentIds?: string[];
}

export interface RunOutcome {
  run: RunRow;
  ruleKey: string;
  inputs: number;
  findings: number;
}

export async function startDetectionRuns(
  deps: DetectionDeps,
  input: StartRunInput,
): Promise<RunOutcome[]> {
  const outcomes: RunOutcome[] = [];

  for (const ruleId of input.ruleIds) {
    const rule = await findRule(deps.db, input.workspaceId, ruleId);
    if (!rule) {
      throw AppError.badRequest('unknown_rule', `Rule ${ruleId} is not in this workspace.`);
    }

    for (const collectionId of input.collectionIds) {
      const run = await createRun(deps.db, input.workspaceId, {
        id: randomUUID(),
        ruleId: rule.id,
        collectionId,
        requestedBy: input.memberId,
      });

      try {
        const scoped = await listScopedVersions(
          deps.db,
          input.workspaceId,
          collectionId,
          input.documentIds && input.documentIds.length > 0 ? input.documentIds : null,
        );

        await insertInputs(
          deps.db,
          input.workspaceId,
          run.id,
          scoped.map((row) => ({ versionId: row.version_id, processingRunId: row.processing_run_id })),
        );

        const documents: DocumentScope[] = [];
        for (const row of scoped) {
          documents.push({
            versionId: row.version_id,
            processingRunId: row.processing_run_id,
            documentId: row.document_id,
            fields: await listEffectiveFields(deps.db, input.workspaceId, row.version_id),
          });
        }

        const candidates = evaluateRule(
          {
            id: rule.id,
            ruleKey: rule.rule_key,
            revisionNo: rule.revision_no,
            issueKind: rule.issue_kind as IssueKind,
            ruleConfig: rule.rule_config,
          },
          documents,
        );

        let written = 0;
        await withTransaction(deps.db, async (db) => {
          for (const candidate of candidates) {
            const finding = await insertFinding(db, input.workspaceId, {
              id: randomUUID(),
              runId: run.id,
              dedupeKey: candidate.dedupeKey,
              issueKey: candidate.issueKey,
              severity: candidate.severity,
              description: candidate.description,
              expectedValue: candidate.expectedValue,
              observedValue: candidate.observedValue,
            });

            // No row means this issue was already found by an earlier run.
            if (!finding) continue;

            await insertEvidence(
              db,
              input.workspaceId,
              finding.id,
              run.id,
              candidate.evidence.map((evidence) => ({
                versionId: evidence.versionId,
                processingRunId: evidence.processingRunId,
                anchorId: evidence.anchorId,
                extractedFieldId: evidence.extractedFieldId,
                startOffset: evidence.startOffset,
                endOffset: evidence.endOffset,
                evidenceRole: evidence.evidenceRole,
                note: evidence.note,
              })),
            );
            written += 1;
          }
        });

        await finishRun(deps.db, input.workspaceId, run.id, 'succeeded');
        outcomes.push({ run, ruleKey: rule.rule_key, inputs: scoped.length, findings: written });
      } catch (error) {
        await finishRun(deps.db, input.workspaceId, run.id, 'failed');
        throw error;
      }
    }
  }

  return outcomes;
}
