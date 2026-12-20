import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { PDFDict, PDFDocument, PDFName, PDFRawStream } from 'pdf-lib';
import * as pdfjsLib from 'pdfjs-dist/legacy/build/pdf.mjs';
import { createWorker, type Worker } from 'tesseract.js';
import {
  cleanRegNoDigits,
  normalizeReadmissionRow,
  parseAcademicYear,
  parseSemesterNumber,
  type NormalizedReadmissionEntry,
  type ParsedReadmissionOrder,
  type RawReadmissionRowInput,
} from '../src/utils/readmission.ts';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PROJECT_ROOT = path.resolve(__dirname, '..');

interface PositionedWord {
  page: number;
  x: number; // 0..1 from left
  xEnd: number; // 0..1 from left
  y: number; // 0..1 from top
  text: string;
}

export type ReadmissionColumnRole =
  | 'sno'
  | 'name'
  | 'regno'
  | 'prev_course_college'
  | 'break_of_study'
  | 'target_course_college'
  | 'remarks';

export interface SemanticColumn {
  role: ReadmissionColumnRole;
  xMin: number;
  xMax: number;
  centerX: number;
}

interface DiscoveredTableSchema {
  headerStartY: number;
  dataStartY: number;
  columns: SemanticColumn[];
}

let sharedOcrWorkerPromise: Promise<Worker> | null = null;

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

async function getOcrWorker(): Promise<Worker> {
  if (!sharedOcrWorkerPromise) {
    sharedOcrWorkerPromise = (async () => {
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
      sharedOcrWorkerPromise = null;
      throw err;
    });
  }
  return sharedOcrWorkerPromise;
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

async function extractWordsFromPdfTextLayer(pdfBuffer: Buffer): Promise<{
  words: PositionedWord[];
  pageCount: number;
  totalChars: number;
}> {
  const loadingTask = pdfjsLib.getDocument({
    data: new Uint8Array(pdfBuffer),
    useSystemFonts: true,
    verbosity: pdfjsLib.VerbosityLevel.ERRORS,
  });
  const doc = await loadingTask.promise;
  const words: PositionedWord[] = [];
  let totalChars = 0;

  try {
    for (let pageNo = 1; pageNo <= doc.numPages; pageNo++) {
      const page = await doc.getPage(pageNo);
      const vp = page.getViewport({ scale: 1 });
      const tc = await page.getTextContent();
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
        words.push({
          page: pageNo,
          x: Math.max(0, Math.min(1, rawX / vp.width)),
          xEnd: Math.max(0, Math.min(1, (rawX + rawW) / vp.width)),
          y: Math.max(0, Math.min(1, rawY / vp.height)),
          text,
        });
        totalChars += text.length;
      }
    }
    return { words, pageCount: doc.numPages, totalChars };
  } finally {
    try {
      await loadingTask.destroy();
    } catch {
      // ignore cleanup errors
    }
  }
}

async function extractEmbeddedJpegsFromPdf(pdfBuffer: Buffer): Promise<
  Array<{ pageNo: number; buffer: Buffer }>
> {
  const pdfDoc = await PDFDocument.load(pdfBuffer, { ignoreEncryption: true });
  const pages = pdfDoc.getPages();
  const out: Array<{ pageNo: number; buffer: Buffer }> = [];

  for (let i = 0; i < pages.length; i++) {
    const res = pages[i].node.Resources();
    const xobjs = res?.lookup(PDFName.of('XObject'));
    if (!(xobjs instanceof PDFDict)) continue;

    let bestOnPage: { buffer: Buffer; area: number } | null = null;
    for (const [, ref] of xobjs.entries()) {
      const obj = pdfDoc.context.lookup(ref);
      if (!(obj instanceof PDFRawStream)) continue;
      const subtype = obj.dict.get(PDFName.of('Subtype'))?.toString();
      const filter = obj.dict.get(PDFName.of('Filter'))?.toString();
      const w = Number(obj.dict.get(PDFName.of('Width'))?.toString() || 0);
      const h = Number(obj.dict.get(PDFName.of('Height'))?.toString() || 0);
      if (subtype === '/Image' && filter === '/DCTDecode' && w >= 400 && h >= 400) {
        const area = w * h;
        if (!bestOnPage || area > bestOnPage.area) {
          bestOnPage = { buffer: Buffer.from(obj.contents), area };
        }
      }
    }
    if (bestOnPage) {
      out.push({ pageNo: i + 1, buffer: bestOnPage.buffer });
    }
  }
  return out;
}

async function runOcrOnImageBuffers(
  images: Array<{ pageNo: number; buffer: Buffer }>,
): Promise<PositionedWord[]> {
  const worker = await getOcrWorker();
  const allWords: PositionedWord[] = [];
  for (const img of images) {
    const res = await worker.recognize(img.buffer, {}, { text: false, tsv: true });
    const pageWords = parseTsvToPositionedWords(res.data.tsv || '', img.pageNo);
    allWords.push(...pageWords);
  }
  return allWords;
}

function groupWordsIntoLines(words: PositionedWord[], yTolerance = 0.0085): {
  y: number;
  words: PositionedWord[];
  text: string;
}[] {
  const sorted = [...words].sort((a, b) => a.y - b.y || a.x - b.x);
  const lines: { y: number; words: PositionedWord[]; text: string }[] = [];
  for (const w of sorted) {
    const last = lines[lines.length - 1];
    if (last && Math.abs(w.y - last.y) <= yTolerance) {
      last.words.push(w);
      last.y = (last.y * (last.words.length - 1) + w.y) / last.words.length;
    } else {
      lines.push({ y: w.y, words: [w], text: '' });
    }
  }
  for (const line of lines) {
    line.words.sort((a, b) => a.x - b.x);
    line.text = line.words.map((w) => w.text).join(' ').replace(/\s+/g, ' ').trim();
  }
  return lines;
}

export async function extractPdfTextWithOcrFallback(
  buffer: Buffer,
  mimeType = 'application/pdf',
): Promise<{
  text: string;
  usedOcr: boolean;
  pageCount: number;
  sha256: string;
}> {
  const sha256 = crypto.createHash('sha256').update(buffer).digest('hex');
  const normMime = String(mimeType || 'application/pdf').toLowerCase();

  if (normMime.startsWith('image/')) {
    const words = await runOcrOnImageBuffers([{ pageNo: 1, buffer }]);
    const lines = groupWordsIntoLines(words, 0.009);
    return {
      text: lines.map((l) => l.text).filter(Boolean).join('\n'),
      usedOcr: true,
      pageCount: 1,
      sha256,
    };
  }

  let pageCount = 1;
  let textLayerWords: PositionedWord[] = [];
  let totalChars = 0;
  try {
    const layer = await extractWordsFromPdfTextLayer(buffer);
    pageCount = Math.max(1, layer.pageCount);
    textLayerWords = layer.words;
    totalChars = layer.totalChars;
  } catch {
    // fallback to embedded JPEG OCR if pdfjs text extraction fails
  }

  const formatPageLines = (words: PositionedWord[]): string => {
    const byPage = new Map<number, PositionedWord[]>();
    for (const w of words) {
      const list = byPage.get(w.page) || [];
      list.push(w);
      byPage.set(w.page, list);
    }
    const pages = Array.from(byPage.keys()).sort((a, b) => a - b);
    const out: string[] = [];
    for (const p of pages) {
      const lines = groupWordsIntoLines(byPage.get(p) || [], 0.0085);
      for (const line of lines) {
        if (line.text) out.push(line.text);
      }
    }
    return out.join('\n').trim();
  };

  if (totalChars >= 80 && textLayerWords.length > 0) {
    return {
      text: formatPageLines(textLayerWords),
      usedOcr: false,
      pageCount,
      sha256,
    };
  }

  const jpegs = await extractEmbeddedJpegsFromPdf(buffer);
  if (jpegs.length > 0) {
    const ocrWords = await runOcrOnImageBuffers(jpegs);
    const ocrText = formatPageLines(ocrWords);
    if (ocrText.length >= totalChars) {
      return {
        text: ocrText,
        usedOcr: true,
        pageCount: Math.max(pageCount, jpegs.length),
        sha256,
      };
    }
  }

  return {
    text: formatPageLines(textLayerWords),
    usedOcr: false,
    pageCount,
    sha256,
  };
}

