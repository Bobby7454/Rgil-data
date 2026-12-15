/**
 * Server-side client for reading published student results from the
 * Adikavi Nannaya University (AKNU) portal API.
 */

export const API_BASE = (process.env.AKNU_API_BASE || 'https://api.aknu.edu.in/api').replace(/\/+$/, '');
const TIMEOUT_MS = 30000;
const RETRIES = 2;
const USER_AGENT = 'RGIL-ResultsTracker/1.0 (contact: RGIL exam cell)';
const MONTHS: Record<string, string> = {
  jan: 'Jan',
  feb: 'Feb',
  mar: 'Mar',
  apr: 'Apr',
  may: 'May',
  jun: 'Jun',
  jul: 'Jul',
  aug: 'Aug',
  sep: 'Sep',
  oct: 'Oct',
  nov: 'Nov',
  dec: 'Dec',
};
const MONTH_NAMES = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];

export interface AknuParsedRow {
  semester: number | null;
  subjectName: string;
  order: number | null;
  grade: string;
  session: string;
  title: string;
  group: string;
  date: string;
  credits?: number | null;
}

export interface AknuFetchStudentResult {
  rows: AknuParsedRow[];
  name: string;
  partial: boolean;
  note: string;
}

export interface AknuLookupResult {
  latest: unknown;
  extra: unknown;
  extraConfigured: boolean;
  extraError: string | null;
  parsed: AknuFetchStudentResult;
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function getJson(url: string): Promise<Record<string, unknown>> {
  let lastError: unknown;
  for (let attempt = 0; attempt <= RETRIES; attempt++) {
    if (attempt > 0) await sleep(700 * attempt);
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), TIMEOUT_MS);
    try {
      const res = await fetch(url, {
        headers: { 'User-Agent': USER_AGENT, Accept: 'application/json' },
        signal: ctl.signal,
      });
      if (!res.ok) {
        const err = new Error(`AKNU returned HTTP ${res.status}`) as Error & { retry?: boolean };
        err.retry = res.status === 429 || res.status >= 500;
        throw err;
      }
      return (await res.json()) as Record<string, unknown>;
    } catch (err) {
      const e = err as Error & { retry?: boolean; name?: string };
      lastError =
        e?.name === 'AbortError'
          ? new Error(`AKNU did not answer within ${TIMEOUT_MS / 1000}s`)
          : e;
      if (e?.retry === false || (e?.retry === undefined && e?.message?.startsWith('AKNU returned'))) {
        break;
      }
    } finally {
      clearTimeout(timer);
    }
  }
  throw lastError instanceof Error ? lastError : new Error('AKNU request failed');
}

function isObjArr(a: unknown): a is Record<string, unknown>[] {
  return (
    Array.isArray(a) &&
    a.length > 0 &&
    a.every((x) => Boolean(x) && typeof x === 'object' && !Array.isArray(x))
  );
}

interface RawGroup {
  key: string;
  items: Record<string, unknown>[];
  batch: Record<string, unknown> | null;
}

function groupsOf(resp: unknown): RawGroup[] {
  const out: RawGroup[] = [];
  const obj = resp && typeof resp === 'object' ? (resp as Record<string, unknown>) : null;
  const root = obj && obj.data !== undefined ? obj.data : resp;
  const rootObj = root && typeof root === 'object' && !Array.isArray(root) ? (root as Record<string, unknown>) : null;
  const rootBatch =
    rootObj && rootObj.batch && typeof rootObj.batch === 'object'
      ? (rootObj.batch as Record<string, unknown>)
      : null;

  function walk(node: unknown, key: string, depth: number, batch: Record<string, unknown> | null): void {
    if (node == null || depth > 6) return;
    if (Array.isArray(node)) {
      if (!isObjArr(node)) return;
      const nested = node.some((it) => Object.keys(it).some((k) => Array.isArray(it[k])));
      if (nested) {
        node.forEach((it) => {
          const nextBatch =
            (it.batch && typeof it.batch === 'object' ? (it.batch as Record<string, unknown>) : null) ||
            (it.batchId && typeof it.batchId === 'object' ? (it.batchId as Record<string, unknown>) : null) ||
            batch;
          walk(it, key, depth + 1, nextBatch);
        });
      } else {
        out.push({ key, items: node, batch });
      }
      return;
    }
    if (typeof node === 'object') {
      for (const k of Object.keys(node as Record<string, unknown>)) {
        walk((node as Record<string, unknown>)[k], k, depth + 1, batch);
      }
    }
  }

  walk(root, '', 0, rootBatch);
  return out;
}

