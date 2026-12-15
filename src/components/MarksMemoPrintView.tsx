import React, { useEffect, useMemo, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  courseKeyOf,
  extractPaperNoFromCode,
  gradeFromMarks,
  resolvePaperMaxMarks,
} from '../data/aknuCatalog';
import type { PaperResultRecord, StudentRecord } from '../types/academic';
import { semesterToRoman } from '../utils/readmission';

export interface MarksMemoSemester {
  semester: number;
  session: string;
  papers: PaperResultRecord[];
  credits: number;
  marksObtained: number;
  maxMarks: number;
  sgpa: string;
  arrears: number;
  passed: boolean;
}

interface MarksMemoPrintViewProps {
  open: boolean;
  onClose: () => void;
  student: StudentRecord;
  semesterSummaries: MarksMemoSemester[];
  initialScope?: string;
}

function isServerPhotoUrl(raw?: string): boolean {
  const trimmed = String(raw ?? '').trim();
  return /^\/api\/students\/[a-zA-Z0-9_%-]+\/photo(?:\?v=\d+)?$/.test(trimmed);
}

function formatIssueDate(): string {
  return new Date().toLocaleDateString('en-IN', {
    day: '2-digit',
    month: 'short',
    year: 'numeric',
  });
}

function resolveGradePoint(
  paper: PaperResultRecord,
  regNo: string,
  batch: string,
): number {
  if (paper.status !== 'Pass') return 0;
  if (typeof paper.gradePoint === 'number' && paper.gradePoint > 0) {
    return paper.gradePoint;
  }
  return gradeFromMarks(paper.totalMarks, regNo, batch, false).gradePoint;
}

