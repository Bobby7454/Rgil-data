/**
 * Autonomous External Web Research & Self-Learning Knowledge Engine
 *
 * Enables the RGIL Local AI Analyst to gather real, authoritative knowledge from
 * outside public sources on its own, store it permanently in SQLite (`ai_web_knowledge`),
 * and automatically apply learned facts to answer future questions (even offline!).
 *
 * Security & Privacy Guarantees:
 * - Zero PII ever sent externally: strips register numbers, mobile numbers, emails, Aadhaar.
 * - Strict SSRF protection: validates URL schemes, allowlisted public hosts, DNS-resolved
 *   public IP addresses (blocking loopback/private/link-local/metadata IPs), and safe redirects.
 * - Safe plain-text extraction: strips all HTML/scripts cleanly; never injects raw HTML.
 * - Parameterized SQLite queries for all reads/writes.
 */

import crypto from 'node:crypto';
import dns from 'node:dns/promises';
import net from 'node:net';
import { db } from './db.ts';
import type { FullDatabaseProfile } from './localAiAnalytics.ts';

export interface WebKnowledgeRecord {
  id: string;
  topic: string;
  normalizedTopic: string;
  sourceName: string;
  sourceUrl: string;
  summary: string;
  keyFacts: string[];
  tags: string[];
  autoLearned: boolean;
  useCount: number;
  fetchedAt: string;
  updatedAt: string;
}

const MAX_RESPONSE_BYTES = 260_000;
const FETCH_TIMEOUT_MS = 8_500;
const MAX_REDIRECTS = 2;

const ALLOWED_EXACT_HOSTS = new Set([
  'en.wikipedia.org',
  'api.duckduckgo.com',
  'aknu.edu.in',
  'www.aknu.edu.in',
  'barcouncilofindia.org',
  'www.barcouncilofindia.org',
  'apsche.ap.gov.in',
  'cets.apsche.ap.gov.in',
  'ugc.gov.in',
  'www.ugc.gov.in',
  'indiacode.nic.in',
  'www.indiacode.nic.in',
  'legislative.gov.in',
  'jnanabhumi.ap.gov.in',
  'lawmin.gov.in',
  'www.lawmin.gov.in',
  'ecourts.gov.in',
  'www.ecourts.gov.in',
]);

const ALLOWED_HOST_SUFFIXES = [
  '.wikipedia.org',
  '.edu.in',
  '.ac.in',
  '.gov.in',
  '.nic.in',
];

function isAllowedKnowledgeHost(hostname: string): boolean {
  const host = hostname.trim().toLowerCase().replace(/\.$/, '');
  if (!host || host === 'localhost' || net.isIP(host) !== 0) return false;
  if (ALLOWED_EXACT_HOSTS.has(host)) return true;
  return ALLOWED_HOST_SUFFIXES.some((suffix) => host.endsWith(suffix) && host.length > suffix.length + 1);
}

function isPrivateOrBlockedIp(ip: string): boolean {
  const clean = ip.trim().toLowerCase();
  if (!clean) return true;

  // Handle IPv4-mapped IPv6 addresses like ::ffff:127.0.0.1
  if (clean.startsWith('::ffff:')) {
    return isPrivateOrBlockedIp(clean.slice(7));
  }

  if (net.isIPv4(clean)) {
    const parts = clean.split('.').map((n) => Number(n));
    if (parts.length !== 4 || parts.some((n) => Number.isNaN(n) || n < 0 || n > 255)) return true;
    const [a, b] = parts;
    if (a === 0 || a === 10 || a === 127) return true;
    if (a === 169 && b === 254) return true; // link-local / cloud metadata
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT
    if (a >= 224) return true; // multicast / reserved
    return false;
  }

  if (net.isIPv6(clean)) {
    if (clean === '::' || clean === '::1') return true;
    if (clean.startsWith('fc') || clean.startsWith('fd')) return true; // unique local
    if (clean.startsWith('fe8') || clean.startsWith('fe9') || clean.startsWith('fea') || clean.startsWith('feb')) {
      return true; // link-local
    }
    if (clean.startsWith('ff')) return true; // multicast
    return false;
  }

  return true;
}

