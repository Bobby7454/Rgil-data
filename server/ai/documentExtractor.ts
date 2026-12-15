/**
 * Layer 7: Offline Multi-Format Document Intelligence Extractor
 * (PDF + Word .docx + Scanned OCR + Spreadsheets + Plain Text)
 *
 * Features:
 * - Reads all accessible pages across PDFs, Word (.docx), Excel/CSV, scanned images, and text.
 * - Preserves table rows, headings, footnotes, and original wording.
 * - Distinguishes actual content from standalone page numbers, repeated running
 *   headers/footers, and extraction artifacts.
 * - Strictly local & offline with strict memory/size limits (zero cloud APIs).
 */

import crypto from 'node:crypto';
import { inflateRawSync } from 'node:zlib';
import * as pdfjsLib from 'pdfjs-dist/legacy/build/pdf.mjs';
import { createWorker } from 'tesseract.js';
import * as XLSX from 'xlsx';
import type { UploadedAttachmentInput } from './types.ts';

export interface ExtractedDocumentContent {
  fileName: string;
  fileType: 'pdf' | 'docx' | 'spreadsheet' | 'image' | 'text';
  pageCount: number;
  wordCount: number;
  fullText: string;
  headings: string[];
  tablePreviewRows: Array<Record<string, string>>;
  extractedVia: 'pdf-text' | 'docx-xml' | 'ocr-local' | 'spreadsheet' | 'plain-text';
  cached?: boolean;
}

const MAX_UPLOAD_BYTES = 14 * 1024 * 1024; // 14 MB upload cap
const MAX_DOCX_XML_BYTES = 12 * 1024 * 1024; // 12 MB uncompressed XML safety cap (anti zip-bomb)
const MAX_DOC_CACHE_ENTRIES = 24;
const extractedDocCache = new Map<string, ExtractedDocumentContent>();

function getCachedExtractedDoc(hash: string): ExtractedDocumentContent | null {
  const hit = extractedDocCache.get(hash);
  if (!hit) return null;
  extractedDocCache.delete(hash);
  extractedDocCache.set(hash, hit);
  return { ...hit, cached: true };
}

function setCachedExtractedDoc(hash: string, doc: ExtractedDocumentContent): void {
  if (extractedDocCache.size >= MAX_DOC_CACHE_ENTRIES) {
    const oldest = extractedDocCache.keys().next().value;
    if (oldest) extractedDocCache.delete(oldest);
  }
  extractedDocCache.set(hash, { ...doc, cached: false });
}

export function decodeBase64Upload(dataBase64: string): Buffer {
  const trimmed = String(dataBase64 || '').trim();
  if (!trimmed) throw new Error('Uploaded file data is empty.');
  const body =
    trimmed.startsWith('data:') && trimmed.includes(',')
      ? trimmed.slice(trimmed.indexOf(',') + 1)
      : trimmed;
  const cleaned = body.replace(/\s+/g, '');
  if (!cleaned || !/^[A-Za-z0-9+/=]+$/.test(cleaned)) {
    throw new Error('Invalid base64 file encoding.');
  }
  const buf = Buffer.from(cleaned, 'base64');
  if (buf.length === 0) throw new Error('Uploaded file is empty.');
  if (buf.length > MAX_UPLOAD_BYTES) {
    throw new Error('File exceeds the 14 MB local processing limit.');
  }
  return buf;
}

function detectFileKind(
  fileName: string,
  mimeType: string,
  buf: Buffer,
): 'pdf' | 'docx' | 'spreadsheet' | 'image' | 'text' {
  const lowName = fileName.toLowerCase();
  const lowMime = mimeType.toLowerCase();

  if (buf.length >= 4 && buf.subarray(0, 4).toString('ascii') === '%PDF') {
    return 'pdf';
  }
  if (lowName.endsWith('.pdf') || lowMime.includes('pdf')) {
    return 'pdf';
  }
  if (
    lowName.endsWith('.docx') ||
    lowMime.includes('wordprocessingml') ||
    lowMime.includes('msword')
  ) {
    return 'docx';
  }
  if (
    lowName.endsWith('.xlsx') ||
    lowName.endsWith('.xls') ||
    lowName.endsWith('.csv') ||
    lowMime.includes('spreadsheet') ||
    lowMime.includes('excel') ||
    lowMime.includes('csv')
  ) {
    return 'spreadsheet';
  }
  if (
    lowName.endsWith('.png') ||
    lowName.endsWith('.jpg') ||
    lowName.endsWith('.jpeg') ||
    lowName.endsWith('.webp') ||
    lowMime.startsWith('image/')
  ) {
    return 'image';
  }
  return 'text';
}

