import type { NavPage } from '../types/academic';

export type ExamHubSection =
  | 'notifications'
  | 'candidates'
  | 'fee-ledger'
  | 'acknowledgements'
  | 'revaluation'
  | 'reports'
  | 'timetables';

export type RouteKey =
  | 'dashboard'
  | 'analytics'
  | 'students'
  | 'student-details'
  | 'results'
  | 'exams/notifications'
  | 'exams/candidates'
  | 'exams/fee-ledger'
  | 'exams/acknowledgements'
  | 'exams/revaluation'
  | 'exams/reports'
  | 'exams/timetables'
  | 'automation'
  | 'local-ai'
  | 'corrections'
  | 'upload'
  | 'aknu'
  | 'export'
  | 'users';

export interface ParsedAppRoute {
  page: NavPage;
  routeKey: RouteKey;
  examSection: ExamHubSection;
  studentId: string;
  query: Record<string, string>;
  rawHash: string;
  hasQueryParams: boolean;
}

export interface RgilHistoryState {
  rgilApp: true;
  navSeq: number;
  routeKey: RouteKey;
  hash: string;
  scrollY?: number;
  highlightId?: string;
  openGroups?: string[];
  fromRouteKey?: RouteKey;
  fromHash?: string;
  fromLabel?: string;
  peerStudentIds?: string[];
}

export interface NavigateOptions {
  studentId?: string;
  examSection?: ExamHubSection;
  query?: Record<string, string | number | boolean | null | undefined>;
  preset?: {
    course?: string;
    batch?: string;
    status?: string;
    birthMonth?: number;
    search?: string;
  };
  replace?: boolean;
  rowId?: string;
  openGroups?: string[];
  peerStudentIds?: string[];
  skipSessionFallback?: boolean;
}

export interface RouteStateAdapter {
  getLocationHash: () => string;
  getHistoryState: () => unknown;
  pushState: (data: unknown, hash: string) => void;
  replaceState: (data: unknown, hash: string) => void;
  historyBack: () => void;
  getHistoryLength: () => number;
  getSessionItem: (key: string) => string | null;
  setSessionItem: (key: string, value: string) => void;
  removeSessionItem: (key: string) => void;
  getScrollY: () => number;
}

const SESSION_FILTERS_PREFIX = 'rgil_nav_filters_v1:';
const SESSION_GROUPS_PREFIX = 'rgil_nav_groups_v1:';
const MAX_QUERY_VALUE_LEN = 160;
const MAX_QUERY_KEYS = 24;
const SAFE_ID_RE = /^[a-zA-Z0-9._:-]{1,96}$/;

const VALID_EXAM_SECTIONS = new Set<ExamHubSection>([
  'notifications',
  'candidates',
  'fee-ledger',
  'acknowledgements',
  'revaluation',
  'reports',
  'timetables',
]);

// Known PII-like query keys that must never appear in URLs
const BLOCKED_PII_KEYS = new Set([
  'name',
  'fullname',
  'studentname',
  'fathername',
  'mothername',
  'mobile',
  'phone',
  'parentmobile',
  'alternatemobile',
  'email',
  'formemail',
  'aadhaar',
  'aadhaarmasked',
  'address',
  'password',
  'token',
]);

const ROUTE_LABELS: Record<RouteKey, string> = {
  dashboard: 'Dashboard',
  analytics: 'Analytics Report',
  students: 'Students',
  'student-details': 'Student Details',
  results: 'Results',
  'exams/notifications': 'Examinations › Notifications',
  'exams/candidates': 'Examinations › Candidates',
  'exams/fee-ledger': 'Examinations › Fee Ledger',
  'exams/acknowledgements': 'Examinations › Acknowledgements',
  'exams/revaluation': 'Examinations › Revaluation',
  'exams/reports': 'Examinations › Reports',
  'exams/timetables': 'Examinations › Timetables',
  automation: 'Automation & Insights',
  'local-ai': 'Local AI Assistant',
  corrections: 'Corrections',
  upload: 'Upload Data',
  aknu: 'Fetch from AKNU',
  export: 'Export',
  users: 'Users & Access',
};