export async function validateExternalUrl(rawUrl: string): Promise<URL> {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    throw new Error('Invalid external URL format.');
  }

  if (parsed.username || parsed.password) {
    throw new Error('Credentials in external URLs are not allowed.');
  }

  const host = parsed.hostname.toLowerCase();
  const isOfficialIndianDomain =
    host.endsWith('.gov.in') || host.endsWith('.nic.in') || host.endsWith('.edu.in') || host.endsWith('.ac.in');

  if (parsed.protocol !== 'https:' && !(parsed.protocol === 'http:' && isOfficialIndianDomain)) {
    throw new Error('Only HTTPS public URLs (or official .edu.in / .gov.in sites) are allowed.');
  }

  if (!isAllowedKnowledgeHost(host)) {
    throw new Error(
      `Host "${host}" is not in the trusted academic/public knowledge allowlist (Wikipedia, DuckDuckGo, .edu.in, .ac.in, .gov.in, .nic.in, barcouncilofindia.org).`,
    );
  }

  const resolved = await dns.lookup(host, { all: true });
  if (!Array.isArray(resolved) || resolved.length === 0) {
    throw new Error(`Could not resolve host "${host}".`);
  }
  for (const entry of resolved) {
    if (isPrivateOrBlockedIp(entry.address)) {
      throw new Error(`Blocked non-public destination for host "${host}".`);
    }
  }

  return parsed;
}

async function safeExternalFetchText(
  rawUrl: string,
  acceptHeader = 'application/json, text/plain, text/html;q=0.8',
): Promise<{ text: string; finalUrl: string; contentType: string }> {
  let currentUrl = rawUrl;

  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    const safeUrl = await validateExternalUrl(currentUrl);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);

    try {
      const res = await fetch(safeUrl.toString(), {
        method: 'GET',
        redirect: 'manual',
        signal: controller.signal,
        headers: {
          'User-Agent': 'RGIL-Academic-Knowledge-Assistant/1.0 (Educational Research)',
          Accept: acceptHeader,
        },
      });

      if (res.status >= 300 && res.status < 400) {
        const loc = res.headers.get('location');
        if (!loc || hop === MAX_REDIRECTS) {
          throw new Error('External site redirected too many times.');
        }
        currentUrl = new URL(loc, safeUrl).toString();
        continue;
      }

      if (!res.ok) {
        throw new Error(`External source returned HTTP ${res.status}.`);
      }

      const contentType = String(res.headers.get('content-type') || '');
      const reader = res.body?.getReader();
      if (!reader) {
        const text = (await res.text()).slice(0, MAX_RESPONSE_BYTES);
        return { text, finalUrl: safeUrl.toString(), contentType };
      }

      const chunks: Uint8Array[] = [];
      let total = 0;
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value) {
          const remaining = MAX_RESPONSE_BYTES - total;
          if (remaining <= 0) {
            await reader.cancel().catch(() => {});
            break;
          }
          chunks.push(value.length > remaining ? value.subarray(0, remaining) : value);
          total += Math.min(value.length, remaining);
        }
      }

      const decoder = new TextDecoder('utf-8', { fatal: false });
      const text = chunks.map((c) => decoder.decode(c, { stream: true })).join('') + decoder.decode();
      return { text, finalUrl: safeUrl.toString(), contentType };
    } finally {
      clearTimeout(timer);
    }
  }

  throw new Error('Unable to fetch external resource.');
}

export function normalizeTopicKey(text: string): string {
  return String(text || '')
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 160);
}

/**
 * Strips any potential student PII (register numbers, phone numbers, Aadhaar, emails)
 * and conversational filler before sending a search topic to external public APIs.
 */
export function sanitizeSearchTopic(rawQuery: string): string {
  const cleaned = String(rawQuery || '')
    // Remove emails
    .replace(/[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/g, ' ')
    // Remove 8+ digit numbers (register numbers, Aadhaar, phone numbers)
    .replace(/\b\d{8,16}\b/g, ' ')
    // Remove leading conversational prefixes
    .replace(
      /^(?:please\s+)?(?:can\s+you\s+)?(?:search|research|learn\s+about|look\s+up|find\s+out\s+about|tell\s+me\s+about|explain|what\s+is|what\s+are|who\s+is|define|describe|how\s+does|how\s+do|give\s+me\s+details\s+(?:on|about))\s+/i,
      '',
    )
    .replace(/[?!.]+$/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 140);

  return cleaned;
}

function stripHtmlToPlainText(html: string): { title: string; text: string } {
  const titleMatch = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(html);
  const title = titleMatch
    ? titleMatch[1].replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 160)
    : '';

  const text = html
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<noscript[\s\S]*?<\/noscript>/gi, ' ')
    .replace(/<(?:nav|footer|header|aside)[\s\S]*?<\/(?:nav|footer|header|aside)>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/\s+/g, ' ')
    .trim();

  return { title, text };
}