function decodeXmlEntities(raw: string): string {
  return raw
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, code) => {
      const n = Number(code);
      return Number.isFinite(n) ? String.fromCharCode(n) : '';
    });
}

/**
 * Pure Node ZIP reader for `.docx` files (reads only `word/document.xml` in memory
 * with strict uncompressed size checks — zero shell commands, zero temp files).
 */
function extractDocxXmlText(buf: Buffer): { text: string; tablePreviewRows: Array<Record<string, string>> } {
  // Find ZIP End of Central Directory (PK\x05\x06)
  let eocdOffset = -1;
  const minPos = Math.max(0, buf.length - 65557);
  for (let i = buf.length - 22; i >= minPos; i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      eocdOffset = i;
      break;
    }
  }
  if (eocdOffset < 0) {
    throw new Error('Invalid Word (.docx) archive structure.');
  }

  const cdEntries = buf.readUInt16LE(eocdOffset + 10);
  const cdOffset = buf.readUInt32LE(eocdOffset + 16);
  let pos = cdOffset;
  let documentXml = '';

  for (let i = 0; i < cdEntries && pos + 46 <= buf.length; i++) {
    if (buf.readUInt32LE(pos) !== 0x02014b50) break;
    const compressionMethod = buf.readUInt16LE(pos + 10);
    const compressedSize = buf.readUInt32LE(pos + 20);
    const uncompressedSize = buf.readUInt32LE(pos + 24);
    const nameLen = buf.readUInt16LE(pos + 28);
    const extraLen = buf.readUInt16LE(pos + 30);
    const commentLen = buf.readUInt16LE(pos + 32);
    const localHeaderOffset = buf.readUInt32LE(pos + 42);
    const entryName = buf.subarray(pos + 46, pos + 46 + nameLen).toString('utf8');
    pos += 46 + nameLen + extraLen + commentLen;

    if (entryName === 'word/document.xml') {
      if (uncompressedSize > MAX_DOCX_XML_BYTES || compressedSize > MAX_UPLOAD_BYTES) {
        throw new Error('Word document XML exceeds safe local memory limit.');
      }
      if (localHeaderOffset + 30 > buf.length || buf.readUInt32LE(localHeaderOffset) !== 0x04034b50) {
        break;
      }
      const lNameLen = buf.readUInt16LE(localHeaderOffset + 26);
      const lExtraLen = buf.readUInt16LE(localHeaderOffset + 28);
      const dataStart = localHeaderOffset + 30 + lNameLen + lExtraLen;
      const slice = buf.subarray(dataStart, dataStart + compressedSize);
      const xmlBuf =
        compressionMethod === 0
          ? slice
          : compressionMethod === 8
            ? inflateRawSync(slice, { maxOutputLength: MAX_DOCX_XML_BYTES })
            : null;
      if (xmlBuf) {
        documentXml = xmlBuf.toString('utf8');
      }
      break;
    }
  }

  if (!documentXml) {
    throw new Error('Could not locate readable content inside the Word (.docx) document.');
  }

  // Extract tables cleanly alongside paragraphs so layout relationships remain intact
  const lines: string[] = [];
  const tablePreviewRows: Array<Record<string, string>> = [];

  // Process top-level body blocks: tables (<w:tbl>) and paragraphs (<w:p>)
  const tableMatches = documentXml.match(/<w:tbl\b[\s\S]*?<\/w:tbl>/g) || [];
  for (const tblXml of tableMatches.slice(0, 6)) {
    const trMatches = tblXml.match(/<w:tr\b[\s\S]*?<\/w:tr>/g) || [];
    const parsedRows: string[][] = [];
    for (const tr of trMatches.slice(0, 120)) {
      const tcMatches = tr.match(/<w:tc\b[\s\S]*?<\/w:tc>/g) || [];
      const cells = tcMatches.map((tc) => {
        const textParts = Array.from(tc.matchAll(/<w:t\b[^>]*>([\s\S]*?)<\/w:t>/g)).map((m) =>
          decodeXmlEntities(m[1]),
        );
        return textParts.join('').replace(/\s+/g, ' ').trim();
      });
      if (cells.some(Boolean)) parsedRows.push(cells);
    }
    if (parsedRows.length >= 2 && tablePreviewRows.length === 0) {
      const headers = parsedRows[0].map((h, idx) => h || `Column_${idx + 1}`);
      for (const r of parsedRows.slice(1, 21)) {
        const obj: Record<string, string> = {};
        headers.slice(0, 10).forEach((h, idx) => {
          obj[h] = (r[idx] || '').slice(0, 120);
        });
        tablePreviewRows.push(obj);
      }
    }
  }

  // Extract full document text preserving paragraph breaks and table row pipes
  const normalizedXml = documentXml
    .replace(/<w:tc\b[^>]*>/g, ' | ')
    .replace(/<\/w:tr>/g, '\n')
    .replace(/<\/w:p>/g, '\n')
    .replace(/<w:tab\/>/g, '  ')
    .replace(/<w:br\b[^>]*\/>/g, '\n');

  const rawText = decodeXmlEntities(normalizedXml.replace(/<[^>]+>/g, ''))
    .split('\n')
    .map((l) => l.replace(/^\s*\|\s*/, '').replace(/\s+\|\s*$/, '').replace(/[ \t]{2,}/g, ' ').trim())
    .filter(Boolean);

  lines.push(...rawText);
  return {
    text: cleanDocumentNoise(lines.join('\n')),
    tablePreviewRows,
  };
}

