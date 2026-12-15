/**
 * Core types for the Modular 9-Layer Local AI Reasoning Architecture:
 * 1. LLM Reasoning Engine
 * 2. Intent & Response Mode Classifier (10 dynamic modes)
 * 3. Context Manager (structured conversation state & follow-up tracking)
 * 4. Dynamic Planning Engine
 * 5. General Tool Router
 * 6. Database Intelligence Layer (schema-aware dynamic parameterized read-only SQL)
 * 7. Document Intelligence Layer (PDF, DOCX, Excel, Image OCR, Text)
 * 8. Strict Validation Engine (condition checking, count cross-check, auto-retry)
 * 9. Adaptive Response Generator
 */

import type { UniversalStudentFilter } from '../localAiAnalytics.ts';

/** 10 Dynamic Response Modes supported by the Reasoning Engine */
export type AiResponseMode =
  | 'conversational'
  | 'knowledge'
  | 'database_query'
  | 'analytical'
  | 'document_intelligence'
  | 'task_execution'
  | 'calculation'
  | 'contextual_followup'
  | 'clarification'
  | 'mixed_reasoning';

/** Legacy & UI-friendly domain intent categories (kept backward-compatible) */
export type AiIntentCategory =
  | 'conversational'
  | 'general_knowledge'
  | 'curriculum'
  | 'student_search'
  | 'academic_analytics'
  | 'examination_query'
  | 'results_analysis'
  | 'data_verification'
  | 'document_analysis'
  | 'rag_knowledge'
  | 'report_generation'
  | 'comparison'
  | 'calculation'
  | 'clarification'
  | 'task_execution';

/** General-purpose backend tools dynamically selected by the Reasoning Engine */
export type AiToolName =
  | 'query_database'
  | 'analyze_data'
  | 'calculate'
  | 'conversation_recall'
  | 'prepare_task_output'
  | 'student_search'
  | 'database_analytics'
  | 'results_analysis'
  | 'examination_analysis'
  | 'curriculum_search'
  | 'data_verification'
  | 'rag_knowledge_search'
  | 'document_analysis'
  | 'report_generator'
  | 'general_knowledge';

export type DynamicFilterOp =
  | 'eq'
  | 'neq'
  | 'contains'
  | 'starts_with'
  | 'gt'
  | 'gte'
  | 'lt'
  | 'lte'
  | 'in'
  | 'is_null'
  | 'is_not_null';

export interface DynamicFilterCondition {
  field: string;
  op: DynamicFilterOp;
  value?: string | number | boolean | Array<string | number>;
  label?: string;
}

export type DynamicTableName =
  | 'students'
  | 'results'
  | 'exam_schedules'
  | 'readmission_orders'
  | 'readmission_history'
  | 'sync_logs';

export interface DynamicQuerySpec {
  table: DynamicTableName;
  operation: 'list' | 'count' | 'aggregate' | 'compare' | 'top' | 'distinct';
  conditions: DynamicFilterCondition[];
  groupBy?: string | null;
  metricField?: string | null;
  sortBy?: string | null;
  sortDir?: 'asc' | 'desc';
  limit?: number;
  offset?: number;
  includeDiscontinued?: boolean;
  projectionColumns?: string[];
  failedSubjectQuery?: string | null;
}

export interface ConversationContextState {
  lastMode: AiResponseMode;
  lastIntent: AiIntentCategory;
  lastQuestion: string;
  activeTable: DynamicTableName | null;
  activeConditions: DynamicFilterCondition[];
  activeCourse: 'B.A. LL.B. (5-Year)' | 'LL.B. (3-Year)' | null;
  activeBatch: string | null;
  activeSemester: number | null;
  activeProjectionColumns: string[];
  lastOffset: number;
  lastReturnedCount: number;
  lastTotalMatched: number;
  topicSummary: string;
}

export interface ValidationIssue {
  code:
    | 'unapplied_condition'
    | 'row_mismatch'
    | 'unavailable_field'
    | 'empty_filter_guard'
    | 'count_mismatch'
    | 'value_normalized'
    | 'ambiguous_value';
  severity: 'info' | 'warning' | 'error';
  message: string;
  field?: string;
}