function extractKeySentences(text: string, maxSentences = 5): string[] {
  const clean = String(text || '').replace(/\s+/g, ' ').trim();
  if (!clean) return [];
  const sentences = clean
    .split(/(?<=[.!?])\s+/)
    .map((s) => s.trim())
    .filter((s) => s.length >= 25 && s.length <= 360);

  const unique: string[] = [];
  const seen = new Set<string>();
  for (const s of sentences) {
    const key = s.toLowerCase().slice(0, 60);
    if (seen.has(key)) continue;
    seen.add(key);
    unique.push(s);
    if (unique.length >= maxSentences) break;
  }
  return unique;
}

/* ─────────────────── SQLite Knowledge Store CRUD ─────────────────── */

function mapRow(r: Record<string, unknown>): WebKnowledgeRecord {
  let keyFacts: string[] = [];
  try {
    const parsed = JSON.parse(String(r.key_facts_json || '[]'));
    if (Array.isArray(parsed)) keyFacts = parsed.map((v) => String(v || '')).filter(Boolean);
  } catch {
    keyFacts = [];
  }
  return {
    id: String(r.id || ''),
    topic: String(r.topic || ''),
    normalizedTopic: String(r.normalized_topic || ''),
    sourceName: String(r.source_name || ''),
    sourceUrl: String(r.source_url || ''),
    summary: String(r.summary || ''),
    keyFacts,
    tags: String(r.tags || '')
      .split(',')
      .map((t) => t.trim())
      .filter(Boolean),
    autoLearned: Number(r.auto_learned) === 1,
    useCount: Number(r.use_count) || 1,
    fetchedAt: String(r.fetched_at || ''),
    updatedAt: String(r.updated_at || ''),
  };
}

export function listWebKnowledge(limit = 100): WebKnowledgeRecord[] {
  const safeLimit = Math.max(1, Math.min(250, Number(limit) || 100));
  const rows = db
    .prepare(
      `SELECT id, topic, normalized_topic, source_name, source_url, summary, key_facts_json, tags, auto_learned, use_count, fetched_at, updated_at
       FROM ai_web_knowledge
       ORDER BY updated_at DESC, use_count DESC
       LIMIT ?`,
    )
    .all(safeLimit) as unknown as Array<Record<string, unknown>>;
  return rows.map(mapRow);
}

export function countWebKnowledge(): number {
  const row = db.prepare('SELECT COUNT(*) AS cnt FROM ai_web_knowledge').get() as unknown as {
    cnt?: number;
  };
  return Number(row?.cnt || 0);
}

export function saveWebKnowledgeRecord(input: {
  topic: string;
  sourceName: string;
  sourceUrl: string;
  summary: string;
  keyFacts: string[];
  tags?: string[];
  autoLearned?: boolean;
}): WebKnowledgeRecord {
  const topic = String(input.topic || '').trim().slice(0, 180);
  const normalizedTopic = normalizeTopicKey(topic);
  if (!normalizedTopic) throw new Error('Knowledge topic cannot be empty.');

  const now = new Date().toISOString();
  const id = `webk_${crypto.randomBytes(6).toString('hex')}`;
  const sourceName = String(input.sourceName || 'Public Web').trim().slice(0, 120);
  const sourceUrl = String(input.sourceUrl || '').trim().slice(0, 400);
  const summary = String(input.summary || '').trim().slice(0, 1800);
  const keyFacts = (input.keyFacts || []).map((f) => String(f || '').trim()).filter(Boolean).slice(0, 8);
  const tags = Array.from(
    new Set((input.tags || []).map((t) => String(t || '').trim().toLowerCase()).filter(Boolean)),
  )
    .slice(0, 10)
    .join(',');
  const autoLearned = input.autoLearned === false ? 0 : 1;

  db.prepare(
    `INSERT INTO ai_web_knowledge (
      id, topic, normalized_topic, source_name, source_url, summary, key_facts_json, tags, auto_learned, use_count, fetched_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)
    ON CONFLICT(normalized_topic) DO UPDATE SET
      topic = excluded.topic,
      source_name = excluded.source_name,
      source_url = excluded.source_url,
      summary = excluded.summary,
      key_facts_json = excluded.key_facts_json,
      tags = excluded.tags,
      use_count = ai_web_knowledge.use_count + 1,
      fetched_at = excluded.fetched_at,
      updated_at = excluded.updated_at`,
  ).run(
    id,
    topic,
    normalizedTopic,
    sourceName,
    sourceUrl,
    summary,
    JSON.stringify(keyFacts),
    tags,
    autoLearned,
    now,
    now,
  );

  const saved = db
    .prepare(
      `SELECT id, topic, normalized_topic, source_name, source_url, summary, key_facts_json, tags, auto_learned, use_count, fetched_at, updated_at
       FROM ai_web_knowledge WHERE normalized_topic = ? LIMIT 1`,
    )
    .get(normalizedTopic) as unknown as Record<string, unknown>;

  return mapRow(saved);
}

