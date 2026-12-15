/**
 * Readmission Intelligence, Continuous Learning Memory & Server-Side Validation Engine
 *
 * Strictly deterministic and 100% offline:
 * - Stage 2a: Correction Memory (`readmission_corrections` table) learns from
 *   administrator-verified edits and automatically repairs matching recurring
 *   OCR/formatting issues on future uploads.
 * - Stage 3: Server-Side Student Matching, Academic Progression Analysis,
 *   Duplicate Order / Duplicate Student / Duplicate Readmission Detection,
 *   and Conflict Highlighting against SQLite `students` & `readmission_history`.
 */

import crypto from 'node:crypto';
import type {
  ReadmissionCorrectionFieldType,
  ReadmissionCorrectionInput,
  ReadmissionCorrectionRecord,
  StudentRecord,
} from '../src/types/academic.ts';
import {
  cleanRegNoDigits,
  matchReadmissionToStudent,
  normalizeReadmissionRow,
  parseAcademicYear,
  parseSemesterNumber,
  semesterToRoman,
  type NormalizedReadmissionEntry,
  type ParsedReadmissionOrder,
  type ReadmissionValidationFlag,
} from '../src/utils/readmission.ts';
import { db } from './db.ts';

const VALID_FIELD_TYPES = new Set<ReadmissionCorrectionFieldType>([
  'regno',
  'name',
  'course',
  'college',
  'semester',
  'break_years',
]);

export function normalizeCorrectionKey(
  fieldType: ReadmissionCorrectionFieldType,
  rawValue: string,
): string {
  const s = String(rawValue || '').trim();
  if (!s) return '';
  if (fieldType === 'regno') {
    const digits = cleanRegNoDigits(s);
    return (digits || s.toUpperCase().replace(/[^A-Z0-9]/g, '')).slice(0, 40);
  }
  return s
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 140);
}

export function listReadmissionCorrections(limit = 200): ReadmissionCorrectionRecord[] {
  const safeLimit = Math.max(1, Math.min(500, Number(limit) || 200));
  const rows = db
    .prepare(
      `
      SELECT id, field_type, raw_key, raw_value, corrected_value, context_hint, hit_count, created_by, created_at, updated_at
      FROM readmission_corrections
      ORDER BY hit_count DESC, updated_at DESC
      LIMIT ?
    `,
    )
    .all(safeLimit) as Array<{
    id: string;
    field_type: ReadmissionCorrectionFieldType;
    raw_key: string;
    raw_value: string;
    corrected_value: string;
    context_hint: string;
    hit_count: number;
    created_by: string;
    created_at: string;
    updated_at: string;
  }>;

  return rows.map((r) => ({
    id: r.id,
    fieldType: r.field_type,
    rawKey: r.raw_key,
    rawValue: r.raw_value,
    correctedValue: r.corrected_value,
    contextHint: r.context_hint,
    hitCount: Number(r.hit_count) || 1,
    createdBy: r.created_by,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  }));
}

export function saveReadmissionCorrections(
  inputs: ReadmissionCorrectionInput[],
  actorUsername: string,
): number {
  if (!Array.isArray(inputs) || inputs.length === 0) return 0;

  const upsertStmt = db.prepare(`
    INSERT INTO readmission_corrections (
      id, field_type, raw_key, raw_value, corrected_value, context_hint, hit_count, created_by, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?, ?)
    ON CONFLICT(field_type, raw_key) DO UPDATE SET
      raw_value = excluded.raw_value,
      corrected_value = excluded.corrected_value,
      context_hint = CASE WHEN excluded.context_hint != '' THEN excluded.context_hint ELSE readmission_corrections.context_hint END,
      hit_count = readmission_corrections.hit_count + 1,
      updated_at = excluded.updated_at
  `);

  const now = new Date().toISOString();
  let saved = 0;

  for (const item of inputs.slice(0, 100)) {
    if (!item || !VALID_FIELD_TYPES.has(item.fieldType)) continue;
    const rawValue = String(item.rawValue || '').trim().slice(0, 200);
    const correctedValue = String(item.correctedValue || '').trim().slice(0, 200);
    if (!rawValue || !correctedValue) continue;

    const rawKey = normalizeCorrectionKey(item.fieldType, rawValue);
    const correctedKey = normalizeCorrectionKey(item.fieldType, correctedValue);
    if (!rawKey || rawKey === correctedKey) continue;

    const id = `rcorr_${crypto.randomBytes(6).toString('hex')}`;
    const contextHint = String(item.contextHint || '').trim().slice(0, 160);
    upsertStmt.run(
      id,
      item.fieldType,
      rawKey,
      rawValue,
      correctedValue,
      contextHint,
      String(actorUsername || 'admin').slice(0, 64),
      now,
      now,
    );
    saved++;
  }

  return saved;
}

