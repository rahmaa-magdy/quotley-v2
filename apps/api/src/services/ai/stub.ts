import { createHash } from 'node:crypto';
import type {
  AiServiceClient,
  ClassifyInput,
  ClassifyResult,
  ExtractInput,
  ExtractedValue,
  GenerateInput,
  GenerateResult,
  GeneratedClaim,
  OcrInput,
  OcrResult,
} from './types.js';

/**
 Stub for ai testing
 */

const SYNTHETIC_INVOICE = [
  'ACME TRADING LLC',
  'Tax invoice',
  'Invoice number: INV-2026-0042',
  'Issue date: 2026-12-01',
  'Vendor: Acme Trading LLC',
  'Subtotal: 1150.00 EGP',
  'Total: 1250.00 EGP',
];

function digestOf(input: string): string {
  return createHash('sha256').update(input).digest('hex');
}

function isSpreadsheet(mediaType: string): boolean {
  return (
    mediaType.includes('spreadsheetml') ||
    mediaType === 'text/csv' ||
    mediaType.includes('excel')
  );
}

/**
 * The stand-in answer: one claim per passage it was given, each citing that
 * passage, and a closing claim that says it rests on nothing. It is not an
 * answer; it is a shape the pipeline, the claims, the citations and the
 * support states can be built and tested against.
 */
function firstLines(text: string, lines = 2): string {
  return text
    .split('\n')
    .filter((line) => line.trim().length > 0)
    .slice(0, lines)
    .join(' ')
    .slice(0, 240);
}

function stubClaims(input: GenerateInput): GenerateResult {
  const claims: GeneratedClaim[] = [];

  if (input.outputKind === 'comparison') {
    for (const passage of input.evidence.slice(0, 6)) {
      claims.push({
        body: `${passage.documentTitle ?? 'The document'} says: ${firstLines(passage.text)}`,
        supportState: 'supported',
        citations: [passage.anchorId],
      });
    }
    claims.push({
      body: 'No passage in the documents this comparison could read puts the same field side by side, so the comparison is incomplete.',
      supportState: 'insufficient',
      citations: [],
    });
    return { modelKey: 'stub-generator', claims };
  }

  if (input.outputKind === 'timeline') {
    for (const passage of input.evidence.slice(0, 6)) {
      claims.push({
        body: `${passage.documentDate ?? 'Undated'}: ${passage.documentTitle ?? 'a document'} - ${firstLines(passage.text, 1)}`,
        supportState: passage.documentDate ? 'supported' : 'partial',
        citations: [passage.anchorId],
      });
    }
    return { modelKey: 'stub-generator', claims };
  }

  for (const passage of input.evidence.slice(0, 5)) {
    claims.push({
      body: firstLines(passage.text),
      supportState: 'supported',
      citations: [passage.anchorId],
    });
  }

  claims.push({
    body: 'No other passage in the documents this answer could read covers the rest of the question.',
    supportState: 'insufficient',
    citations: [],
  });

  return { modelKey: 'stub-generator', claims };
}

export function createStubAiClient(options: { failOcrTimes?: number } = {}): AiServiceClient {
  let ocrCalls = 0;

  return {
    async ocr(input: OcrInput): Promise<OcrResult> {
      ocrCalls += 1;
      if (options.failOcrTimes && ocrCalls <= options.failOcrTimes) {
        throw new Error('stub OCR failure: the page could not be read');
      }

      const stamp = digestOf(`${input.versionId}:${input.filename}`).slice(0, 8);

      if (isSpreadsheet(input.mediaType)) {
        return {
          method: 'text',
          engine: 'stub',
          passages: [
            {
              sheetName: 'Sheet1',
              cellRange: 'A1:D7',
              sectionLabel: 'rows',
              text: SYNTHETIC_INVOICE.join('\n'),
            },
          ],
        };
      }

      return {
        method: 'ocr',
        engine: 'stub',
        passages: [
          {
            pageNo: 1,
            sectionLabel: 'header',
            text: `Document ${stamp}\n${SYNTHETIC_INVOICE.slice(0, 3).join('\n')}`,
          },
          {
            pageNo: 2,
            sectionLabel: 'totals',
            text: SYNTHETIC_INVOICE.slice(3).join('\n'),
          },
        ],
      };
    },

    async extract(input: ExtractInput): Promise<ExtractedValue[]> {
      const schema = input.fieldSchema as
        | { fields?: { key: string; type?: string; unit?: string }[] }
        | undefined;
      const fields = schema?.fields ?? [];
      const text = input.passages.map((passage) => passage.text).join('\n');

      const results: ExtractedValue[] = [];

      for (const [index, field] of fields.entries()) {
        const passageIndex = Math.min(input.passages.length - 1, index % Math.max(1, input.passages.length));
        const line = text
          .split('\n')
          .find((candidate) => candidate.toLowerCase().includes(field.key.split('_')[0] ?? ''));

        const rawValue = line ?? `${field.key}: not found`;

        if (field.type === 'number') {
          const amount = /([0-9]+(?:\.[0-9]+)?)/.exec(rawValue)?.[1];
          results.push({
            passageIndex,
            fieldKey: field.key,
            rawValue,
            valueNumber: amount ? Number.parseFloat(amount) : null,
            currencyCode: 'EGP',
            confidence: 0.82,
          });
          continue;
        }

        if (field.type === 'date') {
          const date = /(\d{4}-\d{2}-\d{2})/.exec(rawValue)?.[1];
          results.push({
            passageIndex,
            fieldKey: field.key,
            rawValue,
            valueDate: date ?? null,
            confidence: 0.9,
          });
          continue;
        }

        const value = rawValue.includes(':') ? rawValue.split(':').slice(1).join(':').trim() : rawValue;
        results.push({
          passageIndex,
          fieldKey: field.key,
          rawValue,
          valueText: value,
          confidence: 0.75,
        });
      }

      return results;
    },

    async embed(texts: string[]): Promise<number[][]> {
      return texts.map((text) => {
        const digest = createHash('sha256').update(text).digest();
        return Array.from({ length: 8 }, (_, index) =>
          Number.parseFloat(((digest[index] ?? 0) / 255).toFixed(6)),
        );
      });
    },

    async generate(input: GenerateInput): Promise<GenerateResult> {
      return stubClaims(input);
    },

    async classify(input: ClassifyInput): Promise<ClassifyResult> {
      const text = input.passages.map((passage) => passage.text).join(' ').toLowerCase();
      const guess = input.typeKeys.find((key) => text.includes(key.replace(/_/g, ' ')) || text.includes(key));
      if (guess) {
        return { typeKey: guess, confidence: 0.88 };
      }
      if (text.includes('invoice')) {
        return { typeKey: 'invoice', confidence: 0.8 };
      }
      return { typeKey: null, confidence: 0 };
    },
  };
}
