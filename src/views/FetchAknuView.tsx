import React, { useMemo, useState } from 'react';
import { useRecords, type AknuLookupResponse } from '../context/RecordsContext';
import {
  AKNU_READMISSION_NOTES,
  AKNU_RULES,
  batchIntakeLabel,
  canonicalCohortKey,
  classifyAttemptMode,
  decodeRegNo,
  evaluateStudentDiscontinuation,
  releaseGroupLabel,
  totalSemestersForCourse,
  type AknuIncomingRow,
  type AttemptMode,
} from '../data/aknuCatalog';
import type { PaperResultRecord } from '../types/academic';

interface ReleaseCard {
  id: string;
  label: string;
  semester: number | null;
  title: string;
  date: string;
  session: string;
  items: {
    row: AknuIncomingRow;
    attemptMode: 'Regular' | 'Supplementary' | 'Revaluation';
    gradeCategory: 'pass' | 'fail' | 'inc' | 'nc';
    clearedLaterBy?: { grade: string; date: string };
  }[];
  passCount: number;
  failCount: number;
  clearedLaterCount: number;
  verdict: 'Pass' | 'Fail' | 'Cleared';
}

interface SubjectSummary {
  key: string;
  semester: number | null;
  order: number;
  name: string;
  cleared?: { mode: 'Regular' | 'Supplementary' | 'Revaluation'; exam: string; grade: string; date: string };
  attempts: { mode: 'Regular' | 'Supplementary' | 'Revaluation'; exam: string; grade: string; cat: string }[];
}

function classifyGrade(rawGrade: string): 'pass' | 'fail' | 'inc' | 'nc' {
  const g = rawGrade.trim().toUpperCase().replace(/\.+$/, '');
  if (g === 'NC') return 'nc';
  if (g === 'I') return 'inc';
  if (g === 'F' || g === 'FAIL' || g === 'AB' || g === 'ABS' || g === 'ABSENT') return 'fail';
  return 'pass';
}

function buildLookupView(rows: AknuIncomingRow[]): { cards: ReleaseCard[]; subjects: SubjectSummary[] } {
  const cardMap = new Map<string, ReleaseCard>();
  const subjectsMap = new Map<string, SubjectSummary>();
  const subjectOrder: string[] = [];

  for (const r of rows) {
    const label = releaseGroupLabel(r);
    const cardKey = `${r.date || ''}|${r.semester ?? ''}|${r.title || ''}|${label}`;
    let card = cardMap.get(cardKey);
    if (!card) {
      card = {
        id: `aknu-card-${cardMap.size}`,
        label,
        semester: r.semester,
        title: r.title,
        date: r.date,
        session: r.session,
        items: [],
        passCount: 0,
        failCount: 0,
        clearedLaterCount: 0,
        verdict: 'Pass',
      };
      cardMap.set(cardKey, card);
    }

    const subjKey = `${r.semester ?? ''}|${r.subjectName.toLowerCase().trim() || `order:${r.order ?? ''}`}`;
    let subj = subjectsMap.get(subjKey);
    if (!subj) {
      subj = {
        key: subjKey,
        semester: r.semester,
        order: r.order ?? 999,
        name: r.subjectName || `Paper ${r.order ?? ''}`,
        attempts: [],
      };
      subjectsMap.set(subjKey, subj);
      subjectOrder.push(subjKey);
    }

    const prevNonRvTries = subj.attempts.filter((a) => a.mode !== 'Revaluation').length;
    const mode: AttemptMode = classifyAttemptMode(r, prevNonRvTries);

    const cat = classifyGrade(r.grade);
    subj.attempts.push({ mode, exam: r.session || '', grade: r.grade, cat });
    if (cat === 'pass' && !subj.cleared) {
      subj.cleared = { mode, exam: r.session || '', grade: r.grade, date: r.date || '' };
    }

    card.items.push({ row: r, attemptMode: mode, gradeCategory: cat });
  }

  const cards = Array.from(cardMap.values());
  for (const c of cards) {
    for (const item of c.items) {
      if (item.gradeCategory === 'pass') {
        c.passCount++;
      } else if (item.gradeCategory === 'fail') {
        c.failCount++;
        const subjKey = `${item.row.semester ?? ''}|${item.row.subjectName.toLowerCase().trim() || `order:${item.row.order ?? ''}`}`;
        const subj = subjectsMap.get(subjKey);
        if (subj?.cleared) {
          item.clearedLaterBy = { grade: subj.cleared.grade, date: subj.cleared.date || subj.cleared.exam };
          c.clearedLaterCount++;
        }
      }
    }
    const unresolvedFails = c.failCount - c.clearedLaterCount;
    if (unresolvedFails > 0) c.verdict = 'Fail';
    else if (c.failCount > 0 && unresolvedFails === 0) c.verdict = 'Cleared';
    else c.verdict = 'Pass';
  }

  const subjects = subjectOrder
    .map((k) => subjectsMap.get(k)!)
    .sort((a, b) => {
      const sa = a.semester ?? 99;
      const sb = b.semester ?? 99;
      if (sa !== sb) return sa - sb;
      return a.order - b.order;
    });

  return { cards, subjects };
}

