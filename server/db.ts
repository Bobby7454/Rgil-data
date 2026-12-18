import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, '..');

function resolveDbPath(): string {
  const configured = (process.env.DB_PATH || '').trim();
  if (configured) {
    return path.isAbsolute(configured) ? configured : path.resolve(ROOT_DIR, configured);
  }
  return path.resolve(ROOT_DIR, 'data', 'rgil.sqlite');
}

const DB_FILE = resolveDbPath();
fs.mkdirSync(path.dirname(DB_FILE), { recursive: true });

export const db = new DatabaseSync(DB_FILE);

// Harden SQLite for multi-request Linux server reliability
db.exec(`
  PRAGMA journal_mode = WAL;
  PRAGMA synchronous = NORMAL;
  PRAGMA foreign_keys = ON;
  PRAGMA busy_timeout = 5000;
`);

db.exec(`
  CREATE TABLE IF NOT EXISTS users (
    id TEXT PRIMARY KEY,
    username TEXT NOT NULL UNIQUE COLLATE NOCASE,
    full_name TEXT NOT NULL,
    role TEXT NOT NULL CHECK(role IN ('super_admin', 'admin')),
    password_hash TEXT NOT NULL,
    is_active INTEGER NOT NULL DEFAULT 1,
    must_change_password INTEGER NOT NULL DEFAULT 0,
    can_view INTEGER NOT NULL DEFAULT 1,
    can_add INTEGER NOT NULL DEFAULT 0,
    can_edit INTEGER NOT NULL DEFAULT 0,
    can_delete INTEGER NOT NULL DEFAULT 0,
    can_bulk_upload INTEGER NOT NULL DEFAULT 0,
    can_aknu_sync INTEGER NOT NULL DEFAULT 0,
    can_export INTEGER NOT NULL DEFAULT 1,
    failed_attempts INTEGER NOT NULL DEFAULT 0,
    locked_until INTEGER,
    last_login_at TEXT,
    created_by TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS sessions (
    token_hash TEXT PRIMARY KEY,
    user_id TEXT NOT NULL,
    ip_address TEXT,
    user_agent TEXT,
    created_at INTEGER NOT NULL,
    last_seen_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL,
    FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
  );

  CREATE INDEX IF NOT EXISTS idx_sessions_user_id ON sessions(user_id);
  CREATE INDEX IF NOT EXISTS idx_sessions_expires_at ON sessions(expires_at);

  CREATE TABLE IF NOT EXISTS audit_logs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    actor_id TEXT,
    actor_username TEXT NOT NULL,
    actor_role TEXT NOT NULL,
    action TEXT NOT NULL,
    target TEXT,
    details TEXT,
    ip_address TEXT,
    created_at TEXT NOT NULL
  );

  CREATE INDEX IF NOT EXISTS idx_audit_logs_created_at ON audit_logs(created_at DESC);

  CREATE TABLE IF NOT EXISTS students (
    id TEXT PRIMARY KEY,
    reg_no TEXT NOT NULL,
    course TEXT NOT NULL,
    batch TEXT NOT NULL,
    status TEXT NOT NULL,
    deleted INTEGER NOT NULL DEFAULT 0,
    data_json TEXT NOT NULL,
    owner_id TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );

  CREATE INDEX IF NOT EXISTS idx_students_reg_no ON students(reg_no);
  CREATE INDEX IF NOT EXISTS idx_students_deleted ON students(deleted);
  CREATE INDEX IF NOT EXISTS idx_students_deleted_course_batch ON students(deleted, course, batch);
  CREATE INDEX IF NOT EXISTS idx_students_deleted_status ON students(deleted, status);

  CREATE TABLE IF NOT EXISTS results (
    id TEXT PRIMARY KEY,
    student_id TEXT NOT NULL,
    reg_no TEXT NOT NULL,
    semester INTEGER NOT NULL,
    paper_code TEXT NOT NULL,
    status TEXT NOT NULL,
    data_json TEXT NOT NULL,
    owner_id TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );

  CREATE INDEX IF NOT EXISTS idx_results_student_id ON results(student_id);
  CREATE INDEX IF NOT EXISTS idx_results_reg_no ON results(reg_no);
  CREATE INDEX IF NOT EXISTS idx_results_semester_status ON results(semester, status);

  CREATE TABLE IF NOT EXISTS sync_logs (
    id TEXT PRIMARY KEY,
    course TEXT NOT NULL,
    batch TEXT NOT NULL,
    students_synced INTEGER NOT NULL,
    note TEXT NOT NULL,
    status TEXT NOT NULL,
    synced_at TEXT NOT NULL,
    owner_id TEXT,
    created_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS readmission_orders (
    id TEXT PRIMARY KEY,
    order_no TEXT NOT NULL,
    order_date TEXT NOT NULL DEFAULT '',
    academic_year TEXT NOT NULL DEFAULT '',
    subject TEXT NOT NULL DEFAULT '',
    parser_used TEXT NOT NULL DEFAULT 'local-pdf',
    source_file_name TEXT NOT NULL DEFAULT '',
    source_mime_type TEXT NOT NULL DEFAULT '',
    source_file_size INTEGER NOT NULL DEFAULT 0,
    source_file_sha256 TEXT NOT NULL DEFAULT '',
    order_verified INTEGER NOT NULL DEFAULT 0,
    source_file_blob BLOB,
    entries_json TEXT NOT NULL,
    applied_reg_nos_json TEXT NOT NULL,
    updated_count INTEGER NOT NULL DEFAULT 0,
    added_count INTEGER NOT NULL DEFAULT 0,
    applied_by_id TEXT NOT NULL,
    applied_by_username TEXT NOT NULL,
    created_at TEXT NOT NULL
  );

  CREATE INDEX IF NOT EXISTS idx_readmission_orders_created_at ON readmission_orders(created_at DESC);

  CREATE TABLE IF NOT EXISTS student_photos (
    student_id TEXT PRIMARY KEY,
    reg_no TEXT NOT NULL,
    file_name TEXT NOT NULL,
    mime_type TEXT NOT NULL,
    file_size INTEGER NOT NULL,
    sha256 TEXT NOT NULL,
    photo_blob BLOB NOT NULL,
    uploaded_by TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );

  CREATE INDEX IF NOT EXISTS idx_student_photos_reg_no ON student_photos(reg_no);

  CREATE TABLE IF NOT EXISTS exam_schedules (
    id TEXT PRIMARY KEY,
    title TEXT NOT NULL DEFAULT '',
    course TEXT NOT NULL,
    batch TEXT NOT NULL,
    semester INTEGER NOT NULL,
    academic_year TEXT NOT NULL DEFAULT '',
    exam_session TEXT NOT NULL DEFAULT '',
    exam_time TEXT NOT NULL DEFAULT '',
    regulation_wef TEXT NOT NULL DEFAULT '',
    timetable_date TEXT NOT NULL DEFAULT '',
    first_exam_date TEXT NOT NULL DEFAULT '',
    last_exam_date TEXT NOT NULL,
    result_declaration_date TEXT NOT NULL DEFAULT '',
    days_to_result INTEGER,
    status TEXT NOT NULL DEFAULT 'Scheduled',
    papers_json TEXT NOT NULL DEFAULT '[]',
    source_file_name TEXT NOT NULL DEFAULT '',
    source_mime_type TEXT NOT NULL DEFAULT '',
    source_file_size INTEGER NOT NULL DEFAULT 0,
    source_file_blob BLOB,
    notes TEXT NOT NULL DEFAULT '',
    revision_number INTEGER NOT NULL DEFAULT 1,
    revision_history_json TEXT NOT NULL DEFAULT '[]',
    result_date_source TEXT NOT NULL DEFAULT '',
    created_by TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );

  CREATE INDEX IF NOT EXISTS idx_exam_schedules_last_date ON exam_schedules(last_exam_date DESC);
  CREATE INDEX IF NOT EXISTS idx_exam_schedules_course_batch ON exam_schedules(course, batch);

  CREATE TABLE IF NOT EXISTS readmission_history (
    id TEXT PRIMARY KEY,
    student_id TEXT NOT NULL,
    reg_no TEXT NOT NULL,
    student_name TEXT NOT NULL DEFAULT '',
    order_id TEXT NOT NULL DEFAULT '',
    order_no TEXT NOT NULL DEFAULT '',
    order_date TEXT NOT NULL DEFAULT '',
    prev_course TEXT NOT NULL DEFAULT '',
    prev_academic_year TEXT NOT NULL DEFAULT '',
    prev_semester INTEGER,
    prev_college TEXT NOT NULL DEFAULT '',
    break_of_study_years TEXT NOT NULL DEFAULT '',
    target_course TEXT NOT NULL DEFAULT '',
    target_academic_year TEXT NOT NULL DEFAULT '',
    target_semester INTEGER,
    target_college TEXT NOT NULL DEFAULT '',
    original_batch TEXT NOT NULL DEFAULT '',
    continuing_batch TEXT NOT NULL DEFAULT '',
    direction TEXT NOT NULL DEFAULT 'readmission_rgil',
    transfer_status TEXT NOT NULL DEFAULT 'Readmitted',
    target_status TEXT NOT NULL DEFAULT 'Provisional',
    remarks TEXT NOT NULL DEFAULT '',
    applied_by_id TEXT NOT NULL DEFAULT '',
    applied_by_username TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL
  );

  CREATE INDEX IF NOT EXISTS idx_readmission_history_student_id ON readmission_history(student_id);
  CREATE INDEX IF NOT EXISTS idx_readmission_history_reg_no ON readmission_history(reg_no);
  CREATE INDEX IF NOT EXISTS idx_readmission_history_order_id ON readmission_history(order_id);

  CREATE TABLE IF NOT EXISTS readmission_corrections (
    id TEXT PRIMARY KEY,
    field_type TEXT NOT NULL CHECK(field_type IN ('regno', 'name', 'course', 'college', 'semester', 'break_years')),
    raw_key TEXT NOT NULL,
    raw_value TEXT NOT NULL,
    corrected_value TEXT NOT NULL,
    context_hint TEXT NOT NULL DEFAULT '',
    hit_count INTEGER NOT NULL DEFAULT 1,
    created_by TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    UNIQUE(field_type, raw_key)
  );

  CREATE INDEX IF NOT EXISTS idx_readmission_corrections_field ON readmission_corrections(field_type);

  CREATE TABLE IF NOT EXISTS ai_learning_memory (
    id TEXT PRIMARY KEY,
    kind TEXT NOT NULL CHECK(kind IN ('query_example', 'term_rule', 'insight_note')),
    question_pattern TEXT NOT NULL,
    normalized_key TEXT NOT NULL,
    filters_json TEXT NOT NULL DEFAULT '{}',
    rule_note TEXT NOT NULL DEFAULT '',
    use_count INTEGER NOT NULL DEFAULT 1,
    created_by TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    UNIQUE(kind, normalized_key)
  );

  CREATE INDEX IF NOT EXISTS idx_ai_learning_memory_kind ON ai_learning_memory(kind);

  CREATE TABLE IF NOT EXISTS ai_web_knowledge (
    id TEXT PRIMARY KEY,
    topic TEXT NOT NULL,
    normalized_topic TEXT NOT NULL UNIQUE,
    source_name TEXT NOT NULL DEFAULT '',
    source_url TEXT NOT NULL DEFAULT '',
    summary TEXT NOT NULL DEFAULT '',
    key_facts_json TEXT NOT NULL DEFAULT '[]',
    tags TEXT NOT NULL DEFAULT '',
    auto_learned INTEGER NOT NULL DEFAULT 1,
    use_count INTEGER NOT NULL DEFAULT 1,
    fetched_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );

  CREATE INDEX IF NOT EXISTS idx_ai_web_knowledge_updated ON ai_web_knowledge(updated_at DESC);

  CREATE TABLE IF NOT EXISTS ai_conversations (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL,
    title TEXT NOT NULL DEFAULT 'New Conversation',
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );

  CREATE INDEX IF NOT EXISTS idx_ai_conversations_user ON ai_conversations(user_id, updated_at DESC);

  CREATE TABLE IF NOT EXISTS ai_messages (
    id TEXT PRIMARY KEY,
    conversation_id TEXT NOT NULL,
    role TEXT NOT NULL CHECK(role IN ('user', 'assistant')),
    content TEXT NOT NULL,
    intent TEXT NOT NULL DEFAULT '',
    tools_used_json TEXT NOT NULL DEFAULT '[]',
    response_payload_json TEXT NOT NULL DEFAULT '{}',
    feedback_rating INTEGER NOT NULL DEFAULT 0,
    feedback_note TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL,
    FOREIGN KEY (conversation_id) REFERENCES ai_conversations(id) ON DELETE CASCADE
  );

  CREATE INDEX IF NOT EXISTS idx_ai_messages_conv ON ai_messages(conversation_id, created_at ASC);

  CREATE TABLE IF NOT EXISTS ai_rag_documents (
    id TEXT PRIMARY KEY,
    title TEXT NOT NULL,
    doc_type TEXT NOT NULL DEFAULT 'administrative',
    source_name TEXT NOT NULL DEFAULT 'RGIL Local Archive',
    file_name TEXT NOT NULL DEFAULT '',
    content_text TEXT NOT NULL,
    metadata_json TEXT NOT NULL DEFAULT '{}',
    chunk_count INTEGER NOT NULL DEFAULT 0,
    is_system INTEGER NOT NULL DEFAULT 0,
    indexed_by TEXT NOT NULL DEFAULT 'system',
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );

  CREATE INDEX IF NOT EXISTS idx_ai_rag_documents_type ON ai_rag_documents(doc_type, updated_at DESC);

  CREATE TABLE IF NOT EXISTS ai_rag_chunks (
    id TEXT PRIMARY KEY,
    doc_id TEXT NOT NULL,
    chunk_index INTEGER NOT NULL,
    heading TEXT NOT NULL DEFAULT '',
    chunk_text TEXT NOT NULL,
    tokens_json TEXT NOT NULL DEFAULT '{}',
    embedding_json TEXT NOT NULL DEFAULT '[]',
    embedding_model TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL,
    FOREIGN KEY (doc_id) REFERENCES ai_rag_documents(id) ON DELETE CASCADE
  );

  CREATE INDEX IF NOT EXISTS idx_ai_rag_chunks_doc ON ai_rag_chunks(doc_id, chunk_index ASC);

  CREATE TABLE IF NOT EXISTS exam_fees (
    id TEXT PRIMARY KEY,
    receipt_id TEXT NOT NULL,
    receipt_no TEXT NOT NULL DEFAULT '',
    receipt_date TEXT NOT NULL DEFAULT '',
    academic_year TEXT NOT NULL DEFAULT '',
    fee_head TEXT NOT NULL CHECK(fee_head IN ('Exam Fee', 'UG Exam Fee', 'UG Supply Fee')),
    fee_type TEXT NOT NULL CHECK(fee_type IN ('Regular', 'Supplementary')),
    amount REAL NOT NULL DEFAULT 0,
    payment_mode TEXT NOT NULL DEFAULT '',
    payment_ref TEXT NOT NULL DEFAULT '',
    counter TEXT NOT NULL DEFAULT '',
    roll_no TEXT NOT NULL DEFAULT '',
    student_name TEXT NOT NULL DEFAULT '',
    father_name TEXT NOT NULL DEFAULT '',
    course TEXT NOT NULL DEFAULT '',
    batch TEXT NOT NULL DEFAULT '',
    fee_student_id TEXT NOT NULL DEFAULT '',
    matched_student_id TEXT NOT NULL DEFAULT '',
    matched INTEGER NOT NULL DEFAULT 0,
    source TEXT NOT NULL DEFAULT 'fee-counter',
    synced_at TEXT NOT NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    UNIQUE(receipt_id, fee_head)
  );

  CREATE INDEX IF NOT EXISTS idx_exam_fees_roll_no ON exam_fees(roll_no);
  CREATE INDEX IF NOT EXISTS idx_exam_fees_ay_type ON exam_fees(academic_year, fee_type);
  CREATE INDEX IF NOT EXISTS idx_exam_fees_date ON exam_fees(receipt_date DESC);
  CREATE INDEX IF NOT EXISTS idx_exam_fees_matched ON exam_fees(matched);
`);