export function deleteWebKnowledgeRecord(id: string): boolean {
  const cleanId = String(id || '').trim();
  if (!cleanId) return false;
  const info = db.prepare('DELETE FROM ai_web_knowledge WHERE id = ?').run(cleanId);
  return Number(info.changes) > 0;
}

const STOP_WORDS = new Set([
  'the', 'and', 'for', 'with', 'from', 'that', 'this', 'what', 'when', 'where', 'which',
  'who', 'how', 'does', 'are', 'about', 'into', 'your', 'their', 'have', 'has', 'had',
  'explain', 'define', 'tell', 'please', 'give', 'show', 'list', 'students', 'student',
  'college', 'learn', 'research', 'search', 'details', 'info', 'information', 'rules',
]);

function extractTopicTokens(text: string): Set<string> {
  return new Set(
    normalizeTopicKey(text)
      .split(/\s+/)
      .filter((w) => w.length >= 2 && !STOP_WORDS.has(w)),
  );
}

export function searchLocalWebKnowledge(query: string, limit = 4): WebKnowledgeRecord[] {
  const all = listWebKnowledge(200);
  if (all.length === 0) return [];

  const normQ = normalizeTopicKey(query);
  const qTokens = extractTopicTokens(query);

  const scored = all
    .map((item) => {
      let score = 0;
      if (item.normalizedTopic === normQ) score += 10;
      else if (normQ.includes(item.normalizedTopic) || item.normalizedTopic.includes(normQ)) score += 4;

      const itemTokens = extractTopicTokens(`${item.topic} ${item.tags.join(' ')} ${item.summary.slice(0, 260)}`);
      let overlap = 0;
      for (const t of qTokens) {
        if (itemTokens.has(t)) overlap++;
      }
      if (qTokens.size > 0) {
        score += (overlap / qTokens.size) * 5;
      }
      return { item, score };
    })
    .filter((entry) => entry.score >= 1.5)
    .sort((a, b) => b.score - a.score)
    .slice(0, limit);

  for (const hit of scored) {
    db.prepare('UPDATE ai_web_knowledge SET use_count = use_count + 1 WHERE id = ?').run(hit.item.id);
  }

  return scored.map((s) => s.item);
}

/* ─────────────────── External Question Detection ─────────────────── */

/**
 * Determines whether a user's question is asking for outside-world / legal / university /
 * regulatory / general knowledge (rather than strictly filtering enrolled student rows).
 */
