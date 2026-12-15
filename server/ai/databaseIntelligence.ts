/**
 * Layer 6: Intelligent Dynamic Database Layer
 *
 * Inspects the live SQLite schema dynamically, maps natural-language attributes
 * and synonyms to verified SQL columns or `data_json` fields, normalizes values
 * against actual database domains, and builds strictly parameterized read-only
 * SELECT queries over allowlisted academic tables only.
 *
 * Security invariants:
 * - Constant allowlist of academic tables (NEVER users, sessions, password_hash).
 * - Strict identifier validation against live PRAGMA table_info & JSON key regex.
 * - Every filter literal is passed exclusively via `?` bind parameters.
 * - Strictly read-only SELECT execution.
 */

import { db } from '../db.ts';
import { bloodCanon, normProgramme } from '../../src/data/aknuCatalog.ts';
import type { FullDatabaseProfile, LoadedDatabaseDataset } from '../localAiAnalytics.ts';
import { discoverDatabaseSchema } from './schemaDiscovery.ts';
import type {
  AiKeyMetric,
  DiscoveredDatabaseSchema,
  DynamicFilterCondition,
  DynamicFilterOp,
  DynamicQuerySpec,
  DynamicTableName,
  StructuredTable,
  StudentRecordHit,
} from './types.ts';

const ALLOWED_TABLES = new Set<DynamicTableName>([
  'students',
  'results',
  'exam_schedules',
  'readmission_orders',
  'readmission_history',
  'sync_logs',
]);

const SAFE_IDENT_RE = /^[a-zA-Z_][a-zA-Z0-9_]*$/;

// Sensitive fields that are never exposed in generic projections unless explicitly allowed by RBAC
const BLOCKED_COLUMNS = new Set(['password_hash', 'token_hash', 'file_blob', 'data_json']);

export interface ResolvedFieldSpec {
  canonicalKey: string;
  label: string;
  sqlExpr: string;
  valueType: 'string' | 'number' | 'boolean';
  isJsonField: boolean;
  available: boolean;
  coveragePct: number;
  sampleValues: string[];
}

// Natural-language synonym aliases -> preferred canonical keys per table
const STUDENT_FIELD_ALIASES: Record<string, string> = {
  regno: 'regNo',
  reg_no: 'regNo',
  registernumber: 'regNo',
  register_no: 'regNo',
  rollno: 'regNo',
  rollnumber: 'regNo',
  hallticket: 'regNo',
  htno: 'regNo',
  name: 'fullName',
  fullname: 'fullName',
  full_name: 'fullName',
  studentname: 'fullName',
  course: 'course',
  programme: 'course',
  program: 'course',
  degree: 'course',
  batch: 'batch',
  cohort: 'batch',
  year: 'batch',
  academicyear: 'batch',
  gender: 'gender',
  sex: 'gender',
  blood: 'bloodGroup',
  bloodgroup: 'bloodGroup',
  blood_group: 'bloodGroup',
  bloodtype: 'bloodGroup',
  caste: 'caste',
  community: 'caste',
  category: 'caste',
  socialcategory: 'caste',
  subcaste: 'subCaste',
  specialcategory: 'specialCategory',
  quota: 'admissionCategory',
  admissioncategory: 'admissionCategory',
  admissionquota: 'admissionCategory',
  seatcategory: 'admissionCategory',
  scholarship: 'scholarship',
  jvd: 'scholarship',
  feereimbursement: 'scholarship',
  district: 'district',
  city: 'district',
  town: 'district',
  state: 'state',
  cgpa: 'cgpa',
  gpa: 'cgpa',
  percentage: 'percentage',
  percent: 'percentage',
  arrears: 'arrearsCount',
  arrearscount: 'arrearsCount',
  arrears_count: 'arrearsCount',
  backlogs: 'arrearsCount',
  backlog: 'arrearsCount',
  failedpapers: 'arrearsCount',
  status: 'status',
  studentclass: 'studentClass',
  division: 'studentClass',
  class: 'studentClass',
  mobile: 'mobile',
  phone: 'mobile',
  phonenumber: 'mobile',
  contact: 'mobile',
  email: 'email',
  dob: 'dob',
  dateofbirth: 'dob',
  birthday: 'dob',
  father: 'fatherName',
  fathername: 'fatherName',
  mother: 'motherName',
  mothername: 'motherName',
  aadhaar: 'aadhaarNumber',
  aadhar: 'aadhaarNumber',
  religion: 'religion',
  mothertongue: 'motherTongue',
  nationality: 'nationality',
  transferstatus: 'transferStatus',
  readmitted: 'breakOfStudyAvailed',
  breakofstudy: 'breakOfStudyAvailed',
  originalbatch: 'originalBatch',
  semester: 'currentSemester',
  currentsemester: 'currentSemester',
  pincode: 'pinCode',
  address: 'address',
};

const STUDENT_SQL_COLUMNS: Record<string, { col: string; type: 'string' | 'number' }> = {
  id: { col: 'id', type: 'string' },
  regNo: { col: 'reg_no', type: 'string' },
  course: { col: 'course', type: 'string' },
  batch: { col: 'batch', type: 'string' },
  status: { col: 'status', type: 'string' },
};

const RESULTS_SQL_COLUMNS: Record<string, { col: string; type: 'string' | 'number' }> = {
  id: { col: 'id', type: 'string' },
  studentId: { col: 'student_id', type: 'string' },
  regNo: { col: 'reg_no', type: 'string' },
  semester: { col: 'semester', type: 'number' },
  paperCode: { col: 'paper_code', type: 'string' },
  status: { col: 'status', type: 'string' },
};

