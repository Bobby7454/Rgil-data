import { extractPdfTextWithOcrFallback } from './localPdfExtractor.ts';
import { enhanceNotificationParseWithLocalLlm } from './localLlm.ts';
import { stripBbaFromText } from '../src/utils/acknowledgementFormat.ts';
import type {
  DetectedFieldWithEvidence,
  LastChanceRule,
  NotificationDateHints,
  NotificationPdfParseResult,
  NotificationProgrammeKey,
  UniversityFeeSchedule,
  UniversityFineTier,
} from '../src/types/academic.ts';

const ROMAN_MAP: Record<string, number> = {
  I: 1,
  II: 2,
  III: 3,
  IV: 4,
  V: 5,
  VI: 6,
  VII: 7,
  VIII: 8,
  IX: 9,
  X: 10,
};

function parseAmount(raw: string): number | null {
  const cleaned = String(raw || '').replace(/,/g, '').trim();
  if (!cleaned) return null;
  const n = Number(cleaned);
  return Number.isFinite(n) && n >= 0 ? n : null;
}

function findSnippet(lines: string[], regex: RegExp, fallback = ''): string {
  for (const line of lines) {
    if (regex.test(line)) {
      return line.trim().slice(0, 240);
    }
  }
  return fallback;
}

function detectProgrammesFromText(text: string, lines: string[]): DetectedFieldWithEvidence<NotificationProgrammeKey[]> {
  const found = new Set<NotificationProgrammeKey>();
  const snippets: string[] = [];

  // Strip BBA/LLB tokens before checking BALLB/LLB so "BBA.LLB" never false-positives "LLB" alone
  // (College offers only B.A. LL.B. and LL.B.)
  if (/B\.?\s*A\.?\s*[./\s]*L\.?\s*L\.?\s*B/i.test(text)) {
    found.add('BALLB');
    const sn = findSnippet(lines, /B\.?\s*A\.?\s*[./\s]*L\.?\s*L\.?\s*B/i);
    if (sn && !snippets.includes(sn)) snippets.push(sn);
  }
  const strippedForLlb = text
    .replace(/B\.?\s*B\.?\s*A\.?\s*[./&\s]*L\.?\s*L\.?\s*B/gi, ' ')
    .replace(/B\.?\s*A\.?\s*[./\s]*L\.?\s*L\.?\s*B/gi, ' ');
  if (/\bL\.?\s*L\.?\s*B\b|\b3\s*Years?\s*(?:of\s*)?L\.?\s*L\.?\s*B|\bLL\.?B\s*\(\s*3\s*Yrs?\s*\)/i.test(strippedForLlb)) {
    found.add('LLB');
    const sn = findSnippet(lines, /L\.?\s*L\.?\s*B\s*\(\s*3|3\s*Years?\s*(?:of\s*)?L\.?\s*L\.?\s*B/i);
    if (sn && !snippets.includes(sn)) snippets.push(sn);
  }

  const order: NotificationProgrammeKey[] = ['BALLB', 'LLB'];
  const list = order.filter((k) => found.has(k));
  return {
    value: list,
    snippet: snippets.join(' | ').slice(0, 240),
    uncertain: list.length === 0,
  };
}

function detectSemestersFromText(text: string, lines: string[]): DetectedFieldWithEvidence<number[]> {
  const found = new Set<number>();
  let matchedSnippet = '';

  const romanClauseRegex =
    /\b((?:X|IX|IV|VI{0,3}|I{1,3})(?:\s*(?:,|&|and|\/|-)\s*(?:X|IX|IV|VI{0,3}|I{1,3}))*)[\s\r\n]+Semesters?\b/gi;
  for (const m of text.matchAll(romanClauseRegex)) {
    const clause = m[1] || '';
    const tokens = clause.toUpperCase().match(/\b(?:X|IX|IV|VIII|VII|VI|V|III|II|I)\b/g) || [];
    for (const tok of tokens) {
      const n = ROMAN_MAP[tok];
      if (n && n >= 1 && n <= 10) {
        found.add(n);
      }
    }
    if (!matchedSnippet) {
      matchedSnippet = findSnippet(lines, romanClauseRegex, m[0]);
    }
  }

  const digitClauseRegex =
    /\bSemesters?\s*[:\-]?\s*([1-9]|10)(?:\s*(?:,|&|and|\/)\s*([1-9]|10))*\b|\b([1-9]|10)(?:st|nd|rd|th)?\s*(?:&|,|and|\/)?\s*(?:([1-9]|10)(?:st|nd|rd|th)?\s*)?Semesters?\b/gi;
  for (const m of text.matchAll(digitClauseRegex)) {
    const nums = m[0].match(/\b(10|[1-9])\b/g) || [];
    for (const nStr of nums) {
      const n = Number(nStr);
      if (n >= 1 && n <= 10) found.add(n);
    }
    if (!matchedSnippet) {
      matchedSnippet = findSnippet(lines, digitClauseRegex, m[0]);
    }
  }

  const list = Array.from(found).sort((a, b) => a - b);
  return {
    value: list,
    snippet: matchedSnippet.slice(0, 240),
    uncertain: list.length === 0,
  };
}

function detectLastChanceRules(text: string, lines: string[]): DetectedFieldWithEvidence<LastChanceRule[]> {
  const collapsed = text.replace(/\r?\n+/g, ' ').replace(/\s+/g, ' ');
  const rules: LastChanceRule[] = [];
  const seen = new Set<string>();
  const snippets: string[] = [];

  const lcRegex =
    /last\s+chance\s+for\s+(20\d{2})\s+Admitted\s+([^\n]{3,90}?)\s+Batch(?:\s+to\s+appear[^.\n]{0,80}\.?)?/gi;

  for (const m of collapsed.matchAll(lcRegex)) {
    const year = Number(m[1]);
    const progText = m[2] || '';
    const fullNote = m[0].replace(/\s+/g, ' ').trim();
    const snippetLine = findSnippet(lines, new RegExp(`last\\s+chance\\s+for\\s+${year}`, 'i'), fullNote);
    if (snippetLine && !snippets.includes(snippetLine)) snippets.push(snippetLine);

    const matchedProgs: NotificationProgrammeKey[] = [];
    if (/B\.?\s*A\.?\s*[./\s]*L\.?\s*L\.?\s*B/i.test(progText)) {
      matchedProgs.push('BALLB');
    }
    const stripped = progText
      .replace(/B\.?\s*B\.?\s*A\.?\s*[./&\s]*L\.?\s*L\.?\s*B/gi, ' ')
      .replace(/B\.?\s*A\.?\s*[./\s]*L\.?\s*L\.?\s*B/gi, ' ');
    if (/\bL\.?\s*L\.?\s*B\b/i.test(stripped)) {
      matchedProgs.push('LLB');
    }

    const cleanedNote = stripBbaFromText(fullNote) || fullNote;
    for (const programme of matchedProgs) {
      const key = `${year}|${programme}`;
      if (seen.has(key)) continue;
      seen.add(key);
      rules.push({
        year,
        programme,
        note: cleanedNote,
        snippet: stripBbaFromText(snippetLine) || snippetLine,
      });
    }
  }

  return {
    value: rules,
    snippet: snippets.join(' | ').slice(0, 260),
    uncertain: false,
  };
}

function detectUniversityFees(text: string, lines: string[]): DetectedFieldWithEvidence<UniversityFeeSchedule> {
  const collapsed = text.replace(/\r?\n+/g, ' ').replace(/\s+/g, ' ');
  const snippets: string[] = [];

  const regMatch =
    /(?:Rs\.?\s*)?([\d,]+)\s*\/-\s*for\s*Regular|\bRegular(?:\s+Fee)?\s*[:\-]?\s*(?:Rs\.?\s*)?([\d,]+)\s*\/-/i.exec(
      collapsed,
    );
  const regularFee = regMatch ? parseAmount(regMatch[1] || regMatch[2]) : null;
  if (regMatch) {
    snippets.push(findSnippet(lines, /for\s*Regular/i, regMatch[0]));
  }

  const perPaperMatch =
    /Backlogs?[^.\n]{0,80}?(?:Rs\.?\s*)([\d,]+)\s*\/-|(?:each\s+single\s+subject[^0-9]{0,30})(?:Rs\.?\s*)?([\d,]+)\s*\/-/i.exec(
      collapsed,
    );
  const backlogPerPaperFee = perPaperMatch
    ? parseAmount(perPaperMatch[1] || perPaperMatch[2])
    : null;

  const maxMatch =
    /subject\s+to\s+maximum\s+of\s+(?:Rs\.?\s*)?([\d,]+)\s*\/-/i.exec(collapsed);
  const backlogMaxFee = maxMatch ? parseAmount(maxMatch[1]) : null;
  if (perPaperMatch || maxMatch) {
    const s = findSnippet(lines, /Backlogs?|subject\s+to\s+maximum/i);
    if (s) snippets.push(s);
  }

  const appFeeMatch =
    /Application\s+Registration\s+Fee\s*[:\-]?\s*(?:Rs\.?\s*)?([\d,]+)\s*\/-/i.exec(collapsed);
  const registrationFee = appFeeMatch ? parseAmount(appFeeMatch[1]) : null;
  if (appFeeMatch) {
    snippets.push(findSnippet(lines, /Application\s+Registration\s+Fee/i, appFeeMatch[0]));
  }

  const fineTiers: UniversityFineTier[] = [];
  const seenAmounts = new Set<number>();
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const fineMatch = /with\s+fine\s*(?:of\s*)?(?:Rs\.?\s*)?([\d,]+)\s*\/-\s*[:\-]?\s*(.*)$/i.exec(line);
    if (!fineMatch) continue;
    const amount = parseAmount(fineMatch[1]);
    if (amount === null || seenAmounts.has(amount)) continue;
    seenAmounts.add(amount);
    const tail = (fineMatch[2] || '').trim();
    const nextLine = lines[i + 1] ? lines[i + 1].trim() : '';
    const combinedTail = tail && nextLine && !/^(?:[ivx]+\.|As\s+per)/i.test(nextLine)
      ? `${tail} ${nextLine}`.trim()
      : tail || nextLine;
    const dateToken = /\b(\d{1,2}\.\d{1,2}\.\d{4})\b/.exec(combinedTail);
    const dateHint = dateToken ? dateToken[1] : combinedTail.slice(0, 80);
    fineTiers.push({
      label: `Fine ₹${amount.toLocaleString('en-IN')}`,
      amount,
      dateHint,
      deadlineRule: combinedTail.slice(0, 120),
      chargeToStudent: false, // Rule: university fines default OFF for student fee collection
    });
  }

  const schedule: UniversityFeeSchedule = {
    regularFee,
    backlogPerPaperFee,
    backlogMaxFee,
    registrationFee,
    fineTiers,
  };

  const uncertain = regularFee === null || backlogPerPaperFee === null || registrationFee === null;
  return {
    value: schedule,
    snippet: snippets.filter(Boolean).join(' | ').slice(0, 260),
    uncertain,
  };
}

