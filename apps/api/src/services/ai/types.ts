/**
Contract between ai and backend and it make the input and output the same and let us switch between
Stub and http implemintaion without changing the back
 */

export interface OcrInput {
  workspaceId: string;
  documentId: string;
  versionId: string;
  filename: string;
  mediaType: string;
  bytes: Buffer;
}

export interface Passage {
  /** 1-based page number for paged documents. */
  pageNo?: number | null;
  /** Sheet name for spreadsheets. */
  sheetName?: string | null;
  /** Cell range for spreadsheets, e.g. A1:D12. */
  cellRange?: string | null;
  sectionLabel?: string | null;
  text: string;
}

export interface OcrResult {
  /** 'ocr' when the page had to be read as an image, 'text' when it had a text layer. */
  method: 'ocr' | 'text';
  engine: string;
  passages: Passage[];
}

export interface ExtractInput {
  workspaceId: string;
  versionId: string;
  fieldSchema: unknown;
  passages: Passage[];
}

export interface ExtractedValue {
  passageIndex: number;
  fieldKey: string;
  itemKey?: string | null;
  occurrence?: number;
  rawValue: string;
  valueText?: string | null;
  valueNumber?: number | null;
  valueDate?: string | null;
  valueBoolean?: boolean | null;
  unitCode?: string | null;
  currencyCode?: string | null;
  confidence: number;
  startOffset?: number | null;
  endOffset?: number | null;
}

export interface ClassifyInput {
  workspaceId: string;
  versionId: string;
  filename: string;
  passages: Passage[];
  typeKeys: string[];
}

export interface ClassifyResult {
  typeKey: string | null;
  confidence: number;
}

export interface EvidencePassage {
  anchorId: string;
  versionId: string;
  documentId: string;
  documentTitle?: string | null;
  /** The document's own date, which is what a timeline is ordered by. */
  documentDate?: string | null;
  pageNo?: number | null;
  sheetName?: string | null;
  cellRange?: string | null;
  text: string;
}

export interface GenerateInput {
  workspaceId: string;
  question: string;
  outputKind: string;
  templateKey?: string | null;
  /** The only passages the answer may rest on. */
  evidence: EvidencePassage[];
}

export type ClaimSupportState = 'supported' | 'partial' | 'conflicting' | 'insufficient';

export interface GeneratedClaim {
  body: string;
  supportState: ClaimSupportState;
  /** anchor ids from the evidence this claim rests on; empty means it rests on nothing. */
  citations: string[];
}

export interface GenerateResult {
  modelKey: string | null;
  claims: GeneratedClaim[];
}

export interface AiServiceClient {
  ocr(input: OcrInput): Promise<OcrResult>;
  extract(input: ExtractInput): Promise<ExtractedValue[]>;
  embed(texts: string[]): Promise<number[][]>;
  classify(input: ClassifyInput): Promise<ClassifyResult>;
  generate(input: GenerateInput): Promise<GenerateResult>;
}