// Keys per route considered persistent list filters vs ephemeral/modal flags
const MODAL_OR_EPHEMERAL_KEYS = new Set([
  'ackId',
  'docId',
  'orderId',
  'editStu',
  'editSem',
  'candId',
  'candTab',
  'cleanupReport',
]);

export function getRouteDisplayLabel(routeKey: RouteKey): string {
  return ROUTE_LABELS[routeKey] || 'List';
}

export function isListRouteKey(routeKey: RouteKey): boolean {
  return (
    routeKey === 'students' ||
    routeKey === 'results' ||
    routeKey === 'exams/notifications' ||
    routeKey === 'exams/candidates' ||
    routeKey === 'exams/fee-ledger' ||
    routeKey === 'exams/acknowledgements' ||
    routeKey === 'exams/revaluation' ||
    routeKey === 'exams/reports' ||
    routeKey === 'exams/timetables' ||
    routeKey === 'corrections' ||
    routeKey === 'automation' ||
    routeKey === 'upload' ||
    routeKey === 'users' ||
    routeKey === 'analytics'
  );
}

export function getBrowserAdapter(): RouteStateAdapter {
  return {
    getLocationHash: () => (typeof window !== 'undefined' ? window.location.hash || '' : ''),
    getHistoryState: () =>
      typeof window !== 'undefined' && window.history ? window.history.state : null,
    pushState: (data, hash) => {
      if (typeof window === 'undefined' || !window.history) return;
      const base = `${window.location.pathname}${window.location.search}`;
      window.history.pushState(data, '', `${base}${hash}`);
    },
    replaceState: (data, hash) => {
      if (typeof window === 'undefined' || !window.history) return;
      const base = `${window.location.pathname}${window.location.search}`;
      window.history.replaceState(data, '', `${base}${hash}`);
    },
    historyBack: () => {
      if (typeof window !== 'undefined' && window.history) {
        window.history.back();
      }
    },
    getHistoryLength: () =>
      typeof window !== 'undefined' && window.history ? window.history.length : 1,
    getSessionItem: (key) => {
      if (typeof window === 'undefined') return null;
      try {
        return window.sessionStorage.getItem(key);
      } catch {
        return null;
      }
    },
    setSessionItem: (key, value) => {
      if (typeof window === 'undefined') return;
      try {
        window.sessionStorage.setItem(key, value);
      } catch {
        // ignore quota/private-mode errors
      }
    },
    removeSessionItem: (key) => {
      if (typeof window === 'undefined') return;
      try {
        window.sessionStorage.removeItem(key);
      } catch {
        // ignore
      }
    },
    getScrollY: () =>
      typeof window !== 'undefined'
        ? Math.max(0, Math.round(window.scrollY || window.pageYOffset || 0))
        : 0,
  };
}

export function sanitizeIdParam(raw: unknown): string {
  const s = String(raw ?? '').trim();
  if (!s) return '';
  if (SAFE_ID_RE.test(s)) return s;
  return s.replace(/[^a-zA-Z0-9._:-]/g, '').slice(0, 96);
}

export function sanitizeQueryRecord(
  input: Record<string, string | number | boolean | null | undefined>,
): Record<string, string> {
  const out: Record<string, string> = {};
  let count = 0;
  for (const [rawKey, rawVal] of Object.entries(input)) {
    if (count >= MAX_QUERY_KEYS) break;
    const key = String(rawKey || '')
      .trim()
      .replace(/[^a-zA-Z0-9_-]/g, '')
      .slice(0, 40);
    if (!key) continue;
    if (BLOCKED_PII_KEYS.has(key.toLowerCase())) continue;
    if (rawVal === null || rawVal === undefined || rawVal === false) continue;
    const strVal = rawVal === true ? '1' : String(rawVal).trim();
    if (!strVal) continue;
    out[key] = strVal.slice(0, MAX_QUERY_VALUE_LEN);
    count += 1;
  }
  return out;
}