function sessionOf(batch: Record<string, unknown> | null): string {
  const title = typeof batch?.title === 'string' ? batch.title : '';
  const m = /\b(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*[\s.,-]*(\d{4}|\d{2})\b/i.exec(title);
  if (m) {
    const mon = MONTHS[m[1].toLowerCase()] || m[1];
    const yr = m[2].length === 2 ? `20${m[2]}` : m[2];
    return `${mon} ${yr}`;
  }
  const d = batch?.resultDate ? new Date(String(batch.resultDate)) : null;
  if (d && !isNaN(d.getTime())) {
    const mon = MONTHS[MONTH_NAMES[d.getUTCMonth()]] || '';
    return `${mon} ${d.getUTCFullYear()}`.trim();
  }
  return '';
}

function cleanGrade(g: unknown): string {
  return String(g == null ? '' : g)
    .trim()
    .toUpperCase()
    .replace(/\.+$/, '');
}

function rowsFrom(
  resp: unknown,
  seen: Set<string>,
  rows: AknuParsedRow[],
  names: string[],
): void {
  for (const g of groupsOf(resp)) {
    for (const it of g.items) {
      const id = typeof it._id === 'string' ? it._id : JSON.stringify(it);
      if (seen.has(id)) continue;
      seen.add(id);

      const meta = (it.meta && typeof it.meta === 'object' ? (it.meta as Record<string, unknown>) : {}) as Record<
        string,
        unknown
      >;
      const batch =
        it.batchId && typeof it.batchId === 'object'
          ? (it.batchId as Record<string, unknown>)
          : g.batch;
      const grade = cleanGrade(it.Grade != null ? it.Grade : meta.grade);
      const semRaw =
        it.Semester != null ? it.Semester : meta.semester != null ? meta.semester : batch?.semester;
      const semester = parseInt(String(semRaw ?? ''), 10);
      const name = String(it.SubjectName || it.Subject || meta.subjectname || '').trim();
      if (it.StudentName) names.push(String(it.StudentName).trim());
      if (!grade && !name) continue;

      const orderRaw =
        it.SubjectOrder != null
          ? it.SubjectOrder
          : meta.SubjectOrder != null
            ? meta.SubjectOrder
            : meta.subjectorder;

      const creditsRaw = it.Credits != null ? it.Credits : meta.credits;
      const creditsNum = creditsRaw != null && creditsRaw !== '' ? Number(creditsRaw) : null;

      rows.push({
        semester: Number.isNaN(semester) ? null : semester,
        subjectName: name,
        order: Number(orderRaw) || null,
        grade,
        session: sessionOf(batch),
        title: typeof batch?.title === 'string' ? batch.title : '',
        group: g.key || '',
        date: typeof batch?.resultDate === 'string' ? batch.resultDate : '',
        credits: creditsNum && !Number.isNaN(creditsNum) ? creditsNum : null,
      });
    }
  }
}

export function findAknuParams(latest: unknown): { sem: string; batch: string } {
  const root = latest && typeof latest === 'object' ? (latest as Record<string, unknown>) : null;
  const d = root && root.data !== undefined ? root.data : root;
  const dObj = d && typeof d === 'object' && !Array.isArray(d) ? (d as Record<string, unknown>) : null;
  const batchObj =
    dObj && dObj.batch && typeof dObj.batch === 'object' ? (dObj.batch as Record<string, unknown>) : null;

  let batch = batchObj && batchObj._id ? String(batchObj._id) : '';
  let sem = batchObj && batchObj.semester != null ? String(batchObj.semester) : '';

  if (!batch || !sem) {
    function scan(n: unknown, pathStr: string, key: string, depth: number): void {
      if (n == null || depth > 7) return;
      if (Array.isArray(n)) {
        n.forEach((x) => scan(x, pathStr, key, depth + 1));
        return;
      }
      if (typeof n === 'object') {
        const o = n as Record<string, unknown>;
        Object.keys(o).forEach((k) => scan(o[k], `${pathStr}.${k}`, k, depth + 1));
        return;
      }
      if (!batch && typeof n === 'string' && /^[0-9a-f]{24}$/i.test(n) && /batch/i.test(pathStr)) {
        batch = n;
      }
      if (!sem && /^(current)?semester$/i.test(key) && String(n).trim()) {
        sem = String(n).trim();
      }
    }
    scan(d, '', '', 0);
  }
  return { sem, batch };
}

function parseAknuDateMs(dateStr: string, sessionStr: string): number {
  const cleanDate = String(dateStr || '').trim();
  if (cleanDate) {
    const parsed = Date.parse(cleanDate);
    if (!Number.isNaN(parsed)) return parsed;
    // Handle DD-MM-YYYY or DD/MM/YYYY formats
    const dmy = /^(\d{1,2})[-/](\d{1,2})[-/](\d{4})$/.exec(cleanDate);
    if (dmy) {
      const ts = Date.UTC(Number(dmy[3]), Number(dmy[2]) - 1, Number(dmy[1]));
      if (!Number.isNaN(ts)) return ts;
    }
  }
  const cleanSession = String(sessionStr || '').trim();
  if (cleanSession) {
    const m = /\b(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*[\s.,-]*(\d{4})\b/i.exec(cleanSession);
    if (m) {
      const monthIdx = MONTH_NAMES.indexOf(m[1].toLowerCase().slice(0, 3));
      if (monthIdx >= 0) return Date.UTC(Number(m[2]), monthIdx, 1);
    }
  }
  return Number.MAX_SAFE_INTEGER;
}

function compareAknuRowsChronologically(a: AknuParsedRow, b: AknuParsedRow): number {
  const ta = parseAknuDateMs(a.date, a.session);
  const tb = parseAknuDateMs(b.date, b.session);
  if (ta !== tb) return ta - tb;
  const sa = a.semester ?? 99;
  const sb = b.semester ?? 99;
  if (sa !== sb) return sa - sb;
  return (a.order ?? 99) - (b.order ?? 99);
}

export async function fetchStudentFromAknu(regNo: string): Promise<AknuFetchStudentResult> {
  const cleanReg = String(regNo).trim();
  if (!/^\d{8,14}$/.test(cleanReg)) {
    throw new Error('Register number must be 8–14 digits for AKNU portal lookup.');
  }
  const reg = encodeURIComponent(cleanReg);
  const latest = await getJson(`${API_BASE}/results/latest-result?RegisterNumber=${reg}`);
  if (!latest || latest.success === false || !latest.data) {
    return {
      rows: [],
      name: '',
      partial: false,
      note: 'AKNU has no published results for this register number',
    };
  }

  const rows: AknuParsedRow[] = [];
  const names: string[] = [];
  const seen = new Set<string>();
  rowsFrom(latest, seen, rows, names);

  let partial = false;
  let note = '';
  const { sem, batch } = findAknuParams(latest);
  if (sem && batch) {
    try {
      const prev = await getJson(
        `${API_BASE}/results/previous-results?RegisterNumber=${reg}&currentSemester=${encodeURIComponent(
          sem,
        )}&currentBatchId=${encodeURIComponent(batch)}`,
      );
      if (prev) rowsFrom(prev, seen, rows, names);
    } catch (err) {
      partial = true;
      note = `Earlier results could not be read (${
        err instanceof Error ? err.message : 'unknown error'
      }); only the latest result was read`;
    }
  } else {
    partial = true;
    note = 'Could not find the semester / batch of the latest result, so earlier results were not read';
  }

  rows.sort(compareAknuRowsChronologically);
  const name = names.find((n) => n !== n.toLowerCase()) || names[0] || '';
  return { rows, name, partial, note };
}

export async function lookupAknuRaw(regNo: string, includeAll: boolean): Promise<AknuLookupResult> {
  const cleanReg = String(regNo).trim();
  if (!/^\d{8,14}$/.test(cleanReg)) {
    throw new Error('Enter a valid registration number (8–14 digits).');
  }
  const reg = encodeURIComponent(cleanReg);
  const latest = await getJson(`${API_BASE}/results/latest-result?RegisterNumber=${reg}`);

  let extra: unknown = null;
  let extraError: string | null = null;
  const rows: AknuParsedRow[] = [];
  const names: string[] = [];
  const seen = new Set<string>();

  if (latest && latest.success !== false && latest.data) {
    rowsFrom(latest, seen, rows, names);
  }

  if (includeAll) {
    const { sem, batch } = findAknuParams(latest);
    if (!sem || !batch) {
      const d = latest && typeof latest === 'object' ? (latest as Record<string, unknown>).data : null;
      extraError =
        'Could not find ' +
        (!sem ? 'semester' : 'batch id') +
        ' in the latest-result response (keys: ' +
        (d && typeof d === 'object' ? Object.keys(d).join(', ') : 'none') +
        ')';
    } else {
      try {
        extra = await getJson(
          `${API_BASE}/results/previous-results?RegisterNumber=${reg}&currentSemester=${encodeURIComponent(
            sem,
          )}&currentBatchId=${encodeURIComponent(batch)}`,
        );
        if (extra) rowsFrom(extra, seen, rows, names);
      } catch (err) {
        extraError = err instanceof Error ? err.message : 'Previous results fetch failed';
      }
    }
  }

  rows.sort(compareAknuRowsChronologically);
  const name = names.find((n) => n !== n.toLowerCase()) || names[0] || '';

  return {
    latest,
    extra,
    extraConfigured: true,
    extraError,
    parsed: {
      rows,
      name,
      partial: Boolean(extraError),
      note: extraError || '',
    },
  };
}
