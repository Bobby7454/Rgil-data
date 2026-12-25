export const PRINTED_ACK_STORAGE_KEY = 'rgil_printed_ack_ids_v1';
const PRINTED_ACK_EVENT = 'rgil:ack-printed';

/**
 * Strips any BBA / B.B.A. / BBA.LL.B. references from university notification titles and UI labels
 * because the college offers only B.A. LL.B. (5-Year) and LL.B. (3-Year).
 */
export function stripBbaFromText(raw: string | null | undefined): string {
  const input = String(raw ?? '').trim();
  if (!input) return '';

  let cleaned = input
    // Remove leading/conjunctive "and BBA/LLB", ", BBA.LL.B.", "/ B.B.A. LL.B. (5-Year)", etc.
    .replace(
      /\s*(?:,|\/|&|\band\b|\bor\b)?\s*B\.?\s*B\.?\s*A\.?\s*(?:\/|\.|&|-|\s)*L\.?\s*L\.?\s*\.?\s*B\.?(?:\s*\(\s*5\s*[-]?\s*Y(?:ea)?rs?\s*\))?/gi,
      '',
    )
    // Remove any leftover standalone BBALLB token
    .replace(/\bBBALLB\b/gi, '')
    // Clean dangling conjunctions/separators left behind right after LLB / BALLB
    .replace(
      /(L\.?\s*L\.?\s*B\.?|B\.?\s*A\.?\s*L\.?\s*L\.?\s*B\.?)\s+(?:and|or|&)\s+(?=[IVX0-9]+|Semester|End\s+Exam|Exam|\()/gi,
      '$1 ',
    )
    .replace(/^\s*(?:,|\/|&|\band\b|\bor\b)\s+/i, '')
    .replace(/\s*[\/,&]\s*(?=[\/,&]|$)/g, '')
    .replace(/\(\s*\)/g, '')
    .replace(/\s{2,}/g, ' ')
    .trim();

  return cleaned;
}

const ONES = [
  '',
  'One',
  'Two',
  'Three',
  'Four',
  'Five',
  'Six',
  'Seven',
  'Eight',
  'Nine',
  'Ten',
  'Eleven',
  'Twelve',
  'Thirteen',
  'Fourteen',
  'Fifteen',
  'Sixteen',
  'Seventeen',
  'Eighteen',
  'Nineteen',
];

const TENS = [
  '',
  '',
  'Twenty',
  'Thirty',
  'Forty',
  'Fifty',
  'Sixty',
  'Seventy',
  'Eighty',
  'Ninety',
];

function twoDigitsToWords(n: number): string {
  if (n === 0) return '';
  if (n < 20) return ONES[n];
  const ten = Math.floor(n / 10);
  const unit = n % 10;
  return unit > 0 ? `${TENS[ten]} ${ONES[unit]}` : TENS[ten];
}

function threeDigitsToWords(n: number): string {
  if (n === 0) return '';
  const hundreds = Math.floor(n / 100);
  const rem = n % 100;
  const parts: string[] = [];
  if (hundreds > 0) parts.push(`${ONES[hundreds]} Hundred`);
  if (rem > 0) parts.push(twoDigitsToWords(rem));
  return parts.join(' ');
}

function integerToIndianWords(num: number): string {
  if (!Number.isFinite(num) || num <= 0) return 'Zero';
  const n = Math.floor(num);
  const crore = Math.floor(n / 10_000_000);
  const lakh = Math.floor((n % 10_000_000) / 100_000);
  const thousand = Math.floor((n % 100_000) / 1000);
  const rest = n % 1000;

  const parts: string[] = [];
  if (crore > 0) parts.push(`${integerToIndianWords(crore)} Crore`);
  if (lakh > 0) parts.push(`${twoDigitsToWords(lakh)} Lakh`);
  if (thousand > 0) parts.push(`${twoDigitsToWords(thousand)} Thousand`);
  if (rest > 0) parts.push(threeDigitsToWords(rest));
  return parts.join(' ').trim();
}

export function amountToIndianWords(amount: number | null | undefined): string {
  const num = Number(amount || 0);
  if (!Number.isFinite(num) || num <= 0) return 'Rupees Zero Only';
  const rounded = Math.round(num * 100) / 100;
  const rupees = Math.floor(rounded);
  const paise = Math.round((rounded - rupees) * 100);

  const rupeePart = rupees > 0 ? `Rupees ${integerToIndianWords(rupees)}` : '';
  const paisePart = paise > 0 ? `${twoDigitsToWords(paise)} Paise` : '';

  if (rupeePart && paisePart) {
    return `${rupeePart} and ${paisePart} Only`;
  }
  if (rupeePart) {
    return `${rupeePart} Only`;
  }
  if (paisePart) {
    return `${paisePart} Only`;
  }
  return 'Rupees Zero Only';
}

export interface ReceiptComponentLike {
  semester: number;
  feePaid: number;
  status: string;
}

export function getPaidRegularComponents<T extends ReceiptComponentLike>(
  regularSummary: T[],
  totalFeePaid: number,
): T[] {
  if (!Array.isArray(regularSummary) || regularSummary.length === 0) return [];
  if (totalFeePaid <= 0) return regularSummary;
  const paid = regularSummary.filter(
    (r) =>
      Number(r.feePaid || 0) > 0 ||
      r.status === 'Paid' ||
      r.status === 'Acknowledged' ||
      r.status === 'Partially Paid',
  );
  return paid;
}

export function getPaidSupplementaryComponents<T extends ReceiptComponentLike>(
  supplementarySummary: T[],
  totalFeePaid: number,
): T[] {
  if (!Array.isArray(supplementarySummary) || supplementarySummary.length === 0) return [];
  if (totalFeePaid <= 0) return supplementarySummary;
  const paid = supplementarySummary.filter(
    (s) =>
      Number(s.feePaid || 0) > 0 ||
      s.status === 'Paid' ||
      s.status === 'Acknowledged' ||
      s.status === 'Partially Paid',
  );
  return paid;
}

export function getAcknowledgementReceiptTitle(
  regularComponents: Array<{ semester: number }>,
  supplementaryComponents: Array<{ semester: number }>,
): string {
  const regCount = regularComponents.length;
  const suppCount = supplementaryComponents.length;

  if (regCount === 1 && suppCount === 0) {
    return `Semester ${regularComponents[0].semester} Examination Fee Receipt`;
  }
  if (regCount === 0 && suppCount === 1) {
    return `Semester ${supplementaryComponents[0].semester} Supplementary Examination Fee Receipt`;
  }
  if (regCount > 1 && suppCount === 0) {
    const sems = regularComponents.map((r) => r.semester).join(' & ');
    return `Semesters ${sems} Examination Fee Receipt`;
  }
  if (regCount === 0 && suppCount > 1) {
    const sems = supplementaryComponents.map((s) => s.semester).join(' & ');
    return `Semesters ${sems} Supplementary Examination Fee Receipt`;
  }
  if (regCount > 0 && suppCount > 0) {
    return 'Regular & Supplementary Examination Fee Receipt';
  }
  return 'Semester Examination Fee Receipt';
}

export function formatAckDateTime(iso: string | null | undefined): string {
  const raw = String(iso || '').trim();
  if (!raw) return '—';
  const d = new Date(raw);
  if (Number.isNaN(d.getTime())) return raw;
  return d.toLocaleString('en-IN', {
    day: '2-digit',
    month: 'short',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    hour12: true,
  });
}

export function formatAckDate(iso: string | null | undefined): string {
  const raw = String(iso || '').trim();
  if (!raw) return '—';
  const d = new Date(raw);
  if (Number.isNaN(d.getTime())) return raw;
  const dd = String(d.getDate()).padStart(2, '0');
  const mm = String(d.getMonth() + 1).padStart(2, '0');
  const yyyy = String(d.getFullYear());
  return `${dd}-${mm}-${yyyy}`;
}

export function formatAckCourseOnly(rawCourse: string | null | undefined): string {
  const stripped = stripBbaFromText(rawCourse);
  if (!stripped) return '—';
  const upper = stripped.toUpperCase();
  if (upper.includes('B.A') || upper.includes('BA.LL') || upper.includes('BALLB') || upper.includes('5-Y')) {
    return 'BA.LL.B';
  }
  if (upper.includes('LL.B') || upper.includes('LLB') || upper.includes('3-Y')) {
    return 'LL.B';
  }
  return stripped;
}

const ROMAN_SEM_MAP = ['', 'I', 'II', 'III', 'IV', 'V', 'VI', 'VII', 'VIII', 'IX', 'X'];

export function toRomanSemester(sem: number): string {
  const n = Math.trunc(Number(sem) || 0);
  if (n >= 1 && n < ROMAN_SEM_MAP.length) return ROMAN_SEM_MAP[n];
  return n > 0 ? String(n) : '';
}

export function formatRomanSemesterList(semesters: number[]): string {
  const uniqueSorted = Array.from(
    new Set(semesters.map((s) => Math.trunc(Number(s) || 0)).filter((s) => s > 0)),
  ).sort((a, b) => a - b);
  const romans = uniqueSorted.map(toRomanSemester).filter(Boolean);
  if (romans.length === 0) return '';
  if (romans.length === 1) return romans[0];
  if (romans.length === 2) return `${romans[0]} & ${romans[1]}`;
  return `${romans.slice(0, -1).join(', ')} & ${romans[romans.length - 1]}`;
}

export function formatAckCourseHeadingLabel(
  rawCourse?: string | null,
  rollNo?: string | null,
): '3 Years of LL.B' | '5 Years of B.A. LL.B' {
  const stripped = stripBbaFromText(rawCourse).toUpperCase();
  if (
    stripped.includes('B.A') ||
    stripped.includes('BA.LL') ||
    stripped.includes('BALLB') ||
    stripped.includes('5-Y') ||
    stripped.includes('5 Y')
  ) {
    return '5 Years of B.A. LL.B';
  }
  if (
    stripped.includes('LL.B') ||
    stripped.includes('LLB') ||
    stripped.includes('3-Y') ||
    stripped.includes('3 Y')
  ) {
    return '3 Years of LL.B';
  }
  const cleanRoll = String(rollNo || '').trim().replace(/\s+/g, '');
  if (/^\d{2}90296/.test(cleanRoll) || /296/.test(cleanRoll.slice(2, 7))) {
    return '5 Years of B.A. LL.B';
  }
  return '3 Years of LL.B';
}

const MONTH_INDEX_MAP: Record<string, number> = {
  jan: 0,
  january: 0,
  feb: 1,
  february: 1,
  mar: 2,
  march: 2,
  apr: 3,
  april: 3,
  may: 4,
  jun: 5,
  june: 5,
  jul: 6,
  july: 6,
  aug: 7,
  august: 7,
  sep: 8,
  sept: 8,
  september: 8,
  oct: 9,
  october: 9,
  nov: 10,
  november: 10,
  dec: 11,
  december: 11,
};

const FULL_MONTH_NAMES = [
  'January',
  'February',
  'March',
  'April',
  'May',
  'June',
  'July',
  'August',
  'September',
  'October',
  'November',
  'December',
];

const MONTH_YEAR_RE =
  /\b(jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sep(?:t|tember)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\b[^0-9]*(20\d{2})\b/i;

export function extractNotificationFullMonthYear(
  notification?: {
    sessionLabel?: string | null;
    examSession?: string | null;
    title?: string | null;
    examStartDate?: string | null;
  } | null,
  fallbackIso?: string | null,
): string {
  if (notification) {
    for (const txt of [notification.sessionLabel, notification.examSession, notification.title]) {
      const s = String(txt || '').trim();
      if (!s) continue;
      const m = MONTH_YEAR_RE.exec(s);
      if (m) {
        const idx = MONTH_INDEX_MAP[m[1].toLowerCase()];
        if (Number.isInteger(idx) && FULL_MONTH_NAMES[idx]) {
          return `${FULL_MONTH_NAMES[idx]} - ${m[2]}`;
        }
      }
    }
    const startRaw = String(notification.examStartDate || '').trim();
    if (startRaw) {
      const isoMatch = /^(\d{4})-(\d{2})-(\d{2})/.exec(startRaw);
      if (isoMatch) {
        const mIdx = Number(isoMatch[2]) - 1;
        if (mIdx >= 0 && mIdx < 12) {
          return `${FULL_MONTH_NAMES[mIdx]} - ${isoMatch[1]}`;
        }
      }
    }
  }
  const fb = String(fallbackIso || '').trim();
  if (fb) {
    const dt = new Date(fb);
    if (!Number.isNaN(dt.getTime())) {
      return `${FULL_MONTH_NAMES[dt.getMonth()]} - ${dt.getFullYear()}`;
    }
  }
  return '';
}

export function buildExamAcknowledgementHeading(params: {
  course?: string | null;
  rollNo?: string | null;
  regularSemesters: number[];
  supplementarySemesters: number[];
  notification?: {
    sessionLabel?: string | null;
    examSession?: string | null;
    title?: string | null;
    examStartDate?: string | null;
  } | null;
  issuedAt?: string | null;
}): string {
  const courseLabel = formatAckCourseHeadingLabel(params.course, params.rollNo);
  const hasReg = params.regularSemesters.length > 0;
  const hasSupp = params.supplementarySemesters.length > 0;
  const semText = formatRomanSemesterList([
    ...params.regularSemesters,
    ...params.supplementarySemesters,
  ]);
  const typeLabel =
    hasReg && hasSupp ? 'Regular & Backlog' : hasReg ? 'Regular' : 'Backlog';
  const monthYear = extractNotificationFullMonthYear(params.notification, params.issuedAt);
  const semPart = semText ? `${semText} Semester ` : 'Semester ';
  return `AKNU UG Professional Courses — ${courseLabel} ${semPart}End Examinations (${typeLabel})${
    monthYear ? ` ${monthYear}` : ''
  }`;
}

export function buildRevaluationAcknowledgementHeading(params: {
  course?: string | null;
  rollNo?: string | null;
  semesters: number[];
  notification?: {
    sessionLabel?: string | null;
    examSession?: string | null;
    title?: string | null;
    examStartDate?: string | null;
  } | null;
  issuedAt?: string | null;
}): string {
  const courseLabel = formatAckCourseHeadingLabel(params.course, params.rollNo);
  const semText = formatRomanSemesterList(params.semesters);
  const monthYear = extractNotificationFullMonthYear(params.notification, params.issuedAt);
  const semPart = semText ? `${semText} Semester ` : 'Semester ';
  return `AKNU UG Professional Courses — ${courseLabel} ${semPart}Revaluation${
    monthYear ? ` ${monthYear}` : ''
  }`;
}

function academicYearFromYearMonth(year: number, monthIndex0: number): string {
  const startYear = monthIndex0 >= 5 ? year : year - 1;
  const endShort = String((startYear + 1) % 100).padStart(2, '0');
  return `${startYear}-${endShort}`;
}

export function deriveAckAcademicYear(
  sessionLabel?: string | null,
  examStartDate?: string | null,
  issuedAt?: string | null,
): string {
  const session = String(sessionLabel || '').trim();
  const explicitRange = session.match(/\b(20\d{2})\s*[-–/]\s*(\d{2}|\d{4})\b/);
  if (explicitRange) {
    const startYear = Number(explicitRange[1]);
    const rawEnd = explicitRange[2];
    const endShort = rawEnd.length === 4 ? rawEnd.slice(2) : rawEnd.padStart(2, '0');
    return `${startYear}-${endShort}`;
  }

  const monthYear = session.match(
    /\b(jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sep(?:t|tember)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\b[^0-9]*(20\d{2})/i,
  );
  if (monthYear) {
    const mIdx = MONTH_INDEX_MAP[monthYear[1].toLowerCase()];
    const yr = Number(monthYear[2]);
    if (Number.isInteger(mIdx) && Number.isFinite(yr)) {
      return academicYearFromYearMonth(yr, mIdx);
    }
  }

  for (const candidate of [examStartDate, issuedAt]) {
    const raw = String(candidate || '').trim();
    if (!raw) continue;
    const isoDate = raw.match(/^(\d{4})-(\d{2})-(\d{2})/);
    if (isoDate) {
      return academicYearFromYearMonth(Number(isoDate[1]), Number(isoDate[2]) - 1);
    }
    const parsed = new Date(raw);
    if (!Number.isNaN(parsed.getTime())) {
      return academicYearFromYearMonth(parsed.getFullYear(), parsed.getMonth());
    }
  }

  const now = new Date();
  return academicYearFromYearMonth(now.getFullYear(), now.getMonth());
}

export function loadPrintedAckIds(): Set<string> {
  if (typeof window === 'undefined') return new Set();
  try {
    const raw = window.localStorage.getItem(PRINTED_ACK_STORAGE_KEY);
    if (!raw) return new Set();
    const parsed = JSON.parse(raw) as unknown;
    if (Array.isArray(parsed)) {
      return new Set(parsed.filter((v): v is string => typeof v === 'string' && v.length > 0));
    }
  } catch {
    // ignore storage errors
  }
  return new Set();
}

export function markAckAsPrinted(ackId: string): Set<string> {
  const cleanId = String(ackId || '').trim();
  const current = loadPrintedAckIds();
  if (!cleanId) return current;
  current.add(cleanId);
  if (typeof window !== 'undefined') {
    try {
      // Keep up to the 2000 most recent printed ack IDs
      const arr = Array.from(current);
      const trimmed = arr.length > 2000 ? arr.slice(arr.length - 2000) : arr;
      window.localStorage.setItem(PRINTED_ACK_STORAGE_KEY, JSON.stringify(trimmed));
      window.dispatchEvent(new CustomEvent(PRINTED_ACK_EVENT, { detail: { ackId: cleanId } }));
    } catch {
      // ignore storage errors
    }
  }
  return current;
}

export function subscribePrintedAcks(onChange: () => void): () => void {
  if (typeof window === 'undefined') return () => {};
  const onCustom = () => onChange();
  const onStorage = (e: StorageEvent) => {
    if (e.key === PRINTED_ACK_STORAGE_KEY) onChange();
  };
  window.addEventListener(PRINTED_ACK_EVENT, onCustom);
  window.addEventListener('storage', onStorage);
  return () => {
    window.removeEventListener(PRINTED_ACK_EVENT, onCustom);
    window.removeEventListener('storage', onStorage);
  };
}

function isAckSeminarPaper(paper: {
  paperCode?: string;
  paperName?: string;
  paperType?: string;
}): boolean {
  if (paper.paperType === 'seminar_clinical') return true;
  const code = String(paper.paperCode || '').trim().toUpperCase();
  if (/-SEM$/.test(code) || /\bSEM\b/.test(code)) return true;
  return /seminar\s*&?\s*clinical/i.test(String(paper.paperName || ''));
}

function extractAckPaperSlot(paperCode: string): number {
  const code = String(paperCode || '').trim().toUpperCase();
  const suffix = /-0?(\d+)[A-Z]?$/.exec(code);
  if (suffix) return Number(suffix[1]) || 999;
  const compact = /[A-Z]{2}\d{1,2}(\d{2})[A-Z]?$/.exec(code);
  if (compact) return Number(compact[1]) || 999;
  return 999;
}

/**
 * Ensures acknowledgement subjects stay in canonical syllabus order, with
 * Seminar & Clinical Legal Education always placed after theory/optional papers (e.g. 6th).
 */
export function sortAckPapers<
  T extends { paperCode: string; paperName?: string; paperType?: string },
>(papers: T[]): T[] {
  return papers
    .map((p, idx) => ({ p, idx }))
    .sort((a, b) => {
      const semA = isAckSeminarPaper(a.p) ? 1 : 0;
      const semB = isAckSeminarPaper(b.p) ? 1 : 0;
      if (semA !== semB) return semA - semB;

      const slotA = extractAckPaperSlot(a.p.paperCode);
      const slotB = extractAckPaperSlot(b.p.paperCode);
      if (slotA !== slotB) return slotA - slotB;

      const codeCmp = String(a.p.paperCode || '').localeCompare(String(b.p.paperCode || ''));
      if (codeCmp !== 0) return codeCmp;
      return a.idx - b.idx;
    })
    .map((entry) => entry.p);
}