const NUMERIC_JSON_FIELDS = new Set(['cgpa', 'arrearsCount', 'percentage', 'currentSemester', 'internalMarks', 'externalMarks', 'credits']);

function normFieldToken(s: string): string {
  return String(s || '')
    .toLowerCase()
    .replace(/[^a-z0-9]/g, '');
}

function prettyFieldLabel(key: string): string {
  const map: Record<string, string> = {
    regNo: 'Register No.',
    fullName: 'Student Name',
    course: 'Course',
    batch: 'Batch',
    gender: 'Gender',
    bloodGroup: 'Blood Group',
    caste: 'Caste',
    specialCategory: 'Special Category',
    admissionCategory: 'Admission Quota',
    scholarship: 'Scholarship',
    district: 'District',
    cgpa: 'CGPA',
    percentage: 'Percentage',
    arrearsCount: 'Arrears',
    studentClass: 'Class',
    status: 'Status',
    mobile: 'Mobile',
    email: 'Email',
    dob: 'DOB',
    fatherName: 'Father Name',
    motherName: 'Mother Name',
    transferStatus: 'Transfer Status',
    originalBatch: 'Original Batch',
  };
  if (map[key]) return map[key];
  return key
    .replace(/_/g, ' ')
    .replace(/([a-z])([A-Z])/g, '$1 $2')
    .replace(/^./, (c) => c.toUpperCase());
}

/**
 * Resolves any user/LLM field name dynamically against the live discovered schema.
 * Never invents columns — returns `available: false` when an attribute does not exist in DB.
 */
export function resolveDynamicField(
  table: DynamicTableName,
  rawField: string,
  schema: DiscoveredDatabaseSchema,
): ResolvedFieldSpec {
  const token = normFieldToken(rawField);
  const tableSchema = schema.tables.find((t) => t.table === table);

  if (table === 'students') {
    const mapped = STUDENT_FIELD_ALIASES[token] || rawField.trim();
    if (STUDENT_SQL_COLUMNS[mapped]) {
      const meta = STUDENT_SQL_COLUMNS[mapped];
      const jf = tableSchema?.jsonFields?.find((f) => f.key === mapped);
      return {
        canonicalKey: mapped,
        label: prettyFieldLabel(mapped),
        sqlExpr: meta.col,
        valueType: meta.type,
        isJsonField: false,
        available: true,
        coveragePct: jf?.coveragePct ?? 100,
        sampleValues: jf?.sampleValues || [],
      };
    }

    // Check live discovered data_json fields (exact or normalized token match)
    const jsonFields = tableSchema?.jsonFields || [];
    const matchedJson =
      jsonFields.find((f) => f.key === mapped) ||
      jsonFields.find((f) => normFieldToken(f.key) === normFieldToken(mapped)) ||
      jsonFields.find((f) => normFieldToken(f.key) === token);

    if (matchedJson && SAFE_IDENT_RE.test(matchedJson.key) && !BLOCKED_COLUMNS.has(matchedJson.key)) {
      return {
        canonicalKey: matchedJson.key,
        label: prettyFieldLabel(matchedJson.key),
        sqlExpr: `json_extract(data_json, '$.${matchedJson.key}')`,
        valueType: matchedJson.valueType === 'number' ? 'number' : matchedJson.valueType === 'boolean' ? 'boolean' : 'string',
        isJsonField: true,
        available: true,
        coveragePct: matchedJson.coveragePct,
        sampleValues: matchedJson.sampleValues,
      };
    }

    // Known student attribute in schema (always queryable even if 0 rows currently populate it,
    // e.g. "show students with missing blood groups" when all rows have blank bloodGroup)
    if (SAFE_IDENT_RE.test(mapped) && STUDENT_FIELD_ALIASES[token]) {
      return {
        canonicalKey: mapped,
        label: prettyFieldLabel(mapped),
        sqlExpr: `json_extract(data_json, '$.${mapped}')`,
        valueType: NUMERIC_JSON_FIELDS.has(mapped) ? 'number' : 'string',
        isJsonField: true,
        available: true,
        coveragePct: 0,
        sampleValues: [],
      };
    }

    return {
      canonicalKey: rawField.trim(),
      label: prettyFieldLabel(rawField.trim()),
      sqlExpr: '',
      valueType: 'string',
      isJsonField: true,
      available: false,
      coveragePct: 0,
      sampleValues: [],
    };
  }

  // Non-students tables: match SQLite PRAGMA columns or results data_json fields
  if (tableSchema) {
    const col = tableSchema.columns.find(
      (c) =>
        !BLOCKED_COLUMNS.has(c.name) &&
        (c.name === rawField.trim() || normFieldToken(c.name) === token),
    );
    if (col && SAFE_IDENT_RE.test(col.name)) {
      const isNum = /INT|REAL|NUM|FLOAT|DOUBLE/i.test(col.sqlType);
      return {
        canonicalKey: col.name,
        label: prettyFieldLabel(col.name),
        sqlExpr: col.name,
        valueType: isNum ? 'number' : 'string',
        isJsonField: false,
        available: true,
        coveragePct: 100,
        sampleValues: col.sampleValues || [],
      };
    }

    if (table === 'results') {
      if (RESULTS_SQL_COLUMNS[rawField.trim()]) {
        const meta = RESULTS_SQL_COLUMNS[rawField.trim()];
        return {
          canonicalKey: rawField.trim(),
          label: prettyFieldLabel(rawField.trim()),
          sqlExpr: meta.col,
          valueType: meta.type,
          isJsonField: false,
          available: true,
          coveragePct: 100,
          sampleValues: [],
        };
      }
      const jf = (tableSchema.jsonFields || []).find(
        (f) =>
          SAFE_IDENT_RE.test(f.key) &&
          !BLOCKED_COLUMNS.has(f.key) &&
          (f.key === rawField.trim() || normFieldToken(f.key) === token),
      );
      if (jf) {
        return {
          canonicalKey: jf.key,
          label: prettyFieldLabel(jf.key),
          sqlExpr: `json_extract(data_json, '$.${jf.key}')`,
          valueType: jf.valueType === 'number' ? 'number' : 'string',
          isJsonField: true,
          available: true,
          coveragePct: jf.coveragePct,
          sampleValues: jf.sampleValues,
        };
      }
    }
  }

  return {
    canonicalKey: rawField.trim(),
    label: prettyFieldLabel(rawField.trim()),
    sqlExpr: '',
    valueType: 'string',
    isJsonField: false,
    available: false,
    coveragePct: 0,
    sampleValues: [],
  };
}