export function parsePositiveIntParam(
  raw: string | undefined,
  fallback = 1,
  min = 1,
  max = 10000,
): number {
  if (!raw) return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n) || !Number.isInteger(n)) return fallback;
  if (n < min || n > max) return fallback;
  return n;
}

export function parseEnumParam<T extends string>(
  raw: string | undefined,
  allowed: readonly T[],
  fallback: T,
): T {
  if (!raw) return fallback;
  return (allowed as readonly string[]).includes(raw) ? (raw as T) : fallback;
}

export function parseSemPagesParam(raw: string | undefined): Record<string, number> {
  if (!raw) return {};
  const out: Record<string, number> = {};
  // Format: semKey=page|semKey2=page2 or JSON fallback
  const parts = raw.split('|').slice(0, 40);
  for (const part of parts) {
    const idx = part.lastIndexOf('=');
    if (idx <= 0) continue;
    const key = part.slice(0, idx).trim();
    const pg = parsePositiveIntParam(part.slice(idx + 1), 1);
    if (key && /^[a-zA-Z0-9:._-]{1,64}$/.test(key) && pg > 1) {
      out[key] = pg;
    }
  }
  return out;
}

export function serializeSemPagesParam(pages: Record<string, number>): string | undefined {
  const entries = Object.entries(pages)
    .filter(([k, v]) => k && Number.isInteger(v) && v > 1)
    .sort(([a], [b]) => a.localeCompare(b))
    .slice(0, 40)
    .map(([k, v]) => `${k}=${v}`);
  return entries.length > 0 ? entries.join('|') : undefined;
}

export function buildHashUrl(
  routeKey: RouteKey,
  options?: {
    studentId?: string;
    query?: Record<string, string | number | boolean | null | undefined>;
  },
): string {
  let path = `/${routeKey}`;
  if (routeKey === 'student-details') {
    const sid = sanitizeIdParam(options?.studentId);
    path = sid ? `/students/${encodeURIComponent(sid)}` : '/students';
  }
  const cleanQuery = options?.query ? sanitizeQueryRecord(options.query) : {};
  const sp = new URLSearchParams();
  for (const k of Object.keys(cleanQuery).sort()) {
    sp.set(k, cleanQuery[k]);
  }
  const qs = sp.toString();
  return `#${path}${qs ? `?${qs}` : ''}`;
}

