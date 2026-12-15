import crypto from 'node:crypto';
import * as pdfjsLib from 'pdfjs-dist/legacy/build/pdf.mjs';
import {
  cleanRegNoDigits,
  type NormalizedReadmissionEntry,
  type ParsedReadmissionOrder,
} from '../src/utils/readmission.ts';
import { parseImageLocally, parsePdfLocally } from './localPdfExtractor.ts';

export interface OrderVerificationResult {
  verified: boolean;
  isOriginalDocument: boolean;
  sha256: string;
  checks: string[];
  failureReason?: string;
  extractedOrder?: ParsedReadmissionOrder;
}

const ORIGINAL_DOC_MIMES = new Set([
  'application/pdf',
  'image/png',
  'image/jpeg',
  'image/jpg',
  'image/webp',
]);

export function verifyOriginalDocumentMagicBytes(
  buffer: Buffer,
  mimeType: string,
  fileName: string,
): { ok: boolean; normalizedMime: string; reason?: string } {
  const m = String(mimeType || '').trim().toLowerCase();
  const ext = String(fileName || '').toLowerCase().split('.').pop() || '';
  const normalizedMime =
    ORIGINAL_DOC_MIMES.has(m)
      ? m === 'image/jpg'
        ? 'image/jpeg'
        : m
      : ext === 'pdf'
        ? 'application/pdf'
        : ext === 'png'
          ? 'image/png'
          : ext === 'jpg' || ext === 'jpeg'
            ? 'image/jpeg'
            : ext === 'webp'
              ? 'image/webp'
              : '';

  if (!normalizedMime) {
    return {
      ok: false,
      normalizedMime: '',
      reason:
        'Only an original university PDF or scan image (.pdf, .png, .jpg, .webp) is accepted to reinstate Discontinued students.',
    };
  }

  if (buffer.length < 512) {
    return {
      ok: false,
      normalizedMime,
      reason: 'Uploaded document is too small to be a valid university order copy.',
    };
  }

  if (normalizedMime === 'application/pdf') {
    const header = buffer.subarray(0, 8).toString('latin1');
    if (!header.startsWith('%PDF-')) {
      return {
        ok: false,
        normalizedMime,
        reason: 'Uploaded file does not have a valid PDF signature (%PDF-). Upload the original PDF.',
      };
    }
    return { ok: true, normalizedMime };
  }

  if (normalizedMime === 'image/png') {
    const isPng =
      buffer.length >= 8 &&
      buffer[0] === 0x89 &&
      buffer[1] === 0x50 &&
      buffer[2] === 0x4e &&
      buffer[3] === 0x47;
    if (!isPng) {
      return { ok: false, normalizedMime, reason: 'Invalid PNG image header.' };
    }
    return { ok: true, normalizedMime };
  }

  if (normalizedMime === 'image/jpeg') {
    const isJpg = buffer.length >= 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff;
    if (!isJpg) {
      return { ok: false, normalizedMime, reason: 'Invalid JPEG image header.' };
    }
    return { ok: true, normalizedMime };
  }

  if (normalizedMime === 'image/webp') {
    const riff = buffer.subarray(0, 4).toString('latin1') === 'RIFF';
    const webp = buffer.subarray(8, 12).toString('latin1') === 'WEBP';
    if (!riff || !webp) {
      return { ok: false, normalizedMime, reason: 'Invalid WebP image header.' };
    }
    return { ok: true, normalizedMime };
  }

  return { ok: false, normalizedMime, reason: 'Unsupported document format.' };
}

async function extractRawPdfHeaderText(pdfBuffer: Buffer): Promise<string> {
  const loadingTask = pdfjsLib.getDocument({
    data: new Uint8Array(pdfBuffer),
    useSystemFonts: true,
    verbosity: pdfjsLib.VerbosityLevel.ERRORS,
  });
  try {
    const doc = await loadingTask.promise;
    const chunks: string[] = [];
    const maxPages = Math.min(doc.numPages, 4);
    for (let p = 1; p <= maxPages; p++) {
      const page = await doc.getPage(p);
      const tc = await page.getTextContent();
      chunks.push((tc.items as Array<{ str?: string }>).map((it) => it.str || '').join(' '));
    }
    return chunks.join('\n');
  } catch {
    return '';
  } finally {
    try {
      await loadingTask.destroy();
    } catch {
      // ignore
    }
  }
}