/**
 * Normalizes a condition's value against actual live database conventions
 * (e.g., "AB positive" -> "AB+", "BA LLB" -> "B.A. LL.B. (5-Year)", "girls" -> "Female",
 * "2024" -> matching "2024–29" or starts_with "2024").
 */
export function normalizeConditionValue(
  cond: DynamicFilterCondition,
  resolved: ResolvedFieldSpec,
  profileOrDataset: FullDatabaseProfile | LoadedDatabaseDataset,
): DynamicFilterCondition {
  const profile: FullDatabaseProfile =
    'profile' in profileOrDataset ? profileOrDataset.profile : profileOrDataset;
  const key = resolved.canonicalKey;
  if (cond.op === 'is_null' || cond.op === 'is_not_null') {
    return { ...cond, field: key };
  }

  if (resolved.valueType === 'number' && typeof cond.value === 'string') {
    const num = Number(cond.value.replace(/[^0-9.-]/g, ''));
    if (Number.isFinite(num)) {
      return { ...cond, field: key, value: num };
    }
  }

  if (typeof cond.value !== 'string') {
    return { ...cond, field: key };
  }

  const rawVal = cond.value.trim();
  const low = rawVal.toLowerCase();

  if (key === 'bloodGroup') {
    const canon = bloodCanon(rawVal);
    if (canon) return { ...cond, field: key, op: 'eq', value: canon, label: `Blood Group = ${canon}` };
  }

  if (key === 'course') {
    if (/\b(b\.?\s*a|ballb|5[\s-]*y|five)\b/i.test(low)) {
      return { ...cond, field: key, op: 'eq', value: 'B.A. LL.B. (5-Year)', label: 'Course = B.A. LL.B. (5-Year)' };
    }
    if (/\b(ll\.?\s*b|llb|3[\s-]*y|three)\b/i.test(low)) {
      return { ...cond, field: key, op: 'eq', value: 'LL.B. (3-Year)', label: 'Course = LL.B. (3-Year)' };
    }
    const norm = normProgramme(rawVal);
    if (norm) return { ...cond, field: key, op: 'eq', value: norm, label: `Course = ${norm}` };
  }

  if (key === 'gender') {
    if (/^(f|female|girl|girls|woman|women|lady|ladies)$/i.test(low)) {
      return { ...cond, field: key, op: 'eq', value: 'Female', label: 'Gender = Female' };
    }
    if (/^(m|male|boy|boys|man|men)$/i.test(low)) {
      return { ...cond, field: key, op: 'eq', value: 'Male', label: 'Gender = Male' };
    }
  }

  if (key === 'scholarship') {
    if (/^(yes|y|true|eligible|availed|jvd|receiving)$/i.test(low)) {
      return { ...cond, field: key, op: 'eq', value: 'Yes', label: 'Scholarship = Yes' };
    }
    if (/^(no|n|false|none|not)$/i.test(low)) {
      return { ...cond, field: key, op: 'eq', value: 'No', label: 'Scholarship = No' };
    }
  }

  if (key === 'caste') {
    const matched = profile.castes.find((c) => c.toLowerCase() === low);
    if (matched) return { ...cond, field: key, op: 'eq', value: matched, label: `Caste = ${matched}` };
    const bcMatch = /^bc[\s-]*([a-e])$/i.exec(low);
    if (bcMatch) {
      const formatted = `BC-${bcMatch[1].toUpperCase()}`;
      return { ...cond, field: key, op: 'eq', value: formatted, label: `Caste = ${formatted}` };
    }
    if (/^(oc|sc|st|ebc|bc)$/i.test(low)) {
      const up = low.toUpperCase();
      return {
        ...cond,
        field: key,
        op: up === 'BC' ? 'starts_with' : 'eq',
        value: up,
        label: `Caste = ${up}`,
      };
    }
  }

  if (key === 'batch') {
    const yearOnly = /^(20\d{2})$/.exec(rawVal);
    if (yearOnly) {
      // Match all batches starting with that admission year (e.g., 2024–27 and/or 2024–29)
      const matching = profile.batches.filter((b) => b.startsWith(yearOnly[1]));
      if (matching.length === 1) {
        return { ...cond, field: key, op: 'eq', value: matching[0], label: `Batch = ${matching[0]}` };
      }
      return { ...cond, field: key, op: 'starts_with', value: yearOnly[1], label: `Batch starts with ${yearOnly[1]}` };
    }
    const dashNorm = rawVal.replace(/[-–—]/g, '–');
    const exact = profile.batches.find((b) => b.replace(/[-–—]/g, '–') === dashNorm);
    if (exact) {
      return { ...cond, field: key, op: 'eq', value: exact, label: `Batch = ${exact}` };
    }
  }

  if (key === 'district') {
    const matched = profile.districts.find((d) => d.toLowerCase() === low);
    if (matched) return { ...cond, field: key, op: 'eq', value: matched, label: `District = ${matched}` };
    return { ...cond, field: key, op: 'contains', value: rawVal, label: `District contains ${rawVal}` };
  }

  if (key === 'admissionCategory') {
    if (/convener|lawcet/i.test(low)) return { ...cond, field: key, op: 'contains', value: 'Convener', label: 'Quota = Convener' };
    if (/management|mgmt/i.test(low)) return { ...cond, field: key, op: 'contains', value: 'Management', label: 'Quota = Management' };
    if (/spot/i.test(low)) return { ...cond, field: key, op: 'contains', value: 'Spot', label: 'Quota = Spot' };
  }

  if (key === 'status') {
    const map: Record<string, string> = {
      provisional: 'Provisional',
      final: 'Final',
      arrears: 'Arrears',
      discontinued: 'Discontinued',
    };
    if (map[low]) return { ...cond, field: key, op: 'eq', value: map[low], label: `Status = ${map[low]}` };
  }

  return { ...cond, field: key, label: cond.label || `${resolved.label} ${cond.op} ${rawVal}` };
}