function downloadLookupCsv(regNo: string, cards: ReleaseCard[]) {
  const headers = ['Group', 'Semester', 'Attempt', 'Exam', 'Order', 'Subject', 'Grade', 'Date'];
  const csvRows: string[] = [headers.join(',')];
  const escCsv = (val: string | number | null | undefined) => {
    const s = String(val ?? '');
    return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  for (const c of cards) {
    for (const item of c.items) {
      csvRows.push(
        [
          escCsv(c.label),
          escCsv(c.semester ?? ''),
          escCsv(item.attemptMode),
          escCsv(item.row.session || c.session),
          escCsv(item.row.order ?? ''),
          escCsv(item.row.subjectName),
          escCsv(item.row.grade),
          escCsv(item.row.date || c.date),
        ].join(','),
      );
    }
  }
  const blob = new Blob([`\ufeff${csvRows.join('\n')}`], { type: 'text/csv;charset=utf-8' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = `${regNo}-results.csv`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1500);
}

export const FetchAknuView: React.FC = () => {
  const {
    activeStudents,
    cohortProgressMap,
    syncLogs,
    aknuJob,
    runSelectedAknuSync,
    cancelAknuSync,
    lookupAknuLive,
    saveAknuLookupToRecords,
    navigate,
    showToast,
    hasPermission,
  } = useRecords();
  const canAknuSync = hasPermission('canAknuSync');
  const canExport = hasPermission('canExport');

  // Multi-batch + selective supplementary student sync state
  const [courseFilter, setCourseFilter] = useState('All courses');
  const [selectedRegNos, setSelectedRegNos] = useState<Set<string>>(() => new Set());
  const [regularBatches, setRegularBatches] = useState<Set<string>>(() => new Set());
  const [rosterBatchFilter, setRosterBatchFilter] = useState('All batches');
  const [onlyArrearsStudents, setOnlyArrearsStudents] = useState(false);
  const [studentSearch, setStudentSearch] = useState('');
  const [extraRegNosText, setExtraRegNosText] = useState('');
  const [expectedSemester, setExpectedSemester] = useState<number>(0);
  const [syncing, setSyncing] = useState(false);

  // Single-student live portal lookup state
  const [regInput, setRegInput] = useState('');
  const [lookupBusy, setLookupBusy] = useState<'idle' | 'latest' | 'all' | 'save'>('idle');
  const [lookupError, setLookupError] = useState<string | null>(null);
  const [lookupReg, setLookupReg] = useState('');
  const [lookupMode, setLookupMode] = useState<'latest' | 'all'>('latest');
  const [lookupData, setLookupData] = useState<AknuLookupResponse | null>(null);
  const [singleRegularCheck, setSingleRegularCheck] = useState(true);

  const courseStudents = useMemo(
    () =>
      activeStudents.filter((s) => {
        if (courseFilter !== 'All courses' && s.course !== courseFilter) return false;
        return true;
      }),
    [activeStudents, courseFilter],
  );

  const batchGroups = useMemo(() => {
    const map = new Map<string, typeof courseStudents>();
    for (const s of courseStudents) {
      const list = map.get(s.batch) || [];
      list.push(s);
      map.set(s.batch, list);
    }
    const batches = Array.from(map.keys()).sort((a, b) => b.localeCompare(a));
    return batches.map((b) => {
      const list = map.get(b) || [];
      const selectedCount = list.filter((s) => selectedRegNos.has(s.regNo)).length;
      const arrearsList = list.filter((s) => s.arrearsCount > 0 || s.status === 'Arrears');
      const discCount = list.filter((s) => s.status === 'Discontinued').length;
      const intake = batchIntakeLabel(b);
      return {
        batch: b,
        intakeLabel: intake !== b ? `${intake} intake` : '',
        students: list,
        selectedCount,
        arrearsCount: arrearsList.length,
        discCount,
      };
    });
  }, [courseStudents, selectedRegNos]);

  const checklistStudents = useMemo(() => {
    const q = studentSearch.trim().toLowerCase();
    return courseStudents.filter((s) => {
      if (rosterBatchFilter !== 'All batches' && s.batch !== rosterBatchFilter) return false;
      if (onlyArrearsStudents && s.arrearsCount === 0 && s.status !== 'Arrears') return false;
      if (q && !s.fullName.toLowerCase().includes(q) && !s.regNo.toLowerCase().includes(q)) return false;
      return true;
    });
  }, [courseStudents, onlyArrearsStudents, rosterBatchFilter, studentSearch]);

  const extraRegs = useMemo(() => {
    return Array.from(
      new Set(
        extraRegNosText
          .split(/[\s,;]+/)
          .map((x) => x.trim())
          .filter((x) => /^\d{8,14}$/.test(x)),
      ),
    );
  }, [extraRegNosText]);

  const combinedRegNos = useMemo(() => {
    const set = new Set<string>(selectedRegNos);
    for (const r of extraRegs) set.add(r);
    return Array.from(set);
  }, [extraRegs, selectedRegNos]);

  const regularRegNos = useMemo(() => {
    const regs: string[] = [];
    for (const s of activeStudents) {
      if (selectedRegNos.has(s.regNo) && regularBatches.has(s.batch)) {
        regs.push(s.regNo);
      }
    }
    return regs;
  }, [activeStudents, regularBatches, selectedRegNos]);

  const toggleWholeBatch = (batchName: string) => {
    const group = batchGroups.find((g) => g.batch === batchName);
    if (!group) return;
    const allSelected = group.selectedCount === group.students.length && group.students.length > 0;
    setSelectedRegNos((prev) => {
      const next = new Set(prev);
      for (const s of group.students) {
        if (allSelected) next.delete(s.regNo);
        else next.add(s.regNo);
      }
      return next;
    });
    setRegularBatches((prev) => {
      const next = new Set(prev);
      if (allSelected) next.delete(batchName);
      else next.add(batchName);
      return next;
    });
  };

  const selectArrearsInBatch = (batchName: string) => {
    const group = batchGroups.find((g) => g.batch === batchName);
    if (!group) return;
    const arrearsRegs = group.students
      .filter((s) => s.arrearsCount > 0 || s.status === 'Arrears')
      .map((s) => s.regNo);
    if (arrearsRegs.length === 0) {
      showToast(`No arrears/supplementary students found in batch ${batchName}`);
      return;
    }
    setSelectedRegNos((prev) => {
      const next = new Set(prev);
      for (const r of arrearsRegs) next.add(r);
      return next;
    });
    // Supplementary / backlog checks should NOT mark missing regular semesters as Discontinued
    setRegularBatches((prev) => {
      const next = new Set(prev);
      next.delete(batchName);
      return next;
    });
    setRosterBatchFilter(batchName);
    setOnlyArrearsStudents(true);
    showToast(`Added ${arrearsRegs.length} supplementary/arrears student(s) from ${batchName}`);
  };

  const toggleRegularBatchFlag = (batchName: string) => {
    setRegularBatches((prev) => {
      const next = new Set(prev);
      if (next.has(batchName)) next.delete(batchName);
      else next.add(batchName);
      return next;
    });
  };

  const toggleSingleReg = (regNo: string) => {
    setSelectedRegNos((prev) => {
      const next = new Set(prev);
      if (next.has(regNo)) next.delete(regNo);
      else next.add(regNo);
      return next;
    });
  };

  const checkVisibleStudents = () => {
    setSelectedRegNos((prev) => {
      const next = new Set(prev);
      for (const s of checklistStudents) next.add(s.regNo);
      return next;
    });
  };

  const clearAllSelected = () => {
    setSelectedRegNos(new Set());
    setExtraRegNosText('');
  };

  const handleSelectedSync = async () => {
    if (combinedRegNos.length === 0) {
      showToast('Check at least one batch or student register number to fetch from AKNU.');
      return;
    }
    const invalidCount = combinedRegNos.filter((r) => !/^\d{8,14}$/.test(r)).length;
    if (invalidCount === combinedRegNos.length) {
      showToast('Selected baseline records do not use 8–14 digit AKNU register numbers.');
      return;
    }
    setSyncing(true);
    try {
      const activeBatchNames = batchGroups
        .filter((g) => g.selectedCount > 0)
        .map((g) => g.batch);
      const labelBatch =
        activeBatchNames.length > 0
          ? activeBatchNames.join(' + ')
          : extraRegs.length > 0
            ? 'Custom register numbers'
            : 'Selected roster';
      await runSelectedAknuSync({
        regNos: combinedRegNos,
        regularRegNos,
        expectedSemester: expectedSemester > 0 ? expectedSemester : undefined,
        labelCourse: courseFilter,
        labelBatch,
      });
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Unable to start AKNU batch fetch.');
    } finally {
      setSyncing(false);
    }
  };

  const handleLookupLatest = async (e?: React.FormEvent) => {
    if (e) e.preventDefault();
    const clean = regInput.replace(/\s+/g, '');
    if (!/^\d{8,14}$/.test(clean)) {
      setLookupError('Enter a valid registration number (8 to 14 digits only).');
      return;
    }
    setLookupError(null);
    setLookupBusy('latest');
    try {
      const res = await lookupAknuLive(clean, false);
      setLookupReg(clean);
      setLookupMode('latest');
      setLookupData(res);
    } catch (err) {
      setLookupError(err instanceof Error ? err.message : 'Could not fetch from AKNU portal.');
      setLookupData(null);
    } finally {
      setLookupBusy('idle');
    }
  };

  const handleShowAll = async () => {
    if (!lookupReg) return;
    setLookupError(null);
    setLookupBusy('all');
    try {
      const res = await lookupAknuLive(lookupReg, true);
      setLookupMode('all');
      setLookupData(res);
    } catch (err) {
      setLookupError(err instanceof Error ? err.message : 'Could not load previous semesters.');
    } finally {
      setLookupBusy('idle');
    }
  };

  const handleSaveToRecords = async () => {
    if (!lookupReg || !lookupData) return;
    setLookupBusy('save');
    try {
      const saved = await saveAknuLookupToRecords(lookupReg, lookupData.parsed, {
        isRegularBatchCheck: singleRegularCheck,
      });
      navigate('student-details', { studentId: saved.studentId });
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Could not save lookup to student records.');
    } finally {
      setLookupBusy('idle');
    }
  };

  const decodedLive = useMemo(
    () => (lookupReg ? decodeRegNo(lookupReg) : decodeRegNo(regInput.replace(/\s+/g, ''))),
    [lookupReg, regInput],
  );

  const { cards: releaseCards, subjects: subjectSummaries } = useMemo(() => {
    if (!lookupData?.parsed?.rows?.length) return { cards: [] as ReleaseCard[], subjects: [] as SubjectSummary[] };
    return buildLookupView(lookupData.parsed.rows);
  }, [lookupData]);

  const liveRule9Eval = useMemo(() => {
    if (!lookupData) return null;
    const mappedPapers: PaperResultRecord[] = (lookupData.parsed.rows || [])
      .filter((r) => r.semester && r.semester >= 1)
      .map((r, idx) => {
        const cat = classifyGrade(r.grade);
        const up = r.grade.trim().toUpperCase();
        const isAb = up === 'AB' || up === 'ABS' || up === 'ABSENT';
        return {
          id: `live-${idx}`,
          studentId: lookupReg,
          regNo: lookupReg,
          studentName: lookupData.parsed.name || '',
          course: decodedLive.courseDisplay || 'LL.B. (3-Year)',
          semester: r.semester || 1,
          session: r.session || '',
          paperCode: `P${r.order || idx + 1}`,
          subject: r.subjectName,
          internalMarks: 0,
          externalMarks: 0,
          totalMarks: 0,
          credits: r.credits || 6,
          grade: r.grade,
          status: isAb ? 'AB' : cat === 'pass' ? 'Pass' : 'Fail',
          clearedThrough: cat === 'pass' ? 'Regular' : 'Not cleared',
          clearedDate: r.date || '',
          attempts: 1,
        };
      });
    const existingStu = activeStudents.find((s) => s.regNo === lookupReg);
    const liveCourse = existingStu?.course || decodedLive.courseDisplay || 'LL.B. (3-Year)';
    const liveBatch = existingStu?.batch || decodedLive.batchLabel || '';
    const cohort = cohortProgressMap.get(canonicalCohortKey(liveCourse, liveBatch, lookupReg));
    return evaluateStudentDiscontinuation(mappedPapers, {
      isRegularBatchCheck: singleRegularCheck,
      fetchNotFound: (lookupData.parsed.rows || []).length === 0,
      cohortCompletedSemester: cohort?.completedSemester,
      cohortPublishedSemesters: cohort?.publishedSemesters,
      batchLabel: liveBatch,
      totalSemesters: existingStu?.totalSemesters || totalSemestersForCourse(liveCourse),
      readmittedSemester: existingStu?.readmittedSemester || 0,
      allowZeroPaperCohortCheck: singleRegularCheck,
    });
  }, [activeStudents, cohortProgressMap, decodedLive.batchLabel, decodedLive.courseDisplay, lookupData, lookupReg, singleRegularCheck]);

  const clearedSubjectsCount = useMemo(
    () => subjectSummaries.filter((s) => Boolean(s.cleared)).length,
    [subjectSummaries],
  );

  const jobPct = aknuJob && aknuJob.total > 0 ? Math.min(100, Math.round((aknuJob.done / aknuJob.total) * 100)) : 0;

  return (
    <div className="flex flex-col gap-gutter-md">
      <header className="pb-gutter-sm border-b border-light-outline-variant">
        <h1 className="font-headline text-headline-lg text-light-on-surface text-balance">Fetch from AKNU</h1>
        <p className="font-body text-body-md text-light-on-surface-variant text-pretty max-w-prose">
          Look up any student directly from the Adikavi Nannaya University portal, or combine whole regular batches and selective supplementary/arrears students in a single fetch queue with automatic AKNU Rule 3 &amp; Rule 9 discontinuation checks.
        </p>
      </header>

      {/* Live Single-Student AKNU Portal Lookup */}
      <section
        aria-label="Live AKNU portal lookup"
        className="bg-light-surface-container-lowest border border-light-outline-variant rounded p-gutter-md flex flex-col gap-gutter-md"
      >
        <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-gutter-xs">
          <div>
            <h2 className="font-title text-title-md text-light-on-surface">Live single-student lookup</h2>
            <p className="font-body text-body-md text-light-on-surface-variant">
              Enter an 8–14 digit registration number (e.g. <span className="font-mono">249029700001</span>) to inspect live Regular, Backlog, Revaluation, and Rule 9 promotion status.
            </p>
          </div>
          {decodedLive.summary && (
            <span className="font-mono text-mono-md text-light-primary bg-light-surface-container-low border border-light-outline-variant px-2.5 py-1 rounded-xs">
              {decodedLive.summary}
            </span>
          )}
        </div>

        <form onSubmit={handleLookupLatest} className="flex flex-col sm:flex-row gap-gutter-sm">
          <input
            type="text"
            inputMode="numeric"
            value={regInput}
            onChange={(e) => setRegInput(e.target.value)}
            placeholder="Registration number (e.g. 249029700001)"
            aria-label="AKNU Registration number"
            className="flex-1 px-3 py-2 rounded-sm bg-light-surface-container-lowest border border-light-outline-variant font-mono text-mono-md text-light-on-surface focus:border-light-primary"
          />
          <button
            type="submit"
            disabled={lookupBusy !== 'idle'}
            className="inline-flex items-center justify-center gap-gutter-xs px-4 py-2 rounded-sm bg-light-primary text-light-on-primary hover:bg-light-primary-container font-label text-label-lg cursor-pointer disabled:opacity-60"
          >
            <span className="material-symbols-outlined text-[18px]" aria-hidden="true">
              search
            </span>
            <span>{lookupBusy === 'latest' ? 'Fetching...' : 'Search latest'}</span>
          </button>
        </form>

        {lookupError && (
          <div
            role="alert"
            className="px-3 py-2 rounded-sm bg-light-error-container border border-light-error text-light-on-error-container font-body text-body-md"
          >
            {lookupError}
          </div>
        )}

        {lookupData && (
          <div className="flex flex-col gap-gutter-md pt-gutter-sm border-t border-light-outline-variant">
            {/* Student Header & Action Bar */}
            <div className="flex flex-col md:flex-row md:items-center md:justify-between gap-gutter-sm bg-light-surface-container-low border border-light-outline-variant rounded-sm p-gutter-md">
              <div>
                <div className="font-title text-title-md text-light-on-surface">
                  {lookupData.parsed.name || `Student ${lookupReg}`}
                </div>
                <div className="font-mono text-mono-md text-light-on-surface-variant tabular-nums">
                  {lookupReg}
                  {decodedLive.courseDisplay ? ` · ${decodedLive.courseDisplay}` : ''}
                  {decodedLive.batchLabel ? ` · Batch ${decodedLive.batchLabel}` : ''}
                </div>
                {lookupData.parsed.note && (
                  <p className="font-body text-body-md text-light-on-surface-variant mt-1">{lookupData.parsed.note}</p>
                )}
                {lookupData.extraError && (
                  <p className="font-body text-body-md text-warning mt-1">
                    Previous-results endpoint note: {lookupData.extraError}
                  </p>
                )}
              </div>

              <div className="flex flex-wrap items-center gap-gutter-xs">
                {canAknuSync && (
                  <label className="inline-flex items-center gap-1.5 mr-2 font-body text-body-md text-light-on-surface-variant cursor-pointer">
                    <input
                      type="checkbox"
                      checked={singleRegularCheck}
                      onChange={(e) => setSingleRegularCheck(e.target.checked)}
                      className="w-4 h-4 accent-light-primary"
                    />
                    <span>Regular batch check</span>
                  </label>
                )}
                <button
                  type="button"
                  onClick={handleShowAll}
                  disabled={lookupBusy !== 'idle'}
                  className="inline-flex items-center gap-gutter-xs px-3 py-1.5 rounded-sm bg-light-primary text-light-on-primary hover:bg-light-primary-container font-label text-label-md cursor-pointer disabled:opacity-60"
                >
                  <span className="material-symbols-outlined text-[16px]" aria-hidden="true">
                    history
                  </span>
                  <span>
                    {lookupBusy === 'all'
                      ? 'Loading all...'
                      : lookupMode === 'all'
                        ? 'Refresh all results'
                        : 'Show all results'}
                  </span>
                </button>
                {canAknuSync && (
                  <button
                    type="button"
                    onClick={handleSaveToRecords}
                    disabled={lookupBusy !== 'idle' || (lookupData.parsed.rows.length === 0 && !singleRegularCheck)}
                    className="inline-flex items-center gap-gutter-xs px-3 py-1.5 rounded-sm bg-success text-on-success font-label text-label-md cursor-pointer disabled:opacity-50"
                  >
                    <span className="material-symbols-outlined text-[16px]" aria-hidden="true">
                      save
                    </span>
                    <span>{lookupBusy === 'save' ? 'Saving...' : 'Save to student records'}</span>
                  </button>
                )}
                {releaseCards.length > 0 && (
                  <>
                    {canExport && (
                      <button
                        type="button"
                        onClick={() => downloadLookupCsv(lookupReg, releaseCards)}
                        className="inline-flex items-center gap-gutter-xs px-3 py-1.5 rounded-sm bg-light-surface-container-lowest border border-light-outline-variant text-light-on-surface hover:bg-light-surface-container font-label text-label-md cursor-pointer"
                      >
                        <span className="material-symbols-outlined text-[16px]" aria-hidden="true">
                          download
                        </span>
                        <span>CSV</span>
                      </button>
                    )}
                    <button
                      type="button"
                      onClick={() => window.print()}
                      className="inline-flex items-center gap-gutter-xs px-3 py-1.5 rounded-sm bg-light-surface-container-lowest border border-light-outline-variant text-light-on-surface hover:bg-light-surface-container font-label text-label-md cursor-pointer"
                    >
                      <span className="material-symbols-outlined text-[16px]" aria-hidden="true">
                        print
                      </span>
                      <span>Print</span>
                    </button>
                  </>
                )}
              </div>
            </div>

            {liveRule9Eval && (
              <div
                className={`px-3 py-2 rounded-sm border font-body text-body-md ${
                  liveRule9Eval.discontinued
                    ? 'bg-light-error-container border-light-error/30 text-light-on-error-container'
                    : 'bg-success-container border-success/30 text-on-success-container'
                }`}
              >
                {liveRule9Eval.discontinued
                  ? `Discontinuation alert (AKNU Rule 3): ${liveRule9Eval.reason}`
                  : `Rule 9 Promotion Eligible (6 June 2023 Clarification): Attended at least one paper in Sem ${liveRule9Eval.rule9EligibleSemesters.join(', ')}.`}
              </div>
            )}

            {releaseCards.length === 0 ? (
              <p className="font-body text-body-md text-light-error">
                No paper grades were returned for {lookupReg}.
                {singleRegularCheck
                  ? ' You can still click "Save to student records" above to flag this regular-batch student as Discontinued.'
                  : ''}
              </p>
            ) : (
              <>
                {subjectSummaries.length > 0 && lookupMode === 'all' && (
                  <details open className="border border-light-outline-variant rounded-sm bg-light-surface-container-lowest">
                    <summary className="px-4 py-2.5 bg-light-surface-container-low border-b border-light-outline-variant font-title text-title-md text-light-on-surface cursor-pointer">
                      Subject-wise status — {clearedSubjectsCount} of {subjectSummaries.length} cleared
                      {clearedSubjectsCount < subjectSummaries.length
                        ? `, ${subjectSummaries.length - clearedSubjectsCount} pending`
                        : ''}
                    </summary>
                    <div className="px-4 py-2 font-body text-body-md text-light-on-surface-variant border-b border-light-outline-variant">
                      Regular = first attempt, Supplementary = later attempt, Revaluation = RV release (worked out oldest first).
                    </div>
                    <div className="overflow-x-auto">
                      <table className="w-full border-collapse text-left">
                        <thead>
                          <tr className="border-b border-light-outline-variant bg-light-surface-container-lowest">
                            <th className="px-3 py-2 font-label text-label-md text-light-on-surface-variant uppercase">Sem</th>
                            <th className="px-3 py-2 font-label text-label-md text-light-on-surface-variant uppercase">Subject</th>
                            <th className="px-3 py-2 font-label text-label-md text-light-on-surface-variant uppercase">Cleared in</th>
                            <th className="px-3 py-2 font-label text-label-md text-light-on-surface-variant uppercase">Attempts</th>
                          </tr>
                        </thead>
                        <tbody className="divide-y divide-light-outline-variant">
                          {subjectSummaries.map((s) => (
                            <tr key={s.key} className={s.cleared ? '' : 'bg-light-error-container/40'}>
                              <td className="px-3 py-2 font-mono text-mono-md text-light-on-surface-variant tabular-nums">
                                {s.semester ?? '—'}
                              </td>
                              <td className="px-3 py-2 font-body text-body-md text-light-on-surface">{s.name}</td>
                              <td
                                className={`px-3 py-2 font-label text-label-md whitespace-nowrap ${
                                  s.cleared ? 'text-success' : 'text-light-error'
                                }`}
                              >
                                {s.cleared
                                  ? `${s.cleared.mode}${s.cleared.exam ? ` (${s.cleared.exam})` : ''} · ${s.cleared.grade}`
                                  : 'Not cleared yet'}
                              </td>
                              <td className="px-3 py-2 font-mono text-mono-md text-light-on-surface-variant">
                                {s.attempts
                                  .map(
                                    (a) =>
                                      `${a.grade} (${a.mode === 'Regular' ? 'Reg' : a.mode === 'Supplementary' ? 'Supp' : 'RV'}${a.exam ? ` ${a.exam}` : ''})`,
                                  )
                                  .join(' -> ')}
                              </td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  </details>
                )}

                {releaseCards.length > 1 && (
                  <div className="flex flex-wrap items-center gap-gutter-xs">
                    <span className="font-label text-label-md text-light-on-surface-variant py-1">
                      In order of release:
                    </span>
                    {releaseCards.map((c) => (
                      <a
                        key={c.id}
                        href={`#${c.id}`}
                        className={`px-2.5 py-1 rounded-xs font-label text-label-md hover:opacity-85 ${
                          c.verdict === 'Fail'
                            ? 'bg-light-error-container text-light-on-error-container'
                            : c.verdict === 'Cleared'
                              ? 'bg-light-secondary-container text-light-on-secondary-container'
                              : 'bg-success-container text-on-success-container'
                        }`}
                      >
                        {c.label} S{c.semester ?? '?'} · {c.date || c.session || 'AKNU'} · {c.verdict}
                      </a>
                    ))}
                  </div>
                )}

                <div className="flex flex-col gap-gutter-md">
                  {releaseCards.map((card) => (
                    <section
                      key={card.id}
                      id={card.id}
                      className="border border-light-outline-variant rounded-sm overflow-hidden scroll-mt-4"
                    >
                      <div className="px-4 py-2.5 bg-light-surface-container-low border-b border-light-outline-variant flex flex-wrap items-center justify-between gap-gutter-sm">
                        <div>
                          <div className="font-title text-title-md text-light-on-surface">
                            {card.label}
                            {card.semester ? ` — Semester ${card.semester}` : ''}
                          </div>
                          <div className="font-body text-body-md text-light-on-surface-variant">
                            {[card.date, card.title || card.session].filter(Boolean).join(' · ')} ·{' '}
                            <span className="tabular-nums">{card.items.length} paper(s)</span>
                            {card.clearedLaterCount > 0 ? ` (${card.clearedLaterCount} cleared later)` : ''}
                          </div>
                        </div>
                        <span
                          className={`inline-flex items-center px-2.5 py-0.5 rounded-xs font-label text-label-md ${
                            card.verdict === 'Fail'
                              ? 'bg-light-error-container text-light-on-error-container'
                              : card.verdict === 'Cleared'
                                ? 'bg-light-secondary-container text-light-on-secondary-container'
                                : 'bg-success-container text-on-success-container'
                          }`}
                        >
                          {card.verdict}
                        </span>
                      </div>
                      <div className="overflow-x-auto">
                        <table className="w-full border-collapse text-left">
                          <thead>
                            <tr className="border-b border-light-outline-variant bg-light-surface-container-lowest">
                              <th className="px-3 py-2 font-label text-label-md text-light-on-surface-variant uppercase">#</th>
                              <th className="px-3 py-2 font-label text-label-md text-light-on-surface-variant uppercase">Subject</th>
                              <th className="px-3 py-2 font-label text-label-md text-light-on-surface-variant uppercase">Grade</th>
                              <th className="px-3 py-2 font-label text-label-md text-light-on-surface-variant uppercase">Attempt</th>
                            </tr>
                          </thead>
                          <tbody className="divide-y divide-light-outline-variant">
                            {card.items.map((item, idx) => (
                              <tr
                                key={`${card.id}-${idx}`}
                                className={
                                  item.gradeCategory === 'fail'
                                    ? item.clearedLaterBy
                                      ? 'bg-light-secondary-container/30'
                                      : 'bg-light-error-container/35'
                                    : ''
                                }
                              >
                                <td className="px-3 py-2 font-mono text-mono-md text-light-on-surface-variant tabular-nums">
                                  {item.row.order ?? idx + 1}
                                </td>
                                <td className="px-3 py-2 font-body text-body-md text-light-on-surface">
                                  {item.row.subjectName}
                                  {item.clearedLaterBy && (
                                    <span className="ml-2 font-label text-label-md text-light-secondary">
                                      (Cleared later: {item.clearedLaterBy.grade}
                                      {item.clearedLaterBy.date ? ` on ${item.clearedLaterBy.date}` : ''})
                                    </span>
                                  )}
                                </td>
                                <td
                                  className={`px-3 py-2 font-mono text-mono-md tabular-nums ${
                                    item.gradeCategory === 'fail' ? 'text-light-error font-semibold' : 'text-success font-semibold'
                                  }`}
                                >
                                  {item.row.grade}
                                </td>
                                <td className="px-3 py-2 font-body text-body-md text-light-on-surface-variant">
                                  {item.attemptMode}
                                  {item.row.session ? ` · ${item.row.session}` : ''}
                                </td>
                              </tr>
                            ))}
                          </tbody>
                        </table>
                      </div>
                    </section>
                  ))}
                </div>

                <details className="border border-light-outline-variant rounded-sm bg-light-surface-container-low">
                  <summary className="px-3 py-2 font-label text-label-md text-light-on-surface-variant cursor-pointer">
                    Raw AKNU API JSON response
                  </summary>
                  <pre className="p-3 overflow-auto max-h-72 font-mono text-mono-md text-light-on-surface bg-light-surface-container-lowest border-t border-light-outline-variant">
                    {JSON.stringify(
                      lookupMode === 'all' ? { latest: lookupData.latest, extra: lookupData.extra } : lookupData.latest,
                      null,
                      2,
                    )}
                  </pre>
                </details>
              </>
            )}
          </div>
        )}
      </section>

      {/* Multi-Batch & Selective Supplementary Sync Card */}
      {!canAknuSync ? (
        <section
          aria-label="AKNU sync access notice"
          className="bg-light-surface-container-lowest border border-light-outline-variant rounded p-gutter-md flex items-start gap-gutter-sm"
        >
          <span className="material-symbols-outlined text-light-on-surface-variant text-[22px] shrink-0" aria-hidden="true">
            lock
          </span>
          <div>
            <h2 className="font-title text-title-md text-light-on-surface">
              Batch AKNU sync &amp; saving records restricted
            </h2>
            <p className="font-body text-body-md text-light-on-surface-variant">
              You can use live single-student lookup above to inspect results. To save AKNU results or run multi-batch syncs, ask the Super Admin to enable AKNU Sync access for your account.
            </p>
          </div>
        </section>
      ) : (
      <section
        aria-label="Multi-batch and supplementary AKNU fetch"
        className="bg-light-surface-container-lowest border border-light-outline-variant rounded p-gutter-md flex flex-col gap-gutter-md"
      >
        <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-gutter-sm pb-gutter-sm border-b border-light-outline-variant">
          <div>
            <h2 className="font-title text-title-md text-light-on-surface">
              Multi-batch &amp; supplementary student fetch
            </h2>
            <p className="font-body text-body-md text-light-on-surface-variant">
              Check an entire regular batch (e.g. 2024–27 / 2024–25 intake) and selectively pick supplementary or arrears students from earlier batches (e.g. 2023–26 / 2023–24 intake) to search together on AKNU.
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-gutter-sm shrink-0">
            <label className="flex items-center gap-gutter-xs">
              <span className="font-label text-label-md text-light-on-surface-variant">Course</span>
              <select
                value={courseFilter}
                onChange={(e) => setCourseFilter(e.target.value)}
                className="px-3 py-1.5 rounded-sm bg-light-surface-container-lowest border border-light-outline-variant text-light-on-surface font-body text-body-md"
              >
                <option>All courses</option>
                <option>LL.B. (3-Year)</option>
                <option>B.A. LL.B. (5-Year)</option>
              </select>
            </label>
            <label className="flex items-center gap-gutter-xs">
              <span className="font-label text-label-md text-light-on-surface-variant">Regular sem</span>
              <select
                value={expectedSemester}
                onChange={(e) => setExpectedSemester(Number(e.target.value))}
                className="px-3 py-1.5 rounded-sm bg-light-surface-container-lowest border border-light-outline-variant text-light-on-surface font-body text-body-md"
              >
                <option value={0}>Auto-detect</option>
                {Array.from({ length: 10 }, (_, i) => i + 1).map((s) => (
                  <option key={s} value={s}>
                    Sem {s}
                  </option>
                ))}
              </select>
            </label>
          </div>
        </div>

        {/* Batch Check Cards */}
        <div className="flex flex-col gap-gutter-xs">
          <div className="flex items-center justify-between gap-gutter-sm">
            <span className="font-label text-label-md text-light-on-surface-variant uppercase">
              1. Check batches (Regular cohort &amp; Supplementary picks)
            </span>
            <span className="font-mono text-mono-md text-light-on-surface-variant tabular-nums">
              {combinedRegNos.length} student(s) queued
            </span>
          </div>

          <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-gutter-sm">
            {batchGroups.length === 0 ? (
              <div className="md:col-span-2 xl:col-span-3 p-gutter-md rounded-sm border border-dashed border-light-outline-variant bg-light-surface-container-low font-body text-body-md text-light-on-surface-variant text-center">
                No uploaded students yet. Upload a student roster first, or enter AKNU register numbers in the box below / use Live single-student lookup above.
              </div>
            ) : (
              batchGroups.map((g) => {
                const allChecked = g.selectedCount === g.students.length && g.students.length > 0;
                const partialChecked = g.selectedCount > 0 && !allChecked;
                const isRegular = regularBatches.has(g.batch);
                return (
                  <div
                    key={g.batch}
                    className={`p-gutter-sm rounded-sm border flex flex-col gap-gutter-xs transition-colors duration-state-change ${
                      g.selectedCount > 0
                        ? 'bg-light-surface-container-low border-light-primary'
                        : 'bg-light-surface-container-lowest border-light-outline-variant'
                    }`}
                  >
                    <div className="flex items-start justify-between gap-gutter-xs">
                      <label className="flex items-start gap-gutter-xs cursor-pointer">
                        <input
                          type="checkbox"
                          checked={allChecked}
                          ref={(el) => {
                            if (el) el.indeterminate = partialChecked;
                          }}
                          onChange={() => toggleWholeBatch(g.batch)}
                          className="mt-0.5 w-4 h-4 accent-light-primary cursor-pointer"
                        />
                        <div>
                          <div className="font-title text-title-md text-light-on-surface">
                            Batch {g.batch}
                            {g.intakeLabel ? (
                              <span className="ml-1.5 font-body text-body-md text-light-on-surface-variant">
                                ({g.intakeLabel})
                              </span>
                            ) : null}
                          </div>
                          <div className="font-mono text-mono-md text-light-on-surface-variant tabular-nums">
                            {g.selectedCount} / {g.students.length} checked · {g.arrearsCount} arrears
                            {g.discCount > 0 ? ` · ${g.discCount} disc.` : ''}
                          </div>
                        </div>
                      </label>
                    </div>

                    <div className="flex flex-wrap items-center justify-between gap-gutter-xs pt-1 border-t border-light-outline-variant">
                      <label
                        className="inline-flex items-center gap-1.5 font-body text-body-md text-light-on-surface-variant cursor-pointer"
                        title="If checked, missing results or all-AB in this batch automatically mark students Discontinued under Rule 3"
                      >
                        <input
                          type="checkbox"
                          checked={isRegular}
                          onChange={() => toggleRegularBatchFlag(g.batch)}
                          className="w-3.5 h-3.5 accent-light-primary cursor-pointer"
                        />
                        <span>Regular batch check</span>
                      </label>

                      <div className="flex items-center gap-gutter-xs">
                        <button
                          type="button"
                          onClick={() => selectArrearsInBatch(g.batch)}
                          className="px-2 py-0.5 rounded-xs bg-warning-container text-on-warning-container font-label text-label-md hover:opacity-90 cursor-pointer"
                        >
                          Arrears / Supp
                        </button>
                        <button
                          type="button"
                          onClick={() => {
                            setRosterBatchFilter(g.batch);
                            setOnlyArrearsStudents(false);
                          }}
                          className="px-2 py-0.5 rounded-xs bg-light-surface-container-lowest border border-light-outline-variant text-light-primary font-label text-label-md hover:bg-light-surface-container cursor-pointer"
                        >
                          Pick
                        </button>
                      </div>
                    </div>
                  </div>
                );
              })
            )}
          </div>
        </div>

        {/* Individual Student Checklist & Extra Register Numbers */}
        <div className="flex flex-col gap-gutter-sm pt-gutter-sm border-t border-light-outline-variant">
          <div className="flex flex-col lg:flex-row lg:items-center lg:justify-between gap-gutter-sm">
            <span className="font-label text-label-md text-light-on-surface-variant uppercase">
              2. Pick individual supplementary or backlog students
            </span>
            <div className="flex flex-wrap items-center gap-gutter-xs">
              <select
                value={rosterBatchFilter}
                onChange={(e) => setRosterBatchFilter(e.target.value)}
                aria-label="Filter checklist by batch"
                className="px-2.5 py-1.5 rounded-sm bg-light-surface-container-lowest border border-light-outline-variant text-light-on-surface font-body text-body-md"
              >
                <option value="All batches">All batches</option>
                {batchGroups.map((g) => (
                  <option key={g.batch} value={g.batch}>
                    {g.batch} ({g.students.length})
                  </option>
                ))}
              </select>

              <label className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-sm bg-light-surface-container-low border border-light-outline-variant font-body text-body-md text-light-on-surface cursor-pointer">
                <input
                  type="checkbox"
                  checked={onlyArrearsStudents}
                  onChange={(e) => setOnlyArrearsStudents(e.target.checked)}
                  className="w-4 h-4 accent-light-primary"
                />
                <span>Supplementary / Arrears only</span>
              </label>

              <input
                type="text"
                value={studentSearch}
                onChange={(e) => setStudentSearch(e.target.value)}
                placeholder="Search name or reg no..."
                aria-label="Search students in checklist"
                className="px-2.5 py-1.5 rounded-sm bg-light-surface-container-lowest border border-light-outline-variant font-body text-body-md text-light-on-surface"
              />

              <button
                type="button"
                onClick={checkVisibleStudents}
                className="px-2.5 py-1.5 rounded-sm bg-light-surface-container-low border border-light-outline-variant text-light-primary font-label text-label-md hover:bg-light-surface-container cursor-pointer"
              >
                Check visible ({checklistStudents.length})
              </button>
              <button
                type="button"
                onClick={clearAllSelected}
                className="px-2.5 py-1.5 rounded-sm bg-light-surface-container-lowest border border-light-outline-variant text-light-on-surface-variant font-label text-label-md hover:bg-light-surface-container cursor-pointer"
              >
                Clear all
              </button>
            </div>
          </div>

          <div className="border border-light-outline-variant rounded-sm max-h-60 overflow-y-auto divide-y divide-light-outline-variant bg-light-surface-container-lowest">
            {checklistStudents.length === 0 ? (
              <div className="p-gutter-md font-body text-body-md text-light-on-surface-variant text-center">
                No students match the current batch or arrears filter.
              </div>
            ) : (
              checklistStudents.map((s) => {
                const checked = selectedRegNos.has(s.regNo);
                const isRegMode = regularBatches.has(s.batch);
                return (
                  <label
                    key={s.id}
                    className={`px-3 py-2 flex items-center justify-between gap-gutter-sm cursor-pointer hover:bg-light-surface-container-low ${
                      checked ? 'bg-light-surface-container-low/60' : ''
                    }`}
                  >
                    <div className="flex items-center gap-gutter-sm min-w-0">
                      <input
                        type="checkbox"
                        checked={checked}
                        onChange={() => toggleSingleReg(s.regNo)}
                        className="w-4 h-4 accent-light-primary shrink-0"
                      />
                      <div className="min-w-0">
                        <div className="font-body text-body-md text-light-on-surface truncate">
                          {s.fullName}
                        </div>
                        <div className="font-mono text-mono-md text-light-on-surface-variant">
                          {s.regNo} · {s.course} · Batch {s.batch}
                        </div>
                      </div>
                    </div>
                    <div className="flex items-center gap-gutter-xs shrink-0">
                      {s.status === 'Discontinued' && (
                        <span className="px-2 py-0.5 rounded-xs bg-light-error-container text-light-on-error-container font-label text-label-md">
                          Discontinued
                        </span>
                      )}
                      {(s.arrearsCount > 0 || s.status === 'Arrears') && s.status !== 'Discontinued' && (
                        <span className="px-2 py-0.5 rounded-xs bg-warning-container text-on-warning-container font-label text-label-md">
                          {s.arrearsCount || 1} arrear(s)
                        </span>
                      )}
                      <span className="font-label text-label-md text-light-on-surface-variant">
                        {isRegMode ? 'Regular check' : 'Supp / Backlog'}
                      </span>
                    </div>
                  </label>
                );
              })
            )}
          </div>

          <label className="flex flex-col gap-gutter-xs">
            <span className="font-label text-label-md text-light-on-surface-variant">
              Extra register numbers to include (optional, comma or newline separated — 8 to 14 digits)
            </span>
            <textarea
              rows={2}
              value={extraRegNosText}
              onChange={(e) => setExtraRegNosText(e.target.value)}
              placeholder="e.g. 249029700001, 239029700014"
              className="w-full px-3 py-2 rounded-sm bg-light-surface-container-lowest border border-light-outline-variant font-mono text-mono-md text-light-on-surface focus:border-light-primary"
            />
          </label>
        </div>

        <div className="flex flex-wrap items-center gap-gutter-sm pt-gutter-sm border-t border-light-outline-variant">
          <button
            type="button"
            onClick={handleSelectedSync}
            disabled={syncing || Boolean(aknuJob?.running) || combinedRegNos.length === 0}
            className="inline-flex items-center gap-gutter-sm px-4 py-2 rounded-sm bg-success text-on-success font-label text-label-lg cursor-pointer disabled:opacity-60"
          >
            <span
              className={`material-symbols-outlined text-[18px] ${syncing || aknuJob?.running ? 'animate-spin' : ''}`}
              aria-hidden="true"
            >
              sync
            </span>
            <span>
              {syncing || aknuJob?.running
                ? 'Fetching from AKNU...'
                : `Search selected on AKNU (${combinedRegNos.length})`}
            </span>
          </button>
          {aknuJob?.running && (
            <button
              type="button"
              onClick={() => void cancelAknuSync()}
              className="inline-flex items-center gap-gutter-xs px-3 py-2 rounded-sm bg-light-error-container text-light-on-error-container font-label text-label-md cursor-pointer"
            >
              Cancel sync
            </button>
          )}
          <span className="font-body text-body-md text-light-on-surface-variant tabular-nums">
            {regularRegNos.length} regular-batch · {Math.max(0, combinedRegNos.length - regularRegNos.length)} supplementary/extra
          </span>
        </div>

        {/* Live Batch Sync Progress */}
        {aknuJob && (
          <div className="p-gutter-md rounded-sm bg-light-surface-container-low border border-light-outline-variant flex flex-col gap-gutter-xs">
            <div className="flex flex-wrap items-center justify-between gap-gutter-sm">
              <span className="font-label text-label-md text-light-on-surface tabular-nums">
                {aknuJob.running
                  ? `Syncing ${aknuJob.done} / ${aknuJob.total}${aknuJob.current ? ` · ${aknuJob.current}` : ''}`
                  : aknuJob.cancel
                    ? `Cancelled after ${aknuJob.done} / ${aknuJob.total}`
                    : `Finished ${aknuJob.done} / ${aknuJob.total}`}
              </span>
              <span className="font-mono text-mono-md text-light-on-surface-variant tabular-nums">
                {aknuJob.ok} ok · {aknuJob.partial} partial · {aknuJob.failed} failed
              </span>
            </div>
            <div className="w-full h-2 rounded-full bg-light-surface-container-highest overflow-hidden">
              <div
                className="h-full bg-success transition-all duration-state-change"
                style={{ width: `${jobPct}%` }}
              />
            </div>
            {aknuJob.errors.length > 0 && (
              <details className="mt-1">
                <summary className="font-label text-label-md text-light-error cursor-pointer">
                  View {aknuJob.errors.length} fetch warning(s)
                </summary>
                <ul className="mt-1 space-y-1 font-mono text-mono-md text-light-on-surface-variant max-h-32 overflow-auto">
                  {aknuJob.errors.slice(0, 25).map((err, i) => (
                    <li key={`${err.regNo}-${i}`}>
                      {err.regNo}: {err.error}
                    </li>
                  ))}
                </ul>
              </details>
            )}
          </div>
        )}
      </section>
      )}

      {/* Recent Sync Status */}
      <section
        aria-label="Recent AKNU sync summary"
        className="bg-light-surface-container-lowest border border-light-outline-variant rounded p-gutter-md flex flex-col gap-gutter-sm"
      >
        <h2 className="font-title text-title-md text-light-on-surface">Last completed sync</h2>
        <div className="divide-y divide-light-outline-variant">
          {syncLogs.length === 0 ? (
            <p className="py-4 font-body text-body-md text-light-on-surface-variant">
              No AKNU portal sync runs recorded yet.
            </p>
          ) : (
            syncLogs.map((log) => (
              <div key={log.id} className="py-2.5 flex items-center justify-between gap-gutter-sm">
                <div>
                  <div className="font-body text-body-md text-light-on-surface">
                    {log.course} · {log.batch}
                  </div>
                  <div className="font-mono text-mono-md text-light-on-surface-variant">{log.note}</div>
                </div>
                <span
                  className={`inline-flex items-center px-2.5 py-0.5 rounded-xs font-label text-label-md ${
                    log.status === 'Up to date'
                      ? 'bg-success-container text-on-success-container'
                      : 'bg-warning-container text-on-warning-container'
                  }`}
                >
                  {log.status}
                </span>
              </div>
            ))
          )}
        </div>
      </section>

      {/* Collapsible AKNU Grading, Discontinuation & Readmission Regulations */}
      <details className="bg-light-surface-container-lowest border border-light-outline-variant rounded p-gutter-md">
        <summary className="font-title text-title-md text-light-on-surface cursor-pointer">
          AKNU grading, promotion (Rule 9) &amp; discontinuation/readmission rules
        </summary>
        <div className="mt-3 flex flex-col gap-gutter-md">
          <div>
            <h3 className="font-label text-label-md text-light-on-surface-variant uppercase">
              Discontinuation, Break of Study &amp; Readmission (2019 Guidelines &amp; June 2023 Clarification)
            </h3>
            <ul className="mt-1.5 space-y-1.5 list-disc pl-5 font-body text-body-md text-light-on-surface-variant">
              {AKNU_READMISSION_NOTES.map((note) => (
                <li key={note}>{note}</li>
              ))}
            </ul>
          </div>
          <div>
            <h3 className="font-label text-label-md text-light-on-surface-variant uppercase">
              2024–25 Grading, Credits &amp; SGPA/CGPA Rules
            </h3>
            <ul className="mt-1.5 space-y-1.5 list-disc pl-5 font-body text-body-md text-light-on-surface-variant">
              {AKNU_RULES.map((rule) => (
                <li key={rule}>{rule}</li>
              ))}
            </ul>
          </div>
        </div>
      </details>
    </div>
  );
};
