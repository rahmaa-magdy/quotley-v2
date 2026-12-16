export interface MultipartFile {
  buffer: Buffer;
  filename: string;
  contentType: string;
}

export interface MultipartField {
  name: string;
  value: string;
}

/** Builds a multipart/form-data body for app.inject. */
export function multipartBody(
  file: { name: string; file: MultipartFile },
  fields: MultipartField[] = [],
): { payload: Buffer; headers: Record<string, string> } {
  const boundary = `----quotelytest${Math.random().toString(16).slice(2)}`;
  const chunks: Buffer[] = [];

  for (const field of fields) {
    chunks.push(
      Buffer.from(
        `--${boundary}\r\nContent-Disposition: form-data; name="${field.name}"\r\n\r\n${field.value}\r\n`,
      ),
    );
  }

  chunks.push(
    Buffer.from(
      `--${boundary}\r\nContent-Disposition: form-data; name="${file.name}"; filename="${file.file.filename}"\r\n` +
        `Content-Type: ${file.file.contentType}\r\n\r\n`,
    ),
  );
  chunks.push(file.file.buffer);
  chunks.push(Buffer.from(`\r\n--${boundary}--\r\n`));

  return {
    payload: Buffer.concat(chunks),
    headers: { 'content-type': `multipart/form-data; boundary=${boundary}` },
  };
}

/**
 * A PDF with one blank page and no text operators at all: exactly what a
 * scanner produces before OCR, and a file no rule here may reject.
 */
export function imageOnlyPdf(marker = 'scan'): Buffer {
  return Buffer.from(
    [
      '%PDF-1.4',
      `% ${marker}`,
      '1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj',
      '2 0 obj<</Type/Pages/Kids[3 0 R]/Count 1>>endobj',
      '3 0 obj<</Type/Page/Parent 2 0 R/MediaBox[0 0 595 842]>>endobj',
      'trailer<</Root 1 0 R>>',
      '%%EOF',
    ].join('\n'),
    'latin1',
  );
}

/** A Windows executable header: the renamed .exe of the checklist. */
export function fakeExecutable(): Buffer {
  return Buffer.concat([Buffer.from('MZ\x90\x00', 'latin1'), Buffer.alloc(512, 0x41)]);
}

export function pngBytes(): Buffer {
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    Buffer.alloc(64, 0x00),
  ]);
}
