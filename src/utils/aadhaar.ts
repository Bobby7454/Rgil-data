// Browser-safe UIDAI Verhoeff validation and Aadhaar masking helpers

const VERHOEFF_D: readonly number[][] = [
  [0, 1, 2, 3, 4, 5, 6, 7, 8, 9],
  [1, 2, 3, 4, 0, 6, 7, 8, 9, 5],
  [2, 3, 4, 0, 1, 7, 8, 9, 5, 6],
  [3, 4, 0, 1, 2, 8, 9, 5, 6, 7],
  [4, 0, 1, 2, 3, 9, 5, 6, 7, 8],
  [5, 9, 8, 7, 6, 0, 4, 3, 2, 1],
  [6, 5, 9, 8, 7, 1, 0, 4, 3, 2],
  [7, 6, 5, 9, 8, 2, 1, 0, 4, 3],
  [8, 7, 6, 5, 9, 3, 2, 1, 0, 4],
  [9, 8, 7, 6, 5, 4, 3, 2, 1, 0],
];

const VERHOEFF_P: readonly number[][] = [
  [0, 1, 2, 3, 4, 5, 6, 7, 8, 9],
  [1, 5, 7, 6, 2, 8, 3, 0, 9, 4],
  [5, 8, 0, 3, 7, 9, 6, 1, 4, 2],
  [8, 9, 1, 6, 0, 4, 3, 5, 2, 7],
  [9, 4, 5, 3, 1, 2, 6, 8, 7, 0],
  [4, 2, 8, 6, 5, 7, 3, 9, 0, 1],
  [2, 7, 9, 3, 8, 0, 6, 4, 1, 5],
  [7, 0, 4, 6, 9, 1, 3, 2, 5, 8],
];

export function extractDigitsClient(raw: unknown): string {
  return String(raw ?? '').replace(/\D+/g, '');
}

export function isMaskedAadhaarFormatClient(raw: unknown): boolean {
  return /^X{4}\s*X{4}\s*\d{4}$/i.test(String(raw ?? '').trim());
}

export function isValidVerhoeffAadhaarClient(raw: unknown): boolean {
  const digits = extractDigitsClient(raw);
  if (!/^\d{12}$/.test(digits)) return false;
  if (/^(\d)\1{11}$/.test(digits)) return false;
  let c = 0;
  const rev = digits.split('').reverse();
  for (let i = 0; i < rev.length; i++) {
    c = VERHOEFF_D[c][VERHOEFF_P[i % 8][Number(rev[i])]];
  }
  return c === 0;
}

export function maskAadhaarValue(raw: unknown): string {
  const str = String(raw ?? '').trim();
  if (!str) return '';
  if (/^missing$/i.test(str)) return '';
  if (isMaskedAadhaarFormatClient(str)) {
    const tail = str.match(/(\d{4})\s*$/);
    return tail ? `XXXX XXXX ${tail[1]}` : str;
  }
  const digits = extractDigitsClient(str);
  if (digits.length >= 10) {
    return `XXXX XXXX ${digits.slice(-4)}`;
  }
  return str;
}

export function isPendingRegNoDisplay(regNo?: string | null): boolean {
  const clean = String(regNo ?? '').trim();
  if (!clean) return true;
  if (/^pending$/i.test(clean)) return true;
  if (isMaskedAadhaarFormatClient(clean)) return true;
  return false;
}
