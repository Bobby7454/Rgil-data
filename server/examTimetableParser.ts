import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { PDFDict, PDFDocument, PDFName, PDFRawStream } from 'pdf-lib';
import * as pdfjsLib from 'pdfjs-dist/legacy/build/pdf.mjs';
import { createWorker, type Worker } from 'tesseract.js';
import * as XLSX from 'xlsx';
import { formatBatchForStartYear, isBatchValidForCourse } from '../src/data/aknuCatalog.ts';
import type {
  ExamPaperSlot,
  ParsedTimetableCandidate,
  ParsedTimetableResponse,
} from '../src/types/academic.ts';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PROJECT_ROOT = path.resolve(__dirname, '..');

interface PositionedWord {
  page: number;
  x: number;
  xEnd: number;
  y: number;
  text: string;
}

interface TextLine {
  y: number;
  xMin: number;
  words: PositionedWord[];
  text: string;
}

export interface ActiveCohortLookup {
  course: string;
  batch: string;
  count: number;
}

const MONTH_MAP: Record<string, number> = {
  jan: 1,
  january: 1,
  feb: 2,
  february: 2,
  mar: 3,
  march: 3,
  apr: 4,
  april: 4,
  may: 5,
  jun: 6,
  june: 6,
  jul: 7,
  july: 7,
  aug: 8,
  august: 8,
  sep: 9,
  sept: 9,
  september: 9,
  oct: 10,
  october: 10,
  nov: 11,
  november: 11,
  dec: 12,
  december: 12,
};

const ROMAN_SEM_MAP: Record<string, number> = {
  I: 1,
  II: 2,
  III: 3,
  IV: 4,
  V: 5,
  VI: 6,
  VII: 7,
  VIII: 8,
  IX: 9,
  X: 10,
};

const DAY_NAMES = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

let ocrWorkerPromise: Promise<Worker> | null = null;

function resolveLocalTessdataDir(): string | null {
  const candidates = [
    path.join(PROJECT_ROOT, 'node_modules/@tesseract.js-data/eng/4.0.0_best_int'),
    path.join(PROJECT_ROOT, 'node_modules/@tesseract.js-data/eng/4.0.0'),
    path.join(process.cwd(), 'node_modules/@tesseract.js-data/eng/4.0.0_best_int'),
    path.join(process.cwd(), 'node_modules/@tesseract.js-data/eng/4.0.0'),
  ];
  for (const dir of candidates) {
    if (fs.existsSync(path.join(dir, 'eng.traineddata.gz'))) {
      return dir;
    }
  }
  return null;
}

async function getOfflineOcrWorker(): Promise<Worker> {
  if (!ocrWorkerPromise) {
    ocrWorkerPromise = (async () => {
      const langPath = resolveLocalTessdataDir();
      if (langPath) {
        return createWorker('eng', 1, {
          langPath,
          gzip: true,
          cacheMethod: 'none',
          logger: () => {},
        });
      }
      return createWorker('eng', 1, {
        cacheMethod: 'write',
        logger: () => {},
      });
    })().catch((err) => {
      ocrWorkerPromise = null;
      throw err;
    });
  }
  return ocrWorkerPromise;
}

function parseTsvToPositionedWords(tsv: string, page: number): PositionedWord[] {
  const lines = String(tsv || '').split(/\r?\n/);
  let pageW = 0;
  let pageH = 0;
  const rawWords: { left: number; top: number; width: number; height: number; text: string }[] = [];

  for (let i = 1; i < lines.length; i++) {
    const cols = lines[i].split('\t');
    if (cols.length < 12) continue;
    const level = Number(cols[0]);
    const left = Number(cols[6]);
    const top = Number(cols[7]);
    const width = Number(cols[8]);
    const height = Number(cols[9]);
    const text = cols.slice(11).join('\t').trim();
    if (level === 1 && width > 0 && height > 0) {
      pageW = width;
      pageH = height;
    } else if (level === 5 && text && width > 0 && height > 0) {
      rawWords.push({ left, top, width, height, text });
    }
  }

  if (pageW <= 0 || pageH <= 0) {
    pageW = Math.max(1, ...rawWords.map((w) => w.left + w.width));
    pageH = Math.max(1, ...rawWords.map((w) => w.top + w.height));
  }

  return rawWords.map((w) => ({
    page,
    x: w.left / pageW,
    xEnd: (w.left + w.width) / pageW,
    y: (w.top + w.height * 0.5) / pageH,
    text: w.text,
  }));
}

async function extractWordsFromPdfByPage(pdfBuffer: Buffer): Promise<{
  pages: Map<number, PositionedWord[]>;
  pageCount: number;
  totalChars: number;
}> {
  const loadingTask = pdfjsLib.getDocument({
    data: new Uint8Array(pdfBuffer),
    useSystemFonts: true,
    verbosity: pdfjsLib.VerbosityLevel.ERRORS,
  });
  const doc = await loadingTask.promise;
  const pages = new Map<number, PositionedWord[]>();
  let totalChars = 0;

  try {
    for (let pageNo = 1; pageNo <= doc.numPages; pageNo++) {
      const page = await doc.getPage(pageNo);
      const vp = page.getViewport({ scale: 1 });
      const tc = await page.getTextContent();
      const pageWords: PositionedWord[] = [];
      for (const item of tc.items as Array<{
        str?: string;
        transform?: number[];
        width?: number;
      }>) {
        const text = String(item.str || '').trim();
        if (!text || !item.transform || item.transform.length < 6) continue;
        const rawX = item.transform[4];
        const rawY = vp.height - item.transform[5];
        const rawW = Number(item.width) || 0;
        pageWords.push({
          page: pageNo,
          x: Math.max(0, Math.min(1, rawX / vp.width)),
          xEnd: Math.max(0, Math.min(1, (rawX + rawW) / vp.width)),
          y: Math.max(0, Math.min(1, rawY / vp.height)),
          text,
        });
        totalChars += text.length;
      }
      pages.set(pageNo, pageWords);
    }
    return { pages, pageCount: doc.numPages, totalChars };
  } finally {
    try {
      await loadingTask.destroy();
    } catch {
      // ignore
    }
  }
}

async function extractEmbeddedJpegsFromPdf(
  pdfBuffer: Buffer,
): Promise<Map<number, Buffer>> {
  const pdfDoc = await PDFDocument.load(pdfBuffer, { ignoreEncryption: true });
  const pages = pdfDoc.getPages();
  const out = new Map<number, Buffer>();

  for (let i = 0; i < pages.length; i++) {
    const res = pages[i].node.Resources();
    const xobjs = res?.lookup(PDFName.of('XObject'));
    if (!(xobjs instanceof PDFDict)) continue;

    let best: { buffer: Buffer; area: number } | null = null;
    for (const [, ref] of xobjs.entries()) {
      const obj = pdfDoc.context.lookup(ref);
      if (!(obj instanceof PDFRawStream)) continue;
      const subtype = obj.dict.get(PDFName.of('Subtype'))?.toString();
      const filter = obj.dict.get(PDFName.of('Filter'))?.toString();
      const w = Number(obj.dict.get(PDFName.of('Width'))?.toString() || 0);
      const h = Number(obj.dict.get(PDFName.of('Height'))?.toString() || 0);
      if (subtype === '/Image' && filter === '/DCTDecode' && w >= 400 && h >= 400) {
        const area = w * h;
        if (!best || area > best.area) {
          best = { buffer: Buffer.from(obj.contents), area };
        }
      }
    }
    if (best) {
      out.set(i + 1, best.buffer);
    }
  }
  return out;
}

function groupWordsIntoLines(words: PositionedWord[], yTolerance = 0.011): TextLine[] {
  const sorted = [...words].sort((a, b) => a.y - b.y || a.x - b.x);
  const lines: TextLine[] = [];
  for (const w of sorted) {
    const last = lines[lines.length - 1];
    if (last && Math.abs(w.y - last.y) <= yTolerance) {
      last.words.push(w);
      last.y = (last.y * (last.words.length - 1) + w.y) / last.words.length;
      if (w.x < last.xMin) last.xMin = w.x;
    } else {
      lines.push({ y: w.y, xMin: w.x, words: [w], text: '' });
    }
  }
  for (const line of lines) {
    line.words.sort((a, b) => a.x - b.x);
    line.text = line.words.map((w) => w.text).join(' ').replace(/\s+/g, ' ').trim();
  }
  return lines;
}

function toIsoDate(year: number, month: number, day: number): string | null {
  if (!Number.isInteger(year) || !Number.isInteger(month) || !Number.isInteger(day)) return null;
  if (year < 2000 || year > 2099 || month < 1 || month > 12 || day < 1 || day > 31) return null;
  const d = new Date(Date.UTC(year, month - 1, day));
  if (
    d.getUTCFullYear() !== year ||
    d.getUTCMonth() !== month - 1 ||
    d.getUTCDate() !== day
  ) {
    return null;
  }
  const mm = String(month).padStart(2, '0');
  const dd = String(day).padStart(2, '0');
  return `${year}-${mm}-${dd}`;
}