function detectDateHints(text: string, lines: string[]): NotificationDateHints {
  const collapsed = text.replace(/\r?\n+/g, ' ').replace(/\s+/g, ' ');
  const snippets: string[] = [];

  const noticeDateMatch = /\bDate\s*[:.]\s*(\d{1,2}[./-]\d{1,2}[./-]\d{2,4})\b/i.exec(text);
  const notificationDateHint = noticeDateMatch ? noticeDateMatch[1] : '';

  const noFineMatch =
    /Last\s+date\s+for\s+payment\s+of\s+examination\s+fee\s+by\s+students\s*[:\-]?\s*(\d{1,2}[./-]\d{1,2}[./-]\d{2,4})/i.exec(
      collapsed,
    );
  const lastDateNoFineHint = noFineMatch ? noFineMatch[1] : '';
  if (noFineMatch) snippets.push(findSnippet(lines, /payment\s+of\s+examination\s+fee\s+by\s+students/i));

  const ddMatch = /\bDD\s+taken\s+on\s+or\s+before\s+(\d{1,2}[./-]\d{1,2}[./-]\d{2,4})/i.exec(collapsed);
  const ddDateHint = ddMatch ? ddMatch[1] : '';
  if (ddMatch) snippets.push(findSnippet(lines, /DD\s+taken/i));

  const messengerMatch =
    /special\s+messenger\s+on\s+or\s+before\s*[:\-]?\s*(\d{1,2}[./-]\d{1,2}[./-]\d{2,4})/i.exec(collapsed);
  const specialMessengerHint = messengerMatch ? messengerMatch[1] : '';

  const fineDateHints: NotificationDateHints['fineDateHints'] = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const m = /with\s+fine\s*(?:of\s*)?(?:Rs\.?\s*)?([\d,]+)\s*\/-\s*[:\-]?\s*(.*)$/i.exec(line);
    if (!m) continue;
    const amount = parseAmount(m[1]) ?? 0;
    const nextLine = lines[i + 1] ? lines[i + 1].trim() : '';
    const raw = ((m[2] || '').trim() + (nextLine && !/^(?:[ivx]+\.|As\s+per)/i.test(nextLine) ? ` ${nextLine}` : '')).trim();
    const d = /\b(\d{1,2}\.\d{1,2}\.\d{4})\b/.exec(raw);
    fineDateHints.push({
      label: `Fine ₹${amount.toLocaleString('en-IN')}`,
      amount,
      dateHint: d ? d[1] : raw.slice(0, 80),
      snippet: line.trim(),
    });
  }

  const examStartMatch =
    /commencement\s+of\s+Examinations\s*[:\-]?\s*([0-9]{1,2}\s*(?:st|nd|rd|th)?\s+[A-Za-z]+,?\s+20\d{2}|\d{1,2}[./-]\d{1,2}[./-]\d{2,4})/i.exec(
      collapsed,
    );
  let examStartDateHint = examStartMatch ? examStartMatch[1].replace(/(\d)\s+(st|nd|rd|th)\b/gi, '$1$2').trim() : '';
  if (examStartDateHint) {
    // Also attach numeric DD.MM.YYYY equivalent hint when phrased like "14th December, 2026"
    const mText = /^(\d{1,2})\s*(?:st|nd|rd|th)?\s+([A-Za-z]+),?\s+(20\d{2})$/i.exec(examStartDateHint);
    if (mText) {
      const months: Record<string, string> = {
        january: '01', jan: '01',
        february: '02', feb: '02',
        march: '03', mar: '03',
        april: '04', apr: '04',
        may: '05',
        june: '06', jun: '06',
        july: '07', jul: '07',
        august: '08', aug: '08',
        september: '09', sep: '09', sept: '09',
        october: '10', oct: '10',
        november: '11', nov: '11',
        december: '12', dec: '12',
      };
      const mm = months[mText[2].toLowerCase()];
      if (mm) {
        examStartDateHint = `${mText[1].padStart(2, '0')}.${mm}.${mText[3]} (${examStartDateHint})`;
      }
    }
    snippets.push(findSnippet(lines, /commencement\s+of\s+Examinations/i));
  }

  return {
    notificationDateHint,
    lastDateNoFineHint,
    ddDateHint,
    specialMessengerHint,
    fineDateHints,
    examStartDateHint,
    snippets: snippets.filter(Boolean).slice(0, 6),
  };
}