function buildSqlPredicate(
  resolved: ResolvedFieldSpec,
  cond: DynamicFilterCondition,
): { sql: string; params: Array<string | number> } | null {
  if (!resolved.available || !resolved.sqlExpr) return null;
  const expr = resolved.sqlExpr;

  const numericExpr =
    resolved.canonicalKey === 'arrearsCount'
      ? `COALESCE(CAST(${expr} AS REAL), 0)`
      : `CAST(${expr} AS REAL)`;

  switch (cond.op) {
    case 'is_null':
      return {
        sql: `(${expr} IS NULL OR TRIM(CAST(${expr} AS TEXT)) = '' OR LOWER(TRIM(CAST(${expr} AS TEXT))) IN ('null', 'n/a', 'na', 'none', '-', '--', 'unknown'))`,
        params: [],
      };
    case 'is_not_null':
      return {
        sql: `(${expr} IS NOT NULL AND TRIM(CAST(${expr} AS TEXT)) != '' AND LOWER(TRIM(CAST(${expr} AS TEXT))) NOT IN ('null', 'n/a', 'na', 'none', '-', '--', 'unknown'))`,
        params: [],
      };
    case 'eq': {
      if (resolved.valueType === 'number' && typeof cond.value === 'number') {
        return { sql: `${numericExpr} = ?`, params: [cond.value] };
      }
      if (resolved.canonicalKey === 'bloodGroup') {
        return {
          sql: `UPPER(REPLACE(REPLACE(CAST(${expr} AS TEXT), ' ', ''), 'VE', '')) = ?`,
          params: [String(cond.value ?? '').toUpperCase().replace(/\s+/g, '')],
        };
      }
      if (resolved.canonicalKey === 'batch') {
        return {
          sql: `REPLACE(REPLACE(CAST(${expr} AS TEXT), '-', '–'), '—', '–') = ?`,
          params: [String(cond.value ?? '').replace(/[-—]/g, '–')],
        };
      }
      return {
        sql: `LOWER(TRIM(CAST(${expr} AS TEXT))) = LOWER(?)`,
        params: [String(cond.value ?? '').trim()],
      };
    }
    case 'neq': {
      if (resolved.valueType === 'number' && typeof cond.value === 'number') {
        return { sql: `${numericExpr} != ?`, params: [cond.value] };
      }
      return {
        sql: `LOWER(TRIM(CAST(${expr} AS TEXT))) != LOWER(?)`,
        params: [String(cond.value ?? '').trim()],
      };
    }
    case 'contains':
      return {
        sql: `LOWER(CAST(${expr} AS TEXT)) LIKE LOWER(?)`,
        params: [`%${String(cond.value ?? '').trim()}%`],
      };
    case 'starts_with':
      return {
        sql: `LOWER(TRIM(CAST(${expr} AS TEXT))) LIKE LOWER(?)`,
        params: [`${String(cond.value ?? '').trim()}%`],
      };
    case 'gt':
      return { sql: `${numericExpr} > ?`, params: [Number(cond.value)] };
    case 'gte':
      return { sql: `${numericExpr} >= ?`, params: [Number(cond.value)] };
    case 'lt':
      return { sql: `${numericExpr} < ?`, params: [Number(cond.value)] };
    case 'lte':
      return { sql: `${numericExpr} <= ?`, params: [Number(cond.value)] };
    case 'in': {
      const arr = Array.isArray(cond.value) ? cond.value : [cond.value];
      const clean = arr.filter((v): v is string | number => v !== undefined && v !== null);
      if (clean.length === 0) return null;
      const placeholders = clean.map(() => 'LOWER(?)').join(', ');
      return {
        sql: `LOWER(TRIM(CAST(${expr} AS TEXT))) IN (${placeholders})`,
        params: clean.map((v) => String(v).trim()),
      };
    }
    default:
      return null;
  }
}

export interface DynamicQueryExecutionResult {
  spec: DynamicQuerySpec;
  resolvedConditions: Array<{ condition: DynamicFilterCondition; fieldSpec: ResolvedFieldSpec }>;
  unavailableFields: string[];
  totalMatched: number;
  students: StudentRecordHit[];
  genericRows: Array<Record<string, string | number>>;
  tables: StructuredTable[];
  metrics: AiKeyMetric[];
  sqlSummary: string;
}