export function normalizeDateTokenToIso(raw: string): string | null {
  const cleaned = String(raw || '')
    .trim()
    .replace(/,/g, ' ')
    .replace(/\s+/g, ' ');
  if (!cleaned) return null;

  // YYYY-MM-DD or YYYY/MM/DD or YYYY.MM.DD
  const iso = /^(\d{4})[./-](\d{1,2})[./-](\d{1,2})$/.exec(cleaned);
  if (iso) {
    return toIsoDate(Number(iso[1]), Number(iso[2]), Number(iso[3]));
  }

  // DD.MM.YYYY or DD/MM/YYYY or DD-MM-YYYY (or 2-digit year)
  const dmy = /^(\d{1,2})[./-](\d{1,2})[./-](\d{2,4})$/.exec(cleaned);
  if (dmy) {
    const day = Number(dmy[1]);
    const month = Number(dmy[2]);
    let year = Number(dmy[3]);
    if (year < 100) year += 2000;
    return toIsoDate(year, month, day);
  }

  // DD Month YYYY (e.g., 10 Nov 2026 or 10 November 2026)
  const dMonY = /^(\d{1,2})[\s.-]+([A-Za-z]{3,9})[\s.-]+(\d{2,4})$/.exec(cleaned);
  if (dMonY) {
    const month = MONTH_MAP[dMonY[2].toLowerCase()];
    if (month) {
      let year = Number(dMonY[3]);
      if (year < 100) year += 2000;
      return toIsoDate(year, month, Number(dMonY[1]));
    }
  }

  // Month DD YYYY (e.g., Nov 10 2026)
  const monDY = /^([A-Za-z]{3,9})[\s.-]+(\d{1,2})[\s.-]+(\d{2,4})$/.exec(cleaned);
  if (monDY) {
    const month = MONTH_MAP[monDY[1].toLowerCase()];
    if (month) {
      let year = Number(monDY[3]);
      if (year < 100) year += 2000;
      return toIsoDate(year, month, Number(monDY[2]));
    }
  }

  return null;
}

function dayNameForIso(isoDate: string): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(isoDate);
  if (!m) return '';
  const d = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])));
  return DAY_NAMES[d.getUTCDay()] || '';
}

function parseRomanOrDigit(token: string): number | null {
  const up = token.trim().toUpperCase().replace(/(?:ST|ND|RD|TH)$/i, '');
  if (ROMAN_SEM_MAP[up]) return ROMAN_SEM_MAP[up];
  const n = Number(up);
  if (Number.isInteger(n) && n >= 1 && n <= 10) return n;
  return null;
}

function detectCourse(text: string): string {
  const t = text.replace(/\s+/g, ' ');
  // Explicit 5-year / B.A. LL.B / BBA LL.B indicators
  if (
    /\bB\.?\s*A\.?\s*\.?\s*LL\.?\s*B\b/i.test(t) ||
    /\bBBA\.?\s*LL\.?\s*B\b/i.test(t) ||
    /\b5\s*[-]?\s*(?:yr|yrs|year|years)\s*(?:law|llb|course|integrated)?\b/i.test(t) ||
    /\b(?:VII|VIII|IX|X|7th|8th|9th|10th)\s*Sem(?:ester)?\b/i.test(t)
  ) {
    return 'B.A. LL.B. (5-Year)';
  }
  // Explicit 3-year LL.B indicators
  if (
    /\b3\s*[-]?\s*(?:yr|yrs|year|years)\s*(?:law|llb|course)?\b/i.test(t) ||
    /\bLL\.?\s*B\.?\s*\(\s*3/i.test(t) ||
    /\bTHREE\s+YEAR\s+LL\.?\s*B\b/i.test(t)
  ) {
    return 'LL.B. (3-Year)';
  }
  // Generic LL.B without BA/BBA/5yr — only mark LL.B. (3-Year) if explicitly "LL.B" and not "5yr"
  if (/\bLL\.?\s*B\b/i.test(t) && !/\b5\s*[-]?\s*(?:yr|year)/i.test(t)) {
    return 'LL.B. (3-Year)';
  }
  return '';
}

function detectSemester(text: string): number | null {
  // Prefer explicit "<Roman/Num> Semester"
  const m1 = /\b(X|IX|VIII|VII|VI|IV|V|III|II|I|10|[1-9])(?:st|nd|rd|th)?\s+Sem(?:ester)?\b/i.exec(text);
  if (m1) {
    const val = parseRomanOrDigit(m1[1]);
    if (val) return val;
  }
  // Or "Semester <Roman/Num>"
  const m2 = /\bSem(?:ester)?\s*[-:]?\s*(X|IX|VIII|VII|VI|IV|V|III|II|I|10|[1-9])\b/i.exec(text);
  if (m2) {
    const val = parseRomanOrDigit(m2[1]);
    if (val) return val;
  }
  return null;
}

function detectYearOfStudy(text: string, semester: number | null): number | null {
  const m = /\b(V|IV|III|II|I|[1-5])(?:st|nd|rd|th)?\s+Year\b/i.exec(text);
  if (m) {
    const val = parseRomanOrDigit(m[1]);
    if (val && val >= 1 && val <= 5) return val;
  }
  if (semester && semester >= 1 && semester <= 10) {
    return Math.ceil(semester / 2);
  }
  return null;
}

function detectExamSession(text: string): { label: string; month: number | null; year: number | null } {
  // E.g. "NOVEMBER, 2026", "MAY / JUNE 2025", "NOV/DEC 2025", "APRIL 2026"
  const regex =
    /\b(JAN(?:UARY)?|FEB(?:RUARY)?|MAR(?:CH)?|APR(?:IL)?|MAY|JUN(?:E)?|JUL(?:Y)?|AUG(?:UST)?|SEP(?:T|TEMBER)?|OCT(?:OBER)?|NOV(?:EMBER)?|DEC(?:EMBER)?)(?:\s*[/\-&]\s*(JAN(?:UARY)?|FEB(?:RUARY)?|MAR(?:CH)?|APR(?:IL)?|MAY|JUN(?:E)?|JUL(?:Y)?|AUG(?:UST)?|SEP(?:T|TEMBER)?|OCT(?:OBER)?|NOV(?:EMBER)?|DEC(?:EMBER)?))?[\s,.-]+(20\d{2})\b/i;
  const m = regex.exec(text);
  if (m) {
    const m1Name = m[1].toUpperCase();
    const m2Name = m[2] ? m[2].toUpperCase() : '';
    const year = Number(m[3]);
    const monthNum = MONTH_MAP[m[1].toLowerCase()] || null;
    const cap = (s: string) => s.charAt(0) + s.slice(1).toLowerCase();
    const label = m2Name ? `${cap(m1Name)}/${cap(m2Name)} ${year}` : `${cap(m1Name)} ${year}`;
    return { label, month: monthNum, year };
  }
  return { label: '', month: null, year: null };
}

function detectExamTime(text: string): string {
  const m =
    /Time\s*[:\-]?\s*([0-9]{1,2}[.:][0-9]{2}\s*(?:AM|PM)?\s*(?:to|[-–—])\s*[0-9]{1,2}(?:[.:][0-9]{2})?\s*(?:AM|PM|NOON)?)/i.exec(
      text,
    );
  if (m) {
    return m[1].replace(/\s+/g, ' ').trim();
  }
  return '';
}

function detectRegulationWef(text: string): string {
  const m = /\(\s*(w\.?\s*e\.?\s*f\.?[^)\n]{3,60})\)/i.exec(text) || /\b(w\.?\s*e\.?\s*f\.?\s+20\d{2}[^\n,)]{0,35})/i.exec(text);
  if (m) {
    return m[1].replace(/\s+/g, ' ').trim();
  }
  return '';
}

function detectTimetableIssueDate(lines: TextLine[]): { isoDate: string; lineIndex: number } {
  // Footer issue date typically appears as "Date: 02.11.2026" near the bottom of the page
  for (let i = lines.length - 1; i >= 0; i--) {
    if (lines[i].y < 0.7) continue;
    const t = lines[i].text;
    const m = /\bDate\s*[:\-]?\s*(\d{1,2}[./-]\d{1,2}[./-]\d{2,4})\b/i.exec(t);
    if (m) {
      const iso = normalizeDateTokenToIso(m[1]);
      if (iso) return { isoDate: iso, lineIndex: i };
    }
  }
  return { isoDate: '', lineIndex: -1 };
}

function extractPaperCodes(text: string, courseFilter?: string): string[] {
  const codes: string[] = [];
  const patterns = [
    /\(\s*(\d{2}[A-Z]{2}\d{4}[A-Z]?)\s*\)/g,
    /\b(\d{2}[A-Z]{2}\d{4}[A-Z]?)\b/g,
    /\b((?:BA\s*\.?\s*LL\.?B|BBA\s*\.?\s*LL\.?B|LL\.?B)\s*[-–]?\s*\d{3}(?:\s*[-–]\s*[A-Z])?)\b/gi,
  ];
  for (const pat of patterns) {
    let m: RegExpExecArray | null;
    while ((m = pat.exec(text)) !== null) {
      const code = m[1]
        .replace(/\s*[-–]\s*/g, '-')
        .replace(/\s+/g, ' ')
        .trim()
        .toUpperCase();
      if (!code) continue;
      if (courseFilter === 'B.A. LL.B. (5-Year)' && /^BBA/i.test(code)) continue;
      if (courseFilter === 'LL.B. (3-Year)' && /^(?:BA|BBA)/i.test(code)) continue;
      if (!codes.includes(code)) {
        codes.push(code);
      }
    }
  }
  return codes;
}