function median(values: number[]): number {
  if (values.length === 0) return 0;
  const s = [...values].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 === 1 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
}

function isVerticalBorderArtifact(w: PositionedWord): boolean {
  const t = w.text.trim();
  if (!t) return true;
  if (/^[|¦│[\]_]+$/.test(t)) return true;
  return false;
}

function cleanOrderNumber(raw: string): string {
  return raw
    .replace(/\s+/g, ' ')
    .replace(/No\.\s*AKNU\s*\/\s*CDC[I|l1]/i, 'No.AKNU/CDC/')
    .replace(/\bSubj\s+ect\b/gi, 'Subject')
    .replace(/lBreakfiransfer/i, '/Break/Transfer')
    .replace(/lBreak/i, '/Break')
    .replace(/firansfer/i, '/Transfer')
    .replace(/(20\d{2})\s*[-–]\s*(\d)\s+(\d)\b/g, '$1-$2$3')
    .replace(/\s+[I|l]\s+(20\d{2}[-–]\d{2})\b/g, '/$1')
    .replace(/(20\d{2}[-–]\d{2})\s*[1I|l]\s*(\d{1,3})\b/, '$1/$2')
    .replace(/\s*\/\s*/g, '/')
    .replace(/\s+Date\s*:.*$/i, '')
    .trim();
}

