/**
 * Component 3: Dynamic Database Schema & Content Discovery
 *
 * Automatically inspects the live academic SQLite tables, columns, data types,
 * dynamic JSON payload fields, actual distinct value domains, coverage percentages,
 * and cross-table relationships — strictly excluding auth/credential tables and PII.
 */

import { db } from '../db.ts';
import type {
  DiscoveredColumnMeta,
  DiscoveredDatabaseSchema,
  DiscoveredJsonFieldMeta,
  DiscoveredTableSchema,
} from './types.ts';

// Strictly allowlisted academic tables (NEVER introspect users, sessions, password_hash)
const ALLOWED_ACADEMIC_TABLES = [
  'students',
  'results',
  'exam_schedules',
  'readmission_orders',
  'readmission_history',
  'sync_logs',
  'ai_rag_documents',
  'ai_rag_chunks',
  'ai_learning_memory',
  'ai_web_knowledge',
] as const;

// PII fields excluded from sample value previews sent to any LLM prompt
const REDACTED_PII_FIELDS = new Set([
  'aadhaarNumber',
  'aadhaarMasked',
  'aadhaarName',
  'mobile',
  'parentMobile',
  'email',
  'formEmail',
  'address',
  'permanentAddress',
  'passportPhotoUrl',
  'allotmentOrderUrl',
  'apaarId',
  'identificationMarks',
  'fullName',
  'fatherName',
  'motherName',
]);

let cachedSchema: { data: DiscoveredDatabaseSchema; ts: number } | null = null;
let lastSchemaCacheHit = false;
const CACHE_TTL_MS = 300_000; // 5 minutes (also invalidated immediately on any DB write)

export function invalidateDiscoveredSchemaCache(): void {
  cachedSchema = null;
}

export function wasLastSchemaDiscoveryCached(): boolean {
  return lastSchemaCacheHit;
}

function inspectJsonPayloadFields(
  table: 'students' | 'results',
  whereClause = '',
): DiscoveredJsonFieldMeta[] {
  const rows = db
    .prepare(`SELECT data_json FROM ${table} ${whereClause} LIMIT 800`)
    .all() as unknown as Array<{ data_json?: string }>;

  if (rows.length === 0) return [];

  const fieldStats = new Map<
    string,
    {
      populated: number;
      types: Set<string>;
      values: Set<string>;
    }
  >();

  for (const row of rows) {
    let parsed: Record<string, unknown>;
    try {
      parsed = JSON.parse(String(row.data_json || '{}')) as Record<string, unknown>;
    } catch {
      continue;
    }
    for (const [key, val] of Object.entries(parsed)) {
      if (key === 'deleted' || key === 'ownerId') continue;
      if (val === null || val === undefined || val === '') continue;

      const entry = fieldStats.get(key) || {
        populated: 0,
        types: new Set<string>(),
        values: new Set<string>(),
      };
      entry.populated++;
      const t = typeof val;
      entry.types.add(t === 'number' ? 'number' : t === 'boolean' ? 'boolean' : 'string');

      if (!REDACTED_PII_FIELDS.has(key) && entry.values.size < 12) {
        const strVal =
          typeof val === 'object' ? '[structured]' : String(val).trim().slice(0, 60);
        if (strVal && strVal !== '[structured]') {
          entry.values.add(strVal);
        }
      }
      fieldStats.set(key, entry);
    }
  }

  return Array.from(fieldStats.entries())
    .map(([key, st]) => {
      const valueType: DiscoveredJsonFieldMeta['valueType'] =
        st.types.size === 1
          ? (Array.from(st.types)[0] as 'string' | 'number' | 'boolean')
          : 'mixed';
      return {
        key,
        populatedCount: st.populated,
        coveragePct: Math.round((st.populated / rows.length) * 100),
        valueType,
        distinctCount: st.values.size,
        sampleValues: REDACTED_PII_FIELDS.has(key)
          ? ['<redacted-pii>']
          : Array.from(st.values).slice(0, 6),
      };
    })
    .sort((a, b) => b.populatedCount - a.populatedCount);
}

