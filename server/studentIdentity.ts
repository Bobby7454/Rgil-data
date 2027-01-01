import crypto from 'node:crypto';
import { db, runInTransaction, writeAuditLog } from './db.ts';
import {
  computeIdentifierLookupHash,
  decryptAadhaar,
  encryptAadhaar,
  extractDigits,
  extractTwelveDigits,
  isAadhaarKeyConfigured,
  isMaskedAadhaarFormat,
  isRawTwelveDigitAadhaarCandidate,
  isValidVerhoeffAadhaar,
  looksLikeAknuRegisterNo,
  maskAadhaar,
  normalizeIdentifierValue,
  redactAadhaarInString,
} from './aadhaarCrypto.ts';
import {
  ensureRegistrationsAndAllocateForStudents,
  recalculateNotificationRegistrationsFromAllocations,
  recalculateRevaluationApplicationFromAllocations,
  reconcileAllOpenNotificationsForExamFees,
  reconcileOpenNotificationsForFeePush,
  reconcileRevaluationPaymentsForPush,
  refreshExamFeeClassifications,
} from './examNotifications.ts';
import {
  courseKeyOf,
  decodeRegNo,
  normProgramme,
  totalSemestersForCourse,
} from '../src/data/aknuCatalog.ts';
import { normalizeBatchLabel } from '../src/utils/examFeeNormalization.ts';
import type {
  FeeCounterCorrectionItem,
  FeeMatchCandidateSuggestion,
  FeeMatchReviewRecord,
  FeeMatchReviewStatus,
  FirstYearUploadBatchRecord,
  FirstYearUploadPreviewResult,
  FirstYearUploadPreviewRow,
  NeedsAttentionFeedPayload,
  RegNoMappingBatchRecord,
  RegNoMappingPreviewResult,
  RegNoMappingPreviewRow,
  RegNoMappingStatus,
  StudentIdentifierSummary,
} from '../src/types/academic.ts';

export const DEFAULT_AUTO_LINK_NAME_THRESHOLD = 0.85;
export const CONFLICT_NAME_THRESHOLD = 0.6;
export const NAME_ONLY_MIN_SCORE = 0.6;
export const DEFAULT_WALKIN_EXACT_NAME_THRESHOLD = 0.7;
export const DEFAULT_WALKIN_CONFLICT_NAME_THRESHOLD = 0.5;
export const DEFAULT_WALKIN_TYPO_NAME_THRESHOLD = 0.9;

function truncateStr(val: unknown, max: number): string {
  return String(val ?? '').trim().slice(0, max);
}

function cleanRollMatch(raw: unknown): string {
  return String(raw ?? '')
    .trim()
    .replace(/\s+/g, '')
    .toUpperCase();
}

