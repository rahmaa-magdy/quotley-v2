import type {
  AiServiceClient,
  ClassifyInput,
  ClassifyResult,
  ExtractInput,
  ExtractedValue,
  GenerateInput,
  GenerateResult,
  OcrInput,
  OcrResult,
} from './types.js';

/**
brdge between ai and backend responsible for managing files, database and workflow
 */
export function createHttpAiClient(baseUrl: string, timeoutMs: number): AiServiceClient {
  async function post<T>(path: string, body: unknown, idempotencyKey?: string): Promise<T> {
    const response = await fetch(new URL(path, baseUrl), {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...(idempotencyKey ? { 'idempotency-key': idempotencyKey } : {}),
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    });

    if (!response.ok) {
      const detail = await response.text().catch(() => '');
      throw new Error(`AI service ${path} answered ${response.status}: ${detail.slice(0, 200)}`);
    }

    return (await response.json()) as T;
  }

  return {
    ocr(input: OcrInput): Promise<OcrResult> {
      return post<OcrResult>('/ocr', {
        workspace_id: input.workspaceId,
        document_id: input.documentId,
        version_id: input.versionId,
        filename: input.filename,
        media_type: input.mediaType,
        content_base64: input.bytes.toString('base64'),
      }, `${input.versionId}:ocr`);
    },

    generate(input: GenerateInput): Promise<GenerateResult> {
      return post<{ model_key?: string | null; claims?: { body: string; support_state: string; citations?: string[] }[] }>(
        '/generate',
        {
          workspace_id: input.workspaceId,
          question: input.question,
          output_kind: input.outputKind,
          template_key: input.templateKey ?? null,
          evidence: input.evidence.map((passage) => ({
            anchor_id: passage.anchorId,
            version_id: passage.versionId,
            document_id: passage.documentId,
            document_title: passage.documentTitle ?? null,
            document_date: passage.documentDate ?? null,
            page_no: passage.pageNo ?? null,
            sheet_name: passage.sheetName ?? null,
            cell_range: passage.cellRange ?? null,
            text: passage.text,
          })),
        },
      ).then((body) => ({
        modelKey: body.model_key ?? null,
        claims: (body.claims ?? []).map((claim) => ({
          body: claim.body,
          supportState: claim.support_state as GenerateResult['claims'][number]['supportState'],
          citations: claim.citations ?? [],
        })),
      }));
    },

    extract(input: ExtractInput): Promise<ExtractedValue[]> {
      return post<{ fields: ExtractedValue[] }>('/extract', {
        workspace_id: input.workspaceId,
        version_id: input.versionId,
        field_schema: input.fieldSchema,
        passages: input.passages,
      }, `${input.versionId}:extract`).then((body) => body.fields);
    },

    embed(texts: string[]): Promise<number[][]> {
      return post<{ embeddings: number[][] }>('/embed', { texts }).then((body) => body.embeddings);
    },

    classify(input: ClassifyInput): Promise<ClassifyResult> {
      return post<ClassifyResult>('/classify', {
        workspace_id: input.workspaceId,
        filename: input.filename,
        passages: input.passages,
        type_keys: input.typeKeys,
      }, `${input.versionId}:classify`);
    },
  };
}