export function deleteReadmissionCorrection(id: string): boolean {
  const cleanId = String(id || '').trim();
  if (!cleanId) return false;
  const info = db.prepare('DELETE FROM readmission_corrections WHERE id = ?').run(cleanId);
  return Number(info.changes) > 0;
}

/**
 * Applies administrator-verified learned corrections to a parsed readmission order
 * before Ollama refinement and DB matching.
 */
export function applyLearnedCorrectionsToOrder(order: ParsedReadmissionOrder): {
  order: ParsedReadmissionOrder;
  correctionsApplied: number;
  correctionHints: Array<{ fieldType: string; rawValue: string; correctedValue: string }>;
} {
  const allCorrections = listReadmissionCorrections(300);
  if (allCorrections.length === 0) {
    return { order, correctionsApplied: 0, correctionHints: [] };
  }

  const byTypeAndKey = new Map<string, ReadmissionCorrectionRecord>();
  for (const c of allCorrections) {
    byTypeAndKey.set(`${c.fieldType}::${c.rawKey}`, c);
  }

  const lookup = (fieldType: ReadmissionCorrectionFieldType, val: string) => {
    const key = normalizeCorrectionKey(fieldType, val);
    if (!key) return null;
    return byTypeAndKey.get(`${fieldType}::${key}`) || null;
  };

  let correctionsApplied = 0;

  const updatedEntries = order.entries.map((entry, idx) => {
    const appliedNotes: string[] = [...(entry.appliedCorrections || [])];
    const flags: ReadmissionValidationFlag[] = [...(entry.validationFlags || [])];
    let changed = false;

    let regNo = entry.regNo;
    let studentName = entry.studentName;
    let prevCourseRaw = entry.prevCourseRaw;
    let targetCourseRaw = entry.targetCourseRaw;
    let prevCollege = entry.prevCollege;
    let targetCollege = entry.targetCollege;
    let breakOfStudyYears = entry.breakOfStudyYears;
    let targetSemester: number | string | null = entry.targetSemester;

    const regCorr = lookup('regno', regNo);
    if (regCorr && regCorr.correctedValue !== regNo) {
      appliedNotes.push(`Regd. No. "${regNo}" → "${regCorr.correctedValue}"`);
      regNo = regCorr.correctedValue;
      changed = true;
    }

    const nameCorr = lookup('name', studentName);
    if (nameCorr && nameCorr.correctedValue !== studentName) {
      appliedNotes.push(`Name "${studentName}" → "${nameCorr.correctedValue}"`);
      studentName = nameCorr.correctedValue;
      changed = true;
    }

    const prevColCorr = lookup('college', prevCollege);
    if (prevColCorr && prevColCorr.correctedValue !== prevCollege) {
      appliedNotes.push(`Prev. College normalized to "${prevColCorr.correctedValue}"`);
      prevCollege = prevColCorr.correctedValue;
      changed = true;
    }

    const targetColCorr = lookup('college', targetCollege);
    if (targetColCorr && targetColCorr.correctedValue !== targetCollege) {
      appliedNotes.push(`Target College normalized to "${targetColCorr.correctedValue}"`);
      targetCollege = targetColCorr.correctedValue;
      changed = true;
    }

    const targetCourseCorr = lookup('course', targetCourseRaw || entry.course);
    if (targetCourseCorr && targetCourseCorr.correctedValue !== targetCourseRaw) {
      appliedNotes.push(`Course normalized to "${targetCourseCorr.correctedValue}"`);
      targetCourseRaw = targetCourseCorr.correctedValue;
      changed = true;
    }

    const prevCourseCorr = lookup('course', prevCourseRaw);
    if (prevCourseCorr && prevCourseCorr.correctedValue !== prevCourseRaw) {
      prevCourseRaw = prevCourseCorr.correctedValue;
      changed = true;
    }

    const breakCorr = lookup('break_years', breakOfStudyYears);
    if (breakCorr && breakCorr.correctedValue !== breakOfStudyYears) {
      appliedNotes.push(`Break of study "${breakOfStudyYears}" → "${breakCorr.correctedValue}"`);
      breakOfStudyYears = breakCorr.correctedValue;
      changed = true;
    }

    if (entry.targetSemester) {
      const semCorr = lookup('semester', String(entry.targetSemester));
      if (semCorr) {
        const parsedSem = parseSemesterNumber(semCorr.correctedValue);
        if (parsedSem && parsedSem !== entry.targetSemester) {
          appliedNotes.push(`Target Sem ${entry.targetSemester} → ${parsedSem}`);
          targetSemester = parsedSem;
          changed = true;
        }
      }
    }

    if (!changed) return entry;

    correctionsApplied += appliedNotes.length;
    flags.push({
      severity: 'info',
      code: 'AUTO_CORRECTED',
      message: `Auto-repaired using saved admin correction memory: ${appliedNotes.join('; ')}`,
    });

    const rebuilt = normalizeReadmissionRow(
      {
        sNo: entry.sNo,
        studentName,
        regNo,
        prevCourse: prevCourseRaw,
        prevAcademicYear: entry.prevAcademicYear,
        prevSemester: entry.prevSemester,
        prevCollege,
        breakOfStudyYears,
        targetCourse: targetCourseRaw,
        targetAcademicYear: entry.targetAcademicYear,
        targetSemester,
        targetCollege,
        remarks: entry.remarks,
      },
      order.academicYear,
      idx,
    );

    return {
      ...rebuilt,
      appliedCorrections: appliedNotes,
      validationFlags: flags,
    };
  });

  const correctionHints = allCorrections.slice(0, 20).map((c) => ({
    fieldType: c.fieldType,
    rawValue: c.rawValue,
    correctedValue: c.correctedValue,
  }));

  return {
    order: { ...order, entries: updatedEntries },
    correctionsApplied,
    correctionHints,
  };
}

