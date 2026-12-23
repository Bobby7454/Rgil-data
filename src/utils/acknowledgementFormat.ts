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