/**
 * Strips standalone page numbers, repeated running headers/footers, and UI/scanner
 * artifacts while preserving real headings, tables, footnotes, and original wording.
 */
function cleanDocumentNoise(raw: string): string {
  const pages = raw.split(/\n--- Page \d+ ---\n/);
  const lineFreqAcrossPages = new Map<string, number>();

  if (pages.length >= 3) {
    for (const page of pages) {
      const seenOnPage = new Set<string>();
      for (const line of page.split('\n').map((l) => l.trim()).filter(Boolean)) {
        if (line.length <= 90) seenOnPage.add(line);
      }
      for (const line of seenOnPage) {
        lineFreqAcrossPages.set(line, (lineFreqAcrossPages.get(line) || 0) + 1);
      }
    }
  }

  const repeatedHeaderFooter = new Set<string>();
  if (pages.length >= 3) {
    for (const [line, freq] of lineFreqAcrossPages.entries()) {
      // Lines repeating identically on >= 75% of pages that aren't table headers
      if (freq >= Math.ceil(pages.length * 0.75) && !/\b(s\.?no|regd|name|subject|date|paper)\b/i.test(line)) {
        repeatedHeaderFooter.add(line);
      }
    }
  }

  const cleanedLines = raw
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((line) => {
      if (!line) return false;
      // Standalone page numbers ("Page 1 of 5", "- 2 -", "3 / 10")
      if (/^(?:page\s*\d+(?:\s*(?:of|\/)\s*\d+)?|[-–—]?\s*\d{1,3}\s*[-–—]?|\d{1,3}\s*\/\s*\d{1,3})$/i.test(line)) {
        return false;
      }
      // Browser/print UI artifacts ("about:blank", "Print", "Close", "http://localhost...")
      if (/^(?:about:blank|print|close|back to top|https?:\/\/(?:localhost|127\.0\.0\.1)[^\s]*)$/i.test(line)) {
        return false;
      }
      if (repeatedHeaderFooter.has(line)) return false;
      return true;
    });

  return cleanedLines.join('\n').trim();
}

