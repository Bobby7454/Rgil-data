import {
  courseKeyOf,
  decodeRegNo,
  formatBatchForStartYear,
  parseBatchSpan,
} from '../data/aknuCatalog';

export function normalizeBatchLabel(
  rawBatch?: string | null,
  course?: string | null,
  regNo?: string | null,
): string {
  const clean = String(rawBatch || '').trim();
  if (clean) {
    const slashNorm = clean.replace(/\s*\/\s*/g, '-');
    const parsed = parseBatchSpan(slashNorm);
    if (parsed) {
      return `${parsed.startYear}–${String(parsed.endYear % 100).padStart(2, '0')}`;
    }
    const yearOnly = /^(20\d{2})$/.exec(clean);
    if (yearOnly) {
      return formatBatchForStartYear(Number(yearOnly[1]), course || courseKeyOf(undefined, regNo));
    }
  }
  const decoded = regNo ? decodeRegNo(regNo).batchLabel : undefined;
  return clean || decoded || '';
}

export function normalizeAcademicYear(
  rawAy?: string | null,
  fallbackIsoDate?: string | null,
): string {
  const clean = String(rawAy || '').trim();
  const m = /(20\d{2})\s*[-–—/]\s*(\d{2,4})/.exec(clean);
  if (m) {
    const startYear = Number(m[1]);
    const rawEnd = m[2];
    const endTwo =
      rawEnd.length === 4 ? rawEnd.slice(-2) : rawEnd.padStart(2, '0');
    return `${startYear}-${endTwo}`;
  }
  const iso = String(fallbackIsoDate || '').trim();
  const dm = /^(20\d{2})-(\d{2})-\d{2}$/.exec(iso);
  if (dm) {
    const y = Number(dm[1]);
    const mo = Number(dm[2]);
    const ayStart = mo >= 6 ? y : y - 1;
    return `${ayStart}-${String((ayStart + 1) % 100).padStart(2, '0')}`;
  }
  return clean;
}