// Safe additive migration for pre-existing SQLite databases
{
  const cols = db
    .prepare('PRAGMA table_info(readmission_orders)')
    .all() as unknown as Array<{ name: string }>;
  const colNames = new Set(cols.map((c) => c.name));
  if (!colNames.has('source_file_sha256')) {
    db.exec("ALTER TABLE readmission_orders ADD COLUMN source_file_sha256 TEXT NOT NULL DEFAULT ''");
  }
  if (!colNames.has('order_verified')) {
    db.exec('ALTER TABLE readmission_orders ADD COLUMN order_verified INTEGER NOT NULL DEFAULT 0');
  }

  const examCols = db
    .prepare('PRAGMA table_info(exam_schedules)')
    .all() as unknown as Array<{ name: string }>;
  const examColNames = new Set(examCols.map((c) => c.name));
  if (!examColNames.has('revision_number')) {
    db.exec('ALTER TABLE exam_schedules ADD COLUMN revision_number INTEGER NOT NULL DEFAULT 1');
  }
  if (!examColNames.has('revision_history_json')) {
    db.exec("ALTER TABLE exam_schedules ADD COLUMN revision_history_json TEXT NOT NULL DEFAULT '[]'");
  }
  if (!examColNames.has('result_date_source')) {
    db.exec("ALTER TABLE exam_schedules ADD COLUMN result_date_source TEXT NOT NULL DEFAULT ''");
  }
}

export const DB_PATH_RESOLVED = DB_FILE;

export function runInTransaction<T>(fn: () => T): T {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = fn();
    db.exec('COMMIT');
    return result;
  } catch (err) {
    try {
      db.exec('ROLLBACK');
    } catch {
      // Ignore rollback error if transaction already closed
    }
    throw err;
  }
}

export function writeAuditLog(entry: {
  actorId?: string | null;
  actorUsername: string;
  actorRole: string;
  action: string;
  target?: string | null;
  details?: string | null;
  ipAddress?: string | null;
}): void {
  const stmt = db.prepare(`
    INSERT INTO audit_logs (actor_id, actor_username, actor_role, action, target, details, ip_address, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `);
  stmt.run(
    entry.actorId ?? null,
    String(entry.actorUsername || 'system').slice(0, 64),
    String(entry.actorRole || 'system').slice(0, 32),
    String(entry.action || 'UNKNOWN').slice(0, 80),
    entry.target ? String(entry.target).slice(0, 120) : null,
    entry.details ? String(entry.details).slice(0, 400) : null,
    entry.ipAddress ? String(entry.ipAddress).slice(0, 64) : null,
    new Date().toISOString(),
  );
}