export function parseHashUrl(rawHashInput: string): ParsedAppRoute {
  let hash = String(rawHashInput || '').trim();
  if (hash.startsWith('#')) hash = hash.slice(1);
  const qIndex = hash.indexOf('?');
  const rawPath = qIndex >= 0 ? hash.slice(0, qIndex) : hash;
  const rawSearch = qIndex >= 0 ? hash.slice(qIndex + 1) : '';

  const segments = rawPath
    .split('/')
    .map((seg) => {
      try {
        return decodeURIComponent(seg.trim());
      } catch {
        return seg.trim();
      }
    })
    .filter(Boolean);

  const query: Record<string, string> = {};
  let hasQueryParams = false;
  if (rawSearch) {
    try {
      const sp = new URLSearchParams(rawSearch);
      let count = 0;
      for (const [k, v] of sp.entries()) {
        if (count >= MAX_QUERY_KEYS) break;
        const cleanKey = k.trim().replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 40);
        if (!cleanKey || BLOCKED_PII_KEYS.has(cleanKey.toLowerCase())) continue;
        const cleanVal = String(v ?? '').trim().slice(0, MAX_QUERY_VALUE_LEN);
        if (cleanVal) {
          query[cleanKey] = cleanVal;
          hasQueryParams = true;
          count += 1;
        }
      }
    } catch {
      // Ignore corrupted query strings cleanly
    }
  }

  const first = (segments[0] || '').toLowerCase();
  const second = (segments[1] || '').toLowerCase();

  let page: NavPage = 'dashboard';
  let routeKey: RouteKey = 'dashboard';
  let examSection: ExamHubSection = 'notifications';
  let studentId = '';

  if (!first || first === 'dashboard') {
    page = 'dashboard';
    routeKey = 'dashboard';
  } else if (first === 'analytics') {
    page = 'analytics';
    routeKey = 'analytics';
  } else if (first === 'students' || first === 'student') {
    if (segments[1]) {
      const sid = sanitizeIdParam(segments[1]);
      if (sid) {
        page = 'student-details';
        routeKey = 'student-details';
        studentId = sid;
      } else {
        page = 'students';
        routeKey = 'students';
      }
    } else if (query.studentId && sanitizeIdParam(query.studentId)) {
      page = 'student-details';
      routeKey = 'student-details';
      studentId = sanitizeIdParam(query.studentId);
      delete query.studentId;
    } else {
      page = 'students';
      routeKey = 'students';
    }
  } else if (first === 'student-details') {
    const sid = sanitizeIdParam(segments[1] || query.studentId || query.id);
    if (sid) {
      page = 'student-details';
      routeKey = 'student-details';
      studentId = sid;
      delete query.studentId;
      delete query.id;
    } else {
      page = 'students';
      routeKey = 'students';
    }
  } else if (first === 'results') {
    page = 'results';
    routeKey = 'results';
  } else if (first === 'exam-fees') {
    page = 'exams';
    examSection = 'fee-ledger';
    routeKey = 'exams/fee-ledger';
  } else if (first === 'exams') {
    page = 'exams';
    const mappedSection: ExamHubSection = VALID_EXAM_SECTIONS.has(second as ExamHubSection)
      ? (second as ExamHubSection)
      : 'notifications';
    examSection = mappedSection;
    routeKey = `exams/${mappedSection}` as RouteKey;
  } else if (first === 'automation') {
    page = 'automation';
    routeKey = 'automation';
  } else if (first === 'local-ai') {
    page = 'local-ai';
    routeKey = 'local-ai';
  } else if (first === 'corrections') {
    page = 'corrections';
    routeKey = 'corrections';
  } else if (first === 'upload') {
    page = 'upload';
    routeKey = 'upload';
  } else if (first === 'aknu') {
    page = 'aknu';
    routeKey = 'aknu';
  } else if (first === 'export') {
    page = 'export';
    routeKey = 'export';
  } else if (first === 'users') {
    page = 'users';
    routeKey = 'users';
  } else {
    page = 'dashboard';
    routeKey = 'dashboard';
  }

  return {
    page,
    routeKey,
    examSection,
    studentId,
    query,
    rawHash: buildHashUrl(routeKey, { studentId, query }),
    hasQueryParams,
  };
}

export function routeKeyFromNavPage(page: NavPage, examSection?: ExamHubSection): RouteKey {
  switch (page) {
    case 'dashboard':
      return 'dashboard';
    case 'analytics':
      return 'analytics';
    case 'students':
      return 'students';
    case 'student-details':
      return 'student-details';
    case 'results':
      return 'results';
    case 'exam-fees':
      return 'exams/fee-ledger';
    case 'exams': {
      const sec =
        examSection && VALID_EXAM_SECTIONS.has(examSection) ? examSection : 'notifications';
      return `exams/${sec}` as RouteKey;
    }
    case 'automation':
      return 'automation';
    case 'local-ai':
      return 'local-ai';
    case 'corrections':
      return 'corrections';
    case 'upload':
      return 'upload';
    case 'aknu':
      return 'aknu';
    case 'export':
      return 'export';
    case 'users':
      return 'users';
    default:
      return 'dashboard';
  }
}

