import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import * as XLSX from 'xlsx';
import {
  AlertCircle,
  BookOpen,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Copy,
  Cpu,
  Database,
  Download,
  ExternalLink,
  FileSpreadsheet,
  FileText,
  History,
  Loader2,
  MessageSquare,
  Paperclip,
  Plus,
  Printer,
  RefreshCw,
  Send,
  Settings,
  ShieldCheck,
  Sparkles,
  ThumbsDown,
  ThumbsUp,
  Trash2,
  Upload,
  X,
} from 'lucide-react';
import { useRecords } from '../context/RecordsContext';
import { generateBatchOptionsForCourse, isBatchValidForCourse } from '../data/aknuCatalog';

interface InstalledModelInfo {
  name: string;
  sizeBytes: number;
  parameterSize: string;
  quantization: string;
  modifiedAt: string;
}

interface LlmStatusState {
  online: boolean;
  baseUrl: string;
  configuredModel: string;
  activeModel: string;
  modelInstalled: boolean;
  installedModels: InstalledModelInfo[];
  recommendedModels: Array<{ name: string; sizeLabel: string; note: string }>;
  error: string | null;
  embeddingModel?: string | null;
  ragDocumentCount?: number;
  ragChunkCount?: number;
  dbProfile?: {
    totalStudents?: number;
    activeStudents?: number;
    totalResults?: number;
    totalExamSchedules?: number;
    learnedMemoryCount?: number;
  };
  schemaSummary?: {
    tableCount?: number;
    relationships?: string[];
  };
}

interface SourceReference {
  id: string;
  title: string;
  sourceType: string;
  section?: string;
  detail: string;
  confidence?: number;
}

interface StructuredTable {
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

interface AiKeyMetric {
  label: string;
  value: string;
  sublabel?: string;
}

interface StudentRecordHit {
  id: string;
  regNo: string;
  fullName: string;
  course: string;
  batch: string;
  gender: string;
  status: string;
  cgpa: number;
  percentage?: number;
  studentClass: string;
  arrearsCount: number;
  scholarship: string;
  caste: string;
  specialCategory: string;
  admissionCategory: string;
  district?: string;
  bloodGroup?: string;
  transferStatus?: string;
}

interface DocumentAnalysisFinding {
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
  previewText: string;
}

interface ValidationReportUi {
  passed: boolean;
  retried: boolean;
  checkedConditions: number;
  verifiedRows: number;
  totalMatched: number;
  unavailableFields: string[];
  summary: string;
}

interface PrintableReportUi {
  title: string;
  subtitle: string;
  generatedAt: string;
  columns: Array<{ key: string; label: string; align?: 'left' | 'right' | 'center' }>;
  rows: Array<Record<string, string | number>>;
  footerNote?: string;
}

interface PendingConfirmationUi {
  actionType: 'modification' | 'destructive';
  title: string;
  description: string;
  warning: string;
  requiresSuperAdmin: boolean;
}

interface AiAssistantResponsePayload {
  conversationId: string;
  messageId: string;
  mode?: string;
  secondaryModes?: string[];
  intent: string;
  toolsUsed: string[];
  engine: string;
  model: string;
  durationMs: number;
  answer: string;
  approachSummary?: string;
  methodology?: string;
  limitations?: string[];
  validation?: ValidationReportUi;
  metrics?: AiKeyMetric[];
  tables?: StructuredTable[];
  students?: StudentRecordHit[];
  totalMatchedStudents?: number;
  showStudentTable: boolean;
  appliedFilters?: Record<string, unknown>;
  printableReport?: PrintableReportUi;
  pendingConfirmation?: PendingConfirmationUi;
  clarificationSuggestedOptions?: string[];
  sources: SourceReference[];
  documentFinding?: DocumentAnalysisFinding;
  usedConversationContext?: boolean;
  memoriesUsed?: Array<{ id: string; kind: string; questionPattern: string }>;
}

interface ConversationSummary {
  id: string;
  title: string;
  messageCount: number;
  updatedAt: string;
}

interface StoredChatMessage {
  id: string;
  conversationId: string;
  role: 'user' | 'assistant';
  content: string;
  intent: string;
  toolsUsed: string[];
  payload: AiAssistantResponsePayload | null;
  feedbackRating: number;
  feedbackNote: string;
  createdAt: string;
  attachmentName?: string;
}

interface RagDocumentItem {
  id: string;
  title: string;
  docType: string;
  sourceName: string;
  fileName: string;
  chunkCount: number;
  isSystem: boolean;
  indexedBy: string;
  createdAt: string;
  preview: string;
}

interface DiscoveredSchemaData {
  engine: string;
  discoveredAt: string;
  tables: Array<{
    table: string;
    rowCount: number;
    columns: Array<{ name: string; sqlType: string; nonNullCount?: number; sampleValues?: string[] }>;
    jsonFields?: Array<{
      key: string;
      populatedCount: number;
      coveragePct: number;
      valueType: string;
      distinctCount: number;
      sampleValues: string[];
    }>;
  }>;
  relationships: string[];
  liveCounts?: Record<string, number>;
}

interface AiMemoryItem {
  id: string;
  kind: 'query_example' | 'term_rule' | 'insight_note';
  questionPattern: string;
  filters: Record<string, unknown>;
  ruleNote: string;
  useCount: number;
  createdBy: string;
  updatedAt: string;
}

type WorkspaceTab = 'chat' | 'reports' | 'knowledge' | 'schema' | 'setup';

const MODE_LABELS: Record<string, string> = {
  conversational: 'Conversational',
  knowledge: 'Knowledge',
  database_query: 'Database Query',
  analytical: 'Analytical',
  document_intelligence: 'Document Intelligence',
  task_execution: 'Task Execution',
  calculation: 'Calculation',
  contextual_followup: 'Contextual Follow-up',
  clarification: 'Clarification',
  mixed_reasoning: 'Mixed Reasoning',
};

const INTENT_LABELS: Record<string, string> = {
  conversational: 'Conversational',
  general_knowledge: 'Legal & General Knowledge',
  curriculum: 'Course & Curriculum',
  student_search: 'Student Directory',
  academic_analytics: 'Academic Analytics',
  examination_query: 'Examinations & Timetables',
  results_analysis: 'Results & Pass Analysis',
  data_verification: 'Data Verification',
  document_analysis: 'Document Analysis',
  rag_knowledge: 'Local Regulations & Knowledge',
  report_generation: 'Administrative Report',
  comparison: 'Comparative Analysis',
  calculation: 'Calculation',
  clarification: 'Clarification',
  task_execution: 'Task Execution',
};

const STARTER_PROMPTS: Array<{ category: string; prompt: string }> = [
  { category: 'Curriculum', prompt: 'How many subjects are there in the LL.B course?' },
  { category: 'Student Search', prompt: 'Show all LL.B students with zero arrears' },
  { category: 'Legal Knowledge', prompt: 'What is Bharatiya Nyaya Sanhita?' },
  { category: 'Comparison', prompt: 'Compare LL.B and B.A. LL.B average CGPA and pass rates' },
  { category: 'Results', prompt: 'Show semester-wise pass and fail percentage with top failed subjects' },
  { category: 'Verification', prompt: 'Check for duplicate student records, spelling mismatches, or missing Aadhaar' },
  { category: 'Examinations', prompt: 'Show examination schedules and average result turnaround time' },
  { category: 'Regulations', prompt: 'What are AKNU readmission and break of study rules?' },
];

const NOTICE_TYPES = [
  'Examination Fee & Registration Reminder',
  'Supplementary Arrear Coaching Notice',
  'Scholarship Verification & Aadhaar Check',
  'Semester Attendance & Internal Assessment Notice',
  'Readmission & Break-of-Study Circular',
];

function formatBytes(bytes: number): string {
  if (!bytes || bytes <= 0) return '—';
  const gb = bytes / (1024 * 1024 * 1024);
  if (gb >= 1) return `${gb.toFixed(1)} GB`;
  return `${Math.round(bytes / (1024 * 1024))} MB`;
}

function formatTimeShort(iso: string): string {
  if (!iso) return '';
  try {
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return '';
    return d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  } catch {
    return '';
  }
}

function readFileAsBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const result = typeof reader.result === 'string' ? reader.result : '';
      const commaIdx = result.indexOf(',');
      resolve(commaIdx >= 0 ? result.slice(commaIdx + 1) : result);
    };
    reader.onerror = () => reject(new Error('Could not read the selected file.'));
    reader.readAsDataURL(file);
  });
}