export const MarksMemoPrintView: React.FC<MarksMemoPrintViewProps> = ({
  open,
  onClose,
  student,
  semesterSummaries,
  initialScope = 'all',
}) => {
  const [scope, setScope] = useState<string>(initialScope);
  const [photoFailed, setPhotoFailed] = useState(false);

  // Order chronologically (Sem 1 -> Sem N) like an official university CMM
  const chronologicalSemesters = useMemo(
    () => [...semesterSummaries].sort((a, b) => a.semester - b.semester),
    [semesterSummaries],
  );

  useEffect(() => {
    if (!open) return;
    setScope(initialScope);
    setPhotoFailed(false);
  }, [open, initialScope, student.id]);

  useEffect(() => {
    if (!open) return;
    document.body.classList.add('cmm-print-active');
    const handleKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', handleKey);
    return () => {
      document.body.classList.remove('cmm-print-active');
      window.removeEventListener('keydown', handleKey);
    };
  }, [open, onClose]);

  const includedSemesters = useMemo(() => {
    if (scope === 'all') return chronologicalSemesters;
    const semNum = Number(scope);
    return chronologicalSemesters.filter((s) => s.semester === semNum);
  }, [chronologicalSemesters, scope]);

  const courseKey = courseKeyOf(student.course, student.regNo);

  const totals = useMemo(() => {
    let totalMax = 0;
    let totalObtained = 0;
    let totalCredits = 0;
    let earnedCredits = 0;
    let weightedPoints = 0;
    let totalArrears = 0;
    let totalPapers = 0;

    for (const sem of includedSemesters) {
      totalMax += sem.maxMarks;
      totalObtained += sem.marksObtained;
      totalCredits += sem.credits;
      totalArrears += sem.arrears;
      totalPapers += sem.papers.length;
      for (const p of sem.papers) {
        if (p.status === 'Pass') {
          earnedCredits += p.credits;
          weightedPoints +=
            p.credits * resolveGradePoint(p, student.regNo, student.batch);
        }
      }
    }

    const percentage =
      totalMax > 0 ? ((totalObtained / totalMax) * 100).toFixed(2) : '0.00';
    const computedGpa =
      totalCredits > 0 ? Math.min(10, weightedPoints / totalCredits).toFixed(2) : '0.00';
    const displayGpa =
      scope === 'all' && student.cgpa > 0
        ? student.cgpa.toFixed(2)
        : computedGpa;

    let overallResult = 'NO RESULTS';
    if (student.status === 'Discontinued') {
      overallResult = 'DISCONTINUED';
    } else if (totalPapers > 0) {
      overallResult = totalArrears === 0 ? 'PASS' : 'FAIL (ARREARS)';
    }

    return {
      totalMax,
      totalObtained,
      totalCredits,
      earnedCredits,
      totalArrears,
      totalPapers,
      percentage,
      displayGpa,
      overallResult,
    };
  }, [includedSemesters, scope, student.batch, student.cgpa, student.regNo, student.status]);

  if (!open) return null;

  const isConsolidated = scope === 'all';
  const selectedSingleSem = !isConsolidated ? includedSemesters[0] : null;
  const issueDate = formatIssueDate();
  const memoSerial = `RGIL/CMM/${student.regNo}/${new Date().getFullYear()}`;
  const semRangeLabel = isConsolidated
    ? includedSemesters.length === 0
      ? 'No semesters entered'
      : includedSemesters.length === 1
        ? `Semester ${semesterToRoman(includedSemesters[0].semester)}`
        : `Semesters ${semesterToRoman(includedSemesters[0].semester)} to ${semesterToRoman(
            includedSemesters[includedSemesters.length - 1].semester,
          )} (${includedSemesters.length} Semesters)`
    : selectedSingleSem
      ? `Semester ${semesterToRoman(selectedSingleSem.semester)} (${selectedSingleSem.session})`
      : `Semester ${scope}`;

  const showPhoto = isServerPhotoUrl(student.passportPhotoUrl) && !photoFailed;
  const quotaSpecialText = [
    student.admissionCategory || '',
    student.specialCategory && student.specialCategory !== 'None'
      ? student.specialCategory
      : '',
  ]
    .filter(Boolean)
    .join(' · ') || '—';

  const modalContent = (
    <div
      id="cmm-print-portal"
      role="dialog"
      aria-modal="true"
      aria-labelledby="cmm-preview-title"
      className="fixed inset-0 z-50 flex flex-col bg-[#1B1B1E]/65 backdrop-blur-[1px]"
    >
      {/* Interactive Preview Toolbar (hidden when printing) */}
      <div className="no-print flex flex-wrap items-center justify-between gap-3 px-5 py-3 bg-[#1A2142] text-white border-b border-white/15 shrink-0">
        <div className="flex items-center gap-3 min-w-0">
          <span className="material-symbols-outlined text-[22px] text-[#E6C97A]" aria-hidden="true">
            workspace_premium
          </span>
          <div className="min-w-0">
            <h2 id="cmm-preview-title" className="font-headline text-title-md text-white truncate">
              Official Marks Memorandum (CMM) — A4 Print Preview
            </h2>
            <p className="font-body text-[12px] text-white/75 truncate">
              {student.fullName} · Reg. {student.regNo} · Formatted for A4 Portrait
            </p>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2.5">
          <label className="flex items-center gap-2">
            <span className="font-label text-label-sm text-white/80 uppercase">Memo Type</span>
            <select
              value={scope}
              onChange={(e) => setScope(e.target.value)}
              className="px-2.5 py-1.5 rounded-sm bg-white text-[#1B1B1E] font-body text-body-md border border-white/30"
            >
              <option value="all">
                Consolidated Marks Memo (All {chronologicalSemesters.length} Semesters)
              </option>
              {chronologicalSemesters.map((s) => (
                <option key={s.semester} value={String(s.semester)}>
                  Semester {semesterToRoman(s.semester)} Memo ({s.session})
                </option>
              ))}
            </select>
          </label>

          <button
            type="button"
            onClick={() => window.print()}
            className="inline-flex items-center gap-1.5 px-4 py-1.5 rounded-sm bg-[#BFAA6D] text-[#1A2142] hover:bg-[#D2BE82] font-label text-label-md font-semibold cursor-pointer transition-colors"
          >
            <span className="material-symbols-outlined text-[18px]" aria-hidden="true">
              print
            </span>
            <span>Print / Save PDF (A4)</span>
          </button>

          <button
            type="button"
            onClick={onClose}
            aria-label="Close print preview"
            className="inline-flex items-center gap-1 px-3 py-1.5 rounded-sm bg-white/10 hover:bg-white/20 text-white font-label text-label-md cursor-pointer transition-colors"
          >
            <span className="material-symbols-outlined text-[18px]" aria-hidden="true">
              close
            </span>
            <span>Close</span>
          </button>
        </div>
      </div>

      {/* Scrollable A4 Paper Preview Workspace */}
      <div className="cmm-scroll-stage flex-1 overflow-y-auto bg-[#DCD9E0] py-6 px-3 sm:px-6">
        <article
          id="cmm-print-sheet"
          className="mx-auto w-full max-w-[210mm] min-h-[285mm] bg-white text-[#111827] shadow-2xl border border-[#B8BBC6] p-[8mm] sm:p-[10mm] flex flex-col"
        >
          {/* Official Double-Rule Certificate Border */}
          <div className="border-[2px] border-[#1A2142] p-[2.5px] flex-1 flex flex-col">
            <div className="border border-[#1A2142]/60 px-[6mm] py-[5.5mm] flex-1 flex flex-col justify-between gap-4">
              <div className="flex flex-col gap-3.5">
                {/* Top Reference Strip */}
                <div className="flex items-center justify-between text-[10px] font-mono text-[#374151] tracking-wide border-b border-[#1A2142]/25 pb-1.5">
                  <span>MEMO REF: {memoSerial}</span>
                  <span>COLLEGE CODE: 297 · KAKINADA</span>
                  <span>DATE: {issueDate}</span>
                </div>

                {/* Official Institutional Header */}
                <header className="text-center flex flex-col items-center gap-1 pb-2 border-b-[1.5px] border-[#1A2142]">
                  <p className="font-headline text-[12px] font-semibold tracking-[0.16em] uppercase text-[#1A2142]">
                    Adikavi Nannaya University, Rajamahendravaram
                  </p>
                  <h1 className="font-headline text-[19px] sm:text-[21px] font-bold tracking-[0.04em] uppercase text-[#1A2142] leading-tight">
                    Rajiv Gandhi Institute of Law, Kakinada
                  </h1>
                  <p className="font-body text-[10.5px] text-[#4B5563]">
                    Affiliated to Adikavi Nannaya University · Approved by the Bar Council of India, New Delhi
                  </p>
                  <div className="mt-1.5 px-5 py-1 border border-[#1A2142] bg-[#F3F4F9]">
                    <span className="font-headline text-[12.5px] font-bold tracking-[0.12em] uppercase text-[#1A2142]">
                      {isConsolidated
                        ? 'Consolidated Statement of Marks (CMM)'
                        : `Statement of Marks — Semester ${semesterToRoman(
                            selectedSingleSem?.semester || Number(scope) || 1,
                          )}`}
                    </span>
                  </div>
                </header>

                {/* Student Particulars Table + Framed Passport Photograph */}
                <section className="flex items-stretch gap-3">
                  <div className="flex-1 min-w-0">
                    <table className="w-full border-collapse border border-[#1A2142]/75 text-[11px]">
                      <tbody>
                        <tr>
                          <th className="w-[21%] text-left bg-[#F4F5FA] border border-[#1A2142]/45 px-2 py-1.5 font-semibold text-[#1A2142]">
                            Candidate Name
                          </th>
                          <td className="w-[34%] border border-[#1A2142]/45 px-2 py-1.5 font-bold uppercase text-[#111827]">
                            {student.fullName}
                          </td>
                          <th className="w-[19%] text-left bg-[#F4F5FA] border border-[#1A2142]/45 px-2 py-1.5 font-semibold text-[#1A2142]">
                            Register No.
                          </th>
                          <td className="w-[26%] border border-[#1A2142]/45 px-2 py-1.5 font-mono font-bold text-[#1A2142] tabular-nums">
                            {student.regNo}
                          </td>
                        </tr>
                        <tr>
                          <th className="text-left bg-[#F4F5FA] border border-[#1A2142]/45 px-2 py-1.5 font-semibold text-[#1A2142]">
                            Father&apos;s Name
                          </th>
                          <td className="border border-[#1A2142]/45 px-2 py-1.5 uppercase text-[#111827]">
                            {student.fatherName || '—'}
                          </td>
                          <th className="text-left bg-[#F4F5FA] border border-[#1A2142]/45 px-2 py-1.5 font-semibold text-[#1A2142]">
                            Admission No.
                          </th>
                          <td className="border border-[#1A2142]/45 px-2 py-1.5 font-mono text-[#111827] tabular-nums">
                            {student.admissionNo || '—'}
                          </td>
                        </tr>
                        <tr>
                          <th className="text-left bg-[#F4F5FA] border border-[#1A2142]/45 px-2 py-1.5 font-semibold text-[#1A2142]">
                            Course
                          </th>
                          <td className="border border-[#1A2142]/45 px-2 py-1.5 font-semibold text-[#111827]">
                            {student.course}
                          </td>
                          <th className="text-left bg-[#F4F5FA] border border-[#1A2142]/45 px-2 py-1.5 font-semibold text-[#1A2142]">
                            Batch
                          </th>
                          <td className="border border-[#1A2142]/45 px-2 py-1.5 text-[#111827] tabular-nums">
                            {student.batch}
                            {student.originalBatch && student.originalBatch !== student.batch
                              ? ` (Orig. ${student.originalBatch})`
                              : ''}
                          </td>
                        </tr>
                        <tr>
                          <th className="text-left bg-[#F4F5FA] border border-[#1A2142]/45 px-2 py-1.5 font-semibold text-[#1A2142]">
                            Semester(s)
                          </th>
                          <td className="border border-[#1A2142]/45 px-2 py-1.5 text-[#111827]">
                            {semRangeLabel}
                          </td>
                          <th className="text-left bg-[#F4F5FA] border border-[#1A2142]/45 px-2 py-1.5 font-semibold text-[#1A2142]">
                            Quota / Category
                          </th>
                          <td className="border border-[#1A2142]/45 px-2 py-1.5 text-[#111827]">
                            {quotaSpecialText}
                          </td>
                        </tr>
                      </tbody>
                    </table>
                  </div>

                  {/* Passport Photograph Box */}
                  <div className="w-[27mm] min-h-[34mm] border border-[#1A2142]/75 p-0.5 bg-white flex items-center justify-center shrink-0">
                    {showPhoto ? (
                      <img
                        src={student.passportPhotoUrl}
                        alt={student.fullName}
                        onError={() => setPhotoFailed(true)}
                        className="w-full h-[33mm] object-cover object-top"
                      />
                    ) : (
                      <div className="w-full h-[33mm] bg-[#F8F9FC] border border-dashed border-[#9CA3AF] flex flex-col items-center justify-center text-center px-1">
                        <span className="font-label text-[8.5px] uppercase tracking-wider text-[#6B7280] leading-tight">
                          Candidate Photograph
                        </span>
                      </div>
                    )}
                  </div>
                </section>

                {/* Semester-wise Subject Marks & Grades Tables */}
                {includedSemesters.length === 0 ? (
                  <div className="border border-[#1A2142]/45 p-6 text-center text-[12px] text-[#4B5563]">
                    No semester examination marks are recorded for this student yet.
                  </div>
                ) : (
                  <div className="flex flex-col gap-3">
                    {includedSemesters.map((sem) => {
                      const semEarnedCredits = sem.papers
                        .filter((p) => p.status === 'Pass')
                        .reduce((acc, p) => acc + p.credits, 0);
                      return (
                        <section
                          key={sem.semester}
                          className="cmm-sem-block border border-[#1A2142]/75"
                        >
                          {/* Semester Sub-Header Band */}
                          <div className="flex items-center justify-between gap-2 px-2.5 py-1 bg-[#1A2142] text-white text-[10.5px]">
                            <span className="font-headline font-bold tracking-wide uppercase">
                              Semester {semesterToRoman(sem.semester)} ({sem.semester}) · Session: {sem.session}
                            </span>
                            <span className="font-mono font-semibold tabular-nums">
                              SGPA: {sem.sgpa} &nbsp;|&nbsp; RESULT: {sem.passed ? 'PASS' : 'FAIL'}
                            </span>
                          </div>

                          <table className="w-full border-collapse text-[10px]">
                            <thead>
                              <tr className="bg-[#EEF0F7] text-[#1A2142]">
                                <th className="border-b border-r border-[#1A2142]/45 px-1.5 py-1 text-left font-semibold w-[9%]">
                                  Paper Code
                                </th>
                                <th className="border-b border-r border-[#1A2142]/45 px-2 py-1 text-left font-semibold">
                                  Subject Title
                                </th>
                                <th className="border-b border-r border-[#1A2142]/45 px-1.5 py-1 text-right font-semibold w-[6%]">
                                  Int.
                                </th>
                                <th className="border-b border-r border-[#1A2142]/45 px-1.5 py-1 text-right font-semibold w-[6%]">
                                  Ext.
                                </th>
                                <th className="border-b border-r border-[#1A2142]/45 px-1.5 py-1 text-right font-semibold w-[7%]">
                                  Max
                                </th>
                                <th className="border-b border-r border-[#1A2142]/45 px-1.5 py-1 text-right font-semibold w-[8%]">
                                  Obtained
                                </th>
                                <th className="border-b border-r border-[#1A2142]/45 px-1 py-1 text-center font-semibold w-[6%]">
                                  Cr.
                                </th>
                                <th className="border-b border-r border-[#1A2142]/45 px-1 py-1 text-center font-semibold w-[6%]">
                                  Grade
                                </th>
                                <th className="border-b border-r border-[#1A2142]/45 px-1 py-1 text-center font-semibold w-[5%]">
                                  GP
                                </th>
                                <th className="border-b border-r border-[#1A2142]/45 px-1.5 py-1 text-center font-semibold w-[7%]">
                                  Result
                                </th>
                                <th className="border-b border-[#1A2142]/45 px-1.5 py-1 text-left font-semibold w-[11%]">
                                  Cleared In
                                </th>
                              </tr>
                            </thead>
                            <tbody>
                              {sem.papers.map((p, idx) => {
                                const spec = resolvePaperMaxMarks(
                                  courseKey,
                                  p.semester,
                                  p.subject,
                                  extractPaperNoFromCode(p.paperCode),
                                );
                                const paperMax = spec.maxInternal + spec.maxExternal || 100;
                                const externalOnly = spec.maxInternal === 0;
                                const internalOnly = spec.maxExternal === 0;
                                const displayInt = externalOnly
                                  ? '—'
                                  : p.status === 'AB'
                                    ? '0'
                                    : String(p.internalMarks);
                                const displayExt = internalOnly
                                  ? '—'
                                  : p.status === 'AB'
                                    ? '0'
                                    : externalOnly
                                      ? String(p.totalMarks)
                                      : String(p.externalMarks);
                                const gp = resolveGradePoint(p, student.regNo, student.batch);
                                const isFail = p.status !== 'Pass';

                                return (
                                  <tr
                                    key={p.id}
                                    className={idx % 2 === 1 ? 'bg-[#FAFBFD]' : 'bg-white'}
                                  >
                                    <td className="border-b border-r border-[#1A2142]/30 px-1.5 py-1 font-mono text-[#1A2142] tabular-nums whitespace-nowrap">
                                      {p.paperCode}
                                    </td>
                                    <td className="border-b border-r border-[#1A2142]/30 px-2 py-1 text-[#111827] leading-snug">
                                      {p.subject}
                                    </td>
                                    <td className="border-b border-r border-[#1A2142]/30 px-1.5 py-1 text-right font-mono tabular-nums text-[#374151]">
                                      {displayInt}
                                    </td>
                                    <td className="border-b border-r border-[#1A2142]/30 px-1.5 py-1 text-right font-mono tabular-nums text-[#374151]">
                                      {displayExt}
                                    </td>
                                    <td className="border-b border-r border-[#1A2142]/30 px-1.5 py-1 text-right font-mono tabular-nums text-[#374151]">
                                      {paperMax}
                                    </td>
                                    <td
                                      className={`border-b border-r border-[#1A2142]/30 px-1.5 py-1 text-right font-mono font-bold tabular-nums ${
                                        isFail ? 'text-[#B91C1C]' : 'text-[#111827]'
                                      }`}
                                    >
                                      {p.status === 'AB' ? 'AB' : p.totalMarks}
                                    </td>
                                    <td className="border-b border-r border-[#1A2142]/30 px-1 py-1 text-center font-mono tabular-nums">
                                      {p.credits}
                                    </td>
                                    <td
                                      className={`border-b border-r border-[#1A2142]/30 px-1 py-1 text-center font-mono font-bold ${
                                        isFail ? 'text-[#B91C1C]' : 'text-[#111827]'
                                      }`}
                                    >
                                      {p.grade}
                                    </td>
                                    <td className="border-b border-r border-[#1A2142]/30 px-1 py-1 text-center font-mono tabular-nums">
                                      {gp}
                                    </td>
                                    <td
                                      className={`border-b border-r border-[#1A2142]/30 px-1.5 py-1 text-center font-bold uppercase ${
                                        isFail ? 'text-[#B91C1C]' : 'text-[#14532D]'
                                      }`}
                                    >
                                      {p.status === 'Pass' ? 'PASS' : p.status === 'AB' ? 'AB' : 'FAIL'}
                                    </td>
                                    <td className="border-b border-[#1A2142]/30 px-1.5 py-1 text-[#374151] whitespace-nowrap">
                                      {p.clearedThrough === 'Not cleared'
                                        ? 'Pending'
                                        : p.clearedThrough}
                                    </td>
                                  </tr>
                                );
                              })}
                            </tbody>
                            <tfoot>
                              <tr className="bg-[#F3F4F9] font-semibold text-[#1A2142]">
                                <td
                                  colSpan={4}
                                  className="border-r border-[#1A2142]/45 px-2 py-1 text-right uppercase text-[9.5px] tracking-wide"
                                >
                                  Semester {semesterToRoman(sem.semester)} Total
                                </td>
                                <td className="border-r border-[#1A2142]/45 px-1.5 py-1 text-right font-mono tabular-nums">
                                  {sem.maxMarks}
                                </td>
                                <td className="border-r border-[#1A2142]/45 px-1.5 py-1 text-right font-mono font-bold tabular-nums">
                                  {sem.marksObtained}
                                </td>
                                <td className="border-r border-[#1A2142]/45 px-1 py-1 text-center font-mono tabular-nums">
                                  {semEarnedCredits}/{sem.credits}
                                </td>
                                <td
                                  colSpan={2}
                                  className="border-r border-[#1A2142]/45 px-1 py-1 text-center font-mono tabular-nums"
                                >
                                  SGPA {sem.sgpa}
                                </td>
                                <td
                                  colSpan={2}
                                  className={`px-1.5 py-1 text-center font-bold uppercase ${
                                    sem.passed ? 'text-[#14532D]' : 'text-[#B91C1C]'
                                  }`}
                                >
                                  {sem.passed
                                    ? 'PASSED'
                                    : `ARREARS (${sem.arrears})`}
                                </td>
                              </tr>
                            </tfoot>
                          </table>
                        </section>
                      );
                    })}
                  </div>
                )}

                {/* Consolidated / Grand Summary Box */}
                <section className="cmm-summary-block border-[1.5px] border-[#1A2142] bg-[#FAFBFD]">
                  <div className="px-2.5 py-1 bg-[#EEF0F7] border-b border-[#1A2142]/60 font-headline text-[10.5px] font-bold uppercase tracking-wider text-[#1A2142]">
                    {isConsolidated
                      ? 'Consolidated Academic Performance Summary'
                      : `Semester ${semesterToRoman(selectedSingleSem?.semester || 1)} Summary`}
                  </div>
                  <table className="w-full border-collapse text-[10.5px]">
                    <tbody>
                      <tr>
                        <th className="border-b border-r border-[#1A2142]/40 px-2 py-1.5 text-left font-semibold text-[#1A2142] w-[22%]">
                          Grand Total Marks
                        </th>
                        <td className="border-b border-r border-[#1A2142]/40 px-2 py-1.5 font-mono font-bold tabular-nums w-[28%]">
                          {totals.totalObtained} / {totals.totalMax}
                        </td>
                        <th className="border-b border-r border-[#1A2142]/40 px-2 py-1.5 text-left font-semibold text-[#1A2142] w-[22%]">
                          Percentage
                        </th>
                        <td className="border-b border-[#1A2142]/40 px-2 py-1.5 font-mono font-bold tabular-nums w-[28%]">
                          {totals.percentage}%
                        </td>
                      </tr>
                      <tr>
                        <th className="border-b border-r border-[#1A2142]/40 px-2 py-1.5 text-left font-semibold text-[#1A2142]">
                          {isConsolidated ? 'CGPA (10-Point Scale)' : 'SGPA (10-Point Scale)'}
                        </th>
                        <td className="border-b border-r border-[#1A2142]/40 px-2 py-1.5 font-mono font-bold text-[#1A2142] tabular-nums">
                          {totals.displayGpa}
                        </td>
                        <th className="border-b border-r border-[#1A2142]/40 px-2 py-1.5 text-left font-semibold text-[#1A2142]">
                          Credits Earned
                        </th>
                        <td className="border-b border-[#1A2142]/40 px-2 py-1.5 font-mono font-bold tabular-nums">
                          {totals.earnedCredits} / {totals.totalCredits}
                        </td>
                      </tr>
                      <tr>
                        <th className="border-r border-[#1A2142]/40 px-2 py-1.5 text-left font-semibold text-[#1A2142]">
                          Class / Division
                        </th>
                        <td className="border-r border-[#1A2142]/40 px-2 py-1.5 font-semibold text-[#111827]">
                          {totals.totalArrears > 0 ? 'Pending Arrears' : student.studentClass || '—'}
                        </td>
                        <th className="border-r border-[#1A2142]/40 px-2 py-1.5 text-left font-semibold text-[#1A2142]">
                          Final Result Status
                        </th>
                        <td
                          className={`px-2 py-1.5 font-bold uppercase tracking-wide ${
                            totals.overallResult === 'PASS'
                              ? 'text-[#14532D]'
                              : totals.overallResult === 'NO RESULTS'
                                ? 'text-[#4B5563]'
                                : 'text-[#B91C1C]'
                          }`}
                        >
                          {totals.overallResult}
                        </td>
                      </tr>
                    </tbody>
                  </table>
                </section>

                {/* Grading Legend */}
                <p className="text-[9px] text-[#4B5563] leading-relaxed border-t border-[#1A2142]/20 pt-1.5">
                  <strong className="text-[#1A2142]">Abbreviations &amp; Pass Standard:</strong>{' '}
                  Int. = Internal Assessment · Ext. = Semester-End External Exam · Cr. = Credits · GP = Grade Point ·
                  AB = Absent · Pass minimum is 40% per paper (Grade F below 40%). CGPA × 10 represents equivalent percentage
                  as per Adikavi Nannaya University Law regulations.
                </p>
              </div>

              {/* Official Signature Block */}
              <footer className="cmm-signature-block pt-6 mt-2">
                <div className="grid grid-cols-3 gap-6 text-center text-[10px] text-[#1A2142]">
                  <div className="flex flex-col items-center">
                    <div className="w-full border-t border-[#1A2142]/70 pt-1.5 font-semibold uppercase tracking-wide">
                      Verified By
                    </div>
                    <span className="text-[9px] text-[#4B5563]">Examination Cell, RGIL</span>
                  </div>
                  <div className="flex flex-col items-center">
                    <div className="w-full border-t border-[#1A2142]/70 pt-1.5 font-semibold uppercase tracking-wide">
                      Controller of Examinations
                    </div>
                    <span className="text-[9px] text-[#4B5563]">Rajiv Gandhi Institute of Law</span>
                  </div>
                  <div className="flex flex-col items-center">
                    <div className="w-full border-t border-[#1A2142]/70 pt-1.5 font-semibold uppercase tracking-wide">
                      Principal
                    </div>
                    <span className="text-[9px] text-[#4B5563]">Rajiv Gandhi Institute of Law, Kakinada</span>
                  </div>
                </div>
                <p className="mt-3 pt-1.5 border-t border-[#1A2142]/20 text-center text-[8.5px] text-[#6B7280] font-mono">
                  RGIL Student Records Portal · Computer-generated Consolidated Marks Memorandum for Official College Reference · Printed on {issueDate}
                </p>
              </footer>
            </div>
          </div>
        </article>
      </div>
    </div>
  );

  return createPortal(modalContent, document.body);
};