function cleanSubjectText(raw: string): string {
  return raw
    .replace(/\s+/g, ' ')
    .replace(/^\s*[@*•\-–|]+\s*/, '')
    .replace(/\(\s*Common\s+for[^)]*\)/gi, '')
    .replace(/\(\s*\d{2}[A-Z]{2}\d{4}[A-Z]?(?:\s*\/\s*[^)]*)?\)/gi, '')
    .replace(/@?\s*\(\s*(?:BA\s*\.?\s*LL\.?B|BBA\s*\.?\s*LL\.?B|LL\.?B)\s*[-–]?\s*\d{3}(?:\s*[-–]\s*[A-Z])?(?:\s*\/\s*[^)]*)?\s*\)/gi, '')
    .replace(/\(\s*\)/g, '')
    .replace(/\b(Paper\s*[-–]\s*[IVX]+)\s*[-–]\s+(Elective\b)/gi, '$1 $2')
    .replace(/\s*–\s*/g, ' – ')
    .replace(/\(\s+/g, '(')
    .replace(/\s+\)/g, ')')
    .replace(/\s*\b(?:75|80|100|50|60)\s*$/, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function isEmptyPlaceholderCell(text: string): boolean {
  const t = text.trim();
  if (!t) return true;
  // Matches ellipsis/dots/dashes like "….", ".....", "---", "NIL", "NO EXAM"
  if (/^[.\u2026·•\-–—_,\s]+$/.test(t)) return true;
  if (/^(?:nil|none|n\/?a|no\s+exam)$/i.test(t)) return true;
  return false;
}

interface DetectedCourseColumn {
  kind: 'BALLB' | 'BBA' | 'LLB';
  courseName: string;
  centerX: number;
  xMin: number;
  xMax: number;
  regulationWef: string;
}

function classifyColumnHeaderText(text: string): 'BALLB' | 'BBA' | 'LLB' | null {
  const compact = text.replace(/\s+/g, ' ').trim();
  const hasBba = /\bB\.?\s*B\.?\s*A\.?\s*LL\.?\s*B\b/i.test(compact);
  const withoutBba = compact.replace(/\bB\.?\s*B\.?\s*A\.?\s*LL\.?\s*B\b/gi, '');
  const hasBa = /\bB\.?\s*A\.?\s*LL\.?\s*B\b/i.test(withoutBba);
  const hasLlb = /\bLL\.?\s*B\b/i.test(withoutBba);
  if (hasBba && !hasBa) return 'BBA';
  if (hasBa) return 'BALLB';
  if (hasLlb) return 'LLB';
  return null;
}

function detectMultiCourseColumns(params: {
  pageWords: PositionedWord[];
  headerLineY: number;
  dateMaxX: number;
  marksMinX: number;
}): DetectedCourseColumn[] | null {
  const { pageWords, headerLineY, dateMaxX, marksMinX } = params;

  // Look for multiple "Subject" headers on the table header row
  const subjectHeaders = pageWords
    .filter(
      (w) =>
        Math.abs(w.y - headerLineY) <= 0.025 &&
        w.x >= dateMaxX - 0.03 &&
        w.xEnd <= marksMinX + 0.03 &&
        /^Subject$/i.test(w.text),
    )
    .sort((a, b) => a.x - b.x);

  if (subjectHeaders.length < 2) {
    return null;
  }

  // Gather course label words located just above the "Subject" row
  const labelBandWords = pageWords
    .filter(
      (w) =>
        w.y >= headerLineY - 0.1 &&
        w.y < headerLineY - 0.008 &&
        w.x >= dateMaxX - 0.04 &&
        w.xEnd <= marksMinX + 0.04,
    )
    .sort((a, b) => a.x - b.x);

  const centers = subjectHeaders.map((w) => (w.x + w.xEnd) / 2);
  const rawCols: DetectedCourseColumn[] = [];

  for (let i = 0; i < centers.length; i++) {
    const xMin = i === 0 ? dateMaxX : (centers[i - 1] + centers[i]) / 2;
    const xMax = i === centers.length - 1 ? marksMinX : (centers[i] + centers[i + 1]) / 2;
    const colLabelWords = labelBandWords.filter((w) => {
      const cx = (w.x + w.xEnd) / 2;
      return cx >= xMin && cx < xMax;
    });
    const colLabelText = groupWordsIntoLines(colLabelWords, 0.012)
      .map((l) => l.text)
      .join(' ');
    const kind = classifyColumnHeaderText(colLabelText);
    if (!kind) continue;
    rawCols.push({
      kind,
      courseName: kind === 'BALLB' ? 'B.A. LL.B. (5-Year)' : kind === 'LLB' ? 'LL.B. (3-Year)' : 'BBA.LL.B',
      centerX: centers[i],
      xMin,
      xMax,
      regulationWef: detectRegulationWef(colLabelText),
    });
  }

  // Only treat as multi-course table if we resolved at least 2 distinct course columns
  const distinctKinds = new Set(rawCols.map((c) => c.kind));
  if (rawCols.length < 2 || distinctKinds.size < 2) {
    return null;
  }

  return rawCols;
}

function computeRowVerticalBoundaries(
  dateAnchors: Array<{ y: number; centerY: number }>,
  subjectWords: PositionedWord[],
  tableStartY: number,
  tableEndY: number,
): Array<{ yTop: number; yBottom: number }> {
  const boundaries: Array<{ yTop: number; yBottom: number }> = [];
  const splits: number[] = [];

  for (let i = 0; i < dateAnchors.length - 1; i++) {
    const yA = dateAnchors[i].centerY;
    const yB = dateAnchors[i + 1].centerY;
    const fallbackMid = (yA + yB) / 2;

    // Collect distinct text-line Y coordinates inside the vertical span between the two anchors
    const betweenYs = subjectWords
      .filter((w) => w.y >= yA - 0.005 && w.y <= yB + 0.005)
      .map((w) => w.y)
      .sort((a, b) => a - b);

    const clusteredYs: number[] = [];
    for (const y of betweenYs) {
      if (clusteredYs.length === 0 || y - clusteredYs[clusteredYs.length - 1] > 0.008) {
        clusteredYs.push(y);
      }
    }

    let bestSplit = fallbackMid;
    let maxGap = 0;
    for (let k = 0; k < clusteredYs.length - 1; k++) {
      const gap = clusteredYs[k + 1] - clusteredYs[k];
      if (gap > maxGap) {
        maxGap = gap;
        bestSplit = (clusteredYs[k] + clusteredYs[k + 1]) / 2;
      }
    }

    // Use the largest empty vertical gap when it is meaningfully wider than normal intra-cell line spacing (~0.022)
    splits.push(maxGap >= 0.02 ? bestSplit : fallbackMid);
  }

  for (let i = 0; i < dateAnchors.length; i++) {
    boundaries.push({
      yTop: i === 0 ? tableStartY : splits[i - 1],
      yBottom: i === dateAnchors.length - 1 ? tableEndY : splits[i],
    });
  }
  return boundaries;
}

function buildPaperSlotFromBlock(params: {
  sNo: string;
  examDate: string;
  day: string;
  maxMarks: number;
  fullSubjectBlock: string;
  courseName?: string;
}): ExamPaperSlot | null {
  const { sNo, examDate, day, maxMarks, fullSubjectBlock, courseName } = params;
  if (isEmptyPlaceholderCell(fullSubjectBlock)) return null;

  const hasOptionalSplit =
    /\bOptional\s*[-–]?\s*A\b/i.test(fullSubjectBlock) &&
    /\bOptional\s*[-–]?\s*B\b/i.test(fullSubjectBlock);

  const hasElectiveSplit =
    /\bElective\s*[-–]?\s*I\b/i.test(fullSubjectBlock) &&
    /\bElective\s*[-–]?\s*II\b/i.test(fullSubjectBlock);

  if (hasOptionalSplit) {
    const parts = fullSubjectBlock
      .split(/(?=\bOptional\s*[-–]?\s*[A-Z]\b)/i)
      .filter((p) => p.trim());
    const combinedCodes = extractPaperCodes(fullSubjectBlock, courseName);
    const cleanParts = parts.map((p) => cleanSubjectText(p)).filter(Boolean);
    return {
      sNo,
      examDate,
      day,
      paperCode: combinedCodes.join(' / '),
      subject: cleanParts.join(' | '),
      maxMarks,
    };
  }

  if (hasElectiveSplit) {
    const marked = fullSubjectBlock.replace(
      /\s+(?=(?:Paper\s*[-–]\s*[IVX]+\s*[-–]?\s*)?Elective\s*[-–]?\s*(?:II|III|[23])\b)/gi,
      (match, offset, str) => {
        const preceding = str.slice(Math.max(0, offset - 20), offset);
        if (/\bPaper\s*[-–]\s*[IVX]+\s*[-–]?\s*$/i.test(preceding)) return match;
        return ' ||| ';
      },
    );
    const parts = marked.split(' ||| ').filter((p) => p.trim());
    const combinedCodes = extractPaperCodes(fullSubjectBlock, courseName);
    const cleanParts = parts.map((p) => cleanSubjectText(p)).filter(Boolean);
    return {
      sNo,
      examDate,
      day,
      paperCode: combinedCodes.join(' / '),
      subject: cleanParts.join(' | '),
      maxMarks,
    };
  }

  const codes = extractPaperCodes(fullSubjectBlock, courseName);
  const subjectClean = cleanSubjectText(fullSubjectBlock);
  return {
    sNo,
    examDate,
    day,
    paperCode: codes.join(' / '),
    subject: subjectClean || `Paper ${sNo}`,
    maxMarks,
  };
}

function inferAcademicYearAndBatch(params: {
  course: string;
  semester: number | null;
  yearOfStudy: number | null;
  examYear: number | null;
  examMonth: number | null;
  activeCohorts: ActiveCohortLookup[];
}): {
  academicYear: string;
  batch: string;
  matchedStudentCount: number;
  availableCourseBatches: string[];
  warnings: string[];
} {
  const warnings: string[] = [];
  const availableCourseBatches = Array.from(
    new Set(
      params.activeCohorts
        .filter((c) => !params.course || c.course === params.course)
        .map((c) => c.batch),
    ),
  ).sort((a, b) => b.localeCompare(a));

  if (!params.course) {
    warnings.push('Course (B.A. LL.B. 5-Year or LL.B. 3-Year) was not clearly identified. Please select the course.');
  }
  if (!params.semester) {
    warnings.push('Semester number was not detected in the timetable. Please specify the semester manually.');
  }
  if (!params.examYear || !params.examMonth) {
    warnings.push('Exam month/year could not be determined, so appearing batch was left blank for manual review.');
  }

  // Strictly do NOT assume batch if course, semester, or exam date/year is missing
  if (!params.course || !params.semester || !params.examYear || !params.examMonth) {
    return {
      academicYear: '',
      batch: '',
      matchedStudentCount: 0,
      availableCourseBatches,
      warnings,
    };
  }

  // Validate semester within course bounds
  const maxSem = params.course === 'B.A. LL.B. (5-Year)' ? 10 : 6;
  if (params.semester > maxSem) {
    warnings.push(
      `Detected Semester ${params.semester} exceeds ${params.course} maximum (${maxSem} semesters). Verify course and semester.`,
    );
    return {
      academicYear: '',
      batch: '',
      matchedStudentCount: 0,
      availableCourseBatches,
      warnings,
    };
  }

  // Determine Academic Year start from exam month & odd/even semester
  // Odd Semesters (1,3,5,7,9): typically held Oct–Dec (AY starts same year) or Jan–Mar (AY started previous year)
  // Even Semesters (2,4,6,8,10): typically held Apr–Aug (AY started previous year); if held Sep–Dec, still previous year's AY
  const isOdd = params.semester % 2 === 1;
  let ayStart: number;
  if (isOdd) {
    ayStart = params.examMonth >= 7 ? params.examYear : params.examYear - 1;
  } else {
    ayStart = params.examYear - 1;
  }

  const academicYear = `${ayStart}-${String((ayStart + 1) % 100).padStart(2, '0')}`;
  const studyYear = Math.ceil(params.semester / 2);
  if (params.yearOfStudy && params.yearOfStudy !== studyYear) {
    warnings.push(
      `Timetable mentions Year ${params.yearOfStudy} alongside Semester ${params.semester}. Please verify the appearing batch.`,
    );
  }

  const intakeStartYear = ayStart - (studyYear - 1);
  const batch = formatBatchForStartYear(intakeStartYear, params.course);

  if (!isBatchValidForCourse(batch, params.course)) {
    warnings.push('Could not validate batch span against course duration. Please verify batch.');
    return {
      academicYear,
      batch: '',
      matchedStudentCount: 0,
      availableCourseBatches,
      warnings,
    };
  }

  const matched = params.activeCohorts.find(
    (c) => c.course === params.course && c.batch === batch,
  );
  const matchedStudentCount = matched?.count ?? 0;

  if (matchedStudentCount === 0 && availableCourseBatches.length > 0) {
    warnings.push(
      `Calculated regular appearing batch "${batch}" (AY ${academicYear}) currently has 0 enrolled records in this database. Confirm if this is a future/unimported batch or pick an existing batch.`,
    );
  }

  return {
    academicYear,
    batch,
    matchedStudentCount,
    availableCourseBatches,
    warnings,
  };
}

function finalizeCandidate(params: {
  pageNumber: number;
  course: string;
  semester: number | null;
  yearOfStudy: number | null;
  sessionInfo: { label: string; month: number | null; year: number | null };
  examTime: string;
  regulationWef: string;
  timetableDate: string;
  papers: ExamPaperSlot[];
  activeCohorts: ActiveCohortLookup[];
}): ParsedTimetableCandidate {
  const {
    pageNumber,
    course,
    semester,
    yearOfStudy,
    sessionInfo,
    examTime,
    regulationWef,
    timetableDate,
    papers,
    activeCohorts,
  } = params;

  const sortedDates = papers
    .map((p) => p.examDate)
    .filter((d) => /^\d{4}-\d{2}-\d{2}$/.test(d))
    .sort();
  const firstExamDate = sortedDates[0] || '';
  const lastExamDate = sortedDates[sortedDates.length - 1] || '';

  let examYear = sessionInfo.year;
  let examMonth = sessionInfo.month;
  if (lastExamDate) {
    const m = /^(\d{4})-(\d{2})-\d{2}$/.exec(lastExamDate);
    if (m) {
      examYear = Number(m[1]);
      examMonth = Number(m[2]);
    }
  }

  let examSession = sessionInfo.label;
  if (!examSession && examYear && examMonth) {
    const monthNames = [
      'January', 'February', 'March', 'April', 'May', 'June',
      'July', 'August', 'September', 'October', 'November', 'December',
    ];
    examSession = `${monthNames[examMonth - 1]} ${examYear}`;
  }

  const batchInference = inferAcademicYearAndBatch({
    course,
    semester,
    yearOfStudy,
    examYear,
    examMonth,
    activeCohorts,
  });

  const warnings = [...batchInference.warnings];
  if (papers.length === 0) {
    warnings.push('No examination dates were automatically detected on this page. Add paper dates manually below.');
  }

  const romanLabels = ['', 'I', 'II', 'III', 'IV', 'V', 'VI', 'VII', 'VIII', 'IX', 'X'];
  const semLabel = semester ? `Sem ${romanLabels[semester] || semester}` : 'Semester Pending';
  const titleParts = [
    course || 'Law Examination',
    semLabel,
    examSession || 'Timetable',
  ].filter(Boolean);

  const needsReview =
    !course ||
    !semester ||
    !batchInference.batch ||
    !lastExamDate ||
    papers.length === 0 ||
    warnings.length > 0;

  return {
    pageNumber,
    title: titleParts.join(' · '),
    course,
    batch: batchInference.batch,
    semester,
    yearOfStudy,
    academicYear: batchInference.academicYear,
    examSession,
    examTime,
    regulationWef,
    timetableDate,
    firstExamDate,
    lastExamDate,
    papers,
    matchedStudentCount: batchInference.matchedStudentCount,
    availableCourseBatches: batchInference.availableCourseBatches,
    needsReview,
    warnings,
  };
}

export function parseTimetablePageWords(
  pageNumber: number,
  pageWords: PositionedWord[],
  activeCohorts: ActiveCohortLookup[],
): ParsedTimetableCandidate[] {
  if (pageWords.length === 0) return [];
  const lines = groupWordsIntoLines(pageWords, 0.011);
  if (lines.length === 0) return [];

  // Locate table header row ("S.No" / "Date" / "Subject") and genuine page-bottom footer boundary
  let headerLineIdx = -1;
  let footerLineIdx = lines.length;
  for (let i = 0; i < lines.length; i++) {
    const t = lines[i].text;
    if (
      headerLineIdx === -1 &&
      ((/\bS\.?\s*No\b/i.test(t) && (/\bDate\b/i.test(t) || /\bSubject\b/i.test(t))) ||
        (/\bDate\b/i.test(t) && (/\bSubject\b/i.test(t) || /\bMax\b/i.test(t))) ||
        /\bDate\s*&\s*Day\b/i.test(t))
    ) {
      headerLineIdx = i;
    }
    // IMPORTANT: Never match "(Common for BA.LLB & BBA.LLB)" inside table cells as a footer!
    // Only match genuine bottom-of-page footer markers (Controller signature, Sd/-, @ Common footnote, or Rajamahendravaram at bottom).
    if (
      i > Math.max(2, headerLineIdx) &&
      (/\bCONTROLLER\s+OF\s+EXAMINATIONS\b/i.test(t) ||
        /^\s*@\s*Common\s+for\b/i.test(t) ||
        (/\bRajamahendravaram\b/i.test(t) && (lines[i].y > 0.72 || i > lines.length - 6)) ||
        /^\s*Sd\/-?\s*$/i.test(t))
    ) {
      footerLineIdx = Math.min(footerLineIdx, i);
    }
  }

  const { isoDate: timetableDate, lineIndex: issueDateLineIdx } = detectTimetableIssueDate(lines);
  if (issueDateLineIdx >= 0 && issueDateLineIdx > Math.max(2, headerLineIdx)) {
    footerLineIdx = Math.min(footerLineIdx, issueDateLineIdx);
  }

  const preambleLines = headerLineIdx > 0 ? lines.slice(0, headerLineIdx) : lines.slice(0, Math.min(8, lines.length));
  const preambleText = preambleLines.map((l) => l.text).join('\n');
  const fullText = lines.map((l) => l.text).join('\n');

  const defaultCourse = detectCourse(preambleText) || detectCourse(fullText);
  const semester = detectSemester(preambleText) ?? detectSemester(fullText);
  const yearOfStudy = detectYearOfStudy(preambleText, semester);
  const sessionInfo = detectExamSession(preambleText);
  const examTime = detectExamTime(preambleText) || detectExamTime(fullText);
  const defaultRegulationWef = detectRegulationWef(preambleText);

  // Account for multi-line headers like "Date & / Max" -> "S.No / Subject" -> "Day / Marks"
  let headerBottomY = headerLineIdx >= 0 ? lines[headerLineIdx].y : 0.16;
  if (headerLineIdx >= 0) {
    for (let step = 1; step <= 2; step++) {
      if (headerLineIdx + step >= lines.length) break;
      const nextHdr = lines[headerLineIdx + step];
      if (
        nextHdr.y - lines[headerLineIdx].y < 0.045 &&
        /\b(Day|Marks|Subject|Code|S\.?\s*No|Max)\b/i.test(nextHdr.text) &&
        !/\d{1,2}[./-]\d{1,2}[./-]\d{2,4}/.test(nextHdr.text)
      ) {
        headerBottomY = Math.max(headerBottomY, nextHdr.y);
      }
    }
  }
  const tableStartY = headerBottomY + 0.014;
  const tableEndY = footerLineIdx < lines.length ? lines[footerLineIdx].y - 0.008 : 0.92;

  const bodyWords = pageWords.filter((w) => w.y >= tableStartY && w.y <= tableEndY);

  // Locate every exam date anchor anywhere horizontally in the table body (not restricted to left half)
  const dateTokenRegex = /\b(\d{1,2}[./-]\d{1,2}[./-]\d{2,4}|\d{4}[./-]\d{1,2}[./-]\d{1,2})\b/;
  const rawDateHits: Array<{ y: number; centerY: number; isoDate: string; raw: string; x: number; xEnd: number }> = [];

  for (const w of bodyWords) {
    const m = dateTokenRegex.exec(w.text);
    if (!m) continue;
    const iso = normalizeDateTokenToIso(m[1]);
    if (!iso) continue;
    if (!rawDateHits.some((a) => Math.abs(a.y - w.y) < 0.015 && a.isoDate === iso)) {
      rawDateHits.push({ y: w.y, centerY: w.y + 0.012, isoDate: iso, raw: m[1], x: w.x, xEnd: w.xEnd });
    }
  }

  // If dates appear in more than one vertical column (e.g. a date inside a subject note), keep the dominant Date column
  let dateAnchors = rawDateHits;
  if (rawDateHits.length >= 2) {
    const clusters: Array<typeof rawDateHits> = [];
    for (const hit of rawDateHits) {
      const existing = clusters.find((c) => Math.abs(c[0].x - hit.x) <= 0.09);
      if (existing) existing.push(hit);
      else clusters.push([hit]);
    }
    clusters.sort((a, b) => b.length - a.length || a[0].x - b[0].x);
    dateAnchors = clusters[0];
  }

  if (dateAnchors.length === 0) {
    const bodyLines = groupWordsIntoLines(bodyWords, 0.012);
    for (const line of bodyLines) {
      const m =
        /\b(\d{1,2}[\s.-]+(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Sept|Oct|Nov|Dec)[a-z]*[\s.,-]+\d{2,4})\b/i.exec(
          line.text,
        );
      if (m) {
        const iso = normalizeDateTokenToIso(m[1]);
        if (iso) {
          const matchingWords = line.words.filter((w) =>
            /^\d{1,4}$|^(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Sept|Oct|Nov|Dec)/i.test(w.text.replace(/[.,-]/g, '')),
          );
          const xMin = matchingWords.length > 0 ? Math.min(...matchingWords.map((w) => w.x)) : line.xMin;
          const xMax = matchingWords.length > 0 ? Math.max(...matchingWords.map((w) => w.xEnd)) : Math.max(...line.words.map((w) => w.xEnd));
          dateAnchors.push({ y: line.y, centerY: line.y + 0.012, isoDate: iso, raw: m[1], x: xMin, xEnd: xMax });
        }
      }
    }
  }

  dateAnchors.sort((a, b) => a.y - b.y);

  const WEEKDAY_WORD_RE = /^(Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday|Mon|Tue|Tues|Wed|Thu|Thur|Thurs|Fri|Sat|Sun)\.?$/i;

  // Detect weekday tokens in the table body (either stacked beneath Date or in a separate Day column)
  const weekdayBodyWords = bodyWords.filter((w) => WEEKDAY_WORD_RE.test(w.text.trim()));

  // Refine each anchor's vertical center when weekday is stacked directly under the date
  for (const anchor of dateAnchors) {
    const stackedDayWord = weekdayBodyWords.find(
      (w) =>
        Math.abs((w.x + w.xEnd) / 2 - (anchor.x + anchor.xEnd) / 2) < 0.08 &&
        w.y > anchor.y + 0.006 &&
        w.y < anchor.y + 0.042,
    );
    if (stackedDayWord) {
      anchor.centerY = (anchor.y + stackedDayWord.y) / 2;
    }
  }

  // Semantic Column Schema Discovery — understands S.No, Date, Day, Paper Code, Time, Subject(s), Max Marks in ANY order
  type TimetableColRole = 'sno' | 'date' | 'day' | 'code' | 'time' | 'subject' | 'marks';
  interface TimetableColSpan {
    role: TimetableColRole;
    xMin: number;
    xMax: number;
    centerX: number;
  }

  const hdrWords =
    headerLineIdx >= 0
      ? pageWords.filter(
          (w) => w.y >= lines[headerLineIdx].y - 0.022 && w.y <= headerBottomY + 0.022,
        )
      : [];

  // Helper: find horizontal cluster for a matching header label
  const findHdrX = (re: RegExp): PositionedWord | undefined =>
    hdrWords.find((w) => re.test(w.text.trim()));

  const dateColMinX =
    dateAnchors.length > 0 ? Math.min(...dateAnchors.map((a) => a.x)) : (findHdrX(/^Date$/i)?.x ?? 0.14);
  const dateColMaxX =
    dateAnchors.length > 0
      ? Math.max(...dateAnchors.map((a) => Math.max(a.xEnd, a.x + 0.06)))
      : dateColMinX + 0.08;

  // Check for a vertical column of weekday words (either stacked in Date&Day or in its own separate Day column!)
  let separateDayCol: { xMin: number; xMax: number; centerX: number } | null = null;
  let stackedDayMaxX = dateColMaxX;
  let stackedDayMinX = dateColMinX;

  if (weekdayBodyWords.length >= 2) {
    // Cluster weekday words horizontally to find the main Day column
    const wdClusters: PositionedWord[][] = [];
    for (const w of weekdayBodyWords) {
      const cx = (w.x + w.xEnd) / 2;
      const hit = wdClusters.find(
        (c) => Math.abs((c[0].x + c[0].xEnd) / 2 - cx) <= 0.085,
      );
      if (hit) hit.push(w);
      else wdClusters.push([w]);
    }
    wdClusters.sort((a, b) => b.length - a.length);
    const mainWd = wdClusters[0];
    if (mainWd && mainWd.length >= 2) {
      const wdMinX = Math.min(...mainWd.map((w) => w.x));
      const wdMaxX = Math.max(...mainWd.map((w) => w.xEnd));
      const wdCenterX = (wdMinX + wdMaxX) / 2;
      const dateCenterX = (dateColMinX + dateColMaxX) / 2;
      if (Math.abs(wdCenterX - dateCenterX) > 0.055) {
        separateDayCol = {
          xMin: Math.max(0, wdMinX - 0.012),
          xMax: Math.min(1, wdMaxX + 0.012),
          centerX: wdCenterX,
        };
      } else {
        stackedDayMinX = Math.min(dateColMinX, wdMinX);
        stackedDayMaxX = Math.max(dateColMaxX, wdMaxX);
      }
    }
  } else {
    // Even if only 1 row exists, check for an explicit standalone "Day" header separate from "Date"
    const dayHdr = findHdrX(/^Day$/i);
    if (dayHdr && Math.abs((dayHdr.x + dayHdr.xEnd) / 2 - (dateColMinX + dateColMaxX) / 2) > 0.06) {
      separateDayCol = {
        xMin: Math.max(0, dayHdr.x - 0.03),
        xMax: Math.min(1, dayHdr.xEnd + 0.04),
        centerX: (dayHdr.x + dayHdr.xEnd) / 2,
      };
    }
  }

  // Detect Max Marks column from header OR repeating marks values (75/80/100/50/60) aligned in a vertical column
  const marksHdr = findHdrX(/^(?:Max|Marks)$/i);
  let marksCol: { xMin: number; xMax: number; centerX: number } | null = null;
  const marksBodyHits = bodyWords.filter((w) => /^(100|80|75|70|60|50|40|25)$/.test(w.text.trim()));
  if (marksHdr) {
    const nearMarks = marksBodyHits.filter((w) => Math.abs(w.x - marksHdr.x) <= 0.08);
    const mMin = nearMarks.length > 0 ? Math.min(marksHdr.x, ...nearMarks.map((w) => w.x)) : marksHdr.x;
    const mMax =
      nearMarks.length > 0 ? Math.max(marksHdr.xEnd, ...nearMarks.map((w) => w.xEnd)) : marksHdr.xEnd + 0.04;
    marksCol = {
      xMin: Math.max(0, mMin - 0.016),
      xMax: Math.min(1, mMax + 0.02),
      centerX: (mMin + mMax) / 2,
    };
  } else if (marksBodyHits.length >= 2) {
    const mClusters: PositionedWord[][] = [];
    for (const w of marksBodyHits) {
      const hit = mClusters.find((c) => Math.abs(c[0].x - w.x) <= 0.05);
      if (hit) hit.push(w);
      else mClusters.push([w]);
    }
    mClusters.sort((a, b) => b.length - a.length || b[0].x - a[0].x);
    const chosenMarks = mClusters.find((c) => {
      if (c.length < 2) return false;
      const cx = (Math.min(...c.map((w) => w.x)) + Math.max(...c.map((w) => w.xEnd))) / 2;
      if (Math.abs(cx - (dateColMinX + dateColMaxX) / 2) < 0.05) return false;
      return true;
    });
    if (chosenMarks) {
      const mMin = Math.min(...chosenMarks.map((w) => w.x));
      const mMax = Math.max(...chosenMarks.map((w) => w.xEnd));
      marksCol = { xMin: Math.max(0, mMin - 0.02), xMax: Math.min(1, mMax + 0.03), centerX: (mMin + mMax) / 2 };
    }
  }

  // Detect S.No column from header OR small sequential integers aligned in a vertical column
  const sNoHdr = findHdrX(/^S\.?\s*No\.?$|^Sl\.?\s*No\.?$|^Sr\.?\s*No\.?$/i);
  const sNoBodyHits = bodyWords.filter((w) => /^\d{1,2}\.?$/.test(w.text.trim()));
  let sNoCol: { xMin: number; xMax: number; centerX: number } | null = null;
  if (sNoHdr) {
    const nearSNo = sNoBodyHits.filter((w) => Math.abs(w.x - sNoHdr.x) <= 0.06);
    const sMin = nearSNo.length > 0 ? Math.min(sNoHdr.x, ...nearSNo.map((w) => w.x)) : sNoHdr.x;
    const sMax = nearSNo.length > 0 ? Math.max(sNoHdr.xEnd, ...nearSNo.map((w) => w.xEnd)) : sNoHdr.xEnd + 0.02;
    sNoCol = { xMin: Math.max(0, sMin - 0.02), xMax: sMax + 0.015, centerX: (sMin + sMax) / 2 };
  } else if (dateColMinX > 0.12) {
    const leftInts = sNoBodyHits.filter((w) => w.xEnd < dateColMinX - 0.01);
    if (leftInts.length >= 2) {
      const sMin = Math.min(...leftInts.map((w) => w.x));
      const sMax = Math.max(...leftInts.map((w) => w.xEnd));
      sNoCol = { xMin: Math.max(0, sMin - 0.02), xMax: Math.min(dateColMinX - 0.008, sMax + 0.016), centerX: (sMin + sMax) / 2 };
    }
  }

  // Detect optional standalone Paper Code / Q.P. Code column (from header OR vertically aligned code tokens separate from Subject)
  let codeCol: { xMin: number; xMax: number; centerX: number } | null = null;
  const codeHdr = hdrWords.find(
    (w) => /^(?:Code|Sub\.?\s*Code|Paper\s*Code|Q\.?P\.?\s*Code|QP)$/i.test(w.text.trim()),
  );
  const subjectHdrWords = hdrWords.filter((w) => /^(?:Subject|Paper|Title)$/i.test(w.text.trim()));
  const codeTokenRe = /^(?:\(?\d{2}[A-Z]{2}\d{4}\)?|\(?(?:LLB|BALLB|BBALLB)[-–]?\d{3}(?:-[AB])?\)?)$/i;
  if (codeHdr) {
    const nearSub = subjectHdrWords.some(
      (s) => Math.abs((s.x + s.xEnd) / 2 - (codeHdr.x + codeHdr.xEnd) / 2) < 0.06,
    );
    if (!nearSub) {
      const codeBodyHits = bodyWords.filter(
        (w) =>
          Math.abs((w.x + w.xEnd) / 2 - (codeHdr.x + codeHdr.xEnd) / 2) <= 0.08 &&
          /\d{2}[A-Z]{2}\d{4}|(?:LLB|BALLB)[-\s]?\d{3}/i.test(w.text),
      );
      const cMin = codeBodyHits.length > 0 ? Math.min(codeHdr.x, ...codeBodyHits.map((w) => w.x)) : codeHdr.x - 0.02;
      const cMax = codeBodyHits.length > 0 ? Math.max(codeHdr.xEnd, ...codeBodyHits.map((w) => w.xEnd)) : codeHdr.xEnd + 0.04;
      codeCol = { xMin: Math.max(0, cMin - 0.01), xMax: Math.min(1, cMax + 0.01), centerX: (cMin + cMax) / 2 };
    }
  } else {
    // Headerless fallback: only create a standalone code column if >= 2 code tokens sit in their own vertical lane with no prose words
    const codeHits = bodyWords.filter((w) => codeTokenRe.test(w.text.trim()));
    if (codeHits.length >= 2) {
      const cClusters: PositionedWord[][] = [];
      for (const w of codeHits) {
        const hit = cClusters.find((c) => Math.abs(c[0].x - w.x) <= 0.05);
        if (hit) hit.push(w);
        else cClusters.push([w]);
      }
      cClusters.sort((a, b) => b.length - a.length);
      const best = cClusters[0];
      if (best && best.length >= 2) {
        const cMin = Math.min(...best.map((w) => w.x));
        const cMax = Math.max(...best.map((w) => w.xEnd));
        const otherWordsInBand = bodyWords.filter(
          (w) =>
            !codeTokenRe.test(w.text.trim()) &&
            !/^[/\-–]+$/.test(w.text.trim()) &&
            (w.x + w.xEnd) / 2 >= cMin - 0.005 &&
            (w.x + w.xEnd) / 2 <= cMax + 0.005,
        );
        if (otherWordsInBand.length === 0) {
          codeCol = { xMin: Math.max(0, cMin - 0.01), xMax: Math.min(1, cMax + 0.01), centerX: (cMin + cMax) / 2 };
        }
      }
    }
  }

  // Detect optional standalone Time column inside the table and size it from aligned time tokens
  let timeCol: { xMin: number; xMax: number; centerX: number } | null = null;
  const timeHdr = findHdrX(/^(?:Time|Timings)$/i);
  if (timeHdr) {
    const timeBodyHits = bodyWords.filter(
      (w) =>
        Math.abs((w.x + w.xEnd) / 2 - (timeHdr.x + timeHdr.xEnd) / 2) <= 0.1 &&
        /(?:am|pm|noon|to|\d{1,2}[:.]\d{2})/i.test(w.text.trim()),
    );
    const tMin = timeBodyHits.length > 0 ? Math.min(timeHdr.x, ...timeBodyHits.map((w) => w.x)) : timeHdr.x - 0.03;
    const tMax = timeBodyHits.length > 0 ? Math.max(timeHdr.xEnd, ...timeBodyHits.map((w) => w.xEnd)) : timeHdr.xEnd + 0.06;
    timeCol = {
      xMin: Math.max(0, tMin - 0.01),
      xMax: Math.min(1, tMax + 0.01),
      centerX: (tMin + tMax) / 2,
    };
  }

  const dateSpan: TimetableColSpan = {
    role: 'date',
    xMin: Math.max(0, stackedDayMinX - 0.012),
    xMax: Math.min(1, stackedDayMaxX + 0.012),
    centerX: (stackedDayMinX + stackedDayMaxX) / 2,
  };

  // Assemble all non-subject semantic columns so any column order works automatically
  const nonSubjectCols: TimetableColSpan[] = [dateSpan];
  if (sNoCol) nonSubjectCols.push({ role: 'sno', ...sNoCol });
  if (separateDayCol) nonSubjectCols.push({ role: 'day', ...separateDayCol });
  if (codeCol) nonSubjectCols.push({ role: 'code', ...codeCol });
  if (timeCol) nonSubjectCols.push({ role: 'time', ...timeCol });
  if (marksCol) nonSubjectCols.push({ role: 'marks', ...marksCol });

  // Prevent adjacent non-subject columns from overlapping each other
  nonSubjectCols.sort((a, b) => a.centerX - b.centerX);
  for (let i = 0; i < nonSubjectCols.length - 1; i++) {
    if (nonSubjectCols[i].xMax > nonSubjectCols[i + 1].xMin) {
      const mid = (nonSubjectCols[i].centerX + nonSubjectCols[i + 1].centerX) / 2;
      nonSubjectCols[i].xMax = mid;
      nonSubjectCols[i + 1].xMin = mid;
    }
  }

  const classifyWordRole = (w: PositionedWord): TimetableColRole => {
    const cx = (w.x + w.xEnd) / 2;
    for (const col of nonSubjectCols) {
      if (cx >= col.xMin && cx <= col.xMax) {
        return col.role;
      }
    }
    return 'subject';
  };

  // Determine the horizontal span of the Subject region (between left metadata columns and right Marks column)
  const leftCols = nonSubjectCols.filter((c) => c.centerX < 0.55 && c.role !== 'marks');
  const rightCols = nonSubjectCols.filter((c) => c.centerX >= 0.55);
  const subjectRegionMinX = leftCols.length > 0 ? Math.max(...leftCols.map((c) => c.xMax)) : 0.24;
  const subjectRegionMaxX = rightCols.length > 0 ? Math.min(...rightCols.map((c) => c.xMin)) : 0.96;

  const allSubjectBodyWords = bodyWords.filter((w) => classifyWordRole(w) === 'subject');
  const rowBounds = computeRowVerticalBoundaries(
    dateAnchors,
    allSubjectBodyWords,
    tableStartY,
    tableEndY,
  );

  // Detect whether this page is a side-by-side multi-course timetable (e.g. BBA.LLB | B.A.LLB | LLB)
  const multiCourseCols =
    headerLineIdx >= 0
      ? detectMultiCourseColumns({
          pageWords,
          headerLineY: lines[headerLineIdx].y,
          dateMaxX: subjectRegionMinX,
          marksMinX: subjectRegionMaxX,
        })
      : null;

  const extractRowMetadata = (rowWords: PositionedWord[], anchor: { isoDate: string }, idx: number) => {
    const sNoWords: PositionedWord[] = [];
    const dateWords: PositionedWord[] = [];
    const dayWords: PositionedWord[] = [];
    const codeWords: PositionedWord[] = [];
    const marksWords: PositionedWord[] = [];
    const rawSubjectWords: PositionedWord[] = [];

    for (const w of rowWords) {
      const role = classifyWordRole(w);
      if (role === 'sno') sNoWords.push(w);
      else if (role === 'date') dateWords.push(w);
      else if (role === 'day') dayWords.push(w);
      else if (role === 'code') codeWords.push(w);
      else if (role === 'marks') marksWords.push(w);
      else if (role === 'subject') rawSubjectWords.push(w);
      // 'time' words are intentionally excluded from subject
    }

    const expectedWeekday = dayNameForIso(anchor.isoDate);

    // Semantic guard: if a standalone weekday matching this exam date (e.g. "Saturday", "Monday")
    // spilled across the Day/Date column border into the Subject zone, route it to Day instead of Subject!
    const subjectWords: PositionedWord[] = [];
    for (const w of rawSubjectWords) {
      const cleaned = w.text.trim().replace(/[.,;:]+$/, '');
      if (
        WEEKDAY_WORD_RE.test(cleaned) &&
        (!expectedWeekday ||
          cleaned.toLowerCase().startsWith(expectedWeekday.slice(0, 3).toLowerCase()))
      ) {
        dayWords.push(w);
        continue;
      }
      subjectWords.push(w);
    }

    const sNoRaw = groupWordsIntoLines(sNoWords, 0.015)
      .map((l) => l.text)
      .join(' ')
      .replace(/[^\d]/g, '');
    const sNo = sNoRaw || String(idx + 1);

    const daySourceText = groupWordsIntoLines([...dateWords, ...dayWords], 0.015)
      .map((l) => l.text)
      .join(' ');
    const dayMatch = /\b(Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday)\b/i.exec(
      daySourceText,
    );
    const day = dayMatch
      ? dayMatch[1].charAt(0).toUpperCase() + dayMatch[1].slice(1).toLowerCase()
      : expectedWeekday;

    const marksText = groupWordsIntoLines(marksWords, 0.015)
      .map((l) => l.text)
      .join(' ');
    const marksMatch = /\b(100|80|75|70|60|50|40|25)\b/.exec(marksText);
    const maxMarks = marksMatch ? Number(marksMatch[1]) : 75;

    const extraCodeText = groupWordsIntoLines(codeWords, 0.015)
      .map((l) => l.text)
      .join(' ')
      .trim();

    return { sNo, day, maxMarks, subjectWords, extraCodeText };
  };

  if (multiCourseCols && dateAnchors.length > 0) {
    // Emit one clean timetable candidate per RGIL-offered course column (B.A. LL.B. and LL.B.)
    // Skip BBA.LLB as a standalone output since RGIL only offers B.A. LL.B. (5-Year) and LL.B. (3-Year),
    // while still using BBA.LLB boundaries to isolate its text and resolve merged BA.LLB + BBA.LLB cells.
    const baCol = multiCourseCols.find((c) => c.kind === 'BALLB') || null;
    const bbaCol = multiCourseCols.find((c) => c.kind === 'BBA') || null;
    const targetCols = multiCourseCols.filter((c) => c.kind === 'BALLB' || c.kind === 'LLB');

    const perCoursePapers = new Map<string, ExamPaperSlot[]>();
    for (const col of targetCols) {
      perCoursePapers.set(col.courseName, []);
    }

    for (let idx = 0; idx < dateAnchors.length; idx++) {
      const anchor = dateAnchors[idx];
      const { yTop, yBottom } = rowBounds[idx];

      const rowWords = bodyWords.filter((w) => w.y >= yTop && w.y < yBottom);
      const { sNo, day, maxMarks, subjectWords } = extractRowMetadata(rowWords, anchor, idx);

      // Bucket each subject word by horizontal center into its detected course column
      const colWordMap = new Map<DetectedCourseColumn, PositionedWord[]>();
      for (const col of multiCourseCols) colWordMap.set(col, []);

      for (const w of subjectWords) {
        const cx = (w.x + w.xEnd) / 2;
        const owner =
          multiCourseCols.find((c) => cx >= c.xMin && cx < c.xMax) ||
          multiCourseCols.reduce((best, c) =>
            Math.abs(cx - c.centerX) < Math.abs(cx - best.centerX) ? c : best,
          );
        colWordMap.get(owner)!.push(w);
      }

      // Detect merged BA.LLB + BBA.LLB cells (either centered across their shared border or left-aligned with BALLB code)
      let mergedBaBbaWords: PositionedWord[] | null = null;
      if (baCol && bbaCol) {
        const baWords = colWordMap.get(baCol) || [];
        const bbaWords = colWordMap.get(bbaCol) || [];
        const combined = [...baWords, ...bbaWords];
        const combinedText = groupWordsIntoLines(combined, 0.011)
          .map((l) => l.text)
          .join(' ');
        const baText = groupWordsIntoLines(baWords, 0.011)
          .map((l) => l.text)
          .join(' ');
        const bbaText = groupWordsIntoLines(bbaWords, 0.011)
          .map((l) => l.text)
          .join(' ');

        const stripBba = (s: string) => s.replace(/\bB\.?\s*B\.?\s*A\.?\s*LL\.?\s*B\b/gi, '');
        const bbaHasBbaCode = /\b2\dBL3\d{3}\b|\bB\.?\s*B\.?\s*A\.?\s*LL\.?\s*B\b/i.test(bbaText);
        const bbaHasBaCode = /\b2\dBL2\d{3}\b|\bB\.?\s*A\.?\s*LL\.?\s*B\b/i.test(stripBba(bbaText));
        const baHasBaCode = /\b2\dBL2\d{3}\b|\bB\.?\s*A\.?\s*LL\.?\s*B\b/i.test(stripBba(baText));
        const baHasBbaCode = /\b2\dBL3\d{3}\b|\bB\.?\s*B\.?\s*A\.?\s*LL\.?\s*B\b/i.test(baText);

        // If both BA and BBA columns clearly carry their own distinct subject codes, they are separate cells
        const clearlySeparate =
          !isEmptyPlaceholderCell(baText) &&
          !isEmptyPlaceholderCell(bbaText) &&
          bbaHasBbaCode &&
          !bbaHasBaCode &&
          baHasBaCode &&
          !baHasBbaCode;

        const sharedBorder =
          baCol.xMax <= bbaCol.xMin + 0.01
            ? baCol.xMax
            : bbaCol.xMax <= baCol.xMin + 0.01
              ? bbaCol.xMax
              : null;
        const hasBoundaryCrossingWord =
          sharedBorder !== null &&
          combined.some((w) => w.x < sharedBorder - 0.015 && w.xEnd > sharedBorder + 0.015);
        const hasCommonForNote = /\bCommon\s+for\b/i.test(combinedText);
        const leftAlignedMergedIntoBba =
          bbaHasBaCode && (isEmptyPlaceholderCell(baText) || !baHasBaCode);
        const leftAlignedMergedIntoBa =
          baHasBbaCode && (isEmptyPlaceholderCell(bbaText) || !bbaHasBbaCode);

        if (
          !isEmptyPlaceholderCell(combinedText) &&
          !clearlySeparate &&
          (hasCommonForNote ||
            hasBoundaryCrossingWord ||
            leftAlignedMergedIntoBba ||
            leftAlignedMergedIntoBa)
        ) {
          mergedBaBbaWords = combined;
        }
      }

      for (const col of targetCols) {
        const wordsForCol =
          col.kind === 'BALLB' && mergedBaBbaWords
            ? mergedBaBbaWords
            : colWordMap.get(col) || [];
        const fullSubjectBlock = groupWordsIntoLines(wordsForCol, 0.011)
          .map((l) => l.text)
          .join(' ')
          .replace(/\s+/g, ' ')
          .trim();

        const slot = buildPaperSlotFromBlock({
          sNo,
          examDate: anchor.isoDate,
          day,
          maxMarks,
          fullSubjectBlock,
          courseName: col.courseName,
        });
        if (slot) {
          perCoursePapers.get(col.courseName)!.push(slot);
        }
      }
    }

    // Order candidates cleanly: B.A. LL.B. (5-Year) first, then LL.B. (3-Year)
    const orderedCols = [...targetCols].sort((a, b) =>
      a.kind === b.kind ? 0 : a.kind === 'BALLB' ? -1 : 1,
    );

    return orderedCols.map((col) =>
      finalizeCandidate({
        pageNumber,
        course: col.courseName,
        semester,
        yearOfStudy,
        sessionInfo,
        examTime,
        regulationWef: col.regulationWef || defaultRegulationWef,
        timetableDate,
        papers: perCoursePapers.get(col.courseName) || [],
        activeCohorts,
      }),
    );
  }

  // Standard single-course timetable page
  const papers: ExamPaperSlot[] = [];

  if (dateAnchors.length > 0) {
    for (let idx = 0; idx < dateAnchors.length; idx++) {
      const anchor = dateAnchors[idx];
      const { yTop, yBottom } = rowBounds[idx];

      const rowWords = bodyWords.filter((w) => w.y >= yTop && w.y < yBottom);
      const { sNo, day, maxMarks, subjectWords, extraCodeText } = extractRowMetadata(
        rowWords,
        anchor,
        idx,
      );

      const subjectLines = groupWordsIntoLines(subjectWords, 0.011).map((l) => l.text);
      const fullSubjectBlock = subjectLines.join(' ').replace(/\s+/g, ' ').trim();

      const slot = buildPaperSlotFromBlock({
        sNo,
        examDate: anchor.isoDate,
        day,
        maxMarks,
        fullSubjectBlock: extraCodeText ? `${fullSubjectBlock} (${extraCodeText})` : fullSubjectBlock,
        courseName: defaultCourse,
      });
      if (slot) {
        papers.push(slot);
      }
    }
  }

  return [
    finalizeCandidate({
      pageNumber,
      course: defaultCourse,
      semester,
      yearOfStudy,
      sessionInfo,
      examTime,
      regulationWef: defaultRegulationWef,
      timetableDate,
      papers,
      activeCohorts,
    }),
  ];
}

function parseSpreadsheetTimetable(
  buffer: Buffer,
  fileName: string,
  activeCohorts: ActiveCohortLookup[],
): ParsedTimetableResponse {
  const wb = XLSX.read(buffer, { type: 'buffer', cellDates: true });
  const candidates: ParsedTimetableCandidate[] = [];

  wb.SheetNames.forEach((sheetName, sheetIdx) => {
    const ws = wb.Sheets[sheetName];
    if (!ws) return;
    const matrix = XLSX.utils.sheet_to_json<unknown[]>(ws, { header: 1, raw: false });
    const allText = matrix
      .map((r) => (Array.isArray(r) ? r.map((c) => String(c ?? '')).join(' ') : ''))
      .join('\n');

    const course = detectCourse(allText) || detectCourse(sheetName);
    const semester = detectSemester(allText) ?? detectSemester(sheetName);
    const yearOfStudy = detectYearOfStudy(allText, semester);
    const sessionInfo = detectExamSession(allText);
    const examTime = detectExamTime(allText);
    const regulationWef = detectRegulationWef(allText);

    const papers: ExamPaperSlot[] = [];
    for (let r = 0; r < matrix.length; r++) {
      const row = Array.isArray(matrix[r]) ? matrix[r].map((c) => String(c ?? '').trim()) : [];
      if (row.every((c) => !c)) continue;
      // Find any cell that parses as an ISO date
      let dateCol = -1;
      let isoDate = '';
      for (let c = 0; c < row.length; c++) {
        const parsed = normalizeDateTokenToIso(row[c]);
        if (parsed) {
          dateCol = c;
          isoDate = parsed;
          break;
        }
      }
      if (!isoDate) continue;
      // Skip notice date rows
      if (row.some((c) => /\bDate\s*:/i.test(c) || /Controller\s+of\s+Exam/i.test(c))) continue;

      const rest = row.filter((_, idx) => idx !== dateCol).filter(Boolean);
      const sNo = /^\d{1,2}$/.test(row[0] || '') ? row[0] : String(papers.length + 1);
      const dayCell = rest.find((c) =>
        /^(Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday)$/i.test(c),
      );
      const marksCell = [...rest].reverse().find((c) => /^(100|80|75|70|60|50|40|25)$/.test(c));
      const subjectParts = rest.filter(
        (c) => c !== sNo && c !== dayCell && c !== marksCell,
      );
      const subjectJoined = subjectParts.join(' ').trim();
      const codes = extractPaperCodes(subjectJoined);

      papers.push({
        sNo,
        examDate: isoDate,
        day: dayCell || dayNameForIso(isoDate),
        paperCode: codes.join(' / '),
        subject: cleanSubjectText(subjectJoined) || `Paper ${sNo}`,
        maxMarks: marksCell ? Number(marksCell) : 75,
      });
    }

    const sortedDates = papers.map((p) => p.examDate).sort();
    const firstExamDate = sortedDates[0] || '';
    const lastExamDate = sortedDates[sortedDates.length - 1] || '';
    let examYear = sessionInfo.year;
    let examMonth = sessionInfo.month;
    if (lastExamDate) {
      const m = /^(\d{4})-(\d{2})-\d{2}$/.exec(lastExamDate);
      if (m) {
        examYear = Number(m[1]);
        examMonth = Number(m[2]);
      }
    }

    const batchInference = inferAcademicYearAndBatch({
      course,
      semester,
      yearOfStudy,
      examYear,
      examMonth,
      activeCohorts,
    });
    const warnings = [...batchInference.warnings];
    if (papers.length === 0) {
      warnings.push('No examination date rows were found in this worksheet.');
    }

    const romanLabels = ['', 'I', 'II', 'III', 'IV', 'V', 'VI', 'VII', 'VIII', 'IX', 'X'];
    candidates.push({
      pageNumber: sheetIdx + 1,
      title: [course || sheetName, semester ? `Sem ${romanLabels[semester] || semester}` : '', sessionInfo.label]
        .filter(Boolean)
        .join(' · '),
      course,
      batch: batchInference.batch,
      semester,
      yearOfStudy,
      academicYear: batchInference.academicYear,
      examSession: sessionInfo.label,
      examTime,
      regulationWef,
      timetableDate: '',
      firstExamDate,
      lastExamDate,
      papers,
      matchedStudentCount: batchInference.matchedStudentCount,
      availableCourseBatches: batchInference.availableCourseBatches,
      needsReview: !course || !semester || !batchInference.batch || !lastExamDate || warnings.length > 0,
      warnings,
    });
  });

  return {
    sourceFileName: fileName,
    parserUsed: 'local-spreadsheet',
    pageCount: candidates.length,
    candidates,
  };
}

function parsePlainTextTimetable(
  text: string,
  fileName: string,
  activeCohorts: ActiveCohortLookup[],
): ParsedTimetableResponse {
  const rawLines = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const pseudoWords: PositionedWord[] = [];
  rawLines.forEach((line, idx) => {
    const y = (idx + 1) / Math.max(20, rawLines.length + 2);
    const parts = line.split(/\s+/);
    parts.forEach((word, wIdx) => {
      const x = Math.min(0.95, wIdx * 0.08 + 0.05);
      pseudoWords.push({ page: 1, x, xEnd: x + 0.07, y, text: word });
    });
  });
  const candidates = parseTimetablePageWords(1, pseudoWords, activeCohorts);
  return {
    sourceFileName: fileName,
    parserUsed: 'local-text',
    pageCount: 1,
    candidates,
  };
}

/**
 * 100% Offline Examination Timetable Document Parser.
 * Uses local PDF text-layer extraction (pdfjs-dist), embedded image extraction (pdf-lib),
 * offline local OCR (tesseract.js with @tesseract.js-data/eng), and spreadsheet parsing (xlsx).
 * Strictly zero external AI APIs or network calls.
 */
export async function parseExamTimetableDocument(input: {
  buffer: Buffer;
  fileName: string;
  mimeType: string;
  activeCohorts: ActiveCohortLookup[];
}): Promise<ParsedTimetableResponse> {
  const lowerName = input.fileName.toLowerCase();
  const mime = input.mimeType.toLowerCase();

  // Excel / CSV
  if (
    lowerName.endsWith('.xlsx') ||
    lowerName.endsWith('.xls') ||
    lowerName.endsWith('.csv') ||
    mime.includes('spreadsheet') ||
    mime.includes('excel') ||
    mime === 'text/csv'
  ) {
    return parseSpreadsheetTimetable(input.buffer, input.fileName, input.activeCohorts);
  }

  // Plain text
  if (lowerName.endsWith('.txt') || mime === 'text/plain') {
    return parsePlainTextTimetable(
      input.buffer.toString('utf8'),
      input.fileName,
      input.activeCohorts,
    );
  }

  // Image (PNG / JPG / WebP) -> local offline Tesseract OCR
  if (
    mime.startsWith('image/') ||
    /\.(png|jpe?g|webp|bmp)$/.test(lowerName)
  ) {
    const worker = await getOfflineOcrWorker();
    const res = await worker.recognize(input.buffer, {}, { text: false, tsv: true });
    const words = parseTsvToPositionedWords(res.data.tsv || '', 1);
    const candidates = parseTimetablePageWords(1, words, input.activeCohorts);
    return {
      sourceFileName: input.fileName,
      parserUsed: 'local-ocr',
      pageCount: 1,
      candidates,
    };
  }

  // PDF (digital text layer first, per-page offline OCR fallback if scanned)
  if (mime === 'application/pdf' || lowerName.endsWith('.pdf')) {
    let textExtraction: {
      pages: Map<number, PositionedWord[]>;
      pageCount: number;
      totalChars: number;
    } | null = null;
    try {
      textExtraction = await extractWordsFromPdfByPage(input.buffer);
    } catch {
      textExtraction = null;
    }

    let embeddedImages: Map<number, Buffer> | null = null;
    let usedOcr = false;
    const pageCount = textExtraction?.pageCount || 1;
    const candidates: ParsedTimetableCandidate[] = [];

    for (let pageNo = 1; pageNo <= pageCount; pageNo++) {
      let pageWords = textExtraction?.pages.get(pageNo) || [];
      const pageCharCount = pageWords.reduce((sum, w) => sum + w.text.length, 0);

      // If this page has sparse/no text layer, fall back to offline OCR on embedded JPEG scan
      if (pageCharCount < 60) {
        if (!embeddedImages) {
          try {
            embeddedImages = await extractEmbeddedJpegsFromPdf(input.buffer);
          } catch {
            embeddedImages = new Map();
          }
        }
        const imgBuf = embeddedImages.get(pageNo);
        if (imgBuf) {
          const worker = await getOfflineOcrWorker();
          const res = await worker.recognize(imgBuf, {}, { text: false, tsv: true });
          pageWords = parseTsvToPositionedWords(res.data.tsv || '', pageNo);
          usedOcr = true;
        }
      }

      const pageCandidates = parseTimetablePageWords(pageNo, pageWords, input.activeCohorts);
      if (pageCandidates.length > 0) {
        candidates.push(...pageCandidates);
      }
    }

    if (candidates.length === 0) {
      throw new Error(
        'Could not extract timetable text from this PDF. If it is a scanned image PDF, export the pages as PNG/JPG or an Excel/CSV sheet and upload again.',
      );
    }

    return {
      sourceFileName: input.fileName,
      parserUsed: usedOcr ? 'local-pdf+ocr' : 'local-pdf',
      pageCount,
      candidates,
    };
  }

  throw new Error(
    'Unsupported timetable format. Upload a PDF, image (PNG/JPG), Excel (.xlsx/.xls), CSV, or text timetable.',
  );
}