function extractHeadings(text: string): string[] {
  const lines = text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.length >= 4 && l.length <= 120);
  const out: string[] = [];
  for (const line of lines) {
    if (
      /^#{1,4}\s+/.test(line) ||
      /^(?:ADIKAVI|RAJIV|UNIVERSITY|CIRCULAR|NOTIFICATION|PROCEEDINGS|TIME\s*TABLE|SYLLABUS|REGULATION|ORDER|SUBJECT|REF)/i.test(
        line,
      ) ||
      (line === line.toUpperCase() && /[A-Z]{4,}/.test(line) && line.length <= 95)
    ) {
      const cleaned = line.replace(/^#{1,4}\s+/, '').trim();
      if (!out.includes(cleaned)) out.push(cleaned);
      if (out.length >= 12) break;
    }
  }
  return out;
}

async function extractPdfTextWithPdfjs(buf: Buffer): Promise<{ text: string; pageCount: number }> {
  const loadingTask = pdfjsLib.getDocument({
    data: new Uint8Array(buf),
    useSystemFonts: true,
  });
  const pdf = await loadingTask.promise;
  const maxPages = Math.min(pdf.numPages, 40);
  const pageTexts: string[] = new Array(maxPages);

  type TextItem = { str?: string; transform?: number[]; hasEOL?: boolean };
  const extractSinglePage = async (p: number): Promise<string> => {
    const page = await pdf.getPage(p);
    const content = await page.getTextContent();
    const items = (content.items as TextItem[]).filter((i) => typeof i.str === 'string');

    // Group positioned items by vertical line (y coordinate) so tables stay readable
    const lineBuckets = new Map<number, Array<{ x: number; text: string }>>();
    for (const item of items) {
      const str = String(item.str || '').trim();
      if (!str) continue;
      const x = Array.isArray(item.transform) ? Number(item.transform[4] || 0) : 0;
      const y = Array.isArray(item.transform) ? Math.round(Number(item.transform[5] || 0) / 4) * 4 : 0;
      const bucket = lineBuckets.get(y) || [];
      bucket.push({ x, text: str });
      lineBuckets.set(y, bucket);
    }

    const sortedYs = Array.from(lineBuckets.keys()).sort((a, b) => b - a);
    const lines = sortedYs.map((y) =>
      (lineBuckets.get(y) || [])
        .sort((a, b) => a.x - b.x)
        .map((w) => w.text)
        .join(' '),
    );
    return `--- Page ${p} ---\n${lines.join('\n')}`;
  };

  // Bounded parallel batches of 4 pages for faster multi-page PDF reading without RAM spikes
  const BATCH_SIZE = 4;
  for (let start = 1; start <= maxPages; start += BATCH_SIZE) {
    const batchNums: number[] = [];
    for (let p = start; p < start + BATCH_SIZE && p <= maxPages; p++) {
      batchNums.push(p);
    }
    const results = await Promise.all(batchNums.map((p) => extractSinglePage(p)));
    for (let i = 0; i < batchNums.length; i++) {
      pageTexts[batchNums[i] - 1] = results[i];
    }
  }

  return {
    text: cleanDocumentNoise(pageTexts.join('\n\n')),
    pageCount: pdf.numPages,
  };
}

async function extractImageWithOcr(buf: Buffer): Promise<string> {
  const worker = await createWorker('eng');
  try {
    const result = await worker.recognize(buf);
    return cleanDocumentNoise(String(result.data?.text || ''));
  } finally {
    await worker.terminate();
  }
}

