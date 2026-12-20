import React, { useEffect, useMemo, useState } from 'react';
import { AddResultModal } from '../components/AddResultModal';
import { TableSkeletonRows } from '../components/RecordsLoadingState';
import { useRecords } from '../context/RecordsContext';
import { useRouteRestoration } from '../hooks/useRouteRestoration';
import {
  generateBatchOptionsForCourse,
  isBatchValidForCourse,
  summarizeStudentPapers,
  totalSemestersForCourse,
} from '../data/aknuCatalog';
import type { PaperResultRecord, StudentRecord } from '../types/academic';
import {
  parseEnumParam,
  parsePositiveIntParam,
} from '../utils/navigationState';
import { exportFilteredResults } from '../utils/spreadsheet';

const ROMAN_SEM = ['', 'I', 'II', 'III', 'IV', 'V', 'VI', 'VII', 'VIII', 'IX', 'X'];
const STUDENTS_PAGE_SIZE = 20;
const PAPERS_PAGE_SIZE = 25;

type ResultsTabMode = 'students' | 'subjects' | 'papers';
type StandingFilter =
  | 'ALL'
  | 'CLEAR'
  | 'ARREARS'
  | 'DISTINCTION'
  | 'FIRST'
  | 'SECOND'
  | 'PASS'
  | 'FAIL';

interface SemesterSummary {
  semester: number;
  papers: PaperResultRecord[];
  passed: number;
  failed: number;
  absent: number;
  sgpa: number;
  avgMarks: number;
}

interface StudentResultGroup {
  studentId: string;
  regNo: string;
  studentName: string;
  course: string;
  batch: string;
  status: string;
  totalSemesters: number;
  semestersCount: number;
  papersCount: number;
  passedCount: number;
  arrearsCount: number;
  cgpa: number;
  percentage: number;
  studentClass: string;
  semesters: SemesterSummary[];
  papers: PaperResultRecord[];
}

interface SubjectGroup {
  key: string;
  semester: number;
  paperCode: string;
  subject: string;
  appeared: number;
  passed: number;
  failed: number;
  absent: number;
  passPct: number;
  avgMarks: number;
  rows: PaperResultRecord[];
}

function computeSemesterSgpa(papers: PaperResultRecord[]): number {
  let num = 0;
  let den = 0;
  for (const p of papers) {
    const cr = p.credits > 0 ? p.credits : 4;
    num += (Number(p.gradePoint) || 0) * cr;
    den += cr;
  }
  return den > 0 ? Number((num / den).toFixed(2)) : 0;
}

const VALID_VIEW_MODES: readonly ResultsTabMode[] = ['students', 'subjects', 'papers'];
const VALID_RESULT_COURSES = ['ALL', 'B.A. LL.B. (5-Year)', 'LL.B. (3-Year)'] as const;
const VALID_STANDING: readonly StandingFilter[] = [
  'ALL',
  'CLEAR',
  'ARREARS',
  'DISTINCTION',
  'FIRST',
  'SECOND',
  'PASS',
  'FAIL',
];
const VALID_PAPER_RES = ['ANY', 'Pass', 'Fail', 'AB'] as const;
const VALID_MODES = ['ANY', 'Regular', 'Supplementary', 'Revaluation'] as const;
const VALID_SUBJ_SORTS = ['semester', 'lowestPass', 'mostArrears'] as const;