export interface ValidationReport {
  passed: boolean;
  retried: boolean;
  checkedConditions: number;
  verifiedRows: number;
  totalMatched: number;
  unavailableFields: string[];
  issues: ValidationIssue[];
  summary: string;
}

export interface PrintableReportData {
  title: string;
  subtitle: string;
  generatedAt: string;
  columns: Array<{ key: string; label: string; align?: 'left' | 'right' | 'center' }>;
  rows: Array<Record<string, string | number>>;
  footerNote?: string;
}

export interface PendingConfirmationAction {
  actionType: 'modification' | 'destructive';
  title: string;
  description: string;
  warning: string;
  requiresSuperAdmin: boolean;
}

export interface DiscoveredColumnMeta {
  name: string;
  sqlType: string;
  nonNullCount?: number;
  sampleValues?: string[];
}

export interface DiscoveredJsonFieldMeta {
  key: string;
  populatedCount: number;
  coveragePct: number;
  valueType: 'string' | 'number' | 'boolean' | 'mixed';
  distinctCount: number;
  sampleValues: string[];
}

export interface DiscoveredTableSchema {
  table: string;
  rowCount: number;
  columns: DiscoveredColumnMeta[];
  jsonFields?: DiscoveredJsonFieldMeta[];
}

export interface DiscoveredDatabaseSchema {
  engine: 'sqlite';
  discoveredAt: string;
  tables: DiscoveredTableSchema[];
  relationships: string[];
  summaryLines: string[];
  liveCounts: {
    students: number;
    activeStudents: number;
    results: number;
    examSchedules: number;
    readmissionOrders: number;
    readmissionHistory: number;
    ragDocuments: number;
    ragChunks: number;
    learnedMemories: number;
  };
}

export interface SourceReference {
  id: string;
  title: string;
  sourceType:
    | 'database'
    | 'curriculum'
    | 'rag_document'
    | 'exam_schedule'
    | 'uploaded_document'
    | 'learned_memory'
    | 'offline_knowledge'
    | 'calculation'
    | 'conversation';
  section?: string;
  detail: string;
  confidence?: number;
}

export interface StructuredTable {
  title: string;
  subtitle?: string;
  columns: Array<{
    key: string;
    label: string;
    align?: 'left' | 'right' | 'center';
  }>;
  rows: Array<Record<string, string | number>>;
  collapsible?: boolean;
  defaultExpanded?: boolean;
}

export interface AiKeyMetric {
  label: string;
  value: string;
  sublabel?: string;
}

export interface StudentRecordHit {
  id: string;
  regNo: string;
  fullName: string;
  course: string;
  batch: string;
  gender: string;
  status: string;
  cgpa: number;
  percentage: number;
  studentClass: string;
  arrearsCount: number;
  scholarship: string;
  caste: string;
  specialCategory: string;
  admissionCategory: string;
  district: string;
  bloodGroup: string;
  transferStatus: string;
  extraFields?: Record<string, string | number>;
}

export interface DocumentAnalysisFinding {
  fileName: string;
  fileType: string;
  pageCount: number;
  wordCount: number;
  detectedDocumentType: string;
  confidence: number;
  extractedMetadata: Record<string, string>;
  matchedStudentsCount: number;
  unmatchedRegNos: string[];
  issues: string[];
  uncertainFields?: string[];
  previewText: string;
  verificationPreviewRequired?: boolean;
}

export interface PlannedToolStep {
  tool: AiToolName;
  purpose: string;
  params?: Record<string, unknown>;
}

