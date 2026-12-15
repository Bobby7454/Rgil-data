import crypto from 'node:crypto';
import * as XLSX from 'xlsx';
import {
  cleanRegNoDigits,
  currentAcademicYearLabel,
  normalizeReadmissionRow,
  parseAcademicYear,
  parseSemesterNumber,
  type NormalizedReadmissionEntry,
  type ParsedReadmissionOrder,
  type RawReadmissionRowInput,
} from '../src/utils/readmission.ts';
import { enhanceReadmissionWithLocalLlm } from './localLlm.ts';
import { parseImageLocally, parsePdfLocally } from './localPdfExtractor.ts';
import { verifyReadmissionOrderDocument } from './orderVerifier.ts';
import {
  applyLearnedCorrectionsToOrder,
  enrichAndValidateReadmissionOrder,
} from './readmissionIntelligence.ts';

const ALLOWED_DOCUMENT_MIMES = new Set([
  'application/pdf',
  'image/png',
  'image/jpeg',
  'image/jpg',
  'image/webp',
]);

const ALLOWED_SPREADSHEET_MIMES = new Set([
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  'application/vnd.ms-excel',
  'text/csv',
  'application/csv',
  'text/plain',
]);

const MAX_BINARY_BYTES = 12 * 1024 * 1024; // 12 MB max decoded file size

type SheetColRole =
  | 'sno'
  | 'regno'
  | 'name'
  | 'prev_course'
  | 'prev_ay'
  | 'prev_sem'
  | 'prev_college'
  | 'prev_combined'
  | 'break'
  | 'target_course'
  | 'target_ay'
  | 'target_sem'
  | 'target_college'
  | 'target_combined'
  | 'remarks'
  | 'order_no'
  | 'order_date'
  | 'unknown';

function normColKey(k: string): string {
  return String(k || '')
    .toLowerCase()
    .replace(/[^a-z0-9]/g, '');
}

/**
 * Splits a combined university cell (e.g. "II LL.B, III Sem, 2023-24, Rajiv Gandhi Institute of Law")
 * into structured components when spreadsheets mirror PDF multi-field columns.
 */
function parseCombinedStudyCell(text: string): {
  course: string;
  academicYear: string;
  semester: number | null;
  college: string;
} {
  const s = String(text || '').trim();
  if (!s) return { course: '', academicYear: '', semester: null, college: '' };

  const ay = parseAcademicYear(s)?.label || '';
  const semMatch =
    /\b(10|[1-9](?:st|nd|rd|th)?|[IVX]{1,4})\s*(?:sem(?:ester)?)\b/i.exec(s) ||
    /\bsem(?:ester)?\s*[:.-]?\s*(10|[1-9]|[IVX]{1,4})\b/i.exec(s);
  const semester = semMatch ? parseSemesterNumber(semMatch[1]) : null;

  const courseMatch =
    /\b(?:[IVX]{1,3}\s+)?(?:B\.?\s*A\.?\s*LL\.?\s*B|B\.?\s*B\.?\s*A\.?\s*LL\.?\s*B|LL\.?\s*B|M\.?\s*B\.?\s*A|M\.?\s*C\.?\s*A|M\.?\s*Sc|M\.?\s*Com|M\.?\s*A|B\.?\s*Sc|B\.?\s*Com|B\.?\s*Tech|B\.?\s*A)(?:\s*\([^)]+\))?/i.exec(
      s,
    );
  const course = courseMatch ? courseMatch[0].trim() : '';

  let college = '';
  const collegeParts = s
    .split(/[\n,;]+/)
    .map((p) => p.trim())
    .filter((p) => /(college|institute|university|rgil|vidyalaya|campus|kakinada|rajamahendravaram)/i.test(p));
  if (collegeParts.length > 0) {
    college = collegeParts.join(', ');
  }

  return { course, academicYear: ay, semester, college };
}

/**
 * Layout-agnostic, content-aware spreadsheet parser.
 * Works even when column headers are renamed, reordered, shifted down below title rows,
 * or combined into fewer columns.
 */
