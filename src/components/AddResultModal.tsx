import React, { useEffect, useMemo, useState } from 'react';
import { useRecords } from '../context/RecordsContext';
import {
  AKNU_CATALOG,
  courseKeyOf,
  currentAcademicSession,
  decodeRegNo,
  extractPaperNoFromCode,
  gradeFromMarks,
  gradePointForLetter,
  normKey,
  resolvePaperMaxMarks,
} from '../data/aknuCatalog';

interface AddResultModalProps {
  open: boolean;
  onClose: () => void;
  initialStudentId?: string;
  initialSemester?: number;
}

interface EditablePaperRow {
  rowKey: string;
  id?: string;
  included: boolean;
  paperCode: string;
  subject: string;
  maxInternal: number;
  maxExternal: number;
  internalMarks: string;
  externalMarks: string;
  credits: number;
  isAbsent: boolean;
  overrideGrade: string;
  attemptMode: 'Regular' | 'Supplementary' | 'Revaluation';
  attempts: number;
}

export const AddResultModal: React.FC<AddResultModalProps> = ({
  open,
  onClose,
  initialStudentId,
  initialSemester,
}) => {
  const { activeStudents, results, saveManualResults, showToast } = useRecords();

  const [studentSearch, setStudentSearch] = useState('');
  const [selectedStudentId, setSelectedStudentId] = useState('');
  const [semester, setSemester] = useState<number>(1);
  const [session, setSession] = useState(() => currentAcademicSession());
  const [defaultAttemptMode, setDefaultAttemptMode] = useState<'Regular' | 'Supplementary' | 'Revaluation'>('Regular');
  const [rows, setRows] = useState<EditablePaperRow[]>([]);
  const [saving, setSaving] = useState(false);

  const filteredStudents = useMemo(() => {
    const q = studentSearch.trim().toLowerCase();
    if (!q) return activeStudents;
    return activeStudents.filter(
      (s) =>
        s.fullName.toLowerCase().includes(q) ||
        s.regNo.toLowerCase().includes(q) ||
        s.course.toLowerCase().includes(q),
    );
  }, [activeStudents, studentSearch]);

  const targetStudent = useMemo(
    () =>
      activeStudents.find((s) => s.id === selectedStudentId || s.regNo === selectedStudentId) ||
      activeStudents[0],
    [activeStudents, selectedStudentId],
  );

  // Initialize selection when modal opens
  useEffect(() => {
    if (!open) return;
    setStudentSearch('');
    const initialStu =
      (initialStudentId
        ? activeStudents.find((s) => s.id === initialStudentId || s.regNo === initialStudentId)
        : undefined) || activeStudents[0];
    if (initialStu) {
      setSelectedStudentId(initialStu.id);
      const nextSem =
        initialSemester ||
        Math.max(1, Math.min(initialStu.totalSemesters || 6, initialStu.semestersEntered || 1));
      setSemester(nextSem);
    } else {
      setSelectedStudentId('');
      setSemester(initialSemester || 1);
    }
    setDefaultAttemptMode('Regular');
  }, [activeStudents, initialSemester, initialStudentId, open]);

  // Populate syllabus + existing results whenever targetStudent or semester changes
  useEffect(() => {
    if (!open || !targetStudent) return;
    const cKey = courseKeyOf(targetStudent.course, targetStudent.regNo);
    const catalogSems = AKNU_CATALOG[cKey]?.sems || [];
    const catalogPapers = catalogSems[semester - 1] || [];
    const prefix = cKey === 'BALLB' ? 'BA' : 'BL';

    const existingSemPapers = results.filter(
      (r) =>
        (r.studentId === targetStudent.id || r.regNo === targetStudent.regNo) &&
        r.semester === semester,
    );

    if (existingSemPapers[0]?.session) {
      setSession(existingSemPapers[0].session);
    } else {
      setSession(currentAcademicSession());
    }

    const usedExistingIds = new Set<string>();
    const built: EditablePaperRow[] = [];

    catalogPapers.forEach((cp, idx) => {
      const code = `${prefix}${semester}0${idx + 1}`;
      const match = existingSemPapers.find(
        (e) =>
          e.paperCode.toLowerCase() === code.toLowerCase() ||
          normKey(e.subject) === normKey(cp.name),
      );
      if (match) usedExistingIds.add(match.id);
      const existingInt =
        match && cp.int > 0
          ? String(match.internalMarks)
          : match && cp.int === 0
            ? '0'
            : '';
      const existingExt =
        match && cp.ext > 0
          ? String(cp.int === 0 && match.externalMarks === 0 && match.totalMarks > 0 ? match.totalMarks : match.externalMarks)
          : match && cp.ext === 0
            ? '0'
            : '';
      built.push({
        rowKey: `cat-${semester}-${idx}`,
        id: match?.id,
        included: true,
        paperCode: match?.paperCode || code,
        subject: match?.subject || cp.name,
        maxInternal: cp.int,
        maxExternal: cp.ext,
        internalMarks: existingInt,
        externalMarks: existingExt,
        credits: match?.credits ?? cp.credits,
        isAbsent: match ? match.status === 'AB' : false,
        overrideGrade: 'AUTO',
        attemptMode:
          match && match.clearedThrough !== 'Not cleared' ? match.clearedThrough : 'Regular',
        attempts: match?.attempts ?? 1,
      });
    });

    // Append any existing non-catalog/custom papers already stored for this semester
    existingSemPapers.forEach((e, idx) => {
      if (usedExistingIds.has(e.id)) return;
      const spec = resolvePaperMaxMarks(cKey, semester, e.subject, extractPaperNoFromCode(e.paperCode));
      built.push({
        rowKey: `ext-${e.id}-${idx}`,
        id: e.id,
        included: true,
        paperCode: e.paperCode,
        subject: e.subject,
        maxInternal: spec.maxInternal,
        maxExternal: spec.maxExternal,
        internalMarks: spec.maxInternal === 0 ? '0' : String(e.internalMarks),
        externalMarks: spec.maxExternal === 0 ? '0' : String(e.externalMarks),
        credits: e.credits,
        isAbsent: e.status === 'AB',
        overrideGrade: 'AUTO',
        attemptMode: e.clearedThrough !== 'Not cleared' ? e.clearedThrough : 'Regular',
        attempts: e.attempts,
      });
    });

    if (built.length === 0) {
      built.push({
        rowKey: `custom-${Date.now()}`,
        included: true,
        paperCode: `${prefix}${semester}01`,
        subject: '',
        maxInternal: 25,
        maxExternal: 75,
        internalMarks: '',
        externalMarks: '',
        credits: 6,
        isAbsent: false,
        overrideGrade: 'AUTO',
        attemptMode: 'Regular',
        attempts: 1,
      });
    }

    setRows(built);
  }, [open, results, semester, targetStudent]);

  const scaleInfo = useMemo(() => {
    if (!targetStudent) return { scale: 'new' as const, label: '2024+ Scale (O, A, B, C, D, E)' };
    const yr = parseInt(targetStudent.batch || decodeRegNo(targetStudent.regNo).batchYear || '', 10);
    const isOld = Boolean(yr && yr < 2024);
    return {
      scale: (isOld ? 'old' : 'new') as 'old' | 'new',
      label: isOld ? 'Pre-2024 Scale (O, A+, A, B+, B, C, P)' : '2024+ Scale (O, A, B, C, D, E)',
    };
  }, [targetStudent]);

  const previewRows = useMemo(() => {
    if (!targetStudent) return [];
    return rows.map((r) => {
      const intVal =
        r.isAbsent || r.maxInternal === 0
          ? 0
          : Math.max(0, Math.min(r.maxInternal, Math.round(Number(r.internalMarks) || 0)));
      const extVal =
        r.isAbsent || r.maxExternal === 0
          ? 0
          : Math.max(0, Math.min(r.maxExternal, Math.round(Number(r.externalMarks) || 0)));
      const total = r.isAbsent ? 0 : Math.min(100, intVal + extVal);
      const computed = gradeFromMarks(total, targetStudent.regNo, targetStudent.batch, r.isAbsent);
      let grade = computed.grade;
      let gp = computed.gradePoint;
      let status: 'Pass' | 'Fail' | 'AB' = computed.status;

      if (r.overrideGrade !== 'AUTO') {
        const up = r.overrideGrade.toUpperCase();
        if (up === 'AB') {
          grade = 'AB';
          gp = 0;
          status = 'AB';
        } else if (up === 'F') {
          grade = 'F';
          gp = 0;
          status = 'Fail';
        } else {
          grade = up;
          gp = gradePointForLetter(up, scaleInfo.scale) || gradePointForLetter(up, 'old');
          status = 'Pass';
        }
      }
      return { row: r, total, grade, gp, status };
    });
  }, [rows, scaleInfo.scale, targetStudent]);

  const semPreview = useMemo(() => {
    const active = previewRows.filter((p) => p.row.included && p.row.subject.trim());
    const credits = active.reduce((s, p) => s + p.row.credits, 0);
    const points = active.reduce((s, p) => s + p.row.credits * (p.status === 'Pass' ? p.gp : 0), 0);
    const arrears = active.filter((p) => p.status !== 'Pass').length;
    const absent = active.filter((p) => p.status === 'AB').length;
    const sgpa = credits > 0 ? (points / credits).toFixed(2) : '0.00';
    return {
      count: active.length,
      credits,
      arrears,
      absent,
      attended: active.length - absent,
      allAbsent: active.length > 0 && absent === active.length,
      sgpa,
    };
  }, [previewRows]);

  if (!open) return null;

  const updateRow = (rowKey: string, patch: Partial<EditablePaperRow>) => {
    setRows((prev) => prev.map((r) => (r.rowKey === rowKey ? { ...r, ...patch } : r)));
  };

  const addCustomPaper = () => {
    const cKey = targetStudent ? courseKeyOf(targetStudent.course, targetStudent.regNo) : 'LLB';
    const prefix = cKey === 'BALLB' ? 'BA' : 'BL';
    setRows((prev) => [
      ...prev,
      {
        rowKey: `custom-${Date.now()}-${prev.length}`,
        included: true,
        paperCode: `${prefix}${semester}0${prev.length + 1}`,
        subject: '',
        maxInternal: 25,
        maxExternal: 75,
        internalMarks: '',
        externalMarks: '',
        credits: 6,
        isAbsent: false,
        overrideGrade: 'AUTO',
        attemptMode: defaultAttemptMode,
        attempts: 1,
      },
    ]);
  };

  const applyDefaultModeToAll = (mode: 'Regular' | 'Supplementary' | 'Revaluation') => {
    setDefaultAttemptMode(mode);
    setRows((prev) => prev.map((r) => ({ ...r, attemptMode: mode })));
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!targetStudent) return;
    const activeRows = rows.filter((r) => r.included && r.subject.trim() && r.paperCode.trim());
    if (activeRows.length === 0) {
      showToast('Select and fill at least one paper subject to save.');
      return;
    }

    setSaving(true);
    try {
      await saveManualResults({
        studentId: targetStudent.id,
        semester,
        session: session.trim() || currentAcademicSession(),
        isRegularSemesterEntry: activeRows.some((r) => r.attemptMode === 'Regular'),
        papers: activeRows.map((r) => ({
          id: r.id,
          paperCode: r.paperCode.trim(),
          subject: r.subject.trim(),
          internalMarks: r.maxInternal === 0 ? 0 : Number(r.internalMarks) || 0,
          externalMarks: r.maxExternal === 0 ? 0 : Number(r.externalMarks) || 0,
          credits: Number(r.credits) || 6,
          isAbsent: r.isAbsent,
          overrideGrade: r.overrideGrade,
          attemptMode: r.attemptMode,
          attempts: Number(r.attempts) || 1,
        })),
      });
      onClose();
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Unable to save manual results.');
    } finally {
      setSaving(false);
    }
  };

  const totalSemesters = targetStudent?.totalSemesters || 6;

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-labelledby="add-result-modal-title"
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/45 p-gutter-md"
    >
      <div className="w-full max-w-5xl max-h-[92vh] overflow-y-auto bg-light-surface-container-lowest border border-light-outline-variant rounded shadow-lg p-gutter-lg flex flex-col gap-gutter-md">
        <header className="flex items-start justify-between gap-gutter-sm pb-gutter-sm border-b border-light-outline-variant">
          <div>
            <h2 id="add-result-modal-title" className="font-headline text-headline-md text-light-on-surface">
              Add / Edit Student Results
            </h2>
            <p className="font-body text-body-md text-light-on-surface-variant">
              Enter paper marks or letter grades manually for any semester. Grades, arrears, CGPA, and AKNU Rule 3 / Rule 9 status update automatically.
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close dialog"
            className="p-1.5 rounded-sm text-light-on-surface-variant hover:bg-light-surface-container cursor-pointer"
          >
            <span className="material-symbols-outlined text-[20px]">close</span>
          </button>
        </header>

        <form onSubmit={handleSubmit} className="flex flex-col gap-gutter-md">
          {/* Student & Semester Picker */}
          <div className="grid grid-cols-1 md:grid-cols-12 gap-gutter-sm bg-light-surface-container-low border border-light-outline-variant rounded-sm p-gutter-md">
            {!initialStudentId ? (
              <>
                <label className="md:col-span-3 flex flex-col gap-gutter-xs">
                  <span className="font-label text-label-md text-light-on-surface-variant">Find student</span>
                  <input
                    type="search"
                    value={studentSearch}
                    onChange={(e) => {
                      const val = e.target.value;
                      setStudentSearch(val);
                      const q = val.trim().toLowerCase();
                      if (q) {
                        const firstHit = activeStudents.find(
                          (s) => s.regNo.toLowerCase().includes(q) || s.fullName.toLowerCase().includes(q),
                        );
                        if (firstHit) setSelectedStudentId(firstHit.id);
                      }
                    }}
                    placeholder="Reg no. or name..."
                    className="px-3 py-2 rounded-sm bg-light-surface-container-lowest border border-light-outline-variant text-light-on-surface font-body text-body-md"
                  />
                </label>
                <label className="md:col-span-4 flex flex-col gap-gutter-xs">
                  <span className="font-label text-label-md text-light-on-surface-variant">Student *</span>
                  <select
                    value={targetStudent?.id || ''}
                    onChange={(e) => setSelectedStudentId(e.target.value)}
                    className="px-3 py-2 rounded-sm bg-light-surface-container-lowest border border-light-outline-variant text-light-on-surface font-body text-body-md"
                  >
                    {filteredStudents.slice(0, 150).map((s) => (
                      <option key={s.id} value={s.id}>
                        {s.regNo} · {s.fullName} ({s.course})
                      </option>
                    ))}
                  </select>
                </label>
              </>
            ) : (
              <div className="md:col-span-7 flex flex-col justify-center">
                <span className="font-label text-label-md text-light-on-surface-variant">Student</span>
                <div className="font-title text-title-md text-light-on-surface">
                  {targetStudent?.fullName}{' '}
                  <span className="font-mono text-mono-md text-light-primary">({targetStudent?.regNo})</span>
                </div>
                <div className="font-body text-body-md text-light-on-surface-variant">
                  {targetStudent?.course} · Batch {targetStudent?.batch} · {scaleInfo.label}
                </div>
              </div>
            )}

            <label className="md:col-span-2 flex flex-col gap-gutter-xs">
              <span className="font-label text-label-md text-light-on-surface-variant">Semester</span>
              <select
                value={semester}
                onChange={(e) => setSemester(Number(e.target.value))}
                className="px-3 py-2 rounded-sm bg-light-surface-container-lowest border border-light-outline-variant text-light-on-surface font-body text-body-md"
              >
                {Array.from({ length: totalSemesters }, (_, i) => i + 1).map((sem) => (
                  <option key={sem} value={sem}>
                    Semester {sem}
                  </option>
                ))}
              </select>
            </label>

            <label className="md:col-span-3 flex flex-col gap-gutter-xs">
              <span className="font-label text-label-md text-light-on-surface-variant">Exam Session</span>
              <input
                type="text"
                value={session}
                onChange={(e) => setSession(e.target.value)}
                placeholder="e.g. May 2025"
                className="px-3 py-2 rounded-sm bg-light-surface-container-lowest border border-light-outline-variant text-light-on-surface font-body text-body-md"
              />
            </label>

            {!initialStudentId && targetStudent && (
              <div className="md:col-span-12 flex flex-wrap items-center justify-between gap-gutter-sm pt-1 border-t border-light-outline-variant text-light-on-surface-variant font-body text-body-md">
                <span>
                  Course: <strong className="text-light-on-surface">{targetStudent.course}</strong> · Batch{' '}
                  <strong className="text-light-on-surface">{targetStudent.batch}</strong> · {scaleInfo.label}
                </span>
                <label className="inline-flex items-center gap-gutter-xs">
                  <span className="font-label text-label-md">Apply attempt mode to all:</span>
                  <select
                    value={defaultAttemptMode}
                    onChange={(e) =>
                      applyDefaultModeToAll(e.target.value as 'Regular' | 'Supplementary' | 'Revaluation')
                    }
                    className="px-2 py-1 rounded-sm bg-light-surface-container-lowest border border-light-outline-variant text-light-on-surface font-body text-body-md"
                  >
                    <option value="Regular">Regular</option>
                    <option value="Supplementary">Supplementary</option>
                    <option value="Revaluation">Revaluation</option>
                  </select>
                </label>
              </div>
            )}
          </div>

          {/* Paper Marks Entry Table */}
          <div className="border border-light-outline-variant rounded-sm overflow-x-auto">
            <table className="w-full border-collapse text-left">
              <thead>
                <tr className="bg-light-surface-container-low border-b border-light-outline-variant">
                  <th className="px-2.5 py-2 font-label text-label-md text-light-on-surface-variant uppercase">Save</th>
                  <th className="px-2.5 py-2 font-label text-label-md text-light-on-surface-variant uppercase">Code</th>
                  <th className="px-2.5 py-2 font-label text-label-md text-light-on-surface-variant uppercase">Subject</th>
                  <th className="px-2.5 py-2 font-label text-label-md text-light-on-surface-variant uppercase text-right">
                    Int.
                  </th>
                  <th className="px-2.5 py-2 font-label text-label-md text-light-on-surface-variant uppercase text-right">
                    Ext.
                  </th>
                  <th className="px-2.5 py-2 font-label text-label-md text-light-on-surface-variant uppercase text-center">
                    AB
                  </th>
                  <th className="px-2.5 py-2 font-label text-label-md text-light-on-surface-variant uppercase">
                    Grade
                  </th>
                  <th className="px-2.5 py-2 font-label text-label-md text-light-on-surface-variant uppercase text-right">
                    Cr.
                  </th>
                  <th className="px-2.5 py-2 font-label text-label-md text-light-on-surface-variant uppercase">
                    Mode
                  </th>
                  <th className="px-2.5 py-2 font-label text-label-md text-light-on-surface-variant uppercase text-right">
                    Total / Result
                  </th>
                </tr>
              </thead>
              <tbody className="divide-y divide-light-outline-variant">
                {previewRows.map(({ row, total, grade, status }) => (
                  <tr key={row.rowKey} className={!row.included ? 'opacity-50 bg-light-surface-container-low/40' : ''}>
                    <td className="px-2.5 py-2">
                      <input
                        type="checkbox"
                        checked={row.included}
                        onChange={(e) => updateRow(row.rowKey, { included: e.target.checked })}
                        aria-label={`Include ${row.subject || row.paperCode}`}
                        className="w-4 h-4 accent-light-primary cursor-pointer"
                      />
                    </td>
                    <td className="px-2.5 py-2">
                      <input
                        type="text"
                        value={row.paperCode}
                        onChange={(e) => updateRow(row.rowKey, { paperCode: e.target.value })}
                        className="w-20 px-2 py-1 rounded-sm bg-light-surface-container-lowest border border-light-outline-variant font-mono text-mono-md text-light-primary"
                      />
                    </td>
                    <td className="px-2.5 py-2 min-w-[220px]">
                      <input
                        type="text"
                        value={row.subject}
                        onChange={(e) => updateRow(row.rowKey, { subject: e.target.value })}
                        placeholder="Paper title"
                        className="w-full px-2 py-1 rounded-sm bg-light-surface-container-lowest border border-light-outline-variant font-body text-body-md text-light-on-surface"
                      />
                      <div className="font-mono text-[11px] text-light-on-surface-variant mt-0.5">
                        {row.maxInternal === 0
                          ? `External only · Max ${row.maxExternal}`
                          : row.maxExternal === 0
                            ? `Internal only · Max ${row.maxInternal}`
                            : `Max Int ${row.maxInternal} · Ext ${row.maxExternal}`}
                      </div>
                    </td>
                    <td className="px-2.5 py-2 text-right">
                      {row.maxInternal === 0 ? (
                        <span
                          className="inline-block w-16 text-center font-mono text-mono-md text-light-on-surface-variant"
                          title="No internal marks for this paper"
                        >
                          —
                        </span>
                      ) : (
                        <input
                          type="number"
                          min={0}
                          max={row.maxInternal}
                          disabled={row.isAbsent}
                          value={row.isAbsent ? '0' : row.internalMarks}
                          onChange={(e) => updateRow(row.rowKey, { internalMarks: e.target.value })}
                          placeholder="0"
                          aria-label={`Internal marks for ${row.subject}`}
                          className="w-16 px-2 py-1 rounded-sm bg-light-surface-container-lowest border border-light-outline-variant font-mono text-mono-md text-right tabular-nums disabled:bg-light-surface-container-low"
                        />
                      )}
                    </td>
                    <td className="px-2.5 py-2 text-right">
                      {row.maxExternal === 0 ? (
                        <span
                          className="inline-block w-16 text-center font-mono text-mono-md text-light-on-surface-variant"
                          title="No external marks for this paper"
                        >
                          —
                        </span>
                      ) : (
                        <input
                          type="number"
                          min={0}
                          max={row.maxExternal}
                          disabled={row.isAbsent}
                          value={row.isAbsent ? '0' : row.externalMarks}
                          onChange={(e) => updateRow(row.rowKey, { externalMarks: e.target.value })}
                          placeholder="0"
                          aria-label={`External marks for ${row.subject}`}
                          className="w-16 px-2 py-1 rounded-sm bg-light-surface-container-lowest border border-light-outline-variant font-mono text-mono-md text-right tabular-nums disabled:bg-light-surface-container-low"
                        />
                      )}
                    </td>
                    <td className="px-2.5 py-2 text-center">
                      <input
                        type="checkbox"
                        checked={row.isAbsent}
                        onChange={(e) =>
                          updateRow(row.rowKey, {
                            isAbsent: e.target.checked,
                            overrideGrade: e.target.checked ? 'AB' : 'AUTO',
                          })
                        }
                        aria-label={`Mark ${row.subject} absent`}
                        className="w-4 h-4 accent-light-error cursor-pointer"
                      />
                    </td>
                    <td className="px-2.5 py-2">
                      <select
                        value={row.overrideGrade}
                        onChange={(e) => {
                          const val = e.target.value;
                          updateRow(row.rowKey, {
                            overrideGrade: val,
                            isAbsent: val === 'AB',
                          });
                        }}
                        aria-label={`Grade override for ${row.subject}`}
                        className="px-2 py-1 rounded-sm bg-light-surface-container-lowest border border-light-outline-variant font-mono text-mono-md text-light-on-surface"
                      >
                        <option value="AUTO">Auto</option>
                        <option value="O">O</option>
                        {scaleInfo.scale === 'old' && <option value="A+">A+</option>}
                        <option value="A">A</option>
                        {scaleInfo.scale === 'old' && <option value="B+">B+</option>}
                        <option value="B">B</option>
                        <option value="C">C</option>
                        {scaleInfo.scale === 'new' && <option value="D">D</option>}
                        {scaleInfo.scale === 'new' && <option value="E">E</option>}
                        {scaleInfo.scale === 'old' && <option value="P">P</option>}
                        <option value="F">F</option>
                        <option value="AB">AB</option>
                      </select>
                    </td>
                    <td className="px-2.5 py-2 text-right">
                      <input
                        type="number"
                        min={1}
                        max={10}
                        value={row.credits}
                        onChange={(e) => updateRow(row.rowKey, { credits: Number(e.target.value) || 6 })}
                        aria-label={`Credits for ${row.subject}`}
                        className="w-14 px-2 py-1 rounded-sm bg-light-surface-container-lowest border border-light-outline-variant font-mono text-mono-md text-right tabular-nums"
                      />
                    </td>
                    <td className="px-2.5 py-2">
                      <select
                        value={row.attemptMode}
                        onChange={(e) =>
                          updateRow(row.rowKey, {
                            attemptMode: e.target.value as 'Regular' | 'Supplementary' | 'Revaluation',
                          })
                        }
                        aria-label={`Attempt mode for ${row.subject}`}
                        className="px-2 py-1 rounded-sm bg-light-surface-container-lowest border border-light-outline-variant font-body text-body-md text-light-on-surface"
                      >
                        <option value="Regular">Regular</option>
                        <option value="Supplementary">Supplementary</option>
                        <option value="Revaluation">Revaluation</option>
                      </select>
                    </td>
                    <td className="px-2.5 py-2 text-right whitespace-nowrap">
                      <div className="inline-flex items-center gap-1.5">
                        <span className="font-mono text-mono-md text-light-on-surface tabular-nums">
                          {status === 'AB' ? 'AB' : `${total}`} · {grade}
                        </span>
                        <span
                          className={`px-1.5 py-0.5 rounded-xs font-label text-[11px] ${
                            status === 'Pass'
                              ? 'bg-success-container text-on-success-container'
                              : 'bg-light-error-container text-light-on-error-container'
                          }`}
                        >
                          {status}
                        </span>
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>

          <div className="flex flex-wrap items-center justify-between gap-gutter-sm">
            <div className="flex flex-wrap items-center gap-gutter-sm">
              <button
                type="button"
                onClick={addCustomPaper}
                className="inline-flex items-center gap-gutter-xs px-3 py-1.5 rounded-sm bg-light-surface-container-low border border-light-outline-variant text-light-primary hover:bg-light-surface-container font-label text-label-md cursor-pointer"
              >
                <span className="material-symbols-outlined text-[16px]" aria-hidden="true">
                  add
                </span>
                <span>Add custom paper</span>
              </button>
              <button
                type="button"
                onClick={() => setRows((prev) => prev.map((r) => ({ ...r, included: true })))}
                className="px-2.5 py-1.5 rounded-sm border border-light-outline-variant text-light-on-surface-variant font-label text-label-md hover:bg-light-surface-container cursor-pointer"
              >
                Check all
              </button>
              <button
                type="button"
                onClick={() => setRows((prev) => prev.map((r) => ({ ...r, included: false })))}
                className="px-2.5 py-1.5 rounded-sm border border-light-outline-variant text-light-on-surface-variant font-label text-label-md hover:bg-light-surface-container cursor-pointer"
              >
                Uncheck all
              </button>
            </div>

            <div className="flex flex-wrap items-center gap-gutter-md font-mono text-mono-md text-light-on-surface tabular-nums">
              <span>{semPreview.count} paper(s) selected</span>
              <span>{semPreview.credits} credits</span>
              <span>SGPA {semPreview.sgpa}</span>
              <span className={semPreview.arrears > 0 ? 'text-light-error' : 'text-success'}>
                {semPreview.arrears} arrear(s)
              </span>
            </div>
          </div>

          {semPreview.allAbsent && defaultAttemptMode === 'Regular' && (
            <div className="px-3 py-2 rounded-sm bg-light-error-container border border-light-error/30 text-light-on-error-container font-body text-body-md">
              AKNU Rule 3 notice: Every selected Regular paper in Semester {semester} is marked Absent (AB). Saving a full regular semester with 0 attended papers will automatically flag this student as <strong>Discontinued</strong>.
            </div>
          )}

          <footer className="flex items-center justify-end gap-gutter-sm pt-gutter-sm border-t border-light-outline-variant">
            <button
              type="button"
              onClick={onClose}
              className="px-4 py-2 rounded-sm bg-light-surface-container-lowest border border-light-outline-variant text-light-primary hover:bg-light-surface-container-low font-label text-label-lg cursor-pointer"
            >
              Cancel
            </button>
            <button
              type="submit"
              disabled={saving || !targetStudent || semPreview.count === 0}
              className="px-4 py-2 rounded-sm bg-light-primary text-light-on-primary hover:bg-light-primary-container font-label text-label-lg cursor-pointer disabled:opacity-60"
            >
              {saving ? 'Saving results...' : `Save Semester ${semester} results`}
            </button>
          </footer>
        </form>
      </div>
    </div>
  );
};