function tokenOverlapRatio(a: string, b: string): number {
  const tok = (s: string) =>
    String(s || '')
      .toLowerCase()
      .replace(/[^a-z\s]/g, ' ')
      .split(/\s+/)
      .filter((w) => w.length >= 2);
  const ta = tok(a);
  const tb = tok(b);
  if (ta.length === 0 || tb.length === 0) return 0;
  let hits = 0;
  for (const w of ta) {
    if (tb.some((x) => x === w || x.startsWith(w) || w.startsWith(x))) hits++;
  }
  return hits / Math.max(ta.length, tb.length);
}

function buildProgressionSummary(entry: NormalizedReadmissionEntry): string {
  const prevSemLabel = entry.prevSemester ? `Sem ${semesterToRoman(entry.prevSemester)}` : '';
  const prevAyLabel = entry.prevAcademicYear ? `(${entry.prevAcademicYear})` : '';
  const prevPart = [prevSemLabel, prevAyLabel].filter(Boolean).join(' ');

  const targetSemLabel = entry.targetSemester ? `Sem ${semesterToRoman(entry.targetSemester)}` : '';
  const targetAyLabel = entry.targetAcademicYear ? `(${entry.targetAcademicYear})` : '';
  const targetPart = [targetSemLabel, targetAyLabel].filter(Boolean).join(' ');

  if (entry.direction === 'transfer_out_rgil') {
    const dest = entry.targetCollege ? `to ${entry.targetCollege}` : 'to another college';
    return `${prevPart ? `${prevPart} · ` : ''}Transfer Out ${dest} [Leaving RGIL]`;
  }
  if (entry.direction === 'transfer_in_rgil') {
    const src = entry.prevCollege ? `from ${entry.prevCollege}` : 'from another college';
    return `Transfer In ${src}${targetPart ? ` → ${targetPart}` : ''} [Continuation]`;
  }
  if (entry.direction === 'other_college') {
    return [prevPart || 'Previous study', entry.breakOfStudyYears ? `Break ${entry.breakOfStudyYears}` : '', targetPart]
      .filter(Boolean)
      .join(' → ');
  }

  // RGIL Readmission (explicitly reflects academic continuation, NOT fresh admission)
  const parts: string[] = [];
  if (prevPart) parts.push(`Prev ${prevPart}`);
  if (entry.breakOfStudyYears) parts.push(`Break ${entry.breakOfStudyYears}`);
  if (targetPart) parts.push(`Readmit ${targetPart}`);
  const chain = parts.join(' → ');
  return chain ? `${chain} [Continuation]` : 'Readmission continuation (verify semester)';
}