function hydrateStudentHit(
  row: { id: string; reg_no: string; course: string; batch: string; status: string; data_json?: string },
  extraFields: string[] = [],
): StudentRecordHit {
  let d: Record<string, unknown> = {};
  try {
    d = JSON.parse(String(row.data_json || '{}')) as Record<string, unknown>;
  } catch {
    d = {};
  }
  const extra: Record<string, string | number> = {};
  for (const f of extraFields) {
    if (d[f] !== undefined && d[f] !== null && d[f] !== '') {
      extra[f] = typeof d[f] === 'number' ? d[f] : String(d[f]);
    }
  }
  return {
    id: String(row.id),
    regNo: String(row.reg_no || d.regNo || ''),
    fullName: String(d.fullName || ''),
    course: String(row.course || d.course || ''),
    batch: String(row.batch || d.batch || ''),
    gender: String(d.gender || ''),
    status: String(row.status || d.status || ''),
    cgpa: Number(d.cgpa ?? 0) || 0,
    percentage: Number(d.percentage ?? 0) || 0,
    studentClass: String(d.studentClass || ''),
    arrearsCount: Number(d.arrearsCount ?? 0) || 0,
    scholarship: String(d.scholarship || ''),
    caste: String(d.caste || ''),
    specialCategory: String(d.specialCategory || ''),
    admissionCategory: String(d.admissionCategory || ''),
    district: String(d.district || ''),
    bloodGroup: String(d.bloodGroup || ''),
    transferStatus: String(d.transferStatus || ''),
    ...(Object.keys(extra).length > 0 ? { extraFields: extra } : {}),
  };
}

/**
 * Executes a validated, strictly parameterized read-only query against the live SQLite DB.
 */
