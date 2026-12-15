/**
 * Component 8: Local Knowledge Base & Offline RAG Engine
 *
 * - Stores local documents (university circulars, academic regulations, curricula,
 *   examination schedules, readmission orders, administrative memos) in SQLite.
 * - Splits documents into semantically coherent heading-aware chunks.
 * - Computes local vector embeddings via Ollama (`nomic-embed-text` / `all-minilm`)
 *   when available AND always builds deterministic offline BM25 sparse term indexes
 *   so retrieval works 100% offline with zero cloud APIs.
 * - Auto-seeds authoritative RGIL / AKNU regulations & curriculum documents once.
 */

import crypto from 'node:crypto';
import { db, runInTransaction } from '../db.ts';
import { callOllamaEmbedSafe } from '../localLlm.ts';
import {
  AKNU_CATALOG,
  AKNU_READMISSION_NOTES,
  AKNU_RULES,
  DISCONTINUATION_REASONS,
} from '../../src/data/aknuCatalog.ts';
import type { RagDocumentRecord, RagRetrievalHit } from './types.ts';

const STOP_WORDS = new Set([
  'the', 'and', 'for', 'with', 'from', 'that', 'this', 'what', 'when', 'where', 'which',
  'who', 'how', 'does', 'are', 'was', 'were', 'been', 'being', 'about', 'into', 'your',
  'their', 'have', 'has', 'had', 'will', 'would', 'could', 'should', 'can', 'may', 'might',
  'not', 'but', 'all', 'any', 'each', 'few', 'more', 'most', 'other', 'some', 'such', 'than',
  'too', 'very', 'just', 'also', 'our', 'you', 'they', 'them', 'its', 'per', 'via',
  'please', 'tell', 'show', 'give', 'list', 'explain', 'define', 'describe',
]);

const DOMAIN_SYNONYMS: Record<string, string[]> = {
  bns: ['bharatiya', 'nyaya', 'sanhita', 'ipc', 'crimes'],
  bnss: ['bharatiya', 'nagarika', 'suraksha', 'sanhita', 'crpc'],
  bsa: ['bharatiya', 'sakshya', 'adhiniyam', 'evidence'],
  llb: ['3-year', 'three', 'year', 'law', 'bachelor'],
  ballb: ['5-year', 'five', 'year', 'integrated'],
  arrear: ['backlog', 'fail', 'failed', 'supplementary'],
  arrears: ['backlogs', 'fail', 'failed', 'supplementary'],
  backlog: ['arrear', 'arrears', 'supplementary'],
  cgpa: ['sgpa', 'grade', 'percentage', 'division', 'class'],
  break: ['readmission', 'discontinued', 'rule', 'gap'],
  tc: ['transfer', 'certificate', 'migration'],
  bci: ['bar', 'council', 'india', 'aibe'],
  aknu: ['adikavi', 'nannaya', 'university', 'rajamahendravaram'],
  jvd: ['jagananna', 'vidya', 'deevena', 'scholarship'],
};

function tokenizeText(text: string, expandSynonyms = false): string[] {
  const base = String(text || '')
    .toLowerCase()
    .replace(/[^a-z0-9.\-+\s]/g, ' ')
    .split(/\s+/)
    .map((t) => t.replace(/^[.\-+]+|[.\-+]+$/g, ''))
    .filter((t) => t.length >= 2 && !STOP_WORDS.has(t));

  if (!expandSynonyms) return base;
  const expanded = [...base];
  for (const tok of base) {
    const syns = DOMAIN_SYNONYMS[tok];
    if (syns) expanded.push(...syns);
  }
  return expanded;
}

function buildTermFreqMap(tokens: string[]): Record<string, number> {
  const tf: Record<string, number> = {};
  for (const t of tokens) {
    tf[t] = (tf[t] || 0) + 1;
  }
  return tf;
}

function cosineSimilarity(a: number[], b: number[]): number {
  if (!a.length || a.length !== b.length) return 0;
  let dot = 0;
  let magA = 0;
  let magB = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
    magA += a[i] * a[i];
    magB += b[i] * b[i];
  }
  const denom = Math.sqrt(magA) * Math.sqrt(magB);
  return denom > 0 ? dot / denom : 0;
}