export function saveRouteFiltersToSession(
  routeKey: RouteKey,
  query: Record<string, string>,
  adapter: RouteStateAdapter = getBrowserAdapter(),
): void {
  if (!isListRouteKey(routeKey)) return;
  const persisted: Record<string, string> = {};
  for (const [k, v] of Object.entries(query)) {
    if (!MODAL_OR_EPHEMERAL_KEYS.has(k) && v) {
      persisted[k] = v;
    }
  }
  const key = `${SESSION_FILTERS_PREFIX}${routeKey}`;
  if (Object.keys(persisted).length === 0) {
    adapter.removeSessionItem(key);
  } else {
    adapter.setSessionItem(key, JSON.stringify(persisted));
  }
}

export function loadRouteFiltersFromSession(
  routeKey: RouteKey,
  adapter: RouteStateAdapter = getBrowserAdapter(),
): Record<string, string> {
  if (!isListRouteKey(routeKey)) return {};
  const raw = adapter.getSessionItem(`${SESSION_FILTERS_PREFIX}${routeKey}`);
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    return sanitizeQueryRecord(parsed as Record<string, string>);
  } catch {
    return {};
  }
}

export function clearRouteFiltersFromSession(
  routeKey: RouteKey,
  adapter: RouteStateAdapter = getBrowserAdapter(),
): void {
  adapter.removeSessionItem(`${SESSION_FILTERS_PREFIX}${routeKey}`);
  adapter.removeSessionItem(`${SESSION_GROUPS_PREFIX}${routeKey}`);
}

export function saveOpenGroupsToSession(
  routeKey: RouteKey,
  subKey: string,
  groups: string[],
  adapter: RouteStateAdapter = getBrowserAdapter(),
): void {
  const storageKey = `${SESSION_GROUPS_PREFIX}${routeKey}:${subKey || 'default'}`;
  if (groups.length === 0) {
    adapter.removeSessionItem(storageKey);
  } else {
    adapter.setSessionItem(storageKey, JSON.stringify(groups.slice(0, 200)));
  }
}

export function loadOpenGroupsFromSession(
  routeKey: RouteKey,
  subKey: string,
  adapter: RouteStateAdapter = getBrowserAdapter(),
): string[] {
  const storageKey = `${SESSION_GROUPS_PREFIX}${routeKey}:${subKey || 'default'}`;
  const raw = adapter.getSessionItem(storageKey);
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((x): x is string => typeof x === 'string').slice(0, 200);
  } catch {
    return [];
  }
}

export function extractRgilHistoryState(raw: unknown): RgilHistoryState | null {
  if (!raw || typeof raw !== 'object') return null;
  const obj = raw as Record<string, unknown>;
  if (obj.rgilApp !== true) return null;
  return obj as unknown as RgilHistoryState;
}

export function presetToStudentQuery(
  preset?: NavigateOptions['preset'],
): Record<string, string> {
  if (!preset) return {};
  const q: Record<string, string> = {};
  if (preset.course) q.course = preset.course;
  if (preset.batch) q.batch = preset.batch;
  if (preset.status) q.status = preset.status;
  if (preset.birthMonth && Number.isInteger(preset.birthMonth)) {
    q.birthMonth = String(preset.birthMonth);
    q.adv = '1';
  }
  if (preset.search) q.q = preset.search;
  return q;
}

export class NavigationController {
  private navSeq = 0;
  private pushDepth = 0;

  constructor(private readonly adapter: RouteStateAdapter = getBrowserAdapter()) {}

  getPushDepth(): number {
    return this.pushDepth;
  }