export function executeDynamicDatabaseQuery(
  rawSpec: DynamicQuerySpec,
  profileOrDataset: FullDatabaseProfile | LoadedDatabaseDataset,
  schemaInput?: DiscoveredDatabaseSchema,
): DynamicQueryExecutionResult {
  const schema = schemaInput || discoverDatabaseSchema();
  const table: DynamicTableName = ALLOWED_TABLES.has(rawSpec.table) ? rawSpec.table : 'students';

  const whereParts: string[] = [];
  const params: Array<string | number> = [];
  const resolvedConditions: Array<{ condition: DynamicFilterCondition; fieldSpec: ResolvedFieldSpec }> = [];
  const unavailableFields: string[] = [];

  // Strip impossible contradiction: arrearsCount == 0 / <= 0 combined with status == 'Arrears'
  const hasZeroArrearsCond = rawSpec.conditions.some(
    (c) =>
      normFieldToken(c.field) === 'arrearscount' &&
      (c.op === 'eq' || c.op === 'lte') &&
      Number(c.value) === 0,
  );
  const sanitizedConditions = hasZeroArrearsCond
    ? rawSpec.conditions.filter(
        (c) =>
          !(
            normFieldToken(c.field) === 'status' &&
            String(c.value ?? '')
              .trim()
              .toLowerCase() === 'arrears'
          ),
      )
    : rawSpec.conditions;

  if (table === 'students') {
    whereParts.push('deleted = 0');
    const explicitlyMentionsStatus = sanitizedConditions.some(
      (c) => normFieldToken(c.field) === 'status',
    );
    if (!rawSpec.includeDiscontinued && !explicitlyMentionsStatus) {
      whereParts.push("status != 'Discontinued'");
    }
  }

  // Use sanitizedConditions below
  const effectiveSpec: DynamicQuerySpec = { ...rawSpec, conditions: sanitizedConditions };

  const normalizedConditions: DynamicFilterCondition[] = [];

  for (const cond of effectiveSpec.conditions || []) {
    const resolved = resolveDynamicField(table, cond.field, schema);
    const normalized = normalizeConditionValue(cond, resolved, profileOrDataset);
    if (!resolved.available) {
      unavailableFields.push(cond.field);
      resolvedConditions.push({ condition: normalized, fieldSpec: resolved });
      continue;
    }
    const pred = buildSqlPredicate(resolved, normalized);
    if (pred) {
      whereParts.push(pred.sql);
      params.push(...pred.params);
      normalizedConditions.push(normalized);
      resolvedConditions.push({ condition: normalized, fieldSpec: resolved });
    }
  }

  // Optional failed-subject cross-table predicate on students via safe parameterized EXISTS
  if (table === 'students' && rawSpec.failedSubjectQuery && rawSpec.failedSubjectQuery.trim()) {
    whereParts.push(
      `EXISTS (SELECT 1 FROM results r WHERE r.student_id = students.id AND r.status IN ('Fail', 'AB') AND (LOWER(COALESCE(json_extract(r.data_json, '$.subject'), '')) LIKE LOWER(?) OR LOWER(r.paper_code) LIKE LOWER(?)))`,
    );
    const pat = `%${rawSpec.failedSubjectQuery.trim()}%`;
    params.push(pat, pat);
  }

  const whereSql = whereParts.length > 0 ? `WHERE ${whereParts.join(' AND ')}` : '';
  const safeSpec: DynamicQuerySpec = {
    ...rawSpec,
    table,
    conditions: normalizedConditions,
  };

  // Safe parameterized COUNT(*)
  const countRow = db
    .prepare(`SELECT COUNT(*) AS cnt FROM ${table} ${whereSql}`)
    .get(...params) as unknown as { cnt?: number };
  const totalMatched = Number(countRow?.cnt || 0);

  const metrics: AiKeyMetric[] = [];
  const tables: StructuredTable[] = [];
  let students: StudentRecordHit[] = [];
  const genericRows: Array<Record<string, string | number>> = [];

  if (table === 'students') {
    const cgpaExpr = `CAST(COALESCE(json_extract(data_json, '$.cgpa'), 0) AS REAL)`;
    const arrearsExpr = `CAST(COALESCE(json_extract(data_json, '$.arrearsCount'), 0) AS INTEGER)`;

    // Compute summary metrics on matched cohort when doing aggregate / compare / count
    if (safeSpec.operation === 'count' || safeSpec.operation === 'aggregate' || safeSpec.operation === 'compare') {
      const aggRow = db
        .prepare(
          `SELECT
             COUNT(*) AS total,
             ROUND(AVG(CASE WHEN ${cgpaExpr} > 0 THEN ${cgpaExpr} END), 2) AS avg_cgpa,
             ROUND(MAX(CASE WHEN ${cgpaExpr} > 0 THEN ${cgpaExpr} END), 2) AS max_cgpa,
             ROUND(MIN(CASE WHEN ${cgpaExpr} > 0 THEN ${cgpaExpr} END), 2) AS min_cgpa,
             SUM(CASE WHEN ${arrearsExpr} = 0 THEN 1 ELSE 0 END) AS all_clear,
             SUM(CASE WHEN ${arrearsExpr} > 0 THEN 1 ELSE 0 END) AS with_arrears
           FROM students ${whereSql}`,
        )
        .get(...params) as unknown as Record<string, number | null>;

      metrics.push(
        { label: 'Matched Students', value: totalMatched.toLocaleString() },
        {
          label: 'Average CGPA',
          value: aggRow?.avg_cgpa ? Number(aggRow.avg_cgpa).toFixed(2) : '—',
          sublabel:
            aggRow?.max_cgpa && aggRow?.min_cgpa
              ? `Range ${Number(aggRow.min_cgpa).toFixed(2)} – ${Number(aggRow.max_cgpa).toFixed(2)}`
              : undefined,
        },
        {
          label: 'All-Clear (0 Arrears)',
          value: Number(aggRow?.all_clear || 0).toLocaleString(),
          sublabel:
            totalMatched > 0
              ? `${((Number(aggRow?.all_clear || 0) / totalMatched) * 100).toFixed(1)}%`
              : undefined,
        },
        {
          label: 'With Arrears',
          value: Number(aggRow?.with_arrears || 0).toLocaleString(),
        },
      );
    }

    // Grouped aggregation / comparison on ANY discovered field
    if (safeSpec.groupBy) {
      const groupField = resolveDynamicField('students', safeSpec.groupBy, schema);
      if (groupField.available && groupField.sqlExpr) {
        const grouped = db
          .prepare(
            `SELECT
               COALESCE(NULLIF(TRIM(CAST(${groupField.sqlExpr} AS TEXT)), ''), 'Unspecified') AS grp,
               COUNT(*) AS cnt,
               ROUND(AVG(CASE WHEN ${cgpaExpr} > 0 THEN ${cgpaExpr} END), 2) AS avg_cgpa,
               SUM(CASE WHEN ${arrearsExpr} = 0 THEN 1 ELSE 0 END) AS all_clear,
               SUM(CASE WHEN ${arrearsExpr} > 0 THEN 1 ELSE 0 END) AS with_arrears
             FROM students ${whereSql}
             GROUP BY grp
             ORDER BY cnt DESC, grp ASC
             LIMIT 40`,
          )
          .all(...params) as unknown as Array<{
          grp: string;
          cnt: number;
          avg_cgpa: number | null;
          all_clear: number;
          with_arrears: number;
        }>;

        tables.push({
          title: `Breakdown by ${groupField.label}`,
          subtitle: `${totalMatched.toLocaleString()} student(s) across ${grouped.length} group(s)`,
          columns: [
            { key: 'group', label: groupField.label },
            { key: 'count', label: 'Students', align: 'right' },
            { key: 'share', label: 'Share', align: 'right' },
            { key: 'avgCgpa', label: 'Avg CGPA', align: 'right' },
            { key: 'allClear', label: 'All-Clear', align: 'right' },
            { key: 'withArrears', label: 'With Arrears', align: 'right' },
          ],
          rows: grouped.map((g) => ({
            group: String(g.grp),
            count: Number(g.cnt),
            share: totalMatched > 0 ? `${((Number(g.cnt) / totalMatched) * 100).toFixed(1)}%` : '0%',
            avgCgpa: g.avg_cgpa ? Number(g.avg_cgpa).toFixed(2) : '—',
            allClear: Number(g.all_clear || 0),
            withArrears: Number(g.with_arrears || 0),
          })),
          defaultExpanded: true,
        });
      } else {
        unavailableFields.push(safeSpec.groupBy);
      }
    }

    // Row retrieval for list / top / distinct
    if (safeSpec.operation === 'list' || safeSpec.operation === 'top') {
      const sortSpec = safeSpec.sortBy ? resolveDynamicField('students', safeSpec.sortBy, schema) : null;
      const sortExpr =
        sortSpec && sortSpec.available && sortSpec.sqlExpr
          ? sortSpec.valueType === 'number'
            ? `CAST(${sortSpec.sqlExpr} AS REAL)`
            : sortSpec.sqlExpr
          : 'reg_no';
      const sortDir = safeSpec.sortDir === 'desc' ? 'DESC' : 'ASC';
      const limit = Math.max(1, Math.min(250, Number(safeSpec.limit) || 100));
      const offset = Math.max(0, Number(safeSpec.offset) || 0);

      const rows = db
        .prepare(
          `SELECT id, reg_no, course, batch, status, data_json
           FROM students ${whereSql}
           ORDER BY ${sortExpr} ${sortDir}, reg_no ASC
           LIMIT ? OFFSET ?`,
        )
        .all(...params, limit, offset) as unknown as Array<{
        id: string;
        reg_no: string;
        course: string;
        batch: string;
        status: string;
        data_json?: string;
      }>;

      const extraKeys = (safeSpec.projectionColumns || [])
        .map((c) => resolveDynamicField('students', c, schema).canonicalKey)
        .filter((k) => SAFE_IDENT_RE.test(k));

      students = rows.map((r) => hydrateStudentHit(r, extraKeys));
    }
  } else {
    // Generalized read-only query on results / exam_schedules / readmission_orders / readmission_history / sync_logs
    const tableSchema = schema.tables.find((t) => t.table === table);
    const safeCols = (tableSchema?.columns || [])
      .map((c) => c.name)
      .filter((n) => SAFE_IDENT_RE.test(n) && !BLOCKED_COLUMNS.has(n))
      .slice(0, 8);

    const limit = Math.max(1, Math.min(80, Number(safeSpec.limit) || 30));
    const offset = Math.max(0, Number(safeSpec.offset) || 0);

    if (safeSpec.groupBy) {
      const grpField = resolveDynamicField(table, safeSpec.groupBy, schema);
      if (grpField.available && grpField.sqlExpr) {
        const grouped = db
          .prepare(
            `SELECT COALESCE(NULLIF(TRIM(CAST(${grpField.sqlExpr} AS TEXT)), ''), 'Unspecified') AS grp, COUNT(*) AS cnt
             FROM ${table} ${whereSql}
             GROUP BY grp
             ORDER BY cnt DESC
             LIMIT 30`,
          )
          .all(...params) as unknown as Array<{ grp: string; cnt: number }>;

        tables.push({
          title: `${prettyFieldLabel(table)} by ${grpField.label}`,
          subtitle: `${totalMatched.toLocaleString()} total record(s)`,
          columns: [
            { key: 'group', label: grpField.label },
            { key: 'count', label: 'Records', align: 'right' },
          ],
          rows: grouped.map((g) => ({ group: String(g.grp), count: Number(g.cnt) })),
          defaultExpanded: true,
        });
      }
    } else if (safeCols.length > 0 && safeSpec.operation !== 'count') {
      const rows = db
        .prepare(`SELECT ${safeCols.join(', ')} FROM ${table} ${whereSql} LIMIT ? OFFSET ?`)
        .all(...params, limit, offset) as unknown as Array<Record<string, unknown>>;

      for (const r of rows) {
        const clean: Record<string, string | number> = {};
        for (const c of safeCols) {
          const val = r[c];
          clean[c] = typeof val === 'number' ? val : String(val ?? '');
        }
        genericRows.push(clean);
      }

      if (genericRows.length > 0) {
        tables.push({
          title: `${prettyFieldLabel(table)} Records`,
          subtitle: `Showing ${genericRows.length} of ${totalMatched.toLocaleString()} matching record(s)`,
          columns: safeCols.map((c) => ({ key: c, label: prettyFieldLabel(c) })),
          rows: genericRows,
          defaultExpanded: true,
        });
      }
    }

    metrics.push({ label: `Matched ${prettyFieldLabel(table)}`, value: totalMatched.toLocaleString() });
  }

  return {
    spec: safeSpec,
    resolvedConditions,
    unavailableFields: Array.from(new Set(unavailableFields)),
    totalMatched,
    students,
    genericRows,
    tables,
    metrics,
    sqlSummary: `SELECT on ${table} with ${normalizedConditions.length} parameterized filter(s) -> ${totalMatched} match(es)`,
  };
}