export function parseNotificationText(
  text: string,
  meta: {
    fileName?: string;
    mimeType?: string;
    fileSize?: number;
    sha256?: string;
    usedOcr?: boolean;
    pageCount?: number;
  } = {},
): NotificationPdfParseResult {
  const cleanText = String(text || '').replace(/\r\n/g, '\n').trim();
  const lines = cleanText
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean);

  // Reference number
  let refVal = '';
  let refSnippet = '';
  const refLine = lines.find((l) => /\bNo\.?\s*ANUR|\bNo\.?\s*AKNU/i.test(l));
  if (refLine) {
    refSnippet = refLine;
    refVal = refLine
      .replace(/\s+Date\s*[:.].*$/i, '')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 80);
  }

  // Session label (e.g. "December - 2026" -> "Dec 2026")
  let sessionVal = '';
  let sessionSnippet = '';
  const sessMatch =
    /\b(January|February|March|April|May|June|July|August|September|October|November|December|Jan|Feb|Mar|Apr|Jun|Jul|Aug|Sep|Sept|Oct|Nov|Dec)\s*[-–]?\s*(20\d{2})\b/i.exec(
      cleanText,
    );
  if (sessMatch) {
    const shortMon = sessMatch[1].slice(0, 3);
    sessionVal = `${shortMon.charAt(0).toUpperCase()}${shortMon.slice(1).toLowerCase()} ${sessMatch[2]}`;
    sessionSnippet = findSnippet(lines, new RegExp(`${sessMatch[1]}\\s*[-–]?\\s*${sessMatch[2]}`, 'i'), sessMatch[0]);
  }

  const programmes = detectProgrammesFromText(cleanText, lines);
  const semesters = detectSemestersFromText(cleanText, lines);
  const universityFeeSchedule = detectUniversityFees(cleanText, lines);
  const lastChanceRules = detectLastChanceRules(cleanText, lines);
  const dateHints = detectDateHints(cleanText, lines);

  // Title from Sub: line or synthesized from detected programmes + semesters + session
  let titleVal = '';
  let titleSnippet = '';
  const collapsed = cleanText.replace(/\r?\n+/g, ' ').replace(/\s+/g, ' ');
  const subMatch = /Sub\s*:\s*([^*\n]{10,220}?)(?:\s*-?\s*Reg\.|\s*\*\*|$)/i.exec(collapsed);
  if (subMatch) {
    titleSnippet = subMatch[0].slice(0, 220);
    titleVal = subMatch[1]
      .replace(/^ANUR\s*[–-]\s*/i, 'AKNU ')
      .replace(/\s*[–-]\s*Examination\s+Schedule\s*&?\s*Fees?\s*Structure\s+for\s*/i, ' — ')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 180);
  }
  if (!titleVal && (programmes.value.length > 0 || semesters.value.length > 0)) {
    const semPart = semesters.value.length > 0 ? `Sem ${semesters.value.join(' & ')} ` : '';
    const progPart = programmes.value.length > 0 ? programmes.value.join(' / ') : 'Law';
    titleVal = `AKNU ${progPart} ${semPart}Examinations${sessionVal ? ` (${sessionVal})` : ''}`.slice(0, 180);
  }
  titleVal = stripBbaFromText(titleVal).slice(0, 180);

  return {
    fileName: meta.fileName || 'notification.pdf',
    mimeType: meta.mimeType || 'application/pdf',
    fileSize: meta.fileSize || 0,
    sha256: meta.sha256 || '',
    usedOcr: Boolean(meta.usedOcr),
    usedLlm: false,
    pageCount: meta.pageCount || 1,
    extractedText: cleanText,
    duplicateWarning: null,
    fields: {
      reference: {
        value: refVal,
        snippet: refSnippet,
        uncertain: !refVal,
      },
      title: {
        value: titleVal,
        snippet: titleSnippet,
        uncertain: !titleVal,
      },
      sessionLabel: {
        value: sessionVal,
        snippet: sessionSnippet,
        uncertain: !sessionVal,
      },
      programmes,
      semesters,
      universityFeeSchedule,
      lastChanceRules,
    },
    dateHints,
  };
}