export async function verifyReadmissionOrderDocument(input: {
  buffer: Buffer;
  mimeType: string;
  fileName: string;
  defaultAcademicYear: string;
  preExtractedOrder?: ParsedReadmissionOrder;
}): Promise<OrderVerificationResult> {
  const sha256 = crypto.createHash('sha256').update(input.buffer).digest('hex');
  const checks: string[] = [];

  const magic = verifyOriginalDocumentMagicBytes(input.buffer, input.mimeType, input.fileName);
  if (!magic.ok) {
    return {
      verified: false,
      isOriginalDocument: false,
      sha256,
      checks,
      failureReason: magic.reason,
    };
  }
  checks.push(`Valid original ${magic.normalizedMime === 'application/pdf' ? 'PDF' : 'scan image'} file header`);

  let extractedOrder: ParsedReadmissionOrder;
  try {
    extractedOrder =
      input.preExtractedOrder ||
      (magic.normalizedMime === 'application/pdf'
        ? await parsePdfLocally(input.buffer, input.fileName, input.defaultAcademicYear)
        : await parseImageLocally(input.buffer, input.fileName, input.defaultAcademicYear));
  } catch {
    return {
      verified: false,
      isOriginalDocument: false,
      sha256,
      checks,
      failureReason:
        'Uploaded file appears corrupted or malformed and could not be verified as an original university order.',
    };
  }

  // Combine extracted metadata, rows, and raw PDF header/footer text for authenticity verification
  const rawPdfText =
    magic.normalizedMime === 'application/pdf' ? await extractRawPdfHeaderText(input.buffer) : '';
  const corpus = [
    extractedOrder.orderNo,
    extractedOrder.orderDate,
    extractedOrder.academicYear,
    extractedOrder.subject,
    rawPdfText,
    ...extractedOrder.entries.map(
      (e) => `${e.regNo} ${e.studentName} ${e.prevCollege} ${e.targetCollege} ${e.remarks}`,
    ),
  ]
    .join('\n')
    .replace(/\s+/g, ' ');

  const hasUniversityAuthority =
    /ADIKAVI\s*NANNAYA|\bAKNU\b|COLLEGE\s+DEVELOPMENT\s+COUNCIL|\bDEAN\s+CDC\b|VICE[-\s]*CHANCELLOR|UNIVERSITY/i.test(
      corpus,
    );
  const hasOrderReference =
    /No\.?\s*AKNU|\/CDC\/|Order\s+issued|Proceedings|Ref\s*:|Sub\s*:|Dt\.|Date\s*:/i.test(corpus) ||
    Boolean(extractedOrder.orderNo && extractedOrder.orderNo.length >= 6);
  const hasReadmissionKeyword =
    /Readmission|Break\s+of\s+Study|On\s*TC|Transfer|Eligible\s+for\s+[IVX0-9]+\s+Sem/i.test(corpus);
  const hasValidEntries = extractedOrder.entries.length > 0;

  if (hasUniversityAuthority) checks.push('Official university / CDC authority header detected');
  if (hasOrderReference) checks.push('Proceedings / order reference & date detected');
  if (hasReadmissionKeyword) checks.push('Readmission / Break of Study / On-TC proceedings verified');
  if (hasValidEntries) checks.push(`${extractedOrder.entries.length} student row(s) extracted from original copy`);

  const missing: string[] = [];
  if (!hasUniversityAuthority) missing.push('official University / AKNU CDC authority header');
  if (!hasOrderReference) missing.push('official proceedings / order number or date');
  if (!hasReadmissionKeyword) missing.push('Readmission / Break of Study / On-TC approval wording');
  if (!hasValidEntries) missing.push('at least one readable student readmission row');

  if (missing.length > 0) {
    return {
      verified: false,
      isOriginalDocument: true,
      sha256,
      checks,
      extractedOrder,
      failureReason: `Uploaded document could not be verified as an official university readmission order (missing: ${missing.join(', ')}).`,
    };
  }

  return {
    verified: true,
    isOriginalDocument: true,
    sha256,
    checks,
    extractedOrder,
  };
}

function editDistanceAtMostOne(a: string, b: string): boolean {
  if (a === b) return true;
  if (Math.abs(a.length - b.length) > 1) return false;
  if (a.length === b.length) {
    let diff = 0;
    for (let i = 0; i < a.length; i++) {
      if (a[i] !== b[i]) diff++;
      if (diff > 1) return false;
    }
    return diff <= 1;
  }
  const [short, long] = a.length < b.length ? [a, b] : [b, a];
  let i = 0;
  let j = 0;
  let diffs = 0;
  while (i < short.length && j < long.length) {
    if (short[i] === long[j]) {
      i++;
      j++;
    } else {
      diffs++;
      if (diffs > 1) return false;
      j++;
    }
  }
  return true;
}

function nameTokensMatch(studentName: string, entryName: string): boolean {
  const norm = (s: string) =>
    s
      .toLowerCase()
      .replace(/[^a-z\s]/g, ' ')
      .split(/\s+/)
      .filter((t) => t.length >= 2);
  const a = norm(studentName);
  const b = norm(entryName);
  if (a.length === 0 || b.length === 0) return false;
  const setB = new Set(b);
  let overlap = 0;
  for (const tok of a) {
    if (setB.has(tok)) overlap++;
  }
  const minRequired = Math.min(2, a.length, b.length);
  return overlap >= minRequired;
}

export function isStudentVerifiedInOrderEntries(
  student: { regNo: string; fullName: string },
  entries: NormalizedReadmissionEntry[],
): boolean {
  const targetReg = cleanRegNoDigits(student.regNo);
  for (const entry of entries) {
    // Only entries belonging to RGIL (readmission or transfer-in) can reinstate an RGIL student
    if (entry.direction === 'other_college' || entry.direction === 'transfer_out_rgil') {
      continue;
    }
    const entryReg = cleanRegNoDigits(entry.regNo);
    if (targetReg.length >= 8 && entryReg.length >= 8) {
      if (entryReg === targetReg || editDistanceAtMostOne(entryReg, targetReg)) {
        return true;
      }
    }
    if (nameTokensMatch(student.fullName, entry.studentName)) {
      return true;
    }
  }
  return false;
}