export function isExternalKnowledgeQuestion(query: string): boolean {
  const q = String(query || '').trim().toLowerCase();
  if (!q) return false;

  // Explicit request to research or learn from outside sources
  if (/\b(research|look\s+up|search\s+(?:the\s+)?web|search\s+online|learn\s+about|from\s+internet|outside\s+world)\b/i.test(q)) {
    return true;
  }

  // Clearly student-record filtering questions should stay on the SQLite student engine
  const mentionsStudentFilter =
    /\b(list\s+of\s+students|show\s+(?:me\s+)?students|how\s+many\s+students|students\s+with|arrears|backlogs?|cgpa\s*(?:>|>=|<|<=|above|below|greater|less|between)|caste|convener|management\s+quota|discontinued\s+students|readmitted\s+students|top\s+\d+|average\s+cgpa)\b/i.test(
      q,
    );
  if (mentionsStudentFilter) return false;

  // Conceptual / definitional / legal / regulatory questions
  if (
    /^(what\s+is|what\s+are|who\s+is|when\s+was|where\s+is|why\s+is|explain|define|describe|difference\s+between|tell\s+me\s+about|syllabus\s+of|rules\s+of|guidelines\s+for)\b/i.test(
      q,
    )
  ) {
    return true;
  }

  // Legal / university domain knowledge keywords without student-filtering intent
  if (
    /\b(bar\s+council|bci\s+rules|bharatiya\s+nyaya\s+sanhita|bns|bnss|bsa|indian\s+penal\s+code|ipc|crpc|constitution\s+of\s+india|article\s+\d+|section\s+\d+|lawcet|apsche|ugc\s+guidelines|adikavi\s+nannaya|jagananna\s+vidya\s+deevena|vidya\s+deevena|aibe|all\s+india\s+bar\s+exam|legal\s+education\s+rules|moot\s+court|jurisprudence|tort\s+law|contract\s+act)\b/i.test(
      q,
    )
  ) {
    return true;
  }

  return false;
}

/* ─────────────────── Live Multi-Source Web Gathering ─────────────────── */

interface RawWebFinding {
  topic: string;
  sourceName: string;
  sourceUrl: string;
  summary: string;
  keyFacts: string[];
  tags: string[];
}

async function fetchFromWikipedia(topic: string): Promise<RawWebFinding | null> {
  const searchUrl = `https://en.wikipedia.org/w/api.php?action=query&list=search&srsearch=${encodeURIComponent(
    topic,
  )}&srlimit=3&format=json&utf8=1`;
  const searchResp = await safeExternalFetchText(searchUrl, 'application/json');
  const parsed = JSON.parse(searchResp.text) as {
    query?: { search?: Array<{ title?: string; snippet?: string }> };
  };
  const topHit = parsed?.query?.search?.[0];
  if (!topHit?.title) return null;

  const pageTitle = String(topHit.title).trim();
  const summaryUrl = `https://en.wikipedia.org/api/rest_v1/page/summary/${encodeURIComponent(
    pageTitle.replace(/\s+/g, '_'),
  )}`;

  try {
    const sumResp = await safeExternalFetchText(summaryUrl, 'application/json');
    const sumData = JSON.parse(sumResp.text) as {
      title?: string;
      description?: string;
      extract?: string;
      content_urls?: { desktop?: { page?: string } };
    };
    const extract = String(sumData.extract || '').trim();
    if (extract.length < 30) return null;

    const canonicalUrl =
      sumData.content_urls?.desktop?.page ||
      `https://en.wikipedia.org/wiki/${encodeURIComponent(pageTitle.replace(/\s+/g, '_'))}`;

    return {
      topic: String(sumData.title || pageTitle),
      sourceName: 'Wikipedia (Public Encyclopedia)',
      sourceUrl: canonicalUrl,
      summary: extract.slice(0, 1400),
      keyFacts: extractKeySentences(extract, 5),
      tags: Array.from(extractTopicTokens(`${topic} ${pageTitle} ${sumData.description || ''}`)).slice(0, 8),
    };
  } catch {
    // Fallback to clean search snippet
    const cleanSnippet = String(topHit.snippet || '').replace(/<[^>]+>/g, '').trim();
    if (cleanSnippet.length < 25) return null;
    return {
      topic: pageTitle,
      sourceName: 'Wikipedia Search',
      sourceUrl: `https://en.wikipedia.org/wiki/${encodeURIComponent(pageTitle.replace(/\s+/g, '_'))}`,
      summary: cleanSnippet,
      keyFacts: [cleanSnippet],
      tags: Array.from(extractTopicTokens(`${topic} ${pageTitle}`)).slice(0, 8),
    };
  }
}