/**
 * Stage 3: Deterministic server-side matching, progression understanding,
 * duplicate detection, and conflict flagging against SQLite.
 */
export function enrichAndValidateReadmissionOrder(options: {
  order: ParsedReadmissionOrder;
  ollamaStatus: 'used' | 'offline_fallback' | 'skipped_fast_mode' | 'not_needed';
  ollamaModel?: string;
  ollamaRefinedRows: number;
  correctionsApplied: number;
}): ParsedReadmissionOrder {
  const { order, ollamaStatus, ollamaModel, ollamaRefinedRows, correctionsApplied } = options;

  // Load active students from SQLite
  const studentRows = db
    .prepare('SELECT id, reg_no, course, batch, status, data_json FROM students WHERE deleted = 0')
    .all() as Array<{
    id: string;
    reg_no: string;
    course: string;
    batch: string;
    status: string;
    data_json: string;
  }>;

  const activeStudents: StudentRecord[] = [];
  for (const r of studentRows) {
    try {
      const parsed = JSON.parse(r.data_json) as StudentRecord;
      activeStudents.push({ ...parsed, id: r.id, regNo: r.reg_no });
    } catch {
      // skip malformed row
    }
  }

  // Check for duplicate uploaded order (by SHA-256 or normalized order number)
  let duplicateOrderMatch: { orderId: string; orderNo: string; createdAt: string } | null = null;
  const fileSha = order.verification?.sha256 || '';
  const cleanOrderNo = String(order.orderNo || '').trim().toLowerCase();

  const savedOrders = db
    .prepare('SELECT id, order_no, source_file_sha256, created_at FROM readmission_orders ORDER BY created_at DESC LIMIT 300')
    .all() as Array<{ id: string; order_no: string; source_file_sha256: string; created_at: string }>;

  for (const so of savedOrders) {
    if (fileSha && so.source_file_sha256 && so.source_file_sha256 === fileSha) {
      duplicateOrderMatch = { orderId: so.id, orderNo: so.order_no, createdAt: so.created_at };
      break;
    }
    if (cleanOrderNo && cleanOrderNo.length >= 6 && so.order_no.trim().toLowerCase() === cleanOrderNo) {
      duplicateOrderMatch = { orderId: so.id, orderNo: so.order_no, createdAt: so.created_at };
      break;
    }
  }

  // Load readmission_history to detect already-applied readmissions
  const historyRows = db
    .prepare(
      `
      SELECT reg_no, order_no, target_academic_year, target_semester, direction, created_at
      FROM readmission_history
      ORDER BY created_at DESC
    `,
    )
    .all() as Array<{
    reg_no: string;
    order_no: string;
    target_academic_year: string;
    target_semester: number | null;
    direction: string;
    created_at: string;
  }>;

  const historyByReg = new Map<string, typeof historyRows>();
  for (const h of historyRows) {
    const key = cleanRegNoDigits(h.reg_no);
    if (!key) continue;
    const list = historyByReg.get(key) || [];
    list.push(h);
    historyByReg.set(key, list);
  }

  // Count duplicate register numbers within this uploaded document
  const regCountsInOrder = new Map<string, number>();
  for (const e of order.entries) {
    const reg = cleanRegNoDigits(e.regNo);
    if (reg.length >= 8) {
      regCountsInOrder.set(reg, (regCountsInOrder.get(reg) || 0) + 1);
    }
  }

  let flaggedRowCount = 0;
  let errorRowCount = 0;

  const enrichedEntries: NormalizedReadmissionEntry[] = order.entries.map((entry) => {
    const flags: ReadmissionValidationFlag[] = [...(entry.validationFlags || [])];
    const isRgilRow = entry.direction !== 'other_college';
    const cleanReg = cleanRegNoDigits(entry.regNo);

    // 1. Missing required fields check
    if (cleanReg.length < 8) {
      flags.push({
        severity: isRgilRow ? 'error' : 'warning',
        code: 'MISSING_REQUIRED',
        field: 'regNo',
        message: 'Register number is missing or incomplete (expected 10–12 digits).',
      });
    }
    if (!entry.studentName || entry.studentName.trim().length < 3) {
      flags.push({
        severity: isRgilRow ? 'error' : 'warning',
        code: 'MISSING_REQUIRED',
        field: 'studentName',
        message: 'Student name could not be reliably extracted.',
      });
    }
    if (!entry.targetSemester && entry.direction !== 'transfer_out_rgil') {
      flags.push({
        severity: isRgilRow ? 'error' : 'warning',
        code: 'MISSING_REQUIRED',
        field: 'targetSemester',
        message: 'Target readmission semester was not detected — select semester before saving.',
      });
    }
    if (!entry.targetAcademicYear) {
      flags.push({
        severity: isRgilRow ? 'error' : 'warning',
        code: 'MISSING_REQUIRED',
        field: 'targetAcademicYear',
        message: 'Target academic year is missing.',
      });
    }

    // 2. Duplicate within the same uploaded order
    if (cleanReg.length >= 8 && (regCountsInOrder.get(cleanReg) || 0) > 1) {
      flags.push({
        severity: 'error',
        code: 'DUPLICATE_IN_ORDER',
        field: 'regNo',
        message: `Register number ${cleanReg} appears more than once in this document.`,
      });
    }

    // 3. Match against existing SQLite student database
    const match = matchReadmissionToStudent(entry, activeStudents);
    const matchedStu = match.student;

    if (isRgilRow && !matchedStu) {
      flags.push({
        severity: 'warning',
        code: 'UNMATCHED_STUDENT',
        field: 'regNo',
        message:
          entry.direction === 'transfer_in_rgil'
            ? 'New Transfer-In student (not in RGIL DB yet — will create a new continuing record).'
            : 'Register number not found in RGIL database — verify OCR digits before applying.',
      });
    }

    if (matchedStu) {
      // Name mismatch check on exact Regd.No match
      if (match.matchType === 'exact_reg' && entry.studentName) {
        const overlap = tokenOverlapRatio(entry.studentName, matchedStu.fullName);
        if (overlap < 0.45) {
          flags.push({
            severity: 'warning',
            code: 'NAME_MISMATCH',
            field: 'studentName',
            message: `Extracted name "${entry.studentName}" differs from DB record "${matchedStu.fullName}" for Regd.No ${matchedStu.regNo}.`,
          });
        }
      }

      // Course mismatch check (only when matched student has a valid Law course)
      if (
        isRgilRow &&
        matchedStu.course &&
        entry.course &&
        matchedStu.course !== entry.course
      ) {
        flags.push({
          severity: 'warning',
          code: 'COURSE_MISMATCH',
          field: 'course',
          message: `Extracted course "${entry.course}" conflicts with DB course "${matchedStu.course}".`,
        });
      }
    }

    // 4. Duplicate readmission check against readmission_history & existing student record
    let duplicateHistoryOrderNo: string | null = null;
    const lookupReg = matchedStu ? cleanRegNoDigits(matchedStu.regNo) : cleanReg;
    if (lookupReg) {
      const priorHist = historyByReg.get(lookupReg) || [];
      const exactDup = priorHist.find(
        (h) =>
          h.target_academic_year === entry.targetAcademicYear &&
          h.target_semester === entry.targetSemester &&
          h.direction === entry.direction,
      );
      if (exactDup) {
        duplicateHistoryOrderNo = exactDup.order_no || 'Previous saved order';
        flags.push({
          severity: 'error',
          code: 'ALREADY_APPLIED',
          field: 'targetSemester',
          message: `Duplicate readmission detected: already applied for Sem ${semesterToRoman(
            entry.targetSemester,
          )} (${entry.targetAcademicYear}) under order ${duplicateHistoryOrderNo}.`,
        });
      } else if (
        matchedStu &&
        matchedStu.readmittedAcademicYear &&
        matchedStu.readmittedAcademicYear === entry.targetAcademicYear &&
        matchedStu.readmittedSemester &&
        matchedStu.readmittedSemester === entry.targetSemester &&
        cleanOrderNo &&
        matchedStu.readmissionOrderNo?.trim().toLowerCase() === cleanOrderNo
      ) {
        duplicateHistoryOrderNo = matchedStu.readmissionOrderNo || order.orderNo;
        flags.push({
          severity: 'error',
          code: 'ALREADY_APPLIED',
          field: 'targetSemester',
          message: `This readmission order (${duplicateHistoryOrderNo}) is already recorded on this student.`,
        });
      }
    }

    // 5. Academic progression validation (previous sem/AY -> break -> target sem/AY)
    if (entry.prevSemester !== null && entry.targetSemester !== null) {
      if (entry.targetSemester < entry.prevSemester) {
        flags.push({
          severity: 'warning',
          code: 'PROGRESSION_CHECK',
          field: 'targetSemester',
          message: `Target Sem ${semesterToRoman(
            entry.targetSemester,
          )} is lower than previous Sem ${semesterToRoman(entry.prevSemester)} — verify university order.`,
        });
      } else if (entry.targetSemester - entry.prevSemester > 2) {
        flags.push({
          severity: 'warning',
          code: 'PROGRESSION_CHECK',
          field: 'targetSemester',
          message: `Large progression jump from Sem ${semesterToRoman(
            entry.prevSemester,
          )} to Sem ${semesterToRoman(entry.targetSemester)} — verify semester digits.`,
        });
      }
    }

    const prevAyParsed = parseAcademicYear(entry.prevAcademicYear);
    const targetAyParsed = parseAcademicYear(entry.targetAcademicYear);
    if (prevAyParsed && targetAyParsed && targetAyParsed.startYear < prevAyParsed.startYear) {
      flags.push({
        severity: 'warning',
        code: 'PROGRESSION_CHECK',
        field: 'targetAcademicYear',
        message: `Target AY (${entry.targetAcademicYear}) is earlier than previous AY (${entry.prevAcademicYear}).`,
      });
    }

    const hasError = flags.some((f) => f.severity === 'error');
    const hasWarning = flags.some((f) => f.severity === 'warning');
    if (hasError) errorRowCount++;
    if (hasError || hasWarning) flaggedRowCount++;

    const confidence: 'high' | 'medium' | 'low' = hasError
      ? 'low'
      : hasWarning || match.matchType === 'fuzzy_reg' || match.matchType === 'name_match'
        ? 'medium'
        : 'high';

    return {
      ...entry,
      confidence,
      progressionSummary: buildProgressionSummary(entry),
      validationFlags: flags,
      matchedStudentId: matchedStu?.id ?? null,
      matchedStudentName: matchedStu?.fullName ?? null,
      matchedStudentBatch: matchedStu?.batch ?? null,
      matchedStudentCourse: matchedStu?.course ?? null,
      matchedStudentStatus: matchedStu?.status ?? null,
      serverMatchType: match.matchType,
      duplicateHistoryOrderNo,
    };
  });

  const extractionMethod =
    order.parserUsed === 'local-ocr'
      ? 'Offline Tesseract OCR + Semantic Layout Engine'
      : order.parserUsed === 'local-ollama'
        ? 'Offline Text Layer + Local Ollama Contextual Extraction'
        : order.parserUsed === 'spreadsheet'
          ? 'Offline Semantic Spreadsheet Engine'
          : 'Offline PDF Text Layer + Semantic Layout Engine';

  return {
    ...order,
    rawDocumentText: undefined,
    entries: enrichedEntries,
    pipelineSummary: {
      extractionMethod,
      ollamaStatus,
      ollamaModel,
      ollamaRefinedRows,
      correctionsApplied,
      duplicateOrderMatch,
      flaggedRowCount,
      errorRowCount,
    },
  };
}