function safeJsonParse<T>(raw: unknown, fallback: T): T {
  if (!raw || typeof raw !== 'string') return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

/* ─────────────────── Deterministic Name & Cohort Scoring ─────────────────── */

const TITLE_STOP_TOKENS = new Set([
  'MR',
  'MRS',
  'MS',
  'MISS',
  'SMT',
  'SRI',
  'SHREE',
  'KUMARI',
  'KUM',
  'DR',
  'PROF',
  'ADV',
  'LATE',
  'SO',
  'DO',
  'WO',
  'CO',
]);

export function normalizePersonName(raw: unknown): string {
  let s = String(raw ?? '')
    .toUpperCase()
    .replace(/\b([SDWC])\s*\/\s*O\b/g, ' $1O ')
    .replace(/[^A-Z0-9]+/g, ' ')
    .trim();
  if (!s) return '';
  const tokens = s.split(/\s+/).filter((tok) => tok && !TITLE_STOP_TOKENS.has(tok));
  return tokens.join(' ');
}

export function jaroWinkler(s1: string, s2: string): number {
  if (s1 === s2) return 1;
  const len1 = s1.length;
  const len2 = s2.length;
  if (len1 === 0 || len2 === 0) return 0;

  const matchDistance = Math.max(0, Math.floor(Math.max(len1, len2) / 2) - 1);
  const s1Matches = new Array<boolean>(len1).fill(false);
  const s2Matches = new Array<boolean>(len2).fill(false);

  let matches = 0;
  for (let i = 0; i < len1; i++) {
    const start = Math.max(0, i - matchDistance);
    const end = Math.min(i + matchDistance + 1, len2);
    for (let j = start; j < end; j++) {
      if (s2Matches[j]) continue;
      if (s1[i] !== s2[j]) continue;
      s1Matches[i] = true;
      s2Matches[j] = true;
      matches++;
      break;
    }
  }

  if (matches === 0) return 0;

  let t = 0;
  let k = 0;
  for (let i = 0; i < len1; i++) {
    if (!s1Matches[i]) continue;
    while (!s2Matches[k]) k++;
    if (s1[i] !== s2[k]) t++;
    k++;
  }

  const transpositions = t / 2;
  const jaro = (matches / len1 + matches / len2 + (matches - transpositions) / matches) / 3;

  let prefix = 0;
  for (let i = 0; i < Math.min(4, len1, len2); i++) {
    if (s1[i] === s2[i]) prefix++;
    else break;
  }

  return Number((jaro + prefix * 0.1 * (1 - jaro)).toFixed(4));
}

export function scoreNamePair(aRaw: unknown, bRaw: unknown): number {
  const aNorm = normalizePersonName(aRaw);
  const bNorm = normalizePersonName(bRaw);
  if (!aNorm || !bNorm) return 0;
  if (aNorm === bNorm) return 1;

  const aTokens = aNorm.split(' ').filter(Boolean);
  const bTokens = bNorm.split(' ').filter(Boolean);

  const sortedA = [...aTokens].sort().join(' ');
  const sortedB = [...bTokens].sort().join(' ');
  if (sortedA === sortedB) return 1;

  // Order-independent greedy bipartite token alignment with initial tolerance
  const pairs: Array<{ ai: number; bi: number; sim: number; isInitial: boolean; weight: number }> = [];
  for (let ai = 0; ai < aTokens.length; ai++) {
    for (let bi = 0; bi < bTokens.length; bi++) {
      const ta = aTokens[ai];
      const tb = bTokens[bi];
      let sim = 0;
      let isInitial = false;
      if (ta === tb) {
        sim = 1;
      } else if ((ta.length === 1 && tb.startsWith(ta)) || (tb.length === 1 && ta.startsWith(tb))) {
        sim = 0.88;
        isInitial = true;
      } else {
        sim = jaroWinkler(ta, tb);
      }
      const weight = Math.max(ta.length, tb.length) === 1 ? 0.5 : 1.0;
      pairs.push({ ai, bi, sim, isInitial, weight });
    }
  }
  pairs.sort((x, y) => y.sim - x.sim);

  const usedA = new Set<number>();
  const usedB = new Set<number>();
  let totalWeight = 0;
  let weightedSum = 0;
  let multiCharStrongCount = 0;

  for (const p of pairs) {
    if (usedA.has(p.ai) || usedB.has(p.bi)) continue;
    usedA.add(p.ai);
    usedB.add(p.bi);
    totalWeight += p.weight;
    weightedSum += p.sim * p.weight;
    if (!p.isInitial && p.sim >= 0.85 && Math.min(aTokens[p.ai].length, bTokens[p.bi].length) >= 2) {
      multiCharStrongCount++;
    }
  }

  // Penalize unmatched extra tokens so partial subset doesn't over-score
  for (let ai = 0; ai < aTokens.length; ai++) {
    if (!usedA.has(ai)) totalWeight += aTokens[ai].length === 1 ? 0.5 : 1.0;
  }
  for (let bi = 0; bi < bTokens.length; bi++) {
    if (!usedB.has(bi)) totalWeight += bTokens[bi].length === 1 ? 0.5 : 1.0;
  }

  let tokenScore = totalWeight > 0 ? weightedSum / totalWeight : 0;
  if (multiCharStrongCount === 0) {
    tokenScore = Math.min(tokenScore, 0.72);
  }

  const directJw = jaroWinkler(aNorm, bNorm);
  const sortedJw = jaroWinkler(sortedA, sortedB);
  const finalScore = Math.max(tokenScore, sortedJw * 0.96, directJw * 0.96);
  return Number(Math.max(0, Math.min(1, finalScore)).toFixed(4));
}

export function scoreFatherName(aRaw: unknown, bRaw: unknown): number | null {
  const aNorm = normalizePersonName(aRaw);
  const bNorm = normalizePersonName(bRaw);
  if (!aNorm || !bNorm) return null;
  return scoreNamePair(aNorm, bNorm);
}

export function evaluateCourseBatchMatch(params: {
  feeCourse: unknown;
  feeBatch: unknown;
  stuCourse: unknown;
  stuBatch: unknown;
  stuRegNo?: string;
}): boolean | null {
  const stuCourseNorm = normProgramme(String(params.stuCourse || ''), params.stuRegNo);
  const stuCourseKey = courseKeyOf(stuCourseNorm, params.stuRegNo);
  const stuBatchNorm = normalizeBatchLabel(String(params.stuBatch || ''), stuCourseNorm, params.stuRegNo);

  const rawFeeCourse = String(params.feeCourse || '').trim();
  const rawFeeBatch = String(params.feeBatch || '').trim();
  // Skip course/batch signal when neither field is provided (e.g. walk-in receipts)
  if (!rawFeeCourse && !rawFeeBatch) return null;
  if (!rawFeeCourse || !rawFeeBatch) return false;

  const feeCourseNorm = normProgramme(rawFeeCourse);
  const feeCourseKey = courseKeyOf(feeCourseNorm);
  const feeBatchNorm = normalizeBatchLabel(rawFeeBatch, feeCourseNorm);

  if (!feeCourseKey || !stuCourseKey || feeCourseKey !== stuCourseKey) return false;
  if (!feeBatchNorm || !stuBatchNorm || feeBatchNorm !== stuBatchNorm) return false;
  return true;
}

/* ─────────────────── Single-Digit Aadhaar Typo Generator ─────────────────── */

export function generateSingleDigitAadhaarTypos(rawInput: unknown): string[] {
  const digits = extractDigits(rawInput);
  const results = new Set<string>();

  if (digits.length === 12) {
    // 1. Single-digit substitution
    for (let i = 0; i < 12; i++) {
      for (let d = 0; d <= 9; d++) {
        const ch = String(d);
        if (digits[i] === ch) continue;
        const cand = `${digits.slice(0, i)}${ch}${digits.slice(i + 1)}`;
        if (isValidVerhoeffAadhaar(cand)) {
          results.add(cand);
        }
      }
    }
    // 2. Adjacent transposition
    for (let i = 0; i < 11; i++) {
      if (digits[i] === digits[i + 1]) continue;
      const cand = `${digits.slice(0, i)}${digits[i + 1]}${digits[i]}${digits.slice(i + 2)}`;
      if (isValidVerhoeffAadhaar(cand)) {
        results.add(cand);
      }
    }
  } else if (digits.length === 13) {
    // 3. Single-digit deletion (13 -> 12)
    for (let i = 0; i < 13; i++) {
      const cand = `${digits.slice(0, i)}${digits.slice(i + 1)}`;
      if (isValidVerhoeffAadhaar(cand)) {
        results.add(cand);
      }
    }
  } else if (digits.length === 11) {
    // 4. Single-digit insertion (11 -> 12)
    for (let i = 0; i <= 11; i++) {
      for (let d = 0; d <= 9; d++) {
        const cand = `${digits.slice(0, i)}${d}${digits.slice(i)}`;
        if (isValidVerhoeffAadhaar(cand)) {
          results.add(cand);
        }
      }
    }
  }

  if (digits.length === 12) {
    results.delete(digits);
  }
  return Array.from(results);
}

/* ─────────────────── Student Identifiers & Aadhaar Management ─────────────────── */

interface ActiveStudentRow {
  id: string;
  reg_no: string | null;
  admission_no: string;
  aadhaar_enc: string;
  aadhaar_last4: string;
  aadhaar_hmac: string;
  aadhaar_consent_note: string;
  course: string;
  batch: string;
  status: string;
  data_json: string;
}

export function getStudentIdentifiersMasked(studentId: string): {
  studentId: string;
  regNo: string;
  regNoPending: boolean;
  admissionNo: string;
  aadhaarMasked: string;
  aadhaarConsentNote: string;
  hasStoredAadhaar: boolean;
  identifiers: StudentIdentifierSummary[];
} | null {
  const row = db
    .prepare(
      `SELECT id, reg_no, admission_no, aadhaar_enc, aadhaar_last4, aadhaar_consent_note, data_json
       FROM students
       WHERE (id = ? OR reg_no = ?) AND deleted = 0
       LIMIT 1`,
    )
    .get(studentId, studentId) as unknown as ActiveStudentRow | undefined;

  if (!row) return null;
  const parsed = safeJsonParse<Record<string, unknown>>(row.data_json, {});
  const regNo = String(row.reg_no || '').trim();
  const admissionNo = String(row.admission_no || parsed.admissionNo || '').trim();
  const last4 = String(row.aadhaar_last4 || '').trim();
  const aadhaarMasked = last4
    ? `XXXX XXXX ${last4}`
    : maskAadhaar(parsed.aadhaarMasked);

  const idRows = db
    .prepare(
      `SELECT id, type, last4, source, is_primary, created_at
       FROM identifiers
       WHERE student_id = ?
       ORDER BY is_primary DESC, created_at ASC`,
    )
    .all(row.id) as unknown as Array<{
    id: string;
    type: StudentIdentifierSummary['type'];
    last4: string;
    source: string;
    is_primary: number;
    created_at: string;
  }>;

  const identifiers: StudentIdentifierSummary[] = idRows.map((r) => {
    let maskedValue = r.last4 ? `****${r.last4}` : '';
    if (r.type === 'register_no') maskedValue = regNo || (r.last4 ? `****${r.last4}` : '');
    else if (r.type === 'admission_no') maskedValue = admissionNo || (r.last4 ? `****${r.last4}` : '');
    else if (r.type === 'aadhaar' || r.type === 'aadhaar_variant') {
      maskedValue = r.last4 ? `XXXX XXXX ${r.last4}` : 'XXXX XXXX';
    }
    return {
      id: r.id,
      studentId: row.id,
      type: r.type,
      maskedValue,
      last4: r.last4,
      source: r.source,
      isPrimary: Number(r.is_primary) === 1,
      createdAt: r.created_at,
    };
  });

  return {
    studentId: row.id,
    regNo,
    regNoPending: !regNo,
    admissionNo,
    aadhaarMasked,
    aadhaarConsentNote: String(row.aadhaar_consent_note || parsed.aadhaarConsentNote || ''),
    hasStoredAadhaar: Boolean(row.aadhaar_enc || last4),
    identifiers,
  };
}

export function syncStudentIdentifiers(params: {
  studentId: string;
  regNo?: string | null;
  admissionNo?: string | null;
  rawAadhaar?: string | null;
  aadhaarConsentNote?: string | null;
  source?: string;
}): { aadhaarMasked: string; aadhaarEnc: string; aadhaarLast4: string; aadhaarHmac: string } {
  const { studentId } = params;
  const source = truncateStr(params.source || 'manual', 40) || 'manual';
  const regNo = truncateStr(params.regNo, 32);
  const admissionNo = truncateStr(params.admissionNo, 40);
  const consentNote = truncateStr(params.aadhaarConsentNote, 240);
  const nowIso = new Date().toISOString();

  const existing = db
    .prepare(
      `SELECT reg_no, admission_no, aadhaar_enc, aadhaar_last4, aadhaar_hmac, aadhaar_consent_note
       FROM students
       WHERE id = ?`,
    )
    .get(studentId) as unknown as
    | {
        reg_no: string | null;
        admission_no: string;
        aadhaar_enc: string;
        aadhaar_last4: string;
        aadhaar_hmac: string;
        aadhaar_consent_note: string;
      }
    | undefined;

  let aadhaarEnc = existing?.aadhaar_enc || '';
  let aadhaarLast4 = existing?.aadhaar_last4 || '';
  let aadhaarHmac = existing?.aadhaar_hmac || '';

  const rawAadhaarStr = String(params.rawAadhaar ?? '').trim();
  if (rawAadhaarStr && !isMaskedAadhaarFormat(rawAadhaarStr)) {
    const digits = extractTwelveDigits(rawAadhaarStr);
    if (!digits || !isValidVerhoeffAadhaar(digits)) {
      throw new Error('Invalid Aadhaar number (must be 12 digits passing UIDAI Verhoeff checksum).');
    }
    if (!isAadhaarKeyConfigured()) {
      throw new Error(
        'AADHAAR_KEY is not configured in .env. Set AADHAAR_KEY before saving full Aadhaar numbers.',
      );
    }
    const nextHmac = computeIdentifierLookupHash('aadhaar', digits);
    const conflict = db
      .prepare(
        `SELECT i.student_id
         FROM identifiers i
         INNER JOIN students s ON s.id = i.student_id
         WHERE i.type = 'aadhaar' AND i.lookup_hash = ? AND i.student_id != ? AND s.deleted = 0
         LIMIT 1`,
      )
      .get(nextHmac, studentId) as unknown as { student_id: string } | undefined;
    if (conflict) {
      throw new Error('Another active student already uses this Aadhaar number.');
    }

    aadhaarEnc = encryptAadhaar(digits);
    aadhaarLast4 = digits.slice(-4);
    aadhaarHmac = nextHmac;
  }

  // Validate admission_no uniqueness if provided
  if (admissionNo) {
    const admHash = computeIdentifierLookupHash('admission_no', admissionNo);
    const conflict = db
      .prepare(
        `SELECT i.student_id
         FROM identifiers i
         INNER JOIN students s ON s.id = i.student_id
         WHERE i.type = 'admission_no' AND i.lookup_hash = ? AND i.student_id != ? AND s.deleted = 0
         LIMIT 1`,
      )
      .get(admHash, studentId) as unknown as { student_id: string } | undefined;
    if (conflict) {
      throw new Error(`Admission number "${admissionNo}" is already assigned to another student.`);
    }
  }

  // Validate register_no uniqueness if provided
  if (regNo) {
    const regHash = computeIdentifierLookupHash('register_no', regNo);
    const conflict = db
      .prepare(
        `SELECT i.student_id
         FROM identifiers i
         INNER JOIN students s ON s.id = i.student_id
         WHERE i.type = 'register_no' AND i.lookup_hash = ? AND i.student_id != ? AND s.deleted = 0
         LIMIT 1`,
      )
      .get(regHash, studentId) as unknown as { student_id: string } | undefined;
    if (conflict) {
      throw new Error(`Register number "${regNo}" is already assigned to another student.`);
    }
  }

  // Upsert identifiers rows cleanly inside current transaction (or direct)
  if (regNo) {
    const regHash = computeIdentifierLookupHash('register_no', regNo);
    db.prepare(`DELETE FROM identifiers WHERE student_id = ? AND type = 'register_no' AND lookup_hash != ?`).run(
      studentId,
      regHash,
    );
    db.prepare(`UPDATE identifiers SET is_primary = 0 WHERE student_id = ? AND type = 'admission_no'`).run(
      studentId,
    );
    db.prepare(`
      INSERT INTO identifiers (id, student_id, type, lookup_hash, value_enc, last4, source, created_at, is_primary)
      VALUES (?, ?, 'register_no', ?, '', ?, ?, ?, 1)
      ON CONFLICT(type, lookup_hash) DO UPDATE SET
        student_id = excluded.student_id,
        is_primary = 1
    `).run(`id_${crypto.randomUUID()}`, studentId, regHash, regNo.slice(-4), source, nowIso);
  } else {
    db.prepare(`DELETE FROM identifiers WHERE student_id = ? AND type = 'register_no'`).run(studentId);
  }

  if (admissionNo) {
    const admHash = computeIdentifierLookupHash('admission_no', admissionNo);
    db.prepare(`DELETE FROM identifiers WHERE student_id = ? AND type = 'admission_no' AND lookup_hash != ?`).run(
      studentId,
      admHash,
    );
    db.prepare(`
      INSERT INTO identifiers (id, student_id, type, lookup_hash, value_enc, last4, source, created_at, is_primary)
      VALUES (?, ?, 'admission_no', ?, '', ?, ?, ?, ?)
      ON CONFLICT(type, lookup_hash) DO UPDATE SET
        student_id = excluded.student_id,
        is_primary = excluded.is_primary
    `).run(
      `id_${crypto.randomUUID()}`,
      studentId,
      admHash,
      admissionNo.slice(-4),
      source,
      nowIso,
      regNo ? 0 : 1,
    );
  }

  if (aadhaarHmac && aadhaarEnc) {
    db.prepare(`DELETE FROM identifiers WHERE student_id = ? AND type = 'aadhaar' AND lookup_hash != ?`).run(
      studentId,
      aadhaarHmac,
    );
    db.prepare(`
      INSERT INTO identifiers (id, student_id, type, lookup_hash, value_enc, last4, source, created_at, is_primary)
      VALUES (?, ?, 'aadhaar', ?, ?, ?, ?, ?, 0)
      ON CONFLICT(type, lookup_hash) DO UPDATE SET
        student_id = excluded.student_id,
        value_enc = excluded.value_enc,
        last4 = excluded.last4,
        source = excluded.source,
        created_at = excluded.created_at
    `).run(
      `id_${crypto.randomUUID()}`,
      studentId,
      aadhaarHmac,
      aadhaarEnc,
      aadhaarLast4,
      source,
      nowIso,
    );
  }

  db.prepare(
    `UPDATE students
     SET reg_no = ?, admission_no = ?, aadhaar_enc = ?, aadhaar_last4 = ?, aadhaar_hmac = ?, aadhaar_consent_note = ?
     WHERE id = ?`,
  ).run(
    regNo ? regNo : null,
    admissionNo,
    aadhaarEnc,
    aadhaarLast4,
    aadhaarHmac,
    consentNote || existing?.aadhaar_consent_note || '',
    studentId,
  );

  const aadhaarMasked = aadhaarLast4 ? `XXXX XXXX ${aadhaarLast4}` : '';
  return { aadhaarMasked, aadhaarEnc, aadhaarLast4, aadhaarHmac };
}

export function revealStudentAadhaar(params: {
  studentId: string;
  reason: string;
  actor: { id: string | null; username: string; role: string };
  ipAddress?: string | null;
}): {
  aadhaarNumber: string;
  formatted: string;
  masked: string;
  last4: string;
  consentNote: string;
} {
  if (params.actor.role !== 'super_admin' && params.actor.role !== 'admin') {
    throw new Error('FORBIDDEN: Only Admin or Super Admin can reveal full Aadhaar numbers.');
  }
  const cleanReason = truncateStr(params.reason, 250);
  if (!cleanReason || cleanReason.length < 4) {
    throw new Error('BAD_REQUEST: A mandatory reason (minimum 4 characters) is required to view full Aadhaar.');
  }

  const row = db
    .prepare(
      `SELECT id, reg_no, admission_no, aadhaar_enc, aadhaar_last4, aadhaar_consent_note, data_json
       FROM students
       WHERE (id = ? OR reg_no = ?) AND deleted = 0
       LIMIT 1`,
    )
    .get(params.studentId, params.studentId) as unknown as ActiveStudentRow | undefined;

  if (!row) {
    throw new Error('NOT_FOUND: Student record not found.');
  }
  if (!row.aadhaar_enc) {
    throw new Error('NOT_FOUND: No encrypted Aadhaar number is stored for this student.');
  }
  if (!isAadhaarKeyConfigured()) {
    throw new Error('BAD_REQUEST: AADHAAR_KEY is not configured in .env; cannot decrypt Aadhaar.');
  }

  const plaintext = decryptAadhaar(row.aadhaar_enc);
  const digits = extractTwelveDigits(plaintext);
  const formatted = digits
    ? `${digits.slice(0, 4)} ${digits.slice(4, 8)} ${digits.slice(8, 12)}`
    : plaintext;
  const masked = maskAadhaar(digits || row.aadhaar_last4);
  const parsed = safeJsonParse<Record<string, unknown>>(row.data_json, {});

  writeAuditLog({
    actorId: params.actor.id,
    actorUsername: params.actor.username,
    actorRole: params.actor.role,
    action: 'AADHAAR_FULL_VIEWED',
    target: row.reg_no || row.admission_no || row.id,
    details: `Revealed full Aadhaar (${masked}) for student ${String(parsed.fullName || row.id)}.`,
    reason: cleanReason,
    ipAddress: params.ipAddress ?? null,
  });

  return {
    aadhaarNumber: digits || plaintext,
    formatted,
    masked,
    last4: row.aadhaar_last4 || digits.slice(-4),
    consentNote: String(row.aadhaar_consent_note || parsed.aadhaarConsentNote || ''),
  };
}

export function deleteStudentAadhaar(params: {
  studentId: string;
  reason: string;
  actor: { id: string | null; username: string; role: string };
  ipAddress?: string | null;
}): { ok: true; studentId: string } {
  const cleanReason = truncateStr(params.reason, 250);
  if (!cleanReason || cleanReason.length < 4) {
    throw new Error('BAD_REQUEST: A mandatory reason is required to delete stored Aadhaar data.');
  }

  const row = db
    .prepare(
      `SELECT id, reg_no, admission_no, aadhaar_last4, data_json
       FROM students
       WHERE (id = ? OR reg_no = ?) AND deleted = 0
       LIMIT 1`,
    )
    .get(params.studentId, params.studentId) as unknown as ActiveStudentRow | undefined;

  if (!row) {
    throw new Error('NOT_FOUND: Student record not found.');
  }

  const parsed = safeJsonParse<Record<string, unknown>>(row.data_json, {});
  const oldMasked = row.aadhaar_last4 ? `XXXX XXXX ${row.aadhaar_last4}` : String(parsed.aadhaarMasked || '');
  parsed.aadhaarMasked = '';
  parsed.aadhaarConsentNote = '';
  const nowIso = new Date().toISOString();

  runInTransaction(() => {
    db.prepare(
      `UPDATE students
       SET aadhaar_enc = '', aadhaar_last4 = '', aadhaar_hmac = '', aadhaar_consent_note = '',
           data_json = ?, updated_at = ?
       WHERE id = ?`,
    ).run(JSON.stringify(parsed), nowIso, row.id);

    db.prepare(
      `DELETE FROM identifiers
       WHERE student_id = ? AND type IN ('aadhaar', 'aadhaar_variant')`,
    ).run(row.id);

    writeAuditLog({
      actorId: params.actor.id,
      actorUsername: params.actor.username,
      actorRole: params.actor.role,
      action: 'AADHAAR_DELETED',
      target: row.reg_no || row.admission_no || row.id,
      details: `Deleted stored Aadhaar (${oldMasked || 'none'}) and variants for ${String(parsed.fullName || row.id)}.`,
      reason: cleanReason,
      ipAddress: params.ipAddress ?? null,
    });
  });

  return { ok: true, studentId: row.id };
}

/* ─────────────────── Incoming Fee Roll Classification & Matching ─────────────────── */

export interface RollResolutionResult {
  enteredKind: 'register_no' | 'aadhaar' | 'unknown';
  storedRollNo: string;
  enteredDigits: string;
  enteredMasked: string;
  enteredValueEnc: string;
  enteredValueHmac: string;
  verhoeffValid: boolean | null;
  matchedStudentId: string;
  matched: boolean;
  resolvedCourse: string;
  resolvedBatch: string;
  reviewNeeded: boolean;
  reviewStatus: FeeMatchReviewStatus;
  matchMethod: string;
  aadhaarDistance: number | null;
  nameScore: number | null;
  fatherScore: number | null;
  courseBatchMatch: boolean | null;
  conflictReason: string;
  candidates: FeeMatchCandidateSuggestion[];
}

export interface ActiveCandidateMeta {
  id: string;
  regNo: string;
  admissionNo: string;
  fullName: string;
  fatherName: string;
  course: string;
  batch: string;
  aadhaarLast4: string;
}

export function loadActiveStudentMetaMap(): Map<string, ActiveCandidateMeta> {
  const rows = db
    .prepare(
      `SELECT id, reg_no, admission_no, aadhaar_last4, course, batch, data_json
       FROM students
       WHERE deleted = 0`,
    )
    .all() as unknown as Array<{
    id: string;
    reg_no: string | null;
    admission_no: string;
    aadhaar_last4: string;
    course: string;
    batch: string;
    data_json: string;
  }>;

  const map = new Map<string, ActiveCandidateMeta>();
  for (const r of rows) {
    const parsed = safeJsonParse<Record<string, unknown>>(r.data_json, {});
    map.set(r.id, {
      id: r.id,
      regNo: String(r.reg_no || '').trim(),
      admissionNo: String(r.admission_no || parsed.admissionNo || '').trim(),
      fullName: String(parsed.fullName || '').trim(),
      fatherName: String(parsed.fatherName || '').trim(),
      course: String(r.course || parsed.course || '').trim(),
      batch: String(r.batch || parsed.batch || '').trim(),
      aadhaarLast4: String(r.aadhaar_last4 || '').trim(),
    });
  }
  return map;
}

function hydrateSingleActiveStudentMeta(r: {
  id: string;
  reg_no: string | null;
  admission_no: string;
  aadhaar_last4: string;
  course: string;
  batch: string;
  data_json: string;
}): ActiveCandidateMeta {
  const parsed = safeJsonParse<Record<string, unknown>>(r.data_json, {});
  return {
    id: r.id,
    regNo: String(r.reg_no || '').trim(),
    admissionNo: String(r.admission_no || parsed.admissionNo || '').trim(),
    fullName: String(parsed.fullName || '').trim(),
    fatherName: String(parsed.fatherName || '').trim(),
    course: String(r.course || parsed.course || '').trim(),
    batch: String(r.batch || parsed.batch || '').trim(),
    aadhaarLast4: String(r.aadhaar_last4 || '').trim(),
  };
}

function loadSingleActiveStudentMetaById(studentId: string): ActiveCandidateMeta | undefined {
  const row = db
    .prepare(
      `SELECT id, reg_no, admission_no, aadhaar_last4, course, batch, data_json
       FROM students
       WHERE deleted = 0 AND id = ?
       LIMIT 1`,
    )
    .get(studentId) as unknown as
    | {
        id: string;
        reg_no: string | null;
        admission_no: string;
        aadhaar_last4: string;
        course: string;
        batch: string;
        data_json: string;
      }
    | undefined;
  return row ? hydrateSingleActiveStudentMeta(row) : undefined;
}

function loadSingleActiveStudentMetaByRegNo(cleanRoll: string): ActiveCandidateMeta | undefined {
  if (!cleanRoll) return undefined;
  const exactRow = db
    .prepare(
      `SELECT id, reg_no, admission_no, aadhaar_last4, course, batch, data_json
       FROM students
       WHERE deleted = 0 AND reg_no = ?
       LIMIT 1`,
    )
    .get(cleanRoll) as unknown as
    | {
        id: string;
        reg_no: string | null;
        admission_no: string;
        aadhaar_last4: string;
        course: string;
        batch: string;
        data_json: string;
      }
    | undefined;
  if (exactRow) return hydrateSingleActiveStudentMeta(exactRow);

  const normRow = db
    .prepare(
      `SELECT id, reg_no, admission_no, aadhaar_last4, course, batch, data_json
       FROM students
       WHERE deleted = 0 AND reg_no IS NOT NULL AND UPPER(REPLACE(reg_no, ' ', '')) = ?
       LIMIT 1`,
    )
    .get(cleanRoll) as unknown as
    | {
        id: string;
        reg_no: string | null;
        admission_no: string;
        aadhaar_last4: string;
        course: string;
        batch: string;
        data_json: string;
      }
    | undefined;
  return normRow ? hydrateSingleActiveStudentMeta(normRow) : undefined;
}

function buildSuggestion(params: {
  student: ActiveCandidateMeta;
  feeStudentName: string;
  feeFatherName: string;
  feeCourse: string;
  feeBatch: string;
  aadhaarDistance: number | null;
  matchReason: string;
}): FeeMatchCandidateSuggestion {
  const nameScore = scoreNamePair(params.feeStudentName, params.student.fullName);
  const fatherScore = scoreFatherName(params.feeFatherName, params.student.fatherName);
  const courseBatchMatch = evaluateCourseBatchMatch({
    feeCourse: params.feeCourse,
    feeBatch: params.feeBatch,
    stuCourse: params.student.course,
    stuBatch: params.student.batch,
    stuRegNo: params.student.regNo,
  });
  return {
    studentId: params.student.id,
    regNo: params.student.regNo,
    admissionNo: params.student.admissionNo,
    fullName: params.student.fullName,
    fatherName: params.student.fatherName,
    course: normProgramme(params.student.course, params.student.regNo),
    batch: normalizeBatchLabel(params.student.batch, params.student.course, params.student.regNo),
    aadhaarMasked: params.student.aadhaarLast4 ? `XXXX XXXX ${params.student.aadhaarLast4}` : '',
    aadhaarDistance: params.aadhaarDistance,
    nameScore,
    fatherScore: fatherScore ?? 0,
    courseBatchMatch,
    reason: params.matchReason,
  };
}

export function resolveIncomingRollNo(params: {
  rollNo: string;
  aadhaarNo?: string;
  entryKind?: 'regular' | 'walkin';
  studentName: string;
  fatherName: string;
  course: string;
  batch: string;
  autoLinkNameThreshold?: number;
  walkinExactNameThreshold?: number;
  walkinConflictNameThreshold?: number;
  walkinTypoNameThreshold?: number;
  activeStudentsById?: Map<string, ActiveCandidateMeta>;
  getActiveStudentsById?: () => Map<string, ActiveCandidateMeta>;
}): RollResolutionResult {
  const cleanRoll = cleanRollMatch(params.rollNo);
  const cleanAadhaar = cleanRollMatch(params.aadhaarNo);
  const isWalkin = params.entryKind === 'walkin' || (!cleanRoll && Boolean(cleanAadhaar));

  const exactThreshold = isWalkin
    ? Math.max(
        0.4,
        Math.min(
          0.99,
          Number(params.walkinExactNameThreshold) || DEFAULT_WALKIN_EXACT_NAME_THRESHOLD,
        ),
      )
    : Math.max(
        0.4,
        Math.min(0.99, Number(params.autoLinkNameThreshold) || DEFAULT_AUTO_LINK_NAME_THRESHOLD),
      );
  const conflictThreshold = isWalkin
    ? Math.max(
        0.2,
        Math.min(
          exactThreshold,
          Number(params.walkinConflictNameThreshold) || DEFAULT_WALKIN_CONFLICT_NAME_THRESHOLD,
        ),
      )
    : CONFLICT_NAME_THRESHOLD;
  const typoThreshold = isWalkin
    ? Math.max(
        0.5,
        Math.min(0.99, Number(params.walkinTypoNameThreshold) || DEFAULT_WALKIN_TYPO_NAME_THRESHOLD),
      )
    : exactThreshold;

  const getStuById = (sid: string): ActiveCandidateMeta | undefined => {
    if (params.activeStudentsById) return params.activeStudentsById.get(sid);
    return loadSingleActiveStudentMetaById(sid);
  };
  const getFullStuMap = (): Map<string, ActiveCandidateMeta> => {
    if (params.activeStudentsById) return params.activeStudentsById;
    if (params.getActiveStudentsById) return params.getActiveStudentsById();
    return loadActiveStudentMetaMap();
  };

  // 1. Exact register_no check when roll_no is supplied (identifiers table first, then students.reg_no)
  if (cleanRoll) {
    const regHash = computeIdentifierLookupHash('register_no', cleanRoll);
    const idMatch = db
      .prepare(
        `SELECT i.student_id
         FROM identifiers i
         INNER JOIN students s ON s.id = i.student_id
         WHERE i.type = 'register_no' AND i.lookup_hash = ? AND s.deleted = 0
         LIMIT 1`,
      )
      .get(regHash) as unknown as { student_id: string } | undefined;

    let regMatchedStu: ActiveCandidateMeta | undefined = idMatch
      ? getStuById(idMatch.student_id)
      : undefined;
    if (!regMatchedStu) {
      regMatchedStu = params.activeStudentsById
        ? (() => {
            for (const s of params.activeStudentsById.values()) {
              if (s.regNo && cleanRollMatch(s.regNo) === cleanRoll) return s;
            }
            return undefined;
          })()
        : loadSingleActiveStudentMetaByRegNo(cleanRoll);
    }

    if (regMatchedStu) {
      const resolvedCourse = normProgramme(regMatchedStu.course, regMatchedStu.regNo);
      const resolvedBatch = normalizeBatchLabel(
        regMatchedStu.batch,
        resolvedCourse,
        regMatchedStu.regNo,
      );
      return {
        enteredKind: 'register_no',
        storedRollNo: cleanRoll,
        enteredDigits: extractDigits(cleanRoll),
        enteredMasked: cleanRoll,
        enteredValueEnc: '',
        enteredValueHmac: '',
        verhoeffValid: null,
        matchedStudentId: regMatchedStu.id,
        matched: true,
        resolvedCourse,
        resolvedBatch,
        reviewNeeded: false,
        reviewStatus: 'auto_linked',
        matchMethod: 'register_no_exact',
        aadhaarDistance: null,
        nameScore: scoreNamePair(params.studentName, regMatchedStu.fullName),
        fatherScore: scoreFatherName(params.fatherName, regMatchedStu.fatherName),
        courseBatchMatch: evaluateCourseBatchMatch({
          feeCourse: params.course,
          feeBatch: params.batch,
          stuCourse: regMatchedStu.course,
          stuBatch: regMatchedStu.batch,
          stuRegNo: regMatchedStu.regNo,
        }),
        conflictReason: '',
        candidates: [],
      };
    }
  }

  // 2. Determine effective identifier value & whether it represents Aadhaar vs register_no
  const effectiveRaw = cleanAadhaar || cleanRoll;
  const effectiveInputStr = cleanAadhaar ? String(params.aadhaarNo ?? '') : String(params.rollNo ?? '');
  const digits = extractDigits(effectiveRaw);
  const isMaskedAlready = isMaskedAadhaarFormat(effectiveInputStr);
  const isAknuPattern = digits.length >= 8 && digits.length <= 14 && looksLikeAknuRegisterNo(digits);
  const isVerhoeff = digits.length === 12 ? isValidVerhoeffAadhaar(digits) : false;

  let enteredKind: 'register_no' | 'aadhaar' | 'unknown' = 'unknown';
  let typoCandidates: string[] = [];

  if (cleanAadhaar) {
    // Dedicated aadhaar_no field (e.g. walk-in form) is ALWAYS treated as Aadhaar
    enteredKind = 'aadhaar';
    if (digits.length >= 11 && digits.length <= 13 && !isVerhoeff) {
      typoCandidates = generateSingleDigitAadhaarTypos(digits);
    }
  } else if (isMaskedAlready) {
    enteredKind = 'aadhaar';
  } else if (digits.length === 12) {
    if (isVerhoeff) {
      enteredKind = 'aadhaar';
    } else if (isAknuPattern) {
      enteredKind = 'register_no';
    } else {
      enteredKind = 'aadhaar';
      typoCandidates = generateSingleDigitAadhaarTypos(digits);
    }
  } else if (digits.length === 11 || digits.length === 13) {
    typoCandidates = generateSingleDigitAadhaarTypos(digits);
    if (typoCandidates.length > 0 || !isAknuPattern) {
      enteredKind = 'aadhaar';
    } else {
      enteredKind = 'register_no';
    }
  } else if (isAknuPattern) {
    enteredKind = 'register_no';
  } else if (/^\d{8,14}$/.test(digits)) {
    enteredKind = 'register_no';
  }

  if (enteredKind !== 'aadhaar') {
    const resolvedCourse = params.course || looksLikeAknuRegisterNo(effectiveRaw)
      ? normProgramme(params.course, effectiveRaw)
      : '';
    const resolvedBatch = normalizeBatchLabel(params.batch, resolvedCourse, effectiveRaw);
    return {
      enteredKind,
      storedRollNo: effectiveRaw,
      enteredDigits: digits,
      enteredMasked: effectiveRaw,
      enteredValueEnc: '',
      enteredValueHmac: '',
      verhoeffValid: null,
      matchedStudentId: '',
      matched: false,
      resolvedCourse,
      resolvedBatch,
      reviewNeeded: false,
      reviewStatus: 'unmatched',
      matchMethod: 'unmatched_register_no',
      aadhaarDistance: null,
      nameScore: null,
      fatherScore: null,
      courseBatchMatch: null,
      conflictReason: '',
      candidates: [],
    };
  }

  // From here onward, enteredKind === 'aadhaar' -> NEVER store plaintext Aadhaar in exam_fees.roll_no!
  const maskedRoll =
    maskAadhaar(digits || effectiveInputStr) ||
    (digits.length >= 4 ? `XXXX XXXX ${digits.slice(-4)}` : 'XXXX XXXX 0000');
  const keyReady = isAadhaarKeyConfigured();
  const verhoeffValid: boolean | null =
    digits.length === 12 ? isVerhoeff : digits.length > 0 ? false : null;

  const enteredValueEnc = keyReady && digits.length >= 10 ? encryptAadhaar(digits) : '';
  const enteredValueHmac =
    keyReady && digits.length === 12 ? computeIdentifierLookupHash('aadhaar', digits) : '';

  const feeCourseNorm = params.course ? normProgramme(params.course) : '';
  const feeBatchNorm = params.batch ? normalizeBatchLabel(params.batch, feeCourseNorm) : '';

  // 3. Exact HMAC match against identifiers ('aadhaar' and 'aadhaar_variant')
  if (keyReady && digits.length === 12) {
    const hPrimary = computeIdentifierLookupHash('aadhaar', digits);
    const hVariant = computeIdentifierLookupHash('aadhaar_variant', digits);

    const exactRows = db
      .prepare(
        `SELECT DISTINCT i.student_id, i.type
         FROM identifiers i
         INNER JOIN students s ON s.id = i.student_id
         WHERE s.deleted = 0
           AND ((i.type = 'aadhaar' AND i.lookup_hash = ?)
             OR (i.type = 'aadhaar_variant' AND i.lookup_hash = ?))`,
      )
      .all(hPrimary, hVariant) as unknown as Array<{ student_id: string; type: string }>;

    const matchedIds = new Map<string, string>();
    for (const r of exactRows) {
      if (!matchedIds.has(r.student_id) || r.type === 'aadhaar') {
        matchedIds.set(r.student_id, r.type);
      }
    }

    if (matchedIds.size > 0) {
      const suggestions: FeeMatchCandidateSuggestion[] = [];
      for (const [sid, idType] of matchedIds.entries()) {
        const stu = getStuById(sid);
        if (!stu) continue;
        suggestions.push(
          buildSuggestion({
            student: stu,
            feeStudentName: params.studentName,
            feeFatherName: params.fatherName,
            feeCourse: params.course,
            feeBatch: params.batch,
            aadhaarDistance: 0,
            matchReason:
              idType === 'aadhaar_variant'
                ? 'Exact match via confirmed Aadhaar variant'
                : 'Exact Aadhaar HMAC match',
          }),
        );
      }
      suggestions.sort((a, b) => b.nameScore - a.nameScore);

      if (suggestions.length === 1) {
        const top = suggestions[0];
        const matchedType = matchedIds.get(top.studentId) || 'aadhaar';
        const courseBatchOk = top.courseBatchMatch !== false;

        if (top.nameScore < conflictThreshold) {
          const conflictReason = `Exact Aadhaar matched "${top.fullName}" (${top.admissionNo || top.regNo || top.studentId}), but receipt name strongly differs (name score ${Math.round(top.nameScore * 100)}%).`;
          return {
            enteredKind: 'aadhaar',
            storedRollNo: maskedRoll,
            enteredDigits: digits,
            enteredMasked: maskedRoll,
            enteredValueEnc,
            enteredValueHmac,
            verhoeffValid,
            matchedStudentId: '',
            matched: false,
            resolvedCourse: feeCourseNorm,
            resolvedBatch: feeBatchNorm,
            reviewNeeded: true,
            reviewStatus: 'conflict',
            matchMethod: 'aadhaar_name_conflict',
            aadhaarDistance: 0,
            nameScore: top.nameScore,
            fatherScore: top.fatherScore,
            courseBatchMatch: top.courseBatchMatch,
            conflictReason,
            candidates: suggestions,
          };
        }

        if (top.nameScore >= exactThreshold && courseBatchOk) {
          return {
            enteredKind: 'aadhaar',
            storedRollNo: maskedRoll,
            enteredDigits: digits,
            enteredMasked: maskedRoll,
            enteredValueEnc,
            enteredValueHmac,
            verhoeffValid,
            matchedStudentId: top.studentId,
            matched: true,
            resolvedCourse: top.course,
            resolvedBatch: top.batch,
            reviewNeeded: true,
            reviewStatus: 'auto_linked',
            matchMethod:
              matchedType === 'aadhaar_variant' ? 'aadhaar_variant_exact' : 'aadhaar_exact',
            aadhaarDistance: 0,
            nameScore: top.nameScore,
            fatherScore: top.fatherScore,
            courseBatchMatch: top.courseBatchMatch,
            conflictReason: '',
            candidates: suggestions,
          };
        }

        // Intermediate name score or course/batch mismatch -> Review
        return {
          enteredKind: 'aadhaar',
          storedRollNo: maskedRoll,
          enteredDigits: digits,
          enteredMasked: maskedRoll,
          enteredValueEnc,
          enteredValueHmac,
          verhoeffValid,
          matchedStudentId: '',
          matched: false,
          resolvedCourse: feeCourseNorm,
          resolvedBatch: feeBatchNorm,
          reviewNeeded: true,
          reviewStatus: 'pending_review',
          matchMethod: 'aadhaar_exact_needs_review',
          aadhaarDistance: 0,
          nameScore: top.nameScore,
          fatherScore: top.fatherScore,
          courseBatchMatch: top.courseBatchMatch,
          conflictReason:
            top.courseBatchMatch === false
              ? 'Exact Aadhaar match, but course/batch differs or is incomplete.'
              : `Name similarity ${Math.round(top.nameScore * 100)}% is below auto-link threshold (${Math.round(exactThreshold * 100)}%).`,
          candidates: suggestions,
        };
      }

      // Multiple candidates on exact Aadhaar -> never auto-link
      return {
        enteredKind: 'aadhaar',
        storedRollNo: maskedRoll,
        enteredDigits: digits,
        enteredMasked: maskedRoll,
        enteredValueEnc,
        enteredValueHmac,
        verhoeffValid,
        matchedStudentId: '',
        matched: false,
        resolvedCourse: feeCourseNorm,
        resolvedBatch: feeBatchNorm,
        reviewNeeded: true,
        reviewStatus: 'pending_review',
        matchMethod: 'aadhaar_multiple_candidates',
        aadhaarDistance: 0,
        nameScore: suggestions[0]?.nameScore ?? null,
        fatherScore: suggestions[0]?.fatherScore ?? null,
        courseBatchMatch: suggestions[0]?.courseBatchMatch ?? null,
        conflictReason: 'Multiple candidate students matched.',
        candidates: suggestions,
      };
    }
  }

  // 4. Single-digit Typo HMAC search (distance = 1)
  if (keyReady && digits.length >= 11 && digits.length <= 13) {
    if (typoCandidates.length === 0) {
      typoCandidates = generateSingleDigitAadhaarTypos(digits);
    }
    if (typoCandidates.length > 0) {
      const hashPairs: string[] = [];
      const hashVariantPairs: string[] = [];
      for (const cand of typoCandidates) {
        hashPairs.push(computeIdentifierLookupHash('aadhaar', cand));
        hashVariantPairs.push(computeIdentifierLookupHash('aadhaar_variant', cand));
      }

      const p1 = hashPairs.map(() => '?').join(', ');
      const p2 = hashVariantPairs.map(() => '?').join(', ');
      const typoRows = db
        .prepare(
          `SELECT DISTINCT i.student_id
           FROM identifiers i
           INNER JOIN students s ON s.id = i.student_id
           WHERE s.deleted = 0
             AND ((i.type = 'aadhaar' AND i.lookup_hash IN (${p1}))
               OR (i.type = 'aadhaar_variant' AND i.lookup_hash IN (${p2})))`,
        )
        .all(...hashPairs, ...hashVariantPairs) as unknown as Array<{ student_id: string }>;

      const uniqueStuIds = Array.from(new Set(typoRows.map((r) => r.student_id)));
      if (uniqueStuIds.length > 0) {
        const suggestions: FeeMatchCandidateSuggestion[] = [];
        for (const sid of uniqueStuIds) {
          const stu = getStuById(sid);
          if (!stu) continue;
          suggestions.push(
            buildSuggestion({
              student: stu,
              feeStudentName: params.studentName,
              feeFatherName: params.fatherName,
              feeCourse: params.course,
              feeBatch: params.batch,
              aadhaarDistance: 1,
              matchReason: '1-digit Aadhaar typo candidate (Verhoeff-valid)',
            }),
          );
        }
        suggestions.sort((a, b) => b.nameScore - a.nameScore);

        if (suggestions.length === 1) {
          const top = suggestions[0];
          const courseBatchOk = top.courseBatchMatch !== false;
          if (top.nameScore >= typoThreshold && courseBatchOk) {
            return {
              enteredKind: 'aadhaar',
              storedRollNo: maskedRoll,
              enteredDigits: digits,
              enteredMasked: maskedRoll,
              enteredValueEnc,
              enteredValueHmac,
              verhoeffValid,
              matchedStudentId: top.studentId,
              matched: true,
              resolvedCourse: top.course,
              resolvedBatch: top.batch,
              reviewNeeded: true,
              reviewStatus: 'auto_linked',
              matchMethod: 'aadhaar_typo_auto',
              aadhaarDistance: 1,
              nameScore: top.nameScore,
              fatherScore: top.fatherScore,
              courseBatchMatch: top.courseBatchMatch,
              conflictReason: '',
              candidates: suggestions,
            };
          }
        }

        // Typo candidates exist, but low nameScore, course/batch mismatch, or multiple candidates -> Review
        const top = suggestions[0];
        return {
          enteredKind: 'aadhaar',
          storedRollNo: maskedRoll,
          enteredDigits: digits,
          enteredMasked: maskedRoll,
          enteredValueEnc,
          enteredValueHmac,
          verhoeffValid,
          matchedStudentId: '',
          matched: false,
          resolvedCourse: feeCourseNorm,
          resolvedBatch: feeBatchNorm,
          reviewNeeded: true,
          reviewStatus: 'pending_review',
          matchMethod: 'aadhaar_typo_needs_review',
          aadhaarDistance: 1,
          nameScore: top?.nameScore ?? null,
          fatherScore: top?.fatherScore ?? null,
          courseBatchMatch: top?.courseBatchMatch ?? null,
          conflictReason:
            suggestions.length > 1
              ? `${suggestions.length} students matched 1-digit Aadhaar typo; manual review required.`
              : `1-digit Aadhaar typo matched "${top?.fullName}", but confirmation is required (${Math.round((top?.nameScore || 0) * 100)}%).`,
          candidates: suggestions.slice(0, 5),
        };
      }
    }
  }

  // 5. Name + Cohort suggestions ONLY (NEVER auto-link)
  const nameSuggestions: FeeMatchCandidateSuggestion[] = [];
  if (normalizePersonName(params.studentName)) {
    const stuById = getFullStuMap();
    const feeCourseKey = feeCourseNorm ? courseKeyOf(feeCourseNorm) : '';
    for (const stu of stuById.values()) {
      const stuCourseKey = courseKeyOf(normProgramme(stu.course, stu.regNo), stu.regNo);
      if (feeCourseKey && stuCourseKey && feeCourseKey !== stuCourseKey) continue;
      const suggestion = buildSuggestion({
        student: stu,
        feeStudentName: params.studentName,
        feeFatherName: params.fatherName,
        feeCourse: params.course,
        feeBatch: params.batch,
        aadhaarDistance: null,
        matchReason: isWalkin
          ? 'Name suggestion (Aadhaar did not match — manual review required)'
          : 'Name & cohort suggestion (Aadhaar did not match — manual review required)',
      });
      if (suggestion.nameScore >= NAME_ONLY_MIN_SCORE) {
        nameSuggestions.push(suggestion);
      }
    }
    const cbRank = (v: boolean | null) => (v === true ? 0 : v === null ? 1 : 2);
    nameSuggestions.sort((a, b) => {
      const ra = cbRank(a.courseBatchMatch);
      const rb = cbRank(b.courseBatchMatch);
      if (ra !== rb) return ra - rb;
      return b.nameScore - a.nameScore;
    });
  }

  const topSuggestions = nameSuggestions.slice(0, 5);
  return {
    enteredKind: 'aadhaar',
    storedRollNo: maskedRoll,
    enteredDigits: digits,
    enteredMasked: maskedRoll,
    enteredValueEnc,
    enteredValueHmac,
    verhoeffValid,
    matchedStudentId: '',
    matched: false,
    resolvedCourse: feeCourseNorm,
    resolvedBatch: feeBatchNorm,
    reviewNeeded: true,
    reviewStatus: topSuggestions.length > 0 ? 'pending_review' : 'unmatched',
    matchMethod: topSuggestions.length > 0 ? 'name_suggestion_only' : 'unmatched_aadhaar',
    aadhaarDistance: null,
    nameScore: topSuggestions[0]?.nameScore ?? null,
    fatherScore: topSuggestions[0]?.fatherScore ?? null,
    courseBatchMatch: topSuggestions[0]?.courseBatchMatch ?? null,
    conflictReason:
      verhoeffValid === false
        ? 'Entered Aadhaar failed UIDAI Verhoeff checksum and did not match any 1-digit typo.'
        : topSuggestions.length > 0
          ? 'No Aadhaar match found; candidate suggestions based on name similarity.'
          : 'No matching student found for this Aadhaar number.',
    candidates: topSuggestions,
  };
}

export function saveWalkinTypoVariantAlias(params: {
  studentId: string;
  enteredDigits: string;
  source?: string;
}): boolean {
  const digits = extractDigits(params.enteredDigits);
  if (!params.studentId || digits.length < 11 || !isAadhaarKeyConfigured()) {
    return false;
  }
  const stu = db
    .prepare('SELECT id, aadhaar_hmac FROM students WHERE id = ? AND deleted = 0 LIMIT 1')
    .get(params.studentId) as unknown as { id: string; aadhaar_hmac: string } | undefined;
  if (!stu) return false;
  const primaryHash = computeIdentifierLookupHash('aadhaar', digits);
  if (stu.aadhaar_hmac && stu.aadhaar_hmac === primaryHash) {
    return false;
  }
  const variantHash = computeIdentifierLookupHash('aadhaar_variant', digits);
  const nowIso = new Date().toISOString();
  db.prepare(`
    INSERT INTO identifiers (
      id, student_id, type, lookup_hash, value_enc, last4, source, created_at, is_primary
    ) VALUES (?, ?, 'aadhaar_variant', ?, ?, ?, ?, ?, 0)
    ON CONFLICT(type, lookup_hash) DO UPDATE SET
      student_id = excluded.student_id
  `).run(
    `id_${crypto.randomUUID()}`,
    stu.id,
    variantHash,
    encryptAadhaar(digits),
    digits.slice(-4),
    truncateStr(params.source || 'walkin_typo_auto', 40) || 'walkin_typo_auto',
    nowIso,
  );
  return true;
}

/* ─────────────────── Review Queue Persistence & Actions ─────────────────── */

export function upsertFeeMatchReviewForReceipt(params: {
  examFeeId: string;
  receiptId: string;
  receiptNo: string;
  receiptDate: string;
  feeHead: string;
  feeType: string;
  entryKind?: 'regular' | 'walkin';
  amount: number;
  studentName: string;
  fatherName: string;
  course: string;
  batch: string;
  resolution: RollResolutionResult;
}): void {
  const { resolution } = params;
  if (!resolution.reviewNeeded && resolution.enteredKind !== 'aadhaar') {
    // Clean up any stale review if an exact register_no resolved it cleanly
    return;
  }

  const existing = db
    .prepare('SELECT id, status, resolved_by FROM fee_match_reviews WHERE exam_fee_id = ?')
    .get(params.examFeeId) as unknown as { id: string; status: string; resolved_by: string } | undefined;

  const nowIso = new Date().toISOString();
  const id = existing?.id || `fmr_${crypto.randomUUID()}`;
  const entryKind = params.entryKind === 'walkin' ? 'walkin' : 'regular';

  // Respect manual confirmation/rejection unless receipt was unmatched before
  if (existing && (existing.status === 'confirmed' || existing.status === 'rejected')) {
    if (params.receiptId) {
      db.prepare('UPDATE fee_match_reviews SET receipt_id = ?, updated_at = ? WHERE id = ?').run(
        params.receiptId,
        nowIso,
        existing.id,
      );
    }
    return;
  }

  db.prepare(`
    INSERT INTO fee_match_reviews (
      id, exam_fee_id, receipt_id, receipt_no, receipt_date, fee_head, fee_type, entry_kind, amount,
      entered_kind, entered_masked, entered_value_enc, entered_value_hmac, verhoeff_valid,
      student_name, father_name, course, batch, status, matched_student_id, match_method,
      aadhaar_distance, name_score, father_score, course_batch_match, conflict_reason,
      candidates_json, resolved_by, resolved_at, resolution_note, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '', '', '', ?, ?)
    ON CONFLICT(exam_fee_id) DO UPDATE SET
      receipt_id = excluded.receipt_id,
      receipt_no = excluded.receipt_no,
      receipt_date = excluded.receipt_date,
      fee_head = excluded.fee_head,
      fee_type = excluded.fee_type,
      entry_kind = excluded.entry_kind,
      amount = excluded.amount,
      entered_kind = excluded.entered_kind,
      entered_masked = excluded.entered_masked,
      entered_value_enc = CASE WHEN excluded.entered_value_enc != '' THEN excluded.entered_value_enc ELSE fee_match_reviews.entered_value_enc END,
      entered_value_hmac = CASE WHEN excluded.entered_value_hmac != '' THEN excluded.entered_value_hmac ELSE fee_match_reviews.entered_value_hmac END,
      verhoeff_valid = excluded.verhoeff_valid,
      student_name = excluded.student_name,
      father_name = excluded.father_name,
      course = excluded.course,
      batch = excluded.batch,
      status = excluded.status,
      matched_student_id = excluded.matched_student_id,
      match_method = excluded.match_method,
      aadhaar_distance = excluded.aadhaar_distance,
      name_score = excluded.name_score,
      father_score = excluded.father_score,
      course_batch_match = excluded.course_batch_match,
      conflict_reason = excluded.conflict_reason,
      candidates_json = excluded.candidates_json,
      updated_at = excluded.updated_at
  `).run(
    id,
    params.examFeeId,
    params.receiptId,
    params.receiptNo,
    params.receiptDate,
    params.feeHead,
    params.feeType,
    entryKind,
    params.amount,
    resolution.enteredKind,
    resolution.enteredMasked,
    resolution.enteredValueEnc,
    resolution.enteredValueHmac,
    resolution.verhoeffValid === null ? null : resolution.verhoeffValid ? 1 : 0,
    params.studentName,
    params.fatherName,
    resolution.resolvedCourse || params.course,
    resolution.resolvedBatch || params.batch,
    resolution.reviewStatus,
    resolution.matchedStudentId,
    resolution.matchMethod,
    resolution.aadhaarDistance,
    resolution.nameScore,
    resolution.fatherScore,
    resolution.courseBatchMatch === null ? null : resolution.courseBatchMatch ? 1 : 0,
    redactAadhaarInString(resolution.conflictReason),
    JSON.stringify(resolution.candidates),
    nowIso,
    nowIso,
  );
}

function mapReviewRow(
  r: Record<string, unknown>,
  stuById: Map<string, ActiveCandidateMeta>,
): FeeMatchReviewRecord {
  const candidates = safeJsonParse<FeeMatchCandidateSuggestion[]>(
    String(r.candidates_json || '[]'),
    [],
  );
  const matchedStu = r.matched_student_id ? stuById.get(String(r.matched_student_id)) : undefined;
  return {
    id: String(r.id),
    examFeeId: String(r.exam_fee_id),
    receiptId: String(r.receipt_id || ''),
    receiptNo: String(r.receipt_no || ''),
    receiptDate: String(r.receipt_date || ''),
    feeHead: String(r.fee_head || ''),
    feeType: String(r.fee_type || ''),
    entryKind: String(r.entry_kind || '') === 'walkin' ? 'walkin' : 'regular',
    amount: Number(r.amount) || 0,
    enteredKind: (String(r.entered_kind || 'unknown') as FeeMatchReviewRecord['enteredKind']),
    enteredMasked: redactAadhaarInString(r.entered_masked || ''),
    verhoeffValid:
      r.verhoeff_valid === null || r.verhoeff_valid === undefined
        ? null
        : Number(r.verhoeff_valid) === 1,
    studentName: String(r.student_name || ''),
    fatherName: String(r.father_name || ''),
    course: String(r.course || ''),
    batch: String(r.batch || ''),
    status: String(r.status || 'pending_review') as FeeMatchReviewStatus,
    matchedStudentId: String(r.matched_student_id || ''),
    matchedStudentName: matchedStu?.fullName || undefined,
    matchedStudentRegNo: matchedStu?.regNo || undefined,
    matchedStudentAdmissionNo: matchedStu?.admissionNo || undefined,
    matchMethod: String(r.match_method || ''),
    aadhaarDistance:
      r.aadhaar_distance === null || r.aadhaar_distance === undefined
        ? null
        : Number(r.aadhaar_distance),
    nameScore:
      r.name_score === null || r.name_score === undefined ? null : Number(r.name_score),
    fatherScore:
      r.father_score === null || r.father_score === undefined ? null : Number(r.father_score),
    courseBatchMatch:
      r.course_batch_match === null || r.course_batch_match === undefined
        ? null
        : Number(r.course_batch_match) === 1,
    conflictReason: redactAadhaarInString(r.conflict_reason || ''),
    candidates,
    resolvedBy: String(r.resolved_by || ''),
    resolvedAt: String(r.resolved_at || ''),
    resolutionNote: redactAadhaarInString(r.resolution_note || ''),
    createdAt: String(r.created_at || ''),
    updatedAt: String(r.updated_at || ''),
  };
}

export function listFeeMatchReviews(statusFilter?: string): {
  items: FeeMatchReviewRecord[];
  counts: Record<string, number>;
} {
  const stuById = loadActiveStudentMetaMap();
  const rows = db
    .prepare(
      `SELECT fmr.*
       FROM fee_match_reviews fmr
       INNER JOIN exam_fees ef ON ef.id = fmr.exam_fee_id
       WHERE ef.deleted_at IS NULL
       ORDER BY
         CASE fmr.status
           WHEN 'conflict' THEN 0
           WHEN 'pending_review' THEN 1
           WHEN 'unmatched' THEN 2
           WHEN 'auto_linked' THEN 3
           WHEN 'confirmed' THEN 4
           ELSE 5
         END ASC,
         fmr.updated_at DESC`,
    )
    .all() as unknown as Array<Record<string, unknown>>;

  const counts: Record<string, number> = {
    all: rows.length,
    conflict: 0,
    pending_review: 0,
    unmatched: 0,
    auto_linked: 0,
    confirmed: 0,
    rejected: 0,
  };
  for (const r of rows) {
    const st = String(r.status || 'pending_review');
    counts[st] = (counts[st] || 0) + 1;
  }

  const cleanFilter = truncateStr(statusFilter, 32).toLowerCase();
  const filteredRows =
    cleanFilter && cleanFilter !== 'all'
      ? cleanFilter === 'needs_attention'
        ? rows.filter((r) => ['conflict', 'pending_review', 'unmatched'].includes(String(r.status)))
        : rows.filter((r) => String(r.status).toLowerCase() === cleanFilter)
      : rows;

  return {
    items: filteredRows.map((r) => mapReviewRow(r, stuById)),
    counts,
  };
}

export function confirmFeeMatchReview(params: {
  reviewId: string;
  studentId: string;
  note?: string;
  saveAadhaarVariant?: boolean;
  actor: { id: string | null; username: string; role: string };
  ipAddress?: string | null;
}): {
  review: FeeMatchReviewRecord;
  variantAdded: boolean;
  reconciledNotifications: number;
} {
  const reviewRow = db
    .prepare(
      `SELECT fmr.*, ef.fee_type AS ef_fee_type, ef.deleted_at AS ef_deleted_at
       FROM fee_match_reviews fmr
       INNER JOIN exam_fees ef ON ef.id = fmr.exam_fee_id
       WHERE fmr.id = ? OR fmr.exam_fee_id = ?
       LIMIT 1`,
    )
    .get(params.reviewId, params.reviewId) as unknown as
    | (Record<string, unknown> & { ef_fee_type: string; ef_deleted_at: string | null })
    | undefined;

  if (!reviewRow || reviewRow.ef_deleted_at) {
    throw new Error('NOT_FOUND: Fee match review or fee receipt not found.');
  }

  const stu = db
    .prepare(
      `SELECT id, reg_no, admission_no, aadhaar_hmac, aadhaar_last4, course, batch, data_json
       FROM students
       WHERE (id = ? OR reg_no = ?) AND deleted = 0
       LIMIT 1`,
    )
    .get(params.studentId, params.studentId) as unknown as ActiveStudentRow | undefined;

  if (!stu) {
    throw new Error('NOT_FOUND: Selected student not found.');
  }

  const parsedStu = safeJsonParse<Record<string, unknown>>(stu.data_json, {});
  const normCourse = normProgramme(stu.course, stu.reg_no || undefined);
  const normBatch = normalizeBatchLabel(stu.batch, normCourse, stu.reg_no || undefined);
  const nowIso = new Date().toISOString();
  const cleanNote = redactAadhaarInString(truncateStr(params.note || 'Confirmed by staff', 240));
  const examFeeId = String(reviewRow.exam_fee_id);
  const allowVariant = params.saveAadhaarVariant !== false;

  let variantAdded = false;
  let enteredDigits = '';
  const encVal = String(reviewRow.entered_value_enc || '');
  if (encVal && isAadhaarKeyConfigured()) {
    try {
      enteredDigits = extractDigits(decryptAadhaar(encVal));
    } catch {
      enteredDigits = '';
    }
  }

  let reconciledNotifications = 0;

  runInTransaction(() => {
    db.prepare(
      `UPDATE exam_fees
       SET matched_student_id = ?, matched = 1, course = ?, batch = ?, updated_at = ?
       WHERE id = ? AND deleted_at IS NULL`,
    ).run(stu.id, normCourse, normBatch, nowIso, examFeeId);

    // Save entered Aadhaar as aadhaar_variant alias when it differs from student's primary Aadhaar
    if (allowVariant && enteredDigits.length >= 11 && isAadhaarKeyConfigured()) {
      const primaryHash = computeIdentifierLookupHash('aadhaar', enteredDigits);
      const isAlreadyPrimary = Boolean(stu.aadhaar_hmac && stu.aadhaar_hmac === primaryHash);
      if (!isAlreadyPrimary) {
        const variantHash = computeIdentifierLookupHash('aadhaar_variant', enteredDigits);
        db.prepare(`
          INSERT INTO identifiers (
            id, student_id, type, lookup_hash, value_enc, last4, source, created_at, is_primary
          ) VALUES (?, ?, 'aadhaar_variant', ?, ?, ?, 'fee_review_confirm', ?, 0)
          ON CONFLICT(type, lookup_hash) DO UPDATE SET
            student_id = excluded.student_id
        `).run(
          `id_${crypto.randomUUID()}`,
          stu.id,
          variantHash,
          encryptAadhaar(enteredDigits),
          enteredDigits.slice(-4),
          nowIso,
        );
        variantAdded = true;
      }
    }

    const nameScore = scoreNamePair(reviewRow.student_name, parsedStu.fullName);
    const fatherScore = scoreFatherName(reviewRow.father_name, parsedStu.fatherName);
    const courseBatchMatch = evaluateCourseBatchMatch({
      feeCourse: reviewRow.course,
      feeBatch: reviewRow.batch,
      stuCourse: stu.course,
      stuBatch: stu.batch,
      stuRegNo: stu.reg_no || undefined,
    });

    db.prepare(
      `UPDATE fee_match_reviews
       SET status = 'confirmed',
           matched_student_id = ?,
           match_method = 'manual_confirmed',
           name_score = ?,
           father_score = ?,
           course_batch_match = ?,
           conflict_reason = '',
           resolved_by = ?,
           resolved_at = ?,
           resolution_note = ?,
           updated_at = ?
       WHERE id = ?`,
    ).run(
      stu.id,
      nameScore,
      fatherScore,
      courseBatchMatch === null ? null : courseBatchMatch ? 1 : 0,
      params.actor.username,
      nowIso,
      cleanNote,
      nowIso,
      String(reviewRow.id),
    );

    writeAuditLog({
      actorId: params.actor.id,
      actorUsername: params.actor.username,
      actorRole: params.actor.role,
      action: 'FEE_MATCH_CONFIRMED',
      target: String(reviewRow.receipt_no || examFeeId),
      details: `Confirmed fee receipt (${String(reviewRow.entered_masked || 'masked')}) -> ${String(parsedStu.fullName || stu.id)} (${stu.reg_no || stu.admission_no || stu.id})${variantAdded ? ' + saved aadhaar_variant alias' : ''}.`,
      reason: cleanNote,
      ipAddress: params.ipAddress ?? null,
    });

    reconciledNotifications =
      String(reviewRow.ef_fee_type || '').toLowerCase() === 'revaluation'
        ? reconcileRevaluationPaymentsForPush({
            feeIds: [examFeeId],
            matchedStudentIds: [stu.id],
            actorUsername: params.actor.username,
          })
        : reconcileOpenNotificationsForFeePush({
            feeIds: [examFeeId],
            matchedStudentIds: [stu.id],
            actorUsername: params.actor.username,
          });
    if (reconciledNotifications === 0) {
      refreshExamFeeClassifications([examFeeId]);
    }
  });

  const updated = db
    .prepare('SELECT * FROM fee_match_reviews WHERE id = ?')
    .get(String(reviewRow.id)) as unknown as Record<string, unknown>;
  const stuById = loadActiveStudentMetaMap();
  return {
    review: mapReviewRow(updated, stuById),
    variantAdded,
    reconciledNotifications,
  };
}

export function rejectFeeMatchReview(params: {
  reviewId: string;
  reason: string;
  actor: { id: string | null; username: string; role: string };
  ipAddress?: string | null;
}): { review: FeeMatchReviewRecord } {
  const cleanReason = redactAadhaarInString(truncateStr(params.reason || 'Rejected by staff', 240));
  const reviewRow = db
    .prepare('SELECT * FROM fee_match_reviews WHERE id = ? OR exam_fee_id = ? LIMIT 1')
    .get(params.reviewId, params.reviewId) as unknown as Record<string, unknown> | undefined;
  if (!reviewRow) {
    throw new Error('NOT_FOUND: Fee match review not found.');
  }
  const nowIso = new Date().toISOString();
  const examFeeId = String(reviewRow.exam_fee_id);
  const receiptLabel = String(reviewRow.receipt_no || examFeeId);

  const impactedExamPairs = db
    .prepare(
      `SELECT DISTINCT notification_id, student_id
       FROM exam_fee_allocations
       WHERE exam_fee_id = ? AND status = 'active'`,
    )
    .all(examFeeId) as unknown as Array<{ notification_id: string; student_id: string }>;

  const impactedRevalApps = db
    .prepare(
      `SELECT DISTINCT application_id, notification_id, student_id
       FROM revaluation_payment_allocations
       WHERE exam_fee_id = ? AND status = 'active'`,
    )
    .all(examFeeId) as unknown as Array<{
    application_id: string;
    notification_id: string;
    student_id: string;
  }>;

  let unlinkedCount = 0;

  runInTransaction(() => {
    db.prepare(
      `UPDATE exam_fees
       SET matched_student_id = '', matched = 0, classification = 'Unallocated', updated_at = ?
       WHERE id = ? AND deleted_at IS NULL`,
    ).run(nowIso, examFeeId);

    const unlinkReason = `Match rejected for receipt ${receiptLabel}: ${cleanReason}`.slice(0, 250);
    const r1 = db
      .prepare(
        `UPDATE exam_fee_allocations
         SET status = 'unlinked',
             unlink_reason = ?,
             unlinked_by = ?,
             unlinked_at = ?,
             updated_at = ?
         WHERE exam_fee_id = ? AND status = 'active'`,
      )
      .run(unlinkReason, params.actor.username, nowIso, nowIso, examFeeId);

    const r2 = db
      .prepare(
        `UPDATE revaluation_payment_allocations
         SET status = 'unlinked',
             unlink_reason = ?,
             unlinked_by = ?,
             unlinked_at = ?,
             updated_at = ?
         WHERE exam_fee_id = ? AND status = 'active'`,
      )
      .run(unlinkReason, params.actor.username, nowIso, nowIso, examFeeId);

    unlinkedCount = (Number(r1.changes) || 0) + (Number(r2.changes) || 0);

    for (const pair of impactedExamPairs) {
      const ackInfo = db
        .prepare(
          `UPDATE exam_acknowledgements
           SET status = 'Voided',
               voided_by = ?,
               voided_at = ?,
               void_reason = ?
           WHERE notification_id = ? AND student_id = ? AND status = 'Issued'`,
        )
        .run(params.actor.username, nowIso, unlinkReason, pair.notification_id, pair.student_id);
      if (Number(ackInfo.changes) > 0) {
        db.prepare(
          `UPDATE exam_registrations
           SET voided_at = ?,
               voided_by = ?,
               void_reason = ?,
               acknowledgement_no = '',
               verification_token = '',
               updated_at = ?
           WHERE notification_id = ? AND student_id = ?`,
        ).run(
          nowIso,
          params.actor.username,
          unlinkReason,
          nowIso,
          pair.notification_id,
          pair.student_id,
        );
      }
    }

    for (const app of impactedRevalApps) {
      db.prepare(
        `UPDATE revaluation_acknowledgements
         SET status = 'Voided',
             voided_by = ?,
             voided_at = ?,
             void_reason = ?
         WHERE application_id = ? AND status = 'Issued'`,
      ).run(params.actor.username, nowIso, unlinkReason, app.application_id);
    }

    db.prepare(
      `UPDATE fee_match_reviews
       SET status = 'rejected',
           matched_student_id = '',
           resolved_by = ?,
           resolved_at = ?,
           resolution_note = ?,
           updated_at = ?
       WHERE id = ?`,
    ).run(params.actor.username, nowIso, cleanReason, nowIso, String(reviewRow.id));

    writeAuditLog({
      actorId: params.actor.id,
      actorUsername: params.actor.username,
      actorRole: params.actor.role,
      action: 'FEE_MATCH_REJECTED',
      target: receiptLabel,
      details: `Rejected suggested match for receipt ${receiptLabel} (${String(reviewRow.entered_masked || '')})${unlinkedCount > 0 ? ` and unlinked ${unlinkedCount} allocation(s)` : ''}.`,
      reason: cleanReason,
      ipAddress: params.ipAddress ?? null,
    });
  });

  try {
    const stuByNotif = new Map<string, Set<string>>();
    for (const pair of impactedExamPairs) {
      const set = stuByNotif.get(pair.notification_id) || new Set<string>();
      set.add(pair.student_id);
      stuByNotif.set(pair.notification_id, set);
    }
    for (const [nid, sids] of stuByNotif.entries()) {
      recalculateNotificationRegistrationsFromAllocations(nid, Array.from(sids), nowIso);
    }
    for (const app of impactedRevalApps) {
      recalculateRevaluationApplicationFromAllocations(app.application_id, nowIso);
    }
    refreshExamFeeClassifications([examFeeId]);
  } catch {
    // non-fatal
  }

  const updated = db
    .prepare('SELECT * FROM fee_match_reviews WHERE id = ?')
    .get(String(reviewRow.id)) as unknown as Record<string, unknown>;
  return { review: mapReviewRow(updated, loadActiveStudentMetaMap()) };
}

export function unlinkFeeMatch(params: {
  idOrReviewId: string;
  reason?: string;
  actor: { id: string | null; username: string; role: string };
  ipAddress?: string | null;
}): {
  examFeeId: string;
  unlinkedAllocationsCount: number;
  review: FeeMatchReviewRecord;
} {
  const cleanReason = redactAadhaarInString(
    truncateStr(params.reason || 'Unlinked match by staff for manual review', 240),
  );
  const feeRow = db
    .prepare(
      `SELECT ef.id, ef.receipt_id, ef.receipt_no, ef.receipt_date, ef.fee_head, ef.fee_type,
              ef.amount, ef.roll_no, ef.student_name, ef.father_name, ef.course, ef.batch,
              ef.matched_student_id, ef.matched, ef.deleted_at
       FROM exam_fees ef
       LEFT JOIN fee_match_reviews fmr ON fmr.exam_fee_id = ef.id
       WHERE ef.id = ? OR fmr.id = ?
       LIMIT 1`,
    )
    .get(params.idOrReviewId, params.idOrReviewId) as unknown as Record<string, unknown> | undefined;

  if (!feeRow || feeRow.deleted_at) {
    throw new Error('NOT_FOUND: Fee receipt not found.');
  }

  const examFeeId = String(feeRow.id);
  const prevStudentId = String(feeRow.matched_student_id || '');
  const nowIso = new Date().toISOString();

  const impactedExamPairs = db
    .prepare(
      `SELECT DISTINCT notification_id, student_id
       FROM exam_fee_allocations
       WHERE exam_fee_id = ? AND status = 'active'`,
    )
    .all(examFeeId) as unknown as Array<{ notification_id: string; student_id: string }>;

  const impactedRevalApps = db
    .prepare(
      `SELECT DISTINCT application_id
       FROM revaluation_payment_allocations
       WHERE exam_fee_id = ? AND status = 'active'`,
    )
    .all(examFeeId) as unknown as Array<{ application_id: string }>;

  let unlinkedAllocationsCount = 0;

  runInTransaction(() => {
    db.prepare(
      `UPDATE exam_fees
       SET matched_student_id = '', matched = 0, classification = 'Unallocated', updated_at = ?
       WHERE id = ?`,
    ).run(nowIso, examFeeId);

    const r1 = db
      .prepare(
        `UPDATE exam_fee_allocations
         SET status = 'unlinked', unlink_reason = ?, unlinked_by = ?, unlinked_at = ?, updated_at = ?
         WHERE exam_fee_id = ? AND status = 'active'`,
      )
      .run(cleanReason, params.actor.username, nowIso, nowIso, examFeeId);

    const r2 = db
      .prepare(
        `UPDATE revaluation_payment_allocations
         SET status = 'unlinked', unlink_reason = ?, unlinked_by = ?, unlinked_at = ?, updated_at = ?
         WHERE exam_fee_id = ? AND status = 'active'`,
      )
      .run(cleanReason, params.actor.username, nowIso, nowIso, examFeeId);

    unlinkedAllocationsCount = (Number(r1.changes) || 0) + (Number(r2.changes) || 0);

    const existingRev = db
      .prepare('SELECT id FROM fee_match_reviews WHERE exam_fee_id = ?')
      .get(examFeeId) as unknown as { id: string } | undefined;

    if (existingRev) {
      db.prepare(
        `UPDATE fee_match_reviews
         SET status = 'pending_review',
             matched_student_id = '',
             match_method = 'unlinked',
             conflict_reason = ?,
             resolved_by = ?,
             resolved_at = ?,
             resolution_note = ?,
             updated_at = ?
         WHERE id = ?`,
      ).run(
        `Unlinked from previous student (${cleanReason}).`,
        params.actor.username,
        nowIso,
        cleanReason,
        nowIso,
        existingRev.id,
      );
    } else {
      const masked = redactAadhaarInString(String(feeRow.roll_no || ''));
      const enteredKind = isMaskedAadhaarFormat(masked) || isRawTwelveDigitAadhaarCandidate(feeRow.roll_no)
        ? 'aadhaar'
        : 'register_no';
      db.prepare(`
        INSERT INTO fee_match_reviews (
          id, exam_fee_id, receipt_id, receipt_no, receipt_date, fee_head, fee_type, amount,
          entered_kind, entered_masked, entered_value_enc, entered_value_hmac, verhoeff_valid,
          student_name, father_name, course, batch, status, matched_student_id, match_method,
          aadhaar_distance, name_score, father_score, course_batch_match, conflict_reason,
          candidates_json, resolved_by, resolved_at, resolution_note, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '', '', NULL, ?, ?, ?, ?, 'pending_review', '', 'unlinked', NULL, NULL, NULL, NULL, ?, '[]', ?, ?, ?, ?, ?)
      `).run(
        `fmr_${crypto.randomUUID()}`,
        examFeeId,
        String(feeRow.receipt_id || ''),
        String(feeRow.receipt_no || ''),
        String(feeRow.receipt_date || ''),
        String(feeRow.fee_head || ''),
        String(feeRow.fee_type || ''),
        Number(feeRow.amount) || 0,
        enteredKind,
        masked,
        String(feeRow.student_name || ''),
        String(feeRow.father_name || ''),
        String(feeRow.course || ''),
        String(feeRow.batch || ''),
        `Unlinked from previous student (${cleanReason}).`,
        params.actor.username,
        nowIso,
        cleanReason,
        nowIso,
        nowIso,
      );
    }

    writeAuditLog({
      actorId: params.actor.id,
      actorUsername: params.actor.username,
      actorRole: params.actor.role,
      action: 'FEE_MATCH_UNLINKED',
      target: String(feeRow.receipt_no || examFeeId),
      details: `Unlinked fee receipt ${String(feeRow.receipt_no || examFeeId)} from student ${prevStudentId || 'unknown'} (${unlinkedAllocationsCount} allocation(s) unlinked).`,
      reason: cleanReason,
      ipAddress: params.ipAddress ?? null,
    });
  });

  // Recalculate impacted registrations & revaluation applications
  try {
    const stuByNotif = new Map<string, Set<string>>();
    for (const pair of impactedExamPairs) {
      const set = stuByNotif.get(pair.notification_id) || new Set<string>();
      set.add(pair.student_id);
      stuByNotif.set(pair.notification_id, set);
    }
    for (const [nid, sids] of stuByNotif.entries()) {
      recalculateNotificationRegistrationsFromAllocations(nid, Array.from(sids), nowIso);
    }
    for (const app of impactedRevalApps) {
      recalculateRevaluationApplicationFromAllocations(app.application_id, nowIso);
    }
    refreshExamFeeClassifications([examFeeId]);
  } catch {
    // non-fatal
  }

  const updated = db
    .prepare('SELECT * FROM fee_match_reviews WHERE exam_fee_id = ?')
    .get(examFeeId) as unknown as Record<string, unknown>;
  return {
    examFeeId,
    unlinkedAllocationsCount,
    review: mapReviewRow(updated, loadActiveStudentMetaMap()),
  };
}

export function createStudentFromFeeReview(params: {
  reviewId: string;
  admissionNo: string;
  fullName?: string;
  fatherName?: string;
  dob?: string;
  gender?: string;
  course?: string;
  batch?: string;
  mobile?: string;
  aadhaarConsentNote?: string;
  actor: { id: string | null; username: string; role: string };
  ipAddress?: string | null;
}): {
  student: Record<string, unknown>;
  review: FeeMatchReviewRecord;
  reconciledNotifications: number;
} {
  const reviewRow = db
    .prepare('SELECT * FROM fee_match_reviews WHERE id = ? OR exam_fee_id = ? LIMIT 1')
    .get(params.reviewId, params.reviewId) as unknown as Record<string, unknown> | undefined;
  if (!reviewRow) {
    throw new Error('NOT_FOUND: Fee match review not found.');
  }

  const admissionNo = truncateStr(params.admissionNo, 40);
  const fullName = truncateStr(params.fullName || reviewRow.student_name, 120);
  const fatherName = truncateStr(params.fatherName || reviewRow.father_name, 120);
  const course = normProgramme(String(params.course || reviewRow.course || 'LL.B. (3-Year)'));
  const batch = normalizeBatchLabel(String(params.batch || reviewRow.batch || ''), course);
  if (!admissionNo || !fullName) {
    throw new Error('BAD_REQUEST: Admission Number and Student Name are required.');
  }

  let rawAadhaar = '';
  const encVal = String(reviewRow.entered_value_enc || '');
  if (encVal && isAadhaarKeyConfigured()) {
    try {
      const dec = extractTwelveDigits(decryptAadhaar(encVal));
      if (dec && isValidVerhoeffAadhaar(dec)) {
        rawAadhaar = dec;
      }
    } catch {
      rawAadhaar = '';
    }
  }

  const studentId = `stu_${crypto.randomUUID()}`;
  const nowIso = new Date().toISOString();
  const totalSems = totalSemestersForCourse(course);

  const studentObj: Record<string, unknown> = {
    id: studentId,
    ownerId: params.actor.id || params.actor.username,
    regNo: '',
    regNoPending: true,
    admissionNo,
    fullName,
    fatherName,
    dob: truncateStr(params.dob, 32),
    gender: truncateStr(params.gender, 24),
    mobile: truncateStr(params.mobile, 24),
    course,
    batch,
    status: 'Provisional',
    cgpa: 0,
    percentage: 0,
    studentClass: '1st Year (Sem 1)',
    semestersEntered: 0,
    totalSemesters: totalSems,
    arrearsCount: 0,
    aadhaarMasked: rawAadhaar ? maskAadhaar(rawAadhaar) : '',
    aadhaarConsentNote: truncateStr(params.aadhaarConsentNote, 240),
    deleted: false,
  };

  runInTransaction(() => {
    db.prepare(
      `INSERT INTO students (
        id, reg_no, admission_no, aadhaar_enc, aadhaar_last4, aadhaar_hmac, aadhaar_consent_note,
        course, batch, status, deleted, data_json, owner_id, created_at, updated_at
      ) VALUES (?, NULL, ?, '', '', '', ?, ?, ?, 'Provisional', 0, ?, ?, ?, ?)`,
    ).run(
      studentId,
      admissionNo,
      truncateStr(params.aadhaarConsentNote, 240),
      course,
      batch,
      JSON.stringify(studentObj),
      params.actor.id || params.actor.username,
      nowIso,
      nowIso,
    );

    const synced = syncStudentIdentifiers({
      studentId,
      regNo: '',
      admissionNo,
      rawAadhaar: rawAadhaar || undefined,
      aadhaarConsentNote: params.aadhaarConsentNote,
      source: 'fee_review_create',
    });

    if (synced.aadhaarMasked) {
      studentObj.aadhaarMasked = synced.aadhaarMasked;
      db.prepare('UPDATE students SET data_json = ? WHERE id = ?').run(
        JSON.stringify(studentObj),
        studentId,
      );
    }

    writeAuditLog({
      actorId: params.actor.id,
      actorUsername: params.actor.username,
      actorRole: params.actor.role,
      action: 'STUDENT_CREATED_FROM_FEE_REVIEW',
      target: admissionNo,
      details: `Created pending-regNo student ${fullName} (${admissionNo}, ${course} · ${batch}) from fee review ${String(reviewRow.receipt_no || reviewRow.id)}.`,
      ipAddress: params.ipAddress ?? null,
    });
  });

  const confirmed = confirmFeeMatchReview({
    reviewId: String(reviewRow.id),
    studentId,
    note: `Created student ${admissionNo} from review queue and confirmed receipt`,
    saveAadhaarVariant: !rawAadhaar,
    actor: params.actor,
    ipAddress: params.ipAddress,
  });

  return {
    student: studentObj,
    review: confirmed.review,
    reconciledNotifications: confirmed.reconciledNotifications,
  };
}

export function reconcileWaitingAadhaarFeeReviews(params: {
  studentIds?: string[];
  actorUsername: string;
  ipAddress?: string | null;
  autoLinkNameThreshold?: number;
  walkinExactNameThreshold?: number;
  walkinConflictNameThreshold?: number;
  walkinTypoNameThreshold?: number;
}): { linkedCount: number; updatedCount: number } {
  const openReviews = db
    .prepare(
      `SELECT fmr.*, ef.fee_type AS ef_fee_type, ef.matched AS ef_matched,
              ef.entry_kind AS ef_entry_kind, ef.roll_no AS ef_roll_no
       FROM fee_match_reviews fmr
       INNER JOIN exam_fees ef ON ef.id = fmr.exam_fee_id
       WHERE ef.deleted_at IS NULL
         AND ef.matched = 0
         AND fmr.entered_kind = 'aadhaar'
         AND fmr.status IN ('pending_review', 'unmatched', 'conflict')`,
    )
    .all() as unknown as Array<
    Record<string, unknown> & {
      ef_fee_type: string;
      ef_entry_kind?: string;
      ef_roll_no?: string;
    }
  >;

  // Also check waiting unmatched walk-in or Aadhaar rows in exam_fees that lack a review row
  const missingReviewRows = db
    .prepare(
      `SELECT ef.*
       FROM exam_fees ef
       LEFT JOIN fee_match_reviews fmr ON fmr.exam_fee_id = ef.id
       WHERE ef.deleted_at IS NULL
         AND ef.matched = 0
         AND fmr.id IS NULL
         AND (ef.entry_kind = 'walkin' OR ef.roll_no LIKE 'XXXX%')`,
    )
    .all() as unknown as Array<Record<string, unknown>>;

  if (openReviews.length === 0 && missingReviewRows.length === 0) {
    return { linkedCount: 0, updatedCount: 0 };
  }

  const stuById = loadActiveStudentMetaMap();
  const keyReady = isAadhaarKeyConfigured();
  const nowIso = new Date().toISOString();
  let linkedCount = 0;
  let updatedCount = 0;

  const examFeeIds: string[] = [];
  const examStuIds: string[] = [];
  const revalFeeIds: string[] = [];
  const revalStuIds: string[] = [];

  runInTransaction(() => {
    for (const r of openReviews) {
      let rawDigits = '';
      if (keyReady && r.entered_value_enc) {
        try {
          rawDigits = extractDigits(decryptAadhaar(String(r.entered_value_enc)));
        } catch {
          rawDigits = '';
        }
      }
      const entryKind: 'regular' | 'walkin' =
        String(r.ef_entry_kind || r.entry_kind || '') === 'walkin' ? 'walkin' : 'regular';
      const rollInput = rawDigits || String(r.entered_masked || '');
      const res = resolveIncomingRollNo({
        rollNo: entryKind === 'walkin' ? '' : rollInput,
        aadhaarNo: entryKind === 'walkin' ? rollInput : undefined,
        entryKind,
        studentName: String(r.student_name || ''),
        fatherName: String(r.father_name || ''),
        course: String(r.course || ''),
        batch: String(r.batch || ''),
        autoLinkNameThreshold: params.autoLinkNameThreshold,
        walkinExactNameThreshold: params.walkinExactNameThreshold,
        walkinConflictNameThreshold: params.walkinConflictNameThreshold,
        walkinTypoNameThreshold: params.walkinTypoNameThreshold,
        activeStudentsById: stuById,
      });

      if (res.matched && res.matchedStudentId) {
        const feeId = String(r.exam_fee_id);
        db.prepare(
          `UPDATE exam_fees
           SET matched_student_id = ?, matched = 1, course = ?, batch = ?, updated_at = ?
           WHERE id = ? AND deleted_at IS NULL AND matched = 0`,
        ).run(
          res.matchedStudentId,
          res.resolvedCourse || String(r.course || ''),
          res.resolvedBatch || String(r.batch || ''),
          nowIso,
          feeId,
        );

        db.prepare(
          `UPDATE fee_match_reviews
           SET status = ?,
               matched_student_id = ?,
               match_method = ?,
               aadhaar_distance = ?,
               name_score = ?,
               father_score = ?,
               course_batch_match = ?,
               conflict_reason = '',
               candidates_json = ?,
               updated_at = ?
           WHERE id = ?`,
        ).run(
          res.reviewStatus,
          res.matchedStudentId,
          res.matchMethod,
          res.aadhaarDistance,
          res.nameScore,
          res.fatherScore,
          res.courseBatchMatch === null ? null : res.courseBatchMatch ? 1 : 0,
          JSON.stringify(res.candidates),
          nowIso,
          String(r.id),
        );

        if (entryKind === 'walkin' && res.matchMethod === 'aadhaar_typo_auto' && rawDigits) {
          saveWalkinTypoVariantAlias({
            studentId: res.matchedStudentId,
            enteredDigits: rawDigits,
            source: 'walkin_typo_auto',
          });
        }

        linkedCount++;
        if (String(r.ef_fee_type || '').toLowerCase() === 'revaluation') {
          revalFeeIds.push(feeId);
          revalStuIds.push(res.matchedStudentId);
        } else {
          examFeeIds.push(feeId);
          examStuIds.push(res.matchedStudentId);
        }
      } else if (
        res.reviewStatus !== String(r.status) ||
        JSON.stringify(res.candidates) !== String(r.candidates_json || '[]')
      ) {
        db.prepare(
          `UPDATE fee_match_reviews
           SET status = ?,
               match_method = ?,
               aadhaar_distance = ?,
               name_score = ?,
               father_score = ?,
               course_batch_match = ?,
               conflict_reason = ?,
               candidates_json = ?,
               updated_at = ?
           WHERE id = ?`,
        ).run(
          res.reviewStatus,
          res.matchMethod,
          res.aadhaarDistance,
          res.nameScore,
          res.fatherScore,
          res.courseBatchMatch === null ? null : res.courseBatchMatch ? 1 : 0,
          redactAadhaarInString(res.conflictReason),
          JSON.stringify(res.candidates),
          nowIso,
          String(r.id),
        );
        updatedCount++;
      }
    }

    for (const ef of missingReviewRows) {
      const entryKind: 'regular' | 'walkin' =
        String(ef.entry_kind || '') === 'walkin' ? 'walkin' : 'regular';
      const res = resolveIncomingRollNo({
        rollNo: entryKind === 'walkin' ? '' : String(ef.roll_no || ''),
        aadhaarNo: entryKind === 'walkin' ? String(ef.roll_no || '') : undefined,
        entryKind,
        studentName: String(ef.student_name || ''),
        fatherName: String(ef.father_name || ''),
        course: String(ef.course || ''),
        batch: String(ef.batch || ''),
        autoLinkNameThreshold: params.autoLinkNameThreshold,
        walkinExactNameThreshold: params.walkinExactNameThreshold,
        walkinConflictNameThreshold: params.walkinConflictNameThreshold,
        walkinTypoNameThreshold: params.walkinTypoNameThreshold,
        activeStudentsById: stuById,
      });
      upsertFeeMatchReviewForReceipt({
        examFeeId: String(ef.id),
        receiptId: String(ef.receipt_id || ''),
        receiptNo: String(ef.receipt_no || ''),
        receiptDate: String(ef.receipt_date || ''),
        feeHead: String(ef.fee_head || ''),
        feeType: String(ef.fee_type || ''),
        entryKind,
        amount: Number(ef.amount) || 0,
        studentName: String(ef.student_name || ''),
        fatherName: String(ef.father_name || ''),
        course: String(ef.course || ''),
        batch: String(ef.batch || ''),
        resolution: res,
      });
      updatedCount++;
    }

    if (linkedCount > 0) {
      writeAuditLog({
        actorUsername: params.actorUsername || 'system',
        actorRole: 'system',
        action: 'WAITING_AADHAAR_FEES_AUTO_LINKED',
        target: `${linkedCount} receipt(s)`,
        details: `Automatically matched ${linkedCount} waiting Aadhaar/walk-in fee receipt(s) after student upload/save.`,
        ipAddress: params.ipAddress ?? null,
      });
    }

    if (examFeeIds.length > 0) {
      reconcileOpenNotificationsForFeePush({
        feeIds: examFeeIds,
        matchedStudentIds: examStuIds,
        actorUsername: params.actorUsername,
      });
    }
    if (revalFeeIds.length > 0) {
      reconcileRevaluationPaymentsForPush({
        feeIds: revalFeeIds,
        matchedStudentIds: revalStuIds,
        actorUsername: params.actorUsername,
      });
    }
  });

  return { linkedCount, updatedCount };
}

/* ─────────────────── Bulk First-Year Upload (No Register No) ─────────────────── */

export interface FirstYearRawInputRow {
  rowNumber?: number;
  admission_no?: unknown;
  admissionNo?: unknown;
  name?: unknown;
  fullName?: unknown;
  father_name?: unknown;
  fatherName?: unknown;
  dob?: unknown;
  gender?: unknown;
  aadhaar?: unknown;
  aadhaarNo?: unknown;
  aadhaarConsentNote?: unknown;
  course?: unknown;
  batch?: unknown;
  mobile?: unknown;
  email?: unknown;
  caste?: unknown;
  district?: unknown;
  state?: unknown;
  pinCode?: unknown;
  pin_code?: unknown;
  admissionCategory?: unknown;
}

function normalizeDobCmp(raw: unknown): string {
  const s = String(raw ?? '').trim();
  if (!s) return '';
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return s;
  const dmy = /^(\d{1,2})[-/.](\d{1,2})[-/.](\d{4})$/.exec(s);
  if (dmy) {
    return `${dmy[3]}-${dmy[2].padStart(2, '0')}-${dmy[1].padStart(2, '0')}`;
  }
  return s.toUpperCase();
}

export function previewFirstYearStudents(rawRows: FirstYearRawInputRow[]): FirstYearUploadPreviewResult {
  const keyReady = isAadhaarKeyConfigured();
  const activeStudents = db
    .prepare('SELECT id, reg_no, admission_no, aadhaar_hmac, data_json FROM students WHERE deleted = 0')
    .all() as unknown as Array<{
    id: string;
    reg_no: string | null;
    admission_no: string;
    aadhaar_hmac: string;
    data_json: string;
  }>;

  const existingAdmissionNos = new Map<string, string>();
  const existingAadhaarHmacs = new Map<string, string>();
  const existingNameDob = new Map<string, string>();

  for (const s of activeStudents) {
    const parsed = safeJsonParse<Record<string, unknown>>(s.data_json, {});
    const adm = normalizeIdentifierValue('admission_no', s.admission_no || parsed.admissionNo);
    if (adm) existingAdmissionNos.set(adm, s.id);
    if (s.aadhaar_hmac) existingAadhaarHmacs.set(s.aadhaar_hmac, s.id);
    const nKey = `${normalizePersonName(parsed.fullName)}|${normalizePersonName(parsed.fatherName)}|${normalizeDobCmp(parsed.dob)}`;
    if (nKey.replace(/\|/g, '')) existingNameDob.set(nKey, s.id);
  }

  // Also check identifiers table for aadhaar/admission_no
  const idRows = db
    .prepare(
      `SELECT i.type, i.lookup_hash, i.student_id
       FROM identifiers i
       INNER JOIN students s ON s.id = i.student_id
       WHERE s.deleted = 0 AND i.type IN ('aadhaar', 'admission_no')`,
    )
    .all() as unknown as Array<{ type: string; lookup_hash: string; student_id: string }>;
  for (const ir of idRows) {
    if (ir.type === 'aadhaar') existingAadhaarHmacs.set(ir.lookup_hash, ir.student_id);
  }

  const seenAdmissions = new Set<string>();
  const seenAadhaars = new Set<string>();
  const seenNameDob = new Set<string>();

  const rows: FirstYearUploadPreviewRow[] = [];
  let validCount = 0;
  let errorCount = 0;
  let duplicateCount = 0;

  rawRows.forEach((raw, idx) => {
    const rowNumber = Number(raw.rowNumber) || idx + 1;
    const admissionNo = truncateStr(raw.admission_no ?? raw.admissionNo, 40);
    const fullName = truncateStr(raw.name ?? raw.fullName, 120);
    const fatherName = truncateStr(raw.father_name ?? raw.fatherName, 120);
    const dob = truncateStr(raw.dob, 32);
    const gender = truncateStr(raw.gender, 24);
    const rawAadhaar = extractDigits(raw.aadhaar ?? raw.aadhaarNo ?? '');
    const rawCourse = truncateStr(raw.course, 60);
    const course = rawCourse ? normProgramme(rawCourse) : '';
    const batch = normalizeBatchLabel(truncateStr(raw.batch, 32), course || 'LL.B. (3-Year)');
    const mobile = truncateStr(raw.mobile, 24);
    const email = truncateStr(raw.email, 120);
    const caste = truncateStr(raw.caste, 32);
    const district = truncateStr(raw.district, 60);
    const state = truncateStr(raw.state, 60);
    const pinCode = truncateStr(raw.pinCode ?? raw.pin_code, 16);
    const admissionCategory = truncateStr(raw.admissionCategory, 60);
    const aadhaarConsentNote = truncateStr(raw.aadhaarConsentNote, 240);

    const errors: string[] = [];
    const warnings: string[] = [];

    if (!admissionNo) errors.push('Missing admission_no');
    if (!fullName) errors.push('Missing student name');
    if (!fatherName) errors.push('Missing father_name');
    if (!dob) errors.push('Missing dob');
    if (!gender) errors.push('Missing gender');
    if (!rawCourse) errors.push('Missing course');
    if (!batch) errors.push('Missing batch');

    let verhoeffValid: boolean | null = null;
    let aadhaarMasked = '';
    if (rawAadhaar) {
      aadhaarMasked = maskAadhaar(rawAadhaar);
      if (rawAadhaar.length !== 12 || !isValidVerhoeffAadhaar(rawAadhaar)) {
        verhoeffValid = false;
        errors.push('Invalid Aadhaar (must be 12 digits passing Verhoeff checksum)');
      } else {
        verhoeffValid = true;
        if (!keyReady) {
          warnings.push('AADHAAR_KEY is not set in .env; configure it before importing Aadhaar numbers.');
        }
      }
    }

    let duplicateOfStudentId: string | undefined;
    let duplicateReason = '';

    const normAdm = normalizeIdentifierValue('admission_no', admissionNo);
    if (normAdm) {
      if (existingAdmissionNos.has(normAdm)) {
        duplicateOfStudentId = existingAdmissionNos.get(normAdm);
        duplicateReason = `Duplicate admission_no (${admissionNo}) already exists in database`;
      } else if (seenAdmissions.has(normAdm)) {
        duplicateReason = `Duplicate admission_no (${admissionNo}) within uploaded file`;
      }
      seenAdmissions.add(normAdm);
    }

    if (!duplicateReason && rawAadhaar && verhoeffValid && keyReady) {
      const aHmac = computeIdentifierLookupHash('aadhaar', rawAadhaar);
      if (existingAadhaarHmacs.has(aHmac)) {
        duplicateOfStudentId = existingAadhaarHmacs.get(aHmac);
        duplicateReason = `Duplicate Aadhaar (${aadhaarMasked}) already exists in database`;
      } else if (seenAadhaars.has(aHmac)) {
        duplicateReason = `Duplicate Aadhaar (${aadhaarMasked}) within uploaded file`;
      }
      seenAadhaars.add(aHmac);
    }

    const nameDobKey = `${normalizePersonName(fullName)}|${normalizePersonName(fatherName)}|${normalizeDobCmp(dob)}`;
    if (!duplicateReason && fullName && fatherName && dob) {
      if (existingNameDob.has(nameDobKey)) {
        duplicateOfStudentId = existingNameDob.get(nameDobKey);
        duplicateReason = `Duplicate student (same Name + Father Name + DOB) already exists`;
      } else if (seenNameDob.has(nameDobKey)) {
        duplicateReason = `Duplicate student (same Name + Father Name + DOB) within uploaded file`;
      }
      seenNameDob.add(nameDobKey);
    }

    let status: FirstYearUploadPreviewRow['status'] = 'valid';
    if (errors.length > 0) {
      status = 'error';
      errorCount++;
    } else if (duplicateReason) {
      status = 'duplicate';
      duplicateCount++;
    } else {
      validCount++;
    }

    rows.push({
      rowNumber,
      admissionNo,
      fullName,
      fatherName,
      dob,
      gender,
      aadhaarMasked,
      verhoeffValid,
      course,
      batch,
      mobile,
      email,
      caste,
      district,
      state,
      pinCode,
      admissionCategory,
      aadhaarConsentNote,
      status,
      errors,
      warnings,
      duplicateOfStudentId,
      duplicateReason,
      _rawAadhaar: rawAadhaar || undefined,
    } as FirstYearUploadPreviewRow & { _rawAadhaar?: string });
  });

  return {
    totalRows: rows.length,
    validCount,
    errorCount,
    duplicateCount,
    aadhaarKeyConfigured: keyReady,
    rows,
  };
}

export function importFirstYearStudents(params: {
  rows: FirstYearRawInputRow[];
  fileName?: string;
  skipInvalidAndDuplicates?: boolean;
  actor: { id: string | null; username: string; role: string };
  ipAddress?: string | null;
  autoLinkNameThreshold?: number;
  walkinExactNameThreshold?: number;
  walkinConflictNameThreshold?: number;
  walkinTypoNameThreshold?: number;
}): {
  batchId: string;
  importedCount: number;
  skippedCount: number;
  autoLinkedFeesCount: number;
  students: Record<string, unknown>[];
} {
  const preview = previewFirstYearStudents(params.rows);
  if (preview.totalRows === 0) {
    throw new Error('BAD_REQUEST: No student rows provided.');
  }

  const anyAadhaar = preview.rows.some((r) => Boolean((r as { _rawAadhaar?: string })._rawAadhaar));
  if (anyAadhaar && !preview.aadhaarKeyConfigured) {
    throw new Error(
      'BAD_REQUEST: AADHAAR_KEY is not configured in .env. Set AADHAAR_KEY before importing rows containing Aadhaar numbers.',
    );
  }

  if (!params.skipInvalidAndDuplicates && (preview.errorCount > 0 || preview.duplicateCount > 0)) {
    throw new Error(
      `BAD_REQUEST: Fix ${preview.errorCount} validation error(s) and ${preview.duplicateCount} duplicate(s) before importing, or enable skip mode.`,
    );
  }

  const validRows = preview.rows.filter((r) => r.status === 'valid');
  if (validRows.length === 0) {
    throw new Error('BAD_REQUEST: No valid, non-duplicate student rows to import.');
  }

  const batchId = `fy_${crypto.randomUUID()}`;
  const nowIso = new Date().toISOString();
  const cleanFileName = truncateStr(params.fileName || 'first-year-upload.xlsx', 140);
  const importedStudents: Record<string, unknown>[] = [];
  const importedIds: string[] = [];

  let autoLinkedFeesCount = 0;

  runInTransaction(() => {
    const insStu = db.prepare(`
      INSERT INTO students (
        id, reg_no, admission_no, aadhaar_enc, aadhaar_last4, aadhaar_hmac, aadhaar_consent_note,
        course, batch, status, deleted, data_json, owner_id, created_at, updated_at
      ) VALUES (?, NULL, ?, ?, ?, ?, ?, ?, ?, 'Provisional', 0, ?, ?, ?, ?)
    `);

    for (const row of validRows) {
      const rawAadhaar = String((row as { _rawAadhaar?: string })._rawAadhaar || '');
      const stuId = `stu_${crypto.randomUUID()}`;
      const totalSems = totalSemestersForCourse(row.course);
      const stuObj: Record<string, unknown> = {
        id: stuId,
        ownerId: params.actor.id || params.actor.username,
        regNo: '',
        regNoPending: true,
        admissionNo: row.admissionNo,
        fullName: row.fullName,
        fatherName: row.fatherName,
        dob: row.dob,
        gender: row.gender,
        mobile: row.mobile || '',
        email: row.email || '',
        caste: row.caste || '',
        admissionCategory: row.admissionCategory || '',
        course: row.course,
        batch: row.batch,
        status: 'Provisional',
        cgpa: 0,
        percentage: 0,
        studentClass: '1st Year (Sem 1)',
        semestersEntered: 0,
        totalSemesters: totalSems,
        arrearsCount: 0,
        aadhaarMasked: row.aadhaarMasked || '',
        aadhaarConsentNote: row.aadhaarConsentNote || '',
        deleted: false,
      };

      insStu.run(
        stuId,
        row.admissionNo,
        '',
        '',
        '',
        row.aadhaarConsentNote || '',
        row.course,
        row.batch,
        JSON.stringify(stuObj),
        params.actor.id || params.actor.username,
        nowIso,
        nowIso,
      );

      const synced = syncStudentIdentifiers({
        studentId: stuId,
        regNo: '',
        admissionNo: row.admissionNo,
        rawAadhaar: rawAadhaar || undefined,
        aadhaarConsentNote: row.aadhaarConsentNote,
        source: `first_year_batch:${batchId}`,
      });

      if (synced.aadhaarMasked) {
        stuObj.aadhaarMasked = synced.aadhaarMasked;
        db.prepare('UPDATE students SET data_json = ? WHERE id = ?').run(
          JSON.stringify(stuObj),
          stuId,
        );
      }

      importedStudents.push(stuObj);
      importedIds.push(stuId);
    }

    db.prepare(`
      INSERT INTO first_year_upload_batches (
        id, file_name, imported_count, student_ids_json, created_by, created_at
      ) VALUES (?, ?, ?, ?, ?, ?)
    `).run(
      batchId,
      cleanFileName,
      importedIds.length,
      JSON.stringify(importedIds),
      params.actor.username,
      nowIso,
    );

    writeAuditLog({
      actorId: params.actor.id,
      actorUsername: params.actor.username,
      actorRole: params.actor.role,
      action: 'FIRST_YEAR_STUDENTS_IMPORTED',
      target: batchId,
      details: `Imported ${importedIds.length} first-year pending-regNo student(s) from ${cleanFileName} (skipped ${preview.errorCount + preview.duplicateCount}).`,
      ipAddress: params.ipAddress ?? null,
    });

    const res = reconcileWaitingAadhaarFeeReviews({
      studentIds: importedIds,
      actorUsername: params.actor.username,
      ipAddress: params.ipAddress,
      autoLinkNameThreshold: params.autoLinkNameThreshold,
      walkinExactNameThreshold: params.walkinExactNameThreshold,
      walkinConflictNameThreshold: params.walkinConflictNameThreshold,
      walkinTypoNameThreshold: params.walkinTypoNameThreshold,
    });
    autoLinkedFeesCount = res.linkedCount;

    ensureRegistrationsAndAllocateForStudents({
      studentIds: importedIds,
      actorUsername: params.actor.username,
    });
  });

  return {
    batchId,
    importedCount: importedIds.length,
    skippedCount: preview.errorCount + preview.duplicateCount,
    autoLinkedFeesCount,
    students: importedStudents,
  };
}

export function listFirstYearUploadBatches(): FirstYearUploadBatchRecord[] {
  const rows = db
    .prepare(
      `SELECT id, file_name, imported_count, student_ids_json, created_by, created_at,
              undone_at, undone_by, undo_reason
       FROM first_year_upload_batches
       ORDER BY created_at DESC
       LIMIT 30`,
    )
    .all() as unknown as Array<Record<string, unknown>>;

  return rows.map((r) => ({
    id: String(r.id),
    fileName: String(r.file_name || ''),
    importedCount: Number(r.imported_count) || 0,
    studentIds: safeJsonParse<string[]>(String(r.student_ids_json || '[]'), []),
    createdBy: String(r.created_by || ''),
    createdAt: String(r.created_at || ''),
    undoneAt: r.undone_at ? String(r.undone_at) : null,
    undoneBy: String(r.undone_by || ''),
    undoReason: String(r.undo_reason || ''),
  }));
}

export function undoFirstYearUploadBatch(params: {
  batchId: string;
  reason?: string;
  actor: { id: string | null; username: string; role: string };
  ipAddress?: string | null;
}): { ok: true; batchId: string; removedStudentsCount: number; unlinkedFeesCount: number } {
  const row = db
    .prepare('SELECT * FROM first_year_upload_batches WHERE id = ?')
    .get(params.batchId) as unknown as Record<string, unknown> | undefined;
  if (!row) {
    throw new Error('NOT_FOUND: Upload batch not found.');
  }
  if (row.undone_at) {
    throw new Error('CONFLICT: This first-year upload batch has already been undone.');
  }

  const studentIds = safeJsonParse<string[]>(String(row.student_ids_json || '[]'), []);
  const cleanReason = truncateStr(params.reason || 'First-year batch upload undone', 240);
  const nowIso = new Date().toISOString();

  // Safety check: block undo if any student already has issued acknowledgements or academic results
  if (studentIds.length > 0) {
    const placeholders = studentIds.map(() => '?').join(', ');
    const ackCheck = db
      .prepare(
        `SELECT COUNT(*) AS cnt FROM exam_acknowledgements
         WHERE student_id IN (${placeholders}) AND status = 'Issued'`,
      )
      .get(...studentIds) as unknown as { cnt: number };
    if (Number(ackCheck?.cnt || 0) > 0) {
      throw new Error(
        'CONFLICT: Cannot undo batch because one or more imported students already have Issued acknowledgements.',
      );
    }

    const resCheck = db
      .prepare(`SELECT COUNT(*) AS cnt FROM results WHERE student_id IN (${placeholders})`)
      .get(...studentIds) as unknown as { cnt: number };
    if (Number(resCheck?.cnt || 0) > 0) {
      throw new Error(
        'CONFLICT: Cannot undo batch because one or more imported students already have academic results.',
      );
    }
  }

  // First unlink any fee receipts matched to these students
  let unlinkedFeesCount = 0;
  if (studentIds.length > 0) {
    const placeholders = studentIds.map(() => '?').join(', ');
    const linkedFees = db
      .prepare(
        `SELECT id FROM exam_fees
         WHERE deleted_at IS NULL AND matched_student_id IN (${placeholders})`,
      )
      .all(...studentIds) as unknown as Array<{ id: string }>;

    for (const lf of linkedFees) {
      try {
        unlinkFeeMatch({
          idOrReviewId: lf.id,
          reason: `Batch undo (${params.batchId}): ${cleanReason}`,
          actor: params.actor,
          ipAddress: params.ipAddress,
        });
        unlinkedFeesCount++;
      } catch {
        // non-fatal
      }
    }
  }

  runInTransaction(() => {
    for (const sid of studentIds) {
      db.prepare('DELETE FROM identifiers WHERE student_id = ?').run(sid);
      db.prepare('DELETE FROM students WHERE id = ?').run(sid);
    }

    db.prepare(
      `UPDATE first_year_upload_batches
       SET undone_at = ?, undone_by = ?, undo_reason = ?
       WHERE id = ?`,
    ).run(nowIso, params.actor.username, cleanReason, params.batchId);

    writeAuditLog({
      actorId: params.actor.id,
      actorUsername: params.actor.username,
      actorRole: params.actor.role,
      action: 'FIRST_YEAR_BATCH_UNDONE',
      target: params.batchId,
      details: `Undid first-year upload batch ${params.batchId}: removed ${studentIds.length} student(s), unlinked ${unlinkedFeesCount} fee receipt(s).`,
      reason: cleanReason,
      ipAddress: params.ipAddress ?? null,
    });
  });

  return {
    ok: true,
    batchId: params.batchId,
    removedStudentsCount: studentIds.length,
    unlinkedFeesCount,
  };
}

/* ─────────────────── Bulk Register Number Mapping (Stage 2) ─────────────────── */

export interface RegNoMappingRawInputRow {
  rowNumber?: number;
  admission_no?: unknown;
  admissionNo?: unknown;
  aadhaar?: unknown;
  aadhaarNo?: unknown;
  aadhaar_no?: unknown;
  name?: unknown;
  fullName?: unknown;
  student_name?: unknown;
  father_name?: unknown;
  fatherName?: unknown;
  dob?: unknown;
  register_no?: unknown;
  registerNo?: unknown;
  regNo?: unknown;
  reg_no?: unknown;
}

export type RegNoMappingRawRow = RegNoMappingRawInputRow;

interface MappingStudentCandidate {
  id: string;
  regNo: string;
  admissionNo: string;
  fullName: string;
  fatherName: string;
  dob: string;
  course: string;
  batch: string;
  aadhaarLast4: string;
}

interface RegNoMappingBatchItemPayload {
  studentId: string;
  prevRegNo: string;
  newRegNo: string;
  admissionNo: string;
  fullName: string;
  course: string;
  batch: string;
}

interface RegNoMappingUnresolvedItemPayload {
  rowNumber: number;
  admissionNo: string;
  aadhaarMasked: string;
  fullName: string;
  registerNo: string;
  status: RegNoMappingStatus;
  reason: string;
}

function parseMappingBatchJson(rawJson: string): {
  applied: RegNoMappingBatchItemPayload[];
  unresolved: RegNoMappingUnresolvedItemPayload[];
} {
  const parsed = safeJsonParse<unknown>(rawJson, []);
  if (Array.isArray(parsed)) {
    return { applied: parsed as RegNoMappingBatchItemPayload[], unresolved: [] };
  }
  if (parsed && typeof parsed === 'object') {
    const obj = parsed as Record<string, unknown>;
    return {
      applied: Array.isArray(obj.applied) ? (obj.applied as RegNoMappingBatchItemPayload[]) : [],
      unresolved: Array.isArray(obj.unresolved)
        ? (obj.unresolved as RegNoMappingUnresolvedItemPayload[])
        : [],
    };
  }
  return { applied: [], unresolved: [] };
}

export function previewRegNoMappings(rawRows: RegNoMappingRawInputRow[]): RegNoMappingPreviewResult {
  const keyReady = isAadhaarKeyConfigured();
  const activeStudents = db
    .prepare(
      `SELECT id, reg_no, admission_no, aadhaar_last4, aadhaar_hmac, course, batch, data_json
       FROM students
       WHERE deleted = 0`,
    )
    .all() as unknown as Array<{
    id: string;
    reg_no: string | null;
    admission_no: string;
    aadhaar_last4: string;
    aadhaar_hmac: string;
    course: string;
    batch: string;
    data_json: string;
  }>;

  const byId = new Map<string, MappingStudentCandidate>();
  const byAdmissionNo = new Map<string, MappingStudentCandidate[]>();
  const byAadhaarHmac = new Map<string, MappingStudentCandidate[]>();
  const byNameFatherDob = new Map<string, MappingStudentCandidate[]>();
  const existingRegOwners = new Map<string, string>();

  const pushMap = (map: Map<string, MappingStudentCandidate[]>, key: string, cand: MappingStudentCandidate) => {
    if (!key) return;
    const list = map.get(key) || [];
    if (!list.some((x) => x.id === cand.id)) {
      list.push(cand);
      map.set(key, list);
    }
  };

  for (const s of activeStudents) {
    const parsed = safeJsonParse<Record<string, unknown>>(s.data_json, {});
    const regNo = cleanRollMatch(s.reg_no || parsed.regNo || '');
    const admissionNo = truncateStr(s.admission_no || parsed.admissionNo || '', 40);
    const fullName = truncateStr(parsed.fullName || '', 120);
    const fatherName = truncateStr(parsed.fatherName || '', 120);
    const dob = truncateStr(parsed.dob || '', 32);
    const course = normProgramme(String(s.course || parsed.course || ''), regNo || undefined);
    const batch = normalizeBatchLabel(
      String(s.batch || parsed.batch || ''),
      course,
      regNo || undefined,
    );
    const cand: MappingStudentCandidate = {
      id: s.id,
      regNo,
      admissionNo,
      fullName,
      fatherName,
      dob,
      course,
      batch,
      aadhaarLast4: String(s.aadhaar_last4 || '').trim(),
    };
    byId.set(s.id, cand);

    if (regNo) {
      existingRegOwners.set(regNo, s.id);
    }
    const admKey = normalizeIdentifierValue('admission_no', admissionNo);
    if (admKey) pushMap(byAdmissionNo, admKey, cand);
    if (s.aadhaar_hmac) pushMap(byAadhaarHmac, s.aadhaar_hmac, cand);

    const nfdKey = `${normalizePersonName(fullName)}|${normalizePersonName(fatherName)}|${normalizeDobCmp(dob)}`;
    if (normalizePersonName(fullName) && normalizePersonName(fatherName) && normalizeDobCmp(dob)) {
      pushMap(byNameFatherDob, nfdKey, cand);
    }
  }

  // Also include identifiers table (admission_no, register_no, aadhaar, aadhaar_variant)
  const idRows = db
    .prepare(
      `SELECT i.student_id, i.type, i.lookup_hash
       FROM identifiers i
       INNER JOIN students s ON s.id = i.student_id
       WHERE s.deleted = 0 AND i.type IN ('aadhaar', 'aadhaar_variant', 'register_no')`,
    )
    .all() as unknown as Array<{ student_id: string; type: string; lookup_hash: string }>;

  for (const ir of idRows) {
    const cand = byId.get(ir.student_id);
    if (!cand) continue;
    if (ir.type === 'aadhaar' || ir.type === 'aadhaar_variant') {
      pushMap(byAadhaarHmac, ir.lookup_hash, cand);
    }
  }

  const normalizedInputs = rawRows.map((raw, idx) => {
    const rowNumber = Number(raw.rowNumber) || idx + 1;
    const admissionNo = truncateStr(raw.admission_no ?? raw.admissionNo, 40);
    const rawAadhaar = extractDigits(raw.aadhaar ?? raw.aadhaarNo ?? raw.aadhaar_no ?? '');
    const fullName = truncateStr(raw.name ?? raw.fullName ?? raw.student_name, 120);
    const fatherName = truncateStr(raw.father_name ?? raw.fatherName, 120);
    const dob = truncateStr(raw.dob, 32);
    const registerNo = cleanRollMatch(
      raw.register_no ?? raw.registerNo ?? raw.regNo ?? raw.reg_no,
    );
    return { rowNumber, admissionNo, rawAadhaar, fullName, fatherName, dob, registerNo };
  });

  // Count intra-sheet occurrences of valid-looking register numbers to flag duplicates
  const sheetRegCounts = new Map<string, number>();
  for (const item of normalizedInputs) {
    if (item.registerNo) {
      sheetRegCounts.set(item.registerNo, (sheetRegCounts.get(item.registerNo) || 0) + 1);
    }
  }

  const rows: RegNoMappingPreviewRow[] = [];
  const counts: Record<RegNoMappingStatus, number> = {
    matched: 0,
    already_has_reg_no: 0,
    ambiguous: 0,
    not_found: 0,
    duplicate_reg_no: 0,
    invalid_format: 0,
  };

  for (const item of normalizedInputs) {
    const aadhaarMasked = item.rawAadhaar ? maskAadhaar(item.rawAadhaar) : '';
    const regFormatValid =
      Boolean(item.registerNo) &&
      looksLikeAknuRegisterNo(item.registerNo) &&
      decodeRegNo(item.registerNo).valid;

    // Locate candidate student(s): admission_no -> aadhaar -> name + father_name + dob
    let lookupMethod: 'admission_no' | 'aadhaar' | 'name_father_dob' | undefined = undefined;
    let matchedCandidates: MappingStudentCandidate[] = [];

    if (item.admissionNo) {
      const admKey = normalizeIdentifierValue('admission_no', item.admissionNo);
      const hits = byAdmissionNo.get(admKey) || [];
      if (hits.length > 0) {
        matchedCandidates = hits;
        lookupMethod = 'admission_no';
      }
    }

    if (matchedCandidates.length === 0 && item.rawAadhaar && item.rawAadhaar.length === 12 && isValidVerhoeffAadhaar(item.rawAadhaar) && keyReady) {
      const h1 = computeIdentifierLookupHash('aadhaar', item.rawAadhaar);
      const h2 = computeIdentifierLookupHash('aadhaar_variant', item.rawAadhaar);
      const merged = new Map<string, MappingStudentCandidate>();
      for (const c of byAadhaarHmac.get(h1) || []) merged.set(c.id, c);
      for (const c of byAadhaarHmac.get(h2) || []) merged.set(c.id, c);
      if (merged.size > 0) {
        matchedCandidates = Array.from(merged.values());
        lookupMethod = 'aadhaar';
      }
    }

    if (
      matchedCandidates.length === 0 &&
      normalizePersonName(item.fullName) &&
      normalizePersonName(item.fatherName) &&
      normalizeDobCmp(item.dob)
    ) {
      const nfdKey = `${normalizePersonName(item.fullName)}|${normalizePersonName(item.fatherName)}|${normalizeDobCmp(item.dob)}`;
      const hits = byNameFatherDob.get(nfdKey) || [];
      if (hits.length > 0) {
        matchedCandidates = hits;
        lookupMethod = 'name_father_dob';
      }
    }

    let status: RegNoMappingStatus;
    let reason = '';
    const primaryTarget = matchedCandidates.length === 1 ? matchedCandidates[0] : undefined;

    if (!regFormatValid) {
      status = 'invalid_format';
      reason = item.registerNo
        ? `Register number "${item.registerNo}" is not a valid AKNU register number.`
        : 'Missing register_no.';
    } else if (
      item.rawAadhaar &&
      !item.admissionNo &&
      !(normalizePersonName(item.fullName) && normalizePersonName(item.fatherName) && normalizeDobCmp(item.dob)) &&
      (item.rawAadhaar.length !== 12 || !isValidVerhoeffAadhaar(item.rawAadhaar))
    ) {
      status = 'invalid_format';
      reason = 'Lookup Aadhaar failed 12-digit UIDAI Verhoeff checksum.';
    } else if ((sheetRegCounts.get(item.registerNo) || 0) > 1) {
      status = 'duplicate_reg_no';
      reason = `Register number "${item.registerNo}" appears multiple times in the uploaded sheet.`;
    } else if (
      existingRegOwners.has(item.registerNo) &&
      (!primaryTarget || existingRegOwners.get(item.registerNo) !== primaryTarget.id)
    ) {
      status = 'duplicate_reg_no';
      reason = `Register number "${item.registerNo}" is already assigned to another active student.`;
    } else if (matchedCandidates.length > 1) {
      status = 'ambiguous';
      reason = `Lookup matched ${matchedCandidates.length} active students; refine using admission_no or Aadhaar.`;
    } else if (matchedCandidates.length === 0) {
      status = 'not_found';
      reason = 'No matching active student found by admission_no, Aadhaar, or Name + Father Name + DOB.';
    } else if (primaryTarget!.regNo) {
      status = 'already_has_reg_no';
      reason = `Student already has register number "${primaryTarget!.regNo}".`;
    } else {
      status = 'matched';
      reason = `Matched via ${lookupMethod === 'admission_no' ? 'Admission No' : lookupMethod === 'aadhaar' ? 'Aadhaar' : 'Name + Father + DOB'}.`;
    }

    counts[status]++;
    rows.push({
      rowNumber: item.rowNumber,
      status,
      reason,
      admissionNo: item.admissionNo || primaryTarget?.admissionNo || '',
      aadhaarMasked,
      fullName: item.fullName || primaryTarget?.fullName || '',
      fatherName: item.fatherName || primaryTarget?.fatherName || '',
      dob: item.dob || primaryTarget?.dob || '',
      registerNo: item.registerNo,
      matchedStudentId: primaryTarget?.id || '',
      matchedStudentName: primaryTarget?.fullName || '',
      existingRegNo: primaryTarget?.regNo || '',
      course: primaryTarget?.course || '',
      batch: primaryTarget?.batch || '',
      candidateCount: matchedCandidates.length,
    });
  }

  return {
    totalRows: rows.length,
    matchedCount: counts.matched,
    alreadyHasRegNoCount: counts.already_has_reg_no,
    ambiguousCount: counts.ambiguous,
    notFoundCount: counts.not_found,
    duplicateRegNoCount: counts.duplicate_reg_no,
    invalidFormatCount: counts.invalid_format,
    rows,
  };
}

export function applyRegNoMappings(params: {
  rows: RegNoMappingRawInputRow[];
  fileName?: string;
  actor: { id: string | null; username: string; role: string };
  ipAddress?: string | null;
  autoLinkNameThreshold?: number;
  walkinExactNameThreshold?: number;
  walkinConflictNameThreshold?: number;
  walkinTypoNameThreshold?: number;
}): {
  batchId: string;
  matchedCount: number;
  appliedCount: number;
  skippedCount: number;
  autoLinkedFeesCount: number;
  reconciledNotificationsCount: number;
  reconciledNotifications: number;
  preview: RegNoMappingPreviewResult;
} {
  const preview = previewRegNoMappings(params.rows);
  if (preview.totalRows === 0) {
    throw new Error('BAD_REQUEST: No mapping rows provided.');
  }

  const matchedRows = preview.rows.filter((r) => r.status === 'matched' && r.matchedStudentId);
  if (matchedRows.length === 0) {
    throw new Error(
      'BAD_REQUEST: No matched rows ready to map. Check duplicate, invalid, or already-mapped rows.',
    );
  }

  const batchId = `regmap_${crypto.randomUUID()}`;
  const nowIso = new Date().toISOString();
  const cleanFileName = truncateStr(params.fileName || 'reg-no-mapping.xlsx', 140);

  const appliedItems: RegNoMappingBatchItemPayload[] = [];
  const unresolvedItems: RegNoMappingUnresolvedItemPayload[] = preview.rows
    .filter((r) => r.status !== 'matched')
    .map((r) => ({
      rowNumber: r.rowNumber,
      admissionNo: r.admissionNo,
      aadhaarMasked: r.aadhaarMasked,
      fullName: r.fullName,
      registerNo: r.registerNo,
      status: r.status,
      reason: r.reason,
    }));

  let autoLinkedFeesCount = 0;
  let reconciledNotifications = 0;

  runInTransaction(() => {
    for (const row of matchedRows) {
      const stu = db
        .prepare(
          `SELECT id, reg_no, admission_no, course, batch, data_json
           FROM students
           WHERE id = ? AND deleted = 0
           LIMIT 1`,
        )
        .get(row.matchedStudentId!) as unknown as
        | {
            id: string;
            reg_no: string | null;
            admission_no: string;
            course: string;
            batch: string;
            data_json: string;
          }
        | undefined;

      if (!stu) {
        throw new Error(`CONFLICT: Student ${row.matchedStudentId} is no longer active.`);
      }
      if (stu.reg_no && String(stu.reg_no).trim()) {
        throw new Error(
          `CONFLICT: Student "${row.matchedStudentName || stu.id}" already has register number "${stu.reg_no}".`,
        );
      }

      const parsed = safeJsonParse<Record<string, unknown>>(stu.data_json, {});
      const decoded = decodeRegNo(row.registerNo);
      const nextCourse = stu.course || decoded.courseDisplay || '';
      const nextBatch = stu.batch || decoded.batchLabel || '';

      parsed.regNo = row.registerNo;
      parsed.regNoPending = false;
      if (nextCourse) parsed.course = nextCourse;
      if (nextBatch) parsed.batch = nextBatch;

      syncStudentIdentifiers({
        studentId: stu.id,
        regNo: row.registerNo,
        admissionNo: stu.admission_no || String(parsed.admissionNo || ''),
        source: `reg_no_mapping:${batchId}`,
      });

      db.prepare(
        `UPDATE students
         SET reg_no = ?, course = ?, batch = ?, data_json = ?, updated_at = ?
         WHERE id = ?`,
      ).run(row.registerNo, nextCourse, nextBatch, JSON.stringify(parsed), nowIso, stu.id);

      db.prepare(
        `UPDATE exam_registrations
         SET roll_no = ?, updated_at = ?
         WHERE student_id = ? AND (roll_no IS NULL OR roll_no = '' OR roll_no LIKE 'XXXX%')`,
      ).run(row.registerNo, nowIso, stu.id);

      appliedItems.push({
        studentId: stu.id,
        prevRegNo: '',
        newRegNo: row.registerNo,
        admissionNo: stu.admission_no || '',
        fullName: String(parsed.fullName || row.matchedStudentName || ''),
        course: nextCourse,
        batch: nextBatch,
      });
    }

    db.prepare(`
      INSERT INTO reg_no_mapping_batches (
        id, file_name, matched_count, items_json, created_by, created_at
      ) VALUES (?, ?, ?, ?, ?, ?)
    `).run(
      batchId,
      cleanFileName,
      appliedItems.length,
      JSON.stringify({ applied: appliedItems, unresolved: unresolvedItems }),
      params.actor.username,
      nowIso,
    );

    writeAuditLog({
      actorId: params.actor.id,
      actorUsername: params.actor.username,
      actorRole: params.actor.role,
      action: 'REG_NO_BULK_MAPPED',
      target: batchId,
      details: `Mapped university register numbers for ${appliedItems.length} student(s) from ${cleanFileName} (${unresolvedItems.length} unresolved/skipped).`,
      ipAddress: params.ipAddress ?? null,
    });

    // Re-link any waiting exam_fees whose roll_no already carries one of these new regNos
    const newRegSet = new Set(appliedItems.map((i) => cleanRollMatch(i.newRegNo)));
    const waitingRollFees = db
      .prepare(
        `SELECT id, roll_no, fee_type
         FROM exam_fees
         WHERE deleted_at IS NULL AND matched = 0 AND roll_no != '' AND roll_no NOT LIKE 'XXXX%'`,
      )
      .all() as unknown as Array<{ id: string; roll_no: string; fee_type: string }>;

    const matchedExamIds: string[] = [];
    const matchedExamStus: string[] = [];
    const matchedRevalIds: string[] = [];
    const matchedRevalStus: string[] = [];

    for (const wf of waitingRollFees) {
      const rKey = cleanRollMatch(wf.roll_no);
      if (!newRegSet.has(rKey)) continue;
      const appItem = appliedItems.find((i) => cleanRollMatch(i.newRegNo) === rKey);
      if (!appItem) continue;
      db.prepare(
        `UPDATE exam_fees
         SET matched_student_id = ?, matched = 1, course = ?, batch = ?, updated_at = ?
         WHERE id = ? AND deleted_at IS NULL AND matched = 0`,
      ).run(appItem.studentId, appItem.course, appItem.batch, nowIso, wf.id);
      autoLinkedFeesCount++;
      if (wf.fee_type === 'Revaluation') {
        matchedRevalIds.push(wf.id);
        matchedRevalStus.push(appItem.studentId);
      } else {
        matchedExamIds.push(wf.id);
        matchedExamStus.push(appItem.studentId);
      }
    }

    if (matchedExamIds.length > 0) {
      reconciledNotifications += reconcileOpenNotificationsForFeePush({
        feeIds: matchedExamIds,
        matchedStudentIds: matchedExamStus,
        actorUsername: params.actor.username,
      });
    }
    if (matchedRevalIds.length > 0) {
      reconciledNotifications += reconcileRevaluationPaymentsForPush({
        feeIds: matchedRevalIds,
        matchedStudentIds: matchedRevalStus,
        actorUsername: params.actor.username,
      });
    }

    const mappedStudentIds = appliedItems.map((i) => i.studentId);
    const resWait = reconcileWaitingAadhaarFeeReviews({
      studentIds: mappedStudentIds,
      actorUsername: params.actor.username,
      ipAddress: params.ipAddress,
      autoLinkNameThreshold: params.autoLinkNameThreshold,
      walkinExactNameThreshold: params.walkinExactNameThreshold,
      walkinConflictNameThreshold: params.walkinConflictNameThreshold,
      walkinTypoNameThreshold: params.walkinTypoNameThreshold,
    });
    autoLinkedFeesCount += resWait.linkedCount;

    if (mappedStudentIds.length > 0) {
      reconciledNotifications = Math.max(
        reconciledNotifications,
        ensureRegistrationsAndAllocateForStudents({
          studentIds: mappedStudentIds,
          actorUsername: params.actor.username,
        }),
      );
    }

    reconciledNotifications = Math.max(
      reconciledNotifications,
      reconcileAllOpenNotificationsForExamFees(params.actor.username),
    );
  });

  return {
    batchId,
    matchedCount: appliedItems.length,
    appliedCount: appliedItems.length,
    skippedCount: unresolvedItems.length,
    autoLinkedFeesCount,
    reconciledNotificationsCount: reconciledNotifications,
    reconciledNotifications,
    preview,
  };
}

export function listRegNoMappingBatches(): RegNoMappingBatchRecord[] {
  const rows = db
    .prepare(
      `SELECT id, file_name, matched_count, items_json, created_by, created_at,
              undone_at, undone_by, undo_reason
       FROM reg_no_mapping_batches
       ORDER BY created_at DESC
       LIMIT 30`,
    )
    .all() as unknown as Array<Record<string, unknown>>;

  return rows.map((r) => {
    const parsed = parseMappingBatchJson(String(r.items_json || '[]'));
    return {
      id: String(r.id),
      fileName: String(r.file_name || ''),
      matchedCount: Number(r.matched_count) || parsed.applied.length,
      createdBy: String(r.created_by || ''),
      createdAt: String(r.created_at || ''),
      undoneAt: r.undone_at ? String(r.undone_at) : null,
      undoneBy: String(r.undone_by || ''),
      undoReason: String(r.undo_reason || ''),
    };
  });
}

export function undoRegNoMappingBatch(params: {
  batchId: string;
  reason?: string;
  actor: { id: string | null; username: string; role: string };
  ipAddress?: string | null;
}): { ok: true; batchId: string; revertedStudentsCount: number; revertedCount: number } {
  const row = db
    .prepare('SELECT * FROM reg_no_mapping_batches WHERE id = ?')
    .get(params.batchId) as unknown as Record<string, unknown> | undefined;
  if (!row) {
    throw new Error('NOT_FOUND: Register-number mapping batch not found.');
  }
  if (row.undone_at) {
    throw new Error('CONFLICT: This register-number mapping batch has already been undone.');
  }

  const parsed = parseMappingBatchJson(String(row.items_json || '[]'));
  const cleanReason = truncateStr(params.reason || 'Register-number mapping batch undone', 240);
  const nowIso = new Date().toISOString();

  // Safety check: block undo if any mapped student already has an active Issued acknowledgement carrying the mapped regNo
  for (const item of parsed.applied) {
    const ack = db
      .prepare(
        `SELECT acknowledgement_no FROM exam_acknowledgements
         WHERE student_id = ? AND status = 'Issued' AND roll_no = ?
         LIMIT 1`,
      )
      .get(item.studentId, item.newRegNo) as unknown as { acknowledgement_no: string } | undefined;
    if (ack) {
      throw new Error(
        `CONFLICT: Cannot undo batch because acknowledgement ${ack.acknowledgement_no} already uses mapped register number ${item.newRegNo}. Void that acknowledgement first.`,
      );
    }
  }

  runInTransaction(() => {
    for (const item of parsed.applied) {
      const stu = db
        .prepare('SELECT admission_no, data_json FROM students WHERE id = ?')
        .get(item.studentId) as unknown as { admission_no: string; data_json: string } | undefined;
      if (!stu) continue;

      const data = safeJsonParse<Record<string, unknown>>(stu.data_json, {});
      data.regNo = item.prevRegNo || '';
      data.regNoPending = !item.prevRegNo;

      syncStudentIdentifiers({
        studentId: item.studentId,
        regNo: item.prevRegNo || '',
        admissionNo: stu.admission_no || item.admissionNo,
        source: 'reg_no_mapping_undo',
      });

      db.prepare(
        `UPDATE students
         SET reg_no = ?, data_json = ?, updated_at = ?
         WHERE id = ?`,
      ).run(item.prevRegNo ? item.prevRegNo : null, JSON.stringify(data), nowIso, item.studentId);

      db.prepare(
        `UPDATE exam_registrations
         SET roll_no = ?, updated_at = ?
         WHERE student_id = ? AND roll_no = ?`,
      ).run(item.prevRegNo || '', nowIso, item.studentId, item.newRegNo);
    }

    db.prepare(
      `UPDATE reg_no_mapping_batches
       SET undone_at = ?, undone_by = ?, undo_reason = ?
       WHERE id = ?`,
    ).run(nowIso, params.actor.username, cleanReason, params.batchId);

    writeAuditLog({
      actorId: params.actor.id,
      actorUsername: params.actor.username,
      actorRole: params.actor.role,
      action: 'REG_NO_MAPPING_UNDONE',
      target: params.batchId,
      details: `Undid register-number mapping batch ${params.batchId}: reverted ${parsed.applied.length} student(s) back to pending.`,
      reason: cleanReason,
      ipAddress: params.ipAddress ?? null,
    });
  });

  try {
    reconcileAllOpenNotificationsForExamFees(params.actor.username);
  } catch {
    // non-fatal
  }

  return {
    ok: true,
    batchId: params.batchId,
    revertedStudentsCount: parsed.applied.length,
    revertedCount: parsed.applied.length,
  };
}

/* ─────────────────── Fee Counter Correction Report (Stage 2) ─────────────────── */

export function listFeeCounterCorrections(): FeeCounterCorrectionItem[] {
  const rows = db
    .prepare(
      `SELECT ef.id AS exam_fee_id, ef.receipt_id, ef.receipt_no, ef.receipt_date,
              ef.fee_head, ef.fee_type, ef.entry_kind, ef.amount, ef.counter,
              ef.roll_no AS ef_roll_no, ef.student_name AS entered_name,
              s.id AS student_id, s.reg_no AS stu_reg_no, s.admission_no AS stu_adm_no,
              s.aadhaar_last4 AS stu_aadhaar_last4, s.aadhaar_hmac AS stu_aadhaar_hmac,
              s.data_json AS stu_data_json,
              fmr.id AS review_id, fmr.entered_kind, fmr.entered_masked, fmr.entered_value_hmac,
              fmr.match_method, fmr.aadhaar_distance, fmr.name_score,
              fmr.resolved_by, fmr.resolved_at, fmr.updated_at AS review_updated_at
       FROM exam_fees ef
       INNER JOIN students s ON s.id = ef.matched_student_id AND s.deleted = 0
       LEFT JOIN fee_match_reviews fmr ON fmr.exam_fee_id = ef.id
       WHERE ef.deleted_at IS NULL AND ef.matched = 1 AND ef.matched_student_id != ''
       ORDER BY ef.receipt_date DESC, ef.updated_at DESC`,
    )
    .all() as unknown as Array<Record<string, unknown>>;

  const items: FeeCounterCorrectionItem[] = [];
  for (const r of rows) {
    const stuData = safeJsonParse<Record<string, unknown>>(String(r.stu_data_json || '{}'), {});
    const stuFullName = String(stuData.fullName || '').trim();
    const enteredName = String(r.entered_name || '').trim();

    const method = String(r.match_method || '');
    const dist = r.aadhaar_distance !== null && r.aadhaar_distance !== undefined ? Number(r.aadhaar_distance) : null;
    const enteredHmac = String(r.entered_value_hmac || '');
    const stuHmac = String(r.stu_aadhaar_hmac || '');
    const enteredKind = String(r.entered_kind || '');

    const aadhaarDiffered =
      enteredKind === 'aadhaar' &&
      (method === 'aadhaar_typo_auto' ||
        method === 'aadhaar_variant_exact' ||
        (dist !== null && dist >= 1) ||
        (Boolean(enteredHmac) && Boolean(stuHmac) && enteredHmac !== stuHmac) ||
        (Boolean(enteredHmac) && !stuHmac));

    const nameDiffered =
      Boolean(enteredName) &&
      Boolean(stuFullName) &&
      normalizePersonName(enteredName) !== normalizePersonName(stuFullName);

    if (!aadhaarDiffered && !nameDiffered) continue;

    const correctionType: FeeCounterCorrectionItem['correctionType'] =
      aadhaarDiffered && nameDiffered
        ? 'both_differ'
        : aadhaarDiffered
          ? 'aadhaar_differs'
          : 'name_differs';

    const enteredAadhaarMasked = redactAadhaarInString(
      String(r.entered_masked || (enteredKind === 'aadhaar' ? r.ef_roll_no : '') || ''),
    );
    const stuLast4 = String(r.stu_aadhaar_last4 || '').trim();
    const recordAadhaarMasked = stuLast4 ? `XXXX XXXX ${stuLast4}` : '';

    items.push({
      examFeeId: String(r.exam_fee_id),
      reviewId: String(r.review_id || `ef_${String(r.exam_fee_id)}`),
      receiptNo: String(r.receipt_no || ''),
      receiptDate: String(r.receipt_date || ''),
      counter: String(r.counter || ''),
      feeHead: String(r.fee_head || ''),
      feeType: String(r.fee_type || ''),
      amount: Number(r.amount) || 0,
      entryKind: String(r.entry_kind || '') === 'walkin' ? 'walkin' : 'regular',
      studentId: String(r.student_id),
      studentRegNo: String(r.stu_reg_no || ''),
      studentAdmissionNo: String(r.stu_adm_no || ''),
      recordName: stuFullName,
      enteredName,
      nameScore:
        r.name_score !== null && r.name_score !== undefined
          ? Number(r.name_score)
          : scoreNamePair(enteredName, stuFullName),
      recordAadhaarMasked,
      enteredAadhaarMasked,
      aadhaarDistance: dist,
      matchMethod: method || 'register_no_exact',
      correctionType,
      resolvedBy: String(r.resolved_by || 'auto'),
      resolvedAt: String(r.resolved_at || r.review_updated_at || ''),
    });
  }

  return items;
}

/* ─────────────────── Needs Attention Feed (Stage 2) ─────────────────── */

export function getIdentityNeedsAttentionSummary(opts?: {
  pendingRegNoMaxDays?: number;
  unmatchedWalkinMaxDays?: number;
}): NeedsAttentionFeedPayload {
  const pendingRegNoMaxDays = Math.max(
    0,
    Math.min(365, Math.round(Number(opts?.pendingRegNoMaxDays ?? 30) || 0)),
  );
  const unmatchedWalkinMaxDays = Math.max(
    0,
    Math.min(365, Math.round(Number(opts?.unmatchedWalkinMaxDays ?? 3) || 0)),
  );
  const nowMs = Date.now();

  // 1. Pending reg_no students older than N days
  const pendingStuRows = db
    .prepare(
      `SELECT id, admission_no, aadhaar_last4, course, batch, status, created_at, data_json
       FROM students
       WHERE deleted = 0
         AND (reg_no IS NULL OR TRIM(reg_no) = '')
         AND status != 'Discontinued'
       ORDER BY created_at ASC`,
    )
    .all() as unknown as Array<{
    id: string;
    admission_no: string;
    aadhaar_last4: string;
    course: string;
    batch: string;
    status: string;
    created_at: string;
    data_json: string;
  }>;

  const pendingRegNoOverdue: NeedsAttentionFeedPayload['pendingRegNoOverdue'] = [];
  for (const s of pendingStuRows) {
    const parsed = safeJsonParse<Record<string, unknown>>(s.data_json, {});
    const createdMs = Date.parse(String(s.created_at || ''));
    const ageDaysExact = Number.isFinite(createdMs) ? (nowMs - createdMs) / 86400000 : 0;
    if (ageDaysExact > pendingRegNoMaxDays) {
      pendingRegNoOverdue.push({
        studentId: s.id,
        admissionNo: String(s.admission_no || parsed.admissionNo || ''),
        fullName: String(parsed.fullName || ''),
        course: normProgramme(String(s.course || parsed.course || '')),
        batch: normalizeBatchLabel(String(s.batch || parsed.batch || ''), s.course),
        createdAt: String(s.created_at || ''),
        daysPending: Math.floor(ageDaysExact),
      });
    }
  }

  // 2. Duplicate register_no among active students
  const dupRegRows = db
    .prepare(
      `SELECT id, reg_no, admission_no, course, batch, data_json
       FROM students
       WHERE deleted = 0 AND reg_no IS NOT NULL AND TRIM(reg_no) != ''`,
    )
    .all() as unknown as Array<{
    id: string;
    reg_no: string;
    admission_no: string;
    course: string;
    batch: string;
    data_json: string;
  }>;
  const regGroups = new Map<
    string,
    Array<{
      studentId: string;
      admissionNo: string;
      fullName: string;
      course: string;
      batch: string;
    }>
  >();
  for (const r of dupRegRows) {
    const normReg = cleanRollMatch(r.reg_no);
    if (!normReg) continue;
    const parsed = safeJsonParse<Record<string, unknown>>(r.data_json, {});
    const list = regGroups.get(normReg) || [];
    list.push({
      studentId: r.id,
      admissionNo: String(r.admission_no || parsed.admissionNo || ''),
      fullName: String(parsed.fullName || ''),
      course: normProgramme(String(r.course || ''), r.reg_no),
      batch: normalizeBatchLabel(String(r.batch || ''), r.course, r.reg_no),
    });
    regGroups.set(normReg, list);
  }
  const duplicateRegNos: NeedsAttentionFeedPayload['duplicateRegNos'] = [];
  for (const [regNo, stus] of regGroups.entries()) {
    if (stus.length > 1) {
      duplicateRegNos.push({ regNo, students: stus });
    }
  }

  // 3. Unresolved reg-no mapping conflicts (non-undone batches with unresolved rows)
  const batchRows = db
    .prepare(
      `SELECT id, file_name, items_json, created_at
       FROM reg_no_mapping_batches
       WHERE undone_at IS NULL
       ORDER BY created_at DESC
       LIMIT 20`,
    )
    .all() as unknown as Array<{ id: string; file_name: string; items_json: string; created_at: string }>;
  const mappingConflicts: NeedsAttentionFeedPayload['mappingConflicts'] = [];
  for (const b of batchRows) {
    const parsed = parseMappingBatchJson(String(b.items_json || '[]'));
    if (parsed.unresolved.length > 0) {
      mappingConflicts.push({
        batchId: b.id,
        fileName: b.file_name,
        createdAt: b.created_at,
        unresolvedCount: parsed.unresolved.length,
      });
    }
  }

  // 4. Aadhaar conflicts (fee_match_reviews.status = 'conflict')
  const conflictRows = db
    .prepare(
      `SELECT fmr.id AS review_id, fmr.exam_fee_id, fmr.receipt_no, fmr.receipt_date,
              fmr.amount, fmr.entered_masked, fmr.student_name, fmr.conflict_reason
       FROM fee_match_reviews fmr
       INNER JOIN exam_fees ef ON ef.id = fmr.exam_fee_id
       WHERE ef.deleted_at IS NULL AND fmr.status = 'conflict'
       ORDER BY fmr.updated_at DESC`,
    )
    .all() as unknown as Array<Record<string, unknown>>;
  const aadhaarConflicts: NeedsAttentionFeedPayload['aadhaarConflicts'] = conflictRows.map((r) => ({
    reviewId: String(r.review_id),
    examFeeId: String(r.exam_fee_id),
    receiptNo: String(r.receipt_no || ''),
    receiptDate: String(r.receipt_date || ''),
    amount: Number(r.amount) || 0,
    enteredMasked: redactAadhaarInString(String(r.entered_masked || '')),
    enteredName: String(r.student_name || ''),
    conflictReason: redactAadhaarInString(String(r.conflict_reason || 'Identity conflict awaiting review')),
  }));

  // 5. Invalid Aadhaar checksum with no candidate
  const badChecksumRows = db
    .prepare(
      `SELECT fmr.id AS review_id, fmr.exam_fee_id, fmr.receipt_no, fmr.receipt_date,
              fmr.amount, fmr.entered_masked, fmr.student_name
       FROM fee_match_reviews fmr
       INNER JOIN exam_fees ef ON ef.id = fmr.exam_fee_id
       WHERE ef.deleted_at IS NULL
         AND ef.matched = 0
         AND fmr.entered_kind = 'aadhaar'
         AND fmr.verhoeff_valid = 0
         AND (fmr.status = 'unmatched' OR fmr.candidates_json = '[]' OR fmr.candidates_json = '')
       ORDER BY fmr.updated_at DESC`,
    )
    .all() as unknown as Array<Record<string, unknown>>;
  const invalidChecksumNoCandidate: NeedsAttentionFeedPayload['invalidChecksumNoCandidate'] =
    badChecksumRows.map((r) => ({
      reviewId: String(r.review_id),
      examFeeId: String(r.exam_fee_id),
      receiptNo: String(r.receipt_no || ''),
      receiptDate: String(r.receipt_date || ''),
      amount: Number(r.amount) || 0,
      enteredMasked: redactAadhaarInString(String(r.entered_masked || '')),
      enteredName: String(r.student_name || ''),
    }));

  // 6. Unmatched walk-in receipts older than M days
  const walkinRows = db
    .prepare(
      `SELECT ef.id, ef.receipt_no, ef.receipt_date, ef.amount,
              ef.roll_no, ef.student_name, ef.created_at, fmr.id AS review_id
       FROM exam_fees ef
       LEFT JOIN fee_match_reviews fmr ON fmr.exam_fee_id = ef.id
       WHERE ef.deleted_at IS NULL
         AND ef.matched = 0
         AND ef.entry_kind = 'walkin'
       ORDER BY ef.receipt_date ASC, ef.created_at ASC`,
    )
    .all() as unknown as Array<Record<string, unknown>>;

  const unmatchedWalkinOverdue: NeedsAttentionFeedPayload['unmatchedWalkinOverdue'] = [];
  for (const w of walkinRows) {
    const rDate = String(w.receipt_date || '').trim();
    const refMs = /^\d{4}-\d{2}-\d{2}$/.test(rDate)
      ? Date.parse(`${rDate}T00:00:00Z`)
      : Date.parse(String(w.created_at || ''));
    const ageDaysExact = Number.isFinite(refMs) ? (nowMs - refMs) / 86400000 : 0;
    if (ageDaysExact > unmatchedWalkinMaxDays) {
      unmatchedWalkinOverdue.push({
        examFeeId: String(w.id),
        reviewId: String(w.review_id || ''),
        receiptNo: String(w.receipt_no || ''),
        receiptDate: rDate,
        amount: Number(w.amount) || 0,
        enteredMasked: redactAadhaarInString(String(w.roll_no || '')),
        enteredName: String(w.student_name || ''),
        daysOld: Math.floor(ageDaysExact),
      });
    }
  }

  // 7. Overpaid or unallocated receipts (matched in-window receipts not fully allocated, or partial surplus)
  const allocCheckRows = db
    .prepare(
      `SELECT ef.id, ef.receipt_no, ef.receipt_date, ef.matched_student_id, ef.matched,
              ef.roll_no, ef.student_name, ef.fee_head, ef.fee_type, ef.amount,
              ef.timing_classification, ef.classification, ef.classification_reason,
              s.reg_no AS stu_reg_no, s.data_json AS stu_data_json,
              COALESCE((
                SELECT SUM(efa.allocated_amount)
                FROM exam_fee_allocations efa
                INNER JOIN exam_notifications en ON en.id = efa.notification_id
                WHERE efa.exam_fee_id = ef.id AND efa.status = 'active' AND en.deleted_at IS NULL
              ), 0) +
              COALESCE((
                SELECT SUM(rpa.allocated_amount)
                FROM revaluation_payment_allocations rpa
                INNER JOIN exam_notifications en2 ON en2.id = rpa.notification_id
                WHERE rpa.exam_fee_id = ef.id AND rpa.status = 'active' AND en2.deleted_at IS NULL
              ), 0) AS allocated_total
       FROM exam_fees ef
       LEFT JOIN students s ON s.id = ef.matched_student_id AND s.deleted = 0
       WHERE ef.deleted_at IS NULL
         AND COALESCE(ef.classification, '') != 'Ignored'
       ORDER BY ef.receipt_date DESC, ef.created_at DESC`,
    )
    .all() as unknown as Array<Record<string, unknown>>;

  const overpaidOrUnallocatedReceipts: NeedsAttentionFeedPayload['overpaidOrUnallocatedReceipts'] = [];
  for (const row of allocCheckRows) {
    const amount = Math.max(0, Number(row.amount) || 0);
    const allocatedAmount = Math.max(0, Number((Number(row.allocated_total) || 0).toFixed(2)));
    const unallocatedAmount = Math.max(0, Number((amount - allocatedAmount).toFixed(2)));
    if (unallocatedAmount <= 0.009) continue;

    const timing = String(row.timing_classification || '');
    const cls = String(row.classification || '');
    const isMatched = Number(row.matched) === 1 && Boolean(String(row.matched_student_id || ''));
    const hasPartialSurplus = allocatedAmount > 0.009;
    const isInWindowMatchedUnallocated =
      isMatched && cls === 'Unallocated' && (timing === 'Live' || timing === 'Backfilled');
    if (!hasPartialSurplus && !isInWindowMatchedUnallocated) continue;

    const stuData = row.stu_data_json
      ? safeJsonParse<Record<string, unknown>>(String(row.stu_data_json), {})
      : {};
    const stuName = String(stuData.fullName || row.student_name || '');
    const displayRoll = redactAadhaarInString(String(row.stu_reg_no || row.roll_no || ''));
    const reason = hasPartialSurplus
      ? `Overpaid or unallocated receipt: ₹${allocatedAmount.toFixed(2)} allocated, ₹${unallocatedAmount.toFixed(2)} surplus left unallocated`
      : `Overpaid or unallocated receipt: ₹${unallocatedAmount.toFixed(2)} inside open payment window left unallocated`;

    overpaidOrUnallocatedReceipts.push({
      examFeeId: String(row.id),
      receiptNo: String(row.receipt_no || ''),
      receiptDate: String(row.receipt_date || ''),
      studentId: String(row.matched_student_id || ''),
      rollNo: displayRoll,
      studentName: stuName,
      feeHead: String(row.fee_head || ''),
      feeType: String(row.fee_type || ''),
      amount,
      allocatedAmount,
      unallocatedAmount,
      classification: hasPartialSurplus ? 'Overpaid' : cls || 'Unallocated',
      reason,
    });
  }

  const total =
    pendingRegNoOverdue.length +
    duplicateRegNos.length +
    mappingConflicts.length +
    aadhaarConflicts.length +
    invalidChecksumNoCandidate.length +
    unmatchedWalkinOverdue.length +
    overpaidOrUnallocatedReceipts.length;

  return {
    thresholds: {
      pendingRegNoMaxDays,
      unmatchedWalkinMaxDays,
    },
    counts: {
      pendingRegNoOverdue: pendingRegNoOverdue.length,
      duplicateRegNos: duplicateRegNos.length,
      mappingConflicts: mappingConflicts.length,
      aadhaarConflicts: aadhaarConflicts.length,
      invalidChecksumNoCandidate: invalidChecksumNoCandidate.length,
      unmatchedWalkinOverdue: unmatchedWalkinOverdue.length,
      overpaidOrUnallocatedReceipts: overpaidOrUnallocatedReceipts.length,
      total,
    },
    pendingRegNoOverdue,
    duplicateRegNos,
    mappingConflicts,
    aadhaarConflicts,
    invalidChecksumNoCandidate,
    unmatchedWalkinOverdue,
    overpaidOrUnallocatedReceipts,
  };
}