function renderFormattedInline(text: string): React.ReactNode[] {
  const parts = text.split(/(\*\*[^*]+\*\*|`[^`]+`)/g);
  return parts.map((part, idx) => {
    if (part.startsWith('**') && part.endsWith('**') && part.length > 4) {
      return (
        <strong key={idx} className="font-semibold text-light-on-surface">
          {part.slice(2, -2)}
        </strong>
      );
    }
    if (part.startsWith('`') && part.endsWith('`') && part.length > 2) {
      return (
        <code
          key={idx}
          className="font-mono text-[12px] px-1 py-0.5 rounded-xs bg-light-surface-container-low text-light-primary"
        >
          {part.slice(1, -1)}
        </code>
      );
    }
    return <React.Fragment key={idx}>{part}</React.Fragment>;
  });
}

const FormattedAnswer: React.FC<{ text: string }> = ({ text }) => {
  const blocks = useMemo(() => text.split(/\n{2,}/).filter((b) => b.trim().length > 0), [text]);
  return (
    <div className="space-y-2.5 font-body text-body-md text-light-on-surface leading-relaxed">
      {blocks.map((block, bIdx) => {
        const lines = block.split('\n').map((l) => l.trim()).filter(Boolean);
        const isList = lines.length > 0 && lines.every((l) => /^([-•*]|\d+[.)])\s+/.test(l));
        if (isList) {
          return (
            <ul key={bIdx} className="space-y-1.5 pl-4 list-disc marker:text-light-outline">
              {lines.map((line, lIdx) => (
                <li key={lIdx} className="text-pretty">
                  {renderFormattedInline(line.replace(/^([-•*]|\d+[.)])\s+/, ''))}
                </li>
              ))}
            </ul>
          );
        }
        return (
          <div key={bIdx} className="space-y-1">
            {lines.map((line, lIdx) => {
              if (/^#{1,3}\s+/.test(line)) {
                return (
                  <h4 key={lIdx} className="font-headline text-title-sm text-light-on-surface pt-1">
                    {renderFormattedInline(line.replace(/^#{1,3}\s+/, ''))}
                  </h4>
                );
              }
              return (
                <p key={lIdx} className="text-pretty">
                  {renderFormattedInline(line)}
                </p>
              );
            })}
          </div>
        );
      })}
    </div>
  );
};

const CollapsibleStructuredTable: React.FC<{ table: StructuredTable }> = ({ table }) => {
  const [expanded, setExpanded] = useState<boolean>(
    table.defaultExpanded !== undefined ? table.defaultExpanded : table.rows.length <= 8,
  );
  const visibleRows = expanded ? table.rows : table.rows.slice(0, 5);

  return (
    <div className="border border-light-outline-variant rounded-sm bg-light-surface-container-lowest overflow-hidden">
      <div className="px-3.5 py-2.5 bg-light-surface-container-low/60 border-b border-light-outline-variant flex items-center justify-between gap-3">
        <div className="min-w-0">
          <div className="font-label text-label-lg text-light-on-surface truncate">
            {table.title}
          </div>
          {table.subtitle && (
            <div className="font-body text-body-sm text-light-on-surface-variant truncate">
              {table.subtitle}
            </div>
          )}
        </div>
        {table.rows.length > 5 && (
          <button
            type="button"
            onClick={() => setExpanded((prev) => !prev)}
            className="inline-flex items-center gap-1 font-label text-label-md text-light-primary hover:underline shrink-0 cursor-pointer"
          >
            {expanded ? <ChevronDown className="w-3.5 h-3.5" /> : <ChevronRight className="w-3.5 h-3.5" />}
            {expanded ? 'Collapse' : `Show all ${table.rows.length}`}
          </button>
        )}
      </div>

      <div className="overflow-x-auto">
        <table className="w-full text-left border-collapse">
          <thead>
            <tr className="border-b border-light-outline-variant bg-light-surface-container-low/30">
              {table.columns.map((col) => (
                <th
                  key={col.key}
                  className={`px-3 py-2 font-label text-label-sm uppercase tracking-wider text-light-on-surface-variant whitespace-nowrap ${
                    col.align === 'right'
                      ? 'text-right'
                      : col.align === 'center'
                      ? 'text-center'
                      : 'text-left'
                  }`}
                >
                  {col.label}
                </th>
              ))}
            </tr>
          </thead>
          <tbody className="divide-y divide-light-outline-variant/60">
            {visibleRows.map((row, idx) => (
              <tr key={idx} className="hover:bg-light-surface-container-low/40 transition-colors">
                {table.columns.map((col) => {
                  const val = row[col.key];
                  return (
                    <td
                      key={col.key}
                      className={`px-3 py-2 font-body text-body-sm text-light-on-surface ${
                        col.align === 'right'
                          ? 'text-right tabular-nums font-mono text-[12px]'
                          : col.align === 'center'
                          ? 'text-center tabular-nums'
                          : 'text-left'
                      }`}
                    >
                      {val === undefined || val === null || val === '' ? '—' : String(val)}
                    </td>
                  );
                })}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
};

export const LocalLlmPanel: React.FC = () => {
  const {
    fetchLocalLlmStatus,
    selectLocalLlmModel,
    askLocalLlm,
    sendAiChatMessage,
    fetchAiConversations,
    fetchAiConversationMessages,
    deleteAiConversation,
    submitAiMessageFeedback,
    fetchAiRagDocuments,
    indexAiRagDocument,
    deleteAiRagDocument,
    fetchAiSchema,
    fetchLocalLlmMemories,
    saveLocalLlmMemory,
    deleteLocalLlmMemory,
    navigate,
    showToast,
    hasPermission,
  } = useRecords();

  const canManageAdminTools = hasPermission('canEdit') || hasPermission('canBulkUpload');

  const [activeTab, setActiveTab] = useState<WorkspaceTab>('chat');
  const [status, setStatus] = useState<LlmStatusState | null>(null);
  const [statusLoading, setStatusLoading] = useState(false);
  const [switchingModel, setSwitchingModel] = useState(false);

  // Multi-turn Chat state
  const [conversations, setConversations] = useState<ConversationSummary[]>([]);
  const [activeConversationId, setActiveConversationId] = useState<string | null>(null);
  const [messages, setMessages] = useState<StoredChatMessage[]>([]);
  const [chatInput, setChatInput] = useState('');
  const [sending, setSending] = useState(false);
  const [showHistorySidebar, setShowHistorySidebar] = useState(true);
  const [attachedFile, setAttachedFile] = useState<{
    fileName: string;
    mimeType: string;
    dataBase64: string;
    sizeBytes: number;
  } | null>(null);
  const [expandedStudentMsgIds, setExpandedStudentMsgIds] = useState<Record<string, boolean>>({});
  const [expandedDetailsMsgIds, setExpandedDetailsMsgIds] = useState<Record<string, boolean>>({});
  const [feedbackDraftMsgId, setFeedbackDraftMsgId] = useState<string | null>(null);
  const [feedbackDraftNote, setFeedbackDraftNote] = useState('');
  const [copiedId, setCopiedId] = useState<string | null>(null);

  // Reports & Notices state
  const [reportMode, setReportMode] = useState<'summary' | 'notice'>('summary');
  const [reportCourse, setReportCourse] = useState('');
  const [reportBatch, setReportBatch] = useState('');
  const [noticeType, setNoticeType] = useState(NOTICE_TYPES[0]);
  const [reportPrompt, setReportPrompt] = useState('');
  const [reportBusy, setReportBusy] = useState(false);
  const [reportOutput, setReportOutput] = useState<{
    answer: string;
    engine: string;
    model: string;
    durationMs: number;
  } | null>(null);

  // RAG Knowledge Base state
  const [ragDocs, setRagDocs] = useState<RagDocumentItem[]>([]);
  const [ragLoading, setRagLoading] = useState(false);
  const [ragSearchFilter, setRagSearchFilter] = useState('');
  const [ragTitle, setRagTitle] = useState('');
  const [ragDocType, setRagDocType] = useState('university_circular');
  const [ragSourceName, setRagSourceName] = useState('RGIL Academic Office');
  const [ragContentText, setRagContentText] = useState('');
  const [ragUploading, setRagUploading] = useState(false);

  // Schema & Memory Inspector state
  const [schemaData, setSchemaData] = useState<DiscoveredSchemaData | null>(null);
  const [schemaLoading, setSchemaLoading] = useState(false);
  const [memories, setMemories] = useState<AiMemoryItem[]>([]);
  const [memoriesLoading, setMemoriesLoading] = useState(false);
  const [newRulePattern, setNewRulePattern] = useState('');
  const [newRuleNote, setNewRuleNote] = useState('');
  const [savingRule, setSavingRule] = useState(false);

  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const ragFileInputRef = useRef<HTMLInputElement | null>(null);
  const threadEndRef = useRef<HTMLDivElement | null>(null);

  const refreshStatus = useCallback(async () => {
    setStatusLoading(true);
    try {
      const data = await fetchLocalLlmStatus();
      setStatus(data as unknown as LlmStatusState);
    } catch {
      setStatus(null);
    } finally {
      setStatusLoading(false);
    }
  }, [fetchLocalLlmStatus]);

  const loadConversations = useCallback(async () => {
    try {
      const list = await fetchAiConversations();
      const mapped: ConversationSummary[] = list.map((item) => ({
        id: String(item.id || ''),
        title: String(item.title || 'New Conversation'),
        messageCount: Number(item.messageCount || 0),
        updatedAt: String(item.updatedAt || ''),
      }));
      setConversations(mapped);
    } catch {
      // ignore initial failure
    }
  }, [fetchAiConversations]);

  const openConversation = useCallback(
    async (convId: string) => {
      try {
        const res = await fetchAiConversationMessages(convId);
        setActiveConversationId(convId);
        const mapped = (res.messages || []).map((m) => ({
          id: String(m.id || ''),
          conversationId: String(m.conversationId || convId),
          role: (m.role === 'user' ? 'user' : 'assistant') as 'user' | 'assistant',
          content: String(m.content || ''),
          intent: String(m.intent || ''),
          toolsUsed: Array.isArray(m.toolsUsed) ? m.toolsUsed.map(String) : [],
          payload: (m.payload as AiAssistantResponsePayload | null) || null,
          feedbackRating: Number(m.feedbackRating || 0),
          feedbackNote: String(m.feedbackNote || ''),
          createdAt: String(m.createdAt || ''),
        }));
        setMessages(mapped);
      } catch (err) {
        showToast(err instanceof Error ? err.message : 'Failed to load conversation.');
      }
    },
    [fetchAiConversationMessages, showToast],
  );

  const loadRagDocs = useCallback(async () => {
    setRagLoading(true);
    try {
      const docs = await fetchAiRagDocuments();
      setRagDocs(docs as unknown as RagDocumentItem[]);
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Failed to load local knowledge base.');
    } finally {
      setRagLoading(false);
    }
  }, [fetchAiRagDocuments, showToast]);

  const loadSchemaAndMemories = useCallback(
    async (forceRefresh = false) => {
      setSchemaLoading(true);
      setMemoriesLoading(true);
      try {
        const [schemaRes, memRes] = await Promise.all([
          fetchAiSchema(forceRefresh),
          fetchLocalLlmMemories(),
        ]);
        setSchemaData(schemaRes as unknown as DiscoveredSchemaData);
        setMemories(memRes as unknown as AiMemoryItem[]);
      } catch (err) {
        showToast(err instanceof Error ? err.message : 'Failed to load database schema.');
      } finally {
        setSchemaLoading(false);
        setMemoriesLoading(false);
      }
    },
    [fetchAiSchema, fetchLocalLlmMemories, showToast],
  );

  useEffect(() => {
    void refreshStatus();
    void loadConversations();
  }, [refreshStatus, loadConversations]);

  useEffect(() => {
    if (activeTab === 'knowledge' && ragDocs.length === 0) {
      void loadRagDocs();
    } else if (activeTab === 'schema' && !schemaData) {
      void loadSchemaAndMemories(false);
    }
  }, [activeTab, ragDocs.length, schemaData, loadRagDocs, loadSchemaAndMemories]);

  useEffect(() => {
    threadEndRef.current?.scrollIntoView({ behavior: 'smooth', block: 'end' });
  }, [messages.length, sending]);

  const handleModelChange = async (nextModel: string) => {
    if (!nextModel) return;
    setSwitchingModel(true);
    try {
      await selectLocalLlmModel(nextModel);
      await refreshStatus();
      showToast(`Active Ollama model switched to ${nextModel}.`);
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Could not switch local model.');
    } finally {
      setSwitchingModel(false);
    }
  };

  const handleStartNewChat = async () => {
    setActiveConversationId(null);
    setMessages([]);
    setAttachedFile(null);
    setChatInput('');
  };

  const handleDeleteConversation = async (convId: string, e: React.MouseEvent) => {
    e.stopPropagation();
    try {
      await deleteAiConversation(convId);
      setConversations((prev) => prev.filter((c) => c.id !== convId));
      if (activeConversationId === convId) {
        setActiveConversationId(null);
        setMessages([]);
      }
      showToast('Conversation removed.');
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Could not delete conversation.');
    }
  };

  const handleAttachFile = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    if (file.size > 14 * 1024 * 1024) {
      showToast('Attachment exceeds the 14 MB limit.');
      return;
    }
    try {
      const dataBase64 = await readFileAsBase64(file);
      setAttachedFile({
        fileName: file.name,
        mimeType: file.type || 'application/octet-stream',
        dataBase64,
        sizeBytes: file.size,
      });
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Failed to attach file.');
    }
  };

  const handleSendMessage = async (promptOverride?: string) => {
    const rawPrompt = (promptOverride !== undefined ? promptOverride : chatInput).trim();
    const effectivePrompt =
      rawPrompt || (attachedFile ? `Analyze the uploaded document "${attachedFile.fileName}" and verify register numbers against the database.` : '');
    if (!effectivePrompt || sending) return;

    const currentAttachment = attachedFile;
    if (promptOverride === undefined) {
      setChatInput('');
    }
    setAttachedFile(null);
    setSending(true);

    const optimisticUserMsg: StoredChatMessage = {
      id: `temp-user-${Date.now()}`,
      conversationId: activeConversationId || 'pending',
      role: 'user',
      content: effectivePrompt,
      intent: '',
      toolsUsed: [],
      payload: null,
      feedbackRating: 0,
      feedbackNote: '',
      createdAt: new Date().toISOString(),
      attachmentName: currentAttachment?.fileName,
    };
    setMessages((prev) => [...prev, optimisticUserMsg]);

    try {
      const response = (await sendAiChatMessage({
        conversationId: activeConversationId || undefined,
        prompt: effectivePrompt,
        attachment: currentAttachment
          ? {
              fileName: currentAttachment.fileName,
              mimeType: currentAttachment.mimeType,
              dataBase64: currentAttachment.dataBase64,
            }
          : null,
      })) as unknown as AiAssistantResponsePayload;

      setActiveConversationId(response.conversationId);
      const assistantMsg: StoredChatMessage = {
        id: response.messageId,
        conversationId: response.conversationId,
        role: 'assistant',
        content: response.answer,
        intent: response.intent,
        toolsUsed: response.toolsUsed || [],
        payload: response,
        feedbackRating: 0,
        feedbackNote: '',
        createdAt: new Date().toISOString(),
      };

      setMessages((prev) => [
        ...prev.filter((m) => m.id !== optimisticUserMsg.id),
        { ...optimisticUserMsg, conversationId: response.conversationId },
        assistantMsg,
      ]);

      void loadConversations();
    } catch (err) {
      setMessages((prev) => prev.filter((m) => m.id !== optimisticUserMsg.id));
      showToast(err instanceof Error ? err.message : 'Assistant request failed.');
    } finally {
      setSending(false);
    }
  };

  const handleFeedback = async (
    msgId: string,
    rating: -1 | 1,
    options?: { approveAsMemory?: boolean; note?: string },
  ) => {
    try {
      await submitAiMessageFeedback({
        messageId: msgId,
        rating,
        note: options?.note || '',
        approveAsMemory: options?.approveAsMemory || false,
      });
      setMessages((prev) =>
        prev.map((m) =>
          m.id === msgId
            ? { ...m, feedbackRating: rating, feedbackNote: options?.note || m.feedbackNote }
            : m,
        ),
      );
      setFeedbackDraftMsgId(null);
      setFeedbackDraftNote('');
      if (options?.approveAsMemory) {
        showToast('Response verified and saved as an approved institutional rule.');
      } else if (rating === 1) {
        showToast('Marked as accurate.');
      } else {
        showToast('Feedback recorded for review.');
      }
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Failed to save feedback.');
    }
  };

  const exportMatchedStudents = (students: StudentRecordHit[], label: string) => {
    if (!students.length) return;
    const rows = students.map((s) => ({
      'Register No.': s.regNo,
      'Student Name': s.fullName,
      Course: s.course,
      Batch: s.batch,
      Gender: s.gender || '',
      Caste: s.caste || '',
      'Admission Quota': s.admissionCategory || '',
      CGPA: s.cgpa > 0 ? Number(s.cgpa.toFixed(2)) : '',
      Arrears: s.arrearsCount,
      Scholarship: s.scholarship || '',
      Status: s.status || '',
    }));
    const ws = XLSX.utils.json_to_sheet(rows);
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, ws, 'Matched Students');
    const safeSlug = label.replace(/[^a-z0-9]+/gi, '_').slice(0, 32) || 'Students';
    XLSX.writeFile(wb, `RGIL_AI_${safeSlug}_${new Date().toISOString().slice(0, 10)}.xlsx`);
    showToast(`Exported ${students.length} matched students to Excel.`);
  };

  const handleCopyText = async (text: string, id: string) => {
    let copied = false;
    try {
      if (
        typeof navigator !== 'undefined' &&
        navigator.clipboard &&
        typeof navigator.clipboard.writeText === 'function'
      ) {
        await navigator.clipboard.writeText(text);
        copied = true;
      }
    } catch {
      copied = false;
    }

    if (!copied && typeof document !== 'undefined') {
      const textarea = document.createElement('textarea');
      textarea.value = text;
      textarea.setAttribute('readonly', '');
      textarea.style.position = 'fixed';
      textarea.style.top = '-9999px';
      textarea.style.left = '-9999px';
      textarea.style.opacity = '0';
      document.body.appendChild(textarea);
      try {
        textarea.focus();
        textarea.select();
        textarea.setSelectionRange(0, text.length);
        copied = document.execCommand('copy');
      } catch {
        copied = false;
      } finally {
        document.body.removeChild(textarea);
      }
    }

    if (copied) {
      setCopiedId(id);
      setTimeout(() => setCopiedId((curr) => (curr === id ? null : curr)), 1800);
    } else {
      showToast('Copy failed. Please select text manually.');
    }
  };

  // Reports & Notices handler
  const batchOptionsForReport = useMemo(() => {
    if (!reportCourse) return [];
    return generateBatchOptionsForCourse(reportCourse);
  }, [reportCourse]);

  const handleGenerateReport = async () => {
    setReportBusy(true);
    try {
      const res = await askLocalLlm({
        mode: reportMode,
        cohortCourse: reportCourse || undefined,
        cohortBatch: reportCourse && reportBatch && isBatchValidForCourse(reportCourse, reportBatch) ? reportBatch : undefined,
        noticeType: reportMode === 'notice' ? noticeType : undefined,
        prompt: reportPrompt.trim() || undefined,
      });
      setReportOutput({
        answer: String(res.answer || res.text || ''),
        engine: String(res.engine || 'offline'),
        model: String(res.model || status?.activeModel || 'qwen3.5:9b'),
        durationMs: Number(res.durationMs || 0),
      });
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Could not generate report.');
    } finally {
      setReportBusy(false);
    }
  };

  // RAG document upload / paste handler
  const handleRagFileUpload = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    if (file.size > 14 * 1024 * 1024) {
      showToast('File exceeds the 14 MB limit.');
      return;
    }
    setRagUploading(true);
    try {
      const dataBase64 = await readFileAsBase64(file);
      await indexAiRagDocument({
        title: ragTitle.trim() || file.name.replace(/\.[^.]+$/, ''),
        docType: ragDocType,
        sourceName: ragSourceName.trim() || 'Uploaded Circular',
        fileName: file.name,
        mimeType: file.type || 'application/octet-stream',
        dataBase64,
      });
      setRagTitle('');
      await Promise.all([loadRagDocs(), refreshStatus()]);
      showToast(`Indexed "${file.name}" into local knowledge base.`);
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Failed to index file.');
    } finally {
      setRagUploading(false);
    }
  };

  const handleRagTextIndex = async () => {
    if (!ragTitle.trim() || !ragContentText.trim()) {
      showToast('Enter both a document title and content text.');
      return;
    }
    setRagUploading(true);
    try {
      await indexAiRagDocument({
        title: ragTitle.trim(),
        docType: ragDocType,
        sourceName: ragSourceName.trim() || 'RGIL Office Note',
        contentText: ragContentText.trim(),
      });
      setRagTitle('');
      setRagContentText('');
      await Promise.all([loadRagDocs(), refreshStatus()]);
      showToast('Document chunked and indexed locally.');
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Failed to index document.');
    } finally {
      setRagUploading(false);
    }
  };

  const handleDeleteRagDoc = async (docId: string) => {
    try {
      await deleteAiRagDocument(docId);
      setRagDocs((prev) => prev.filter((d) => d.id !== docId));
      void refreshStatus();
      showToast('Removed document from local knowledge base.');
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Could not delete document.');
    }
  };

  const handleAddTermRule = async () => {
    if (!newRulePattern.trim() || !newRuleNote.trim()) {
      showToast('Enter both a term/phrase and its institutional meaning.');
      return;
    }
    setSavingRule(true);
    try {
      await saveLocalLlmMemory({
        kind: 'term_rule',
        questionPattern: newRulePattern.trim(),
        filters: {},
        ruleNote: newRuleNote.trim(),
      });
      setNewRulePattern('');
      setNewRuleNote('');
      await loadSchemaAndMemories(false);
      showToast('Institutional rule saved.');
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Failed to save rule.');
    } finally {
      setSavingRule(false);
    }
  };

  const handleDeleteMemory = async (memId: string) => {
    try {
      await deleteLocalLlmMemory(memId);
      setMemories((prev) => prev.filter((m) => m.id !== memId));
      showToast('Rule removed.');
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Failed to remove rule.');
    }
  };

  const filteredRagDocs = useMemo(() => {
    const q = ragSearchFilter.trim().toLowerCase();
    if (!q) return ragDocs;
    return ragDocs.filter(
      (d) =>
        d.title.toLowerCase().includes(q) ||
        d.docType.toLowerCase().includes(q) ||
        d.sourceName.toLowerCase().includes(q) ||
        d.preview.toLowerCase().includes(q),
    );
  }, [ragDocs, ragSearchFilter]);

  return (
    <div className="flex flex-col gap-4">
      {/* Top Service Status & Mode Navigation Bar */}
      <section className="bg-light-surface-container-lowest border border-light-outline-variant rounded p-4 flex flex-col gap-3">
        <div className="flex flex-col lg:flex-row lg:items-center lg:justify-between gap-3">
          <div className="flex flex-wrap items-center gap-x-4 gap-y-2 min-w-0">
            <div className="inline-flex items-center gap-2">
              <span
                className={`w-2.5 h-2.5 rounded-full shrink-0 ${
                  status?.online ? 'bg-emerald-600' : 'bg-amber-500'
                }`}
                aria-hidden="true"
              />
              <span className="font-label text-label-lg text-light-on-surface whitespace-nowrap">
                {status?.online ? 'Ollama Local Runtime Online' : 'Offline Deterministic Engine Active'}
              </span>
            </div>

            <span className="text-light-outline-variant hidden sm:inline">·</span>

            <div className="flex items-center gap-2 font-body text-body-sm text-light-on-surface-variant">
              <Cpu className="w-4 h-4 shrink-0 text-light-primary" aria-hidden="true" />
              {status?.installedModels && status.installedModels.length > 0 ? (
                <select
                  aria-label="Select installed Ollama model"
                  value={status.activeModel}
                  disabled={switchingModel}
                  onChange={(e) => void handleModelChange(e.target.value)}
                  className="font-mono text-[12px] bg-light-surface-container-low border border-light-outline-variant rounded-xs px-2 py-1 text-light-on-surface focus:outline-none focus:border-light-primary"
                >
                  {status.installedModels.map((m) => (
                    <option key={m.name} value={m.name}>
                      {m.name} ({formatBytes(m.sizeBytes)})
                    </option>
                  ))}
                </select>
              ) : (
                <span className="font-mono text-[12px] text-light-on-surface">
                  {status?.activeModel || 'qwen3.5:9b'}
                </span>
              )}
            </div>

            <span className="text-light-outline-variant hidden sm:inline">·</span>

            <div className="font-body text-body-sm text-light-on-surface-variant tabular-nums">
              {status?.embeddingModel ? (
                <span>RAG: Hybrid ({status.embeddingModel})</span>
              ) : (
                <span>RAG: Offline BM25</span>
              )}
              {typeof status?.ragDocumentCount === 'number' && (
                <span> · {status.ragDocumentCount} docs ({status.ragChunkCount || 0} chunks)</span>
              )}
              {typeof status?.dbProfile?.totalStudents === 'number' && (
                <span> · {status.dbProfile.totalStudents.toLocaleString()} students</span>
              )}
            </div>
          </div>

          <div className="flex items-center gap-2 shrink-0">
            <button
              type="button"
              onClick={() => void refreshStatus()}
              disabled={statusLoading}
              className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-sm border border-light-outline-variant bg-light-surface-container-lowest hover:bg-light-surface-container-low font-label text-label-md text-light-on-surface cursor-pointer disabled:opacity-60"
            >
              <RefreshCw className={`w-3.5 h-3.5 shrink-0 ${statusLoading ? 'animate-spin' : ''}`} />
              <span>Refresh</span>
            </button>
          </div>
        </div>

        {/* Workspace Mode Tabs */}
        <div
          role="tablist"
          aria-label="Local AI workspace sections"
          className="flex flex-wrap items-center gap-1 pt-2 border-t border-light-outline-variant/70"
        >
          {(
            [
              { id: 'chat', label: 'AI Chat & Analysis', icon: MessageSquare },
              { id: 'reports', label: 'Reports & Notices', icon: FileText },
              { id: 'knowledge', label: 'Local Knowledge Base', icon: BookOpen },
              { id: 'schema', label: 'Database Schema & Rules', icon: Database },
              { id: 'setup', label: 'Ollama Setup', icon: Settings },
            ] as const
          ).map((item) => {
            const IconComp = item.icon;
            const selected = activeTab === item.id;
            return (
              <button
                key={item.id}
                type="button"
                role="tab"
                aria-selected={selected}
                onClick={() => setActiveTab(item.id)}
                className={`inline-flex items-center gap-2 px-3 py-1.5 rounded-sm font-label text-label-md transition-colors cursor-pointer whitespace-nowrap ${
                  selected
                    ? 'bg-light-primary text-light-on-primary'
                    : 'text-light-on-surface-variant hover:text-light-on-surface hover:bg-light-surface-container-low'
                }`}
              >
                <IconComp className="w-4 h-4 shrink-0" aria-hidden="true" />
                <span>{item.label}</span>
              </button>
            );
          })}
        </div>
      </section>

      {/* TAB 1: MULTI-TURN AI CHAT WORKSPACE */}
      {activeTab === 'chat' && (
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-4 items-start">
          {/* Left Conversation History Sidebar */}
          {showHistorySidebar && (
            <aside className="lg:col-span-3 bg-light-surface-container-lowest border border-light-outline-variant rounded flex flex-col max-h-[680px]">
              <div className="p-3 border-b border-light-outline-variant flex items-center justify-between gap-2">
                <div className="inline-flex items-center gap-2 font-label text-label-lg text-light-on-surface">
                  <History className="w-4 h-4 text-light-primary shrink-0" />
                  <span>Conversations</span>
                </div>
                <button
                  type="button"
                  onClick={() => void handleStartNewChat()}
                  className="inline-flex items-center gap-1 px-2.5 py-1 rounded-sm bg-light-primary text-light-on-primary hover:bg-light-primary-container font-label text-label-sm cursor-pointer shrink-0"
                >
                  <Plus className="w-3.5 h-3.5" />
                  <span>New</span>
                </button>
              </div>

              <div className="flex-1 overflow-y-auto divide-y divide-light-outline-variant/50">
                {conversations.length === 0 ? (
                  <div className="p-4 text-center font-body text-body-sm text-light-on-surface-variant">
                    No saved conversations yet. Ask a question to begin.
                  </div>
                ) : (
                  conversations.map((conv) => {
                    const isActive = conv.id === activeConversationId;
                    return (
                      <div
                        key={conv.id}
                        onClick={() => void openConversation(conv.id)}
                        role="button"
                        tabIndex={0}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter' || e.key === ' ') {
                            e.preventDefault();
                            void openConversation(conv.id);
                          }
                        }}
                        className={`group px-3 py-2.5 flex items-start justify-between gap-2 cursor-pointer transition-colors ${
                          isActive
                            ? 'bg-light-primary/8 border-l-2 border-light-primary'
                            : 'hover:bg-light-surface-container-low/70'
                        }`}
                      >
                        <div className="min-w-0 flex-1">
                          <div className="font-label text-label-md text-light-on-surface truncate">
                            {conv.title}
                          </div>
                          <div className="font-body text-[12px] text-light-on-surface-variant tabular-nums">
                            {conv.messageCount} messages
                          </div>
                        </div>
                        <button
                          type="button"
                          title="Delete conversation"
                          aria-label="Delete conversation"
                          onClick={(e) => void handleDeleteConversation(conv.id, e)}
                          className="p-1 text-light-on-surface-variant hover:text-red-700 opacity-70 group-hover:opacity-100 cursor-pointer shrink-0"
                        >
                          <Trash2 className="w-3.5 h-3.5" />
                        </button>
                      </div>
                    );
                  })
                )}
              </div>
            </aside>
          )}

          {/* Right Main Chat Pane */}
          <div
            className={`${
              showHistorySidebar ? 'lg:col-span-9' : 'lg:col-span-12'
            } bg-light-surface-container-lowest border border-light-outline-variant rounded flex flex-col min-h-[620px] max-h-[760px]`}
          >
            {/* Chat Header */}
            <div className="px-4 py-2.5 border-b border-light-outline-variant flex items-center justify-between gap-2 bg-light-surface-container-low/40">
              <div className="flex items-center gap-2 min-w-0">
                <button
                  type="button"
                  onClick={() => setShowHistorySidebar((prev) => !prev)}
                  className="inline-flex items-center gap-1.5 px-2 py-1 rounded-sm border border-light-outline-variant bg-light-surface-container-lowest hover:bg-light-surface-container-low font-label text-label-sm text-light-on-surface cursor-pointer shrink-0"
                >
                  <History className="w-3.5 h-3.5" />
                  <span>{showHistorySidebar ? 'Hide History' : 'History'}</span>
                </button>
                <span className="font-body text-body-sm text-light-on-surface-variant truncate">
                  Offline intent routing · Dynamic SQLite schema · Deterministic calculations · Local RAG
                </span>
              </div>
              {messages.length > 0 && (
                <button
                  type="button"
                  onClick={() => void handleStartNewChat()}
                  className="font-label text-label-sm text-light-primary hover:underline shrink-0 cursor-pointer"
                >
                  Clear thread
                </button>
              )}
            </div>

            {/* Message Feed */}
            <div className="flex-1 overflow-y-auto p-4 space-y-5">
              {messages.length === 0 ? (
                <div className="max-w-3xl mx-auto py-4 space-y-5">
                  <div className="space-y-1.5">
                    <div className="inline-flex items-center gap-2 text-light-primary">
                      <Sparkles className="w-4 h-4 shrink-0" />
                      <span className="font-label text-label-md uppercase tracking-wider">
                        RGIL Offline Academic Assistant
                      </span>
                    </div>
                    <h2 className="font-headline text-headline-sm text-light-on-surface">
                      Ask about students, curriculum, results, exams, regulations, or upload a document
                    </h2>
                    <p className="font-body text-body-md text-light-on-surface-variant">
                      Questions are routed automatically across the live RGIL database, AKNU curriculum, local RAG knowledge base, and offline document reader—returning concise answers without unnecessary record dumps.
                    </p>
                  </div>

                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                    {STARTER_PROMPTS.map((item) => (
                      <button
                        key={item.prompt}
                        type="button"
                        onClick={() => void handleSendMessage(item.prompt)}
                        className="text-left p-3 rounded-sm border border-light-outline-variant bg-light-surface-container-lowest hover:border-light-primary hover:bg-light-surface-container-low/60 transition-colors cursor-pointer"
                      >
                        <div className="font-label text-label-sm text-light-primary uppercase tracking-wider mb-0.5">
                          {item.category}
                        </div>
                        <div className="font-body text-body-sm text-light-on-surface">
                          {item.prompt}
                        </div>
                      </button>
                    ))}
                  </div>
                </div>
              ) : (
                messages.map((msg) => {
                  if (msg.role === 'user') {
                    return (
                      <div key={msg.id} className="flex justify-end">
                        <div className="max-w-[82%] bg-light-primary text-light-on-primary rounded-sm px-4 py-2.5 space-y-1">
                          <div className="font-body text-body-md whitespace-pre-wrap">{msg.content}</div>
                          {msg.attachmentName && (
                            <div className="inline-flex items-center gap-1.5 text-[12px] opacity-90 pt-0.5">
                              <Paperclip className="w-3.5 h-3.5 shrink-0" />
                              <span>{msg.attachmentName}</span>
                            </div>
                          )}
                          <div className="text-[11px] opacity-75 text-right tabular-nums">
                            {formatTimeShort(msg.createdAt)}
                          </div>
                        </div>
                      </div>
                    );
                  }

                  const payload = msg.payload;
                  const modeLabel = payload?.mode ? MODE_LABELS[payload.mode] || payload.mode : '';
                  const intentLabel = INTENT_LABELS[msg.intent] || msg.intent || 'Assistant Response';
                  const studentRows = payload?.students || [];
                  const showStudentTable = Boolean(payload?.showStudentTable && studentRows.length > 0);
                  const studentTableExpanded = Boolean(expandedStudentMsgIds[msg.id]);
                  const visibleStudents = studentTableExpanded ? studentRows : studentRows.slice(0, 15);
                  const detailsExpanded = Boolean(expandedDetailsMsgIds[msg.id]);

                  return (
                    <article
                      key={msg.id}
                      className="border border-light-outline-variant rounded-sm bg-light-surface-container-lowest p-4 space-y-4"
                    >
                      {/* Unboxed Quiet Metadata Header */}
                      <header className="flex flex-wrap items-center justify-between gap-2 pb-2 border-b border-light-outline-variant/60">
                        <div className="flex flex-wrap items-center gap-x-2 gap-y-1 font-label text-label-sm text-light-on-surface-variant">
                          <span className="text-light-primary font-semibold">
                            {modeLabel || intentLabel}
                          </span>
                          {payload?.validation && (
                            <>
                              <span>·</span>
                              <span
                                className={
                                  payload.validation.passed
                                    ? 'text-emerald-800'
                                    : 'text-amber-800'
                                }
                              >
                                {payload.validation.passed
                                  ? `Verified (${payload.validation.checkedConditions} check${payload.validation.checkedConditions === 1 ? '' : 's'})`
                                  : 'Validation alert'}
                              </span>
                            </>
                          )}
                          {payload?.toolsUsed && payload.toolsUsed.length > 0 && (
                            <>
                              <span>·</span>
                              <span className="font-mono text-[11px]">
                                {payload.toolsUsed.join(', ')}
                              </span>
                            </>
                          )}
                          {payload?.model && (
                            <>
                              <span>·</span>
                              <span className="font-mono text-[11px]">{payload.model}</span>
                            </>
                          )}
                          {payload?.durationMs ? (
                            <>
                              <span>·</span>
                              <span className="tabular-nums">{(payload.durationMs / 1000).toFixed(1)}s</span>
                            </>
                          ) : null}
                          {payload?.usedConversationContext && (
                            <>
                              <span>·</span>
                              <span>Follow-up context</span>
                            </>
                          )}
                        </div>

                        <div className="flex items-center gap-3">
                          {payload?.printableReport && (
                            <button
                              type="button"
                              onClick={() => window.print()}
                              className="inline-flex items-center gap-1 font-label text-label-sm text-light-primary hover:underline cursor-pointer print:hidden"
                            >
                              <Printer className="w-3.5 h-3.5" />
                              <span>Print</span>
                            </button>
                          )}
                          <button
                            type="button"
                            onClick={() => void handleCopyText(msg.content, msg.id)}
                            className="inline-flex items-center gap-1 font-label text-label-sm text-light-on-surface-variant hover:text-light-primary cursor-pointer print:hidden"
                          >
                            {copiedId === msg.id ? (
                              <>
                                <Check className="w-3.5 h-3.5 text-emerald-700" />
                                <span className="text-emerald-700">Copied</span>
                              </>
                            ) : (
                              <>
                                <Copy className="w-3.5 h-3.5" />
                                <span>Copy</span>
                              </>
                            )}
                          </button>
                        </div>
                      </header>

                      {/* Pending Confirmation Safety Card (Modification / Destructive Guard) */}
                      {payload?.pendingConfirmation && (
                        <div className="rounded-sm border border-amber-300 bg-amber-50/70 p-3.5 space-y-1.5">
                          <div className="inline-flex items-center gap-2 font-label text-label-md text-amber-900">
                            <AlertCircle className="w-4 h-4 shrink-0" />
                            <span>{payload.pendingConfirmation.title}</span>
                          </div>
                          <p className="font-body text-body-sm text-amber-950">
                            {payload.pendingConfirmation.warning}
                          </p>
                        </div>
                      )}

                      {/* Main Answer Text */}
                      <FormattedAnswer text={msg.content} />

                      {/* Clarification Quick-Reply Options */}
                      {payload?.clarificationSuggestedOptions &&
                        payload.clarificationSuggestedOptions.length > 0 && (
                          <div className="flex flex-wrap gap-2 pt-1">
                            {payload.clarificationSuggestedOptions.map((opt) => (
                              <button
                                key={opt}
                                type="button"
                                onClick={() => void handleSendMessage(opt)}
                                className="px-3 py-1.5 rounded-sm border border-light-outline-variant bg-light-surface-container-low/50 hover:border-light-primary hover:text-light-primary font-body text-body-sm text-light-on-surface cursor-pointer transition-colors"
                              >
                                {opt}
                              </button>
                            ))}
                          </div>
                        )}

                      {/* Key Metrics Strip */}
                      {payload?.metrics && payload.metrics.length > 0 && (
                        <div className="grid grid-cols-2 sm:grid-cols-4 gap-2.5">
                          {payload.metrics.map((metric, idx) => (
                            <div
                              key={idx}
                              className="border border-light-outline-variant/80 rounded-sm bg-light-surface-container-low/40 px-3 py-2.5"
                            >
                              <div className="font-label text-label-sm text-light-on-surface-variant truncate">
                                {metric.label}
                              </div>
                              <div className="font-headline text-title-lg text-light-on-surface tabular-nums mt-0.5">
                                {metric.value}
                              </div>
                              {metric.sublabel && (
                                <div className="font-body text-[12px] text-light-on-surface-variant truncate">
                                  {metric.sublabel}
                                </div>
                              )}
                            </div>
                          ))}
                        </div>
                      )}

                      {/* Document Analysis Findings */}
                      {payload?.documentFinding && (
                        <div className="border border-light-outline-variant rounded-sm bg-light-surface-container-low/40 p-3.5 space-y-2.5">
                          <div className="flex flex-wrap items-center justify-between gap-2">
                            <div className="font-label text-label-lg text-light-on-surface">
                              Document Analysis · {payload.documentFinding.fileName}
                            </div>
                            <div className="font-mono text-[12px] text-light-on-surface-variant tabular-nums">
                              {payload.documentFinding.detectedDocumentType} ·{' '}
                              {Math.round((payload.documentFinding.confidence || 0) * 100)}% confidence ·{' '}
                              {payload.documentFinding.pageCount} page(s)
                            </div>
                          </div>

                          {Object.keys(payload.documentFinding.extractedMetadata || {}).length > 0 && (
                            <div className="grid grid-cols-1 sm:grid-cols-2 gap-1.5 text-body-sm">
                              {Object.entries(payload.documentFinding.extractedMetadata).map(([k, v]) => (
                                <div key={k} className="font-body text-light-on-surface-variant">
                                  <span className="font-medium text-light-on-surface">{k}:</span> {v}
                                </div>
                              ))}
                            </div>
                          )}

                          {payload.documentFinding.issues && payload.documentFinding.issues.length > 0 && (
                            <div className="border-t border-light-outline-variant/60 pt-2 space-y-1">
                              <div className="font-label text-label-sm text-amber-800 uppercase tracking-wider">
                                Verification Alerts
                              </div>
                              <ul className="list-disc pl-4 space-y-0.5 font-body text-body-sm text-light-on-surface">
                                {payload.documentFinding.issues.map((iss, idx) => (
                                  <li key={idx}>{iss}</li>
                                ))}
                              </ul>
                            </div>
                          )}
                        </div>
                      )}

                      {/* Structured Statistical / Curriculum Tables */}
                      {payload?.tables && payload.tables.length > 0 && (
                        <div className="space-y-3">
                          {payload.tables.map((tbl, idx) => (
                            <CollapsibleStructuredTable key={idx} table={tbl} />
                          ))}
                        </div>
                      )}

                      {/* Student Table (ONLY when explicitly requested by query intent) */}
                      {showStudentTable && (
                        <div className="border border-light-outline-variant rounded-sm overflow-hidden">
                          <div className="px-3.5 py-2.5 bg-light-surface-container-low/60 border-b border-light-outline-variant flex flex-wrap items-center justify-between gap-2">
                            <div className="font-label text-label-lg text-light-on-surface tabular-nums">
                              Matched Students ({payload?.totalMatchedStudents || studentRows.length})
                            </div>
                            <div className="flex items-center gap-3">
                              {studentRows.length > 15 && (
                                <button
                                  type="button"
                                  onClick={() =>
                                    setExpandedStudentMsgIds((prev) => ({
                                      ...prev,
                                      [msg.id]: !prev[msg.id],
                                    }))
                                  }
                                  className="font-label text-label-md text-light-primary hover:underline cursor-pointer"
                                >
                                  {studentTableExpanded
                                    ? 'Show top 15'
                                    : `Show all ${studentRows.length}`}
                                </button>
                              )}
                              <button
                                type="button"
                                onClick={() => exportMatchedStudents(studentRows, msg.intent)}
                                className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-sm border border-light-outline-variant bg-light-surface-container-lowest hover:bg-light-surface-container-low font-label text-label-sm text-light-primary cursor-pointer"
                              >
                                <Download className="w-3.5 h-3.5 shrink-0" />
                                <span>Export Excel</span>
                              </button>
                            </div>
                          </div>

                          <div className="overflow-x-auto">
                            <table className="w-full text-left border-collapse">
                              <thead>
                                <tr className="border-b border-light-outline-variant bg-light-surface-container-low/30">
                                  <th className="px-3 py-2 font-label text-label-sm uppercase tracking-wider text-light-on-surface-variant">
                                    Register No.
                                  </th>
                                  <th className="px-3 py-2 font-label text-label-sm uppercase tracking-wider text-light-on-surface-variant">
                                    Student Name
                                  </th>
                                  <th className="px-3 py-2 font-label text-label-sm uppercase tracking-wider text-light-on-surface-variant">
                                    Course &amp; Batch
                                  </th>
                                  <th className="px-3 py-2 font-label text-label-sm uppercase tracking-wider text-light-on-surface-variant text-right">
                                    CGPA
                                  </th>
                                  <th className="px-3 py-2 font-label text-label-sm uppercase tracking-wider text-light-on-surface-variant text-right">
                                    Arrears
                                  </th>
                                  <th className="px-3 py-2 font-label text-label-sm uppercase tracking-wider text-light-on-surface-variant">
                                    Status
                                  </th>
                                </tr>
                              </thead>
                              <tbody className="divide-y divide-light-outline-variant/60">
                                {visibleStudents.map((s) => (
                                  <tr
                                    key={s.id}
                                    onClick={() => navigate('student-details', { studentId: s.id })}
                                    className="hover:bg-light-surface-container-low/50 cursor-pointer transition-colors"
                                  >
                                    <td className="px-3 py-2 font-mono text-[12px] text-light-primary whitespace-nowrap">
                                      {s.regNo}
                                    </td>
                                    <td className="px-3 py-2 font-body text-body-sm text-light-on-surface font-medium">
                                      <span className="inline-flex items-center gap-1">
                                        {s.fullName}
                                        <ExternalLink className="w-3 h-3 text-light-on-surface-variant opacity-60" />
                                      </span>
                                    </td>
                                    <td className="px-3 py-2 font-body text-body-sm text-light-on-surface-variant whitespace-nowrap">
                                      {s.course} · {s.batch}
                                    </td>
                                    <td className="px-3 py-2 font-mono text-[12px] text-right tabular-nums text-light-on-surface">
                                      {s.cgpa > 0 ? s.cgpa.toFixed(2) : '—'}
                                    </td>
                                    <td className="px-3 py-2 font-mono text-[12px] text-right tabular-nums text-light-on-surface">
                                      {s.arrearsCount}
                                    </td>
                                    <td className="px-3 py-2 font-body text-body-sm text-light-on-surface-variant whitespace-nowrap">
                                      {s.status}
                                    </td>
                                  </tr>
                                ))}
                              </tbody>
                            </table>
                          </div>
                        </div>
                      )}

                      {/* Methodology, Limitations & Sources Toggle + Feedback Bar */}
                      <footer className="pt-2 border-t border-light-outline-variant/60 space-y-2.5">
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <button
                            type="button"
                            onClick={() =>
                              setExpandedDetailsMsgIds((prev) => ({
                                ...prev,
                                [msg.id]: !prev[msg.id],
                              }))
                            }
                            className="inline-flex items-center gap-1.5 font-label text-label-sm text-light-on-surface-variant hover:text-light-primary cursor-pointer"
                          >
                            {detailsExpanded ? (
                              <ChevronDown className="w-3.5 h-3.5" />
                            ) : (
                              <ChevronRight className="w-3.5 h-3.5" />
                            )}
                            <span>
                              Sources &amp; Methodology ({payload?.sources?.length || 0})
                            </span>
                          </button>

                          {/* Verification & Feedback Controls */}
                          <div className="flex flex-wrap items-center gap-2">
                            <button
                              type="button"
                              onClick={() => void handleFeedback(msg.id, 1)}
                              className={`inline-flex items-center gap-1 px-2 py-1 rounded-xs font-label text-label-sm cursor-pointer transition-colors ${
                                msg.feedbackRating === 1
                                  ? 'bg-emerald-50 text-emerald-800 border border-emerald-200'
                                  : 'text-light-on-surface-variant hover:text-light-on-surface hover:bg-light-surface-container-low'
                              }`}
                            >
                              <ThumbsUp className="w-3.5 h-3.5" />
                              <span>Accurate</span>
                            </button>

                            {canManageAdminTools && (
                              <button
                                type="button"
                                onClick={() =>
                                  void handleFeedback(msg.id, 1, { approveAsMemory: true })
                                }
                                title="Verify this response and save its routing rule for future similar queries"
                                className="inline-flex items-center gap-1 px-2 py-1 rounded-xs font-label text-label-sm text-light-primary hover:bg-light-surface-container-low cursor-pointer"
                              >
                                <ShieldCheck className="w-3.5 h-3.5" />
                                <span>Verify &amp; Save Rule</span>
                              </button>
                            )}

                            <button
                              type="button"
                              onClick={() =>
                                setFeedbackDraftMsgId((curr) => (curr === msg.id ? null : msg.id))
                              }
                              className={`inline-flex items-center gap-1 px-2 py-1 rounded-xs font-label text-label-sm cursor-pointer transition-colors ${
                                msg.feedbackRating === -1
                                  ? 'bg-red-50 text-red-800 border border-red-200'
                                  : 'text-light-on-surface-variant hover:text-red-700 hover:bg-light-surface-container-low'
                              }`}
                            >
                              <ThumbsDown className="w-3.5 h-3.5" />
                              <span>Flag</span>
                            </button>
                          </div>
                        </div>

                        {feedbackDraftMsgId === msg.id && (
                          <div className="flex flex-col sm:flex-row gap-2 pt-1">
                            <input
                              type="text"
                              value={feedbackDraftNote}
                              onChange={(e) => setFeedbackDraftNote(e.target.value)}
                              placeholder="What was inaccurate or missing?"
                              className="flex-1 px-3 py-1.5 rounded-sm border border-light-outline-variant bg-light-surface-container-lowest font-body text-body-sm text-light-on-surface focus:outline-none focus:border-light-primary"
                            />
                            <button
                              type="button"
                              onClick={() =>
                                void handleFeedback(msg.id, -1, { note: feedbackDraftNote.trim() })
                              }
                              className="px-3 py-1.5 rounded-sm bg-light-primary text-light-on-primary font-label text-label-sm cursor-pointer shrink-0"
                            >
                              Submit Feedback
                            </button>
                          </div>
                        )}

                        {detailsExpanded && payload && (
                          <div className="rounded-sm bg-light-surface-container-low/50 border border-light-outline-variant/70 p-3 space-y-2.5 text-body-sm">
                            {payload.methodology && (
                              <div>
                                <span className="font-label text-label-sm uppercase tracking-wider text-light-on-surface-variant block mb-0.5">
                                  Methodology
                                </span>
                                <p className="font-body text-light-on-surface">{payload.methodology}</p>
                              </div>
                            )}

                            {payload.limitations && payload.limitations.length > 0 && (
                              <div>
                                <span className="font-label text-label-sm uppercase tracking-wider text-light-on-surface-variant block mb-0.5">
                                  Notes &amp; Limitations
                                </span>
                                <ul className="list-disc pl-4 space-y-0.5 font-body text-light-on-surface-variant">
                                  {payload.limitations.map((lim, i) => (
                                    <li key={i}>{lim}</li>
                                  ))}
                                </ul>
                              </div>
                            )}

                            {payload.sources && payload.sources.length > 0 && (
                              <div>
                                <span className="font-label text-label-sm uppercase tracking-wider text-light-on-surface-variant block mb-1">
                                  Sources Referenced
                                </span>
                                <ul className="space-y-1">
                                  {payload.sources.map((src) => (
                                    <li
                                      key={src.id}
                                      className="font-body text-light-on-surface-variant flex flex-wrap gap-x-1.5"
                                    >
                                      <span className="font-medium text-light-on-surface">
                                        {src.title}
                                      </span>
                                      {src.section && <span>({src.section})</span>}
                                      <span>— {src.detail}</span>
                                    </li>
                                  ))}
                                </ul>
                              </div>
                            )}
                          </div>
                        )}
                      </footer>
                    </article>
                  );
                })
              )}

              {sending && (
                <div className="flex items-center gap-2.5 p-3.5 rounded-sm border border-light-outline-variant bg-light-surface-container-low/50 font-body text-body-sm text-light-on-surface-variant">
                  <Loader2 className="w-4 h-4 animate-spin text-light-primary shrink-0" />
                  <span>Analyzing intent, querying verified sources, and composing response…</span>
                </div>
              )}

              <div ref={threadEndRef} />
            </div>

            {/* Chat Input Composer */}
            <div className="p-3 border-t border-light-outline-variant bg-light-surface-container-low/30 space-y-2">
              {attachedFile && (
                <div className="inline-flex items-center gap-2 px-2.5 py-1 rounded-sm bg-light-surface-container-lowest border border-light-outline-variant font-body text-body-sm text-light-on-surface">
                  <FileSpreadsheet className="w-4 h-4 text-light-primary shrink-0" />
                  <span className="truncate max-w-[260px]">{attachedFile.fileName}</span>
                  <span className="text-light-on-surface-variant text-[12px] tabular-nums">
                    ({formatBytes(attachedFile.sizeBytes)})
                  </span>
                  <button
                    type="button"
                    aria-label="Remove attachment"
                    onClick={() => setAttachedFile(null)}
                    className="text-light-on-surface-variant hover:text-red-700 cursor-pointer"
                  >
                    <X className="w-3.5 h-3.5" />
                  </button>
                </div>
              )}

              <div className="flex items-end gap-2">
                <input
                  ref={fileInputRef}
                  type="file"
                  accept=".pdf,.docx,.png,.jpg,.jpeg,.webp,.xlsx,.xls,.csv,.txt,.md"
                  onChange={(e) => void handleAttachFile(e)}
                  className="hidden"
                />
                <button
                  type="button"
                  title="Attach PDF, Word (.docx), scanned image, Excel sheet, or text document for AI analysis"
                  onClick={() => fileInputRef.current?.click()}
                  disabled={sending}
                  className="p-2.5 rounded-sm border border-light-outline-variant bg-light-surface-container-lowest hover:bg-light-surface-container-low text-light-on-surface-variant hover:text-light-primary cursor-pointer shrink-0 disabled:opacity-50"
                >
                  <Paperclip className="w-4 h-4" />
                </button>

                <textarea
                  rows={2}
                  value={chatInput}
                  onChange={(e) => setChatInput(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' && !e.shiftKey) {
                      e.preventDefault();
                      void handleSendMessage();
                    }
                  }}
                  placeholder="Ask about students, curriculum, results, exams, legal topics, or attach a university document…"
                  className="flex-1 resize-none px-3 py-2 rounded-sm border border-light-outline-variant bg-light-surface-container-lowest font-body text-body-md text-light-on-surface placeholder:text-light-on-surface-variant/70 focus:outline-none focus:border-light-primary"
                />

                <button
                  type="button"
                  disabled={sending || (!chatInput.trim() && !attachedFile)}
                  onClick={() => void handleSendMessage()}
                  className="inline-flex items-center gap-2 px-4 py-2.5 rounded-sm bg-light-primary text-light-on-primary hover:bg-light-primary-container font-label text-label-lg cursor-pointer shrink-0 disabled:opacity-50"
                >
                  {sending ? (
                    <Loader2 className="w-4 h-4 animate-spin" />
                  ) : (
                    <Send className="w-4 h-4" />
                  )}
                  <span>Send</span>
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* TAB 2: REPORTS & OFFICIAL NOTICES */}
      {activeTab === 'reports' && (
        <section className="bg-light-surface-container-lowest border border-light-outline-variant rounded p-5 space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-3 pb-3 border-b border-light-outline-variant">
            <div>
              <h2 className="font-headline text-title-lg text-light-on-surface">
                Academic Summaries &amp; Official College Notices
              </h2>
              <p className="font-body text-body-sm text-light-on-surface-variant">
                Generate grounded institutional summaries or formal circular drafts using verified RGIL metrics.
              </p>
            </div>
            <div className="inline-flex rounded-sm border border-light-outline-variant p-0.5">
              <button
                type="button"
                onClick={() => setReportMode('summary')}
                className={`px-3 py-1.5 rounded-xs font-label text-label-md cursor-pointer ${
                  reportMode === 'summary'
                    ? 'bg-light-primary text-light-on-primary'
                    : 'text-light-on-surface-variant hover:text-light-on-surface'
                }`}
              >
                Academic Summary
              </button>
              <button
                type="button"
                onClick={() => setReportMode('notice')}
                className={`px-3 py-1.5 rounded-xs font-label text-label-md cursor-pointer ${
                  reportMode === 'notice'
                    ? 'bg-light-primary text-light-on-primary'
                    : 'text-light-on-surface-variant hover:text-light-on-surface'
                }`}
              >
                Official Notice Draft
              </button>
            </div>
          </div>

          <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
            <label className="flex flex-col gap-1">
              <span className="font-label text-label-sm text-light-on-surface-variant">Course Scope</span>
              <select
                value={reportCourse}
                onChange={(e) => {
                  setReportCourse(e.target.value);
                  setReportBatch('');
                }}
                className="px-3 py-2 rounded-sm border border-light-outline-variant bg-light-surface-container-lowest font-body text-body-sm text-light-on-surface"
              >
                <option value="">All Courses (College-wide)</option>
                <option value="LL.B. (3-Year)">LL.B. (3-Year)</option>
                <option value="B.A. LL.B. (5-Year)">B.A. LL.B. (5-Year)</option>
              </select>
            </label>

            <label className="flex flex-col gap-1">
              <span className="font-label text-label-sm text-light-on-surface-variant">Batch Scope</span>
              <select
                value={reportBatch}
                disabled={!reportCourse}
                onChange={(e) => setReportBatch(e.target.value)}
                className="px-3 py-2 rounded-sm border border-light-outline-variant bg-light-surface-container-lowest font-body text-body-sm text-light-on-surface disabled:opacity-50"
              >
                <option value="">All Batches</option>
                {batchOptionsForReport.map((b) => (
                  <option key={b} value={b}>
                    {b}
                  </option>
                ))}
              </select>
            </label>

            {reportMode === 'notice' && (
              <label className="flex flex-col gap-1">
                <span className="font-label text-label-sm text-light-on-surface-variant">Notice Category</span>
                <select
                  value={noticeType}
                  onChange={(e) => setNoticeType(e.target.value)}
                  className="px-3 py-2 rounded-sm border border-light-outline-variant bg-light-surface-container-lowest font-body text-body-sm text-light-on-surface"
                >
                  {NOTICE_TYPES.map((nt) => (
                    <option key={nt} value={nt}>
                      {nt}
                    </option>
                  ))}
                </select>
              </label>
            )}
          </div>

          <label className="flex flex-col gap-1">
            <span className="font-label text-label-sm text-light-on-surface-variant">
              Specific Instructions (Optional)
            </span>
            <textarea
              rows={2}
              value={reportPrompt}
              onChange={(e) => setReportPrompt(e.target.value)}
              placeholder={
                reportMode === 'summary'
                  ? 'e.g., Focus on arrear backlog trends and pass percentage for the Principal’s review.'
                  : 'e.g., Include deadline of 25th March and instruct students to verify Hall Ticket numbers.'
              }
              className="px-3 py-2 rounded-sm border border-light-outline-variant bg-light-surface-container-lowest font-body text-body-sm text-light-on-surface"
            />
          </label>

          <div className="flex items-center justify-between gap-2">
            <button
              type="button"
              disabled={reportBusy}
              onClick={() => void handleGenerateReport()}
              className="inline-flex items-center gap-2 px-4 py-2 rounded-sm bg-light-primary text-light-on-primary hover:bg-light-primary-container font-label text-label-lg cursor-pointer disabled:opacity-60"
            >
              {reportBusy ? <Loader2 className="w-4 h-4 animate-spin" /> : <Sparkles className="w-4 h-4" />}
              <span>{reportMode === 'summary' ? 'Generate Summary' : 'Draft Notice'}</span>
            </button>

            {reportOutput && (
              <button
                type="button"
                onClick={() => void handleCopyText(reportOutput.answer, 'report-out')}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-sm border border-light-outline-variant font-label text-label-md text-light-primary hover:bg-light-surface-container-low cursor-pointer"
              >
                {copiedId === 'report-out' ? <Check className="w-4 h-4" /> : <Copy className="w-4 h-4" />}
                <span>{copiedId === 'report-out' ? 'Copied' : 'Copy Output'}</span>
              </button>
            )}
          </div>

          {reportOutput && (
            <div className="border border-light-outline-variant rounded-sm bg-light-surface-container-low/40 p-4 space-y-2">
              <div className="font-label text-label-sm text-light-on-surface-variant">
                Generated via {reportOutput.engine} · {reportOutput.model} ·{' '}
                {(reportOutput.durationMs / 1000).toFixed(1)}s
              </div>
              <FormattedAnswer text={reportOutput.answer} />
            </div>
          )}
        </section>
      )}

      {/* TAB 3: LOCAL RAG KNOWLEDGE BASE */}
      {activeTab === 'knowledge' && (
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-4 items-start">
          {/* Index New Document Form */}
          <section className="lg:col-span-5 bg-light-surface-container-lowest border border-light-outline-variant rounded p-4 space-y-3">
            <div>
              <h2 className="font-headline text-title-md text-light-on-surface">
                Add to Local Knowledge Base
              </h2>
              <p className="font-body text-body-sm text-light-on-surface-variant">
                Index AKNU circulars, syllabus updates, exam notices, or college policies locally for offline RAG retrieval.
              </p>
            </div>

            {!canManageAdminTools ? (
              <div className="p-3 rounded-sm bg-light-surface-container-low border border-light-outline-variant font-body text-body-sm text-light-on-surface-variant">
                You have read-only access to the knowledge base. Staff with edit permissions can index new documents.
              </div>
            ) : (
              <>
                <label className="flex flex-col gap-1">
                  <span className="font-label text-label-sm text-light-on-surface-variant">Document Title</span>
                  <input
                    type="text"
                    value={ragTitle}
                    onChange={(e) => setRagTitle(e.target.value)}
                    placeholder="e.g., AKNU LL.B. 2025-26 Exam Regulation Circular"
                    className="px-3 py-1.5 rounded-sm border border-light-outline-variant font-body text-body-sm text-light-on-surface"
                  />
                </label>

                <div className="grid grid-cols-2 gap-2.5">
                  <label className="flex flex-col gap-1">
                    <span className="font-label text-label-sm text-light-on-surface-variant">Category</span>
                    <select
                      value={ragDocType}
                      onChange={(e) => setRagDocType(e.target.value)}
                      className="px-2.5 py-1.5 rounded-sm border border-light-outline-variant font-body text-body-sm text-light-on-surface"
                    >
                      <option value="university_circular">University Circular</option>
                      <option value="curriculum">Syllabus / Curriculum</option>
                      <option value="regulation">Academic Regulation</option>
                      <option value="legal_reference">Legal Reference</option>
                      <option value="college_policy">RGIL Policy</option>
                    </select>
                  </label>

                  <label className="flex flex-col gap-1">
                    <span className="font-label text-label-sm text-light-on-surface-variant">Source Authority</span>
                    <input
                      type="text"
                      value={ragSourceName}
                      onChange={(e) => setRagSourceName(e.target.value)}
                      className="px-2.5 py-1.5 rounded-sm border border-light-outline-variant font-body text-body-sm text-light-on-surface"
                    />
                  </label>
                </div>

                <div>
                  <input
                    ref={ragFileInputRef}
                    type="file"
                    accept=".pdf,.docx,.png,.jpg,.jpeg,.xlsx,.xls,.csv,.txt,.md"
                    onChange={(e) => void handleRagFileUpload(e)}
                    className="hidden"
                  />
                  <button
                    type="button"
                    disabled={ragUploading}
                    onClick={() => ragFileInputRef.current?.click()}
                    className="w-full inline-flex items-center justify-center gap-2 px-3 py-2 rounded-sm border border-dashed border-light-primary/60 bg-light-surface-container-low/40 hover:bg-light-surface-container-low font-label text-label-md text-light-primary cursor-pointer disabled:opacity-60"
                  >
                    {ragUploading ? (
                      <Loader2 className="w-4 h-4 animate-spin" />
                    ) : (
                      <Upload className="w-4 h-4" />
                    )}
                    <span>Upload PDF, Word, Image, Excel, or Text File to Index</span>
                  </button>
                </div>

                <div className="relative flex items-center py-1">
                  <div className="flex-grow border-t border-light-outline-variant" />
                  <span className="px-2 font-label text-label-sm text-light-on-surface-variant">
                    or paste text directly
                  </span>
                  <div className="flex-grow border-t border-light-outline-variant" />
                </div>

                <textarea
                  rows={5}
                  value={ragContentText}
                  onChange={(e) => setRagContentText(e.target.value)}
                  placeholder="Paste circular text, fee rules, syllabus notes, or legal reference text here…"
                  className="w-full px-3 py-2 rounded-sm border border-light-outline-variant font-body text-body-sm text-light-on-surface"
                />

                <button
                  type="button"
                  disabled={ragUploading || !ragTitle.trim() || !ragContentText.trim()}
                  onClick={() => void handleRagTextIndex()}
                  className="inline-flex items-center gap-2 px-4 py-2 rounded-sm bg-light-primary text-light-on-primary hover:bg-light-primary-container font-label text-label-md cursor-pointer disabled:opacity-50"
                >
                  <BookOpen className="w-4 h-4" />
                  <span>Index Text into Knowledge Base</span>
                </button>
              </>
            )}
          </section>

          {/* Indexed Documents List */}
          <section className="lg:col-span-7 bg-light-surface-container-lowest border border-light-outline-variant rounded p-4 space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h2 className="font-headline text-title-md text-light-on-surface">
                Indexed Local Documents ({ragDocs.length})
              </h2>
              <div className="flex items-center gap-2">
                <input
                  type="search"
                  value={ragSearchFilter}
                  onChange={(e) => setRagSearchFilter(e.target.value)}
                  placeholder="Filter documents…"
                  className="px-2.5 py-1 rounded-sm border border-light-outline-variant font-body text-body-sm text-light-on-surface"
                />
                <button
                  type="button"
                  onClick={() => void loadRagDocs()}
                  disabled={ragLoading}
                  className="p-1.5 rounded-sm border border-light-outline-variant hover:bg-light-surface-container-low cursor-pointer"
                  aria-label="Reload knowledge base"
                >
                  <RefreshCw className={`w-3.5 h-3.5 ${ragLoading ? 'animate-spin' : ''}`} />
                </button>
              </div>
            </div>

            {ragLoading && ragDocs.length === 0 ? (
              <div className="py-8 text-center font-body text-body-sm text-light-on-surface-variant">
                Loading indexed documents…
              </div>
            ) : filteredRagDocs.length === 0 ? (
              <div className="py-8 text-center font-body text-body-sm text-light-on-surface-variant">
                No matching documents found.
              </div>
            ) : (
              <div className="divide-y divide-light-outline-variant/70">
                {filteredRagDocs.map((doc) => (
                  <div key={doc.id} className="py-3 flex items-start justify-between gap-3">
                    <div className="min-w-0 space-y-1">
                      <div className="font-label text-label-lg text-light-on-surface">
                        {doc.title}
                      </div>
                      <div className="font-body text-[12px] text-light-on-surface-variant tabular-nums">
                        {doc.docType.replace(/_/g, ' ')} · {doc.sourceName} · {doc.chunkCount} chunks
                        {doc.isSystem ? ' · Built-in reference' : ''}
                      </div>
                      {doc.preview && (
                        <p className="font-body text-body-sm text-light-on-surface-variant line-clamp-2">
                          {doc.preview}
                        </p>
                      )}
                    </div>
                    {!doc.isSystem && canManageAdminTools && (
                      <button
                        type="button"
                        onClick={() => void handleDeleteRagDoc(doc.id)}
                        className="p-1.5 text-light-on-surface-variant hover:text-red-700 cursor-pointer shrink-0"
                        title="Remove document"
                      >
                        <Trash2 className="w-4 h-4" />
                      </button>
                    )}
                  </div>
                ))}
              </div>
            )}
          </section>
        </div>
      )}

      {/* TAB 4: DYNAMIC DATABASE SCHEMA & APPROVED RULES */}
      {activeTab === 'schema' && (
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-4 items-start">
          {/* Dynamic SQLite Schema Discovery */}
          <section className="lg:col-span-7 bg-light-surface-container-lowest border border-light-outline-variant rounded p-4 space-y-3">
            <div className="flex items-center justify-between gap-2">
              <div>
                <h2 className="font-headline text-title-md text-light-on-surface">
                  Live Discovered Database Schema
                </h2>
                <p className="font-body text-body-sm text-light-on-surface-variant">
                  Auto-inspected read-only academic tables, dynamic JSON fields, and live coverage. Auth &amp; PII columns are automatically excluded.
                </p>
              </div>
              <button
                type="button"
                onClick={() => void loadSchemaAndMemories(true)}
                disabled={schemaLoading}
                className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-sm border border-light-outline-variant hover:bg-light-surface-container-low font-label text-label-sm cursor-pointer shrink-0"
              >
                <RefreshCw className={`w-3.5 h-3.5 ${schemaLoading ? 'animate-spin' : ''}`} />
                <span>Re-scan</span>
              </button>
            </div>

            {schemaData?.tables ? (
              <div className="space-y-3">
                {schemaData.tables.map((tbl) => (
                  <div
                    key={tbl.table}
                    className="border border-light-outline-variant/80 rounded-sm p-3 space-y-2"
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="font-mono text-[13px] font-semibold text-light-primary">
                        {tbl.table}
                      </span>
                      <span className="font-mono text-[12px] text-light-on-surface-variant tabular-nums">
                        {tbl.rowCount.toLocaleString()} rows · {tbl.columns.length} columns
                      </span>
                    </div>
                    <div className="font-mono text-[11px] text-light-on-surface-variant leading-relaxed">
                      {tbl.columns.map((c) => c.name).join(', ')}
                    </div>
                    {tbl.jsonFields && tbl.jsonFields.length > 0 && (
                      <div className="pt-1.5 border-t border-light-outline-variant/50">
                        <div className="font-label text-label-sm text-light-on-surface-variant mb-1">
                          Discovered Record Attributes ({tbl.jsonFields.length})
                        </div>
                        <div className="flex flex-wrap gap-x-3 gap-y-1 font-mono text-[11px] text-light-on-surface">
                          {tbl.jsonFields.slice(0, 18).map((f) => (
                            <span key={f.key} className="tabular-nums">
                              {f.key} ({f.coveragePct}%)
                            </span>
                          ))}
                        </div>
                      </div>
                    )}
                  </div>
                ))}

                {schemaData.relationships && schemaData.relationships.length > 0 && (
                  <div className="p-3 rounded-sm bg-light-surface-container-low/50 border border-light-outline-variant/70 space-y-1">
                    <div className="font-label text-label-sm text-light-on-surface">
                      Table Relationships
                    </div>
                    <ul className="list-disc pl-4 space-y-0.5 font-mono text-[11px] text-light-on-surface-variant">
                      {schemaData.relationships.map((rel, i) => (
                        <li key={i}>{rel}</li>
                      ))}
                    </ul>
                  </div>
                )}
              </div>
            ) : (
              <div className="py-8 text-center font-body text-body-sm text-light-on-surface-variant">
                {schemaLoading ? 'Inspecting live database schema…' : 'Schema metadata unavailable.'}
              </div>
            )}
          </section>

          {/* Admin-Verified Rules & Memories */}
          <section className="lg:col-span-5 bg-light-surface-container-lowest border border-light-outline-variant rounded p-4 space-y-3">
            <div>
              <h2 className="font-headline text-title-md text-light-on-surface">
                Verified Institutional Rules ({memories.length})
              </h2>
              <p className="font-body text-body-sm text-light-on-surface-variant">
                Only admin-approved definitions and verified query mappings are stored here—unverified AI replies are never auto-learned.
              </p>
            </div>

            {canManageAdminTools && (
              <div className="p-3 rounded-sm bg-light-surface-container-low/40 border border-light-outline-variant/80 space-y-2">
                <div className="font-label text-label-sm text-light-on-surface">
                  Add Custom College Term or Rule
                </div>
                <input
                  type="text"
                  value={newRulePattern}
                  onChange={(e) => setNewRulePattern(e.target.value)}
                  placeholder='Term or phrase (e.g., "distinction students")'
                  className="w-full px-2.5 py-1.5 rounded-sm border border-light-outline-variant bg-light-surface-container-lowest font-body text-body-sm"
                />
                <input
                  type="text"
                  value={newRuleNote}
                  onChange={(e) => setNewRuleNote(e.target.value)}
                  placeholder="Definition (e.g., CGPA >= 7.5 with 0 arrears)"
                  className="w-full px-2.5 py-1.5 rounded-sm border border-light-outline-variant bg-light-surface-container-lowest font-body text-body-sm"
                />
                <button
                  type="button"
                  disabled={savingRule || !newRulePattern.trim() || !newRuleNote.trim()}
                  onClick={() => void handleAddTermRule()}
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-sm bg-light-primary text-light-on-primary font-label text-label-sm cursor-pointer disabled:opacity-50"
                >
                  <Plus className="w-3.5 h-3.5" />
                  <span>Save Verified Rule</span>
                </button>
              </div>
            )}

            {memoriesLoading && memories.length === 0 ? (
              <div className="py-6 text-center font-body text-body-sm text-light-on-surface-variant">
                Loading saved rules…
              </div>
            ) : memories.length === 0 ? (
              <div className="py-6 text-center font-body text-body-sm text-light-on-surface-variant">
                No verified institutional rules saved yet.
              </div>
            ) : (
              <div className="divide-y divide-light-outline-variant/60 max-h-[420px] overflow-y-auto">
                {memories.map((mem) => (
                  <div key={mem.id} className="py-2.5 flex items-start justify-between gap-2">
                    <div className="min-w-0">
                      <div className="font-label text-label-md text-light-on-surface">
                        {mem.questionPattern}
                      </div>
                      <div className="font-body text-body-sm text-light-on-surface-variant">
                        {mem.ruleNote || 'Verified query routing rule'}
                      </div>
                      <div className="font-mono text-[11px] text-light-on-surface-variant tabular-nums">
                        {mem.kind} · used {mem.useCount}×
                      </div>
                    </div>
                    {canManageAdminTools && (
                      <button
                        type="button"
                        onClick={() => void handleDeleteMemory(mem.id)}
                        className="p-1 text-light-on-surface-variant hover:text-red-700 cursor-pointer shrink-0"
                        title="Delete rule"
                      >
                        <Trash2 className="w-3.5 h-3.5" />
                      </button>
                    )}
                  </div>
                ))}
              </div>
            )}
          </section>
        </div>
      )}

      {/* TAB 5: OLLAMA LOCAL SETUP GUIDE */}
      {activeTab === 'setup' && (
        <section className="bg-light-surface-container-lowest border border-light-outline-variant rounded p-5 space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-2 pb-3 border-b border-light-outline-variant">
            <div>
              <h2 className="font-headline text-title-lg text-light-on-surface">
                Offline Ollama Configuration (Ubuntu Server)
              </h2>
              <p className="font-body text-body-sm text-light-on-surface-variant">
                100% local execution with zero cloud API calls. Recommended default: <code className="font-mono">qwen3.5:9b</code> plus optional <code className="font-mono">nomic-embed-text</code> for vector RAG.
              </p>
            </div>
            <div className="inline-flex items-center gap-1.5 font-label text-label-md">
              {status?.online ? (
                <>
                  <CheckCircle2 className="w-4 h-4 text-emerald-700" />
                  <span className="text-emerald-800">Connected ({status.baseUrl})</span>
                </>
              ) : (
                <>
                  <AlertCircle className="w-4 h-4 text-amber-700" />
                  <span className="text-amber-800">Ollama not reachable at {status?.baseUrl || 'http://127.0.0.1:11434'}</span>
                </>
              )}
            </div>
          </div>

          <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
            <div className="space-y-2.5">
              <h3 className="font-label text-label-lg text-light-on-surface">
                1. Pull Recommended Local Models
              </h3>
              <pre className="p-3 rounded-sm bg-light-surface-container-low border border-light-outline-variant font-mono text-[12px] text-light-on-surface overflow-x-auto">
{`# Install primary reasoning model
ollama pull qwen3.5:9b

# Optional: local vector embeddings for hybrid RAG (~274 MB)
ollama pull nomic-embed-text

# Start local Ollama service
ollama serve`}
              </pre>
              <p className="font-body text-body-sm text-light-on-surface-variant">
                Even if Ollama is offline, all database queries, curriculum lookups, statistical analytics, data verification, and offline BM25 knowledge search continue working deterministically.
              </p>
            </div>

            <div className="space-y-2.5">
              <h3 className="font-label text-label-lg text-light-on-surface">
                2. Recommended CPU-Friendly Models
              </h3>
              <div className="divide-y divide-light-outline-variant/60 border border-light-outline-variant rounded-sm">
                {(status?.recommendedModels || []).map((rec) => (
                  <div key={rec.name} className="p-2.5 flex items-start justify-between gap-2">
                    <div>
                      <div className="font-mono text-[12px] font-semibold text-light-primary">
                        {rec.name}
                      </div>
                      <div className="font-body text-body-sm text-light-on-surface-variant">
                        {rec.note}
                      </div>
                    </div>
                    <span className="font-mono text-[12px] text-light-on-surface-variant shrink-0 tabular-nums">
                      {rec.sizeLabel}
                    </span>
                  </div>
                ))}
              </div>
            </div>
          </div>
        </section>
      )}
    </div>
  );
};