export interface QueryPlan {
  mode: AiResponseMode;
  secondaryModes?: AiResponseMode[];
  intent: AiIntentCategory;
  confidence: number;
  reasoning: string;
  selectedTools: AiToolName[];
  toolSteps?: PlannedToolStep[];
  shouldShowStudentList: boolean;
  preferredOutputFormat?:
    | 'short_answer'
    | 'explanation'
    | 'table'
    | 'student_list'
    | 'summary'
    | 'comparison'
    | 'printable'
    | 'clarification'
    | 'confirmation';
  clarificationQuestion?: string | null;
  calculationExpression?: string | null;
  directAnswer?: string | null;
  dynamicQuery?: DynamicQuerySpec | null;
  requestedFields?: string[];
  wantsPrintable?: boolean;
  pendingConfirmation?: PendingConfirmationAction | null;
  resolvedQuery: string;
  usedConversationContext: boolean;
  carriedOverConditions?: DynamicFilterCondition[];
  courseHint: 'B.A. LL.B. (5-Year)' | 'LL.B. (3-Year)' | null;
  batchHint: string | null;
  semesterHint: number | null;
  studentFilters: UniversalStudentFilter;
  plannerEngine: 'ollama' | 'offline-planner' | 'learned-memory' | 'fast-path';
}

export interface ToolExecutionBundle {
  tool: AiToolName;
  ok: boolean;
  summary: string;
  methodology?: string;
  limitations?: string[];
  metrics?: AiKeyMetric[];
  tables?: StructuredTable[];
  students?: StudentRecordHit[];
  totalMatchedStudents?: number;
  appliedFilters?: UniversalStudentFilter;
  appliedDynamicQuery?: DynamicQuerySpec;
  validation?: ValidationReport;
  printableReport?: PrintableReportData;
  pendingConfirmation?: PendingConfirmationAction;
  sources: SourceReference[];
  documentFinding?: DocumentAnalysisFinding;
  rawContextForLlm: string;
}

export interface RagDocumentRecord {
  id: string;
  title: string;
  docType: string;
  sourceName: string;
  fileName: string;
  chunkCount: number;
  isSystem: boolean;
  indexedBy: string;
  createdAt: string;
  updatedAt: string;
  preview: string;
}

export interface RagRetrievalHit {
  chunkId: string;
  docId: string;
  docTitle: string;
  docType: string;
  sourceName: string;
  heading: string;
  chunkText: string;
  score: number;
  matchMethod: 'hybrid-vector' | 'bm25-offline';
}

export interface AiConversationRecord {
  id: string;
  userId: string;
  title: string;
  messageCount: number;
  createdAt: string;
  updatedAt: string;
}

export interface AiStoredMessage {
  id: string;
  conversationId: string;
  role: 'user' | 'assistant';
  content: string;
  intent: string;
  toolsUsed: string[];
  payload: AiAssistantResponsePayload | null;
  feedbackRating: number; // -1, 0, +1
  feedbackNote: string;
  createdAt: string;
}

export interface AiAssistantResponsePayload {
  conversationId: string;
  messageId: string;
  mode?: AiResponseMode;
  secondaryModes?: AiResponseMode[];
  intent: AiIntentCategory;
  toolsUsed: AiToolName[];
  engine: string;
  model: string;
  durationMs: number;
  answer: string;
  approachSummary?: string;
  methodology?: string;
  limitations?: string[];
  validation?: ValidationReport;
  metrics?: AiKeyMetric[];
  tables?: StructuredTable[];
  students?: StudentRecordHit[];
  totalMatchedStudents?: number;
  showStudentTable: boolean;
  appliedFilters?: Record<string, unknown>;
  contextState?: ConversationContextState;
  printableReport?: PrintableReportData;
  pendingConfirmation?: PendingConfirmationAction;
  clarificationSuggestedOptions?: string[];
  sources: SourceReference[];
  documentFinding?: DocumentAnalysisFinding;
  usedConversationContext?: boolean;
  memoriesUsed?: Array<{ id: string; kind: string; questionPattern: string }>;
  ollamaErrorKind?: 'ollama_offline' | 'model_unavailable' | 'inference_timeout' | null;
  perf?: {
    requestId: string;
    totalMs: number;
    fastPath: string | null;
    llmCalls: number;
    ollamaStatus: string;
    stages: Record<string, number | undefined>;
    cacheHits: Record<string, boolean>;
    retryCount: number;
    retryReasons: string[];
  };
}

export interface UploadedAttachmentInput {
  fileName: string;
  mimeType?: string;
  dataBase64: string;
}
