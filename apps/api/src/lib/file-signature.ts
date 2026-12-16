/**
File Type Validation ==> it check the FileSignature if it's not allowe then reject it
 */

export interface FileSignature {
  mediaType: string;
  family: 'pdf' | 'png' | 'jpeg' | 'tiff' | 'zip';
}

const SIGNATURES: { bytes: number[]; mediaType: string; family: FileSignature['family'] }[] = [
  { bytes: [0x25, 0x50, 0x44, 0x46, 0x2d], mediaType: 'application/pdf', family: 'pdf' }, // %PDF-
  { bytes: [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], mediaType: 'image/png', family: 'png' },
  { bytes: [0xff, 0xd8, 0xff], mediaType: 'image/jpeg', family: 'jpeg' },
  { bytes: [0x49, 0x49, 0x2a, 0x00], mediaType: 'image/tiff', family: 'tiff' },
  { bytes: [0x4d, 0x4d, 0x00, 0x2a], mediaType: 'image/tiff', family: 'tiff' },
];

const ZIP_SIGNATURE = [0x50, 0x4b, 0x03, 0x04];

const ZIP_MEDIA_TYPES: Record<string, string> = {
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': 'docx',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': 'xlsx',
  'application/vnd.openxmlformats-officedocument.presentationml.presentation': 'pptx',
};

export const ALLOWED_MEDIA_TYPES = [
  'application/pdf',
  'image/png',
  'image/jpeg',
  'image/tiff',
  ...Object.keys(ZIP_MEDIA_TYPES),
];

function startsWith(bytes: Buffer, signature: number[]): boolean {
  if (bytes.length < signature.length) return false;
  return signature.every((byte, index) => bytes[index] === byte);
}

export function sniffFile(bytes: Buffer, declaredMediaType?: string): FileSignature | null {
  if (bytes.length === 0) return null;

  for (const candidate of SIGNATURES) {
    if (startsWith(bytes, candidate.bytes)) {
      return { mediaType: candidate.mediaType, family: candidate.family };
    }
  }

  if (startsWith(bytes, ZIP_SIGNATURE)) {
    const declared = declaredMediaType?.split(';')[0]?.trim().toLowerCase();
    const officeKind = declared ? ZIP_MEDIA_TYPES[declared] : undefined;
    if (declared && officeKind) {
      return { mediaType: declared, family: 'zip' };
    }
    return null;
  }

  return null;
}

export function describeBytes(bytes: Buffer): string {
  if (bytes.length >= 2 && bytes[0] === 0x4d && bytes[1] === 0x5a) {
    return 'a Windows executable';
  }
  if (bytes.length >= 4 && bytes[0] === 0x7f && bytes[1] === 0x45 && bytes[2] === 0x4c && bytes[3] === 0x46) {
    return 'an ELF executable';
  }
  return 'an unrecognised file format';
}
