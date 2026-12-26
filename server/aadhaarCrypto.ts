import crypto from 'node:crypto';
import { decodeRegNo } from '../src/data/aknuCatalog.ts';

// Verhoeff checksum multiplication, permutation, and inverse tables (UIDAI standard)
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

const VERHOEFF_INV: readonly number[] = [0, 4, 3, 2, 1, 5, 6, 7, 8, 9];

export function extractDigits(raw: unknown): string {
  return String(raw ?? '').replace(/\D+/g, '');
}

export function extractTwelveDigits(raw: unknown): string {
  const digits = extractDigits(raw);
  return /^\d{12}$/.test(digits) ? digits : '';
}

export function computeVerhoeffCheckDigit(baseDigits: string): number {
  const clean = extractDigits(baseDigits);
  let c = 0;
  const rev = clean.split('').reverse();
  for (let i = 0; i < rev.length; i++) {
    c = VERHOEFF_D[c][VERHOEFF_P[(i + 1) % 8][Number(rev[i])]];
  }
  return VERHOEFF_INV[c];
}

export function makeVerhoeffAadhaar(elevenDigits: string): string {
  const base = extractDigits(elevenDigits).slice(0, 11).padStart(11, '2');
  return `${base}${computeVerhoeffCheckDigit(base)}`;
}

export function isValidVerhoeffAadhaar(raw: unknown): boolean {
  const digits = extractTwelveDigits(raw);
  if (!digits) return false;
  if (/^(\d)\1{11}$/.test(digits)) return false;
  let c = 0;
  const rev = digits.split('').reverse();
  for (let i = 0; i < rev.length; i++) {
    c = VERHOEFF_D[c][VERHOEFF_P[i % 8][Number(rev[i])]];
  }
  return c === 0;
}

export function maskAadhaar(raw: unknown): string {
  const str = String(raw ?? '').trim();
  if (!str) return '';
  if (/^missing$/i.test(str)) return '';
  const digits = extractDigits(str);
  if (digits.length >= 4) {
    return `XXXX XXXX ${digits.slice(-4)}`;
  }
  if (/x{4}\s*x{4}/i.test(str)) {
    const tail = str.match(/(\d{4})\s*$/);
    if (tail) return `XXXX XXXX ${tail[1]}`;
  }
  return '';
}

export function isMaskedAadhaarFormat(raw: unknown): boolean {
  return /^X{4}\s*X{4}\s*\d{4}$/i.test(String(raw ?? '').trim());
}

export function looksLikeAknuRegisterNo(raw: unknown): boolean {
  const digits = extractDigits(raw);
  if (!/^\d{8,14}$/.test(digits)) return false;
  const decoded = decodeRegNo(digits);
  if (!decoded.valid) return false;
  const batchYear = Number(decoded.batchYear);
  if (!Number.isFinite(batchYear) || batchYear < 2010 || batchYear > 2039) return false;
  if (decoded.collegeCode === '902') return true;
  return decoded.course !== null && /^9\d{2}$/.test(decoded.collegeCode);
}

export function isRawTwelveDigitAadhaarCandidate(raw: unknown): boolean {
  const digits = extractTwelveDigits(raw);
  if (!digits) return false;
  if (isValidVerhoeffAadhaar(digits)) return true;
  if (looksLikeAknuRegisterNo(digits)) return false;
  return true;
}

export function redactAadhaarInString(text: unknown, knownPlaintexts: string[] = []): string {
  let out = String(text ?? '');
  if (!out) return out;
  for (const secret of knownPlaintexts) {
    const d = extractDigits(secret);
    if (d.length >= 10) {
      const last4 = d.slice(-4);
      const spacedPattern = d.split('').join('[\\s-]*');
      out = out.replace(new RegExp(spacedPattern, 'g'), `XXXX XXXX ${last4}`);
    }
  }
  // Redact explicit 4-4-4 Aadhaar formatting
  out = out.replace(/\b(\d{4})[\s-](\d{4})[\s-](\d{4})\b/g, (_m, _a, _b, c) => `XXXX XXXX ${c}`);
  // Redact standalone 12-digit numbers that are Verhoeff-valid or clearly not AKNU register numbers
  out = out.replace(/\b(\d{12})\b/g, (m) => {
    if (looksLikeAknuRegisterNo(m) && !isValidVerhoeffAadhaar(m)) {
      return m;
    }
    return `XXXX XXXX ${m.slice(-4)}`;
  });
  return out;
}