export async function extractUploadedDocument(
  attachment: UploadedAttachmentInput,
): Promise<ExtractedDocumentContent> {
  const safeName =
    String(attachment.fileName || 'uploaded_document')
      .replace(/\\/g, '/')
      .split('/')
      .pop()
      ?.replace(/[\r\n\t\0]/g, '')
      .trim()
      .slice(0, 140) || 'uploaded_document';

  const buf = decodeBase64Upload(attachment.dataBase64);
  const fileType = detectFileKind(safeName, String(attachment.mimeType || ''), buf);
  const contentHash = crypto.createHash('sha256').update(fileType).update(buf).digest('hex');

  const cached = getCachedExtractedDoc(contentHash);
  if (cached) {
    return { ...cached, fileName: safeName };
  }

  let extracted: ExtractedDocumentContent;

  if (fileType === 'docx') {
    const { text, tablePreviewRows } = extractDocxXmlText(buf);
    const wordCount = text ? text.split(/\s+/).length : 0;
    extracted = {
      fileName: safeName,
      fileType: 'docx',
      pageCount: Math.max(1, Math.ceil(wordCount / 380)),
      wordCount,
      fullText: text,
      headings: extractHeadings(text),
      tablePreviewRows,
      extractedVia: 'docx-xml',
    };
  } else if (fileType === 'spreadsheet') {
    const workbook = XLSX.read(buf, { type: 'buffer' });
    const sheetsText: string[] = [];
    const previewRows: Array<Record<string, string>> = [];

    for (const sheetName of workbook.SheetNames.slice(0, 6)) {
      const sheet = workbook.Sheets[sheetName];
      if (!sheet) continue;
      const rows = XLSX.utils.sheet_to_json<Record<string, unknown>>(sheet, { defval: '' });
      sheetsText.push(`## Sheet: ${sheetName} (${rows.length} rows)`);

      if (rows.length > 0) {
        const cols = Object.keys(rows[0]);
        sheetsText.push(`Columns: ${cols.join(' | ')}`);
        for (const row of rows.slice(0, 120)) {
          const line = cols
            .map((c) => `${c}: ${String(row[c] ?? '').trim()}`)
            .filter((s) => !s.endsWith(': '))
            .join(' | ');
          if (line) sheetsText.push(line);
        }
        if (previewRows.length === 0) {
          for (const row of rows.slice(0, 20)) {
            const clean: Record<string, string> = {};
            for (const c of cols.slice(0, 10)) {
              clean[c] = String(row[c] ?? '').trim().slice(0, 120);
            }
            previewRows.push(clean);
          }
        }
      }
    }

    const fullText = sheetsText.join('\n').trim();
    const wordCount = fullText ? fullText.split(/\s+/).length : 0;
    extracted = {
      fileName: safeName,
      fileType: 'spreadsheet',
      pageCount: workbook.SheetNames.length,
      wordCount,
      fullText,
      headings: workbook.SheetNames.map((s) => `Sheet: ${s}`),
      tablePreviewRows: previewRows,
      extractedVia: 'spreadsheet',
    };
  } else if (fileType === 'image') {
    const ocrText = await extractImageWithOcr(buf);
    const wordCount = ocrText ? ocrText.split(/\s+/).length : 0;
    extracted = {
      fileName: safeName,
      fileType: 'image',
      pageCount: 1,
      wordCount,
      fullText: ocrText,
      headings: extractHeadings(ocrText),
      tablePreviewRows: [],
      extractedVia: 'ocr-local',
    };
  } else if (fileType === 'pdf') {
    const { text, pageCount } = await extractPdfTextWithPdfjs(buf);
    const wordCount = text ? text.split(/\s+/).length : 0;
    extracted = {
      fileName: safeName,
      fileType: 'pdf',
      pageCount,
      wordCount,
      fullText: text,
      headings: extractHeadings(text),
      tablePreviewRows: [],
      extractedVia: 'pdf-text',
    };
  } else {
    // Plain text / markdown / CSV fallback
    const fullText = cleanDocumentNoise(buf.toString('utf8').replace(/\0/g, '').trim().slice(0, 180_000));
    const wordCount = fullText ? fullText.split(/\s+/).length : 0;
    extracted = {
      fileName: safeName,
      fileType: 'text',
      pageCount: 1,
      wordCount,
      fullText,
      headings: extractHeadings(fullText),
      tablePreviewRows: [],
      extractedVia: 'plain-text',
    };
  }

  setCachedExtractedDoc(contentHash, extracted);
  return { ...extracted, cached: false };
}
