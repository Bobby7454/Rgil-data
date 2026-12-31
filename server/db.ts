import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import crypto from 'node:crypto';
import { SUBJECT_CATALOG_SEED } from '../src/utils/examLogic.ts';
import {
  computeIdentifierLookupHash,
  encryptAadhaar,
  extractTwelveDigits,
  isAadhaarKeyConfigured,
  isMaskedAadhaarFormat,
  maskAadhaar,
} from './aadhaarCrypto.ts';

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
const DB_EXISTED_BEFORE_OPEN = fs.existsSync(DB_FILE) && fs.statSync(DB_FILE).size > 0;
fs.mkdirSync(path.dirname(DB_FILE), { recursive: true });

export const db = new DatabaseSync(DB_FILE);

// Harden SQLite for multi-request Linux server reliability
db.exec(`
  PRAGMA journal_mode = WAL;
  PRAGMA synchronous = NORMAL;
  PRAGMA foreign_keys = ON;
  PRAGMA busy_timeout = 10000;
`);

// Create an atomic pre-migration backup once if Stage A tables do not yet exist on an existing database
{
  const hasBatchProgress = db
    .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='batch_semester_progress'")
    .get();
  if (DB_EXISTED_BEFORE_OPEN && !hasBatchProgress) {
    try {
      const backupDir = path.join(path.dirname(DB_FILE), 'backups');
      fs.mkdirSync(backupDir, { recursive: true });
      const stamp = new Date().toISOString().replace(/[:.]/g, '-');
      const backupPath = path.join(backupDir, `rgil-pre-exam-hub-${stamp}.sqlite`).replace(/'/g, "''");
      db.exec(`VACUUM INTO '${backupPath}'`);
    } catch (err) {
      console.warn('Pre-migration DB backup skipped:', err instanceof Error ? err.message : err);
    }
  }
}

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
    fee_head TEXT NOT NULL CHECK(fee_head IN ('Exam Fee', 'UG Exam Fee', 'UG Supply Fee', 'Revaluation Fee')),
    fee_type TEXT NOT NULL CHECK(fee_type IN ('Regular', 'Supplementary', 'Revaluation')),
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

  CREATE TABLE IF NOT EXISTS paper_catalog (
    id TEXT PRIMARY KEY,
    programme TEXT NOT NULL,
    course_key TEXT NOT NULL CHECK(course_key IN ('LLB', 'BALLB')),
    semester INTEGER NOT NULL,
    paper_code TEXT NOT NULL UNIQUE,
    paper_order INTEGER NOT NULL DEFAULT 1,
    paper_name TEXT NOT NULL,
    official_label TEXT NOT NULL,
    paper_type TEXT NOT NULL CHECK(paper_type IN ('theory', 'seminar_clinical', 'optional')),
    optional_group TEXT NOT NULL DEFAULT '',
    counts_for_fee INTEGER NOT NULL DEFAULT 1,
    max_internal INTEGER NOT NULL DEFAULT 25,
    max_external INTEGER NOT NULL DEFAULT 75,
    credits INTEGER NOT NULL DEFAULT 6,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );

  CREATE INDEX IF NOT EXISTS idx_paper_catalog_prog_sem ON paper_catalog(course_key, semester, paper_order);

  CREATE TABLE IF NOT EXISTS batch_semester_progress (
    id TEXT PRIMARY KEY,
    programme TEXT NOT NULL,
    course_key TEXT NOT NULL CHECK(course_key IN ('LLB', 'BALLB')),
    batch TEXT NOT NULL,
    current_semester INTEGER NOT NULL DEFAULT 1,
    additional_semesters_json TEXT NOT NULL DEFAULT '[]',
    highest_result_semester INTEGER NOT NULL DEFAULT 0,
    confirmed INTEGER NOT NULL DEFAULT 0,
    history_json TEXT NOT NULL DEFAULT '[]',
    updated_by TEXT NOT NULL DEFAULT '',
    updated_at TEXT NOT NULL,
    UNIQUE(course_key, batch)
  );

  CREATE TABLE IF NOT EXISTS exam_notifications (
    id TEXT PRIMARY KEY,
    reference_no TEXT NOT NULL DEFAULT '',
    title TEXT NOT NULL DEFAULT '',
    session_label TEXT NOT NULL DEFAULT '',
    academic_year TEXT NOT NULL DEFAULT '',
    term TEXT NOT NULL DEFAULT '',
    exam_session TEXT NOT NULL DEFAULT '',
    semesters_by_programme_json TEXT NOT NULL DEFAULT '{}',
    extra_supplementary_json TEXT NOT NULL DEFAULT '{}',
    arrear_semesters_by_programme_json TEXT NOT NULL DEFAULT '{}',
    include_all_arrear_semesters INTEGER NOT NULL DEFAULT 0,
    max_arrear_years INTEGER NOT NULL DEFAULT 0,
    max_arrear_attempts INTEGER NOT NULL DEFAULT 0,
    start_date TEXT NOT NULL DEFAULT '',
    last_date_no_fine TEXT NOT NULL DEFAULT '',
    last_date_with_fine TEXT NOT NULL DEFAULT '',
    exam_start_date TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL DEFAULT 'draft' CHECK(status IN ('draft', 'open', 'closed')),
    batches_advanced_at TEXT NOT NULL DEFAULT '',
    file_path TEXT NOT NULL DEFAULT '',
    source_file_name TEXT NOT NULL DEFAULT '',
    source_mime_type TEXT NOT NULL DEFAULT '',
    source_file_size INTEGER NOT NULL DEFAULT 0,
    created_by TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );

  CREATE INDEX IF NOT EXISTS idx_exam_notifications_status ON exam_notifications(status, created_at DESC);

  CREATE TABLE IF NOT EXISTS exam_fee_schedules (
    id TEXT PRIMARY KEY,
    notification_id TEXT NOT NULL UNIQUE,
    regular_fee_per_semester REAL NOT NULL DEFAULT 1000,
    supplementary_tier1_fee REAL NOT NULL DEFAULT 500,
    supplementary_tier2_fee REAL NOT NULL DEFAULT 750,
    supplementary_tier3_plus_fee REAL NOT NULL DEFAULT 1000,
    supplementary_seminar_flat_fee REAL NOT NULL DEFAULT 1000,
    regular_fee_llb REAL,
    regular_fee_ballb REAL,
    supplementary_fee_per_paper REAL,
    improvement_fee REAL,
    other_fees_json TEXT NOT NULL DEFAULT '[]',
    late_fee_tiers_json TEXT NOT NULL DEFAULT '[]',
    updated_by TEXT NOT NULL DEFAULT '',
    updated_at TEXT NOT NULL,
    FOREIGN KEY (notification_id) REFERENCES exam_notifications(id) ON DELETE CASCADE
  );

  CREATE TABLE IF NOT EXISTS exam_registrations (
    id TEXT PRIMARY KEY,
    notification_id TEXT NOT NULL,
    student_id TEXT NOT NULL,
    roll_no TEXT NOT NULL,
    kind TEXT NOT NULL CHECK(kind IN ('Regular', 'Supplementary')),
    semester INTEGER NOT NULL DEFAULT 0,
    papers_snapshot_json TEXT NOT NULL DEFAULT '[]',
    fee_due REAL NOT NULL DEFAULT 0,
    fee_paid REAL NOT NULL DEFAULT 0,
    status TEXT NOT NULL DEFAULT 'Eligible' CHECK(status IN ('Eligible', 'Partially Paid', 'Paid', 'Acknowledged', 'Exempt', 'Withdrawn')),
    exempt_reason TEXT NOT NULL DEFAULT '',
    acknowledgement_no TEXT NOT NULL DEFAULT '',
    verification_token TEXT NOT NULL DEFAULT '',
    issued_at TEXT NOT NULL DEFAULT '',
    issued_by TEXT NOT NULL DEFAULT '',
    voided_at TEXT NOT NULL DEFAULT '',
    voided_by TEXT NOT NULL DEFAULT '',
    void_reason TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    UNIQUE(notification_id, student_id, kind, semester),
    FOREIGN KEY (notification_id) REFERENCES exam_notifications(id) ON DELETE CASCADE
  );

  CREATE INDEX IF NOT EXISTS idx_exam_registrations_notif ON exam_registrations(notification_id, kind, status);
  CREATE INDEX IF NOT EXISTS idx_exam_registrations_roll ON exam_registrations(roll_no);

  CREATE TABLE IF NOT EXISTS exam_registration_payments (
    id TEXT PRIMARY KEY,
    registration_id TEXT NOT NULL,
    exam_fee_id TEXT NOT NULL,
    allocated_amount REAL NOT NULL DEFAULT 0,
    match_mode TEXT NOT NULL DEFAULT 'auto' CHECK(match_mode IN ('auto', 'manual')),
    matched_by TEXT NOT NULL DEFAULT 'system',
    notes TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL,
    UNIQUE(registration_id, exam_fee_id),
    FOREIGN KEY (registration_id) REFERENCES exam_registrations(id) ON DELETE CASCADE,
    FOREIGN KEY (exam_fee_id) REFERENCES exam_fees(id) ON DELETE CASCADE
  );

  CREATE INDEX IF NOT EXISTS idx_exam_reg_pay_fee ON exam_registration_payments(exam_fee_id);

  CREATE TABLE IF NOT EXISTS student_optional_choices (
    id TEXT PRIMARY KEY,
    student_id TEXT NOT NULL,
    roll_no TEXT NOT NULL,
    programme TEXT NOT NULL,
    semester INTEGER NOT NULL,
    optional_group TEXT NOT NULL DEFAULT '',
    paper_code TEXT NOT NULL,
    chosen_by TEXT NOT NULL DEFAULT '',
    reason TEXT NOT NULL DEFAULT '',
    updated_at TEXT NOT NULL,
    UNIQUE(student_id, semester, optional_group)
  );

  CREATE INDEX IF NOT EXISTS idx_student_opt_choices_stu ON student_optional_choices(student_id, semester);

  CREATE TABLE IF NOT EXISTS student_semester_overrides (
    student_id TEXT PRIMARY KEY,
    academic_year TEXT NOT NULL DEFAULT '',
    term TEXT NOT NULL DEFAULT '',
    override_semester INTEGER NOT NULL,
    reason TEXT NOT NULL DEFAULT '',
    updated_by TEXT NOT NULL DEFAULT '',
    updated_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS student_arrear_adjustments (
    id TEXT PRIMARY KEY,
    notification_id TEXT NOT NULL DEFAULT '',
    student_id TEXT NOT NULL,
    semester INTEGER NOT NULL,
    paper_code TEXT NOT NULL,
    paper_name TEXT NOT NULL DEFAULT '',
    action TEXT NOT NULL CHECK(action IN ('add', 'remove')),
    reason TEXT NOT NULL DEFAULT '',
    created_by TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL,
    UNIQUE(notification_id, student_id, paper_code)
  );

  CREATE INDEX IF NOT EXISTS idx_stu_arrear_adj_stu ON student_arrear_adjustments(student_id);

  CREATE TABLE IF NOT EXISTS student_supplementary_selections (
    id TEXT PRIMARY KEY,
    notification_id TEXT NOT NULL,
    student_id TEXT NOT NULL,
    selected_paper_codes_json TEXT NOT NULL DEFAULT '[]',
    updated_by TEXT NOT NULL DEFAULT '',
    reason TEXT NOT NULL DEFAULT '',
    updated_at TEXT NOT NULL,
    UNIQUE(notification_id, student_id),
    FOREIGN KEY (notification_id) REFERENCES exam_notifications(id) ON DELETE CASCADE
  );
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

  const auditCols = db
    .prepare('PRAGMA table_info(audit_logs)')
    .all() as unknown as Array<{ name: string }>;
  const auditColNames = new Set(auditCols.map((c) => c.name));
  if (!auditColNames.has('before_json')) {
    db.exec('ALTER TABLE audit_logs ADD COLUMN before_json TEXT');
  }
  if (!auditColNames.has('after_json')) {
    db.exec('ALTER TABLE audit_logs ADD COLUMN after_json TEXT');
  }
  if (!auditColNames.has('reason')) {
    db.exec('ALTER TABLE audit_logs ADD COLUMN reason TEXT');
  }

  const notifCols = db
    .prepare('PRAGMA table_info(exam_notifications)')
    .all() as unknown as Array<{ name: string }>;
  let notifColNames = new Set(notifCols.map((c) => c.name));

  // Create atomic pre-Stage-1 backup once before Stage 1 schema migrations run on an existing DB
  if (DB_EXISTED_BEFORE_OPEN && !notifColNames.has('deleted_at')) {
    try {
      const backupDir = path.join(path.dirname(DB_FILE), 'backups');
      fs.mkdirSync(backupDir, { recursive: true });
      const stamp = new Date().toISOString().replace(/[:.]/g, '-');
      const backupPath = path.join(backupDir, `rgil-pre-stage1-${stamp}.sqlite`).replace(/'/g, "''");
      db.exec(`VACUUM INTO '${backupPath}'`);
    } catch (err) {
      console.warn('Pre-Stage-1 DB backup skipped:', err instanceof Error ? err.message : err);
    }
  }

  // Create atomic backup before Stage 2 Points 2 & 3 schema migrations run on an existing DB
  if (DB_EXISTED_BEFORE_OPEN && !notifColNames.has('optional_papers_by_target_json')) {
    try {
      const backupDir = path.join(path.dirname(DB_FILE), 'backups');
      fs.mkdirSync(backupDir, { recursive: true });
      const stamp = new Date().toISOString().replace(/[:.]/g, '-');
      const backupPath = path.join(backupDir, `rgil-pre-stage2-pts23-${stamp}.sqlite`).replace(/'/g, "''");
      db.exec(`VACUUM INTO '${backupPath}'`);
    } catch (err) {
      console.warn('Pre-Stage-2 DB backup skipped:', err instanceof Error ? err.message : err);
    }
  }

  // Drop legacy CHECK(term IN ('Odd', 'Even')) constraint on exam_notifications BEFORE adding Stage 1 columns
  const notifSchema = db
    .prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='exam_notifications'")
    .get() as unknown as { sql?: string } | undefined;
  if (notifSchema?.sql && /CHECK\s*\(\s*term\b/i.test(notifSchema.sql)) {
    const newTableCols = [
      'id',
      'reference_no',
      'title',
      'session_label',
      'academic_year',
      'term',
      'exam_session',
      'semesters_by_programme_json',
      'extra_supplementary_json',
      'arrear_semesters_by_programme_json',
      'include_all_arrear_semesters',
      'max_arrear_years',
      'max_arrear_attempts',
      'start_date',
      'last_date_no_fine',
      'last_date_with_fine',
      'exam_start_date',
      'status',
      'batches_advanced_at',
      'file_path',
      'source_file_name',
      'source_mime_type',
      'source_file_size',
      'deleted_at',
      'deleted_by',
      'delete_reason',
      'university_fee_schedule_json',
      'last_chance_rules_json',
      'source_file_sha256',
      'source_document_id',
      'created_by',
      'created_at',
      'updated_at',
    ];
    const copyCols = newTableCols.filter((col) => notifColNames.has(col)).join(', ');
    db.exec(`
      PRAGMA foreign_keys = OFF;
      DROP TABLE IF EXISTS exam_notifications_new;
      CREATE TABLE exam_notifications_new (
        id TEXT PRIMARY KEY,
        reference_no TEXT NOT NULL DEFAULT '',
        title TEXT NOT NULL DEFAULT '',
        session_label TEXT NOT NULL DEFAULT '',
        academic_year TEXT NOT NULL DEFAULT '',
        term TEXT NOT NULL DEFAULT '',
        exam_session TEXT NOT NULL DEFAULT '',
        semesters_by_programme_json TEXT NOT NULL DEFAULT '{}',
        extra_supplementary_json TEXT NOT NULL DEFAULT '{}',
        arrear_semesters_by_programme_json TEXT NOT NULL DEFAULT '{}',
        include_all_arrear_semesters INTEGER NOT NULL DEFAULT 0,
        max_arrear_years INTEGER NOT NULL DEFAULT 0,
        max_arrear_attempts INTEGER NOT NULL DEFAULT 0,
        start_date TEXT NOT NULL DEFAULT '',
        last_date_no_fine TEXT NOT NULL DEFAULT '',
        last_date_with_fine TEXT NOT NULL DEFAULT '',
        exam_start_date TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL DEFAULT 'draft' CHECK(status IN ('draft', 'open', 'closed')),
        batches_advanced_at TEXT NOT NULL DEFAULT '',
        file_path TEXT NOT NULL DEFAULT '',
        source_file_name TEXT NOT NULL DEFAULT '',
        source_mime_type TEXT NOT NULL DEFAULT '',
        source_file_size INTEGER NOT NULL DEFAULT 0,
        deleted_at TEXT DEFAULT NULL,
        deleted_by TEXT NOT NULL DEFAULT '',
        delete_reason TEXT NOT NULL DEFAULT '',
        university_fee_schedule_json TEXT NOT NULL DEFAULT '{}',
        last_chance_rules_json TEXT NOT NULL DEFAULT '[]',
        source_file_sha256 TEXT NOT NULL DEFAULT '',
        source_document_id TEXT NOT NULL DEFAULT '',
        created_by TEXT NOT NULL DEFAULT '',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      INSERT INTO exam_notifications_new (${copyCols})
      SELECT ${copyCols} FROM exam_notifications;
      DROP TABLE exam_notifications;
      ALTER TABLE exam_notifications_new RENAME TO exam_notifications;
      CREATE INDEX IF NOT EXISTS idx_exam_notifications_status ON exam_notifications(status, created_at DESC);
      PRAGMA foreign_keys = ON;
    `);
    notifColNames = new Set(
      (
        db.prepare('PRAGMA table_info(exam_notifications)').all() as unknown as Array<{ name: string }>
      ).map((c) => c.name),
    );
  }

  if (!notifColNames.has('reference_no')) {
    db.exec("ALTER TABLE exam_notifications ADD COLUMN reference_no TEXT NOT NULL DEFAULT ''");
  }
  if (!notifColNames.has('session_label')) {
    db.exec("ALTER TABLE exam_notifications ADD COLUMN session_label TEXT NOT NULL DEFAULT ''");
    db.exec("UPDATE exam_notifications SET session_label = exam_session WHERE session_label = ''");
  }
  if (!notifColNames.has('extra_supplementary_json')) {
    db.exec("ALTER TABLE exam_notifications ADD COLUMN extra_supplementary_json TEXT NOT NULL DEFAULT '{}'");
  }
  if (!notifColNames.has('batches_advanced_at')) {
    db.exec("ALTER TABLE exam_notifications ADD COLUMN batches_advanced_at TEXT NOT NULL DEFAULT ''");
  }
  if (!notifColNames.has('deleted_at')) {
    db.exec('ALTER TABLE exam_notifications ADD COLUMN deleted_at TEXT DEFAULT NULL');
  }
  if (!notifColNames.has('deleted_by')) {
    db.exec("ALTER TABLE exam_notifications ADD COLUMN deleted_by TEXT NOT NULL DEFAULT ''");
  }
  if (!notifColNames.has('delete_reason')) {
    db.exec("ALTER TABLE exam_notifications ADD COLUMN delete_reason TEXT NOT NULL DEFAULT ''");
  }
  if (!notifColNames.has('university_fee_schedule_json')) {
    db.exec("ALTER TABLE exam_notifications ADD COLUMN university_fee_schedule_json TEXT NOT NULL DEFAULT '{}'");
  }
  if (!notifColNames.has('last_chance_rules_json')) {
    db.exec("ALTER TABLE exam_notifications ADD COLUMN last_chance_rules_json TEXT NOT NULL DEFAULT '[]'");
  }
  if (!notifColNames.has('source_file_sha256')) {
    db.exec("ALTER TABLE exam_notifications ADD COLUMN source_file_sha256 TEXT NOT NULL DEFAULT ''");
  }
  if (!notifColNames.has('source_document_id')) {
    db.exec("ALTER TABLE exam_notifications ADD COLUMN source_document_id TEXT NOT NULL DEFAULT ''");
  }
  if (!notifColNames.has('optional_papers_by_target_json')) {
    db.exec("ALTER TABLE exam_notifications ADD COLUMN optional_papers_by_target_json TEXT NOT NULL DEFAULT '{}'");
  }
  db.exec(
    'CREATE INDEX IF NOT EXISTS idx_exam_notifications_deleted_at ON exam_notifications(deleted_at, created_at DESC)',
  );

  // Upgrade student_optional_choices for exception tracking and session provenance
  const optChoiceCols = db
    .prepare('PRAGMA table_info(student_optional_choices)')
    .all() as unknown as Array<{ name: string }>;
  const optChoiceColNames = new Set(optChoiceCols.map((c) => c.name));
  if (!optChoiceColNames.has('is_exception')) {
    db.exec('ALTER TABLE student_optional_choices ADD COLUMN is_exception INTEGER NOT NULL DEFAULT 0');
  }
  if (!optChoiceColNames.has('source')) {
    db.exec("ALTER TABLE student_optional_choices ADD COLUMN source TEXT NOT NULL DEFAULT 'manual'");
  }
  if (!optChoiceColNames.has('notification_id')) {
    db.exec("ALTER TABLE student_optional_choices ADD COLUMN notification_id TEXT NOT NULL DEFAULT ''");
  }

  // Upgrade student_supplementary_selections to store untick reasons
  const suppSelCols = db
    .prepare('PRAGMA table_info(student_supplementary_selections)')
    .all() as unknown as Array<{ name: string }>;
  const suppSelColNames = new Set(suppSelCols.map((c) => c.name));
  if (!suppSelColNames.has('unticked_reasons_json')) {
    db.exec("ALTER TABLE student_supplementary_selections ADD COLUMN unticked_reasons_json TEXT NOT NULL DEFAULT '{}'");
  }

  // Combined exam_acknowledgements table (one active acknowledgement per student per notification)
  db.exec(`
    CREATE TABLE IF NOT EXISTS exam_acknowledgements (
      id TEXT PRIMARY KEY,
      notification_id TEXT NOT NULL,
      student_id TEXT NOT NULL,
      roll_no TEXT NOT NULL,
      acknowledgement_no TEXT NOT NULL UNIQUE,
      verification_token TEXT NOT NULL,
      is_partial INTEGER NOT NULL DEFAULT 0,
      partial_reason TEXT NOT NULL DEFAULT '',
      regular_summary_json TEXT NOT NULL DEFAULT '[]',
      supplementary_summary_json TEXT NOT NULL DEFAULT '[]',
      optional_summary_json TEXT NOT NULL DEFAULT '[]',
      transaction_ids_json TEXT NOT NULL DEFAULT '[]',
      receipt_nos_json TEXT NOT NULL DEFAULT '[]',
      total_fee_due REAL NOT NULL DEFAULT 0,
      total_fee_paid REAL NOT NULL DEFAULT 0,
      status TEXT NOT NULL DEFAULT 'Issued' CHECK(status IN ('Issued', 'Voided')),
      issued_by TEXT NOT NULL DEFAULT '',
      issued_at TEXT NOT NULL,
      voided_by TEXT NOT NULL DEFAULT '',
      voided_at TEXT NOT NULL DEFAULT '',
      void_reason TEXT NOT NULL DEFAULT '',
      FOREIGN KEY (notification_id) REFERENCES exam_notifications(id) ON DELETE CASCADE
    );
    CREATE INDEX IF NOT EXISTS idx_exam_ack_notif_stu ON exam_acknowledgements(notification_id, student_id, status);
    CREATE INDEX IF NOT EXISTS idx_exam_ack_roll ON exam_acknowledgements(roll_no);
  `);

  if (!examColNames.has('notification_id')) {
    db.exec("ALTER TABLE exam_schedules ADD COLUMN notification_id TEXT NOT NULL DEFAULT ''");
  }
  db.exec(
    'CREATE INDEX IF NOT EXISTS idx_exam_schedules_notification ON exam_schedules(notification_id)',
  );

  db.exec(`
    CREATE TABLE IF NOT EXISTS source_documents (
      id TEXT PRIMARY KEY,
      doc_type TEXT NOT NULL DEFAULT 'exam_notification',
      linked_entity_id TEXT NOT NULL DEFAULT '',
      file_name TEXT NOT NULL,
      mime_type TEXT NOT NULL,
      file_size INTEGER NOT NULL DEFAULT 0,
      sha256 TEXT NOT NULL DEFAULT '',
      file_path TEXT NOT NULL DEFAULT '',
      extracted_text TEXT NOT NULL DEFAULT '',
      parsed_json TEXT NOT NULL DEFAULT '{}',
      uploaded_by TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL,
      deleted_at TEXT DEFAULT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_source_documents_sha256 ON source_documents(sha256);
    CREATE INDEX IF NOT EXISTS idx_source_documents_entity ON source_documents(doc_type, linked_entity_id);
  `);

  const feeCols = db
    .prepare('PRAGMA table_info(exam_fee_schedules)')
    .all() as unknown as Array<{ name: string }>;
  const feeColNames = new Set(feeCols.map((c) => c.name));
  if (!feeColNames.has('regular_fee_per_semester')) {
    db.exec('ALTER TABLE exam_fee_schedules ADD COLUMN regular_fee_per_semester REAL NOT NULL DEFAULT 1000');
  }
  if (!feeColNames.has('supplementary_tier1_fee')) {
    db.exec('ALTER TABLE exam_fee_schedules ADD COLUMN supplementary_tier1_fee REAL NOT NULL DEFAULT 500');
  }
  if (!feeColNames.has('supplementary_tier2_fee')) {
    db.exec('ALTER TABLE exam_fee_schedules ADD COLUMN supplementary_tier2_fee REAL NOT NULL DEFAULT 750');
  }
  if (!feeColNames.has('supplementary_tier3_plus_fee')) {
    db.exec('ALTER TABLE exam_fee_schedules ADD COLUMN supplementary_tier3_plus_fee REAL NOT NULL DEFAULT 1000');
  }
  if (!feeColNames.has('supplementary_seminar_flat_fee')) {
    db.exec('ALTER TABLE exam_fee_schedules ADD COLUMN supplementary_seminar_flat_fee REAL NOT NULL DEFAULT 1000');
  }

  const ovCols = db
    .prepare('PRAGMA table_info(student_semester_overrides)')
    .all() as unknown as Array<{ name: string }>;
  const ovColNames = new Set(ovCols.map((c) => c.name));
  if (!ovColNames.has('additional_semesters_json')) {
    db.exec("ALTER TABLE student_semester_overrides ADD COLUMN additional_semesters_json TEXT NOT NULL DEFAULT '[]'");
  }

  // Upgrade exam_registrations unique index if an older DB has UNIQUE(notification_id, student_id, kind) without semester
  const regSchema = db
    .prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='exam_registrations'")
    .get() as unknown as { sql?: string } | undefined;
  if (regSchema?.sql && /UNIQUE\s*\(\s*notification_id\s*,\s*student_id\s*,\s*kind\s*\)/i.test(regSchema.sql)) {
    db.exec(`
      PRAGMA foreign_keys = OFF;
      CREATE TABLE exam_registrations_new (
        id TEXT PRIMARY KEY,
        notification_id TEXT NOT NULL,
        student_id TEXT NOT NULL,
        roll_no TEXT NOT NULL,
        kind TEXT NOT NULL CHECK(kind IN ('Regular', 'Supplementary')),
        semester INTEGER NOT NULL DEFAULT 0,
        papers_snapshot_json TEXT NOT NULL DEFAULT '[]',
        fee_due REAL NOT NULL DEFAULT 0,
        fee_paid REAL NOT NULL DEFAULT 0,
        status TEXT NOT NULL DEFAULT 'Eligible' CHECK(status IN ('Eligible', 'Partially Paid', 'Paid', 'Acknowledged', 'Exempt', 'Withdrawn')),
        exempt_reason TEXT NOT NULL DEFAULT '',
        acknowledgement_no TEXT NOT NULL DEFAULT '',
        verification_token TEXT NOT NULL DEFAULT '',
        issued_at TEXT NOT NULL DEFAULT '',
        issued_by TEXT NOT NULL DEFAULT '',
        voided_at TEXT NOT NULL DEFAULT '',
        voided_by TEXT NOT NULL DEFAULT '',
        void_reason TEXT NOT NULL DEFAULT '',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        UNIQUE(notification_id, student_id, kind, semester),
        FOREIGN KEY (notification_id) REFERENCES exam_notifications(id) ON DELETE CASCADE
      );
      INSERT INTO exam_registrations_new SELECT * FROM exam_registrations;
      DROP TABLE exam_registrations;
      ALTER TABLE exam_registrations_new RENAME TO exam_registrations;
      CREATE INDEX IF NOT EXISTS idx_exam_registrations_notif ON exam_registrations(notification_id, kind, status);
      CREATE INDEX IF NOT EXISTS idx_exam_registrations_roll ON exam_registrations(roll_no);
      PRAGMA foreign_keys = ON;
    `);
  }

  // Stage 1 & 2 Payment Accounting idempotent migration (with automatic pre-migration DB backup)
  const feeTableCols = db
    .prepare('PRAGMA table_info(exam_fees)')
    .all() as unknown as Array<{ name: string }>;
  const examFeeColNames = new Set(feeTableCols.map((c) => c.name));
  const hasAllocationsTable = Boolean(
    db
      .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='exam_fee_allocations'")
      .get(),
  );
  const hasCleanupBatchesTable = Boolean(
    db
      .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='legacy_cleanup_batches'")
      .get(),
  );
  const cleanupBatchColNames = hasCleanupBatchesTable
    ? new Set(
        (
          db.prepare('PRAGMA table_info(legacy_cleanup_batches)').all() as unknown as Array<{
            name: string;
          }>
        ).map((c) => c.name),
      )
    : new Set<string>();

  if (
    DB_EXISTED_BEFORE_OPEN &&
    (!hasAllocationsTable ||
      !examFeeColNames.has('classification') ||
      !notifColNames.has('apply_from') ||
      !hasCleanupBatchesTable ||
      !cleanupBatchColNames.has('undo_payload_json'))
  ) {
    try {
      const backupDir = path.join(path.dirname(DB_FILE), 'backups');
      fs.mkdirSync(backupDir, { recursive: true });
      const stamp = new Date().toISOString().replace(/[:.]/g, '-');
      const backupPath = path
        .join(backupDir, `rgil-pre-payment-accounting-${stamp}.sqlite`)
        .replace(/'/g, "''");
      db.exec(`VACUUM INTO '${backupPath}'`);
    } catch (err) {
      console.warn('Pre-payment-accounting DB backup skipped:', err instanceof Error ? err.message : err);
    }
  }

  if (!notifColNames.has('apply_from')) {
    db.exec("ALTER TABLE exam_notifications ADD COLUMN apply_from TEXT NOT NULL DEFAULT ''");
  }

  if (!examFeeColNames.has('capture')) {
    db.exec("ALTER TABLE exam_fees ADD COLUMN capture TEXT NOT NULL DEFAULT 'live'");
  }
  if (!examFeeColNames.has('received_at')) {
    db.exec("ALTER TABLE exam_fees ADD COLUMN received_at TEXT NOT NULL DEFAULT ''");
  }
  if (!examFeeColNames.has('timing_classification')) {
    db.exec("ALTER TABLE exam_fees ADD COLUMN timing_classification TEXT NOT NULL DEFAULT 'Historical'");
  }
  if (!examFeeColNames.has('classification')) {
    db.exec("ALTER TABLE exam_fees ADD COLUMN classification TEXT NOT NULL DEFAULT 'Unallocated'");
  }
  if (!examFeeColNames.has('classification_reason')) {
    db.exec("ALTER TABLE exam_fees ADD COLUMN classification_reason TEXT NOT NULL DEFAULT ''");
  }
  if (!examFeeColNames.has('historical_override')) {
    db.exec('ALTER TABLE exam_fees ADD COLUMN historical_override INTEGER NOT NULL DEFAULT 0');
  }
  if (!examFeeColNames.has('cleanup_batch_id')) {
    db.exec("ALTER TABLE exam_fees ADD COLUMN cleanup_batch_id TEXT NOT NULL DEFAULT ''");
  }

  db.exec(`
    UPDATE exam_fees
    SET received_at = CASE
      WHEN synced_at != '' THEN synced_at
      ELSE created_at
    END
    WHERE received_at = ''
  `);

  db.exec(`
    CREATE TABLE IF NOT EXISTS exam_fee_allocations (
      id TEXT PRIMARY KEY,
      exam_fee_id TEXT NOT NULL,
      registration_id TEXT NOT NULL,
      notification_id TEXT NOT NULL,
      student_id TEXT NOT NULL,
      kind TEXT NOT NULL CHECK(kind IN ('Regular', 'Supplementary')),
      semester INTEGER NOT NULL DEFAULT 0,
      allocated_amount REAL NOT NULL DEFAULT 0,
      match_mode TEXT NOT NULL DEFAULT 'auto' CHECK(match_mode IN ('auto', 'manual')),
      allocated_by TEXT NOT NULL DEFAULT 'system',
      notes TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL DEFAULT 'active' CHECK(status IN ('active', 'unlinked')),
      unlink_reason TEXT NOT NULL DEFAULT '',
      unlinked_by TEXT NOT NULL DEFAULT '',
      unlinked_at TEXT NOT NULL DEFAULT '',
      cleanup_batch_id TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      FOREIGN KEY (exam_fee_id) REFERENCES exam_fees(id) ON DELETE CASCADE,
      FOREIGN KEY (registration_id) REFERENCES exam_registrations(id) ON DELETE CASCADE,
      FOREIGN KEY (notification_id) REFERENCES exam_notifications(id) ON DELETE CASCADE
    );

    CREATE INDEX IF NOT EXISTS idx_exam_fee_alloc_fee ON exam_fee_allocations(exam_fee_id, status);
    CREATE INDEX IF NOT EXISTS idx_exam_fee_alloc_reg ON exam_fee_allocations(registration_id, status);
    CREATE INDEX IF NOT EXISTS idx_exam_fee_alloc_notif_stu ON exam_fee_allocations(notification_id, student_id, status);
    CREATE UNIQUE INDEX IF NOT EXISTS idx_exam_fee_alloc_active_uniq
      ON exam_fee_allocations(exam_fee_id, registration_id)
      WHERE status = 'active';

    CREATE TABLE IF NOT EXISTS legacy_cleanup_batches (
      id TEXT PRIMARY KEY,
      notification_id TEXT NOT NULL DEFAULT '',
      mode TEXT NOT NULL DEFAULT 'dry_run',
      summary_json TEXT NOT NULL DEFAULT '{}',
      affected_allocation_ids_json TEXT NOT NULL DEFAULT '[]',
      affected_fee_ids_json TEXT NOT NULL DEFAULT '[]',
      undo_payload_json TEXT NOT NULL DEFAULT '{}',
      reason TEXT NOT NULL DEFAULT '',
      created_by TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL,
      undone_at TEXT NOT NULL DEFAULT '',
      undone_by TEXT NOT NULL DEFAULT '',
      undo_reason TEXT NOT NULL DEFAULT ''
    );
  `);

  const batchColsNow = new Set(
    (
      db.prepare('PRAGMA table_info(legacy_cleanup_batches)').all() as unknown as Array<{
        name: string;
      }>
    ).map((c) => c.name),
  );
  if (!batchColsNow.has('notification_id')) {
    db.exec("ALTER TABLE legacy_cleanup_batches ADD COLUMN notification_id TEXT NOT NULL DEFAULT ''");
  }
  if (!batchColsNow.has('undo_payload_json')) {
    db.exec("ALTER TABLE legacy_cleanup_batches ADD COLUMN undo_payload_json TEXT NOT NULL DEFAULT '{}'");
  }

  const erpCols = db
    .prepare('PRAGMA table_info(exam_registration_payments)')
    .all() as unknown as Array<{ name: string }>;
  const erpColNames = new Set(erpCols.map((c) => c.name));
  if (!erpColNames.has('notes')) {
    db.exec("ALTER TABLE exam_registration_payments ADD COLUMN notes TEXT NOT NULL DEFAULT ''");
  }
  if (!erpColNames.has('match_mode')) {
    db.exec("ALTER TABLE exam_registration_payments ADD COLUMN match_mode TEXT NOT NULL DEFAULT 'auto'");
  }

  // One-time non-destructive backfill from exam_registration_payments -> exam_fee_allocations
  // (Rule 9: existing registrations and acknowledgements are never altered silently)
  const allocCountRow = db
    .prepare('SELECT COUNT(*) AS cnt FROM exam_fee_allocations')
    .get() as unknown as { cnt: number };
  if (Number(allocCountRow?.cnt || 0) === 0) {
    db.exec(`
      INSERT OR IGNORE INTO exam_fee_allocations (
        id, exam_fee_id, registration_id, notification_id, student_id, kind, semester,
        allocated_amount, match_mode, allocated_by, notes, status,
        unlink_reason, unlinked_by, unlinked_at, cleanup_batch_id,
        created_at, updated_at
      )
      SELECT
        'alloc_mig_' || erp.id,
        erp.exam_fee_id,
        erp.registration_id,
        er.notification_id,
        er.student_id,
        er.kind,
        er.semester,
        erp.allocated_amount,
        erp.match_mode,
        erp.matched_by,
        erp.notes,
        'active',
        '',
        '',
        '',
        '',
        erp.created_at,
        erp.created_at
      FROM exam_registration_payments erp
      INNER JOIN exam_registrations er ON er.id = erp.registration_id
      INNER JOIN exam_fees ef ON ef.id = erp.exam_fee_id
    `);
  }

  // Stage 1 payment cleanup reports table (with pre-cleanup SQLite backup on first run)
  const hasCleanupReportsTable = Boolean(
    db
      .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='payment_cleanup_reports'")
      .get(),
  );
  if (!hasCleanupReportsTable) {
    if (DB_EXISTED_BEFORE_OPEN && DB_FILE !== ':memory:') {
      try {
        const backupDir = path.join(path.dirname(DB_FILE), 'backups');
        fs.mkdirSync(backupDir, { recursive: true });
        const stamp = new Date().toISOString().replace(/[:.]/g, '-');
        const backupPath = path
          .join(backupDir, `rgil-pre-payment-cleanup-${stamp}.sqlite`)
          .replace(/'/g, "''");
        db.exec(`VACUUM INTO '${backupPath}'`);
      } catch (err) {
        console.warn('Pre-payment-cleanup DB backup skipped:', err instanceof Error ? err.message : err);
      }
    }
    db.exec(`
      CREATE TABLE IF NOT EXISTS payment_cleanup_reports (
        id TEXT PRIMARY KEY,
        run_id TEXT NOT NULL UNIQUE,
        ran_at TEXT NOT NULL,
        receipts_historical_count INTEGER NOT NULL DEFAULT 0,
        students_changed_count INTEGER NOT NULL DEFAULT 0,
        affected_students_json TEXT NOT NULL DEFAULT '[]',
        issued_ack_conflicts_json TEXT NOT NULL DEFAULT '[]',
        banner_dismissed_at TEXT NOT NULL DEFAULT '',
        banner_dismissed_by TEXT NOT NULL DEFAULT '',
        created_at TEXT NOT NULL
      );
    `);
  }

  // Stage 2: Receipt soft-delete, tombstones, and acknowledgement hide/reissue migrations
  const ackCols = db
    .prepare('PRAGMA table_info(exam_acknowledgements)')
    .all() as unknown as Array<{ name: string }>;
  const ackColNames = new Set(ackCols.map((c) => c.name));
  const hasTombstonesTable = Boolean(
    db
      .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='exam_fee_tombstones'")
      .get(),
  );
  const feeColsStage2 = new Set(
    (
      db.prepare('PRAGMA table_info(exam_fees)').all() as unknown as Array<{ name: string }>
    ).map((c) => c.name),
  );

  if (
    DB_EXISTED_BEFORE_OPEN &&
    DB_FILE !== ':memory:' &&
    (!feeColsStage2.has('deleted_at') ||
      !hasTombstonesTable ||
      !ackColNames.has('hidden_at') ||
      !ackColNames.has('replaces_ack_id'))
  ) {
    try {
      const backupDir = path.join(path.dirname(DB_FILE), 'backups');
      fs.mkdirSync(backupDir, { recursive: true });
      const stamp = new Date().toISOString().replace(/[:.]/g, '-');
      const backupPath = path
        .join(backupDir, `rgil-pre-stage2-receipt-delete-${stamp}.sqlite`)
        .replace(/'/g, "''");
      db.exec(`VACUUM INTO '${backupPath}'`);
    } catch (err) {
      console.warn('Pre-Stage-2 receipt-delete DB backup skipped:', err instanceof Error ? err.message : err);
    }
  }

  if (!feeColsStage2.has('deleted_at')) {
    db.exec('ALTER TABLE exam_fees ADD COLUMN deleted_at TEXT DEFAULT NULL');
  }
  if (!feeColsStage2.has('deleted_by')) {
    db.exec("ALTER TABLE exam_fees ADD COLUMN deleted_by TEXT NOT NULL DEFAULT ''");
  }
  if (!feeColsStage2.has('delete_reason')) {
    db.exec("ALTER TABLE exam_fees ADD COLUMN delete_reason TEXT NOT NULL DEFAULT ''");
  }
  if (!feeColsStage2.has('restored_at')) {
    db.exec("ALTER TABLE exam_fees ADD COLUMN restored_at TEXT NOT NULL DEFAULT ''");
  }
  if (!feeColsStage2.has('restored_by')) {
    db.exec("ALTER TABLE exam_fees ADD COLUMN restored_by TEXT NOT NULL DEFAULT ''");
  }
  db.exec('CREATE INDEX IF NOT EXISTS idx_exam_fees_deleted ON exam_fees(deleted_at)');

  db.exec(`
    CREATE TABLE IF NOT EXISTS exam_fee_tombstones (
      id TEXT PRIMARY KEY,
      exam_fee_id TEXT NOT NULL,
      receipt_id TEXT NOT NULL DEFAULT '',
      fee_head TEXT NOT NULL DEFAULT '',
      receipt_no TEXT NOT NULL DEFAULT '',
      payment_ref TEXT NOT NULL DEFAULT '',
      roll_no TEXT NOT NULL DEFAULT '',
      amount REAL NOT NULL DEFAULT 0,
      delete_reason TEXT NOT NULL DEFAULT '',
      deleted_by TEXT NOT NULL DEFAULT '',
      deleted_at TEXT NOT NULL,
      active INTEGER NOT NULL DEFAULT 1,
      restored_at TEXT NOT NULL DEFAULT '',
      restored_by TEXT NOT NULL DEFAULT '',
      restore_reason TEXT NOT NULL DEFAULT ''
    );

    CREATE INDEX IF NOT EXISTS idx_exam_fee_tombstones_receipt_head
      ON exam_fee_tombstones(receipt_id, fee_head, active);
    CREATE INDEX IF NOT EXISTS idx_exam_fee_tombstones_receipt_no
      ON exam_fee_tombstones(receipt_no, active);
    CREATE INDEX IF NOT EXISTS idx_exam_fee_tombstones_payment_ref
      ON exam_fee_tombstones(payment_ref, active);
    CREATE INDEX IF NOT EXISTS idx_exam_fee_tombstones_fee_id
      ON exam_fee_tombstones(exam_fee_id, active);
  `);

  if (!ackColNames.has('voided_by')) {
    db.exec("ALTER TABLE exam_acknowledgements ADD COLUMN voided_by TEXT NOT NULL DEFAULT ''");
  }
  if (!ackColNames.has('voided_at')) {
    db.exec("ALTER TABLE exam_acknowledgements ADD COLUMN voided_at TEXT NOT NULL DEFAULT ''");
  }
  if (!ackColNames.has('void_reason')) {
    db.exec("ALTER TABLE exam_acknowledgements ADD COLUMN void_reason TEXT NOT NULL DEFAULT ''");
  }
  if (!ackColNames.has('hidden_at')) {
    db.exec('ALTER TABLE exam_acknowledgements ADD COLUMN hidden_at TEXT DEFAULT NULL');
  }
  if (!ackColNames.has('hidden_by')) {
    db.exec("ALTER TABLE exam_acknowledgements ADD COLUMN hidden_by TEXT NOT NULL DEFAULT ''");
  }
  if (!ackColNames.has('hide_reason')) {
    db.exec("ALTER TABLE exam_acknowledgements ADD COLUMN hide_reason TEXT NOT NULL DEFAULT ''");
  }
  if (!ackColNames.has('replaces_ack_id')) {
    db.exec("ALTER TABLE exam_acknowledgements ADD COLUMN replaces_ack_id TEXT NOT NULL DEFAULT ''");
  }
  if (!ackColNames.has('replaces_ack_no')) {
    db.exec("ALTER TABLE exam_acknowledgements ADD COLUMN replaces_ack_no TEXT NOT NULL DEFAULT ''");
  }
  db.exec('CREATE INDEX IF NOT EXISTS idx_exam_ack_hidden ON exam_acknowledgements(notification_id, status, hidden_at)');

  // Stage 3: Expand exam_fees CHECK constraints to support Revaluation Fee & add isolated Revaluation tables
  const examFeesSchemaRow = db
    .prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='exam_fees'")
    .get() as unknown as { sql?: string } | undefined;
  if (
    examFeesSchemaRow?.sql &&
    (!examFeesSchemaRow.sql.includes("'Revaluation Fee'") ||
      !examFeesSchemaRow.sql.includes("'Revaluation'"))
  ) {
    if (DB_EXISTED_BEFORE_OPEN && DB_FILE !== ':memory:') {
      try {
        const backupDir = path.join(path.dirname(DB_FILE), 'backups');
        fs.mkdirSync(backupDir, { recursive: true });
        const stamp = new Date().toISOString().replace(/[:.]/g, '-');
        const backupPath = path
          .join(backupDir, `rgil-pre-revaluation-${stamp}.sqlite`)
          .replace(/'/g, "''");
        db.exec(`VACUUM INTO '${backupPath}'`);
      } catch (err) {
        console.warn('Pre-Revaluation DB backup skipped:', err instanceof Error ? err.message : err);
      }
    }
    db.exec('PRAGMA foreign_keys = OFF;');
    db.exec('BEGIN IMMEDIATE');
    try {
      db.exec(`
        CREATE TABLE exam_fees_reval_mig (
          id TEXT PRIMARY KEY,
          receipt_id TEXT NOT NULL,
          receipt_no TEXT NOT NULL DEFAULT '',
          receipt_date TEXT NOT NULL DEFAULT '',
          academic_year TEXT NOT NULL DEFAULT '',
          fee_head TEXT NOT NULL CHECK(fee_head IN ('Exam Fee', 'UG Exam Fee', 'UG Supply Fee', 'Revaluation Fee')),
          fee_type TEXT NOT NULL CHECK(fee_type IN ('Regular', 'Supplementary', 'Revaluation')),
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
          capture TEXT NOT NULL DEFAULT 'live',
          received_at TEXT NOT NULL DEFAULT '',
          timing_classification TEXT NOT NULL DEFAULT 'Historical',
          classification TEXT NOT NULL DEFAULT 'Unallocated',
          classification_reason TEXT NOT NULL DEFAULT '',
          historical_override INTEGER NOT NULL DEFAULT 0,
          cleanup_batch_id TEXT NOT NULL DEFAULT '',
          deleted_at TEXT DEFAULT NULL,
          deleted_by TEXT NOT NULL DEFAULT '',
          delete_reason TEXT NOT NULL DEFAULT '',
          restored_at TEXT NOT NULL DEFAULT '',
          restored_by TEXT NOT NULL DEFAULT '',
          synced_at TEXT NOT NULL,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          UNIQUE(receipt_id, fee_head)
        );
        INSERT INTO exam_fees_reval_mig (
          id, receipt_id, receipt_no, receipt_date, academic_year,
          fee_head, fee_type, amount, payment_mode, payment_ref,
          counter, roll_no, student_name, father_name, course,
          batch, fee_student_id, matched_student_id, matched, source,
          capture, received_at, timing_classification, classification,
          classification_reason, historical_override, cleanup_batch_id,
          deleted_at, deleted_by, delete_reason, restored_at, restored_by,
          synced_at, created_at, updated_at
        )
        SELECT
          id, receipt_id, receipt_no, receipt_date, academic_year,
          fee_head, fee_type, amount, payment_mode, payment_ref,
          counter, roll_no, student_name, father_name, course,
          batch, fee_student_id, matched_student_id, matched, source,
          capture, received_at, timing_classification, classification,
          classification_reason, historical_override, cleanup_batch_id,
          deleted_at, deleted_by, delete_reason, restored_at, restored_by,
          synced_at, created_at, updated_at
        FROM exam_fees;
        DROP TABLE exam_fees;
        ALTER TABLE exam_fees_reval_mig RENAME TO exam_fees;
        CREATE INDEX IF NOT EXISTS idx_exam_fees_roll_no ON exam_fees(roll_no);
        CREATE INDEX IF NOT EXISTS idx_exam_fees_ay_type ON exam_fees(academic_year, fee_type);
        CREATE INDEX IF NOT EXISTS idx_exam_fees_date ON exam_fees(receipt_date DESC);
        CREATE INDEX IF NOT EXISTS idx_exam_fees_matched ON exam_fees(matched);
        CREATE INDEX IF NOT EXISTS idx_exam_fees_deleted ON exam_fees(deleted_at);
      `);
      db.exec('COMMIT');
    } catch (err) {
      try {
        db.exec('ROLLBACK');
      } catch {
        // ignore
      }
      throw err;
    } finally {
      db.exec('PRAGMA foreign_keys = ON;');
    }
  }

  db.exec(`
    CREATE TABLE IF NOT EXISTS revaluation_applications (
      id TEXT PRIMARY KEY,
      notification_id TEXT NOT NULL,
      student_id TEXT NOT NULL,
      roll_no TEXT NOT NULL,
      course TEXT NOT NULL DEFAULT '',
      batch TEXT NOT NULL DEFAULT '',
      semesters_json TEXT NOT NULL DEFAULT '[]',
      selected_papers_json TEXT NOT NULL DEFAULT '[]',
      subject_count INTEGER NOT NULL DEFAULT 0,
      fee_per_subject REAL NOT NULL DEFAULT 1000,
      fee_due REAL NOT NULL DEFAULT 0,
      fee_paid REAL NOT NULL DEFAULT 0,
      status TEXT NOT NULL DEFAULT 'Applied' CHECK(status IN ('Applied', 'Paid', 'Acknowledged', 'Withdrawn')),
      acknowledgement_no TEXT NOT NULL DEFAULT '',
      verification_token TEXT NOT NULL DEFAULT '',
      issued_by TEXT NOT NULL DEFAULT '',
      issued_at TEXT NOT NULL DEFAULT '',
      notes TEXT NOT NULL DEFAULT '',
      created_by TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      UNIQUE(notification_id, student_id),
      FOREIGN KEY (notification_id) REFERENCES exam_notifications(id) ON DELETE CASCADE
    );

    CREATE INDEX IF NOT EXISTS idx_reval_app_notif_stu
      ON revaluation_applications(notification_id, student_id, status);
    CREATE INDEX IF NOT EXISTS idx_reval_app_roll
      ON revaluation_applications(roll_no);

    CREATE TABLE IF NOT EXISTS revaluation_payment_allocations (
      id TEXT PRIMARY KEY,
      exam_fee_id TEXT NOT NULL,
      application_id TEXT NOT NULL,
      notification_id TEXT NOT NULL,
      student_id TEXT NOT NULL,
      allocated_amount REAL NOT NULL DEFAULT 0,
      match_mode TEXT NOT NULL DEFAULT 'auto' CHECK(match_mode IN ('auto', 'manual')),
      allocated_by TEXT NOT NULL DEFAULT 'system',
      notes TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL DEFAULT 'active' CHECK(status IN ('active', 'unlinked')),
      unlink_reason TEXT NOT NULL DEFAULT '',
      unlinked_by TEXT NOT NULL DEFAULT '',
      unlinked_at TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      FOREIGN KEY (exam_fee_id) REFERENCES exam_fees(id) ON DELETE CASCADE,
      FOREIGN KEY (application_id) REFERENCES revaluation_applications(id) ON DELETE CASCADE,
      FOREIGN KEY (notification_id) REFERENCES exam_notifications(id) ON DELETE CASCADE
    );

    CREATE INDEX IF NOT EXISTS idx_reval_alloc_fee
      ON revaluation_payment_allocations(exam_fee_id, status);
    CREATE INDEX IF NOT EXISTS idx_reval_alloc_app
      ON revaluation_payment_allocations(application_id, status);
    CREATE INDEX IF NOT EXISTS idx_reval_alloc_notif_stu
      ON revaluation_payment_allocations(notification_id, student_id, status);
    CREATE UNIQUE INDEX IF NOT EXISTS idx_reval_alloc_active_uniq
      ON revaluation_payment_allocations(exam_fee_id, application_id)
      WHERE status = 'active';

    CREATE TABLE IF NOT EXISTS revaluation_acknowledgements (
      id TEXT PRIMARY KEY,
      acknowledgement_no TEXT NOT NULL UNIQUE,
      verification_token TEXT NOT NULL UNIQUE,
      notification_id TEXT NOT NULL,
      application_id TEXT NOT NULL,
      student_id TEXT NOT NULL,
      roll_no TEXT NOT NULL,
      semesters_json TEXT NOT NULL DEFAULT '[]',
      selected_papers_json TEXT NOT NULL DEFAULT '[]',
      fee_per_subject REAL NOT NULL DEFAULT 1000,
      total_fee_due REAL NOT NULL DEFAULT 0,
      total_fee_paid REAL NOT NULL DEFAULT 0,
      receipt_nos_json TEXT NOT NULL DEFAULT '[]',
      transaction_ids_json TEXT NOT NULL DEFAULT '[]',
      issued_by TEXT NOT NULL DEFAULT '',
      issued_at TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'Issued' CHECK(status IN ('Issued', 'Voided')),
      voided_by TEXT NOT NULL DEFAULT '',
      voided_at TEXT NOT NULL DEFAULT '',
      void_reason TEXT NOT NULL DEFAULT '',
      hidden_at TEXT DEFAULT NULL,
      hidden_by TEXT NOT NULL DEFAULT '',
      hide_reason TEXT NOT NULL DEFAULT '',
      replaces_ack_id TEXT NOT NULL DEFAULT '',
      replaces_ack_no TEXT NOT NULL DEFAULT '',
      FOREIGN KEY (notification_id) REFERENCES exam_notifications(id) ON DELETE CASCADE,
      FOREIGN KEY (application_id) REFERENCES revaluation_applications(id) ON DELETE CASCADE
    );

    CREATE INDEX IF NOT EXISTS idx_reval_ack_notif_stu
      ON revaluation_acknowledgements(notification_id, student_id, status);
    CREATE INDEX IF NOT EXISTS idx_reval_ack_hidden
      ON revaluation_acknowledgements(notification_id, status, hidden_at);

    CREATE TABLE IF NOT EXISTS automation_runs (
      id TEXT PRIMARY KEY,
      job_key TEXT NOT NULL,
      title TEXT NOT NULL,
      trigger_source TEXT NOT NULL DEFAULT 'manual',
      actor_username TEXT NOT NULL DEFAULT 'system',
      status TEXT NOT NULL DEFAULT 'applied' CHECK(status IN ('applied', 'reverted', 'partial_reverted')),
      summary TEXT NOT NULL DEFAULT '',
      affected_count INTEGER NOT NULL DEFAULT 0,
      reverted_at TEXT DEFAULT NULL,
      reverted_by TEXT NOT NULL DEFAULT '',
      revert_reason TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_automation_runs_created
      ON automation_runs(created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_automation_runs_status
      ON automation_runs(status, created_at DESC);

    CREATE TABLE IF NOT EXISTS automation_run_items (
      id TEXT PRIMARY KEY,
      run_id TEXT NOT NULL,
      entity_type TEXT NOT NULL CHECK(entity_type IN ('student', 'exam_fee')),
      entity_id TEXT NOT NULL,
      entity_label TEXT NOT NULL DEFAULT '',
      action_label TEXT NOT NULL DEFAULT '',
      before_json TEXT NOT NULL,
      after_json TEXT NOT NULL,
      reverted INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      FOREIGN KEY (run_id) REFERENCES automation_runs(id) ON DELETE CASCADE
    );

    CREATE INDEX IF NOT EXISTS idx_automation_items_run
      ON automation_run_items(run_id, reverted);

    CREATE TABLE IF NOT EXISTS automation_settings (
      key TEXT PRIMARY KEY,
      value_json TEXT NOT NULL,
      updated_by TEXT NOT NULL DEFAULT 'system',
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS daily_summaries (
      summary_date TEXT PRIMARY KEY,
      payload_json TEXT NOT NULL,
      generated_by TEXT NOT NULL DEFAULT 'system',
      generated_at TEXT NOT NULL
    );
  `);
}

// Idempotent Stage 1 Migration: Stable internal student_id identity, nullable reg_no, identifiers, fee_match_reviews, and first_year_upload_batches
{
  const stuCols = db.prepare('PRAGMA table_info(students)').all() as unknown as Array<{
    name: string;
    notnull: number;
  }>;
  const regCol = stuCols.find((c) => c.name === 'reg_no');
  const colNames = new Set(stuCols.map((c) => c.name));
  const needsStudentRebuild =
    regCol?.notnull === 1 ||
    !colNames.has('admission_no') ||
    !colNames.has('aadhaar_enc') ||
    !colNames.has('aadhaar_last4') ||
    !colNames.has('aadhaar_hmac') ||
    !colNames.has('aadhaar_consent_note');

  const hasIdentifiersTable = Boolean(
    db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='identifiers'").get(),
  );
  const hasMatchReviewsTable = Boolean(
    db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='fee_match_reviews'").get(),
  );
  const hasFirstYearBatchesTable = Boolean(
    db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='first_year_upload_batches'").get(),
  );

  if (
    DB_EXISTED_BEFORE_OPEN &&
    (needsStudentRebuild || !hasIdentifiersTable || !hasMatchReviewsTable || !hasFirstYearBatchesTable)
  ) {
    try {
      const backupDir = path.join(path.dirname(DB_FILE), 'backups');
      fs.mkdirSync(backupDir, { recursive: true });
      const stamp = new Date().toISOString().replace(/[:.]/g, '-');
      const backupPath = path.join(backupDir, `rgil-pre-aadhaar-identity-${stamp}.sqlite`).replace(/'/g, "''");
      db.exec(`VACUUM INTO '${backupPath}'`);
    } catch (err) {
      console.warn('Pre-identity-migration DB backup skipped:', err instanceof Error ? err.message : err);
    }
  }

  if (needsStudentRebuild) {
    db.exec('PRAGMA foreign_keys = OFF;');
    db.exec('BEGIN IMMEDIATE');
    try {
      const hasAdmCol = colNames.has('admission_no');
      const hasEncCol = colNames.has('aadhaar_enc');
      const hasLast4Col = colNames.has('aadhaar_last4');
      const hasHmacCol = colNames.has('aadhaar_hmac');
      const hasConsentCol = colNames.has('aadhaar_consent_note');
      db.exec(`
        CREATE TABLE students_identity_mig (
          id TEXT PRIMARY KEY,
          reg_no TEXT DEFAULT NULL,
          admission_no TEXT NOT NULL DEFAULT '',
          aadhaar_enc TEXT NOT NULL DEFAULT '',
          aadhaar_last4 TEXT NOT NULL DEFAULT '',
          aadhaar_hmac TEXT NOT NULL DEFAULT '',
          aadhaar_consent_note TEXT NOT NULL DEFAULT '',
          course TEXT NOT NULL,
          batch TEXT NOT NULL,
          status TEXT NOT NULL,
          deleted INTEGER NOT NULL DEFAULT 0,
          data_json TEXT NOT NULL,
          owner_id TEXT,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );
        INSERT INTO students_identity_mig (
          id, reg_no, admission_no, aadhaar_enc, aadhaar_last4, aadhaar_hmac, aadhaar_consent_note,
          course, batch, status, deleted, data_json, owner_id, created_at, updated_at
        )
        SELECT
          id,
          CASE WHEN TRIM(COALESCE(reg_no, '')) = '' THEN NULL ELSE TRIM(reg_no) END,
          ${hasAdmCol ? "COALESCE(admission_no, '')" : "''"},
          ${hasEncCol ? "COALESCE(aadhaar_enc, '')" : "''"},
          ${hasLast4Col ? "COALESCE(aadhaar_last4, '')" : "''"},
          ${hasHmacCol ? "COALESCE(aadhaar_hmac, '')" : "''"},
          ${hasConsentCol ? "COALESCE(aadhaar_consent_note, '')" : "''"},
          course, batch, status, deleted, data_json, owner_id, created_at, updated_at
        FROM students;
        DROP TABLE students;
        ALTER TABLE students_identity_mig RENAME TO students;
      `);
      db.exec('COMMIT');
    } catch (err) {
      try {
        db.exec('ROLLBACK');
      } catch {
        // ignore
      }
      throw err;
    } finally {
      db.exec('PRAGMA foreign_keys = ON;');
    }
  }

  db.exec(`
    CREATE INDEX IF NOT EXISTS idx_students_reg_no ON students(reg_no);
    CREATE INDEX IF NOT EXISTS idx_students_admission_no ON students(admission_no);
    CREATE INDEX IF NOT EXISTS idx_students_aadhaar_hmac ON students(aadhaar_hmac);
    CREATE INDEX IF NOT EXISTS idx_students_deleted ON students(deleted);
    CREATE INDEX IF NOT EXISTS idx_students_deleted_course_batch ON students(deleted, course, batch);
    CREATE INDEX IF NOT EXISTS idx_students_deleted_status ON students(deleted, status);

    CREATE TABLE IF NOT EXISTS identifiers (
      id TEXT PRIMARY KEY,
      student_id TEXT NOT NULL,
      type TEXT NOT NULL CHECK(type IN ('admission_no', 'register_no', 'aadhaar', 'aadhaar_variant', 'fee_counter_roll')),
      lookup_hash TEXT NOT NULL,
      value_enc TEXT NOT NULL DEFAULT '',
      last4 TEXT NOT NULL DEFAULT '',
      source TEXT NOT NULL DEFAULT 'system',
      created_at TEXT NOT NULL,
      is_primary INTEGER NOT NULL DEFAULT 0,
      UNIQUE(type, lookup_hash),
      FOREIGN KEY (student_id) REFERENCES students(id) ON DELETE CASCADE
    );

    CREATE INDEX IF NOT EXISTS idx_identifiers_student_id ON identifiers(student_id);
    CREATE INDEX IF NOT EXISTS idx_identifiers_lookup ON identifiers(type, lookup_hash);

    CREATE TABLE IF NOT EXISTS fee_match_reviews (
      id TEXT PRIMARY KEY,
      exam_fee_id TEXT NOT NULL UNIQUE,
      receipt_id TEXT NOT NULL DEFAULT '',
      receipt_no TEXT NOT NULL DEFAULT '',
      receipt_date TEXT NOT NULL DEFAULT '',
      fee_head TEXT NOT NULL DEFAULT '',
      fee_type TEXT NOT NULL DEFAULT '',
      amount REAL NOT NULL DEFAULT 0,
      entered_kind TEXT NOT NULL DEFAULT 'unknown',
      entered_masked TEXT NOT NULL DEFAULT '',
      entered_value_enc TEXT NOT NULL DEFAULT '',
      entered_value_hmac TEXT NOT NULL DEFAULT '',
      verhoeff_valid INTEGER,
      student_name TEXT NOT NULL DEFAULT '',
      father_name TEXT NOT NULL DEFAULT '',
      course TEXT NOT NULL DEFAULT '',
      batch TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL DEFAULT 'pending_review' CHECK(status IN ('auto_linked', 'pending_review', 'conflict', 'confirmed', 'rejected', 'unmatched')),
      matched_student_id TEXT NOT NULL DEFAULT '',
      match_method TEXT NOT NULL DEFAULT '',
      aadhaar_distance INTEGER,
      name_score REAL,
      father_score REAL,
      course_batch_match INTEGER,
      conflict_reason TEXT NOT NULL DEFAULT '',
      candidates_json TEXT NOT NULL DEFAULT '[]',
      resolved_by TEXT NOT NULL DEFAULT '',
      resolved_at TEXT NOT NULL DEFAULT '',
      resolution_note TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      FOREIGN KEY (exam_fee_id) REFERENCES exam_fees(id) ON DELETE CASCADE
    );

    CREATE INDEX IF NOT EXISTS idx_fee_match_reviews_status ON fee_match_reviews(status, updated_at DESC);
    CREATE INDEX IF NOT EXISTS idx_fee_match_reviews_student ON fee_match_reviews(matched_student_id);

    CREATE TABLE IF NOT EXISTS first_year_upload_batches (
      id TEXT PRIMARY KEY,
      file_name TEXT NOT NULL DEFAULT '',
      imported_count INTEGER NOT NULL DEFAULT 0,
      student_ids_json TEXT NOT NULL DEFAULT '[]',
      created_by TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL,
      undone_at TEXT DEFAULT NULL,
      undone_by TEXT NOT NULL DEFAULT '',
      undo_reason TEXT NOT NULL DEFAULT ''
    );

    CREATE INDEX IF NOT EXISTS idx_first_year_batches_created ON first_year_upload_batches(created_at DESC);
  `);

  // Idempotent backfill of active students into identifiers & encrypted Aadhaar (never fails startup if AADHAAR_KEY is unset)
  const existingStudents = db
    .prepare('SELECT id, reg_no, admission_no, aadhaar_enc, aadhaar_last4, aadhaar_hmac, data_json, created_at FROM students WHERE deleted = 0')
    .all() as unknown as Array<{
    id: string;
    reg_no: string | null;
    admission_no: string;
    aadhaar_enc: string;
    aadhaar_last4: string;
    aadhaar_hmac: string;
    data_json: string;
    created_at: string;
  }>;

  const insertIdentifierStmt = db.prepare(`
    INSERT INTO identifiers (id, student_id, type, lookup_hash, value_enc, last4, source, created_at, is_primary)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(type, lookup_hash) DO NOTHING
  `);
  const updateStuColsStmt = db.prepare(`
    UPDATE students
    SET admission_no = ?, aadhaar_enc = ?, aadhaar_last4 = ?, aadhaar_hmac = ?, data_json = ?
    WHERE id = ?
  `);

  const keyReady = isAadhaarKeyConfigured();
  const nowIso = new Date().toISOString();
  db.exec('BEGIN IMMEDIATE');
  try {
    db.prepare('DELETE FROM identifiers WHERE student_id IN (SELECT id FROM students WHERE deleted = 1)').run();
    for (const s of existingStudents) {
      let parsed: Record<string, unknown> = {};
      try {
        parsed = JSON.parse(s.data_json) as Record<string, unknown>;
      } catch {
        parsed = {};
      }
      const regNo = String(s.reg_no || '').trim();
      const admissionNo = String(s.admission_no || parsed.admissionNo || '').trim();
      let aadhaarEnc = String(s.aadhaar_enc || '');
      let aadhaarLast4 = String(s.aadhaar_last4 || '');
      let aadhaarHmac = String(s.aadhaar_hmac || '');
      let jsonDirty = false;

      if (regNo) {
        const regHash = computeIdentifierLookupHash('register_no', regNo);
        if (regHash) {
          insertIdentifierStmt.run(
            `id_${crypto.randomUUID()}`,
            s.id,
            'register_no',
            regHash,
            '',
            regNo.slice(-4),
            'migration',
            s.created_at || nowIso,
            1,
          );
        }
      }

      if (admissionNo) {
        const admHash = computeIdentifierLookupHash('admission_no', admissionNo);
        if (admHash) {
          insertIdentifierStmt.run(
            `id_${crypto.randomUUID()}`,
            s.id,
            'admission_no',
            admHash,
            '',
            admissionNo.slice(-4),
            'migration',
            s.created_at || nowIso,
            regNo ? 0 : 1,
          );
        }
      }

      const rawAadhaarField = String(parsed.aadhaarMasked || '').trim();
      const rawDigits = !isMaskedAadhaarFormat(rawAadhaarField) ? extractTwelveDigits(rawAadhaarField) : '';
      if (rawDigits && keyReady) {
        if (!aadhaarEnc) aadhaarEnc = encryptAadhaar(rawDigits);
        aadhaarLast4 = rawDigits.slice(-4);
        aadhaarHmac = computeIdentifierLookupHash('aadhaar', rawDigits);
        insertIdentifierStmt.run(
          `id_${crypto.randomUUID()}`,
          s.id,
          'aadhaar',
          aadhaarHmac,
          aadhaarEnc,
          aadhaarLast4,
          'migration',
          s.created_at || nowIso,
          0,
        );
        parsed.aadhaarMasked = maskAadhaar(rawDigits);
        jsonDirty = true;
      } else if (aadhaarHmac && keyReady) {
        insertIdentifierStmt.run(
          `id_${crypto.randomUUID()}`,
          s.id,
          'aadhaar',
          aadhaarHmac,
          aadhaarEnc,
          aadhaarLast4,
          'migration',
          s.created_at || nowIso,
          0,
        );
      }

      if (
        admissionNo !== String(s.admission_no || '') ||
        aadhaarEnc !== String(s.aadhaar_enc || '') ||
        aadhaarLast4 !== String(s.aadhaar_last4 || '') ||
        aadhaarHmac !== String(s.aadhaar_hmac || '') ||
        jsonDirty
      ) {
        updateStuColsStmt.run(
          admissionNo,
          aadhaarEnc,
          aadhaarLast4,
          aadhaarHmac,
          JSON.stringify(parsed),
          s.id,
        );
      }
    }
    db.exec('COMMIT');
  } catch (err) {
    try {
      db.exec('ROLLBACK');
    } catch {
      // ignore
    }
    throw err;
  }
}

// Idempotent Stage 2 Migration: walk-in entry_kind, receipt_no+fee_head+counter index, and reg_no_mapping_batches
{
  const efCols = db.prepare('PRAGMA table_info(exam_fees)').all() as unknown as Array<{ name: string }>;
  const efColSet = new Set(efCols.map((c) => c.name));
  const fmrCols = db.prepare('PRAGMA table_info(fee_match_reviews)').all() as unknown as Array<{ name: string }>;
  const fmrColSet = new Set(fmrCols.map((c) => c.name));
  const hasRegNoMappingBatches = Boolean(
    db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='reg_no_mapping_batches'").get(),
  );

  const needsStage2Backup =
    !efColSet.has('entry_kind') ||
    !fmrColSet.has('entry_kind') ||
    !hasRegNoMappingBatches;

  if (DB_EXISTED_BEFORE_OPEN && needsStage2Backup) {
    try {
      const backupDir = path.join(path.dirname(DB_FILE), 'backups');
      fs.mkdirSync(backupDir, { recursive: true });
      const stamp = new Date().toISOString().replace(/[:.]/g, '-');
      const backupPath = path.join(backupDir, `rgil-pre-stage2-aadhaar-${stamp}.sqlite`).replace(/'/g, "''");
      db.exec(`VACUUM INTO '${backupPath}'`);
    } catch (err) {
      console.warn('Pre-Stage-2 DB backup skipped:', err instanceof Error ? err.message : err);
    }
  }

  if (!efColSet.has('entry_kind')) {
    db.exec("ALTER TABLE exam_fees ADD COLUMN entry_kind TEXT NOT NULL DEFAULT 'regular';");
  }
  if (!fmrColSet.has('entry_kind')) {
    db.exec("ALTER TABLE fee_match_reviews ADD COLUMN entry_kind TEXT NOT NULL DEFAULT 'regular';");
  }

  db.exec(`
    CREATE INDEX IF NOT EXISTS idx_exam_fees_receipt_head_counter ON exam_fees(receipt_no, fee_head, counter);
    CREATE INDEX IF NOT EXISTS idx_exam_fees_entry_kind ON exam_fees(entry_kind);

    CREATE TABLE IF NOT EXISTS reg_no_mapping_batches (
      id TEXT PRIMARY KEY,
      file_name TEXT NOT NULL DEFAULT '',
      matched_count INTEGER NOT NULL DEFAULT 0,
      items_json TEXT NOT NULL DEFAULT '[]',
      created_by TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL,
      undone_at TEXT DEFAULT NULL,
      undone_by TEXT NOT NULL DEFAULT '',
      undo_reason TEXT NOT NULL DEFAULT ''
    );

    CREATE INDEX IF NOT EXISTS idx_reg_no_mapping_batches_created ON reg_no_mapping_batches(created_at DESC);
  `);
}

// Idempotent Migration: Exact-fit allocation confirmation columns, exam_fees.semester_hint, and auto-ack prefs seed
{
  const allocCols = db
    .prepare('PRAGMA table_info(exam_fee_allocations)')
    .all() as unknown as Array<{ name: string }>;
  const allocColSet = new Set(allocCols.map((c) => c.name));
  const efCols2 = db
    .prepare('PRAGMA table_info(exam_fees)')
    .all() as unknown as Array<{ name: string }>;
  const efColSet2 = new Set(efCols2.map((c) => c.name));

  const needsAllocOrFeeCols =
    !allocColSet.has('needs_confirmation') ||
    !allocColSet.has('confirmation_reason') ||
    !allocColSet.has('confirmed_by') ||
    !allocColSet.has('confirmed_at') ||
    !efColSet2.has('semester_hint');

  if (DB_EXISTED_BEFORE_OPEN && DB_FILE !== ':memory:' && needsAllocOrFeeCols) {
    try {
      const backupDir = path.join(path.dirname(DB_FILE), 'backups');
      fs.mkdirSync(backupDir, { recursive: true });
      const stamp = new Date().toISOString().replace(/[:.]/g, '-');
      const backupPath = path
        .join(backupDir, `rgil-pre-exact-alloc-autoack-${stamp}.sqlite`)
        .replace(/'/g, "''");
      db.exec(`VACUUM INTO '${backupPath}'`);
    } catch (err) {
      console.warn(
        'Pre-exact-alloc-autoack DB backup skipped:',
        err instanceof Error ? err.message : err,
      );
    }
  }

  if (!allocColSet.has('needs_confirmation')) {
    db.exec(
      'ALTER TABLE exam_fee_allocations ADD COLUMN needs_confirmation INTEGER NOT NULL DEFAULT 0;',
    );
  }
  if (!allocColSet.has('confirmation_reason')) {
    db.exec(
      "ALTER TABLE exam_fee_allocations ADD COLUMN confirmation_reason TEXT NOT NULL DEFAULT '';",
    );
  }
  if (!allocColSet.has('confirmed_by')) {
    db.exec(
      "ALTER TABLE exam_fee_allocations ADD COLUMN confirmed_by TEXT NOT NULL DEFAULT '';",
    );
  }
  if (!allocColSet.has('confirmed_at')) {
    db.exec(
      "ALTER TABLE exam_fee_allocations ADD COLUMN confirmed_at TEXT NOT NULL DEFAULT '';",
    );
  }
  if (!efColSet2.has('semester_hint')) {
    db.exec('ALTER TABLE exam_fees ADD COLUMN semester_hint INTEGER DEFAULT NULL;');
  }

  db.exec(
    'CREATE INDEX IF NOT EXISTS idx_exam_alloc_needs_conf ON exam_fee_allocations(notification_id, status, needs_confirmation);',
  );

  // Idempotently seed autoIssueAckWhenPaid + autoIssueAckEnabledSince in automation_settings
  const prefsRow = db
    .prepare("SELECT value_json FROM automation_settings WHERE key = 'prefs'")
    .get() as unknown as { value_json?: string } | undefined;
  let parsedPrefs: Record<string, unknown> = {};
  if (prefsRow?.value_json) {
    try {
      parsedPrefs = JSON.parse(prefsRow.value_json) as Record<string, unknown>;
    } catch {
      parsedPrefs = {};
    }
  }
  const hasAutoFlag = typeof parsedPrefs.autoIssueAckWhenPaid === 'boolean';
  const hasEnabledSince =
    typeof parsedPrefs.autoIssueAckEnabledSince === 'string' &&
    parsedPrefs.autoIssueAckEnabledSince.trim().length > 0;
  if (!prefsRow || !hasAutoFlag || !hasEnabledSince) {
    const nowIso = new Date().toISOString();
    const seededPrefs: Record<string, unknown> = {
      autoLinkFeesOnStudentSave: true,
      autoSyncStaleClassifications: true,
      dailySummaryEnabled: true,
      autoLinkNameThreshold: 0.85,
      walkinExactNameThreshold: 0.7,
      walkinConflictNameThreshold: 0.5,
      walkinTypoNameThreshold: 0.9,
      pendingRegNoMaxDays: 30,
      unmatchedWalkinMaxDays: 3,
      ...parsedPrefs,
      autoIssueAckWhenPaid: hasAutoFlag ? parsedPrefs.autoIssueAckWhenPaid : true,
      autoIssueAckEnabledSince: hasEnabledSince
        ? parsedPrefs.autoIssueAckEnabledSince
        : nowIso,
    };
    db.prepare(
      `INSERT INTO automation_settings (key, value_json, updated_by, updated_at)
       VALUES ('prefs', ?, 'system', ?)
       ON CONFLICT(key) DO UPDATE SET
         value_json = excluded.value_json,
         updated_at = excluded.updated_at`,
    ).run(JSON.stringify(seededPrefs), nowIso);
  }

  // Idempotent Stage 2 Migration: fee_head as strict source-of-truth (fee_type_note) + speed/concurrency indexes
  if (!efColSet2.has('fee_type_note')) {
    if (DB_EXISTED_BEFORE_OPEN && DB_FILE !== ':memory:') {
      try {
        const backupDir = path.join(path.dirname(DB_FILE), 'backups');
        fs.mkdirSync(backupDir, { recursive: true });
        const stamp = new Date().toISOString().replace(/[:.]/g, '-');
        const backupPath = path
          .join(backupDir, `rgil-pre-stage2-feehead-${stamp}.sqlite`)
          .replace(/'/g, "''");
        db.exec(`VACUUM INTO '${backupPath}'`);
      } catch (err) {
        console.warn(
          'Pre-Stage-2 feehead DB backup skipped:',
          err instanceof Error ? err.message : err,
        );
      }
    }
    db.exec("ALTER TABLE exam_fees ADD COLUMN fee_type_note TEXT NOT NULL DEFAULT '';");
  }

  // Idempotently repair any historical rows where fee_type disagrees with fee_head
  db.exec(`
    UPDATE exam_fees
    SET
      fee_type_note = CASE
        WHEN TRIM(COALESCE(fee_type_note, '')) != '' THEN fee_type_note
        ELSE 'Fee type corrected from "' || fee_type || '" to "Regular" based on fee head "' || fee_head || '" during startup migration.'
      END,
      fee_type = 'Regular'
    WHERE fee_head IN ('Exam Fee', 'UG Exam Fee') AND fee_type != 'Regular';

    UPDATE exam_fees
    SET
      fee_type_note = CASE
        WHEN TRIM(COALESCE(fee_type_note, '')) != '' THEN fee_type_note
        ELSE 'Fee type corrected from "' || fee_type || '" to "Supplementary" based on fee head "' || fee_head || '" during startup migration.'
      END,
      fee_type = 'Supplementary'
    WHERE fee_head = 'UG Supply Fee' AND fee_type != 'Supplementary';

    UPDATE exam_fees
    SET
      fee_type_note = CASE
        WHEN TRIM(COALESCE(fee_type_note, '')) != '' THEN fee_type_note
        ELSE 'Fee type corrected from "' || fee_type || '" to "Revaluation" based on fee head "' || fee_head || '" during startup migration.'
      END,
      fee_type = 'Revaluation'
    WHERE fee_head = 'Revaluation Fee' AND fee_type != 'Revaluation';
  `);

  // Performance indexes for O(1)/indexed fee push, eligibility, counter status, and registration lookups
  db.exec(`
    CREATE INDEX IF NOT EXISTS idx_exam_fees_deleted_receipt_head
      ON exam_fees(deleted_at, receipt_id, fee_head);
    CREATE INDEX IF NOT EXISTS idx_exam_fees_deleted_rno_head_counter
      ON exam_fees(deleted_at, receipt_no, fee_head, counter);
    CREATE INDEX IF NOT EXISTS idx_exam_fees_matched_stu_date
      ON exam_fees(matched_student_id, deleted_at, receipt_date);
    CREATE INDEX IF NOT EXISTS idx_exam_fees_deleted_type_date
      ON exam_fees(deleted_at, fee_type, receipt_date DESC);
    CREATE INDEX IF NOT EXISTS idx_exam_fee_tombstones_active
      ON exam_fee_tombstones(active, receipt_no);
    CREATE INDEX IF NOT EXISTS idx_exam_registrations_notif_stu
      ON exam_registrations(notification_id, student_id);
    CREATE INDEX IF NOT EXISTS idx_exam_registrations_stu_notif
      ON exam_registrations(student_id, notification_id, status);
    CREATE INDEX IF NOT EXISTS idx_exam_ack_notif_stu_status
      ON exam_acknowledgements(notification_id, student_id, status);
    CREATE INDEX IF NOT EXISTS idx_results_student_sem
      ON results(student_id, semester);
    CREATE INDEX IF NOT EXISTS idx_results_reg_no
      ON results(reg_no);
  `);

  // Guard against duplicate Issued acknowledgements under concurrent pushes if table already has no duplicates
  try {
    const dupIssuedAck = db
      .prepare(
        `SELECT 1 FROM exam_acknowledgements
         WHERE status = 'Issued'
         GROUP BY notification_id, student_id
         HAVING COUNT(*) > 1
         LIMIT 1`,
      )
      .get();
    if (!dupIssuedAck) {
      db.exec(`
        CREATE UNIQUE INDEX IF NOT EXISTS idx_exam_ack_issued_uniq
          ON exam_acknowledgements(notification_id, student_id)
          WHERE status = 'Issued';
      `);
    }
  } catch (err) {
    console.warn('Unique Issued ack index skipped:', err instanceof Error ? err.message : err);
  }
}

// Idempotent paper_catalog seed (preserves existing staff configuration such as counts_for_fee)
{
  const seedStmt = db.prepare(`
    INSERT INTO paper_catalog (
      id, programme, course_key, semester, paper_code, paper_order,
      paper_name, official_label, paper_type, optional_group,
      counts_for_fee, max_internal, max_external, credits,
      created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(paper_code) DO NOTHING
  `);
  const nowIso = new Date().toISOString();
  db.exec('BEGIN IMMEDIATE');
  try {
    for (const p of SUBJECT_CATALOG_SEED) {
      seedStmt.run(
        `cat_${p.paperCode.toLowerCase()}`,
        p.programme,
        p.courseKey,
        p.semester,
        p.paperCode,
        p.paperOrder,
        p.paperName,
        p.officialLabel,
        p.paperType,
        p.optionalGroup,
        1,
        p.maxInternal,
        p.maxExternal,
        p.credits,
        nowIso,
        nowIso,
      );
    }
    // Business rule: all papers count for fees
    db.exec('UPDATE paper_catalog SET counts_for_fee = 1 WHERE counts_for_fee = 0');
    db.exec('COMMIT');
  } catch (err) {
    try {
      db.exec('ROLLBACK');
    } catch {
      // ignore
    }
    throw err;
  }
}

export const DB_PATH_RESOLVED = DB_FILE;

let txDepth = 0;
let savepointSeq = 0;

export function runInTransaction<T>(fn: () => T): T {
  if (txDepth === 0) {
    db.exec('BEGIN IMMEDIATE');
    txDepth = 1;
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
    } finally {
      txDepth = 0;
    }
  }

  const sp = `sp_${++savepointSeq}`;
  db.exec(`SAVEPOINT ${sp}`);
  txDepth += 1;
  try {
    const result = fn();
    db.exec(`RELEASE SAVEPOINT ${sp}`);
    return result;
  } catch (err) {
    try {
      db.exec(`ROLLBACK TO SAVEPOINT ${sp}`);
      db.exec(`RELEASE SAVEPOINT ${sp}`);
    } catch {
      // Ignore rollback error if savepoint no longer active
    }
    throw err;
  } finally {
    txDepth = Math.max(0, txDepth - 1);
  }
}

export function writeAuditLog(entry: {
  actorId?: string | null;
  actorUsername: string;
  actorRole: string;
  action: string;
  target?: string | null;
  details?: string | null;
  before?: unknown;
  after?: unknown;
  reason?: string | null;
  ipAddress?: string | null;
}): void {
  const serializeJson = (v: unknown): string | null => {
    if (v === undefined || v === null) return null;
    try {
      return JSON.stringify(v).slice(0, 4000);
    } catch {
      return null;
    }
  };
  const stmt = db.prepare(`
    INSERT INTO audit_logs (
      actor_id, actor_username, actor_role, action, target, details,
      before_json, after_json, reason, ip_address, created_at
    )
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  stmt.run(
    entry.actorId ?? null,
    String(entry.actorUsername || 'system').slice(0, 64),
    String(entry.actorRole || 'system').slice(0, 32),
    String(entry.action || 'UNKNOWN').slice(0, 80),
    entry.target ? String(entry.target).slice(0, 120) : null,
    entry.details ? String(entry.details).slice(0, 400) : null,
    serializeJson(entry.before),
    serializeJson(entry.after),
    entry.reason ? String(entry.reason).slice(0, 300) : null,
    entry.ipAddress ? String(entry.ipAddress).slice(0, 64) : null,
    new Date().toISOString(),
  );
}