  /**
   * Resolves initial route on startup / F5 reload and ensures history.state
   * is initialized cleanly with a valid RgilHistoryState without losing query params.
   */
  initializeFromLocation(): { route: ParsedAppRoute; historyState: RgilHistoryState } {
    const rawHash = this.adapter.getLocationHash();
    const parsed = parseHashUrl(rawHash);
    const existingState = extractRgilHistoryState(this.adapter.getHistoryState());

    // If URL is a bare list route without query params and not restored from a saved history entry,
    // check sessionStorage for previously used filters on that route.
    let finalRoute = parsed;
    if (
      isListRouteKey(parsed.routeKey) &&
      !parsed.hasQueryParams &&
      !existingState
    ) {
      const savedQuery = loadRouteFiltersFromSession(parsed.routeKey, this.adapter);
      if (Object.keys(savedQuery).length > 0) {
        const hashWithSaved = buildHashUrl(parsed.routeKey, { query: savedQuery });
        finalRoute = parseHashUrl(hashWithSaved);
      }
    } else if (isListRouteKey(parsed.routeKey) && parsed.hasQueryParams) {
      saveRouteFiltersToSession(parsed.routeKey, parsed.query, this.adapter);
    }

    if (existingState && typeof existingState.navSeq === 'number') {
      this.navSeq = Math.max(this.navSeq, existingState.navSeq);
    } else {
      this.navSeq += 1;
    }

    // Fallback parent route for directly opened student-details URLs
    let fromRouteKey = existingState?.fromRouteKey;
    let fromHash = existingState?.fromHash;
    let fromLabel = existingState?.fromLabel;
    if (finalRoute.routeKey === 'student-details' && !fromHash) {
      const savedStudentsQuery = loadRouteFiltersFromSession('students', this.adapter);
      fromRouteKey = 'students';
      fromHash = buildHashUrl('students', { query: savedStudentsQuery });
      fromLabel = getRouteDisplayLabel('students');
    }

    const nextState: RgilHistoryState = {
      rgilApp: true,
      navSeq: this.navSeq,
      routeKey: finalRoute.routeKey,
      hash: finalRoute.rawHash,
      scrollY: existingState?.scrollY ?? 0,
      highlightId: existingState?.highlightId,
      openGroups: existingState?.openGroups,
      fromRouteKey,
      fromHash,
      fromLabel,
      peerStudentIds: existingState?.peerStudentIds,
    };

    if (!rawHash || rawHash !== finalRoute.rawHash || !existingState) {
      this.adapter.replaceState(nextState, finalRoute.rawHash);
    }

    return { route: finalRoute, historyState: nextState };
  }

  /**
   * Snapshots current scroll position, highlight row ID, and open groups into
   * the active history entry via replaceState.
   */
  snapshotCurrentState(patch: {
    scrollY?: number;
    highlightId?: string;
    openGroups?: string[];
  }): void {
    const parsed = parseHashUrl(this.adapter.getLocationHash());
    const existing = extractRgilHistoryState(this.adapter.getHistoryState());
    const next: RgilHistoryState = {
      rgilApp: true,
      navSeq: existing?.navSeq ?? ++this.navSeq,
      routeKey: parsed.routeKey,
      hash: parsed.rawHash,
      scrollY: patch.scrollY ?? existing?.scrollY ?? this.adapter.getScrollY(),
      highlightId: patch.highlightId ?? existing?.highlightId,
      openGroups: patch.openGroups ?? existing?.openGroups,
      fromRouteKey: existing?.fromRouteKey,
      fromHash: existing?.fromHash,
      fromLabel: existing?.fromLabel,
      peerStudentIds: existing?.peerStudentIds,
    };
    this.adapter.replaceState(next, parsed.rawHash);
  }