export const ResultsView: React.FC = () => {
  const {
    activeStudents,
    results,
    isLoadingRecords,
    currentRoute,
    historyState,
    navigationNonce,
    navigate,
    updateRouteQuery,
    consumeRowHighlight,
    resetRouteFilters,
    hasPermission,
    showToast,
  } = useRecords();
  const canAdd = hasPermission('canAdd');
  const canEdit = hasPermission('canEdit');
  const canExport = hasPermission('canExport');

  const qObj = currentRoute.routeKey === 'results' ? currentRoute.query : {};
  const viewMode = parseEnumParam(qObj.tab, VALID_VIEW_MODES, 'students');
  const search = qObj.q || '';
  const courseFilter = parseEnumParam(qObj.course, VALID_RESULT_COURSES, 'ALL');
  const batchFilter = qObj.batch || 'ALL';
  const semNum = parsePositiveIntParam(qObj.sem, 0, 1, 10);
  const semesterFilter: number | 'ALL' = semNum > 0 ? semNum : 'ALL';
  const standingFilter = parseEnumParam(qObj.standing, VALID_STANDING, 'ALL');
  const paperResultFilter = parseEnumParam(qObj.res, VALID_PAPER_RES, 'ANY');
  const clearedFilter = parseEnumParam(qObj.mode, VALID_MODES, 'ANY');
  const subjectSort = parseEnumParam(qObj.subjSort, VALID_SUBJ_SORTS, 'semester');

  const studentPage = parsePositiveIntParam(qObj.page, 1, 1, 10000);
  const paperPage = parsePositiveIntParam(qObj.ppage, 1, 1, 10000);

  // Expanded student & selected semester inside expansion
  const expandedStudentId = qObj.expStu || null;
  const expandedSemNum = parsePositiveIntParam(qObj.expSem, 0, 1, 10);
  const [selectedSemByStudent, setSelectedSemByStudent] = useState<Record<string, number>>(() =>
    expandedStudentId && expandedSemNum > 0 ? { [expandedStudentId]: expandedSemNum } : {},
  );
  // Expanded subject row in Subject Analysis tab
  const expandedSubjectKey = qObj.expSubj || null;

  const [searchInput, setSearchInput] = useState(search);
  const [modalState, setModalState] = useState<{
    open: boolean;
    studentId?: string;
    semester?: number;
  }>({ open: false });

  useEffect(() => {
    setSearchInput((prev) => (prev.trim() === search ? prev : search));
  }, [search, navigationNonce]);

  useEffect(() => {
    if (expandedStudentId && expandedSemNum > 0) {
      setSelectedSemByStudent((prev) =>
        prev[expandedStudentId] === expandedSemNum
          ? prev
          : { ...prev, [expandedStudentId]: expandedSemNum },
      );
    }
  }, [expandedStudentId, expandedSemNum]);

  useRouteRestoration({
    routeKey: 'results',
    ready: !isLoadingRecords,
    historyState,
    navigationNonce,
    onConsumeHighlight: consumeRowHighlight,
  });

  const commitQuery = (patch: Record<string, string | number | boolean | null | undefined>) => {
    updateRouteQuery({
      tab: viewMode !== 'students' ? viewMode : undefined,
      q: search || undefined,
      course: courseFilter !== 'ALL' ? courseFilter : undefined,
      batch: batchFilter !== 'ALL' ? batchFilter : undefined,
      sem: semesterFilter !== 'ALL' ? semesterFilter : undefined,
      standing: standingFilter !== 'ALL' ? standingFilter : undefined,
      res: paperResultFilter !== 'ANY' ? paperResultFilter : undefined,
      mode: clearedFilter !== 'ANY' ? clearedFilter : undefined,
      subjSort: subjectSort !== 'semester' ? subjectSort : undefined,
      page: studentPage > 1 ? studentPage : undefined,
      ppage: paperPage > 1 ? paperPage : undefined,
      expStu: expandedStudentId || undefined,
      expSem:
        expandedStudentId && selectedSemByStudent[expandedStudentId]
          ? selectedSemByStudent[expandedStudentId]
          : undefined,
      expSubj: expandedSubjectKey || undefined,
      ...patch,
    });
  };

  // Index active students by id and regNo for fast batch/status lookup
  const studentIndex = useMemo(() => {
    const byId = new Map<string, StudentRecord>();
    const byReg = new Map<string, StudentRecord>();
    for (const s of activeStudents) {
      byId.set(s.id, s);
      byReg.set(s.regNo, s);
    }
    return { byId, byReg };
  }, [activeStudents]);

  // Course-scoped batch dropdown options
  const batchOptions = useMemo(() => {
    const seen = new Set<string>();
    for (const s of activeStudents) {
      if (courseFilter !== 'ALL' && s.course !== courseFilter) continue;
      if (s.batch) seen.add(s.batch);
    }
    if (courseFilter !== 'ALL') {
      return generateBatchOptionsForCourse(courseFilter, Array.from(seen));
    }
    return Array.from(seen).sort((a, b) => b.localeCompare(a));
  }, [activeStudents, courseFilter]);

  const maxSemForFilter = useMemo(
    () => (courseFilter === 'LL.B. (3-Year)' ? 6 : 10),
    [courseFilter],
  );

  // Filter papers by base scope (search, course, batch, semester)
  const scopedPapers = useMemo(() => {
    const q = search.trim().toLowerCase();
    return results.filter((r) => {
      const stu = studentIndex.byId.get(r.studentId) || studentIndex.byReg.get(r.regNo);
      const course = stu?.course || r.course;
      const batch = stu?.batch || '';

      if (courseFilter !== 'ALL' && course !== courseFilter) return false;
      if (batchFilter !== 'ALL' && batch !== batchFilter) return false;
      if (semesterFilter !== 'ALL' && r.semester !== semesterFilter) return false;

      if (q) {
        const hit =
          r.regNo.toLowerCase().includes(q) ||
          r.studentName.toLowerCase().includes(q) ||
          r.subject.toLowerCase().includes(q) ||
          r.paperCode.toLowerCase().includes(q) ||
          batch.toLowerCase().includes(q);
        if (!hit) return false;
      }

      return true;
    });
  }, [batchFilter, courseFilter, results, search, semesterFilter, studentIndex]);

  // Group into 1 clean record per student with semester breakdowns
  const studentGroups = useMemo<StudentResultGroup[]>(() => {
    const map = new Map<string, PaperResultRecord[]>();
    for (const r of scopedPapers) {
      const key = r.studentId || r.regNo;
      const arr = map.get(key);
      if (arr) arr.push(r);
      else map.set(key, [r]);
    }

    const list: StudentResultGroup[] = [];
    for (const [key, papers] of map.entries()) {
      const first = papers[0];
      const stu = studentIndex.byId.get(key) || studentIndex.byReg.get(first.regNo);
      const course = stu?.course || first.course || 'LL.B. (3-Year)';
      const batch = stu?.batch || '';
      const regNo = stu?.regNo || first.regNo;
      const studentName = stu?.fullName || first.studentName;

      // Semester-wise buckets
      const bySem = new Map<number, PaperResultRecord[]>();
      for (const p of papers) {
        const arr = bySem.get(p.semester);
        if (arr) arr.push(p);
        else bySem.set(p.semester, [p]);
      }

      const semesters: SemesterSummary[] = Array.from(bySem.entries())
        .sort((a, b) => a[0] - b[0])
        .map(([sem, semPapers]) => {
          const sortedPapers = [...semPapers].sort((a, b) =>
            a.paperCode.localeCompare(b.paperCode, undefined, { numeric: true }),
          );
          const passed = sortedPapers.filter((p) => p.status === 'Pass').length;
          const absent = sortedPapers.filter((p) => p.status === 'AB').length;
          const failed = sortedPapers.length - passed - absent;
          const scored = sortedPapers.filter((p) => p.status !== 'AB');
          const avgMarks =
            scored.length > 0
              ? Math.round(scored.reduce((acc, p) => acc + p.totalMarks, 0) / scored.length)
              : 0;
          return {
            semester: sem,
            papers: sortedPapers,
            passed,
            failed,
            absent,
            sgpa: computeSemesterSgpa(sortedPapers),
            avgMarks,
          };
        });

      const summary = summarizeStudentPapers(papers, course, regNo, batch);
      const passedCount = papers.filter((p) => p.status === 'Pass').length;
      const arrearsCount = papers.length - passedCount;
      const studentClass = summary.studentClass;

      list.push({
        studentId: stu?.id || first.studentId,
        regNo,
        studentName,
        course,
        batch,
        status: stu?.status || (arrearsCount > 0 ? 'Arrears' : 'Provisional'),
        totalSemesters: totalSemestersForCourse(course),
        semestersCount: semesters.length,
        papersCount: papers.length,
        passedCount,
        arrearsCount,
        cgpa: summary.cgpa,
        percentage: summary.percentage,
        studentClass,
        semesters,
        papers,
      });
    }

    // Apply standing filter
    const filtered = list.filter((g) => {
      if (standingFilter === 'CLEAR') return g.arrearsCount === 0;
      if (standingFilter === 'ARREARS') return g.arrearsCount > 0;
      if (standingFilter === 'DISTINCTION') return g.studentClass === 'Distinction';
      if (standingFilter === 'FIRST') return g.studentClass === 'First Class';
      if (standingFilter === 'SECOND') return g.studentClass === 'Second Class';
      if (standingFilter === 'PASS') return g.studentClass === 'Pass';
      if (standingFilter === 'FAIL') return g.studentClass === 'Fail';
      return true;
    });

    return filtered.sort((a, b) => a.regNo.localeCompare(b.regNo, undefined, { numeric: true }));
  }, [scopedPapers, standingFilter, studentIndex]);

  // Semester overview cards (across scopedPapers BEFORE semesterFilter? Keep within course/batch/search so user can switch semesters easily!)
  const semesterCards = useMemo(() => {
    const q = search.trim().toLowerCase();
    const map = new Map<
      number,
      { papers: number; passed: number; failed: number; marksSum: number; scoredCount: number; studentIds: Set<string> }
    >();
    for (const r of results) {
      const stu = studentIndex.byId.get(r.studentId) || studentIndex.byReg.get(r.regNo);
      const course = stu?.course || r.course;
      const batch = stu?.batch || '';
      if (courseFilter !== 'ALL' && course !== courseFilter) continue;
      if (batchFilter !== 'ALL' && batch !== batchFilter) continue;
      if (q) {
        const hit =
          r.regNo.toLowerCase().includes(q) ||
          r.studentName.toLowerCase().includes(q) ||
          r.subject.toLowerCase().includes(q) ||
          r.paperCode.toLowerCase().includes(q);
        if (!hit) continue;
      }
      const cur = map.get(r.semester) || {
        papers: 0,
        passed: 0,
        failed: 0,
        marksSum: 0,
        scoredCount: 0,
        studentIds: new Set<string>(),
      };
      cur.papers++;
      if (r.status === 'Pass') cur.passed++;
      else cur.failed++;
      if (r.status !== 'AB') {
        cur.marksSum += r.totalMarks;
        cur.scoredCount++;
      }
      cur.studentIds.add(r.studentId || r.regNo);
      map.set(r.semester, cur);
    }

    return Array.from(map.entries())
      .sort((a, b) => a[0] - b[0])
      .map(([sem, d]) => ({
        semester: sem,
        studentsCount: d.studentIds.size,
        papers: d.papers,
        passed: d.passed,
        failed: d.failed,
        passPct: d.papers > 0 ? Number(((d.passed / d.papers) * 100).toFixed(1)) : 0,
        avgMarks: d.scoredCount > 0 ? Math.round(d.marksSum / d.scoredCount) : 0,
      }));
  }, [batchFilter, courseFilter, results, search, studentIndex]);

  // Subject-wise analysis groups
  const subjectGroups = useMemo<SubjectGroup[]>(() => {
    const map = new Map<string, SubjectGroup>();
    for (const r of scopedPapers) {
      const normCode = r.paperCode.trim().toUpperCase();
      const normSub = r.subject.trim().toLowerCase();
      const key = `${r.semester}|${normCode || normSub}`;
      let g = map.get(key);
      if (!g) {
        g = {
          key,
          semester: r.semester,
          paperCode: r.paperCode,
          subject: r.subject,
          appeared: 0,
          passed: 0,
          failed: 0,
          absent: 0,
          passPct: 0,
          avgMarks: 0,
          rows: [],
        };
        map.set(key, g);
      }
      g.appeared++;
      if (r.status === 'Pass') g.passed++;
      else if (r.status === 'AB') g.absent++;
      else g.failed++;
      g.rows.push(r);
    }

    const list = Array.from(map.values()).map((g) => {
      const scored = g.rows.filter((p) => p.status !== 'AB');
      g.passPct = g.appeared > 0 ? Number(((g.passed / g.appeared) * 100).toFixed(1)) : 0;
      g.avgMarks =
        scored.length > 0
          ? Math.round(scored.reduce((acc, p) => acc + p.totalMarks, 0) / scored.length)
          : 0;
      // Put failed/absent students first when expanded, then highest marks
      g.rows.sort((a, b) => {
        const aFail = a.status !== 'Pass' ? 0 : 1;
        const bFail = b.status !== 'Pass' ? 0 : 1;
        if (aFail !== bFail) return aFail - bFail;
        return b.totalMarks - a.totalMarks;
      });
      return g;
    });

    if (subjectSort === 'lowestPass') {
      return list.sort((a, b) => a.passPct - b.passPct || b.failed + b.absent - (a.failed + a.absent));
    }
    if (subjectSort === 'mostArrears') {
      return list.sort((a, b) => b.failed + b.absent - (a.failed + a.absent) || a.passPct - b.passPct);
    }
    return list.sort(
      (a, b) =>
        a.semester - b.semester ||
        a.paperCode.localeCompare(b.paperCode, undefined, { numeric: true }),
    );
  }, [scopedPapers, subjectSort]);

  // Paper-ledger rows (with result & clearance filters)
  const paperLedgerRows = useMemo(() => {
    return scopedPapers.filter((r) => {
      if (paperResultFilter !== 'ANY' && r.status !== paperResultFilter) return false;
      if (clearedFilter !== 'ANY' && r.clearedThrough !== clearedFilter) return false;
      return true;
    });
  }, [clearedFilter, paperResultFilter, scopedPapers]);

  // Top KPI strip stats
  const kpis = useMemo(() => {
    const evaluated = studentGroups.length;
    const allClear = studentGroups.filter((g) => g.arrearsCount === 0).length;
    const withArrears = evaluated - allClear;
    const allClearPct = evaluated > 0 ? ((allClear / evaluated) * 100).toFixed(1) : '0.0';
    const avgCgpa =
      evaluated > 0
        ? (studentGroups.reduce((sum, g) => sum + g.cgpa, 0) / evaluated).toFixed(2)
        : '—';
    const distinctionCount = studentGroups.filter((g) => g.studentClass === 'Distinction').length;
    const firstClassCount = studentGroups.filter((g) => g.studentClass === 'First Class').length;

    const totalPapers = scopedPapers.length;
    const passedPapers = scopedPapers.filter((r) => r.status === 'Pass').length;
    const failedPapers = totalPapers - passedPapers;
    const paperPassPct = totalPapers > 0 ? ((passedPapers / totalPapers) * 100).toFixed(1) : '0.0';

    return {
      evaluated,
      allClear,
      withArrears,
      allClearPct,
      avgCgpa,
      distinctionCount,
      firstClassCount,
      totalPapers,
      passedPapers,
      failedPapers,
      paperPassPct,
    };
  }, [scopedPapers, studentGroups]);

  // Pagination for students
  const totalStudentPages = Math.max(1, Math.ceil(studentGroups.length / STUDENTS_PAGE_SIZE));
  const safeStudentPage = Math.min(studentPage, totalStudentPages);
  const studentStartIdx = (safeStudentPage - 1) * STUDENTS_PAGE_SIZE;
  const pagedStudents = studentGroups.slice(studentStartIdx, studentStartIdx + STUDENTS_PAGE_SIZE);

  // Pagination for raw papers
  const totalPaperPages = Math.max(1, Math.ceil(paperLedgerRows.length / PAPERS_PAGE_SIZE));
  const safePaperPage = Math.min(paperPage, totalPaperPages);
  const paperStartIdx = (safePaperPage - 1) * PAPERS_PAGE_SIZE;
  const pagedPapers = paperLedgerRows.slice(paperStartIdx, paperStartIdx + PAPERS_PAGE_SIZE);

  const handleExportList = () => {
    const rowsToExport =
      viewMode === 'papers'
        ? paperLedgerRows
        : studentGroups.flatMap((g) => g.papers);
    exportFilteredResults(rowsToExport);
    showToast(`Exported ${rowsToExport.length.toLocaleString()} paper results to Excel`);
  };

  const resetFilters = () => {
    setSearchInput('');
    setSelectedSemByStudent({});
    resetRouteFilters('results', {
      tab: viewMode !== 'students' ? viewMode : undefined,
    });
  };

  const hasActiveFilter =
    Boolean(search.trim()) ||
    courseFilter !== 'ALL' ||
    batchFilter !== 'ALL' ||
    semesterFilter !== 'ALL' ||
    standingFilter !== 'ALL' ||
    paperResultFilter !== 'ANY' ||
    clearedFilter !== 'ANY';

  return (
    <div className="flex flex-col gap-5">
      {/* Header */}
      <header className="flex flex-col md:flex-row md:items-end md:justify-between gap-4 pb-4 border-b border-light-outline-variant">
        <div>
          <h1 className="font-headline text-headline-lg text-light-on-surface tracking-tight">
            Results & Academic Performance
          </h1>
          <p className="font-body text-body-md text-light-on-surface-variant mt-1">
            Review outcomes student-by-student or by subject. Expand any row to inspect individual semester marks.
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2 shrink-0">
          {canExport && (
            <button
              type="button"
              onClick={handleExportList}
              className="inline-flex items-center justify-center gap-1.5 px-3.5 py-2 rounded-lg bg-light-surface-container-lowest text-light-primary border border-light-outline-variant hover:bg-light-surface-container-low text-xs font-semibold transition-colors cursor-pointer"
            >
              <span className="material-symbols-outlined text-[17px]" aria-hidden="true">
                download
              </span>
              Export Excel
            </button>
          )}
          {canAdd && (
            <button
              type="button"
              onClick={() => setModalState({ open: true })}
              className="inline-flex items-center justify-center gap-1.5 px-4 py-2 rounded-lg bg-light-primary text-light-on-primary hover:bg-light-primary-container text-xs font-semibold transition-colors cursor-pointer"
            >
              <span className="material-symbols-outlined text-[17px]" aria-hidden="true">
                post_add
              </span>
              Add Result
            </button>
          )}
        </div>
      </header>

      {/* 4-Metric KPI Strip */}
      <section aria-label="Results overview" className="grid grid-cols-2 lg:grid-cols-4 gap-4">
        {isLoadingRecords && results.length === 0 ? (
          [0, 1, 2, 3].map((idx) => (
            <div
              key={idx}
              className="bg-light-surface-container-lowest border border-light-outline-variant rounded-xl p-4"
            >
              <div className="h-3 w-28 rounded-xs bg-light-surface-container-high animate-pulse" />
              <div className="h-7 w-16 rounded-xs bg-light-surface-container-high animate-pulse mt-2" />
              <div className="h-3 w-32 rounded-xs bg-light-surface-container animate-pulse mt-2" />
            </div>
          ))
        ) : (
          <>
            <div className="bg-light-surface-container-lowest border border-light-outline-variant rounded-xl p-4">
              <p className="text-[11px] font-semibold uppercase tracking-wider text-light-on-surface-variant">
                Students Evaluated
              </p>
              <p className="text-2xl font-bold text-light-on-surface tabular-nums mt-1">
                {kpis.evaluated.toLocaleString()}
              </p>
              <p className="text-xs text-light-on-surface-variant mt-1 tabular-nums">
                {semesterCards.length} semester{semesterCards.length === 1 ? '' : 's'} in archive
              </p>
            </div>

            <div className="bg-light-surface-container-lowest border border-light-outline-variant rounded-xl p-4">
              <p className="text-[11px] font-semibold uppercase tracking-wider text-light-on-surface-variant">
                All-Clear Students
              </p>
              <p className="text-2xl font-bold text-success tabular-nums mt-1">
                {kpis.allClearPct}%
              </p>
              <p className="text-xs text-light-on-surface-variant mt-1 tabular-nums">
                {kpis.allClear.toLocaleString()} clear · {kpis.withArrears.toLocaleString()} with arrears
              </p>
            </div>

            <div className="bg-light-surface-container-lowest border border-light-outline-variant rounded-xl p-4">
              <p className="text-[11px] font-semibold uppercase tracking-wider text-light-on-surface-variant">
                Average CGPA
              </p>
              <p className="text-2xl font-bold text-light-primary tabular-nums mt-1">
                {kpis.avgCgpa}
              </p>
              <p className="text-xs text-light-on-surface-variant mt-1 tabular-nums">
                {kpis.distinctionCount} Distinction · {kpis.firstClassCount} First Class
              </p>
            </div>

            <div className="bg-light-surface-container-lowest border border-light-outline-variant rounded-xl p-4">
              <p className="text-[11px] font-semibold uppercase tracking-wider text-light-on-surface-variant">
                Paper Pass Rate
              </p>
              <p className="text-2xl font-bold text-light-on-surface tabular-nums mt-1">
                {kpis.paperPassPct}%
              </p>
              <p className="text-xs text-light-on-surface-variant mt-1 tabular-nums">
                {kpis.passedPapers.toLocaleString()} passed · {kpis.failedPapers.toLocaleString()} fail/AB
              </p>
            </div>
          </>
        )}
      </section>

      {/* View Switcher + Filter Toolbar */}
      <section
        aria-label="Result view and filters"
        className="bg-light-surface-container-lowest border border-light-outline-variant rounded-xl p-4 flex flex-col gap-4"
      >
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
          <div className="inline-flex rounded-lg border border-light-outline-variant bg-light-surface-container-low p-0.5 self-start">
            <button
              type="button"
              onClick={() => commitQuery({ tab: undefined })}
              className={`px-3.5 py-1.5 text-xs font-semibold rounded-md transition-colors cursor-pointer ${
                viewMode === 'students'
                  ? 'bg-light-primary text-light-on-primary'
                  : 'text-light-on-surface-variant hover:text-light-on-surface'
              }`}
            >
              By Student ({studentGroups.length})
            </button>
            <button
              type="button"
              onClick={() => commitQuery({ tab: 'subjects' })}
              className={`px-3.5 py-1.5 text-xs font-semibold rounded-md transition-colors cursor-pointer ${
                viewMode === 'subjects'
                  ? 'bg-light-primary text-light-on-primary'
                  : 'text-light-on-surface-variant hover:text-light-on-surface'
              }`}
            >
              By Semester & Subject ({subjectGroups.length})
            </button>
            <button
              type="button"
              onClick={() => commitQuery({ tab: 'papers' })}
              className={`px-3.5 py-1.5 text-xs font-semibold rounded-md transition-colors cursor-pointer ${
                viewMode === 'papers'
                  ? 'bg-light-primary text-light-on-primary'
                  : 'text-light-on-surface-variant hover:text-light-on-surface'
              }`}
            >
              All Papers ({paperLedgerRows.length.toLocaleString()})
            </button>
          </div>

          {hasActiveFilter && (
            <button
              type="button"
              onClick={resetFilters}
              className="text-xs font-semibold text-light-primary hover:underline self-start sm:self-auto cursor-pointer"
            >
              Reset filters
            </button>
          )}
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-5 gap-3">
          <label className="flex flex-col gap-1">
            <span className="text-[11px] font-semibold text-light-on-surface-variant">Search</span>
            <input
              type="search"
              value={searchInput}
              onChange={(e) => {
                const val = e.target.value;
                setSearchInput(val);
                commitQuery({ q: val.trim() || undefined, page: undefined, ppage: undefined });
              }}
              placeholder="Reg No., name, or subject"
              className="w-full px-3 py-2 text-xs rounded-lg bg-light-surface-container-lowest border border-light-outline-variant text-light-on-surface focus:border-light-primary"
            />
          </label>

          <label className="flex flex-col gap-1">
            <span className="text-[11px] font-semibold text-light-on-surface-variant">Course</span>
            <select
              value={courseFilter}
              onChange={(e) => {
                const next = e.target.value;
                const clearBatch =
                  next !== 'ALL' && batchFilter !== 'ALL' && !isBatchValidForCourse(batchFilter, next);
                const clearSem =
                  next === 'LL.B. (3-Year)' && typeof semesterFilter === 'number' && semesterFilter > 6;
                commitQuery({
                  course: next !== 'ALL' ? next : undefined,
                  batch: clearBatch ? undefined : batchFilter !== 'ALL' ? batchFilter : undefined,
                  sem: clearSem ? undefined : semesterFilter !== 'ALL' ? semesterFilter : undefined,
                  page: undefined,
                  ppage: undefined,
                });
              }}
              className="w-full px-3 py-2 text-xs rounded-lg bg-light-surface-container-lowest border border-light-outline-variant text-light-on-surface"
            >
              <option value="ALL">All Courses</option>
              <option value="B.A. LL.B. (5-Year)">B.A. LL.B. (5-Year)</option>
              <option value="LL.B. (3-Year)">LL.B. (3-Year)</option>
            </select>
          </label>

          <label className="flex flex-col gap-1">
            <span className="text-[11px] font-semibold text-light-on-surface-variant">Batch</span>
            <select
              value={batchFilter}
              onChange={(e) => {
                const val = e.target.value;
                commitQuery({
                  batch: val !== 'ALL' ? val : undefined,
                  page: undefined,
                  ppage: undefined,
                });
              }}
              className="w-full px-3 py-2 text-xs rounded-lg bg-light-surface-container-lowest border border-light-outline-variant text-light-on-surface"
            >
              <option value="ALL">All Batches</option>
              {batchOptions.map((b) => (
                <option key={b} value={b}>
                  {b}
                </option>
              ))}
            </select>
          </label>

          <label className="flex flex-col gap-1">
            <span className="text-[11px] font-semibold text-light-on-surface-variant">Semester</span>
            <select
              value={semesterFilter}
              onChange={(e) => {
                const val = e.target.value;
                commitQuery({
                  sem: val === 'ALL' ? undefined : Number(val),
                  page: undefined,
                  ppage: undefined,
                });
              }}
              className="w-full px-3 py-2 text-xs rounded-lg bg-light-surface-container-lowest border border-light-outline-variant text-light-on-surface"
            >
              <option value="ALL">All Semesters</option>
              {Array.from({ length: maxSemForFilter }, (_, i) => i + 1).map((sem) => (
                <option key={sem} value={sem}>
                  Semester {ROMAN_SEM[sem]} ({sem})
                </option>
              ))}
            </select>
          </label>

          {viewMode === 'students' ? (
            <label className="flex flex-col gap-1">
              <span className="text-[11px] font-semibold text-light-on-surface-variant">
                Standing / Class
              </span>
              <select
                value={standingFilter}
                onChange={(e) => {
                  const val = e.target.value;
                  commitQuery({
                    standing: val !== 'ALL' ? val : undefined,
                    page: undefined,
                  });
                }}
                className="w-full px-3 py-2 text-xs rounded-lg bg-light-surface-container-lowest border border-light-outline-variant text-light-on-surface"
              >
                <option value="ALL">All Students</option>
                <option value="CLEAR">All Clear (0 Arrears)</option>
                <option value="ARREARS">With Arrears</option>
                <option value="DISTINCTION">Distinction (≥ 7.00)</option>
                <option value="FIRST">First Class (6.00–6.99)</option>
                <option value="SECOND">Second Class (5.00–5.99)</option>
                <option value="PASS">Pass (4.00–4.99)</option>
                <option value="FAIL">Fail / Pending Arrears</option>
              </select>
            </label>
          ) : viewMode === 'subjects' ? (
            <label className="flex flex-col gap-1">
              <span className="text-[11px] font-semibold text-light-on-surface-variant">
                Sort Subjects By
              </span>
              <select
                value={subjectSort}
                onChange={(e) => {
                  const val = e.target.value;
                  commitQuery({ subjSort: val !== 'semester' ? val : undefined });
                }}
                className="w-full px-3 py-2 text-xs rounded-lg bg-light-surface-container-lowest border border-light-outline-variant text-light-on-surface"
              >
                <option value="semester">Semester & Paper Code</option>
                <option value="lowestPass">Lowest Pass % First</option>
                <option value="mostArrears">Most Failures / AB First</option>
              </select>
            </label>
          ) : (
            <div className="grid grid-cols-2 gap-2">
              <label className="flex flex-col gap-1">
                <span className="text-[11px] font-semibold text-light-on-surface-variant">Result</span>
                <select
                  value={paperResultFilter}
                  onChange={(e) => {
                    const val = e.target.value;
                    commitQuery({ res: val !== 'ANY' ? val : undefined, ppage: undefined });
                  }}
                  className="w-full px-2.5 py-2 text-xs rounded-lg bg-light-surface-container-lowest border border-light-outline-variant text-light-on-surface"
                >
                  <option value="ANY">Any</option>
                  <option value="Pass">Pass</option>
                  <option value="Fail">Fail</option>
                  <option value="AB">Absent</option>
                </select>
              </label>
              <label className="flex flex-col gap-1">
                <span className="text-[11px] font-semibold text-light-on-surface-variant">Mode</span>
                <select
                  value={clearedFilter}
                  onChange={(e) => {
                    const val = e.target.value;
                    commitQuery({ mode: val !== 'ANY' ? val : undefined, ppage: undefined });
                  }}
                  className="w-full px-2.5 py-2 text-xs rounded-lg bg-light-surface-container-lowest border border-light-outline-variant text-light-on-surface"
                >
                  <option value="ANY">Any</option>
                  <option value="Regular">Regular</option>
                  <option value="Supplementary">Supp</option>
                  <option value="Revaluation">RV</option>
                </select>
              </label>
            </div>
          )}
        </div>
      </section>

      {/* VIEW 1: STUDENT SUMMARY (DEFAULT) */}
      {viewMode === 'students' && (
        <section
          aria-label="Student results summary"
          className="bg-light-surface-container-lowest border border-light-outline-variant rounded-xl overflow-hidden"
        >
          <div className="overflow-x-auto">
            <table className="w-full border-collapse text-left">
              <thead>
                <tr className="bg-light-surface-container-low border-b border-light-outline-variant text-[11px] font-semibold uppercase tracking-wider text-light-on-surface-variant">
                  <th scope="col" className="py-3 px-4 w-8" />
                  <th scope="col" className="py-3 px-3">Student & Cohort</th>
                  <th scope="col" className="py-3 px-3">Semesters Archived</th>
                  <th scope="col" className="py-3 px-3 text-right">CGPA & Class</th>
                  <th scope="col" className="py-3 px-3">Standing</th>
                  <th scope="col" className="py-3 px-4 text-right">Actions</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-light-outline-variant text-xs">
                {isLoadingRecords && results.length === 0 ? (
                  <TableSkeletonRows
                    rows={6}
                    cols={6}
                    label="Loading examination results from RGIL server..."
                  />
                ) : pagedStudents.length === 0 ? (
                  <tr>
                    <td
                      colSpan={6}
                      className="px-6 py-12 text-center text-sm text-light-on-surface-variant"
                    >
                      No student results match the selected filters.
                    </td>
                  </tr>
                ) : (
                  pagedStudents.map((g) => {
                    const isExpanded = expandedStudentId === g.studentId;
                    const activeSemNum =
                      selectedSemByStudent[g.studentId] ??
                      (semesterFilter !== 'ALL'
                        ? semesterFilter
                        : g.semesters[g.semesters.length - 1]?.semester);
                    const activeSem =
                      g.semesters.find((s) => s.semester === activeSemNum) || g.semesters[0];

                    return (
                      <React.Fragment key={g.studentId}>
                        <tr
                          data-nav-row-id={g.studentId}
                          onClick={() =>
                            commitQuery({
                              expStu: isExpanded ? undefined : g.studentId,
                              expSem: isExpanded ? undefined : activeSem?.semester,
                            })
                          }
                          className={`transition-colors cursor-pointer ${
                            isExpanded
                              ? 'bg-light-surface-container-low'
                              : 'hover:bg-light-surface-container-low/60'
                          }`}
                        >
                          <td className="py-3.5 pl-4 pr-1 text-light-on-surface-variant">
                            <span
                              className="material-symbols-outlined text-[18px] align-middle transition-transform"
                              aria-hidden="true"
                            >
                              {isExpanded ? 'expand_more' : 'chevron_right'}
                            </span>
                          </td>
                          <td className="py-3.5 px-3">
                            <div className="flex flex-col">
                              <span className="font-semibold text-light-on-surface text-sm">
                                {g.studentName}
                              </span>
                              <span className="text-[11px] text-light-on-surface-variant mt-0.5 tabular-nums">
                                <span className="font-mono text-light-primary font-medium">
                                  {g.regNo}
                                </span>
                                {' · '}
                                {g.course}
                                {g.batch ? ` · ${g.batch}` : ''}
                              </span>
                            </div>
                          </td>
                          <td className="py-3.5 px-3 tabular-nums">
                            <p className="font-semibold text-light-on-surface">
                              {g.semestersCount} of {g.totalSemesters} semesters
                            </p>
                            <p className="text-[11px] text-light-on-surface-variant mt-0.5">
                              {g.semesters.map((s) => `S${s.semester}`).join(', ')} · {g.papersCount} papers
                            </p>
                          </td>
                          <td className="py-3.5 px-3 text-right tabular-nums">
                            <p className="font-bold text-sm text-light-on-surface">
                              {g.cgpa.toFixed(2)}
                            </p>
                            <p className="text-[11px] text-light-on-surface-variant mt-0.5">
                              {g.studentClass}
                            </p>
                          </td>
                          <td className="py-3.5 px-3">
                            {g.status === 'Discontinued' ? (
                              <span className="inline-flex items-center gap-1.5 font-semibold text-light-error">
                                <span className="h-1.5 w-1.5 rounded-full bg-light-error" />
                                Discontinued
                              </span>
                            ) : g.arrearsCount === 0 ? (
                              <span className="inline-flex items-center gap-1.5 font-semibold text-success">
                                <span className="h-1.5 w-1.5 rounded-full bg-success" />
                                All Clear
                              </span>
                            ) : (
                              <span className="inline-flex items-center gap-1.5 font-semibold text-light-error tabular-nums">
                                <span className="h-1.5 w-1.5 rounded-full bg-light-error" />
                                {g.arrearsCount} {g.arrearsCount === 1 ? 'Arrear' : 'Arrears'}
                              </span>
                            )}
                          </td>
                          <td className="py-3.5 px-4 text-right whitespace-nowrap">
                            <div
                              className="inline-flex items-center gap-3"
                              onClick={(e) => e.stopPropagation()}
                            >
                              <button
                                type="button"
                                onClick={() =>
                                  navigate('student-details', {
                                    studentId: g.studentId,
                                    rowId: g.studentId,
                                    peerStudentIds: studentGroups.map((item) => item.studentId),
                                  })
                                }
                                className="font-semibold text-light-primary hover:underline cursor-pointer"
                              >
                                Full Memo
                              </button>
                              {canEdit && (
                                <button
                                  type="button"
                                  onClick={() =>
                                    setModalState({
                                      open: true,
                                      studentId: g.studentId,
                                      semester: activeSem?.semester,
                                    })
                                  }
                                  className="font-semibold text-light-on-surface-variant hover:text-light-on-surface cursor-pointer"
                                >
                                  Edit
                                </button>
                              )}
                            </div>
                          </td>
                        </tr>

                        {/* Expanded Semester-by-Semester Drilldown */}
                        {isExpanded && activeSem && (
                          <tr className="bg-light-surface-container-low/70">
                            <td colSpan={6} className="px-6 py-4">
                              {/* Semester Selector Strip */}
                              <div className="flex flex-wrap items-center justify-between gap-3 mb-3">
                                <div className="flex flex-wrap items-center gap-2">
                                  {g.semesters.map((sem) => {
                                    const isSelected = sem.semester === activeSem.semester;
                                    const semArrears = sem.failed + sem.absent;
                                    return (
                                      <button
                                        key={sem.semester}
                                        type="button"
                                        onClick={() => {
                                          setSelectedSemByStudent((prev) => ({
                                            ...prev,
                                            [g.studentId]: sem.semester,
                                          }));
                                          commitQuery({
                                            expStu: g.studentId,
                                            expSem: sem.semester,
                                          });
                                        }}
                                        className={`px-3 py-2 rounded-lg border text-left transition-colors cursor-pointer ${
                                          isSelected
                                            ? 'bg-light-primary text-light-on-primary border-light-primary'
                                            : 'bg-light-surface-container-lowest text-light-on-surface border-light-outline-variant hover:border-light-primary'
                                        }`}
                                      >
                                        <div className="flex items-center gap-2">
                                          <span className="font-bold text-xs">
                                            Sem {ROMAN_SEM[sem.semester] || sem.semester}
                                          </span>
                                          <span
                                            className={`text-[11px] font-mono tabular-nums ${
                                              isSelected
                                                ? 'text-light-on-primary/90'
                                                : 'text-light-on-surface-variant'
                                            }`}
                                          >
                                            SGPA {sem.sgpa.toFixed(2)}
                                          </span>
                                        </div>
                                        <p
                                          className={`text-[10px] mt-0.5 tabular-nums ${
                                            isSelected
                                              ? 'text-light-on-primary/80'
                                              : semArrears > 0
                                                ? 'text-light-error font-semibold'
                                                : 'text-success'
                                          }`}
                                        >
                                          {sem.passed}/{sem.papers.length} passed
                                          {semArrears > 0 ? ` · ${semArrears} fail/AB` : ''}
                                        </p>
                                      </button>
                                    );
                                  })}
                                </div>

                                {canEdit && (
                                  <button
                                    type="button"
                                    onClick={() =>
                                      setModalState({
                                        open: true,
                                        studentId: g.studentId,
                                        semester: activeSem.semester,
                                      })
                                    }
                                    className="px-3 py-1.5 rounded-lg border border-light-outline-variant bg-light-surface-container-lowest text-xs font-semibold text-light-primary hover:bg-light-surface-container cursor-pointer"
                                  >
                                    Edit Sem {ROMAN_SEM[activeSem.semester] || activeSem.semester} Marks
                                  </button>
                                )}
                              </div>

                              {/* Selected Semester Paper Table */}
                              <div className="overflow-x-auto border border-light-outline-variant rounded-lg bg-light-surface-container-lowest">
                                <table className="w-full text-xs">
                                  <thead className="bg-light-surface-container-low text-light-on-surface-variant border-b border-light-outline-variant">
                                    <tr>
                                      <th className="py-2 px-3 text-left font-semibold w-28">
                                        Paper Code
                                      </th>
                                      <th className="py-2 px-3 text-left font-semibold">Subject</th>
                                      <th className="py-2 px-3 text-right font-semibold w-24">
                                        Int / Ext
                                      </th>
                                      <th className="py-2 px-3 text-right font-semibold w-24">
                                        Total
                                      </th>
                                      <th className="py-2 px-3 text-right font-semibold w-16">
                                        Grade
                                      </th>
                                      <th className="py-2 px-3 text-left font-semibold w-40">
                                        Cleared Through
                                      </th>
                                      <th className="py-2 px-3 text-left font-semibold w-20">
                                        Status
                                      </th>
                                    </tr>
                                  </thead>
                                  <tbody className="divide-y divide-light-outline-variant/60">
                                    {activeSem.papers.map((p) => (
                                      <tr key={p.id}>
                                        <td className="py-2 px-3 font-mono text-[11px] text-light-on-surface-variant">
                                          {p.paperCode}
                                        </td>
                                        <td className="py-2 px-3 text-light-on-surface font-medium">
                                          {p.subject}
                                        </td>
                                        <td className="py-2 px-3 text-right font-mono tabular-nums text-light-on-surface-variant">
                                          {p.status === 'AB'
                                            ? '—'
                                            : `${p.internalMarks} + ${p.externalMarks}`}
                                        </td>
                                        <td
                                          className={`py-2 px-3 text-right font-mono font-semibold tabular-nums ${
                                            p.status === 'Pass'
                                              ? 'text-light-on-surface'
                                              : 'text-light-error'
                                          }`}
                                        >
                                          {p.status === 'AB' ? 'AB' : `${p.totalMarks} / 100`}
                                        </td>
                                        <td
                                          className={`py-2 px-3 text-right font-mono font-semibold ${
                                            p.status === 'Pass'
                                              ? 'text-light-on-surface'
                                              : 'text-light-error'
                                          }`}
                                        >
                                          {p.grade}
                                        </td>
                                        <td className="py-2 px-3 text-light-on-surface-variant">
                                          {p.clearedThrough === 'Not cleared'
                                            ? 'Not cleared'
                                            : `${p.clearedThrough} · ${p.clearedDate}`}
                                        </td>
                                        <td className="py-2 px-3">
                                          <span
                                            className={`font-semibold ${
                                              p.status === 'Pass'
                                                ? 'text-success'
                                                : 'text-light-error'
                                            }`}
                                          >
                                            {p.status}
                                          </span>
                                        </td>
                                      </tr>
                                    ))}
                                  </tbody>
                                </table>
                              </div>
                            </td>
                          </tr>
                        )}
                      </React.Fragment>
                    );
                  })
                )}
              </tbody>
            </table>
          </div>

          <footer className="px-4 py-3 border-t border-light-outline-variant bg-light-surface-container-low flex items-center justify-between gap-4">
            <span className="text-xs text-light-on-surface-variant tabular-nums">
              Showing {studentGroups.length === 0 ? 0 : studentStartIdx + 1}–
              {Math.min(studentStartIdx + STUDENTS_PAGE_SIZE, studentGroups.length)} of{' '}
              {studentGroups.length.toLocaleString()} students
            </span>
            <div className="flex items-center gap-2">
              <button
                type="button"
                disabled={safeStudentPage <= 1}
                onClick={() => {
                  const nextP = Math.max(1, safeStudentPage - 1);
                  commitQuery({ page: nextP > 1 ? nextP : undefined });
                }}
                className={`px-3 py-1 rounded-md border border-light-outline-variant text-xs font-semibold ${
                  safeStudentPage <= 1
                    ? 'bg-light-surface-container text-light-on-surface-variant cursor-not-allowed'
                    : 'bg-light-surface-container-lowest text-light-primary hover:bg-light-surface-container cursor-pointer'
                }`}
              >
                Previous
              </button>
              <span className="text-xs text-light-on-surface-variant tabular-nums">
                Page {safeStudentPage} / {totalStudentPages}
              </span>
              <button
                type="button"
                disabled={safeStudentPage >= totalStudentPages}
                onClick={() => {
                  const nextP = Math.min(totalStudentPages, safeStudentPage + 1);
                  commitQuery({ page: nextP > 1 ? nextP : undefined });
                }}
                className={`px-3 py-1 rounded-md border border-light-outline-variant text-xs font-semibold ${
                  safeStudentPage >= totalStudentPages
                    ? 'bg-light-surface-container text-light-on-surface-variant cursor-not-allowed'
                    : 'bg-light-surface-container-lowest text-light-primary hover:bg-light-surface-container cursor-pointer'
                }`}
              >
                Next
              </button>
            </div>
          </footer>
        </section>
      )}

      {/* VIEW 2: BY SEMESTER & SUBJECT */}
      {viewMode === 'subjects' && (
        <div className="flex flex-col gap-4">
          {/* Semester Performance Strip */}
          {semesterCards.length > 0 && (
            <section aria-label="Semester performance overview">
              <div className="flex items-center justify-between mb-2">
                <h2 className="text-xs font-bold uppercase tracking-wider text-light-on-surface-variant">
                  Semester Overview (click any semester to focus)
                </h2>
                {semesterFilter !== 'ALL' && (
                  <button
                    type="button"
                    onClick={() => commitQuery({ sem: undefined, page: undefined, ppage: undefined })}
                    className="text-xs font-semibold text-light-primary hover:underline cursor-pointer"
                  >
                    Show all semesters
                  </button>
                )}
              </div>
              <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-5 gap-3">
                {semesterCards.map((sc) => {
                  const isActive = semesterFilter === sc.semester;
                  return (
                    <button
                      key={sc.semester}
                      type="button"
                      onClick={() =>
                        commitQuery({
                          sem: isActive ? undefined : sc.semester,
                          page: undefined,
                          ppage: undefined,
                        })
                      }
                      className={`p-3.5 rounded-xl border text-left transition-colors cursor-pointer ${
                        isActive
                          ? 'bg-light-primary text-light-on-primary border-light-primary'
                          : 'bg-light-surface-container-lowest text-light-on-surface border-light-outline-variant hover:border-light-primary'
                      }`}
                    >
                      <div className="flex items-baseline justify-between gap-2">
                        <span className="text-xs font-bold">
                          Semester {ROMAN_SEM[sc.semester] || sc.semester}
                        </span>
                        <span
                          className={`text-sm font-bold tabular-nums ${
                            isActive
                              ? 'text-light-on-primary'
                              : sc.passPct >= 80
                                ? 'text-success'
                                : sc.passPct >= 60
                                  ? 'text-warning'
                                  : 'text-light-error'
                          }`}
                        >
                          {sc.passPct}%
                        </span>
                      </div>
                      <p
                        className={`text-[11px] mt-1 tabular-nums ${
                          isActive
                            ? 'text-light-on-primary/85'
                            : 'text-light-on-surface-variant'
                        }`}
                      >
                        {sc.studentsCount} students · Avg {sc.avgMarks}/100
                      </p>
                      <div
                        className={`mt-2 h-1.5 w-full rounded-full overflow-hidden ${
                          isActive ? 'bg-white/25' : 'bg-light-surface-container'
                        }`}
                      >
                        <div
                          className={`h-full rounded-full ${
                            isActive
                              ? 'bg-white'
                              : sc.passPct >= 80
                                ? 'bg-success'
                                : sc.passPct >= 60
                                  ? 'bg-warning'
                                  : 'bg-light-error'
                          }`}
                          style={{ width: `${Math.min(100, Math.max(0, sc.passPct))}%` }}
                        />
                      </div>
                    </button>
                  );
                })}
              </div>
            </section>
          )}

          {/* Subject-Wise Table */}
          <section
            aria-label="Subject performance breakdown"
            className="bg-light-surface-container-lowest border border-light-outline-variant rounded-xl overflow-hidden"
          >
            <div className="overflow-x-auto">
              <table className="w-full border-collapse text-left">
                <thead>
                  <tr className="bg-light-surface-container-low border-b border-light-outline-variant text-[11px] font-semibold uppercase tracking-wider text-light-on-surface-variant">
                    <th scope="col" className="py-3 px-4 w-8" />
                    <th scope="col" className="py-3 px-3 w-20">Sem</th>
                    <th scope="col" className="py-3 px-3">Subject & Code</th>
                    <th scope="col" className="py-3 px-3 text-right">Appeared</th>
                    <th scope="col" className="py-3 px-3 text-right">Passed</th>
                    <th scope="col" className="py-3 px-3 text-right">Fail / AB</th>
                    <th scope="col" className="py-3 px-3 w-44">Pass Rate</th>
                    <th scope="col" className="py-3 px-4 text-right">Avg Marks</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-light-outline-variant text-xs">
                  {subjectGroups.length === 0 ? (
                    <tr>
                      <td
                        colSpan={8}
                        className="px-6 py-12 text-center text-sm text-light-on-surface-variant"
                      >
                        No subjects match the selected filters.
                      </td>
                    </tr>
                  ) : (
                    subjectGroups.map((sg) => {
                      const isOpen = expandedSubjectKey === sg.key;
                      const failTotal = sg.failed + sg.absent;
                      return (
                        <React.Fragment key={sg.key}>
                          <tr
                            data-nav-row-id={sg.key}
                            onClick={() =>
                              commitQuery({ expSubj: isOpen ? undefined : sg.key })
                            }
                            className={`cursor-pointer transition-colors ${
                              isOpen
                                ? 'bg-light-surface-container-low'
                                : 'hover:bg-light-surface-container-low/60'
                            }`}
                          >
                            <td className="py-3 pl-4 pr-1 text-light-on-surface-variant">
                              <span
                                className="material-symbols-outlined text-[18px] align-middle"
                                aria-hidden="true"
                              >
                                {isOpen ? 'expand_more' : 'chevron_right'}
                              </span>
                            </td>
                            <td className="py-3 px-3 font-mono font-semibold text-light-primary tabular-nums">
                              Sem {ROMAN_SEM[sg.semester] || sg.semester}
                            </td>
                            <td className="py-3 px-3">
                              <p className="font-semibold text-light-on-surface">{sg.subject}</p>
                              <p className="text-[11px] font-mono text-light-on-surface-variant">
                                {sg.paperCode}
                              </p>
                            </td>
                            <td className="py-3 px-3 text-right font-mono tabular-nums text-light-on-surface">
                              {sg.appeared}
                            </td>
                            <td className="py-3 px-3 text-right font-mono tabular-nums text-success font-semibold">
                              {sg.passed}
                            </td>
                            <td
                              className={`py-3 px-3 text-right font-mono tabular-nums font-semibold ${
                                failTotal > 0 ? 'text-light-error' : 'text-light-on-surface-variant'
                              }`}
                            >
                              {failTotal}
                              {sg.absent > 0 ? ` (${sg.absent} AB)` : ''}
                            </td>
                            <td className="py-3 px-3">
                              <div className="flex items-center gap-2">
                                <div className="flex-1 h-1.5 rounded-full bg-light-surface-container overflow-hidden">
                                  <div
                                    className={`h-full rounded-full ${
                                      sg.passPct >= 80
                                        ? 'bg-success'
                                        : sg.passPct >= 60
                                          ? 'bg-warning'
                                          : 'bg-light-error'
                                    }`}
                                    style={{ width: `${Math.min(100, sg.passPct)}%` }}
                                  />
                                </div>
                                <span className="font-mono font-semibold tabular-nums w-12 text-right">
                                  {sg.passPct}%
                                </span>
                              </div>
                            </td>
                            <td className="py-3 px-4 text-right font-mono tabular-nums font-semibold text-light-on-surface">
                              {sg.avgMarks} / 100
                            </td>
                          </tr>

                          {isOpen && (
                            <tr className="bg-light-surface-container-low/70">
                              <td colSpan={8} className="px-6 py-4">
                                <p className="text-[11px] font-semibold text-light-on-surface-variant mb-2">
                                  Students in {sg.subject} ({sg.rows.length} — failed & absent listed first)
                                </p>
                                <div className="overflow-x-auto max-h-72 border border-light-outline-variant rounded-lg bg-light-surface-container-lowest">
                                  <table className="w-full text-xs">
                                    <thead className="bg-light-surface-container-low text-light-on-surface-variant sticky top-0 border-b border-light-outline-variant">
                                      <tr>
                                        <th className="py-2 px-3 text-left font-semibold">Register No.</th>
                                        <th className="py-2 px-3 text-left font-semibold">Student Name</th>
                                        <th className="py-2 px-3 text-right font-semibold">Marks</th>
                                        <th className="py-2 px-3 text-right font-semibold">Grade</th>
                                        <th className="py-2 px-3 text-left font-semibold">Mode</th>
                                        <th className="py-2 px-3 text-left font-semibold">Status</th>
                                      </tr>
                                    </thead>
                                    <tbody className="divide-y divide-light-outline-variant/60">
                                      {sg.rows.map((r) => (
                                        <tr
                                          key={r.id}
                                          data-nav-row-id={r.id}
                                          onClick={() =>
                                            navigate('student-details', {
                                              studentId: r.studentId,
                                              rowId: r.id,
                                              peerStudentIds: Array.from(
                                                new Set(sg.rows.map((item) => item.studentId)),
                                              ),
                                            })
                                          }
                                          className="hover:bg-light-surface-container-low cursor-pointer"
                                        >
                                          <td className="py-2 px-3 font-mono text-light-primary tabular-nums">
                                            {r.regNo}
                                          </td>
                                          <td className="py-2 px-3 text-light-on-surface font-medium">
                                            {r.studentName}
                                          </td>
                                          <td
                                            className={`py-2 px-3 text-right font-mono tabular-nums ${
                                              r.status === 'Pass'
                                                ? 'text-light-on-surface'
                                                : 'text-light-error font-semibold'
                                            }`}
                                          >
                                            {r.status === 'AB' ? 'AB' : `${r.totalMarks} / 100`}
                                          </td>
                                          <td className="py-2 px-3 text-right font-mono">{r.grade}</td>
                                          <td className="py-2 px-3 text-light-on-surface-variant">
                                            {r.clearedThrough}
                                          </td>
                                          <td className="py-2 px-3">
                                            <span
                                              className={`font-semibold ${
                                                r.status === 'Pass'
                                                  ? 'text-success'
                                                  : 'text-light-error'
                                              }`}
                                            >
                                              {r.status}
                                            </span>
                                          </td>
                                        </tr>
                                      ))}
                                    </tbody>
                                  </table>
                                </div>
                              </td>
                            </tr>
                          )}
                        </React.Fragment>
                      );
                    })
                  )}
                </tbody>
              </table>
            </div>
          </section>
        </div>
      )}

      {/* VIEW 3: DETAILED PAPER LEDGER */}
      {viewMode === 'papers' && (
        <section
          aria-label="All paper results ledger"
          className="bg-light-surface-container-lowest border border-light-outline-variant rounded-xl overflow-hidden"
        >
          <div className="overflow-x-auto">
            <table className="w-full border-collapse text-left">
              <thead>
                <tr className="bg-light-surface-container-low border-b border-light-outline-variant text-[11px] font-semibold uppercase tracking-wider text-light-on-surface-variant">
                  <th scope="col" className="py-3 px-4">Register No.</th>
                  <th scope="col" className="py-3 px-3">Student</th>
                  <th scope="col" className="py-3 px-3">Sem</th>
                  <th scope="col" className="py-3 px-3">Paper</th>
                  <th scope="col" className="py-3 px-3 text-right">Marks</th>
                  <th scope="col" className="py-3 px-3 text-right">Grade</th>
                  <th scope="col" className="py-3 px-3">Cleared Through</th>
                  <th scope="col" className="py-3 px-3">Status</th>
                  {canEdit && (
                    <th scope="col" className="py-3 px-4 text-right">Edit</th>
                  )}
                </tr>
              </thead>
              <tbody className="divide-y divide-light-outline-variant text-xs">
                {pagedPapers.length === 0 ? (
                  <tr>
                    <td
                      colSpan={canEdit ? 9 : 8}
                      className="px-6 py-10 text-center text-sm text-light-on-surface-variant"
                    >
                      No paper results match the current filters.
                    </td>
                  </tr>
                ) : (
                  pagedPapers.map((r) => (
                    <tr
                      key={r.id}
                      data-nav-row-id={r.id}
                      onClick={() =>
                        navigate('student-details', {
                          studentId: r.studentId,
                          rowId: r.id,
                          peerStudentIds: Array.from(
                            new Set(paperLedgerRows.map((item) => item.studentId)),
                          ),
                        })
                      }
                      className="hover:bg-light-surface-container-low/60 transition-colors cursor-pointer"
                    >
                      <td className="py-3 px-4 font-mono text-light-primary tabular-nums">
                        {r.regNo}
                      </td>
                      <td className="py-3 px-3 text-light-on-surface font-medium">
                        {r.studentName}
                      </td>
                      <td className="py-3 px-3 font-mono text-light-on-surface-variant tabular-nums">
                        Sem {r.semester}
                      </td>
                      <td className="py-3 px-3 text-light-on-surface">
                        <span>{r.subject}</span>
                        <span className="text-[11px] text-light-on-surface-variant font-mono ml-1.5">
                          ({r.paperCode})
                        </span>
                      </td>
                      <td
                        className={`py-3 px-3 font-mono text-right tabular-nums ${
                          r.status === 'Pass' ? 'text-light-on-surface' : 'text-light-error font-semibold'
                        }`}
                      >
                        {r.status === 'AB' ? 'AB' : `${r.totalMarks} / 100`}
                      </td>
                      <td
                        className={`py-3 px-3 font-mono text-right font-semibold ${
                          r.status === 'Pass' ? 'text-light-on-surface' : 'text-light-error'
                        }`}
                      >
                        {r.grade}
                      </td>
                      <td className="py-3 px-3 text-light-on-surface-variant">
                        {r.clearedThrough === 'Not cleared'
                          ? 'Not cleared'
                          : `${r.clearedThrough} · ${r.clearedDate}`}
                      </td>
                      <td className="py-3 px-3">
                        <span
                          className={`font-semibold ${
                            r.status === 'Pass' ? 'text-success' : 'text-light-error'
                          }`}
                        >
                          {r.status}
                        </span>
                      </td>
                      {canEdit && (
                        <td className="py-3 px-4 text-right">
                          <button
                            type="button"
                            onClick={(e) => {
                              e.stopPropagation();
                              setModalState({
                                open: true,
                                studentId: r.studentId,
                                semester: r.semester,
                              });
                            }}
                            className="font-semibold text-light-primary hover:underline cursor-pointer"
                          >
                            Edit
                          </button>
                        </td>
                      )}
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>

          <footer className="px-4 py-3 border-t border-light-outline-variant bg-light-surface-container-low flex items-center justify-between gap-4">
            <span className="text-xs text-light-on-surface-variant tabular-nums">
              Showing {paperLedgerRows.length === 0 ? 0 : paperStartIdx + 1}–
              {Math.min(paperStartIdx + PAPERS_PAGE_SIZE, paperLedgerRows.length)} of{' '}
              {paperLedgerRows.length.toLocaleString()} paper records
            </span>
            <div className="flex items-center gap-2">
              <button
                type="button"
                disabled={safePaperPage <= 1}
                onClick={() => {
                  const nextP = Math.max(1, safePaperPage - 1);
                  commitQuery({ ppage: nextP > 1 ? nextP : undefined });
                }}
                className={`px-3 py-1 rounded-md border border-light-outline-variant text-xs font-semibold ${
                  safePaperPage <= 1
                    ? 'bg-light-surface-container text-light-on-surface-variant cursor-not-allowed'
                    : 'bg-light-surface-container-lowest text-light-primary hover:bg-light-surface-container cursor-pointer'
                }`}
              >
                Previous
              </button>
              <span className="text-xs text-light-on-surface-variant tabular-nums">
                Page {safePaperPage} / {totalPaperPages}
              </span>
              <button
                type="button"
                disabled={safePaperPage >= totalPaperPages}
                onClick={() => {
                  const nextP = Math.min(totalPaperPages, safePaperPage + 1);
                  commitQuery({ ppage: nextP > 1 ? nextP : undefined });
                }}
                className={`px-3 py-1 rounded-md border border-light-outline-variant text-xs font-semibold ${
                  safePaperPage >= totalPaperPages
                    ? 'bg-light-surface-container text-light-on-surface-variant cursor-not-allowed'
                    : 'bg-light-surface-container-lowest text-light-primary hover:bg-light-surface-container cursor-pointer'
                }`}
              >
                Next
              </button>
            </div>
          </footer>
        </section>
      )}

      {/* Archive Safety Note */}
      <p className="text-[11px] text-light-on-surface-variant flex items-center gap-1.5">
        <span className="material-symbols-outlined text-[15px] text-success" aria-hidden="true">
          verified_user
        </span>
        Local Archive Protection: Fetched semester results are stored permanently in your local SQLite database and are never deleted or downgraded even if older links are removed from the university portal.
      </p>

      <AddResultModal
        open={modalState.open}
        onClose={() => setModalState({ open: false })}
        initialStudentId={modalState.studentId}
        initialSemester={modalState.semester}
      />
    </div>
  );
};