interface DerivedAadhaarKeys {
  rawKey: string;
  aesKey: Buffer;
  hmacKey: Buffer;
}

let cachedKeys: DerivedAadhaarKeys | null = null;

export function getAadhaarKeyRaw(): string {
  return String(process.env.AADHAAR_KEY || '').trim();
}

export function isAadhaarKeyConfigured(): boolean {
  return getAadhaarKeyRaw().length > 0;
}

function getDerivedKeys(): DerivedAadhaarKeys {
  const rawKey = getAadhaarKeyRaw();
  if (!rawKey) {
    throw new Error('AADHAAR_KEY is not configured in .env.');
  }
  if (cachedKeys && cachedKeys.rawKey === rawKey) {
    return cachedKeys;
  }
  const masterBytes = /^[0-9a-f]{64}$/i.test(rawKey)
    ? Buffer.from(rawKey, 'hex')
    : Buffer.from(rawKey, 'utf8');
  const salt = Buffer.from('rgil-academic-records-aadhaar-hkdf-v1', 'utf8');
  const aesKey = Buffer.from(
    crypto.hkdfSync('sha256', masterBytes, salt, Buffer.from('aes-256-gcm-encryption-v1', 'utf8'), 32),
  );
  const hmacKey = Buffer.from(
    crypto.hkdfSync('sha256', masterBytes, salt, Buffer.from('hmac-sha256-lookup-v1', 'utf8'), 32),
  );
  cachedKeys = { rawKey, aesKey, hmacKey };
  return cachedKeys;
}

export function encryptAadhaar(plaintext: string): string {
  const clean = String(plaintext ?? '').trim();
  if (!clean) {
    throw new Error('Cannot encrypt empty value.');
  }
  const { aesKey } = getDerivedKeys();
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', aesKey, iv);
  const encrypted = Buffer.concat([cipher.update(clean, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `v1:${iv.toString('hex')}:${tag.toString('hex')}:${encrypted.toString('hex')}`;
}

export function decryptAadhaar(ciphertext: string): string {
  const raw = String(ciphertext ?? '').trim();
  if (!raw) return '';
  const parts = raw.split(':');
  if (parts.length !== 4 || parts[0] !== 'v1') {
    throw new Error('Invalid encrypted Aadhaar payload format.');
  }
  const { aesKey } = getDerivedKeys();
  const iv = Buffer.from(parts[1], 'hex');
  const tag = Buffer.from(parts[2], 'hex');
  const data = Buffer.from(parts[3], 'hex');
  const decipher = crypto.createDecipheriv('aes-256-gcm', aesKey, iv);
  decipher.setAuthTag(tag);
  const decrypted = Buffer.concat([decipher.update(data), decipher.final()]);
  return decrypted.toString('utf8');
}

export type IdentifierType =
  | 'admission_no'
  | 'register_no'
  | 'aadhaar'
  | 'aadhaar_variant'
  | 'fee_counter_roll';

export function normalizeIdentifierValue(type: IdentifierType, raw: unknown): string {
  const s = String(raw ?? '').trim();
  if (!s) return '';
  if (type === 'aadhaar' || type === 'aadhaar_variant') {
    return extractDigits(s);
  }
  if (type === 'register_no') {
    return s.replace(/\s+/g, '').toUpperCase();
  }
  if (type === 'admission_no') {
    return s.replace(/\s+/g, '').toUpperCase();
  }
  return s.replace(/\s+/g, '').toUpperCase();
}

export function computeIdentifierLookupHash(type: IdentifierType, rawValue: unknown): string {
  const normalized = normalizeIdentifierValue(type, rawValue);
  if (!normalized) return '';
  if (type === 'aadhaar' || type === 'aadhaar_variant' || type === 'fee_counter_roll') {
    const { hmacKey } = getDerivedKeys();
    // Share the HMAC domain between 'aadhaar' and 'aadhaar_variant' lookup?
    // Keep type distinct so UNIQUE(type, lookup_hash) prevents duplicates within type while allowing promotion/demotion.
    return crypto.createHmac('sha256', hmacKey).update(`${type}:${normalized}`).digest('hex');
  }
  return crypto.createHash('sha256').update(`${type}:${normalized}`).digest('hex');
}
