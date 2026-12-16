import type { Pool } from 'pg';
import type { AiServiceClient } from '../ai/types.js';
import type { SearchServiceClient } from '../search/types.js';
import { generateOutput, type OutputView } from './generation.js';

/**
entry point for Ask Question (prepration)
 */

export interface AskDeps {
  db: Pool;
  ai: AiServiceClient;
  search: SearchServiceClient;
}

export interface AskInput {
  workspaceId: string;
  memberId: string;
  roleIds: string[];
  question: string;
  outputKind: string;
  templateKey: string | null;
  collectionIds: string[] | null;
  documentIds: string[] | null;
  title: string | null;
}

export async function askQuestion(deps: AskDeps, input: AskInput): Promise<OutputView> {
  return generateOutput(deps, {
    workspaceId: input.workspaceId,
    memberId: input.memberId,
    roleIds: input.roleIds,
    outputKind: input.outputKind,
    templateKey: input.templateKey,
    question: input.question,
    title: input.title,
    scope: {
      collectionIds: input.collectionIds,
      documentIds: input.documentIds,
      typeIds: null,
      documentDateFrom: null,
      documentDateTo: null,
    },
  });
}

export type { OutputView } from './generation.js';