async function fetchFromDuckDuckGo(topic: string): Promise<RawWebFinding | null> {
  const url = `https://api.duckduckgo.com/?q=${encodeURIComponent(
    topic,
  )}&format=json&no_html=1&skip_disambig=1`;
  const resp = await safeExternalFetchText(url, 'application/json');
  const data = JSON.parse(resp.text) as {
    Heading?: string;
    AbstractText?: string;
    AbstractSource?: string;
    AbstractURL?: string;
    RelatedTopics?: Array<{ Text?: string; FirstURL?: string }>;
  };

  const abstractText = String(data.AbstractText || '').trim();
  const related = (data.RelatedTopics || [])
    .map((r) => String(r?.Text || '').trim())
    .filter((t) => t.length >= 25)
    .slice(0, 4);

  if (!abstractText && related.length === 0) return null;

  const combinedSummary = abstractText || related.join(' ');
  return {
    topic: String(data.Heading || topic).trim(),
    sourceName: String(data.AbstractSource || 'DuckDuckGo Public Knowledge'),
    sourceUrl: String(data.AbstractURL || '').startsWith('http')
      ? String(data.AbstractURL)
      : `https://duckduckgo.com/?q=${encodeURIComponent(topic)}`,
    summary: combinedSummary.slice(0, 1400),
    keyFacts: extractKeySentences(combinedSummary, 5).concat(abstractText ? related.slice(0, 2) : []).slice(0, 6),
    tags: Array.from(extractTopicTokens(`${topic} ${data.Heading || ''}`)).slice(0, 8),
  };
}

async function fetchFromOfficialUrl(url: string, fallbackTopic: string): Promise<RawWebFinding> {
  const { text: rawBody, finalUrl } = await safeExternalFetchText(url, 'text/html, text/plain');
  const { title, text } = stripHtmlToPlainText(rawBody);
  if (text.length < 40) {
    throw new Error('Could not extract readable text from that official page.');
  }
  const facts = extractKeySentences(text, 6);
  const summary = facts.length > 0 ? facts.slice(0, 4).join(' ') : text.slice(0, 1200);
  const host = new URL(finalUrl).hostname;
  return {
    topic: title || fallbackTopic || host,
    sourceName: `Official Source (${host})`,
    sourceUrl: finalUrl,
    summary: summary.slice(0, 1500),
    keyFacts: facts.length > 0 ? facts : [text.slice(0, 320)],
    tags: Array.from(extractTopicTokens(`${fallbackTopic} ${title} ${host}`)).slice(0, 8),
  };
}

/**
 * Gathers outside-world knowledge for a topic (or trusted official URL),
 * saves it permanently into SQLite `ai_web_knowledge`, and returns the learned record.
 */
export async function gatherAndLearnFromWeb(options: {
  topic: string;
  sourceUrl?: string;
  autoLearned?: boolean;
}): Promise<{
  learned: WebKnowledgeRecord | null;
  sourcesChecked: string[];
  error: string | null;
}> {
  const cleanTopic = sanitizeSearchTopic(options.topic);
  const sourcesChecked: string[] = [];

  if (!cleanTopic && !options.sourceUrl) {
    return { learned: null, sourcesChecked, error: 'Enter a topic or trusted official URL to research.' };
  }

  // Case 1: Explicit trusted official URL supplied by administrator
  if (options.sourceUrl && options.sourceUrl.trim()) {
    sourcesChecked.push(options.sourceUrl.trim());
    try {
      const finding = await fetchFromOfficialUrl(options.sourceUrl.trim(), cleanTopic || 'Official Reference');
      const saved = saveWebKnowledgeRecord({
        ...finding,
        autoLearned: options.autoLearned ?? false,
      });
      return { learned: saved, sourcesChecked, error: null };
    } catch (err) {
      return {
        learned: null,
        sourcesChecked,
        error: err instanceof Error ? err.message : 'Unable to fetch trusted official URL.',
      };
    }
  }

  // Case 2: Autonomous multi-source public web research (Wikipedia + DuckDuckGo in parallel)
  sourcesChecked.push('Wikipedia API', 'DuckDuckGo Instant Answer API');
  const [wikiRes, ddgRes] = await Promise.allSettled([
    fetchFromWikipedia(cleanTopic),
    fetchFromDuckDuckGo(cleanTopic),
  ]);

  const wiki = wikiRes.status === 'fulfilled' ? wikiRes.value : null;
  const ddg = ddgRes.status === 'fulfilled' ? ddgRes.value : null;

  if (!wiki && !ddg) {
    const netErr =
      wikiRes.status === 'rejected' && ddgRes.status === 'rejected'
        ? 'Server appears offline or external knowledge APIs could not be reached right now.'
        : `No public encyclopedia summary matched "${cleanTopic}". Try a slightly more specific topic name.`;
    return { learned: null, sourcesChecked, error: netErr };
  }

  // Merge the best facts from both sources
  const primary = wiki || ddg!;
  const mergedFacts = Array.from(
    new Set([...(wiki?.keyFacts || []), ...(ddg?.keyFacts || [])]),
  ).slice(0, 7);

  const mergedSummary =
    wiki && ddg && ddg.summary && !wiki.summary.toLowerCase().includes(ddg.summary.slice(0, 40).toLowerCase())
      ? `${wiki.summary}\n\nAdditional context (${ddg.sourceName}): ${ddg.summary.slice(0, 400)}`
      : primary.summary;

  const saved = saveWebKnowledgeRecord({
    topic: primary.topic,
    sourceName: wiki && ddg ? `${wiki.sourceName} + ${ddg.sourceName}` : primary.sourceName,
    sourceUrl: primary.sourceUrl,
    summary: mergedSummary,
    keyFacts: mergedFacts,
    tags: Array.from(new Set([...(wiki?.tags || []), ...(ddg?.tags || []), ...extractTopicTokens(cleanTopic)])),
    autoLearned: options.autoLearned ?? true,
  });

  return { learned: saved, sourcesChecked, error: null };
}

