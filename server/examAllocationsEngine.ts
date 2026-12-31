import type { CrossTypeSurplusSuggestion } from '../src/types/academic.ts';

export type AllocationFeeKind = 'Regular' | 'Supplementary';

export interface SolverComponentInput {
  registrationId: string;
  kind: AllocationFeeKind;
  semester: number;
  needPaise: number;
}

export interface SolverReceiptInput {
  examFeeId: string;
  receiptNo: string;
  receiptDate: string;
  createdAt: string;
  availablePaise: number;
  semesterHint: number | null;
}

export interface SolvedAllocationEntry {
  examFeeId: string;
  registrationId: string;
  kind: AllocationFeeKind;
  semester: number;
  allocatedPaise: number;
  allocatedAmount: number;
  needsConfirmation: boolean;
  confirmationReason: string;
  notes: string;
}

export interface SolveStudentKindResult {
  allocations: SolvedAllocationEntry[];
  needsConfirmation: boolean;
  confirmationReason: string;
  usedFallbackMismatch: boolean;
  hasTieWithoutHint: boolean;
  remainingReceiptPaise: Map<string, number>;
}

export function resolveReceiptAllocationKind(
  feeHead: unknown,
  feeType: unknown,
): AllocationFeeKind | 'Revaluation' {
  const fh = String(feeHead ?? '').trim().toLowerCase();
  if (fh === 'revaluation fee' || fh.includes('revaluation')) {
    return 'Revaluation';
  }
  if (fh === 'ug supply fee' || fh.includes('supply')) {
    return 'Supplementary';
  }
  if (fh === 'exam fee' || fh === 'ug exam fee') {
    return 'Regular';
  }
  const ft = String(feeType ?? '').trim().toLowerCase();
  if (ft === 'revaluation') {
    return 'Revaluation';
  }
  if (ft === 'supplementary') {
    return 'Supplementary';
  }
  return 'Regular';
}

export function toPaise(amount: number): number {
  const n = Number(amount);
  if (!Number.isFinite(n) || n <= 0) return 0;
  return Math.round(n * 100);
}

export function fromPaise(paise: number): number {
  return Number((paise / 100).toFixed(2));
}

function formatInrFromPaise(paise: number): string {
  const rupees = fromPaise(paise);
  return `₹${rupees.toLocaleString('en-IN', {
    minimumFractionDigits: rupees % 1 === 0 ? 0 : 2,
    maximumFractionDigits: 2,
  })}`;
}

interface CandidateSubset {
  comps: SolverComponentInput[];
  count: number;
  hintMatches: number;
  semestersKey: number[];
}

function pairReceiptsToTargets(params: {
  receipts: SolverReceiptInput[];
  targets: SolverComponentInput[];
  manualUnlinkedKeys: Set<string>;
}): Array<{ examFeeId: string; registrationId: string; kind: AllocationFeeKind; semester: number; paise: number }> | null {
  const receipts = params.receipts.map((r) => ({ ...r, rem: r.availablePaise }));
  const targets = params.targets.map((t) => ({ ...t, rem: t.needPaise }));
  const targetTotal = targets.reduce((s, t) => s + t.rem, 0);
  const pairs = new Map<
    string,
    { examFeeId: string; registrationId: string; kind: AllocationFeeKind; semester: number; paise: number }
  >();

  const addPair = (
    r: (typeof receipts)[number],
    t: (typeof targets)[number],
    paise: number,
  ) => {
    if (paise <= 0) return;
    r.rem -= paise;
    t.rem -= paise;
    const key = `${r.examFeeId}|${t.registrationId}`;
    const existing = pairs.get(key);
    if (existing) {
      existing.paise += paise;
    } else {
      pairs.set(key, {
        examFeeId: r.examFeeId,
        registrationId: t.registrationId,
        kind: t.kind,
        semester: t.semester,
        paise,
      });
    }
  };

  // Pass 1: 1-to-1 exact amount matches honoring semesterHint first, then lowest semester
  for (const r of receipts) {
    if (r.rem <= 0) continue;
    const hintedExact =
      r.semesterHint !== null
        ? targets.find(
            (t) =>
              t.rem === r.rem &&
              t.semester === r.semesterHint &&
              !params.manualUnlinkedKeys.has(`${r.examFeeId}|${t.registrationId}`),
          )
        : undefined;
    const anyExact =
      hintedExact ||
      targets.find(
        (t) =>
          t.rem === r.rem &&
          !params.manualUnlinkedKeys.has(`${r.examFeeId}|${t.registrationId}`),
      );
    if (anyExact) {
      addPair(r, anyExact, r.rem);
    }
  }

  // Pass 2: Remaining receipt balances FIFO -> hinted component first, then lowest semester first
  for (const r of receipts) {
    if (r.rem <= 0) continue;
    if (r.semesterHint !== null) {
      const hinted = targets.find(
        (t) =>
          t.rem > 0 &&
          t.semester === r.semesterHint &&
          !params.manualUnlinkedKeys.has(`${r.examFeeId}|${t.registrationId}`),
      );
      if (hinted) {
        addPair(r, hinted, Math.min(r.rem, hinted.rem));
      }
    }
    for (const t of targets) {
      if (r.rem <= 0) break;
      if (t.rem <= 0) continue;
      if (params.manualUnlinkedKeys.has(`${r.examFeeId}|${t.registrationId}`)) continue;
      addPair(r, t, Math.min(r.rem, t.rem));
    }
  }

  const assignedTotal = Array.from(pairs.values()).reduce((s, p) => s + p.paise, 0);
  if (assignedTotal !== targetTotal) {
    return null;
  }

  return Array.from(pairs.values());
}