  /**
   * Updates query parameters for the current route in-place (replaceState)
   * or pushes a modal sub-state (pushState).
   */
  updateCurrentQuery(
    query: Record<string, string | number | boolean | null | undefined>,
    options?: {
      push?: boolean;
      highlightId?: string;
      openGroups?: string[];
      persistToSession?: boolean;
    },
  ): ParsedAppRoute {
    const current = parseHashUrl(this.adapter.getLocationHash());
    const existing = extractRgilHistoryState(this.adapter.getHistoryState());
    const clean = sanitizeQueryRecord(query);
    const nextHash = buildHashUrl(current.routeKey, {
      studentId: current.studentId,
      query: clean,
    });
    const nextParsed = parseHashUrl(nextHash);

    if (options?.persistToSession !== false && isListRouteKey(current.routeKey)) {
      saveRouteFiltersToSession(current.routeKey, clean, this.adapter);
    }

    if (options?.push) {
      // Snapshot scroll/groups on list entry BEFORE pushing modal/sub-view
      this.snapshotCurrentState({
        scrollY: this.adapter.getScrollY(),
        highlightId: options.highlightId,
        openGroups: options.openGroups,
      });
      this.navSeq += 1;
      this.pushDepth += 1;
      const pushStateObj: RgilHistoryState = {
        rgilApp: true,
        navSeq: this.navSeq,
        routeKey: nextParsed.routeKey,
        hash: nextParsed.rawHash,
        scrollY: 0,
        fromRouteKey: current.routeKey,
        fromHash: current.rawHash,
        fromLabel: getRouteDisplayLabel(current.routeKey),
      };
      this.adapter.pushState(pushStateObj, nextParsed.rawHash);
      return nextParsed;
    }

    if (nextParsed.rawHash === current.rawHash) {
      return nextParsed;
    }

    const repState: RgilHistoryState = {
      rgilApp: true,
      navSeq: existing?.navSeq ?? ++this.navSeq,
      routeKey: nextParsed.routeKey,
      hash: nextParsed.rawHash,
      scrollY: existing?.scrollY ?? this.adapter.getScrollY(),
      highlightId: existing?.highlightId,
      openGroups: options?.openGroups ?? existing?.openGroups,
      fromRouteKey: existing?.fromRouteKey,
      fromHash: existing?.fromHash,
      fromLabel: existing?.fromLabel,
      peerStudentIds: existing?.peerStudentIds,
    };
    this.adapter.replaceState(repState, nextParsed.rawHash);
    return nextParsed;
  }

  /**
   * Navigates to a target route.
   * - Opening detail views (`student-details`) pushes a new history entry unless `replace: true`
   *   (e.g. prev/next student stepping uses replaceState so Back returns once to the list).
   * - Switching top-level sections or resetting filters uses replaceState by default unless pushing
   *   from a different context.
   */
  navigate(
    page: NavPage,
    options?: NavigateOptions,
  ): { route: ParsedAppRoute; historyState: RgilHistoryState } {
    const current = parseHashUrl(this.adapter.getLocationHash());
    const currentHist = extractRgilHistoryState(this.adapter.getHistoryState());

    const targetKey = routeKeyFromNavPage(page, options?.examSection);
    const presetQuery = presetToStudentQuery(options?.preset);
    const explicitQuery = options?.query ? sanitizeQueryRecord(options.query) : {};
    const mergedExplicit = { ...presetQuery, ...explicitQuery };
    const hasExplicit = Object.keys(mergedExplicit).length > 0;

    let finalQuery = mergedExplicit;
    if (
      isListRouteKey(targetKey) &&
      !hasExplicit &&
      !options?.skipSessionFallback
    ) {
      finalQuery = loadRouteFiltersFromSession(targetKey, this.adapter);
    } else if (isListRouteKey(targetKey) && hasExplicit) {
      saveRouteFiltersToSession(targetKey, finalQuery, this.adapter);
    }

    const nextHash = buildHashUrl(targetKey, {
      studentId: options?.studentId,
      query: finalQuery,
    });
    const nextRoute = parseHashUrl(nextHash);

    const isDetailTarget = targetKey === 'student-details';
    const shouldReplace = options?.replace ?? !isDetailTarget;

    if (shouldReplace) {
      // If stepping within student-details via replaceState (A -> B), preserve the parent list origin
      const preserveOrigin =
        isDetailTarget && current.routeKey === 'student-details';
      const nextState: RgilHistoryState = {
        rgilApp: true,
        navSeq: currentHist?.navSeq ?? ++this.navSeq,
        routeKey: nextRoute.routeKey,
        hash: nextRoute.rawHash,
        scrollY: 0,
        fromRouteKey: preserveOrigin ? currentHist?.fromRouteKey : undefined,
        fromHash: preserveOrigin ? currentHist?.fromHash : undefined,
        fromLabel: preserveOrigin ? currentHist?.fromLabel : undefined,
        peerStudentIds:
          options?.peerStudentIds ??
          (preserveOrigin ? currentHist?.peerStudentIds : undefined),
      };
      this.adapter.replaceState(nextState, nextRoute.rawHash);
      return { route: nextRoute, historyState: nextState };
    }

    // Pushing a detail view: snapshot scroll position, clicked row ID & open groups on the origin entry first
    this.snapshotCurrentState({
      scrollY: this.adapter.getScrollY(),
      highlightId: options?.rowId || options?.studentId,
      openGroups: options?.openGroups,
    });

    this.navSeq += 1;
    this.pushDepth += 1;
    const pushedState: RgilHistoryState = {
      rgilApp: true,
      navSeq: this.navSeq,
      routeKey: nextRoute.routeKey,
      hash: nextRoute.rawHash,
      scrollY: 0,
      fromRouteKey: current.routeKey,
      fromHash: current.rawHash,
      fromLabel: getRouteDisplayLabel(current.routeKey),
      peerStudentIds: options?.peerStudentIds,
    };
    this.adapter.pushState(pushedState, nextRoute.rawHash);
    return { route: nextRoute, historyState: pushedState };
  }