function cleanOrderDate(raw: string): string {
  return raw
    .replace(/["'`,]/g, '.')
    .replace(/\.+/g, '.')
    .replace(/\s+/g, '')
    .trim();
}

function extractOrderMetadata(
  page1Words: PositionedWord[],
  tableHeaderY: number,
  defaultAcademicYear: string,
): { orderNo: string; orderDate: string; academicYear: string; subject: string } {
  const preambleWords = page1Words.filter((w) => w.y < tableHeaderY);
  const lines = groupWordsIntoLines(preambleWords, 0.01);
  const fullText = lines.map((l) => l.text).join('\n');

  let orderNo = '';
  const orderMatch = /(No\.?\s*AKNU[^\n]{4,90})/i.exec(fullText);
  if (orderMatch) {
    orderNo = cleanOrderNumber(orderMatch[1]);
  }

  let orderDate = '';
  const dateMatch = /Date\s*[:.]?\s*([0-9]{1,2}\s*[-./"']\s*[0-9]{1,2}\s*[-./"']\s*[0-9]{2,4})/i.exec(
    fullText,
  );
  if (dateMatch) {
    orderDate = cleanOrderDate(dateMatch[1]);
  }

  let subject = '';
  const subMatch = /Sub\s*[:.]?\s*([\s\S]{10,320}?)(?:\bRef\s*[:.]|\n\s*\*\*\*|$)/i.exec(fullText);
  if (subMatch) {
    subject = subMatch[1].replace(/\s+/g, ' ').trim();
  }

  let academicYear = defaultAcademicYear;
  const ayMatch =
    /(?:during(?:\s+the)?(?:\s+academic\s+year)?|year)\s+(20\d[\ds]\s*[-–/]\s*\d[\ds])/i.exec(
      fullText,
    ) || /(20\d{2}\s*[-–]\s*\d{2})/.exec(fullText);
  if (ayMatch) {
    academicYear = parseAcademicYear(ayMatch[1])?.label || defaultAcademicYear;
  }

  return { orderNo, orderDate, academicYear, subject };
}

const ANY_COURSE_LINE_RE =
  /(?:(?:B\.?\s*B\.?\s*A\.?|B\.?\s*A\.?|8\.?\s*A\.?)?["'`.,\s]*(?:LL["'`.,\s]*B|I,I,\.?[BR])\b|\bB\.?\s*Com\.?\b|\bB\.?\s*Sc\.?\b|\bB\.?\s*So\.?\b|\bB\.?\s*A\.?\s*\(|\bM\.?\s*B\.?\s*A\b|\bM\.?\s*C\.?\s*A\b|\bM\.?\s*Sc\.?\b|\bM\.?\s*Com\.?\b|\bB\.?\s*Ed\.?\b|\bB\.?\s*Tech\.?\b|\bM\.?\s*A\.?\s*\()/i;

/**
 * Determines whether a continuation page (p > 1) actually contains readmission table rows
 * rather than rotated Annexure sheets, subject-exemption notes, or signature pages.
 * Filtering non-table pages BEFORE column discovery prevents rotated garbage text from
 * collapsing column gutters across the document.
 */
function isValidTableContinuationPage(pageWords: PositionedWord[]): boolean {
  if (pageWords.length === 0) return false;

  // Reject rotated OCR gibberish pages (high density of non-alphanumeric symbol soup)
  let symbolNoiseCount = 0;
  let regNoCount = 0;
  let courseOrSemCount = 0;

  for (const w of pageWords) {
    const t = w.text.trim();
    if (!t) continue;
    const alnum = (t.match(/[A-Za-z0-9]/g) || []).length;
    if (alnum === 0 || (t.length >= 2 && alnum / t.length < 0.45)) {
      symbolNoiseCount++;
    }
    const digits = cleanRegNoDigits(t);
    if (/^\d{8,14}$/.test(digits) && /\d{5,}/.test(t.replace(/[\s.'-]/g, ''))) {
      regNoCount++;
    }
    if (
      ANY_COURSE_LINE_RE.test(t) ||
      /\b(?:Semester|College|Institute|Eligible|University)\b/i.test(t)
    ) {
      courseOrSemCount++;
    }
  }

  const noiseRatio = symbolNoiseCount / Math.max(1, pageWords.length);
  if (noiseRatio > 0.28) return false;
  if (regNoCount >= 1) return true;
  return courseOrSemCount >= 4;
}

interface RawHorizontalBand {
  xMin: number;
  xMax: number;
  centerX: number;
  dataMinX: number;
  dataMaxX: number;
}

/**
 * Discovers physical vertical columns purely from the document's own horizontal occupancy
 * (and repeating vertical table ruling lines `|` when present) — ZERO hardcoded column order!
 */
function discoverPhysicalColumnBands(
  bodyWords: PositionedWord[],
  allPipeWords: PositionedWord[],
): RawHorizontalBand[] {
  const BINS = 250; // 0.004 resolution across page width 0..1
  const hist = new Float64Array(BINS);

  // Count distinct rows/lines per bin (slightly trim edges to expose narrow gutters cleanly)
  for (const w of bodyWords) {
    const startX = Math.max(0, w.x + 0.0015);
    const endX = Math.min(0.999, Math.max(startX + 0.002, w.xEnd - 0.0015));
    const b0 = Math.max(0, Math.min(BINS - 1, Math.floor(startX * BINS)));
    const b1 = Math.max(0, Math.min(BINS - 1, Math.floor(endX * BINS)));
    for (let b = b0; b <= b1; b++) {
      hist[b] += 1;
    }
  }

  // Zero out bins that correspond to repeating vertical ruling bars `|` across >= 2 rows
  const pipeClusters: number[][] = [];
  const pipeXs = allPipeWords
    .filter((w) => /^[|¦│]$/.test(w.text.trim()))
    .map((w) => (w.x + w.xEnd) / 2)
    .sort((a, b) => a - b);
  for (const px of pipeXs) {
    const last = pipeClusters[pipeClusters.length - 1];
    if (last && px - last[last.length - 1] <= 0.012) last.push(px);
    else pipeClusters.push([px]);
  }
  const confirmedPipes = pipeClusters
    .filter((c) => c.length >= 2)
    .map((c) => median(c));

  for (const px of confirmedPipes) {
    const bc = Math.max(0, Math.min(BINS - 1, Math.floor(px * BINS)));
    hist[bc] = 0;
    if (bc > 0) hist[bc - 1] = 0;
    if (bc + 1 < BINS) hist[bc + 1] = 0;
  }

  // Extract contiguous occupied segments separated by low-occupancy gutters
  const maxBin = Math.max(1, ...Array.from(hist));
  const noiseFloor = maxBin >= 12 ? 1 : 0; // tolerate a single stray overlapping word in a gutter

  const rawSegments: Array<{ bStart: number; bEnd: number; mass: number }> = [];
  let inSeg = false;
  let segStart = 0;
  let segMass = 0;

  for (let b = 0; b < BINS; b++) {
    const occupied = hist[b] > noiseFloor;
    if (occupied && !inSeg) {
      inSeg = true;
      segStart = b;
      segMass = hist[b];
    } else if (occupied && inSeg) {
      segMass += hist[b];
    } else if (!occupied && inSeg) {
      rawSegments.push({ bStart: segStart, bEnd: b - 1, mass: segMass });
      inSeg = false;
      segMass = 0;
    }
  }
  if (inSeg) {
    rawSegments.push({ bStart: segStart, bEnd: BINS - 1, mass: segMass });
  }

  // Merge tiny horizontal gaps (<= 2 bins = 0.008) unless separated by a confirmed vertical ruling pipe
  const mergedSegs: Array<{ bStart: number; bEnd: number; mass: number }> = [];
  for (const seg of rawSegments) {
    const prev = mergedSegs[mergedSegs.length - 1];
    if (prev) {
      const gapBins = seg.bStart - prev.bEnd - 1;
      const gapStartX = (prev.bEnd + 1) / BINS;
      const gapEndX = seg.bStart / BINS;
      const hasPipeInGap = confirmedPipes.some((px) => px >= gapStartX - 0.006 && px <= gapEndX + 0.006);
      // Intra-column word spacing only leaves 0-1 bin dips across multi-row tables; >= 2 empty bins (0.008) is a real column gutter
      if (!hasPipeInGap && gapBins <= 1) {
        prev.bEnd = seg.bEnd;
        prev.mass += seg.mass;
        continue;
      }
    }
    mergedSegs.push({ ...seg });
  }

  // Filter out tiny single-speck noise fragments (< 2 words total mass and very narrow)
  const significant = mergedSegs.filter((s) => s.mass >= 2 || (s.bEnd - s.bStart) >= 3);
  if (significant.length === 0) return [];

  // Convert segments into full-width contiguous bands split cleanly at gutter midpoints (or confirmed pipes)
  const bands: RawHorizontalBand[] = significant.map((seg) => ({
    xMin: seg.bStart / BINS,
    xMax: (seg.bEnd + 1) / BINS,
    centerX: (seg.bStart + seg.bEnd + 1) / (2 * BINS),
    dataMinX: seg.bStart / BINS,
    dataMaxX: (seg.bEnd + 1) / BINS,
  }));

  for (let i = 0; i < bands.length; i++) {
    if (i === 0) {
      bands[i].xMin = 0;
    } else {
      const gapMin = bands[i - 1].dataMaxX;
      const gapMax = bands[i].dataMinX;
      const pipe = confirmedPipes.find((px) => px >= gapMin - 0.008 && px <= gapMax + 0.008);
      const split = pipe ?? (gapMin + gapMax) / 2;
      bands[i - 1].xMax = split;
      bands[i].xMin = split;
    }
    if (i === bands.length - 1) {
      bands[i].xMax = 1.0;
    }
  }

  // Recompute band centers from actual data spans
  for (const b of bands) {
    b.centerX = (b.dataMinX + b.dataMaxX) / 2;
  }

  return bands;
}

/**
 * Assesses every discovered physical column's semantic role by reading BOTH its header text
 * AND its actual body content across all pages — works even if columns are reordered, added, or removed!
 */
function classifyColumnsSemantically(
  bands: RawHorizontalBand[],
  headerBandWords: PositionedWord[],
  bodyWords: PositionedWord[],
): SemanticColumn[] {
  if (bands.length === 0) return [];

  interface BandAnalysis {
    idx: number;
    band: RawHorizontalBand;
    headerText: string;
    bodyLines: string[];
    scores: {
      sno: number;
      regno: number;
      break_of_study: number;
      remarks: number;
      name: number;
      course_college: number;
    };
    prevHint: number;
    targetHint: number;
    avgAcademicYear: number | null;
    avgSemester: number | null;
  }

  const analyses: BandAnalysis[] = bands.map((band, idx) => {
    const hdrW = headerBandWords.filter((w) => {
      const cx = (w.x + w.xEnd) / 2;
      return cx >= band.xMin && cx < band.xMax;
    });
    const headerText = groupWordsIntoLines(hdrW, 0.012)
      .map((l) => l.text)
      .join(' ')
      .trim();

    const colBodyWords = bodyWords.filter((w) => {
      const cx = (w.x + w.xEnd) / 2;
      return cx >= band.xMin && cx < band.xMax;
    });

    // Group per page so lines from different pages don't merge
    const byPage = new Map<number, PositionedWord[]>();
    for (const w of colBodyWords) {
      const arr = byPage.get(w.page) || [];
      arr.push(w);
      byPage.set(w.page, arr);
    }
    const bodyLines: string[] = [];
    for (const [, pWords] of byPage) {
      for (const line of groupWordsIntoLines(pWords, 0.009)) {
        if (line.text) bodyLines.push(line.text);
      }
    }

    const totalLines = Math.max(1, bodyLines.length);
    const width = band.dataMaxX - band.dataMinX;

    let snoLines = 0;
    let regNoLines = 0;
    let breakOnlyLines = 0;
    let remarksLines = 0;
    let courseCollegeLines = 0;
    let pureNameLines = 0;
    const ayStarts: number[] = [];
    const semNums: number[] = [];

    for (const line of bodyLines) {
      const t = line.trim();
      if (!t) continue;
      const digitsOnly = cleanRegNoDigits(t);

      if (/^\d{1,3}\.?$/.test(t) || (/^[0-9tIl|]{2,3}\.?$/.test(t) && /\d/.test(t))) snoLines++;
      if (/^\d{8,14}$/.test(digitsOnly) && /\d{6,}/.test(t.replace(/[\s.-]/g, ''))) regNoLines++;

      const isShortSemOnly = /^[IVX0-9A-Za-z]{1,4}\s*sem\.?$/i.test(t);
      const hasCourseOrCollege =
        ANY_COURSE_LINE_RE.test(t) ||
        (!isShortSemOnly &&
          /\b(?:College|Institute|University|Law|Kakinada|Bhimavaram|Rajamahendravaram|Rjy|Turangi|Tanuku|Sem(?:ester)?|Years?\s+Course|Management|Studies|Courses)\b/i.test(
            t,
          ));
      if (hasCourseOrCollege) courseCollegeLines++;

      const isBreakToken =
        /^(?:20\d[\ds]\s*[-–/]\s*\d[\ds]|20[1-4]\d\d{2}|\(\s*\d+\s*Months?\s*\)|[-–—]+|nil)$/i.test(
          t,
        );
      if (isBreakToken) breakOnlyLines++;

      if (/\b(?:Eligible\s+for|Need\s+to\s+write|backlog|baeklog|supplementary|condoned|permitted|Annexure)/i.test(t)) {
        remarksLines++;
      }

      if (
        !hasCourseOrCollege &&
        !isBreakToken &&
        !isShortSemOnly &&
        !/\d{4,}/.test(t) &&
        !/\b(?:Eligible|backlog|Months|Sem)\b/i.test(t) &&
        /[A-Za-z]{2,}/.test(t)
      ) {
        pureNameLines++;
      }

      // Collect academic years & semester numbers to distinguish Previous vs Target Course/College columns
      const ayMatch = /20\d[\ds]\s*[-–/]\s*\d[\ds]/.exec(t);
      if (ayMatch) {
        const parsed = parseAcademicYear(ayMatch[0]);
        if (parsed) ayStarts.push(parsed.startYear);
      }
      const semMatch = /(?:^|[\s,.)])([IVX0-9A-Za-z|%]{1,5})\s*(?:st|nd|rd|th)?\s*sem(?:ester)?\b/i.exec(t);
      if (semMatch) {
        const sn = parseSemesterNumber(semMatch[1]);
        if (sn) semNums.push(sn);
      }
    }

    const snoRatio = snoLines / totalLines;
    const regRatio = regNoLines / totalLines;
    const breakRatio = breakOnlyLines / totalLines;
    const remarksRatio = remarksLines / totalLines;
    const courseRatio = courseCollegeLines / totalLines;
    const nameRatio = pureNameLines / totalLines;

    const h = headerText.toLowerCase();
    const scores = {
      sno:
        (/\b(?:s\.?\s*no|sl\.?\s*no|sr\.?\s*no)\b/.test(h) ? 6 : 0) +
        snoRatio * 7 +
        (width < 0.085 && snoLines >= 2 ? 2 : 0) -
        courseRatio * 6 -
        regRatio * 6,
      regno:
        (/\b(?:regd?\.?\s*no|register|hall\s*ticket|ht\.?\s*no)\b/.test(h) ? 7 : 0) +
        regRatio * 10 -
        courseRatio * 6,
      break_of_study:
        (/\b(?:break|gap|discontinu)/i.test(h) ? 7 : 0) +
        breakRatio * 9 +
        (/\bstudy\b/.test(h) && !/college|course/.test(h) ? 3 : 0) -
        courseRatio * 8 -
        remarksRatio * 8,
      remarks:
        (/\b(?:remarks?|eligib|notes?|status)/i.test(h) ? 7 : 0) +
        remarksRatio * 10 -
        courseRatio * 4,
      name:
        (/\b(?:candidate|student)/i.test(h) || (/\bname\b/.test(h) && !/course|college/.test(h))
          ? 7
          : 0) +
        nameRatio * 7 -
        courseRatio * 8 -
        regRatio * 8 -
        breakRatio * 6 -
        remarksRatio * 8 -
        snoRatio * 6,
      course_college:
        (/\b(?:course|college|studied|seeks|admission|institution)\b/.test(h) ? 5 : 0) +
        courseRatio * 10 -
        regRatio * 6 -
        breakRatio * 6 -
        remarksRatio * 5,
    };

    const prevHint =
      (/\b(?:where\s+studied|studied|previous|prev|from\s+college)\b/.test(h) ? 6 : 0) -
      (/\b(?:seeks|seeking|admission|to\s+college|readmit)\b/.test(h) ? 6 : 0);
    const targetHint =
      (/\b(?:seeks|seeking|admission|to\s+college|readmit|target)\b/.test(h) ? 6 : 0) -
      (/\b(?:where\s+studied|studied|previous|prev|from\s+college)\b/.test(h) ? 6 : 0);

    return {
      idx,
      band,
      headerText,
      bodyLines,
      scores,
      prevHint,
      targetHint,
      avgAcademicYear: ayStarts.length > 0 ? ayStarts.reduce((a, b) => a + b, 0) / ayStarts.length : null,
      avgSemester: semNums.length > 0 ? semNums.reduce((a, b) => a + b, 0) / semNums.length : null,
    };
  });

  const assigned = new Map<number, ReadmissionColumnRole>();

  const claimBest = (
    role: 'sno' | 'regno' | 'break_of_study' | 'remarks' | 'name',
    minScore: number,
  ) => {
    let best: BandAnalysis | null = null;
    for (const a of analyses) {
      if (assigned.has(a.idx)) continue;
      if (a.scores[role] < minScore) continue;
      if (!best || a.scores[role] > best.scores[role]) {
        best = a;
      }
    }
    if (best) {
      assigned.set(best.idx, role);
    }
  };

  // Claim unambiguous unique roles first (order-independent!)
  claimBest('regno', 3.5);
  claimBest('remarks', 3.5);
  claimBest('break_of_study', 3.5);
  claimBest('sno', 3.0);

  // Identify Course/College columns from remaining unassigned bands
  const courseCandidates = analyses
    .filter((a) => !assigned.has(a.idx) && a.scores.course_college >= 3.0)
    .sort((a, b) => b.scores.course_college - a.scores.course_college)
    .slice(0, 2);

  if (courseCandidates.length === 2) {
    const [cA, cB] = courseCandidates;
    // Compare semantically: target has later academic year / higher semester / "seeks admission" header
    let aIsTargetScore = cA.targetHint - cA.prevHint - (cB.targetHint - cB.prevHint);
    if (cA.avgAcademicYear !== null && cB.avgAcademicYear !== null && Math.abs(cA.avgAcademicYear - cB.avgAcademicYear) >= 0.3) {
      aIsTargetScore += cA.avgAcademicYear > cB.avgAcademicYear ? 8 : -8;
    }
    if (cA.avgSemester !== null && cB.avgSemester !== null && Math.abs(cA.avgSemester - cB.avgSemester) >= 0.3) {
      aIsTargetScore += cA.avgSemester > cB.avgSemester ? 4 : -4;
    }
    // Tie-breaker: right-most column is usually Target
    if (aIsTargetScore === 0) {
      aIsTargetScore = cA.band.centerX > cB.band.centerX ? 1 : -1;
    }
    if (aIsTargetScore > 0) {
      assigned.set(cA.idx, 'target_course_college');
      assigned.set(cB.idx, 'prev_course_college');
    } else {
      assigned.set(cB.idx, 'target_course_college');
      assigned.set(cA.idx, 'prev_course_college');
    }
  } else if (courseCandidates.length === 1) {
    assigned.set(courseCandidates[0].idx, 'target_course_college');
  }

  // Claim Student Name from remaining unassigned bands
  claimBest('name', 2.0);

  // Build final SemanticColumn list sorted left-to-right
  const result: SemanticColumn[] = [];
  for (const a of analyses) {
    const role = assigned.get(a.idx);
    if (!role) continue;
    result.push({
      role,
      xMin: a.band.xMin,
      xMax: a.band.xMax,
      centerX: a.band.centerX,
    });
  }

  return result.sort((a, b) => a.centerX - b.centerX);
}

function detectHeaderAndSchema(
  page1Words: PositionedWord[],
  allWords: PositionedWord[],
  pageFooterMap: Map<number, number>,
): DiscoveredTableSchema {
  // Locate the table header row anywhere in y ∈ [0.18, 0.78] (regardless of column order!)
  const headerKeywords: PositionedWord[] = [];
  for (const w of page1Words) {
    if (w.y < 0.18 || w.y > 0.78) continue;
    const t = w.text.toLowerCase().trim();
    if (
      /regd?\.?\s*no/.test(t) ||
      /^(?:candidate|studied|where|break|study|seeks|admission|remarks|s\.?no|sl\.?no)$/.test(t)
    ) {
      headerKeywords.push(w);
    }
  }

  // Cluster header keywords vertically and pick the densest horizontal header band
  let headerStartY = 0.45;
  let headerBottomY = 0.48;
  let dataStartY = 0.49;

  if (headerKeywords.length >= 2) {
    const yClusters: PositionedWord[][] = [];
    for (const w of [...headerKeywords].sort((a, b) => a.y - b.y)) {
      const last = yClusters[yClusters.length - 1];
      if (last && w.y - last[last.length - 1].y <= 0.065) {
        last.push(w);
      } else {
        yClusters.push([w]);
      }
    }
    yClusters.sort((a, b) => b.length - a.length);
    const mainHdr = yClusters[0];
    const anchorY = Math.min(...mainHdr.map((w) => w.y));
    headerStartY = Math.max(0.04, anchorY - 0.032);
    headerBottomY = Math.max(...mainHdr.map((w) => w.y));

    // Skip the column-index strip ("1 2 3 4 5 6 [7]" or OCR noise right below header)
    let colNumRowY = headerBottomY;
    const belowHeaderLines = groupWordsIntoLines(
      page1Words.filter((w) => w.y > headerBottomY + 0.006 && w.y < headerBottomY + 0.055),
      0.011,
    );
    for (const line of belowHeaderLines) {
      if (
        ANY_COURSE_LINE_RE.test(line.text) ||
        /\b\d{9,12}\b/.test(line.text) ||
        /\b20\d{2}\s*[-–]\s*\d{2}\b/.test(line.text)
      ) {
        break;
      }
      const compact = line.text.replace(/\s+/g, '');
      const isColNumRow =
        /[1I]23456/.test(compact) ||
        (line.words.length >= 4 && /^[1-8I\s]+$/.test(line.text)) ||
        (line.y - headerBottomY <= 0.035 &&
          line.words.length >= 5 &&
          line.words[0].x < 0.15 &&
          line.words[line.words.length - 1].x > 0.68);
      if (isColNumRow) {
        colNumRowY = line.y;
        break;
      }
    }
    dataStartY = colNumRowY + 0.008;
  } else {
    // Content-driven fallback when column headers use unfamiliar wording or were clipped/garbled:
    // anchor the table start directly above the first 9-12 digit student register number on page 1.
    const regAnchors = page1Words
      .filter((w) => {
        if (w.y < 0.1) return false;
        const d = cleanRegNoDigits(w.text);
        return /^\d{9,12}$/.test(d) && /\d{6,}/.test(w.text.replace(/[\s.-]/g, ''));
      })
      .sort((a, b) => a.y - b.y);
    if (regAnchors.length > 0) {
      dataStartY = Math.max(0.06, regAnchors[0].y - 0.015);
      headerBottomY = Math.max(0.05, dataStartY - 0.01);
      headerStartY = Math.max(0.04, headerBottomY - 0.06);
    }
  }

  const headerBandWords = page1Words.filter(
    (w) => w.y >= headerStartY && w.y <= headerBottomY + 0.015 && !isVerticalBorderArtifact(w),
  );

  // Collect table body words ONLY from valid table pages (excludes rotated Annexures / notes pages!)
  const firstPageNo = page1Words[0]?.page ?? 1;
  const wordsByPage = new Map<number, PositionedWord[]>();
  for (const w of allWords) {
    const arr = wordsByPage.get(w.page) || [];
    arr.push(w);
    wordsByPage.set(w.page, arr);
  }
  const validTablePages = new Set<number>([firstPageNo]);
  for (const [pNo, pWords] of wordsByPage.entries()) {
    if (pNo !== firstPageNo && isValidTableContinuationPage(pWords)) {
      validTablePages.add(pNo);
    }
  }

  const allBodyWords: PositionedWord[] = [];
  const allPipeWords: PositionedWord[] = [];
  for (const w of allWords) {
    if (!validTablePages.has(w.page)) continue;
    const startY = w.page === firstPageNo ? dataStartY : 0.025;
    const endY = pageFooterMap.get(w.page) ?? 0.99;
    if (w.y < startY || w.y >= endY) continue;
    if (isVerticalBorderArtifact(w)) {
      allPipeWords.push(w);
    } else {
      allBodyWords.push(w);
    }
  }

  const physicalBands = discoverPhysicalColumnBands(allBodyWords, allPipeWords);
  let semanticCols = classifyColumnsSemantically(physicalBands, headerBandWords, allBodyWords);

  // Safety fallback ONLY if physical histogram found fewer than 3 semantic columns (e.g. single-row tiny scan)
  if (semanticCols.length < 3) {
    const hasRemarks = headerBandWords.some((w) => /remarks/i.test(w.text));
    semanticCols = hasRemarks
      ? [
          { role: 'sno', xMin: 0, xMax: 0.095, centerX: 0.05 },
          { role: 'name', xMin: 0.095, xMax: 0.228, centerX: 0.16 },
          { role: 'regno', xMin: 0.228, xMax: 0.352, centerX: 0.29 },
          { role: 'prev_course_college', xMin: 0.352, xMax: 0.512, centerX: 0.43 },
          { role: 'break_of_study', xMin: 0.512, xMax: 0.605, centerX: 0.56 },
          { role: 'target_course_college', xMin: 0.605, xMax: 0.756, centerX: 0.68 },
          { role: 'remarks', xMin: 0.756, xMax: 1.0, centerX: 0.88 },
        ]
      : [
          { role: 'sno', xMin: 0, xMax: 0.116, centerX: 0.06 },
          { role: 'name', xMin: 0.116, xMax: 0.288, centerX: 0.2 },
          { role: 'regno', xMin: 0.288, xMax: 0.43, centerX: 0.36 },
          { role: 'prev_course_college', xMin: 0.43, xMax: 0.635, centerX: 0.53 },
          { role: 'break_of_study', xMin: 0.635, xMax: 0.728, centerX: 0.68 },
          { role: 'target_course_college', xMin: 0.728, xMax: 1.0, centerX: 0.86 },
        ];
  }

  return {
    headerStartY,
    dataStartY,
    columns: semanticCols,
  };
}

function detectFooterStartY(pageWords: PositionedWord[]): number {
  const lines = groupWordsIntoLines(pageWords, 0.01);
  for (const line of lines) {
    if (
      /^(?:It\s+is\s+further\s+inform|The\s+above\s+transfer|The\s+above\s+students?|Cop(?:y|ies)\s+to\s*[:-]|DEAN\s+CDC)/i.test(
        line.text,
      )
    ) {
      return Math.max(0, line.y - 0.015);
    }
  }
  return 0.99;
}

function cleanCollegeText(raw: string): string {
  return raw
    .replace(/[|¦│]+/g, ' ')
    .replace(/\bLarv\b/gi, 'Law')
    .replace(/\blnstitute\b/g, 'Institute')
    .replace(/\bP\.S\.R["'`]/gi, 'P.S.R.')
    .replace(/Rajamahendravara\s+m\b/gi, 'Rajamahendravaram')
    .replace(/\s*,\s*/g, ', ')
    .replace(/\s+/g, ' ')
    .replace(/^[,.\-:\s]+|[,:\s]+$/g, '')
    .trim();
}

function cleanCourseText(raw: string): string {
  return raw
    .replace(/[|¦│"]+$/g, '')
    .replace(/^[|¦│"]+/g, '')
    .replace(/B\.?\s*B\.?\s*A\.?["'`,.\s]*LL\.?["'`,.\s]*B\.?/gi, 'BBA.LL.B.')
    .replace(/(?<!B\.?)B\.?\s*A\.?["'`,.\s]*LL\.?["'`,.\s]*B\.?/gi, 'B.A.LL.B.')
    .replace(/LL["'`,.:\s]+B\.?/gi, 'LL.B.')
    .replace(/\bN\s*I{1,2}\s*LL\.B/gi, 'III LL.B')
    .replace(/\bHI\s+(LL\.B|B\.A\.LL\.B)/gi, 'III $1')
    .replace(/\bIT\s+(LL\.B|B\.A\.LL\.B|M\.Sc|MBA)/gi, 'II $1')
    .replace(/\b11\s+(LL\.B|B\.A\.LL\.B|MBA)/gi, 'II $1')
    .replace(/\s+/g, ' ')
    .trim();
}

function parseCourseCollegeCell(words: PositionedWord[]): {
  course: string;
  academicYear: string;
  semester: string;
  college: string;
} {
  const cleanWords = words.filter((w) => !isVerticalBorderArtifact(w));
  const lines = groupWordsIntoLines(cleanWords, 0.0085);
  // Heal line-wrapped academic years ("2024-" + "25" -> "2024-25") and split glued AY+Semester ("2024-25III" -> "2024-25 III")
  const fullText = lines
    .map((l) => l.text)
    .join(' ')
    .replace(/\b(20\d[\dst])\s*[-–—]\s+(\d[\ds])\b/gi, '$1-$2')
    .replace(/\b(20\d[\dst][-–—]\d[\ds])([A-Za-z0-9]+)/gi, '$1 $2')
    .replace(/\s+/g, ' ')
    .trim();

  let course = '';
  let academicYear = '';
  let semester = '';
  const collegeLines: string[] = [];

  // 1) Extract Academic Year from anywhere in cell (supports "(2023-24)", "2024-25", wrapped "2024-\n25", or OCR "(202324)")
  const ayParenMatch =
    /\(?\s*(20\d[\dst]\s*[-–/]\s*\d[\ds])\s*\)?/i.exec(fullText) ||
    /\(\s*(20[1-4]\d\d{2})\s*\)/.exec(fullText);
  if (ayParenMatch) {
    const cleanedAyRaw = ayParenMatch[1].replace(/(\d{3})t/gi, '$11');
    const parsedAy = parseAcademicYear(cleanedAyRaw);
    academicYear = parsedAy ? parsedAy.label : cleanedAyRaw;
  }

  // 2) Extract Semester token from anywhere in cell (e.g. "II semester,", "III Semester", "TIT Semester", "VIII semester,", "IV Sem", "1AY% semester")
  const semMatch =
    /(?:^|[\s,.)])([IVX0-9A-Za-z|%]{1,5})\s*(?:st|nd|rd|th)?\s*(?:sem(?:ester)?|Memester)\b/i.exec(
      fullText,
    );
  if (semMatch) {
    semester = `${semMatch[1]} Semester`;
  }

  // 3) Walk lines to isolate course vs college name (healing wrapped "2024-" / "25" splits across lines)
  let prevLineEndedWithYearHyphen = false;
  for (const line of lines) {
    let t = line.text.trim();
    if (!t) continue;

    if (prevLineEndedWithYearHyphen) {
      t = t.replace(/^\d{2}\b\s*/, '');
      prevLineEndedWithYearHyphen = false;
    }
    if (/20\d[\dst]\s*[-–—]\s*$/i.test(t)) {
      prevLineEndedWithYearHyphen = true;
    }

    const normalizedLine = t.replace(/\b(20\d[\dst][-–—]\d[\ds])([A-Za-z0-9]+)/gi, '$1 $2');

    // Strip embedded academic year & semester clauses from the line to see what remains
    if (!course && ANY_COURSE_LINE_RE.test(normalizedLine)) {
      const courseOnly = normalizedLine
        .replace(/\(?\s*20\d[\dst]\s*[-–/]\s*(?:\d[\ds])?\s*\)?,?/gi, '')
        .replace(/\(\s*20[1-4]\d\d{2}\s*\),?/g, '')
        .replace(/,?\s*[IVX0-9A-Za-z|%]{1,5}\s*(?:st|nd|rd|th)?\s*(?:sem(?:ester)?|Memester)\.?,?/gi, '')
        .trim();
      course = cleanCourseText(courseOnly);
      continue;
    }

    // Attach "(3 Years Course)" / "(5 Years Course)" continuation line to course instead of college
    if (/^\(?\s*[35]\s*Years?\s*Course\s*\)?,?$/i.test(normalizedLine)) {
      if (course) course = `${course} ${normalizedLine.replace(/,+$/, '')}`.trim();
      continue;
    }

    // Remove pure academic-year and semester tokens before keeping remaining text as college name
    let cleanedLine = normalizedLine
      .replace(/\(?\s*20\d[\dst]\s*[-–/]\s*(?:\d[\ds])?\s*\)?,?/gi, ' ')
      .replace(/\(\s*20[1-4]\d\d{1,2}\s*\),?/g, ' ')
      .replace(/(?:^|[\s,.)])[IVX0-9A-Za-z|%]{1,5}\s*(?:st|nd|rd|th)?\s*(?:sem(?:ester)?|Memester)\.?,?/gi, ' ')
      .replace(/^\s*(?:sem(?:ester)?|Memester)\.?,?\s*/gi, ' ')
      .replace(/^[,.\-:\s]+|[,:\s]+$/g, '')
      .trim();

    if (cleanedLine && !/^[.\-:,;]+$/.test(cleanedLine)) {
      collegeLines.push(cleanedLine);
    }
  }

  return {
    course,
    academicYear,
    semester,
    college: cleanCollegeText(collegeLines.join(' ')),
  };
}

function cleanCandidateName(words: PositionedWord[]): string {
  const cleanWords = words.filter((w) => !isVerticalBorderArtifact(w));
  const lines = groupWordsIntoLines(cleanWords, 0.0085);
  const joined = lines
    .map((l) => l.text)
    .join(' ')
    .replace(/[|¦│_=~)]+/g, ' ')
    .replace(/\s+§(?=\s|$)/g, ' S')
    .replace(/\s+[:.,-]\s+/g, ' ')
    .replace(/^[:.,\-\s]+|[:.,\-\s]+$/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  return joined;
}

function extractBreakYears(words: PositionedWord[]): string {
  const cleanWords = words.filter((w) => !isVerticalBorderArtifact(w));
  const lines = groupWordsIntoLines(cleanWords, 0.0085);
  const years: string[] = [];
  for (const line of lines) {
    const matches = line.text.match(/20\d[\ds]\s*[-–/]\s*\d[\ds]|\b20[1-4]\d\d{2}\b/g);
    if (matches) {
      for (const m of matches) {
        const ay = parseAcademicYear(m);
        if (ay && !years.includes(ay.label)) {
          years.push(ay.label);
        }
      }
    }
  }
  return years.join(', ');
}

function extractRegNoFromCell(words: PositionedWord[]): string {
  const cleanWords = words.filter((w) => !isVerticalBorderArtifact(w));
  if (cleanWords.length === 0) return '';

  // Prefer a single token that already parses to a 9-12 digit register number
  const candidates = cleanWords
    .map((w) => cleanRegNoDigits(w.text))
    .filter((d) => /^\d{8,14}$/.test(d));
  if (candidates.length > 0) {
    candidates.sort((a, b) => {
      const score = (s: string) => (s.length === 10 || s.length === 12 ? 100 : s.length);
      return score(b) - score(a);
    });
    return candidates[0];
  }

  const lines = groupWordsIntoLines(cleanWords, 0.012);
  const raw = lines.map((l) => l.text).join('');
  return cleanRegNoDigits(raw);
}

function cleanRemarks(words: PositionedWord[]): string {
  const cleanWords = words.filter((w) => !isVerticalBorderArtifact(w));
  const lines = groupWordsIntoLines(cleanWords, 0.0085);
  return lines
    .map((l) => l.text)
    .join(' ')
    .replace(/\bbaeklog\b/gi, 'backlog')
    .replace(/\s+/g, ' ')
    .trim();
}

function clusterSortedValues(values: number[], threshold: number): number[] {
  const sorted = [...values].sort((a, b) => a - b);
  const clusters: number[][] = [];
  for (const v of sorted) {
    const last = clusters[clusters.length - 1];
    if (last && v - last[last.length - 1] <= threshold) {
      last.push(v);
    } else {
      clusters.push([v]);
    }
  }
  return clusters.map((c) => Math.min(...c));
}

function extractRowsFromPage(
  pageWords: PositionedWord[],
  dataStartY: number,
  footerStartY: number,
  columns: SemanticColumn[],
): RawReadmissionRowInput[] {
  const bodyWords = pageWords.filter(
    (w) => w.y >= dataStartY && w.y < footerStartY && !isVerticalBorderArtifact(w),
  );
  if (bodyWords.length === 0) return [];

  const cx = (w: PositionedWord) => (w.x + w.xEnd) / 2;
  const wordsForRole = (words: PositionedWord[], role: ReadmissionColumnRole): PositionedWord[] => {
    const col = columns.find((c) => c.role === role);
    if (!col) return [];
    return words.filter((w) => {
      const center = cx(w);
      return center >= col.xMin && center < col.xMax;
    });
  };

  // Detect exact row tops dynamically from whichever columns hold course/college, remarks, or regNo
  const prevLines = groupWordsIntoLines(wordsForRole(bodyWords, 'prev_course_college'), 0.0085);
  const targetLines = groupWordsIntoLines(wordsForRole(bodyWords, 'target_course_college'), 0.0085);
  const remarkLines = groupWordsIntoLines(wordsForRole(bodyWords, 'remarks'), 0.0085);

  const rowTopCandidates: number[] = [];
  for (const l of prevLines) {
    if (ANY_COURSE_LINE_RE.test(l.text)) rowTopCandidates.push(l.y);
  }
  for (const l of targetLines) {
    if (ANY_COURSE_LINE_RE.test(l.text)) rowTopCandidates.push(l.y);
  }
  // Remarks ("Eligible for ...") are often vertically centered in the row, so only add as a row top
  // if no course line already sits slightly above it (within 0.048).
  for (const l of remarkLines) {
    if (/Eligible\s+for/i.test(l.text)) {
      const hasCourseAbove = rowTopCandidates.some((cy) => l.y >= cy - 0.01 && l.y - cy <= 0.048);
      if (!hasCourseAbove) {
        rowTopCandidates.push(l.y);
      }
    }
  }

  let clusteredTops = clusterSortedValues(rowTopCandidates, 0.025);

  // Guard: verify every valid 8-14 digit Regd.No anchor on the page belongs to its own row band
  const regAnchorLines = groupWordsIntoLines(wordsForRole(bodyWords, 'regno'), 0.012).filter((l) =>
    /^\d{8,14}$/.test(cleanRegNoDigits(l.text)),
  );

  if (clusteredTops.length > 0 && regAnchorLines.length > 0) {
    const extraTops: number[] = [];
    for (const rl of regAnchorLines) {
      const hasNearbyTopAbove = clusteredTops.some((ty) => rl.y >= ty - 0.012 && rl.y - ty <= 0.068);
      if (!hasNearbyTopAbove) {
        extraTops.push(Math.max(dataStartY, rl.y - 0.032));
      }
    }
    if (extraTops.length > 0) {
      clusteredTops = clusterSortedValues([...clusteredTops, ...extraTops], 0.025);
    }
  }

  let bands: Array<{ yStart: number; yEnd: number }> = [];
  if (clusteredTops.length > 0) {
    bands = clusteredTops.map((topY, idx) => ({
      yStart: idx === 0 ? Math.max(dataStartY, topY - 0.012) : topY - 0.01,
      yEnd: idx + 1 < clusteredTops.length ? clusteredTops[idx + 1] - 0.01 : footerStartY,
    }));
  } else if (regAnchorLines.length > 0) {
    bands = regAnchorLines.map((rl, idx) => ({
      yStart: idx === 0 ? dataStartY : (regAnchorLines[idx - 1].y + rl.y) / 2,
      yEnd: idx + 1 < regAnchorLines.length ? (rl.y + regAnchorLines[idx + 1].y) / 2 : footerStartY,
    }));
  }

  const rows: RawReadmissionRowInput[] = [];
  for (const band of bands) {
    const rowWords = bodyWords.filter((w) => w.y >= band.yStart && w.y < band.yEnd);
    if (rowWords.length === 0) continue;

    // Route every word by its discovered semantic column role (completely order-independent!)
    const sNoWords = wordsForRole(rowWords, 'sno');
    const nameWords = wordsForRole(rowWords, 'name');
    const regWords = wordsForRole(rowWords, 'regno');
    const prevWords = wordsForRole(rowWords, 'prev_course_college');
    const breakWords = wordsForRole(rowWords, 'break_of_study');
    const targetWords = wordsForRole(rowWords, 'target_course_college');
    const remarkWords = wordsForRole(rowWords, 'remarks');

    let regNo = extractRegNoFromCell(regWords);
    let studentName = cleanCandidateName(nameWords);
    const prev = parseCourseCollegeCell(prevWords);
    const target = parseCourseCollegeCell(targetWords);
    let breakOfStudyYears = extractBreakYears(breakWords);
    const rawBreakText = breakWords
      .map((w) => w.text)
      .join('')
      .trim();
    if (!breakOfStudyYears && rawBreakText && !/^[-–—.]+$/.test(rawBreakText)) {
      const prevAy = parseAcademicYear(prev.academicYear);
      const targetAy = parseAcademicYear(target.academicYear);
      if (
        prevAy &&
        targetAy &&
        targetAy.startYear - prevAy.startYear >= 2 &&
        targetAy.startYear - prevAy.startYear <= 4
      ) {
        const gapYears: string[] = [];
        for (let y = prevAy.startYear + 1; y < targetAy.startYear; y++) {
          gapYears.push(`${y}–${String((y + 1) % 100).padStart(2, '0')}`);
        }
        breakOfStudyYears = gapYears.join(', ');
      }
    }
    const remarks = cleanRemarks(remarkWords);

    // Row-level semantic self-check: if a 9-12 digit Regd.No landed in Name (or Name was empty), fix cleanly
    if (!regNo && /\b\d{9,12}\b/.test(studentName)) {
      const m = /\b(\d{9,12})\b/.exec(studentName);
      if (m) {
        regNo = cleanRegNoDigits(m[1]);
        studentName = studentName.replace(m[1], '').replace(/\s+/g, ' ').trim();
      }
    }

    // Cross-check targetSemester with explicit "Eligible for <X> Sem" in Remarks (cleanest source on AKNU orders)
    let targetSemester = target.semester;
    if (remarks) {
      const remSem = /Eligible\s+for\s+([A-Za-z0-9]+)\s+Sem/i.exec(remarks);
      const parsedRemSem = remSem ? parseSemesterNumber(remSem[1]) : null;
      const parsedTargetSem = parseSemesterNumber(targetSemester);
      if (parsedRemSem && (!parsedTargetSem || (parsedTargetSem === 1 && parsedRemSem > 1))) {
        targetSemester = `${remSem![1]} Semester`;
      }
    }

    const sNoRaw = groupWordsIntoLines(sNoWords, 0.012)
      .map((l) => l.text)
      .join('')
      .replace(/[Il|!t]/g, '1')
      .replace(/\D/g, '');

    if (!regNo && !studentName && !prev.course && !target.course) continue;

    rows.push({
      sNo: sNoRaw,
      studentName,
      regNo,
      prevCourse: prev.course,
      prevAcademicYear: prev.academicYear,
      prevSemester: prev.semester,
      prevCollege: prev.college,
      breakOfStudyYears,
      targetCourse: target.course || prev.course,
      targetAcademicYear: target.academicYear,
      targetSemester,
      targetCollege: target.college,
      remarks,
    });
  }

  return rows;
}

function repairSequentialSerialNumbers(rows: RawReadmissionRowInput[]): void {
  const nums = rows.map((r) => {
    const n = Number(String(r.sNo || '').trim());
    return Number.isInteger(n) && n > 0 && n < 500 ? n : null;
  });

  // First pass: if both neighbors agree (prev + 2 === next), repair missing/misread middle S.No (e.g. 20, 51, 22 -> 21)
  for (let i = 1; i < nums.length - 1; i++) {
    const prev = nums[i - 1];
    const next = nums[i + 1];
    if (prev !== null && next !== null && next - prev === 2 && nums[i] !== prev + 1) {
      nums[i] = prev + 1;
      rows[i].sNo = String(prev + 1);
    }
  }

  // Second pass: repair runs like 11, 2, null, 14 -> 11, 12, 13, 14 when endpoints match row distance
  for (let i = 0; i < nums.length; i++) {
    if (nums[i] === null) continue;
    for (let j = i + 2; j <= Math.min(nums.length - 1, i + 4); j++) {
      if (nums[j] !== null && nums[j]! - nums[i]! === j - i) {
        for (let k = i + 1; k < j; k++) {
          if (nums[k] !== nums[i]! + (k - i)) {
            nums[k] = nums[i]! + (k - i);
            rows[k].sNo = String(nums[k]);
          }
        }
        break;
      }
    }
  }

  // Third pass: fill leading missing S.No if row 1 is known (e.g. null, 7 -> 6, 7)
  if (nums.length >= 2 && nums[0] === null && nums[1] !== null && nums[1]! > 1) {
    nums[0] = nums[1]! - 1;
    rows[0].sNo = String(nums[0]);
  }
}

export function buildOrderFromPositionedWords(
  allWords: PositionedWord[],
  fileName: string,
  defaultAcademicYear: string,
  parserUsed: 'local-pdf' | 'local-ocr',
  warning?: string,
): ParsedReadmissionOrder {
  const byPage = new Map<number, PositionedWord[]>();
  for (const w of allWords) {
    const list = byPage.get(w.page) || [];
    list.push(w);
    byPage.set(w.page, list);
  }
  const pageNumbers = Array.from(byPage.keys()).sort((a, b) => a - b);
  const page1Words = byPage.get(pageNumbers[0] || 1) || [];

  const pageFooterMap = new Map<number, number>();
  for (const pNo of pageNumbers) {
    pageFooterMap.set(pNo, detectFooterStartY(byPage.get(pNo) || []));
  }

  const { headerStartY, dataStartY: page1DataStartY, columns } = detectHeaderAndSchema(
    page1Words,
    allWords,
    pageFooterMap,
  );
  const meta = extractOrderMetadata(page1Words, headerStartY, defaultAcademicYear);

  const rawRows: RawReadmissionRowInput[] = [];
  const firstPageNo = pageNumbers[0] || 1;
  for (const pNo of pageNumbers) {
    const pWords = byPage.get(pNo) || [];
    if (pNo !== firstPageNo && !isValidTableContinuationPage(pWords)) continue;
    const dataStartY = pNo === firstPageNo ? page1DataStartY : 0.025;
    const footerStartY = pageFooterMap.get(pNo) ?? 0.99;
    const pageRows = extractRowsFromPage(pWords, dataStartY, footerStartY, columns);
    rawRows.push(...pageRows);
  }

  repairSequentialSerialNumbers(rawRows);

  const entries: NormalizedReadmissionEntry[] = rawRows.map((row, idx) =>
    normalizeReadmissionRow(
      {
        ...row,
        sNo: row.sNo || String(idx + 1),
      },
      meta.academicYear,
      idx,
    ),
  );

  const rawDocParts: string[] = [];
  for (const pNo of pageNumbers) {
    const pWords = byPage.get(pNo) || [];
    if (pWords.length === 0) continue;
    const sorted = [...pWords].sort((a, b) => (Math.abs(a.y - b.y) > 0.008 ? a.y - b.y : a.x - b.x));
    const lines: string[] = [];
    let currentLine: PositionedWord[] = [];
    let currentY = sorted[0].y;
    for (const w of sorted) {
      if (Math.abs(w.y - currentY) > 0.011 && currentLine.length > 0) {
        currentLine.sort((a, b) => a.x - b.x);
        lines.push(currentLine.map((cw) => cw.text).join(' '));
        currentLine = [w];
        currentY = w.y;
      } else {
        currentLine.push(w);
      }
    }
    if (currentLine.length > 0) {
      currentLine.sort((a, b) => a.x - b.x);
      lines.push(currentLine.map((cw) => cw.text).join(' '));
    }
    rawDocParts.push(`--- PAGE ${pNo} ---\n${lines.join('\n')}`);
  }
  const rawDocumentText = rawDocParts.join('\n\n').slice(0, 24000);

  return {
    orderNo: meta.orderNo,
    orderDate: meta.orderDate,
    academicYear: meta.academicYear,
    subject: meta.subject,
    sourceFileName: fileName,
    parserUsed,
    warning,
    rawDocumentText,
    entries,
  };
}

export async function parsePdfLocally(
  pdfBuffer: Buffer,
  fileName: string,
  defaultAcademicYear: string,
): Promise<ParsedReadmissionOrder> {
  // Tier 1: Fast PDF text-layer extraction (instant, <1s when PDF has embedded text/OCR layer)
  let textResult: { words: PositionedWord[]; pageCount: number; totalChars: number } | null = null;
  try {
    textResult = await extractWordsFromPdfTextLayer(pdfBuffer);
  } catch {
    textResult = null;
  }

  if (textResult && textResult.totalChars >= 150) {
    const parsedFromText = buildOrderFromPositionedWords(
      textResult.words,
      fileName,
      defaultAcademicYear,
      'local-pdf',
    );
    if (parsedFromText.entries.length > 0) {
      return parsedFromText;
    }
  }

  // Tier 2: Pure scanned PDF without usable text layer -> extract embedded images + run offline local Tesseract OCR
  const embeddedImages = await extractEmbeddedJpegsFromPdf(pdfBuffer);
  if (embeddedImages.length === 0) {
    if (textResult && textResult.words.length > 0) {
      return buildOrderFromPositionedWords(
        textResult.words,
        fileName,
        defaultAcademicYear,
        'local-pdf',
        'PDF text layer was read, but no standard readmission table rows were detected. You can add rows manually or upload an Excel/CSV sheet.',
      );
    }
    throw new Error(
      'This PDF contains no selectable text or extractable JPEG page scans. Export it as PNG/JPG images or an Excel/CSV sheet and upload again.',
    );
  }

  const ocrWords = await runOcrOnImageBuffers(embeddedImages);
  return buildOrderFromPositionedWords(ocrWords, fileName, defaultAcademicYear, 'local-ocr');
}

export async function parseImageLocally(
  imageBuffer: Buffer,
  fileName: string,
  defaultAcademicYear: string,
): Promise<ParsedReadmissionOrder> {
  const ocrWords = await runOcrOnImageBuffers([{ pageNo: 1, buffer: imageBuffer }]);
  return buildOrderFromPositionedWords(ocrWords, fileName, defaultAcademicYear, 'local-ocr');
}