/**
 * Pure exact-fit whole-component solver for ONE (studentId, notificationId, kind).
 * Rules A-D:
 * - Only operates within one kind (Regular or Supplementary).
 * - When eligible receipts can pay ALL active unpaid components, assigns all in full.
 * - Otherwise searches exact whole-component subsets summing to totalAvailPaise:
 *   fewest components first, then semester_hint match count DESC, then lowest semester ASC.
 *   Ties broken without a semester_hint flag needsConfirmation=true.
 * - When no exact subset sums to totalAvailPaise, falls back to oldest receipt first, lowest
 *   semester first, flagging needsConfirmation=true and building an explicit mismatch message.
 */
export function solveStudentKindAllocations(params: {
  components: SolverComponentInput[];
  receipts: SolverReceiptInput[];
  manualUnlinkedKeys?: Set<string>;
}): SolveStudentKindResult {
  const manualUnlinkedKeys = params.manualUnlinkedKeys ?? new Set<string>();
  const openComps = params.components
    .filter((c) => c.needPaise > 0)
    .slice()
    .sort((a, b) => a.semester - b.semester || a.registrationId.localeCompare(b.registrationId));

  const sortedReceipts = params.receipts
    .filter((r) => r.availablePaise > 0)
    .slice()
    .sort(
      (a, b) =>
        a.receiptDate.localeCompare(b.receiptDate) ||
        a.createdAt.localeCompare(b.createdAt) ||
        a.examFeeId.localeCompare(b.examFeeId),
    );

  const remainingReceiptPaise = new Map<string, number>();
  for (const r of sortedReceipts) {
    remainingReceiptPaise.set(r.examFeeId, r.availablePaise);
  }

  const eligibleReceipts = sortedReceipts.filter((r) =>
    openComps.some((c) => !manualUnlinkedKeys.has(`${r.examFeeId}|${c.registrationId}`)),
  );

  if (openComps.length === 0 || eligibleReceipts.length === 0) {
    return {
      allocations: [],
      needsConfirmation: false,
      confirmationReason: '',
      usedFallbackMismatch: false,
      hasTieWithoutHint: false,
      remainingReceiptPaise,
    };
  }

  const totalNeedPaise = openComps.reduce((s, c) => s + c.needPaise, 0);
  const totalAvailPaise = eligibleReceipts.reduce((s, r) => s + r.availablePaise, 0);
  const hintSemesters = new Set<number>(
    eligibleReceipts
      .map((r) => r.semesterHint)
      .filter((h): h is number => h !== null && Number.isInteger(h) && h > 0),
  );

  const toSolvedEntries = (
    pairs: Array<{
      examFeeId: string;
      registrationId: string;
      kind: AllocationFeeKind;
      semester: number;
      paise: number;
    }>,
    needsConfirmation: boolean,
    confirmationReason: string,
    noteSuffix: string,
  ): SolvedAllocationEntry[] => {
    for (const p of pairs) {
      remainingReceiptPaise.set(
        p.examFeeId,
        Math.max(0, (remainingReceiptPaise.get(p.examFeeId) || 0) - p.paise),
      );
    }
    return pairs.map((p) => ({
      examFeeId: p.examFeeId,
      registrationId: p.registrationId,
      kind: p.kind,
      semester: p.semester,
      allocatedPaise: p.paise,
      allocatedAmount: fromPaise(p.paise),
      needsConfirmation,
      confirmationReason,
      notes: noteSuffix
        ? `Auto-matched ${p.kind} Sem ${p.semester} (${noteSuffix})`
        : `Auto-matched ${p.kind} Sem ${p.semester}`,
    }));
  };

  // Case 1: Full or surplus payment covers ALL open components of this kind
  if (totalAvailPaise >= totalNeedPaise) {
    const fullPairs = pairReceiptsToTargets({
      receipts: eligibleReceipts,
      targets: openComps,
      manualUnlinkedKeys,
    });
    if (fullPairs) {
      return {
        allocations: toSolvedEntries(fullPairs, false, '', 'exact full coverage'),
        needsConfirmation: false,
        confirmationReason: '',
        usedFallbackMismatch: false,
        hasTieWithoutHint: false,
        remainingReceiptPaise,
      };
    }
  }

  // Case 2: Try exact whole-component subset sum (Rules B & C)
  const matchingSubsets: CandidateSubset[] = [];
  const subsetMaxComps = Math.min(openComps.length, 16);
  const searchComps = openComps.slice(0, subsetMaxComps);

  const dfs = (idx: number, sum: number, picked: SolverComponentInput[]) => {
    if (sum === totalAvailPaise && picked.length > 0) {
      const hintMatches = picked.filter((c) => hintSemesters.has(c.semester)).length;
      matchingSubsets.push({
        comps: [...picked],
        count: picked.length,
        hintMatches,
        semestersKey: picked.map((c) => c.semester),
      });
      return;
    }
    if (sum > totalAvailPaise || idx >= searchComps.length) return;
    picked.push(searchComps[idx]);
    dfs(idx + 1, sum + searchComps[idx].needPaise, picked);
    picked.pop();
    dfs(idx + 1, sum, picked);
  };
  dfs(0, 0, []);

  // Sort subsets: fewest components ASC, hintMatches DESC, lexicographically lowest semesters ASC
  matchingSubsets.sort((a, b) => {
    if (a.count !== b.count) return a.count - b.count;
    if (a.hintMatches !== b.hintMatches) return b.hintMatches - a.hintMatches;
    for (let i = 0; i < Math.min(a.semestersKey.length, b.semestersKey.length); i++) {
      if (a.semestersKey[i] !== b.semestersKey[i]) {
        return a.semestersKey[i] - b.semestersKey[i];
      }
    }
    return 0;
  });

  for (let i = 0; i < matchingSubsets.length; i++) {
    const cand = matchingSubsets[i];
    const pairs = pairReceiptsToTargets({
      receipts: eligibleReceipts,
      targets: cand.comps,
      manualUnlinkedKeys,
    });
    if (!pairs) continue;

    // Check if another feasible subset tied on (count, hintMatches) when no hint disambiguated them
    const peerTied = matchingSubsets.slice(i + 1).filter(
      (other) =>
        other.count === cand.count &&
        other.hintMatches === cand.hintMatches &&
        pairReceiptsToTargets({
          receipts: eligibleReceipts,
          targets: other.comps,
          manualUnlinkedKeys,
        }) !== null,
    );

    const hasTieWithoutHint = peerTied.length > 0 && cand.hintMatches === 0;
    const confirmationReason = hasTieWithoutHint
      ? `Multiple components match ${formatInrFromPaise(totalAvailPaise)} without a semester hint (${[
          cand,
          ...peerTied,
        ]
          .map((s) => s.comps.map((c) => `${c.kind} Sem ${c.semester}`).join(' + '))
          .join(' vs ')}) — confirm or change semester`
      : '';

    return {
      allocations: toSolvedEntries(
        pairs,
        hasTieWithoutHint,
        confirmationReason,
        hasTieWithoutHint ? 'tie without hint' : 'exact-fit subset',
      ),
      needsConfirmation: hasTieWithoutHint,
      confirmationReason,
      usedFallbackMismatch: false,
      hasTieWithoutHint,
      remainingReceiptPaise,
    };
  }

  // Case 3 (Rule D): No exact subset matches -> fallback FIFO oldest receipt first, lowest semester first
  const fifoReceipts = eligibleReceipts.map((r) => ({ ...r, rem: r.availablePaise }));
  const fifoTargets = openComps.map((t) => ({ ...t, rem: t.needPaise }));
  const fifoPairs = new Map<
    string,
    { examFeeId: string; registrationId: string; kind: AllocationFeeKind; semester: number; paise: number }
  >();

  for (const r of fifoReceipts) {
    if (r.rem <= 0) continue;
    for (const t of fifoTargets) {
      if (r.rem <= 0) break;
      if (t.rem <= 0) continue;
      if (manualUnlinkedKeys.has(`${r.examFeeId}|${t.registrationId}`)) continue;
      const take = Math.min(r.rem, t.rem);
      if (take <= 0) continue;
      r.rem -= take;
      t.rem -= take;
      const key = `${r.examFeeId}|${t.registrationId}`;
      const existing = fifoPairs.get(key);
      if (existing) existing.paise += take;
      else {
        fifoPairs.set(key, {
          examFeeId: r.examFeeId,
          registrationId: t.registrationId,
          kind: t.kind,
          semester: t.semester,
          paise: take,
        });
      }
    }
  }

  const receiptDesc = eligibleReceipts
    .map((r) => `${r.receiptNo || r.examFeeId} (${formatInrFromPaise(r.availablePaise)})`)
    .join(', ');
  const duesDesc = openComps
    .map((c) => `${c.kind} Sem ${c.semester} (${formatInrFromPaise(c.needPaise)})`)
    .join(', ');
  const mismatchReason = `Amount does not match any combination of dues (Receipts: ${receiptDesc} · Dues: ${duesDesc})`;

  return {
    allocations: toSolvedEntries(
      Array.from(fifoPairs.values()),
      true,
      mismatchReason,
      'fallback mismatch',
    ),
    needsConfirmation: fifoPairs.size > 0,
    confirmationReason: fifoPairs.size > 0 ? mismatchReason : '',
    usedFallbackMismatch: fifoPairs.size > 0,
    hasTieWithoutHint: false,
    remainingReceiptPaise,
  };
}