/**
 * Autonomous Self-Learning Cycle:
 * Reads what courses & subjects exist inside RGIL's live SQLite database, selects important
 * legal/academic topics not yet learned (or stale), gathers authoritative external facts
 * from public sources automatically, and stores them permanently in `ai_web_knowledge`.
 */
export async function runAutonomousLearningCycle(
  profile: FullDatabaseProfile,
  maxTopics = 4,
): Promise<{
  attempted: string[];
  learned: WebKnowledgeRecord[];
  skippedAlreadyFresh: number;
  errors: string[];
}> {
  const safeMax = Math.max(1, Math.min(8, Number(maxTopics) || 4));

  // Core Indian Law College & AKNU curriculum topics + dynamic subjects from the live database
  const candidateTopics: string[] = [
    'Adikavi Nannaya University',
    'Bar Council of India',
    'All India Bar Examination',
    'Bharatiya Nyaya Sanhita',
    'Indian Contract Act, 1872',
    'Constitution of India',
    'Transfer of Property Act, 1882',
    'Jurisprudence',
    'Environmental law in India',
    'Administrative law',
    'Company law',
    'Bachelor of Laws',
  ];

  // Dynamically add subjects found in the live student results table
  for (const subj of profile.subjects.slice(0, 12)) {
    const clean = subj
      .replace(/\b(?:paper[-\s]*[ivx\d]+|elective[-\s]*[ivx\d]+|\([^)]*\)|[-–]\s*[ivx\d]+)\b/gi, ' ')
      .replace(/\s+/g, ' ')
      .trim();
    if (clean.length >= 6 && clean.length <= 60) {
      candidateTopics.push(clean);
    }
  }

  // Deduplicate & skip topics already learned within the last 14 days
  const existing = listWebKnowledge(250);
  const existingMap = new Map<string, WebKnowledgeRecord>();
  for (const rec of existing) {
    existingMap.set(rec.normalizedTopic, rec);
  }

  const fourteenDaysMs = 14 * 24 * 60 * 60 * 1000;
  const nowMs = Date.now();
  const toLearn: string[] = [];
  const seenKeys = new Set<string>();
  let skippedAlreadyFresh = 0;

  for (const topic of candidateTopics) {
    const key = normalizeTopicKey(topic);
    if (!key || seenKeys.has(key)) continue;
    seenKeys.add(key);

    const found = existingMap.get(key);
    if (found) {
      const ageMs = nowMs - new Date(found.fetchedAt || found.updatedAt).getTime();
      if (!Number.isNaN(ageMs) && ageMs < fourteenDaysMs) {
        skippedAlreadyFresh++;
        continue;
      }
    }
    toLearn.push(topic);
    if (toLearn.length >= safeMax) break;
  }

  const attempted: string[] = [];
  const learned: WebKnowledgeRecord[] = [];
  const errors: string[] = [];

  for (const topic of toLearn) {
    attempted.push(topic);
    const res = await gatherAndLearnFromWeb({ topic, autoLearned: true });
    if (res.learned) {
      learned.push(res.learned);
    } else if (res.error) {
      errors.push(`${topic}: ${res.error}`);
    }
  }

  return { attempted, learned, skippedAlreadyFresh, errors };
}