export async function parseNotificationPdfBuffer(
  buffer: Buffer,
  fileName: string,
  mimeType = 'application/pdf',
  opts: { useLlm?: boolean } = {},
): Promise<NotificationPdfParseResult> {
  const extracted = await extractPdfTextWithOcrFallback(buffer, mimeType);
  const result = parseNotificationText(extracted.text, {
    fileName,
    mimeType,
    fileSize: buffer.length,
    sha256: extracted.sha256,
    usedOcr: extracted.usedOcr,
    pageCount: extracted.pageCount,
  });

  if (opts.useLlm !== false) {
    const f = result.fields;
    const needsFields = {
      reference: f.reference.uncertain,
      title: f.title.uncertain,
      sessionLabel: f.sessionLabel.uncertain,
      programmes: f.programmes.uncertain,
      semesters: f.semesters.uncertain,
      fees: f.universityFeeSchedule.uncertain,
      lastChance: false,
    };
    const llmPatch = await enhanceNotificationParseWithLocalLlm({
      extractedText: extracted.text,
      needsFields,
    });
    if (llmPatch.usedLlm) {
      result.usedLlm = true;
      if (f.reference.uncertain && llmPatch.reference) {
        f.reference.value = llmPatch.reference.slice(0, 80);
        f.reference.snippet = f.reference.snippet || '[Refined by local LLM]';
      }
      if (f.title.uncertain && llmPatch.title) {
        f.title.value = stripBbaFromText(llmPatch.title).slice(0, 180);
        f.title.snippet = f.title.snippet || '[Refined by local LLM]';
      }
      if (f.sessionLabel.uncertain && llmPatch.sessionLabel) {
        f.sessionLabel.value = llmPatch.sessionLabel.slice(0, 60);
        f.sessionLabel.snippet = f.sessionLabel.snippet || '[Refined by local LLM]';
      }
      if (f.programmes.uncertain && llmPatch.programmes && llmPatch.programmes.length > 0) {
        const cleanedProgs = llmPatch.programmes.filter((p) => p === 'LLB' || p === 'BALLB');
        if (cleanedProgs.length > 0) {
          f.programmes.value = cleanedProgs;
          f.programmes.snippet = f.programmes.snippet || '[Refined by local LLM]';
        }
      }
      if (f.semesters.uncertain && llmPatch.semesters && llmPatch.semesters.length > 0) {
        f.semesters.value = Array.from(new Set(llmPatch.semesters)).sort((a, b) => a - b);
        f.semesters.snippet = f.semesters.snippet || '[Refined by local LLM]';
      }
      if (f.universityFeeSchedule.uncertain) {
        const u = f.universityFeeSchedule.value;
        if (u.regularFee === null && llmPatch.regularFee !== null && llmPatch.regularFee !== undefined) {
          u.regularFee = llmPatch.regularFee;
        }
        if (
          u.backlogPerPaperFee === null &&
          llmPatch.backlogPerPaperFee !== null &&
          llmPatch.backlogPerPaperFee !== undefined
        ) {
          u.backlogPerPaperFee = llmPatch.backlogPerPaperFee;
        }
        if (u.backlogMaxFee === null && llmPatch.backlogMaxFee !== null && llmPatch.backlogMaxFee !== undefined) {
          u.backlogMaxFee = llmPatch.backlogMaxFee;
        }
        if (
          u.registrationFee === null &&
          llmPatch.registrationFee !== null &&
          llmPatch.registrationFee !== undefined
        ) {
          u.registrationFee = llmPatch.registrationFee;
        }
      }
    }
  }

  return result;
}