export function detectCrossTypeSurplusSuggestions(params: {
  unallocatedReceipts: Array<{
    examFeeId: string;
    receiptNo: string;
    kind: AllocationFeeKind;
    remainingPaise: number;
  }>;
  unpaidComponents: Array<{
    registrationId: string;
    kind: AllocationFeeKind;
    semester: number;
    remainingNeedPaise: number;
  }>;
}): CrossTypeSurplusSuggestion[] {
  const suggestions: CrossTypeSurplusSuggestion[] = [];
  const seenKeys = new Set<string>();

  for (const r of params.unallocatedReceipts) {
    if (r.remainingPaise <= 0) continue;
    const otherKind: AllocationFeeKind = r.kind === 'Regular' ? 'Supplementary' : 'Regular';
    const otherComps = params.unpaidComponents
      .filter((c) => c.kind === otherKind && c.remainingNeedPaise > 0)
      .sort((a, b) => a.semester - b.semester);
    if (otherComps.length === 0) continue;

    // Prioritize exact match on a single unpaid component of the other type
    const exactTarget = otherComps.find((c) => c.remainingNeedPaise === r.remainingPaise);
    if (exactTarget) {
      const key = `${r.examFeeId}|${exactTarget.registrationId}`;
      if (!seenKeys.has(key)) {
        seenKeys.add(key);
        const amt = fromPaise(r.remainingPaise);
        const due = fromPaise(exactTarget.remainingNeedPaise);
        suggestions.push({
          sourceFeeId: r.examFeeId,
          sourceReceiptNo: r.receiptNo,
          sourceKind: r.kind,
          surplusAmount: amt,
          targetRegistrationId: exactTarget.registrationId,
          targetKind: exactTarget.kind,
          targetSemester: exactTarget.semester,
          targetDue: due,
          message: `Extra ${formatInrFromPaise(r.remainingPaise)} equals ${exactTarget.kind} Sem ${exactTarget.semester} due - Apply?`,
        });
      }
      continue;
    }

    // Or if the leftover fits within a single unpaid component (or covers it cleanly when single target)
    if (otherComps.length === 1 && r.remainingPaise > 0) {
      const target = otherComps[0];
      const applyPaise = Math.min(r.remainingPaise, target.remainingNeedPaise);
      const key = `${r.examFeeId}|${target.registrationId}`;
      if (applyPaise > 0 && !seenKeys.has(key)) {
        seenKeys.add(key);
        suggestions.push({
          sourceFeeId: r.examFeeId,
          sourceReceiptNo: r.receiptNo,
          sourceKind: r.kind,
          surplusAmount: fromPaise(applyPaise),
          targetRegistrationId: target.registrationId,
          targetKind: target.kind,
          targetSemester: target.semester,
          targetDue: fromPaise(target.remainingNeedPaise),
          message: `Extra ${formatInrFromPaise(applyPaise)} can apply to ${target.kind} Sem ${target.semester} (due ${formatInrFromPaise(target.remainingNeedPaise)}) - Apply?`,
        });
      }
    }
  }

  return suggestions;
}