/**
 * Diagnostic Pattern Analyzer: answers root-cause analytical questions such as
 * "Why are students failing more in a particular subject?" using live marks,
 * internal vs. external scores, absenteeism, batch concentration, and attempt types.
 */
export function runSubjectFailurePatternAnalysis(options: {
  courseHint?: string | null;
  batchHint?: string | null;
  subjectHint?: string | null;
}): {
  summary: string;
  metrics: AiKeyMetric[];
  tables: StructuredTable[];
  rawContext: string;
} {
  const where: string[] = [];
  const params: Array<string | number> = [];

  if (options.courseHint) {
    where.push('s.course = ?');
    params.push(options.courseHint);
  }
  if (options.batchHint) {
    where.push('s.batch = ?');
    params.push(options.batchHint);
  }
  if (options.subjectHint) {
    where.push(`(LOWER(COALESCE(json_extract(r.data_json, '$.subject'), '')) LIKE LOWER(?) OR LOWER(r.paper_code) LIKE LOWER(?))`);
    params.push(`%${options.subjectHint}%`, `%${options.subjectHint}%`);
  }

  const whereSql = where.length > 0 ? `WHERE ${where.join(' AND ')}` : '';
  const subjExpr = `COALESCE(NULLIF(TRIM(CAST(json_extract(r.data_json, '$.subject') AS TEXT)), ''), r.paper_code)`;
  const rows = db
    .prepare(
      `SELECT
         ${subjExpr} AS subject,
         r.paper_code AS paper_code,
         r.semester AS semester,
         COUNT(*) AS attempts,
         SUM(CASE WHEN r.status = 'Fail' THEN 1 ELSE 0 END) AS fails,
         SUM(CASE WHEN r.status = 'AB' THEN 1 ELSE 0 END) AS absents,
         ROUND(AVG(CAST(json_extract(r.data_json, '$.internalMarks') AS REAL)), 1) AS avg_int,
         ROUND(AVG(CAST(json_extract(r.data_json, '$.externalMarks') AS REAL)), 1) AS avg_ext,
         ROUND(AVG(CASE WHEN r.status = 'Fail' THEN CAST(json_extract(r.data_json, '$.externalMarks') AS REAL) END), 1) AS fail_avg_ext,
         ROUND(AVG(CASE WHEN r.status = 'Fail' THEN CAST(json_extract(r.data_json, '$.internalMarks') AS REAL) END), 1) AS fail_avg_int
       FROM results r
       LEFT JOIN students s ON s.id = r.student_id
       ${whereSql}
       GROUP BY ${subjExpr}, r.semester
       HAVING (fails + absents) > 0
       ORDER BY (CAST(fails + absents AS REAL) / COUNT(*)) DESC, (fails + absents) DESC
       LIMIT 12`,
    )
    .all(...params) as unknown as Array<{
    subject: string;
    paper_code: string;
    semester: number;
    attempts: number;
    fails: number;
    absents: number;
    avg_int: number | null;
    avg_ext: number | null;
    fail_avg_ext: number | null;
    fail_avg_int: number | null;
  }>;

  if (rows.length === 0) {
    return {
      summary:
        'No failed or absent examination papers were found in the current database for that scope, so subject-wise failure patterns cannot yet be computed. Once semester result sheets are imported, I can break down internal vs. external mark shortfalls and absenteeism by subject.',
      metrics: [],
      tables: [],
      rawContext: 'No failed/absent result rows available in SQLite.',
    };
  }

  const top = rows[0];
  const topRate = (((top.fails + top.absents) / Math.max(1, top.attempts)) * 100).toFixed(1);
  const absentShare = (((top.absents) / Math.max(1, top.fails + top.absents)) * 100).toFixed(0);

  const drivers: string[] = [];
  if (Number(absentShare) >= 25) {
    drivers.push(`high absenteeism (${top.absents} AB out of ${top.fails + top.absents} non-pass entries, ${absentShare}%)`);
  }
  if (top.fail_avg_ext !== null && top.fail_avg_ext < 30) {
    drivers.push(`low external exam scores among failing scripts (avg ${top.fail_avg_ext}/75)`);
  }
  if (top.fail_avg_int !== null && top.fail_avg_int < 12) {
    drivers.push(`weak internal assessment marks (avg ${top.fail_avg_int}/25)`);
  }
  if (drivers.length === 0) {
    drivers.push('borderline external theory performance relative to the 40% pass threshold');
  }

  const summary = `Across stored examination results, **${top.subject}** (Semester ${top.semester}) has the highest non-pass rate at **${topRate}%** (${top.fails} Fail, ${top.absents} Absent out of ${top.attempts} attempts). Key observable drivers in the marks data: ${drivers.join('; ')}.`;

  const metrics: AiKeyMetric[] = [
    { label: 'Highest-Risk Subject', value: `${topRate}%`, sublabel: top.subject.slice(0, 32) },
    { label: 'Failed / Absent', value: `${top.fails} / ${top.absents}`, sublabel: `of ${top.attempts} attempts` },
    {
      label: 'Avg External (Fails)',
      value: top.fail_avg_ext !== null ? `${top.fail_avg_ext}` : '—',
      sublabel: `Overall avg: ${top.avg_ext ?? '—'}`,
    },
    {
      label: 'Avg Internal (Fails)',
      value: top.fail_avg_int !== null ? `${top.fail_avg_int}` : '—',
      sublabel: `Overall avg: ${top.avg_int ?? '—'}`,
    },
  ];

  const tables: StructuredTable[] = [
    {
      title: 'Subject Failure Pattern Breakdown',
      subtitle: 'Ranked by non-pass rate with internal vs. external mark averages',
      columns: [
        { key: 'subject', label: 'Subject' },
        { key: 'sem', label: 'Sem', align: 'center' },
        { key: 'attempts', label: 'Attempts', align: 'right' },
        { key: 'failAb', label: 'Fail / AB', align: 'right' },
        { key: 'rate', label: 'Non-Pass %', align: 'right' },
        { key: 'avgInt', label: 'Avg Int', align: 'right' },
        { key: 'avgExt', label: 'Avg Ext', align: 'right' },
      ],
      rows: rows.map((r) => ({
        subject: r.subject,
        sem: r.semester,
        attempts: r.attempts,
        failAb: `${r.fails} / ${r.absents}`,
        rate: `${(((r.fails + r.absents) / Math.max(1, r.attempts)) * 100).toFixed(1)}%`,
        avgInt: r.avg_int !== null ? r.avg_int.toFixed(1) : '—',
        avgExt: r.avg_ext !== null ? r.avg_ext.toFixed(1) : '—',
      })),
      defaultExpanded: true,
    },
  ];

  const rawContext = `${summary}\nTop risk subjects:\n${rows
    .slice(0, 6)
    .map(
      (r) =>
        `- ${r.subject} (Sem ${r.semester}): ${r.fails} Fail, ${r.absents} AB / ${r.attempts} attempts (${(((r.fails + r.absents) / Math.max(1, r.attempts)) * 100).toFixed(1)}%), avg Int=${r.avg_int ?? 'N/A'}, avg Ext=${r.avg_ext ?? 'N/A'}, fail Avg Ext=${r.fail_avg_ext ?? 'N/A'}`,
    )
    .join('\n')}`;

  return { summary, metrics, tables, rawContext };
}

export function extractStudentFieldValue(student: StudentRecordHit, canonicalKey: string): unknown {
  if (canonicalKey in student) {
    return (student as unknown as Record<string, unknown>)[canonicalKey];
  }
  if (student.extraFields && canonicalKey in student.extraFields) {
    return student.extraFields[canonicalKey];
  }
  return undefined;
}