  /**
   * Handles smart In-App Back button / Esc close:
   * - If the previous history entry belongs to our app (verified via pushDepth or internal origin),
   *   uses window.history.back().
   * - If this tab opened directly via pasted URL (no prior app history entry), navigates cleanly
   *   to the parent list URL with saved sessionStorage filters restored.
   */
  goBack(fallbackRouteKey: RouteKey = 'students'): {
    usedHistoryBack: boolean;
    route?: ParsedAppRoute;
    historyState?: RgilHistoryState;
  } {
    const current = parseHashUrl(this.adapter.getLocationHash());
    const existing = extractRgilHistoryState(this.adapter.getHistoryState());

    if (this.pushDepth > 0 && existing?.fromHash && this.adapter.getHistoryLength() > 1) {
      this.pushDepth = Math.max(0, this.pushDepth - 1);
      this.adapter.historyBack();
      return { usedHistoryBack: true };
    }

    const targetKey = existing?.fromRouteKey || fallbackRouteKey;
    const savedQuery = loadRouteFiltersFromSession(targetKey, this.adapter);
    const targetHash =
      existing?.fromHash ||
      buildHashUrl(targetKey, { query: savedQuery });
    const parsedTarget = parseHashUrl(targetHash);

    if (current.rawHash === parsedTarget.rawHash && targetKey === 'student-details') {
      const studentsHash = buildHashUrl('students', {
        query: loadRouteFiltersFromSession('students', this.adapter),
      });
      const fallbackParsed = parseHashUrl(studentsHash);
      const nextState: RgilHistoryState = {
        rgilApp: true,
        navSeq: ++this.navSeq,
        routeKey: fallbackParsed.routeKey,
        hash: fallbackParsed.rawHash,
        scrollY: 0,
      };
      this.adapter.replaceState(nextState, fallbackParsed.rawHash);
      return { usedHistoryBack: false, route: fallbackParsed, historyState: nextState };
    }

    const nextState: RgilHistoryState = {
      rgilApp: true,
      navSeq: ++this.navSeq,
      routeKey: parsedTarget.routeKey,
      hash: parsedTarget.rawHash,
      scrollY: 0,
    };
    this.adapter.replaceState(nextState, parsedTarget.rawHash);
    return { usedHistoryBack: false, route: parsedTarget, historyState: nextState };
  }

  /**
   * Called on browser `popstate` to keep pushDepth bounded cleanly and parse the new URL + state.
   */
  handlePopState(): { route: ParsedAppRoute; historyState: RgilHistoryState | null } {
    this.pushDepth = Math.max(0, this.pushDepth - 1);
    const route = parseHashUrl(this.adapter.getLocationHash());
    const historyState = extractRgilHistoryState(this.adapter.getHistoryState());
    return { route, historyState };
  }
}