export function chunkDocumentText(
  text: string,
  fallbackHeading: string,
  maxChars = 900,
  overlapChars = 120,
): Array<{ heading: string; text: string }> {
  const normalized = String(text || '')
    .replace(/\r\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  if (!normalized) return [];

  const paragraphs = normalized.split(/\n\n+/);
  const chunks: Array<{ heading: string; text: string }> = [];
  let currentHeading = fallbackHeading;
  let buffer = '';

  const flush = () => {
    const trimmed = buffer.trim();
    if (trimmed.length >= 20) {
      chunks.push({ heading: currentHeading, text: trimmed });
    }
    buffer = '';
  };

  for (const para of paragraphs) {
    const p = para.trim();
    if (!p) continue;

    // Detect markdown or short title-case headings
    const headingMatch = /^#{1,4}\s+(.+)$/.exec(p);
    if (headingMatch) {
      flush();
      currentHeading = headingMatch[1].trim().slice(0, 120);
      continue;
    }
    if (p.length <= 90 && !p.endsWith('.') && /^[A-Z0-9][^\n]{2,85}$/.test(p) && !p.includes('\n')) {
      if (buffer.length > 200) flush();
      currentHeading = p;
      buffer = buffer ? `${buffer}\n\n${p}` : p;
      continue;
    }

    if ((buffer.length + p.length + 2) <= maxChars) {
      buffer = buffer ? `${buffer}\n\n${p}` : p;
    } else {
      if (buffer) {
        const prevTail = buffer.slice(-overlapChars).trim();
        flush();
        buffer = prevTail ? `${prevTail}\n${p}` : p;
      } else {
        buffer = p;
      }
      while (buffer.length > maxChars * 1.2) {
        const slice = buffer.slice(0, maxChars);
        const breakIdx = Math.max(slice.lastIndexOf('. '), slice.lastIndexOf('\n'), Math.floor(maxChars * 0.7));
        chunks.push({ heading: currentHeading, text: buffer.slice(0, breakIdx + 1).trim() });
        buffer = buffer.slice(Math.max(1, breakIdx + 1 - overlapChars)).trim();
      }
    }
  }
  flush();

  return chunks;
}

interface CompiledRagChunk {
  id: string;
  docId: string;
  docTitle: string;
  docType: string;
  sourceName: string;
  heading: string;
  chunkText: string;
  tf: Record<string, number>;
  totalLen: number;
  embeddingModel: string;
  vec: number[];
}

interface CompiledRagIndex {
  chunks: CompiledRagChunk[];
  df: Map<string, number>;
  avgLen: number;
  hasAnyEmbeddings: boolean;
  builtAt: number;
}

let cachedRagIndex: CompiledRagIndex | null = null;
let lastRagIndexCacheHit = false;
const queryEmbedCache = new Map<string, { embedding: number[]; model: string; ts: number }>();
const MAX_QUERY_EMBED_CACHE = 64;

export function invalidateRagIndexCache(): void {
  cachedRagIndex = null;
}

export function wasLastRagIndexCached(): boolean {
  return lastRagIndexCacheHit;
}

function getCompiledRagIndex(): { index: CompiledRagIndex; cached: boolean } {
  if (cachedRagIndex) {
    lastRagIndexCacheHit = true;
    return { index: cachedRagIndex, cached: true };
  }
  lastRagIndexCacheHit = false;
  const rows = db
    .prepare(
      `SELECT c.id, c.doc_id, c.heading, c.chunk_text, c.tokens_json, c.embedding_json, c.embedding_model,
              d.title AS doc_title, d.doc_type, d.source_name
       FROM ai_rag_chunks c
       JOIN ai_rag_documents d ON d.id = c.doc_id`,
    )
    .all() as unknown as Array<Record<string, unknown>>;

  const df = new Map<string, number>();
  let totalLenSum = 0;
  let hasAnyEmbeddings = false;
  const chunks: CompiledRagChunk[] = [];

  for (const r of rows) {
    let tf: Record<string, number> = {};
    try {
      tf = JSON.parse(String(r.tokens_json || '{}')) as Record<string, number>;
    } catch {
      tf = {};
    }
    let totalLen = 0;
    for (const [term, count] of Object.entries(tf)) {
      totalLen += Number(count) || 0;
      df.set(term, (df.get(term) || 0) + 1);
    }
    totalLenSum += totalLen;

    let vec: number[] = [];
    const embRaw = String(r.embedding_json || '[]');
    if (embRaw.length > 10) {
      try {
        const parsedVec = JSON.parse(embRaw);
        if (Array.isArray(parsedVec) && parsedVec.length > 0) {
          vec = parsedVec as number[];
          hasAnyEmbeddings = true;
        }
      } catch {
        vec = [];
      }
    }

    chunks.push({
      id: String(r.id || ''),
      docId: String(r.doc_id || ''),
      docTitle: String(r.doc_title || ''),
      docType: String(r.doc_type || ''),
      sourceName: String(r.source_name || ''),
      heading: String(r.heading || ''),
      chunkText: String(r.chunk_text || ''),
      tf,
      totalLen,
      embeddingModel: String(r.embedding_model || ''),
      vec,
    });
  }

  cachedRagIndex = {
    chunks,
    df,
    avgLen: totalLenSum / Math.max(1, chunks.length),
    hasAnyEmbeddings,
    builtAt: Date.now(),
  };
  return { index: cachedRagIndex, cached: false };
}

export async function indexRagDocument(input: {
  id?: string;
  title: string;
  docType: string;
  sourceName: string;
  fileName?: string;
  contentText: string;
  metadata?: Record<string, unknown>;
  isSystem?: boolean;
  indexedBy: string;
  skipEmbeddings?: boolean;
}): Promise<RagDocumentRecord> {

  const title = String(input.title || '').trim().slice(0, 200);
  const contentText = String(input.contentText || '').trim().slice(0, 180_000);
  if (!title || contentText.length < 15) {
    throw new Error('Document title and readable content are required to index into the local knowledge base.');
  }

  const docType = String(input.docType || 'administrative').trim().slice(0, 60);
  const sourceName = String(input.sourceName || 'RGIL Local Archive').trim().slice(0, 120);
  const fileName = String(input.fileName || '').trim().slice(0, 160);
  const contentHash = crypto.createHash('sha256').update(`${docType}|${title}|${contentText}`).digest('hex');

  // Avoid duplicate re-indexing when an identical document is already stored
  if (!input.id) {
    const existingDup = db
      .prepare(
        `SELECT id, title, doc_type, source_name, file_name, content_text, chunk_count, is_system, indexed_by, created_at, updated_at, metadata_json
         FROM ai_rag_documents
         WHERE title = ? AND doc_type = ?
         LIMIT 5`,
      )
      .all(title, docType) as unknown as Array<Record<string, unknown>>;

    for (const row of existingDup) {
      let existingHash = '';
      try {
        existingHash = String((JSON.parse(String(row.metadata_json || '{}')) as { contentSha256?: string }).contentSha256 || '');
      } catch {
        existingHash = '';
      }
      if (existingHash === contentHash || String(row.content_text || '') === contentText) {
        return {
          id: String(row.id || ''),
          title: String(row.title || ''),
          docType: String(row.doc_type || docType),
          sourceName: String(row.source_name || sourceName),
          fileName: String(row.file_name || fileName),
          chunkCount: Number(row.chunk_count || 0),
          isSystem: Number(row.is_system) === 1,
          indexedBy: String(row.indexed_by || input.indexedBy),
          createdAt: String(row.created_at || ''),
          updatedAt: String(row.updated_at || ''),
          preview: String(row.content_text || '').slice(0, 220),
        };
      }
    }
  }

  const docId = input.id || `ragdoc_${crypto.randomBytes(6).toString('hex')}`;
  const now = new Date().toISOString();

  const rawChunks = chunkDocumentText(contentText, title);
  const preparedChunks: Array<{
    id: string;
    index: number;
    heading: string;
    text: string;
    tfJson: string;
    embeddingJson: string;
    embeddingModel: string;
  }> = [];

  for (let i = 0; i < rawChunks.length; i++) {
    const c = rawChunks[i];
    const tokens = tokenizeText(`${title} ${c.heading} ${c.text}`, false);
    const tfJson = JSON.stringify(buildTermFreqMap(tokens));

    let embeddingJson = '[]';
    let embeddingModel = '';
    if (!input.skipEmbeddings && i < 24) {
      const emb = await callOllamaEmbedSafe(`${c.heading}\n${c.text}`);
      if (emb) {
        embeddingJson = JSON.stringify(emb.embedding);
        embeddingModel = emb.model;
      }
    }

    preparedChunks.push({
      id: `${docId}_c${i}`,
      index: i,
      heading: c.heading.slice(0, 140),
      text: c.text,
      tfJson,
      embeddingJson,
      embeddingModel,
    });
  }

  runInTransaction(() => {
    db.prepare(
      `INSERT INTO ai_rag_documents (
        id, title, doc_type, source_name, file_name, content_text, metadata_json, chunk_count, is_system, indexed_by, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        title = excluded.title,
        doc_type = excluded.doc_type,
        source_name = excluded.source_name,
        file_name = excluded.file_name,
        content_text = excluded.content_text,
        metadata_json = excluded.metadata_json,
        chunk_count = excluded.chunk_count,
        updated_at = excluded.updated_at`,
    ).run(
      docId,
      title,
      docType,
      sourceName,
      fileName,
      contentText,
      JSON.stringify({ ...(input.metadata || {}), contentSha256: contentHash }),
      preparedChunks.length,
      input.isSystem ? 1 : 0,
      String(input.indexedBy || 'system').slice(0, 64),
      now,
      now,
    );

    db.prepare('DELETE FROM ai_rag_chunks WHERE doc_id = ?').run(docId);

    const insertChunk = db.prepare(
      `INSERT INTO ai_rag_chunks (
        id, doc_id, chunk_index, heading, chunk_text, tokens_json, embedding_json, embedding_model, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    for (const pc of preparedChunks) {
      insertChunk.run(
        pc.id,
        docId,
        pc.index,
        pc.heading,
        pc.text,
        pc.tfJson,
        pc.embeddingJson,
        pc.embeddingModel,
        now,
      );
    }
  });

  invalidateRagIndexCache();

  return {
    id: docId,
    title,
    docType,
    sourceName,
    fileName,
    chunkCount: preparedChunks.length,
    isSystem: Boolean(input.isSystem),
    indexedBy: input.indexedBy,
    createdAt: now,
    updatedAt: now,
    preview: contentText.slice(0, 220),
  };
}

let systemKnowledgeSeeded = false;

/**
 * Ensures authoritative built-in RGIL / AKNU academic regulations, curriculum syllabus,
 * and legal reference summaries are indexed in SQLite for instant offline RAG.
 */
export async function ensureSystemRagKnowledgeSeeded(): Promise<void> {
  if (systemKnowledgeSeeded) return;
  systemKnowledgeSeeded = true;

  const existingCount = db
    .prepare('SELECT COUNT(*) AS cnt FROM ai_rag_documents WHERE is_system = 1')
    .get() as unknown as { cnt?: number };

  if (Number(existingCount?.cnt || 0) >= 3) {
    return;
  }

  const llbSemText = AKNU_CATALOG.LLB.sems
    .map(
      (papers, idx) =>
        `### LL.B. (3-Year) Semester ${idx + 1} (${papers.length} papers, ${papers.reduce((s, p) => s + p.credits, 0)} credits)\n` +
        papers
          .map(
            (p, pIdx) =>
              `${pIdx + 1}. ${p.name} — External: ${p.ext}, Internal: ${p.int}, Credits: ${p.credits}`,
          )
          .join('\n'),
    )
    .join('\n\n');

  const ballbSemText = AKNU_CATALOG.BALLB.sems
    .map(
      (papers, idx) =>
        `### B.A. LL.B. (5-Year) Semester ${idx + 1} (${papers.length} papers, ${papers.reduce((s, p) => s + p.credits, 0)} credits)\n` +
        papers
          .map(
            (p, pIdx) =>
              `${pIdx + 1}. ${p.name} — External: ${p.ext}, Internal: ${p.int}, Credits: ${p.credits}`,
          )
          .join('\n'),
    )
    .join('\n\n');

  const systemDocs = [
    {
      id: 'sys_aknu_regulations',
      title: 'AKNU Law Academic Regulations, Evaluation & Readmission Rules',
      docType: 'regulation',
      sourceName: 'Adikavi Nannaya University (AKNU) Official Regulations',
      contentText: [
        '## Examination & Marking Scheme',
        ...AKNU_RULES,
        '',
        '## Degree Classification (CGPA Thresholds)',
        'Distinction: CGPA 7.00 and above (all papers cleared). First Class: CGPA 6.00 to 6.99. Second Class: CGPA 5.00 to 5.99. Pass Class: CGPA 4.00 to 4.99.',
        '',
        '## Discontinuation, Break of Study & Readmission Rules',
        ...AKNU_READMISSION_NOTES,
        '',
        '## Recognized Discontinuation Reasons',
        ...DISCONTINUATION_REASONS,
      ].join('\n\n'),
    },
    {
      id: 'sys_aknu_llb_curriculum',
      title: 'AKNU LL.B. (3-Year) Official Course Curriculum & Subjects',
      docType: 'curriculum',
      sourceName: 'AKNU / RGIL Official Syllabus (w.e.f. 2021–24 & 2024–25)',
      contentText: [
        `## LL.B. (3-Year) Overview`,
        `Programme: ${AKNU_CATALOG.LLB.label}. Total Semesters: ${AKNU_CATALOG.LLB.sems.length}. Total Papers: ${AKNU_CATALOG.LLB.sems.reduce((s, sem) => s + sem.length, 0)} papers (${AKNU_CATALOG.LLB.sems.reduce((s, sem) => s + sem.reduce((a, p) => a + p.credits, 0), 0)} total credits).`,
        '',
        llbSemText,
      ].join('\n\n'),
    },
    {
      id: 'sys_aknu_ballb_curriculum',
      title: 'AKNU B.A. LL.B. (5-Year) Official Course Curriculum & Subjects',
      docType: 'curriculum',
      sourceName: 'AKNU / RGIL Official Syllabus (w.e.f. 2019–24 & 2024–25)',
      contentText: [
        `## B.A. LL.B. (5-Year) Overview`,
        `Programme: ${AKNU_CATALOG.BALLB.label}. Total Semesters: ${AKNU_CATALOG.BALLB.sems.length}. Total Papers: ${AKNU_CATALOG.BALLB.sems.reduce((s, sem) => s + sem.length, 0)} papers (${AKNU_CATALOG.BALLB.sems.reduce((s, sem) => s + sem.reduce((a, p) => a + p.credits, 0), 0)} total credits).`,
        '',
        ballbSemText,
      ].join('\n\n'),
    },
    {
      id: 'sys_indian_legal_reference',
      title: 'Indian Legal Education & New Criminal Laws Reference (BNS, BNSS, BSA, BCI, AIBE)',
      docType: 'reference',
      sourceName: 'RGIL Offline Academic Legal Reference',
      contentText: [
        '## Bharatiya Nyaya Sanhita (BNS), 2023',
        'The Bharatiya Nyaya Sanhita (BNS), 2023 is the principal criminal code of India that replaced the Indian Penal Code (IPC), 1860 with effect from 1 July 2024. It comprises 358 sections (streamlined from 511 in the IPC), reorganizes offences with crimes against women and children prioritized, introduces community service as a punishment for minor offences, and explicitly defines organized crime, terrorism, and mob lynching. In AKNU LL.B. Semester I and B.A. LL.B. Semester IV, it is taught under Law of Crimes-I.',
        '',
        '## Bharatiya Nagarik Suraksha Sanhita (BNSS), 2023',
        'The Bharatiya Nagarik Suraksha Sanhita (BNSS), 2023 replaced the Code of Criminal Procedure (CrPC), 1973 from 1 July 2024. It governs criminal investigation, Zero FIR, electronic summons, mandatory forensic video-recording for serious offences, timelines for charge sheets and judgments, and trial procedures. Taught under Law of Crimes-II in Semester V (LL.B.) and Semester IX (B.A. LL.B.).',
        '',
        '## Bharatiya Sakshya Adhiniyam (BSA), 2023',
        'The Bharatiya Sakshya Adhiniyam (BSA), 2023 replaced the Indian Evidence Act, 1872 from 1 July 2024. It modernizes rules of evidence in Indian courts and explicitly recognizes electronic and digital records as primary evidence. Taught under Law of Evidence.',
        '',
        '## Bar Council of India (BCI) & All India Bar Examination (AIBE)',
        'The Bar Council of India (BCI) is the statutory regulatory body established under the Advocates Act, 1961 to regulate legal practice and legal education in India. Law graduates from BCI-recognized colleges like Rajiv Gandhi Institute of Law (RGIL), Kakinada (affiliated to Adikavi Nannaya University) must enroll with a State Bar Council and pass the All India Bar Examination (AIBE) to receive a Certificate of Practice (CoP).',
        '',
        '## Adikavi Nannaya University (AKNU) & Rajiv Gandhi Institute of Law (RGIL)',
        'Adikavi Nannaya University (AKNU), located in Rajamahendravaram, Andhra Pradesh, is the affiliating state university for Rajiv Gandhi Institute of Law (RGIL), Kakinada. RGIL conducts the 3-Year LL.B. (6 semesters) and 5-Year Integrated B.A. LL.B. (10 semesters) programmes under AP LAWCET Convener, Management, and Spot admission quotas.',
      ].join('\n\n'),
    },
  ];

  for (const doc of systemDocs) {
    await indexRagDocument({
      ...doc,
      isSystem: true,
      indexedBy: 'system',
      skipEmbeddings: true, // fast offline startup; BM25 always works immediately
    });
  }
}

export function listRagDocuments(limit = 100): RagDocumentRecord[] {
  const safeLimit = Math.max(1, Math.min(200, Number(limit) || 100));
  const rows = db
    .prepare(
      `SELECT id, title, doc_type, source_name, file_name, content_text, chunk_count, is_system, indexed_by, created_at, updated_at
       FROM ai_rag_documents
       ORDER BY is_system ASC, updated_at DESC
       LIMIT ?`,
    )
    .all(safeLimit) as unknown as Array<Record<string, unknown>>;

  return rows.map((r) => ({
    id: String(r.id || ''),
    title: String(r.title || ''),
    docType: String(r.doc_type || 'administrative'),
    sourceName: String(r.source_name || ''),
    fileName: String(r.file_name || ''),
    chunkCount: Number(r.chunk_count) || 0,
    isSystem: Number(r.is_system) === 1,
    indexedBy: String(r.indexed_by || 'system'),
    createdAt: String(r.created_at || ''),
    updatedAt: String(r.updated_at || ''),
    preview: String(r.content_text || '').slice(0, 220),
  }));
}

export function deleteRagDocument(id: string): boolean {
  const cleanId = String(id || '').trim();
  if (!cleanId) return false;
  // Prevent deleting core built-in system regulations
  const existing = db
    .prepare('SELECT is_system FROM ai_rag_documents WHERE id = ? LIMIT 1')
    .get(cleanId) as unknown as { is_system?: number } | undefined;
  if (!existing || Number(existing.is_system) === 1) return false;

  const info = db.prepare('DELETE FROM ai_rag_documents WHERE id = ?').run(cleanId);
  if (Number(info.changes) > 0) {
    invalidateRagIndexCache();
    return true;
  }
  return false;
}

/**
 * Hybrid Local RAG Search:
 * Uses pre-compiled in-memory BM25 term frequencies & vector index (<1 ms offline!)
 * plus LRU-cached Ollama query embeddings whenever vector chunks are present.
 */
export async function searchLocalRagKnowledge(
  query: string,
  options?: { limit?: number; docTypes?: string[]; minScore?: number },
): Promise<RagRetrievalHit[]> {
  await ensureSystemRagKnowledgeSeeded();

  const limit = Math.max(1, Math.min(10, options?.limit ?? 3));
  const minScore = options?.minScore ?? 1.2;

  const queryTokens = tokenizeText(query, true);
  if (queryTokens.length === 0) return [];

  const { index } = getCompiledRagIndex();
  const targetChunks =
    options?.docTypes && options.docTypes.length > 0
      ? index.chunks.filter((c) => options.docTypes!.includes(c.docType))
      : index.chunks;

  if (targetChunks.length === 0) return [];

  let queryEmbedding: { embedding: number[]; model: string } | null = null;
  if (index.hasAnyEmbeddings && targetChunks.some((c) => c.vec.length > 0)) {
    const qKey = query.trim().toLowerCase().slice(0, 240);
    const cachedEmb = queryEmbedCache.get(qKey);
    if (cachedEmb && Date.now() - cachedEmb.ts < 120_000) {
      queryEmbedding = { embedding: cachedEmb.embedding, model: cachedEmb.model };
    } else {
      queryEmbedding = await callOllamaEmbedSafe(query);
      if (queryEmbedding) {
        if (queryEmbedCache.size >= MAX_QUERY_EMBED_CACHE) {
          const oldest = queryEmbedCache.keys().next().value;
          if (oldest) queryEmbedCache.delete(oldest);
        }
        queryEmbedCache.set(qKey, { ...queryEmbedding, ts: Date.now() });
      }
    }
  }

  const docCount = Math.max(1, index.chunks.length);
  const avgLen = Math.max(1, index.avgLen);
  const k1 = 1.4;
  const b = 0.72;
  const uniqueQueryTerms = Array.from(new Set(queryTokens));
  const normQuery = query.toLowerCase().trim();

  const scored: RagRetrievalHit[] = [];

  for (const item of targetChunks) {
    let bm25 = 0;
    let matchedDistinctTerms = 0;

    for (const term of uniqueQueryTerms) {
      const freq = item.tf[term] || 0;
      if (freq > 0) {
        matchedDistinctTerms++;
        const nqi = index.df.get(term) || 0;
        const idf = Math.log(1 + (docCount - nqi + 0.5) / (nqi + 0.5));
        bm25 += idf * ((freq * (k1 + 1)) / (freq + k1 * (1 - b + b * (item.totalLen / avgLen))));
      }
    }

    const headingLow = item.heading.toLowerCase();
    const titleLow = item.docTitle.toLowerCase();
    if (normQuery.length >= 4 && (headingLow.includes(normQuery) || titleLow.includes(normQuery))) {
      bm25 += 4.5;
    }

    let finalScore = bm25;
    let matchMethod: 'hybrid-vector' | 'bm25-offline' = 'bm25-offline';

    if (
      queryEmbedding &&
      item.embeddingModel === queryEmbedding.model &&
      item.vec.length === queryEmbedding.embedding.length
    ) {
      const cos = cosineSimilarity(queryEmbedding.embedding, item.vec);
      if (cos > 0.3) {
        finalScore = bm25 + cos * 6.0;
        matchMethod = 'hybrid-vector';
      }
    }

    if (finalScore >= minScore && (matchedDistinctTerms >= 1 || matchMethod === 'hybrid-vector')) {
      scored.push({
        chunkId: item.id,
        docId: item.docId,
        docTitle: item.docTitle,
        docType: item.docType,
        sourceName: item.sourceName,
        heading: item.heading,
        chunkText: item.chunkText,
        score: Number(finalScore.toFixed(2)),
        matchMethod,
      });
    }
  }

  return scored.sort((a, b) => b.score - a.score).slice(0, limit);
}