export function parseSpreadsheetBuffer(
  buffer: Buffer,
  fileName: string,
  defaultAcademicYear: string,
): ParsedReadmissionOrder {
  const wb = XLSX.read(buffer, { type: 'buffer', cellDates: false });
  const sheetName = wb.SheetNames[0];
  if (!sheetName) {
    throw new Error('The uploaded spreadsheet has no worksheets.');
  }
  const ws = wb.Sheets[sheetName];
  const matrix = XLSX.utils.sheet_to_json<unknown[]>(ws, { header: 1, defval: '' });
  if (matrix.length === 0) {
    throw new Error('No data rows found in the uploaded spreadsheet.');
  }

  // Detect any order metadata printed in preamble rows above the table
  let detectedOrderNo = '';
  let detectedOrderDate = '';
  let detectedAy = defaultAcademicYear || currentAcademicYearLabel();
  let detectedSubject = '';

  const stringMatrix: string[][] = matrix.map((row) =>
    Array.isArray(row) ? row.map((cell) => String(cell ?? '').trim()) : [],
  );

  // Locate header row (first row within top 15 rows that has >= 3 non-empty cells and looks like headers)
  let headerRowIdx = 0;
  let bestHeaderScore = -1;
  const maxHeaderScan = Math.min(15, stringMatrix.length);
  for (let r = 0; r < maxHeaderScan; r++) {
    const cells = stringMatrix[r];
    const nonEmpty = cells.filter(Boolean);
    const joined = nonEmpty.join(' ');
    if (!detectedOrderNo) {
      const m = /(No\.?\s*AKNU\/[^\s,;]+|(?:Order|Proc(?:eedings)?|Ref)\.?\s*No\.?\s*[:.-]?\s*[A-Za-z0-9/.\-_]+)/i.exec(
        joined,
      );
      if (m) detectedOrderNo = m[1].trim();
    }
    if (!detectedOrderDate) {
      const m = /\b(\d{1,2}[./-]\d{1,2}[./-]\d{2,4})\b/.exec(joined);
      if (m) detectedOrderDate = m[1];
    }
    if (!detectedSubject && /\b(readmission|break\s+of\s+study|on[\s-]*tc|transfer)\b/i.test(joined)) {
      detectedSubject = joined.slice(0, 200);
    }

    if (nonEmpty.length < 2) continue;
    let score = 0;
    for (const cell of nonEmpty) {
      const nk = normColKey(cell);
      if (/(reg|htno|hallticket|roll|pin)/.test(nk)) score += 3;
      if (/(name|student|candidate)/.test(nk)) score += 3;
      if (/(sem|semester)/.test(nk)) score += 2;
      if (/(course|program|branch)/.test(nk)) score += 2;
      if (/(college|inst|campus)/.test(nk)) score += 2;
      if (/(year|ay|batch|break|gap|remark|eligib|sno|slno)/.test(nk)) score += 2;
      // Penalize rows that already look like student data (10+ digit reg numbers)
      if (/^\d{9,14}$/.test(cell.replace(/\s+/g, ''))) score -= 5;
    }
    if (score > bestHeaderScore) {
      bestHeaderScore = score;
      headerRowIdx = r;
    }
  }

  // If no header row scored positively, treat row 0 as data (headerless sheet!)
  const hasHeader = bestHeaderScore >= 2;
  const headers = hasHeader ? stringMatrix[headerRowIdx] : [];
  const dataRows = (hasHeader ? stringMatrix.slice(headerRowIdx + 1) : stringMatrix).filter((r) =>
    r.some((c) => c.length > 0),
  );

  if (dataRows.length === 0) {
    throw new Error('No student data rows found in the uploaded spreadsheet.');
  }

  const colCount = Math.max(headers.length, ...dataRows.map((r) => r.length));
  const roles: SheetColRole[] = Array.from({ length: colCount }, () => 'unknown');

  // Step 1: Score each column using BOTH header cues AND actual cell content signals
  const sampleRows = dataRows.slice(0, 40);
  const colFeatures = Array.from({ length: colCount }, (_, c) => {
    const hdr = normColKey(headers[c] || '');
    const values = sampleRows.map((r) => String(r[c] || '').trim()).filter(Boolean);
    const total = Math.max(1, values.length);

    const regRatio =
      values.filter((v) => {
        const d = cleanRegNoDigits(v);
        return d.length >= 9 && d.length <= 14 && /^\d+$/.test(d);
      }).length / total;

    const snoRatio = values.filter((v) => /^\d{1,3}\.?$/.test(v)).length / total;
    const ayRatio = values.filter((v) => parseAcademicYear(v) !== null).length / total;
    const pureAyRatio =
      values.filter((v) => /^\s*20\d{2}\s*[-–—/]\s*\d{2,4}(?:\s*,\s*20\d{2}\s*[-–—/]\s*\d{2,4})*\s*$/.test(v))
        .length / total;
    const semRatio =
      values.filter((v) => {
        const s = v.replace(/\b(sem(?:ester)?)\b/gi, '').trim();
        return s.length <= 8 && parseSemesterNumber(v) !== null;
      }).length / total;
    const courseRatio =
      values.filter((v) => /\b(ll\.?b|b\.?a\.?\s*ll\.?b|m\.?b\.?a|m\.?c\.?a|m\.?sc|b\.?sc|b\.?com|m\.?com)\b/i.test(v))
        .length / total;
    const collegeRatio =
      values.filter((v) => /(college|institute|university|rgil|kakinada|rajamahendravaram)/i.test(v)).length / total;
    const remarkRatio =
      values.filter((v) => /(eligible|backlog|arrear|promote|permit|approved|subject to|tc|transfer)/i.test(v)).length /
      total;
    const nameRatio =
      values.filter(
        (v) =>
          /^[A-Za-z][A-Za-z.\s'-]{2,60}$/.test(v) &&
          !/(college|institute|university|ll\.?b|eligible|backlog|semester|yes|no)/i.test(v),
      ).length / total;
    const combinedStudyRatio =
      values.filter((v) => {
        let hits = 0;
        if (parseAcademicYear(v)) hits++;
        if (/\bsem(?:ester)?\b/i.test(v)) hits++;
        if (/(ll\.?b|mba|mca|m\.?sc|b\.?sc|b\.?com)/i.test(v)) hits++;
        if (/(college|institute|rgil)/i.test(v)) hits++;
        return hits >= 2;
      }).length / total;

    return {
      col: c,
      hdr,
      rawHdr: headers[c] || '',
      regRatio,
      snoRatio,
      ayRatio,
      pureAyRatio,
      semRatio,
      courseRatio,
      collegeRatio,
      remarkRatio,
      nameRatio,
      combinedStudyRatio,
      valuesCount: values.length,
    };
  });

  // Assign unambiguous header + content roles first
  for (const f of colFeatures) {
    const h = f.hdr;
    if (/^(orderno|proceedingsno|refno|letterno|circularno)$/.test(h)) {
      roles[f.col] = 'order_no';
    } else if (/^(orderdate|issuedate|dt)$/.test(h)) {
      roles[f.col] = 'order_date';
    } else if (/^(sno|slno|serialno|srno|no)$/.test(h) || (f.col === 0 && f.snoRatio >= 0.7 && f.regRatio < 0.1)) {
      roles[f.col] = 'sno';
    } else if (
      /(regno|regdno|registerno|registernumber|registrationno|registrationnumber|htno|hallticket|rollno|pinno)/.test(
        h,
      ) ||
      f.regRatio >= 0.55
    ) {
      roles[f.col] = 'regno';
    } else if (
      /(break|gap|discontin)/.test(h) &&
      !/(remark|status)/.test(h)
    ) {
      roles[f.col] = 'break';
    } else if (/(remark|note|eligib|orderstatus|comment)/.test(h) || (f.remarkRatio >= 0.45 && f.regRatio < 0.1)) {
      roles[f.col] = 'remarks';
    } else if (
      /(studentname|candidatename|nameofstudent|nameofthecandidate|fullname|^name$|candidate)/.test(h) &&
      !/(college|course|father|mother)/.test(h)
    ) {
      roles[f.col] = 'name';
    } else if (/(prev|previous|earlier|studied|from|old|last)/.test(h)) {
      if (f.combinedStudyRatio >= 0.4) roles[f.col] = 'prev_combined';
      else if (/(sem)/.test(h)) roles[f.col] = 'prev_sem';
      else if (/(year|ay|batch)/.test(h)) roles[f.col] = 'prev_ay';
      else if (/(college|inst|campus)/.test(h)) roles[f.col] = 'prev_college';
      else if (/(course|prog|branch)/.test(h)) roles[f.col] = 'prev_course';
      else roles[f.col] = 'prev_combined';
    } else if (/(target|readmit|seeking|permitted|proposed|to|new|admit|joining|eligible)/.test(h)) {
      if (f.combinedStudyRatio >= 0.4) roles[f.col] = 'target_combined';
      else if (/(sem)/.test(h)) roles[f.col] = 'target_sem';
      else if (/(year|ay|batch)/.test(h)) roles[f.col] = 'target_ay';
      else if (/(college|inst|campus)/.test(h)) roles[f.col] = 'target_college';
      else if (/(course|prog|branch)/.test(h)) roles[f.col] = 'target_course';
      else roles[f.col] = 'target_combined';
    }
  }

  // Step 2: Fill any remaining unassigned roles purely from content distributions + left-to-right semantics
  if (!roles.includes('regno')) {
    const best = colFeatures
      .filter((f) => roles[f.col] === 'unknown' && f.regRatio >= 0.25)
      .sort((a, b) => b.regRatio - a.regRatio)[0];
    if (best) roles[best.col] = 'regno';
  }

  if (!roles.includes('name')) {
    const best = colFeatures
      .filter((f) => roles[f.col] === 'unknown' && f.nameRatio >= 0.4 && f.collegeRatio < 0.3 && f.courseRatio < 0.3)
      .sort((a, b) => b.nameRatio - a.nameRatio)[0];
    if (best) roles[best.col] = 'name';
  }

  // Classify remaining columns by content: combined study, sem, ay, course, college, break
  const semCols = colFeatures.filter(
    (f) => roles[f.col] === 'unknown' && (f.semRatio >= 0.45 || /^(sem|semester)$/.test(f.hdr)),
  );
  if (semCols.length === 1) {
    roles[semCols[0].col] = roles.includes('target_sem') ? 'prev_sem' : 'target_sem';
  } else if (semCols.length >= 2) {
    roles[semCols[0].col] = 'prev_sem';
    roles[semCols[semCols.length - 1].col] = 'target_sem';
  }

  const combinedCols = colFeatures.filter((f) => roles[f.col] === 'unknown' && f.combinedStudyRatio >= 0.4);
  if (combinedCols.length === 1) {
    roles[combinedCols[0].col] = roles.includes('prev_combined') ? 'target_combined' : 'prev_combined';
  } else if (combinedCols.length >= 2) {
    roles[combinedCols[0].col] = 'prev_combined';
    roles[combinedCols[combinedCols.length - 1].col] = 'target_combined';
  }

  const courseCols = colFeatures.filter(
    (f) => roles[f.col] === 'unknown' && (f.courseRatio >= 0.4 || /^(course|programme|program)$/.test(f.hdr)),
  );
  if (courseCols.length === 1) {
    roles[courseCols[0].col] = roles.includes('target_course') ? 'prev_course' : 'target_course';
  } else if (courseCols.length >= 2) {
    roles[courseCols[0].col] = 'prev_course';
    roles[courseCols[courseCols.length - 1].col] = 'target_course';
  }

  const collegeCols = colFeatures.filter(
    (f) => roles[f.col] === 'unknown' && (f.collegeRatio >= 0.4 || /^(college|institution)$/.test(f.hdr)),
  );
  if (collegeCols.length === 1) {
    roles[collegeCols[0].col] = roles.includes('target_college') ? 'prev_college' : 'target_college';
  } else if (collegeCols.length >= 2) {
    roles[collegeCols[0].col] = 'prev_college';
    roles[collegeCols[collegeCols.length - 1].col] = 'target_college';
  }

  const ayCols = colFeatures.filter(
    (f) => roles[f.col] === 'unknown' && (f.pureAyRatio >= 0.35 || /^(ay|academicyear|year)$/.test(f.hdr)),
  );
  if (ayCols.length === 1) {
    roles[ayCols[0].col] = roles.includes('target_ay')
      ? roles.includes('break')
        ? 'prev_ay'
        : 'break'
      : 'target_ay';
  } else if (ayCols.length === 2) {
    roles[ayCols[0].col] = roles.includes('prev_ay') ? 'break' : 'prev_ay';
    roles[ayCols[1].col] = 'target_ay';
  } else if (ayCols.length >= 3) {
    roles[ayCols[0].col] = 'prev_ay';
    roles[ayCols[1].col] = 'break';
    roles[ayCols[ayCols.length - 1].col] = 'target_ay';
  }

  // Extract rows using discovered semantic roles
  const entries: NormalizedReadmissionEntry[] = [];
  const rawDocLines: string[] = [];
  if (headers.length > 0) rawDocLines.push(headers.join(' | '));

  const getRoleVal = (row: string[], role: SheetColRole): string => {
    const idx = roles.indexOf(role);
    return idx >= 0 ? String(row[idx] || '').trim() : '';
  };

  dataRows.forEach((row, idx) => {
    rawDocLines.push(row.filter(Boolean).join(' | '));

    const orderNo = getRoleVal(row, 'order_no');
    const orderDate = getRoleVal(row, 'order_date');
    if (orderNo && !detectedOrderNo) detectedOrderNo = orderNo;
    if (orderDate && !detectedOrderDate) detectedOrderDate = orderDate;

    const regNo = getRoleVal(row, 'regno');
    const studentName = getRoleVal(row, 'name');
    if (!regNo && !studentName) return;

    const prevCombined = parseCombinedStudyCell(getRoleVal(row, 'prev_combined'));
    const targetCombined = parseCombinedStudyCell(getRoleVal(row, 'target_combined'));

    const prevCourse = getRoleVal(row, 'prev_course') || prevCombined.course;
    const prevAy = getRoleVal(row, 'prev_ay') || prevCombined.academicYear;
    const prevSem = getRoleVal(row, 'prev_sem') || prevCombined.semester || '';
    const prevCollege = getRoleVal(row, 'prev_college') || prevCombined.college;

    const targetCourse = getRoleVal(row, 'target_course') || targetCombined.course || prevCourse;
    const targetAy = getRoleVal(row, 'target_ay') || targetCombined.academicYear;
    const targetSem = getRoleVal(row, 'target_sem') || targetCombined.semester || '';
    const targetCollege = getRoleVal(row, 'target_college') || targetCombined.college;

    const breakYears = getRoleVal(row, 'break');
    const remarks = getRoleVal(row, 'remarks');
    const sNo = getRoleVal(row, 'sno');

    if (targetAy) {
      const parsed = parseAcademicYear(targetAy);
      if (parsed) detectedAy = parsed.label;
    }

    const rawInput: RawReadmissionRowInput = {
      sNo: sNo || idx + 1,
      studentName,
      regNo,
      prevCourse: prevCourse || targetCourse,
      prevAcademicYear: prevAy,
      prevSemester: prevSem,
      prevCollege: prevCollege || targetCollege || 'Rajiv Gandhi Institute of Law, Kakinada',
      breakOfStudyYears: breakYears,
      targetCourse: targetCourse || prevCourse,
      targetAcademicYear: targetAy || detectedAy,
      targetSemester: targetSem,
      targetCollege: targetCollege || prevCollege || 'Rajiv Gandhi Institute of Law, Kakinada',
      remarks,
    };

    entries.push(normalizeReadmissionRow(rawInput, detectedAy, entries.length));
  });

  if (entries.length === 0) {
    throw new Error(
      'Could not detect student rows in this spreadsheet. Ensure the sheet contains register numbers, student names, and semester/year details.',
    );
  }

  return {
    orderNo: detectedOrderNo,
    orderDate: detectedOrderDate,
    academicYear: detectedAy,
    subject: detectedSubject || `Imported from ${fileName}`,
    sourceFileName: fileName,
    parserUsed: 'spreadsheet',
    rawDocumentText: rawDocLines.join('\n').slice(0, 16000),
    entries,
  };
}

export async function parseReadmissionDocument(input: {
  fileName: string;
  mimeType: string;
  dataBase64: string;
  defaultAcademicYear?: string;
  mode?: 'offline-ollama' | 'offline-fast' | 'local' | 'gemini';
}): Promise<ParsedReadmissionOrder> {
  const fileName = String(input.fileName || 'readmission-order').trim().slice(0, 160);
  const rawMime = String(input.mimeType || '').trim().toLowerCase();
  const ext = fileName.toLowerCase().split('.').pop() || '';
  const defaultAy =
    parseAcademicYear(input.defaultAcademicYear)?.label || currentAcademicYearLabel();
  // 100% offline: use optional local Ollama contextual refinement unless fast deterministic mode is chosen
  const useOllama = input.mode !== 'offline-fast';

  // Strip optional data URL prefix safely
  const rawB64 = String(input.dataBase64 || '').trim();
  const cleanB64 =
    rawB64.includes(',') && rawB64.startsWith('data:')
      ? rawB64.slice(rawB64.indexOf(',') + 1)
      : rawB64;

  if (!cleanB64) {
    throw new Error('Uploaded file payload is empty.');
  }

  const buffer = Buffer.from(cleanB64, 'base64');
  if (buffer.length === 0) {
    throw new Error('Uploaded file could not be decoded.');
  }
  if (buffer.length > MAX_BINARY_BYTES) {
    throw new Error('File exceeds the 12 MB size limit. Please upload a smaller PDF or spreadsheet.');
  }

  const isSpreadsheet =
    ALLOWED_SPREADSHEET_MIMES.has(rawMime) ||
    ext === 'xlsx' ||
    ext === 'xls' ||
    ext === 'csv';

  // ── Stage 1: Complete Document Extraction (100% Offline) ──
  let stage1Order: ParsedReadmissionOrder;
  let inferredMime = rawMime;

  if (isSpreadsheet) {
    const sheetOrder = parseSpreadsheetBuffer(buffer, fileName, defaultAy);
    const sha256 = crypto.createHash('sha256').update(buffer).digest('hex');
    stage1Order = {
      ...sheetOrder,
      verification: {
        verified: false,
        isOriginalDocument: false,
        sha256,
        checks: [],
        failureReason:
          'Spreadsheets cannot reinstate Discontinued students. Upload the original official AKNU Readmission Order PDF or scan image.',
      },
    };
  } else {
    inferredMime = ALLOWED_DOCUMENT_MIMES.has(rawMime)
      ? rawMime
      : ext === 'pdf'
        ? 'application/pdf'
        : ext === 'png'
          ? 'image/png'
          : ext === 'jpg' || ext === 'jpeg'
            ? 'image/jpeg'
            : ext === 'webp'
              ? 'image/webp'
              : '';

    if (!inferredMime) {
      throw new Error(
        'Unsupported file format. Upload a PDF, PNG/JPG scan, or Excel/CSV readmission table.',
      );
    }

    stage1Order =
      inferredMime === 'application/pdf'
        ? await parsePdfLocally(buffer, fileName, defaultAy)
        : await parseImageLocally(buffer, fileName, defaultAy);
  }

  const documentText = stage1Order.rawDocumentText || '';

  // ── Stage 2a: Apply Administrator-Verified Correction Memory ──
  const learned = applyLearnedCorrectionsToOrder(stage1Order);

  // ── Stage 2b: Optional Local Ollama Contextual Document Understanding ──
  const ollamaResult = await enhanceReadmissionWithLocalLlm({
    order: learned.order,
    documentText,
    correctionHints: learned.correctionHints,
    useOllama,
  });

  // ── Stage 2c: Original University Order Authenticity Verification ──
  let verifiedOrder = ollamaResult.order;
  if (!isSpreadsheet) {
    const v = await verifyReadmissionOrderDocument({
      buffer,
      mimeType: inferredMime,
      fileName,
      defaultAcademicYear: defaultAy,
      preExtractedOrder: verifiedOrder,
    });
    verifiedOrder = {
      ...verifiedOrder,
      verification: {
        verified: v.verified,
        isOriginalDocument: v.isOriginalDocument,
        sha256: v.sha256,
        checks: v.checks,
        failureReason: v.failureReason,
      },
    };
  }

  // ── Stage 3: Server-Side DB Matching, Progression Validation & Conflict Detection ──
  return enrichAndValidateReadmissionOrder({
    order: verifiedOrder,
    ollamaStatus: ollamaResult.ollamaStatus,
    ollamaModel: ollamaResult.ollamaModel,
    ollamaRefinedRows: ollamaResult.refinedRows,
    correctionsApplied: learned.correctionsApplied,
  });
}