export function discoverDatabaseSchema(forceRefresh = false): DiscoveredDatabaseSchema {
  if (!forceRefresh && cachedSchema && Date.now() - cachedSchema.ts < CACHE_TTL_MS) {
    lastSchemaCacheHit = true;
    return cachedSchema.data;
  }
  lastSchemaCacheHit = false;

  // Discover existing tables dynamically from sqlite_master
  const existingRows = db
    .prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'`)
    .all() as unknown as Array<{ name: string }>;
  const existingSet = new Set(existingRows.map((r) => String(r.name)));

  const tables: DiscoveredTableSchema[] = [];

  for (const tableName of ALLOWED_ACADEMIC_TABLES) {
    if (!existingSet.has(tableName)) continue;

    // Safe: tableName is strictly from constant allowlist ALLOWED_ACADEMIC_TABLES
    const colRows = db
      .prepare(`PRAGMA table_info(${tableName})`)
      .all() as unknown as Array<{ name: string; type: string }>;

    const countRow = db
      .prepare(
        tableName === 'students'
          ? 'SELECT COUNT(*) AS cnt FROM students WHERE deleted = 0'
          : `SELECT COUNT(*) AS cnt FROM ${tableName}`,
      )
      .get() as unknown as { cnt?: number };

    const columns: DiscoveredColumnMeta[] = colRows
      .filter((c) => !c.name.endsWith('_blob'))
      .map((c) => ({
        name: String(c.name),
        sqlType: String(c.type || 'TEXT'),
      }));

    const tableMeta: DiscoveredTableSchema = {
      table: tableName,
      rowCount: Number(countRow?.cnt || 0),
      columns,
    };

    if (tableName === 'students') {
      tableMeta.jsonFields = inspectJsonPayloadFields('students', 'WHERE deleted = 0');
    } else if (tableName === 'results') {
      tableMeta.jsonFields = inspectJsonPayloadFields('results');
    }

    tables.push(tableMeta);
  }

  const countOf = (name: string) => tables.find((t) => t.table === name)?.rowCount || 0;
  const activeStudentsRow = db
    .prepare(`SELECT COUNT(*) AS cnt FROM students WHERE deleted = 0 AND status != 'Discontinued'`)
    .get() as unknown as { cnt?: number };

  const liveCounts = {
    students: countOf('students'),
    activeStudents: Number(activeStudentsRow?.cnt || 0),
    results: countOf('results'),
    examSchedules: countOf('exam_schedules'),
    readmissionOrders: countOf('readmission_orders'),
    readmissionHistory: countOf('readmission_history'),
    ragDocuments: countOf('ai_rag_documents'),
    ragChunks: countOf('ai_rag_chunks'),
    learnedMemories: countOf('ai_learning_memory'),
  };

  const relationships = [
    'students.id -> results.student_id (1:N semester paper results per student)',
    'students.reg_no -> readmission_history.reg_no (1:N cohort/break-of-study history)',
    'readmission_orders.id -> readmission_history.order_id (1:N official university CDC proceedings)',
    'students.(course, batch) <-> exam_schedules.(course, batch, semester) (timetable & result turnaround tracking)',
    'ai_rag_documents.id -> ai_rag_chunks.doc_id (1:N indexed local knowledge chunks & embeddings)',
  ];

  const studentFields = tables.find((t) => t.table === 'students')?.jsonFields || [];
  const topPopulatedStudentFields = studentFields
    .filter((f) => f.coveragePct >= 20 && !REDACTED_PII_FIELDS.has(f.key))
    .slice(0, 14)
    .map((f) => `${f.key} (${f.coveragePct}% populated${f.sampleValues.length > 0 ? `, e.g. ${f.sampleValues.slice(0, 3).join('/')}` : ''})`);

  const summaryLines = [
    `Live Academic Database (SQLite): ${liveCounts.students} students (${liveCounts.activeStudents} active), ${liveCounts.results} paper result rows, ${liveCounts.examSchedules} exam schedules, ${liveCounts.readmissionOrders} readmission orders (${liveCounts.readmissionHistory} history entries), ${liveCounts.ragDocuments} RAG documents (${liveCounts.ragChunks} chunks).`,
    `Populated student attributes: ${topPopulatedStudentFields.join('; ') || 'No students loaded yet.'}`,
    `Relationships: ${relationships.slice(0, 4).join(' | ')}`,
  ];

  const discovered: DiscoveredDatabaseSchema = {
    engine: 'sqlite',
    discoveredAt: new Date().toISOString(),
    tables,
    relationships,
    summaryLines,
    liveCounts,
  };

  cachedSchema = { data: discovered, ts: Date.now() };
  return discovered;
}
