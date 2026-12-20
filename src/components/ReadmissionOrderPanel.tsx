import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { useRecords, type ReadmissionApplyItem } from '../context/RecordsContext';
import { useRouteRestoration } from '../hooks/useRouteRestoration';
import type {
  ReadmissionCorrectionInput,
  ReadmissionCorrectionRecord,
  SavedReadmissionOrder,
  SavedReadmissionOrderEntry,
  StudentStatus,
} from '../types/academic';
import {
  cleanRegNoDigits,
  computeContinuingBatch,
  currentAcademicYearLabel,
  getCohortScheduleForAcademicYear,
  matchReadmissionToStudent,
  parseAcademicYear,
  semesterToRoman,
  type NormalizedReadmissionEntry,
  type OrderVerificationResult,
  type ReadmissionDirection,
  type ReadmissionPipelineSummary,
} from '../utils/readmission';
import { ReadmissionOrderViewerModal } from './ReadmissionOrderViewerModal';

interface OriginalRowSnapshot {
  regNo: string;
  studentName: string;
  course: string;
  targetSemester: number | null;
  breakOfStudyYears: string;
  prevCollege: string;
  targetCollege: string;
}

interface EditableReviewRow extends NormalizedReadmissionEntry {
  selected: boolean;
  targetStatus: StudentStatus;
  statusTouched: boolean;
  originalSnapshot: OriginalRowSnapshot;
}

function readFileAsBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const result = typeof reader.result === 'string' ? reader.result : '';
      resolve(result);
    };
    reader.onerror = () => reject(new Error('Could not read the selected file.'));
    reader.readAsDataURL(file);
  });
}

function directionBadge(direction: ReadmissionDirection): { label: string; className: string } {
  switch (direction) {
    case 'readmission_rgil':
      return {
        label: 'RGIL Readmission',
        className: 'bg-success-container text-on-success-container',
      };
    case 'transfer_in_rgil':
      return {
        label: 'Transfer In (TC)',
        className: 'bg-light-secondary-container text-light-on-secondary-container',
      };
    case 'transfer_out_rgil':
      return {
        label: 'Transfer Out (TC)',
        className: 'bg-light-error-container text-light-on-error-container',
      };
    default:
      return {
        label: 'Other College',
        className: 'bg-light-surface-container-high text-light-on-surface-variant',
      };
  }
}

function buildAcademicYearOptions(): string[] {
  const nowYear = new Date().getFullYear();
  const list: string[] = [];
  for (let y = nowYear + 1; y >= nowYear - 5; y--) {
    list.push(`${y}–${String((y + 1) % 100).padStart(2, '0')}`);
  }
  return list;
}

function collectCorrectionDiffs(
  rows: EditableReviewRow[],
  orderNo: string,
): ReadmissionCorrectionInput[] {
  const diffs: ReadmissionCorrectionInput[] = [];
  const contextHint = orderNo ? `Order ${orderNo}` : 'Admin verification edit';

  for (const r of rows) {
    if (!r.selected) continue;
    const orig = r.originalSnapshot;
    const cleanOrigReg = cleanRegNoDigits(orig.regNo);
    const cleanNewReg = cleanRegNoDigits(r.regNo);
    if (cleanOrigReg && cleanNewReg && cleanOrigReg !== cleanNewReg) {
      diffs.push({
        fieldType: 'regno',
        rawValue: orig.regNo,
        correctedValue: cleanNewReg,
        contextHint,
      });
    }
    if (
      orig.studentName.trim() &&
      r.studentName.trim() &&
      orig.studentName.trim().toLowerCase() !== r.studentName.trim().toLowerCase()
    ) {
      diffs.push({
        fieldType: 'name',
        rawValue: orig.studentName.trim(),
        correctedValue: r.studentName.trim(),
        contextHint,
      });
    }
    if (
      orig.course.trim() &&
      r.course.trim() &&
      orig.course.trim() !== r.course.trim()
    ) {
      diffs.push({
        fieldType: 'course',
        rawValue: r.targetCourseRaw || orig.course,
        correctedValue: r.course,
        contextHint,
      });
    }
    if (
      orig.breakOfStudyYears.trim() &&
      r.breakOfStudyYears.trim() &&
      orig.breakOfStudyYears.trim() !== r.breakOfStudyYears.trim()
    ) {
      diffs.push({
        fieldType: 'break_years',
        rawValue: orig.breakOfStudyYears.trim(),
        correctedValue: r.breakOfStudyYears.trim(),
        contextHint,
      });
    }
    if (
      orig.prevCollege.trim() &&
      r.prevCollege.trim() &&
      orig.prevCollege.trim().toLowerCase() !== r.prevCollege.trim().toLowerCase()
    ) {
      diffs.push({
        fieldType: 'college',
        rawValue: orig.prevCollege.trim(),
        correctedValue: r.prevCollege.trim(),
        contextHint,
      });
    }
    if (
      orig.targetCollege.trim() &&
      r.targetCollege.trim() &&
      orig.targetCollege.trim().toLowerCase() !== r.targetCollege.trim().toLowerCase()
    ) {
      diffs.push({
        fieldType: 'college',
        rawValue: orig.targetCollege.trim(),
        correctedValue: r.targetCollege.trim(),
        contextHint,
      });
    }
  }
  return diffs;
}

export const ReadmissionOrderPanel: React.FC = () => {
  const {
    activeStudents,
    parseReadmissionOrder,
    applyReadmissionUpdates,
    savedReadmissionOrders,
    fetchReadmissionOrderFile,
    deleteSavedReadmissionOrder,
    fetchReadmissionCorrections,
    deleteReadmissionCorrection,
    hasPermission,
    currentRoute,
    historyState,
    navigationNonce,
    navigate,
    updateRouteQuery,
    consumeRowHighlight,
    goBack,
    showToast,
  } = useRecords();

  const canProcess = hasPermission('canEdit') || hasPermission('canBulkUpload');
  const canDelete = hasPermission('canDelete');
  const ayOptions = useMemo(() => buildAcademicYearOptions(), []);

  const [scheduleAy, setScheduleAy] = useState<string>(() => {
    const cur = currentAcademicYearLabel();
    return ayOptions.includes(cur) ? cur : ayOptions[0];
  });
  const [showSchedule, setShowSchedule] = useState(true);

  const [orderFile, setOrderFile] = useState<File | null>(null);
  const [uploadedFileSnapshot, setUploadedFileSnapshot] = useState<{
    fileName: string;
    mimeType: string;
    dataBase64: string;
  } | null>(null);
  const [parserMode, setParserMode] = useState<'offline-ollama' | 'offline-fast'>('offline-ollama');
  const [parsing, setParsing] = useState(false);
  const [parseError, setParseError] = useState<string | null>(null);
  const [parseWarning, setParseWarning] = useState<string | null>(null);

  const [orderNo, setOrderNo] = useState('');
  const [orderDate, setOrderDate] = useState('');
  const [orderAy, setOrderAy] = useState(() => currentAcademicYearLabel());
  const [orderSubject, setOrderSubject] = useState('');
  const [parserUsed, setParserUsed] = useState<
    'local-pdf' | 'local-ocr' | 'local-ollama' | 'spreadsheet' | 'manual' | 'gemini' | null
  >(null);
  const [orderVerification, setOrderVerification] = useState<OrderVerificationResult | null>(null);
  const [pipelineSummary, setPipelineSummary] = useState<ReadmissionPipelineSummary | null>(null);

  const [rows, setRows] = useState<EditableReviewRow[]>([]);
  const [showOtherColleges, setShowOtherColleges] = useState(false);
  const [applying, setApplying] = useState(false);
  const [applySummary, setApplySummary] = useState<{
    updatedCount: number;
    addedCount: number;
    historyAddedCount?: number;
    skippedDuplicateHistoryCount?: number;
    savedCorrectionsCount?: number;
    appliedRegNos: string[];
    savedOrder?: SavedReadmissionOrder;
  } | null>(null);
  const [recentSavedOrder, setRecentSavedOrder] = useState<SavedReadmissionOrder | null>(null);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [downloadingId, setDownloadingId] = useState<string | null>(null);

  const qObj = useMemo(
    () => (currentRoute.routeKey === 'upload' ? currentRoute.query : {}),
    [currentRoute.routeKey, currentRoute.query],
  );
  const activeOrderId = qObj.orderId || '';
  const viewingOrder = useMemo(() => {
    if (!activeOrderId) return null;
    return (
      savedReadmissionOrders.find((o) => o.id === activeOrderId) ||
      (recentSavedOrder?.id === activeOrderId ? recentSavedOrder : null)
    );
  }, [activeOrderId, recentSavedOrder, savedReadmissionOrders]);

  const openOrderViewer = useCallback(
    (order: SavedReadmissionOrder | null | undefined) => {
      if (!order) return;
      setRecentSavedOrder(order);
      updateRouteQuery(
        { ...qObj, tab: 'readmission', orderId: order.id },
        { push: true, highlightId: order.id },
      );
    },
    [qObj, updateRouteQuery],
  );

  useEffect(() => {
    if (!viewingOrder) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        goBack('upload');
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [goBack, viewingOrder]);

  useRouteRestoration({
    routeKey: 'upload',
    ready: true,
    historyState,
    navigationNonce,
    onConsumeHighlight: consumeRowHighlight,
  });

  const [savedCorrections, setSavedCorrections] = useState<ReadmissionCorrectionRecord[]>([]);
  const [showCorrectionsPanel, setShowCorrectionsPanel] = useState(false);

  const loadCorrections = async () => {
    try {
      const list = await fetchReadmissionCorrections();
      setSavedCorrections(list);
    } catch {
      // ignore
    }
  };

  useEffect(() => {
    void loadCorrections();
  }, []);

  const llbSchedule = useMemo(
    () => getCohortScheduleForAcademicYear(scheduleAy, 'LL.B. (3-Year)'),
    [scheduleAy],
  );
  const ballbSchedule = useMemo(
    () => getCohortScheduleForAcademicYear(scheduleAy, 'B.A. LL.B. (5-Year)'),
    [scheduleAy],
  );

  // Dynamically match each review row against the live student database
  const enrichedRows = useMemo(() => {
    return rows.map((row) => {
      const match = matchReadmissionToStudent(row, activeStudents);
      const effectiveStatus: StudentStatus = row.statusTouched
        ? row.targetStatus
        : match.recommendedStatus;
      return {
        row,
        match,
        effectiveStatus,
      };
    });
  }, [activeStudents, rows]);

  const counts = useMemo(() => {
    let readmRgil = 0;
    let transferIn = 0;
    let transferOut = 0;
    let otherColleges = 0;
    let selectedCount = 0;
    let matchedCount = 0;
    let conflictCount = 0;

    for (const item of enrichedRows) {
      if (item.row.direction === 'readmission_rgil') readmRgil++;
      else if (item.row.direction === 'transfer_in_rgil') transferIn++;
      else if (item.row.direction === 'transfer_out_rgil') transferOut++;
      else otherColleges++;

      if (item.row.selected) selectedCount++;
      if (item.match.student && item.row.direction !== 'other_college') matchedCount++;
      if (
        item.row.direction !== 'other_college' &&
        (item.row.validationFlags || []).some((f) => f.severity === 'error' || f.severity === 'warning')
      ) {
        conflictCount++;
      }
    }
    return { readmRgil, transferIn, transferOut, otherColleges, selectedCount, matchedCount, conflictCount };
  }, [enrichedRows]);

  const visibleItems = useMemo(() => {
    if (showOtherColleges) return enrichedRows;
    return enrichedRows.filter((item) => item.row.direction !== 'other_college');
  }, [enrichedRows, showOtherColleges]);

  const handleParseFile = async () => {
    if (!orderFile) {
      showToast('Select an official AKNU readmission PDF, scan image, or spreadsheet first.');
      return;
    }
    setParsing(true);
    setParseError(null);
    setParseWarning(null);
    setApplySummary(null);
    setOrderVerification(null);
    setPipelineSummary(null);
    try {
      const dataBase64 = await readFileAsBase64(orderFile);
      setUploadedFileSnapshot({
        fileName: orderFile.name,
        mimeType: orderFile.type || '',
        dataBase64,
      });
      const order = await parseReadmissionOrder({
        fileName: orderFile.name,
        mimeType: orderFile.type || '',
        dataBase64,
        defaultAcademicYear: scheduleAy,
        mode: parserMode,
      });

      setOrderNo(order.orderNo || '');
      setOrderDate(order.orderDate || '');
      setOrderAy(order.academicYear || scheduleAy);
      setOrderSubject(order.subject || '');
      setParserUsed(order.parserUsed);
      setParseWarning(order.warning || null);
      setOrderVerification(order.verification || null);
      setPipelineSummary(order.pipelineSummary || null);

      const isVerifiedOriginal = Boolean(order.verification?.verified);

      if (order.academicYear && parseAcademicYear(order.academicYear)) {
        setScheduleAy(order.academicYear);
      }

      const initialRows: EditableReviewRow[] = order.entries.map((entry) => {
        const match = matchReadmissionToStudent(entry, activeStudents);
        const isRgilActionable = entry.direction !== 'other_college';
        const isDiscontinuedMatch = match.student?.status === 'Discontinued';
        const alreadyApplied = (entry.validationFlags || []).some((f) => f.code === 'ALREADY_APPLIED');
        // Never auto-select Discontinued students if document failed verification, or already-applied duplicates
        const defaultSelected =
          isRgilActionable &&
          !alreadyApplied &&
          (entry.direction === 'transfer_in_rgil' || Boolean(match.student)) &&
          (!isDiscontinuedMatch || isVerifiedOriginal);

        return {
          ...entry,
          selected: defaultSelected,
          targetStatus: match.recommendedStatus,
          statusTouched: false,
          originalSnapshot: {
            regNo: entry.regNo,
            studentName: entry.studentName,
            course: entry.course,
            targetSemester: entry.targetSemester,
            breakOfStudyYears: entry.breakOfStudyYears,
            prevCollege: entry.prevCollege,
            targetCollege: entry.targetCollege,
          },
        };
      });

      setRows(initialRows);
      const rgilTotal = initialRows.filter((r) => r.direction !== 'other_college').length;
      showToast(
        isVerifiedOriginal
          ? `Verified official order · Extracted ${initialRows.length} row(s) (${rgilTotal} relevant to RGIL).`
          : `Extracted ${initialRows.length} row(s) (${rgilTotal} relevant to RGIL). Review highlighted checks before saving.`,
      );
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Unable to parse readmission document.';
      setParseError(msg);
      showToast(msg);
    } finally {
      setParsing(false);
    }
  };

  const updateRow = (rowKey: string, patch: Partial<EditableReviewRow>) => {
    setRows((prev) =>
      prev.map((r) => {
        if (r.rowKey !== rowKey) return r;
        const next: EditableReviewRow = { ...r, ...patch };
        if (
          patch.course !== undefined ||
          patch.targetSemester !== undefined ||
          patch.targetAcademicYear !== undefined
        ) {
          if (next.targetSemester && next.targetAcademicYear) {
            const calc = computeContinuingBatch(
              next.course,
              next.targetAcademicYear,
              next.targetSemester,
              next.regNo,
            );
            if (calc) {
              next.continuingBatch = calc.continuingBatch;
              next.studyYear = calc.studyYear;
              next.courseKey = calc.courseKey;
            }
          }
        }
        return next;
      }),
    );
  };

  const removeRow = (rowKey: string) => {
    setRows((prev) => prev.filter((r) => r.rowKey !== rowKey));
  };

  const hasBlockedDiscontinuedSelection = useMemo(() => {
    if (orderVerification?.verified) return false;
    return enrichedRows.some(
      (item) =>
        item.row.selected &&
        item.match.student?.status === 'Discontinued' &&
        item.effectiveStatus !== 'Discontinued',
    );
  }, [enrichedRows, orderVerification?.verified]);

  const handleApplySelected = async () => {
    const selectedItems = enrichedRows.filter((item) => item.row.selected);
    if (selectedItems.length === 0) {
      showToast('Check at least one student row in the preview table to apply.');
      return;
    }
    if (hasBlockedDiscontinuedSelection) {
      showToast(
        'Cannot reinstate Discontinued students without a verified original university PDF or scan order.',
      );
      return;
    }

    const payloadItems: ReadmissionApplyItem[] = [];
    for (const { row, match, effectiveStatus } of selectedItems) {
      const regToUse = match.student?.regNo || row.regNo.trim();
      const nameToUse = match.student?.fullName || row.studentName.trim();
      if (!regToUse || !nameToUse) {
        showToast('Every selected row must have both a Register Number and Student Name.');
        return;
      }
      const transferStatus: 'Readmitted' | 'Transferred In' | 'Transferred Out' =
        row.direction === 'transfer_in_rgil'
          ? 'Transferred In'
          : row.direction === 'transfer_out_rgil'
            ? 'Transferred Out'
            : 'Readmitted';

      const effectiveAy = row.targetAcademicYear || orderAy;
      const computedCohort =
        transferStatus !== 'Transferred Out' && row.targetSemester && effectiveAy
          ? computeContinuingBatch(row.course, effectiveAy, row.targetSemester, regToUse)?.continuingBatch || ''
          : '';
      const resolvedContinuingBatch =
        row.continuingBatch && row.continuingBatch !== row.originalBatch
          ? row.continuingBatch
          : computedCohort || row.continuingBatch || match.student?.batch || row.originalBatch;

      payloadItems.push({
        existingStudentId: match.student?.id,
        regNo: regToUse,
        fullName: nameToUse,
        course: row.course,
        originalBatch: match.student?.originalBatch || match.student?.batch || row.originalBatch,
        continuingBatch: resolvedContinuingBatch,
        targetStatus: effectiveStatus,
        readmittedSemester: row.targetSemester || 0,
        readmittedAcademicYear: effectiveAy,
        breakOfStudyYears: row.breakOfStudyYears,
        readmissionRemarks: row.remarks,
        transferStatus,
        transferCollege:
          transferStatus === 'Transferred Out'
            ? row.targetCollege
            : transferStatus === 'Transferred In'
              ? row.prevCollege
              : '',
        orderNo: orderNo.trim(),
        orderDate: orderDate.trim(),
      });
    }

    const archiveEntries: SavedReadmissionOrderEntry[] = enrichedRows.map(({ row, effectiveStatus }) => ({
      sNo: row.sNo,
      regNo: row.regNo,
      studentName: row.studentName,
      course: row.course,
      prevCourseRaw: row.prevCourseRaw,
      prevAcademicYear: row.prevAcademicYear,
      prevSemester: row.prevSemester,
      originalBatch: row.originalBatch,
      continuingBatch: row.continuingBatch,
      targetAcademicYear: row.targetAcademicYear || orderAy,
      targetSemester: row.targetSemester,
      breakOfStudyYears: row.breakOfStudyYears,
      direction: row.direction,
      targetStatus: effectiveStatus,
      prevCollege: row.prevCollege,
      targetCollege: row.targetCollege,
      remarks: row.remarks,
      applied: row.selected,
    }));

    // Capture administrator-verified edits for continuous learning on future uploads
    const correctionDiffs = collectCorrectionDiffs(rows, orderNo.trim());

    setApplying(true);
    try {
      const res = await applyReadmissionUpdates({
        orderNo: orderNo.trim(),
        orderDate: orderDate.trim(),
        academicYear: orderAy.trim(),
        subject: orderSubject.trim(),
        parserUsed: parserUsed || 'local-pdf',
        entries: archiveEntries,
        sourceFile: uploadedFileSnapshot,
        items: payloadItems,
        corrections: correctionDiffs,
      });
      setApplySummary({
        updatedCount: res.updatedCount,
        addedCount: res.addedCount,
        historyAddedCount: res.historyAddedCount,
        skippedDuplicateHistoryCount: res.skippedDuplicateHistoryCount,
        savedCorrectionsCount: res.savedCorrectionsCount,
        appliedRegNos: payloadItems.map((i) => i.regNo),
        savedOrder: res.savedOrder,
      });
      if (res.savedCorrectionsCount && res.savedCorrectionsCount > 0) {
        void loadCorrections();
      }
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Unable to apply readmission updates.');
    } finally {
      setApplying(false);
    }
  };

  const handleDownloadSavedCopy = async (order: SavedReadmissionOrder) => {
    setDownloadingId(order.id);
    try {
      const res = await fetchReadmissionOrderFile(order.id);
      const url = URL.createObjectURL(res.blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = res.fileName || order.sourceFileName || 'readmission-order';
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 5000);
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Unable to download saved order copy.');
    } finally {
      setDownloadingId(null);
    }
  };

  return (
    <div className="flex flex-col gap-gutter-md">
      {/* Academic Year <-> Semester <-> Continuing Batch Reference Matrix */}
      <section
        aria-label="Academic year batch cohort schedule"
        className="bg-light-surface-container-lowest border border-light-outline-variant rounded p-gutter-md flex flex-col gap-gutter-sm"
      >
        <div className="flex flex-wrap items-center justify-between gap-gutter-sm">
          <div>
            <h2 className="font-title text-title-md text-light-on-surface">
              Academic Year ↔ Active Exam Batch Mapping
            </h2>
            <p className="font-body text-body-md text-light-on-surface-variant">
              When a discontinued student is readmitted into a semester for a given Academic Year, they continue with the cohort writing that semester&apos;s exams while their original batch and full readmission history are preserved.
            </p>
          </div>
          <div className="flex items-center gap-gutter-sm">
            <label className="flex items-center gap-gutter-xs">
              <span className="font-label text-label-md text-light-on-surface-variant">Academic Year</span>
              <select
                value={scheduleAy}
                onChange={(e) => setScheduleAy(e.target.value)}
                className="px-2.5 py-1.5 rounded-sm bg-light-surface-container-low border border-light-outline-variant font-mono text-mono-md text-light-on-surface"
              >
                {ayOptions.map((ay) => (
                  <option key={ay} value={ay}>
                    AY {ay}
                  </option>
                ))}
              </select>
            </label>
            <button
              type="button"
              onClick={() => setShowSchedule((s) => !s)}
              className="px-2.5 py-1.5 rounded-sm border border-light-outline-variant text-light-primary font-label text-label-md hover:bg-light-surface-container-low cursor-pointer"
            >
              {showSchedule ? 'Hide table' : 'Show table'}
            </button>
          </div>
        </div>

        {showSchedule && (
          <div className="grid grid-cols-1 lg:grid-cols-2 gap-gutter-md pt-1">
            <div className="border border-light-outline-variant rounded-sm overflow-hidden">
              <div className="px-3 py-2 bg-light-surface-container-low border-b border-light-outline-variant font-label text-label-md text-light-on-surface uppercase">
                LL.B. (3-Year) · AY {scheduleAy}
              </div>
              <table className="w-full border-collapse text-left">
                <thead>
                  <tr className="border-b border-light-outline-variant bg-light-surface-container-lowest">
                    <th className="px-3 py-1.5 font-label text-label-md text-light-on-surface-variant">Year</th>
                    <th className="px-3 py-1.5 font-label text-label-md text-light-on-surface-variant">
                      Semesters Written
                    </th>
                    <th className="px-3 py-1.5 font-label text-label-md text-light-on-surface-variant">
                      Continuing Batch
                    </th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-light-outline-variant">
                  {llbSchedule.map((row) => (
                    <tr key={row.studyYear}>
                      <td className="px-3 py-1.5 font-body text-body-md text-light-on-surface">
                        {row.yearRoman} LL.B.
                      </td>
                      <td className="px-3 py-1.5 font-mono text-mono-md text-light-on-surface-variant">
                        Sem {row.oddRoman} &amp; {row.evenRoman} (Sem {row.oddSemester}, {row.evenSemester})
                      </td>
                      <td className="px-3 py-1.5 font-mono text-mono-md text-light-primary font-semibold">
                        Batch {row.batchLabel}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>

            <div className="border border-light-outline-variant rounded-sm overflow-hidden">
              <div className="px-3 py-2 bg-light-surface-container-low border-b border-light-outline-variant font-label text-label-md text-light-on-surface uppercase">
                B.A. LL.B. (5-Year) · AY {scheduleAy}
              </div>
              <table className="w-full border-collapse text-left">
                <thead>
                  <tr className="border-b border-light-outline-variant bg-light-surface-container-lowest">
                    <th className="px-3 py-1.5 font-label text-label-md text-light-on-surface-variant">Year</th>
                    <th className="px-3 py-1.5 font-label text-label-md text-light-on-surface-variant">
                      Semesters Written
                    </th>
                    <th className="px-3 py-1.5 font-label text-label-md text-light-on-surface-variant">
                      Continuing Batch
                    </th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-light-outline-variant">
                  {ballbSchedule.map((row) => (
                    <tr key={row.studyYear}>
                      <td className="px-3 py-1.5 font-body text-body-md text-light-on-surface">
                        {row.yearRoman} B.A. LL.B.
                      </td>
                      <td className="px-3 py-1.5 font-mono text-mono-md text-light-on-surface-variant">
                        Sem {row.oddRoman} &amp; {row.evenRoman} (Sem {row.oddSemester}, {row.evenSemester})
                      </td>
                      <td className="px-3 py-1.5 font-mono text-mono-md text-light-primary font-semibold">
                        Batch {row.batchLabel}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        )}
      </section>

      {/* Upload AKNU CDC Readmission / On-TC Document */}
      {!canProcess ? (
        <section className="bg-light-surface-container-lowest border border-light-outline-variant rounded p-gutter-md flex items-start gap-gutter-md">
          <span
            className="material-symbols-outlined text-light-on-surface-variant text-[22px] shrink-0"
            aria-hidden="true"
          >
            lock
          </span>
          <div className="flex flex-col gap-gutter-xs">
            <h2 className="font-title text-title-md text-light-on-surface">
              View-only access for readmission orders
            </h2>
            <p className="font-body text-body-md text-light-on-surface-variant">
              You can view and download archived university orders below. Ask the Super Admin to enable Edit or Bulk Upload permission to upload and apply new orders.
            </p>
          </div>
        </section>
      ) : (
        <section
          aria-label="Upload university readmission order"
          className="bg-light-surface-container-lowest border border-light-outline-variant rounded p-gutter-md flex flex-col gap-gutter-md"
        >
          <header className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-gutter-sm">
            <div className="flex items-center gap-gutter-sm">
              <span className="w-8 h-8 rounded-full bg-light-primary text-light-on-primary flex items-center justify-center shrink-0">
                <span className="material-symbols-outlined text-[18px]" aria-hidden="true">
                  assignment_turned_in
                </span>
              </span>
              <div>
                <h2 className="font-title text-title-md text-light-on-surface">
                  Intelligent Offline Readmission / On-TC Document Analysis
                </h2>
                <p className="font-body text-body-md text-light-on-surface-variant">
                  Reads any university proceedings layout (digital PDF, scanned PDF/image, or Excel/CSV) 100% offline, detects previous vs proposed study progression, flags conflicts &amp; duplicates, and learns from your verified corrections. Reinstating a <strong>Discontinued</strong> student requires an original official PDF or scan copy.
                </p>
              </div>
            </div>
          </header>

          <label
            onDragOver={(e) => e.preventDefault()}
            onDrop={(e) => {
              e.preventDefault();
              const dropped = e.dataTransfer.files?.[0];
              if (dropped) {
                setOrderFile(dropped);
                setParseError(null);
              }
            }}
            className="border-2 border-dashed border-light-outline-variant rounded bg-light-surface-container-low hover:border-light-primary hover:bg-light-surface-container p-6 flex flex-col items-center justify-center gap-gutter-xs text-center cursor-pointer transition-colors duration-state-change"
          >
            <span className="material-symbols-outlined text-light-primary text-[32px]" aria-hidden="true">
              document_scanner
            </span>
            <span className="font-title text-title-md text-light-on-surface">
              {orderFile ? orderFile.name : 'Drop Official University Readmission Order (PDF, Scan, or Excel/CSV) here'}
            </span>
            <span className="font-body text-body-md text-light-on-surface-variant">
              {orderFile
                ? `${Math.max(1, Math.round(orderFile.size / 1024))} KB ready for offline semantic analysis`
                : 'Supports digital PDFs, scanned PDFs/images (.png, .jpg, .webp), and flexible Excel/CSV tables (.xlsx, .xls, .csv)'}
            </span>
            <input
              type="file"
              accept=".pdf,.png,.jpg,.jpeg,.webp,.xlsx,.xls,.csv"
              onChange={(e) => {
                setOrderFile(e.target.files?.[0] || null);
                setParseError(null);
              }}
              className="hidden"
            />
          </label>

          {parseError && (
            <div
              role="alert"
              className="px-3 py-2.5 rounded-sm bg-light-error-container border border-light-error/30 text-light-on-error-container font-body text-body-md"
            >
              {parseError}
            </div>
          )}

          {parseWarning && (
            <div
              role="status"
              className="px-3 py-2.5 rounded-sm bg-warning-container border border-warning/30 text-on-warning-container font-body text-body-md"
            >
              {parseWarning}
            </div>
          )}

          <footer className="flex flex-wrap items-center justify-between gap-gutter-sm pt-gutter-sm border-t border-light-outline-variant">
            <div className="flex flex-wrap items-center gap-gutter-sm">
              <button
                type="button"
                onClick={handleParseFile}
                disabled={parsing || !orderFile}
                className="inline-flex items-center gap-gutter-xs px-4 py-2 rounded-sm bg-light-primary text-light-on-primary hover:bg-light-primary-container font-label text-label-lg cursor-pointer disabled:opacity-60"
              >
                <span className="material-symbols-outlined text-[18px]" aria-hidden="true">
                  {parsing ? 'hourglass_top' : 'verified_user'}
                </span>
                <span>{parsing ? 'Analyzing document offline...' : 'Analyze Order & Match Students'}</span>
              </button>
            </div>

            <label className="inline-flex items-center gap-gutter-xs">
              <span className="font-label text-label-md text-light-on-surface-variant">Offline engine:</span>
              <select
                value={parserMode}
                onChange={(e) =>
                  setParserMode(e.target.value === 'offline-fast' ? 'offline-fast' : 'offline-ollama')
                }
                className="px-2.5 py-1.5 rounded-sm bg-light-surface-container-low border border-light-outline-variant font-body text-body-md text-light-on-surface"
              >
                <option value="offline-ollama">Offline Semantic + Local Ollama (Auto)</option>
                <option value="offline-fast">Offline Semantic Only (Instant)</option>
              </select>
            </label>
          </footer>
        </section>
      )}

      {/* Review & Confirm Extracted Readmissions */}
      {canProcess && rows.length > 0 && (
        <section
          aria-label="Review and confirm readmission updates"
          className="bg-light-surface-container-lowest border border-light-outline-variant rounded p-gutter-md flex flex-col gap-gutter-md"
        >
          <div className="flex flex-col lg:flex-row lg:items-start lg:justify-between gap-gutter-md pb-gutter-sm border-b border-light-outline-variant">
            <div className="flex flex-col gap-gutter-xs">
              <div className="flex flex-wrap items-center gap-gutter-xs">
                <h2 className="font-title text-title-md text-light-on-surface">
                  Review Extracted Progression, Conflicts &amp; Continuing Batches
                </h2>
                {parserUsed && (
                  <span className="px-2 py-0.5 rounded-xs bg-light-surface-container-high text-light-on-surface-variant font-mono text-[11px]">
                    {parserUsed === 'local-pdf'
                      ? 'Offline PDF Semantic Engine'
                      : parserUsed === 'local-ocr'
                        ? 'Offline OCR Semantic Engine'
                        : parserUsed === 'local-ollama'
                          ? 'Offline Local Ollama Extraction'
                          : parserUsed === 'spreadsheet'
                            ? 'Offline Semantic Spreadsheet'
                            : 'Manual Entry'}
                  </span>
                )}
              </div>
              <p className="font-body text-body-md text-light-on-surface-variant">
                Review previous study details, break of study, proposed readmission semester, and highlighted warnings. Any corrections you make are automatically learned for future orders.
              </p>
              {orderSubject && (
                <p className="font-mono text-[12px] text-light-on-surface-variant">{orderSubject}</p>
              )}
            </div>

            <div className="flex flex-wrap items-center gap-gutter-xs">
              <span className="px-2.5 py-1 rounded-xs bg-success-container text-on-success-container font-label text-label-md tabular-nums">
                {counts.readmRgil} RGIL Readmission
              </span>
              {counts.transferIn > 0 && (
                <span className="px-2.5 py-1 rounded-xs bg-light-secondary-container text-light-on-secondary-container font-label text-label-md tabular-nums">
                  {counts.transferIn} Transfer In
                </span>
              )}
              {counts.transferOut > 0 && (
                <span className="px-2.5 py-1 rounded-xs bg-light-error-container text-light-on-error-container font-label text-label-md tabular-nums">
                  {counts.transferOut} Transfer Out
                </span>
              )}
              {counts.conflictCount > 0 && (
                <span className="px-2.5 py-1 rounded-xs bg-warning-container text-on-warning-container font-label text-label-md tabular-nums">
                  {counts.conflictCount} Need Review
                </span>
              )}
              {counts.otherColleges > 0 && (
                <label className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-xs bg-light-surface-container-low border border-light-outline-variant font-label text-label-md text-light-on-surface-variant cursor-pointer">
                  <input
                    type="checkbox"
                    checked={showOtherColleges}
                    onChange={(e) => setShowOtherColleges(e.target.checked)}
                    className="w-3.5 h-3.5 accent-light-primary"
                  />
                  <span>Show {counts.otherColleges} other-college row(s)</span>
                </label>
              )}
            </div>
          </div>

          {/* Pipeline Intelligence Summary Strip */}
          {pipelineSummary && (
            <div className="px-3.5 py-2 rounded-sm bg-light-surface-container-low border border-light-outline-variant flex flex-wrap items-center justify-between gap-2 text-[12px]">
              <div className="flex flex-wrap items-center gap-3 font-body text-light-on-surface-variant">
                <span>
                  <strong>Stage 1:</strong> {pipelineSummary.extractionMethod}
                </span>
                <span>
                  <strong>Stage 2 (Ollama):</strong>{' '}
                  {pipelineSummary.ollamaStatus === 'used'
                    ? `Active (${pipelineSummary.ollamaModel || 'local'} · ${pipelineSummary.ollamaRefinedRows} row(s) refined)`
                    : pipelineSummary.ollamaStatus === 'not_needed'
                      ? 'All rows high-confidence (skipped)'
                      : pipelineSummary.ollamaStatus === 'skipped_fast_mode'
                        ? 'Fast deterministic mode'
                        : 'Offline (used built-in deterministic engine)'}
                </span>
                {pipelineSummary.correctionsApplied > 0 && (
                  <span className="text-light-primary font-semibold">
                    {pipelineSummary.correctionsApplied} learned correction(s) auto-applied
                  </span>
                )}
              </div>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={() =>
                    setRows((prev) =>
                      prev.map((r) => ({
                        ...r,
                        selected:
                          r.direction !== 'other_college' &&
                          !(r.validationFlags || []).some((f) => f.code === 'ALREADY_APPLIED'),
                      })),
                    )
                  }
                  className="px-2 py-0.5 rounded-xs border border-light-outline-variant bg-light-surface-container-lowest hover:bg-light-surface-container font-label text-[11px] text-light-primary cursor-pointer"
                >
                  Select Valid RGIL
                </button>
                <button
                  type="button"
                  onClick={() => setRows((prev) => prev.map((r) => ({ ...r, selected: false })))}
                  className="px-2 py-0.5 rounded-xs border border-light-outline-variant bg-light-surface-container-lowest hover:bg-light-surface-container font-label text-[11px] text-light-on-surface-variant cursor-pointer"
                >
                  Uncheck All
                </button>
              </div>
            </div>
          )}

          {/* Duplicate Order Alert */}
          {pipelineSummary?.duplicateOrderMatch && (
            <div
              role="alert"
              className="px-3.5 py-2.5 rounded-sm bg-warning-container border border-warning/40 text-on-warning-container flex flex-wrap items-center justify-between gap-2"
            >
              <div className="flex items-center gap-2 font-body text-body-md">
                <span className="material-symbols-outlined text-[18px]" aria-hidden="true">
                  warning
                </span>
                <span>
                  <strong>Duplicate order detected:</strong> Order{' '}
                  <span className="font-mono font-semibold">
                    {pipelineSummary.duplicateOrderMatch.orderNo}
                  </span>{' '}
                  was already archived on{' '}
                  {new Date(pipelineSummary.duplicateOrderMatch.createdAt).toLocaleDateString('en-IN', {
                    day: '2-digit',
                    month: 'short',
                    year: 'numeric',
                  })}
                  . Already-applied students are unchecked automatically to prevent duplicate entries.
                </span>
              </div>
            </div>
          )}

          {/* Document Authenticity Verification Banner */}
          {orderVerification && (
            <div
              role="status"
              className={`px-3.5 py-2.5 rounded-sm border flex flex-col gap-1 ${
                orderVerification.verified
                  ? 'bg-success-container border-success/30 text-on-success-container'
                  : 'bg-light-error-container border-light-error/30 text-light-on-error-container'
              }`}
            >
              <div className="flex flex-wrap items-center justify-between gap-gutter-xs">
                <div className="inline-flex items-center gap-1.5 font-label text-label-md">
                  <span className="material-symbols-outlined text-[18px]" aria-hidden="true">
                    {orderVerification.verified ? 'verified' : 'gpp_bad'}
                  </span>
                  <span>
                    {orderVerification.verified
                      ? 'Verified Original University Readmission Order'
                      : 'Document Authenticity Not Verified — Discontinued Students Locked'}
                  </span>
                </div>
                {orderVerification.sha256 && (
                  <span className="font-mono text-[11px] opacity-85">
                    SHA-256: {orderVerification.sha256.slice(0, 16)}…
                  </span>
                )}
              </div>
              {orderVerification.verified ? (
                <div className="font-body text-[12px] opacity-90">
                  {orderVerification.checks.join(' · ')}
                </div>
              ) : (
                <div className="font-body text-body-md">
                  {orderVerification.failureReason ||
                    'Only an original, verifiable university PDF or scanned order can reinstate Discontinued students.'}
                </div>
              )}
            </div>
          )}

          {/* Order Metadata Inputs */}
          <div className="grid grid-cols-1 md:grid-cols-3 gap-gutter-sm bg-light-surface-container-low border border-light-outline-variant rounded-sm p-gutter-sm">
            <label className="flex flex-col gap-1">
              <span className="font-label text-label-md text-light-on-surface-variant">
                University Proceedings / Order No.
              </span>
              <input
                type="text"
                value={orderNo}
                onChange={(e) => setOrderNo(e.target.value)}
                placeholder="e.g. No.AKNU/CDC/LLB & BA LLB/Break/Transfer/2025-26/05"
                className="px-2.5 py-1.5 rounded-sm bg-light-surface-container-lowest border border-light-outline-variant font-mono text-mono-md text-light-on-surface"
              />
            </label>
            <label className="flex flex-col gap-1">
              <span className="font-label text-label-md text-light-on-surface-variant">Order Date</span>
              <input
                type="text"
                value={orderDate}
                onChange={(e) => setOrderDate(e.target.value)}
                placeholder="e.g. 19.01.2026"
                className="px-2.5 py-1.5 rounded-sm bg-light-surface-container-lowest border border-light-outline-variant font-mono text-mono-md text-light-on-surface"
              />
            </label>
            <label className="flex flex-col gap-1">
              <span className="font-label text-label-md text-light-on-surface-variant">
                Readmission Academic Year
              </span>
              <input
                type="text"
                value={orderAy}
                onChange={(e) => setOrderAy(e.target.value)}
                placeholder="e.g. 2025–26"
                className="px-2.5 py-1.5 rounded-sm bg-light-surface-container-lowest border border-light-outline-variant font-mono text-mono-md text-light-on-surface"
              />
            </label>
          </div>

          {/* Interactive Review Table */}
          <div className="border border-light-outline-variant rounded-sm overflow-x-auto">
            <table className="w-full border-collapse text-left">
              <thead>
                <tr className="bg-light-surface-container-low border-b border-light-outline-variant">
                  <th className="px-2.5 py-2 font-label text-label-md text-light-on-surface-variant uppercase">
                    Approve
                  </th>
                  <th className="px-2.5 py-2 font-label text-label-md text-light-on-surface-variant uppercase">
                    Category
                  </th>
                  <th className="px-2.5 py-2 font-label text-label-md text-light-on-surface-variant uppercase">
                    Regd. No. &amp; Candidate
                  </th>
                  <th className="px-2.5 py-2 font-label text-label-md text-light-on-surface-variant uppercase">
                    Database Match &amp; Checks
                  </th>
                  <th className="px-2.5 py-2 font-label text-label-md text-light-on-surface-variant uppercase">
                    Previous Study &amp; Break
                  </th>
                  <th className="px-2.5 py-2 font-label text-label-md text-light-on-surface-variant uppercase">
                    Readmitted Into (Course · Sem · AY)
                  </th>
                  <th className="px-2.5 py-2 font-label text-label-md text-light-on-surface-variant uppercase">
                    Cohort Shift
                  </th>
                  <th className="px-2.5 py-2 font-label text-label-md text-light-on-surface-variant uppercase">
                    New Status
                  </th>
                  <th className="px-2.5 py-2 font-label text-label-md text-light-on-surface-variant uppercase">
                    Action
                  </th>
                </tr>
              </thead>
              <tbody className="divide-y divide-light-outline-variant">
                {visibleItems.length === 0 ? (
                  <tr>
                    <td
                      colSpan={9}
                      className="px-4 py-6 text-center font-body text-body-md text-light-on-surface-variant"
                    >
                      No RGIL entries found in this document. Toggle &ldquo;Show other-college rows&rdquo; above to inspect all extracted rows.
                    </td>
                  </tr>
                ) : (
                  visibleItems.map(({ row, match, effectiveStatus }) => {
                    const badge = directionBadge(row.direction);
                    const prevBatchDisplay =
                      match.student?.batch || row.originalBatch || '—';
                    const batchChanged =
                      row.direction !== 'transfer_out_rgil' &&
                      row.continuingBatch &&
                      prevBatchDisplay !== '—' &&
                      prevBatchDisplay !== row.continuingBatch;
                    const isDiscontinuedStudent = match.student?.status === 'Discontinued';
                    const lockedByUnverifiedOrder =
                      isDiscontinuedStudent && !orderVerification?.verified;
                    const flags = row.validationFlags || [];
                    const hasError = flags.some((f) => f.severity === 'error');
                    const hasWarning = flags.some((f) => f.severity === 'warning');
                    const missingReg = cleanRegNoDigits(row.regNo).length < 8;
                    const missingTargetSem = !row.targetSemester && row.direction !== 'transfer_out_rgil';

                    return (
                      <tr
                        key={row.rowKey}
                        className={
                          row.direction === 'other_college'
                            ? 'opacity-65 bg-light-surface-container-low/40'
                            : hasError
                              ? 'bg-light-error-container/20'
                              : hasWarning
                                ? 'bg-warning-container/20'
                                : row.selected
                                  ? 'bg-light-surface-container-low/30'
                                  : ''
                        }
                      >
                        <td className="px-2.5 py-2.5 align-top">
                          <input
                            type="checkbox"
                            checked={lockedByUnverifiedOrder ? false : row.selected}
                            disabled={lockedByUnverifiedOrder}
                            onChange={(e) => updateRow(row.rowKey, { selected: e.target.checked })}
                            aria-label={`Select ${row.studentName || row.regNo}`}
                            className="mt-1 w-4 h-4 accent-light-primary cursor-pointer disabled:cursor-not-allowed disabled:opacity-40"
                          />
                        </td>
                        <td className="px-2.5 py-2.5 align-top whitespace-nowrap">
                          <span
                            className={`inline-flex items-center px-2 py-0.5 rounded-xs font-label text-[12px] ${badge.className}`}
                          >
                            {badge.label}
                          </span>
                          <div className="font-mono text-[11px] text-light-on-surface-variant mt-1">
                            S.No {row.sNo || '—'}
                          </div>
                          {row.confidence && (
                            <div
                              className={`font-label text-[10px] uppercase mt-0.5 ${
                                row.confidence === 'high'
                                  ? 'text-success'
                                  : row.confidence === 'medium'
                                    ? 'text-warning'
                                    : 'text-light-error'
                              }`}
                            >
                              {row.confidence} confidence
                            </div>
                          )}
                        </td>
                        <td className="px-2.5 py-2.5 align-top min-w-[195px]">
                          <input
                            type="text"
                            value={row.regNo}
                            onChange={(e) => updateRow(row.rowKey, { regNo: e.target.value })}
                            placeholder="Regd. No."
                            className={`w-full px-2 py-1 rounded-sm bg-light-surface-container-lowest border font-mono text-mono-md text-light-primary ${
                              missingReg ? 'border-light-error' : 'border-light-outline-variant'
                            }`}
                          />
                          <input
                            type="text"
                            value={row.studentName}
                            onChange={(e) => updateRow(row.rowKey, { studentName: e.target.value })}
                            placeholder="Student full name"
                            className={`mt-1 w-full px-2 py-1 rounded-sm bg-light-surface-container-lowest border font-body text-body-md text-light-on-surface ${
                              !row.studentName.trim() ? 'border-light-error' : 'border-light-outline-variant'
                            }`}
                          />
                          {row.progressionSummary && (
                            <div className="font-body text-[11px] text-light-on-surface-variant mt-1 leading-snug">
                              {row.progressionSummary}
                            </div>
                          )}
                        </td>
                        <td className="px-2.5 py-2.5 align-top min-w-[210px]">
                          {match.student ? (
                            <div className="flex flex-col gap-0.5">
                              <button
                                type="button"
                                onClick={() =>
                                  navigate('student-details', { studentId: match.student!.id })
                                }
                                className="text-left font-body text-body-md text-light-primary hover:underline cursor-pointer"
                              >
                                {match.student.fullName}
                              </button>
                              <div className="font-mono text-[12px] text-light-on-surface-variant">
                                Current: <strong>{match.student.status}</strong> · Batch{' '}
                                {match.student.batch}
                                {match.student.arrearsCount > 0
                                  ? ` · ${match.student.arrearsCount} arrears`
                                  : ''}
                              </div>
                              <div
                                className={`font-label text-[11px] ${
                                  match.matchType === 'exact_reg'
                                    ? 'text-success'
                                    : 'text-warning'
                                }`}
                              >
                                {match.confidenceNote}
                              </div>
                              {lockedByUnverifiedOrder && (
                                <div className="font-label text-[11px] text-light-error mt-0.5">
                                  Locked: Verified original university PDF/scan required
                                </div>
                              )}
                            </div>
                          ) : (
                            <div className="flex flex-col gap-0.5">
                              <span className="font-label text-label-md text-warning">
                                Not found in DB
                              </span>
                              <span className="font-body text-[12px] text-light-on-surface-variant">
                                {row.direction === 'transfer_in_rgil'
                                  ? 'Will create new RGIL record in continuing batch'
                                  : 'Verify Regd. No. or leave checked to add record'}
                              </span>
                            </div>
                          )}

                          {/* Inline Validation, Conflict & Auto-Correction Badges */}
                          {flags.length > 0 && (
                            <div className="mt-1.5 flex flex-col gap-1">
                              {flags.map((f, fIdx) => (
                                <div
                                  key={`${f.code}-${fIdx}`}
                                  className={`px-1.5 py-0.5 rounded-xs font-body text-[11px] leading-tight ${
                                    f.severity === 'error'
                                      ? 'bg-light-error-container text-light-on-error-container'
                                      : f.severity === 'warning'
                                        ? 'bg-warning-container text-on-warning-container'
                                        : 'bg-light-secondary-container text-light-on-secondary-container'
                                  }`}
                                >
                                  {f.message}
                                </div>
                              ))}
                            </div>
                          )}
                        </td>
                        <td className="px-2.5 py-2.5 align-top min-w-[180px]">
                          <div className="flex flex-wrap gap-1">
                            <select
                              value={row.prevSemester ?? ''}
                              onChange={(e) =>
                                updateRow(row.rowKey, {
                                  prevSemester: e.target.value ? Number(e.target.value) : null,
                                })
                              }
                              aria-label="Previous semester"
                              className="px-1.5 py-1 rounded-sm bg-light-surface-container-lowest border border-light-outline-variant font-mono text-[12px] text-light-on-surface"
                            >
                              <option value="">Prev Sem —</option>
                              {Array.from({ length: 10 }, (_, i) => i + 1).map((sem) => (
                                <option key={sem} value={sem}>
                                  Sem {semesterToRoman(sem)}
                                </option>
                              ))}
                            </select>
                            <input
                              type="text"
                              value={row.prevAcademicYear}
                              onChange={(e) =>
                                updateRow(row.rowKey, { prevAcademicYear: e.target.value })
                              }
                              placeholder="Prev AY"
                              aria-label="Previous academic year"
                              className="w-20 px-1.5 py-1 rounded-sm bg-light-surface-container-lowest border border-light-outline-variant font-mono text-[12px] text-light-on-surface"
                            />
                          </div>
                          <input
                            type="text"
                            value={row.breakOfStudyYears}
                            onChange={(e) =>
                              updateRow(row.rowKey, { breakOfStudyYears: e.target.value })
                            }
                            placeholder="Break of study (e.g. 2024–25)"
                            aria-label="Break of study years"
                            className="mt-1 w-full px-1.5 py-1 rounded-sm bg-light-surface-container-lowest border border-light-outline-variant font-mono text-[12px] text-light-on-surface"
                          />
                          {(row.prevCourseRaw || row.prevCollege) && (
                            <div className="font-body text-[11px] text-light-on-surface-variant mt-1 leading-snug">
                              {row.prevCourseRaw ? <span>{row.prevCourseRaw}</span> : null}
                              {row.prevCourseRaw && row.prevCollege ? ' · ' : ''}
                              {row.prevCollege ? <span>{row.prevCollege}</span> : null}
                            </div>
                          )}
                        </td>
                        <td className="px-2.5 py-2.5 align-top min-w-[225px]">
                          <div className="flex flex-wrap gap-1.5">
                            <select
                              value={row.course}
                              onChange={(e) =>
                                updateRow(row.rowKey, {
                                  course: e.target.value as 'LL.B. (3-Year)' | 'B.A. LL.B. (5-Year)',
                                })
                              }
                              className="px-2 py-1 rounded-sm bg-light-surface-container-lowest border border-light-outline-variant font-body text-[13px] text-light-on-surface"
                            >
                              <option value="LL.B. (3-Year)">LL.B. (3-Year)</option>
                              <option value="B.A. LL.B. (5-Year)">B.A. LL.B. (5-Year)</option>
                            </select>
                            <select
                              value={row.targetSemester || ''}
                              onChange={(e) =>
                                updateRow(row.rowKey, {
                                  targetSemester: e.target.value ? Number(e.target.value) : null,
                                })
                              }
                              className={`px-2 py-1 rounded-sm bg-light-surface-container-lowest border font-mono text-[13px] text-light-on-surface ${
                                missingTargetSem ? 'border-light-error' : 'border-light-outline-variant'
                              }`}
                            >
                              <option value="">Sem —</option>
                              {Array.from(
                                { length: row.course === 'B.A. LL.B. (5-Year)' ? 10 : 6 },
                                (_, i) => i + 1,
                              ).map((sem) => (
                                <option key={sem} value={sem}>
                                  Sem {semesterToRoman(sem)} ({sem})
                                </option>
                              ))}
                            </select>
                            <input
                              type="text"
                              value={row.targetAcademicYear}
                              onChange={(e) =>
                                updateRow(row.rowKey, { targetAcademicYear: e.target.value })
                              }
                              aria-label="Target academic year"
                              className="w-24 px-2 py-1 rounded-sm bg-light-surface-container-lowest border border-light-outline-variant font-mono text-[13px] text-light-on-surface"
                            />
                          </div>
                          {row.direction === 'other_college' && row.targetCourseRaw && (
                            <div className="font-mono text-[11px] text-light-on-surface-variant mt-1">
                              Document course: {row.targetCourseRaw}
                            </div>
                          )}
                          <input
                            type="text"
                            value={row.remarks}
                            onChange={(e) => updateRow(row.rowKey, { remarks: e.target.value })}
                            placeholder="Order remarks"
                            aria-label="Order remarks"
                            className="mt-1 w-full px-2 py-1 rounded-sm bg-light-surface-container-lowest border border-light-outline-variant font-body text-[12px] text-light-on-surface-variant"
                          />
                          {row.direction === 'transfer_out_rgil' && row.targetCollege && (
                            <div className="font-body text-[12px] text-light-error mt-1">
                              Transferring to: {row.targetCollege}
                            </div>
                          )}
                          {row.direction === 'transfer_in_rgil' && row.prevCollege && (
                            <div className="font-body text-[12px] text-light-primary mt-1">
                              From: {row.prevCollege}
                            </div>
                          )}
                        </td>
                        <td className="px-2.5 py-2.5 align-top whitespace-nowrap">
                          {row.direction === 'transfer_out_rgil' ? (
                            <span className="font-mono text-mono-md text-light-error">
                              Leaving RGIL
                            </span>
                          ) : (
                            <div className="flex flex-col gap-1">
                              <div className="flex items-center gap-1 font-mono text-mono-md">
                                <span className="text-light-on-surface-variant">
                                  {prevBatchDisplay}
                                </span>
                                <span className="text-light-on-surface-variant">→</span>
                                <input
                                  type="text"
                                  value={row.continuingBatch}
                                  onChange={(e) =>
                                    updateRow(row.rowKey, { continuingBatch: e.target.value })
                                  }
                                  aria-label="Continuing batch"
                                  className={`w-24 px-2 py-0.5 rounded-sm border font-mono text-mono-md font-semibold ${
                                    batchChanged
                                      ? 'bg-warning-container/60 border-warning text-light-on-surface'
                                      : 'bg-light-surface-container-lowest border-light-outline-variant text-light-primary'
                                  }`}
                                />
                              </div>
                              {batchChanged && (
                                <span className="font-label text-[11px] text-warning">
                                  Continues with {row.continuingBatch} cohort
                                </span>
                              )}
                            </div>
                          )}
                        </td>
                        <td className="px-2.5 py-2.5 align-top">
                          <select
                            value={effectiveStatus}
                            onChange={(e) =>
                              updateRow(row.rowKey, {
                                targetStatus: e.target.value as StudentStatus,
                                statusTouched: true,
                              })
                            }
                            aria-label={`New status for ${row.studentName || row.regNo}`}
                            className="px-2 py-1 rounded-sm bg-light-surface-container-lowest border border-light-outline-variant font-label text-label-md text-light-on-surface"
                          >
                            <option value="Provisional">Provisional (Continuing)</option>
                            <option value="Arrears">Arrears (Continuing w/ Backlogs)</option>
                            <option value="Final">Final</option>
                            <option value="Discontinued">Discontinued</option>
                          </select>
                        </td>
                        <td className="px-2.5 py-2.5 align-top">
                          <button
                            type="button"
                            onClick={() => removeRow(row.rowKey)}
                            aria-label="Remove row from preview"
                            className="p-1 rounded-sm text-light-on-surface-variant hover:text-light-error hover:bg-light-error-container/40 cursor-pointer"
                          >
                            <span className="material-symbols-outlined text-[18px]">delete</span>
                          </button>
                        </td>
                      </tr>
                    );
                  })
                )}
              </tbody>
            </table>
          </div>

          {applySummary && (
            <div className="px-4 py-3 rounded-sm bg-success-container border border-success/30 text-on-success-container flex flex-wrap items-center justify-between gap-gutter-sm">
              <div className="font-body text-body-md">
                <strong>Saved to database:</strong> Updated {applySummary.updatedCount} existing
                student(s)
                {applySummary.addedCount > 0 ? ` and added ${applySummary.addedCount} new record(s)` : ''}
                {applySummary.historyAddedCount
                  ? ` · ${applySummary.historyAddedCount} readmission history entry/entries recorded`
                  : ''}
                {applySummary.skippedDuplicateHistoryCount
                  ? ` (${applySummary.skippedDuplicateHistoryCount} duplicate history entry skipped)`
                  : ''}
                {applySummary.savedCorrectionsCount
                  ? ` · ${applySummary.savedCorrectionsCount} verified correction(s) saved for future orders`
                  : ''}
                .
              </div>
              <div className="flex flex-wrap items-center gap-gutter-xs">
                {applySummary.savedOrder && (
                  <button
                    type="button"
                    onClick={() => openOrderViewer(applySummary.savedOrder)}
                    className="px-3 py-1.5 rounded-sm bg-light-primary text-light-on-primary font-label text-label-md hover:bg-light-primary-container cursor-pointer"
                  >
                    View Saved Order Copy
                  </button>
                )}
                <button
                  type="button"
                  onClick={() => navigate('students')}
                  className="px-3 py-1.5 rounded-sm bg-light-surface-container-lowest text-light-primary border border-light-outline-variant font-label text-label-md hover:bg-light-surface-container-low cursor-pointer"
                >
                  View Students
                </button>
              </div>
            </div>
          )}

          <footer className="flex flex-wrap items-center justify-between gap-gutter-sm pt-gutter-sm border-t border-light-outline-variant">
            <div className="font-body text-body-md text-light-on-surface-variant tabular-nums">
              <strong>{counts.selectedCount}</strong> row(s) approved to apply ·{' '}
              {counts.matchedCount} matched to existing database records
            </div>
            <div className="flex flex-wrap items-center gap-gutter-sm">
              <button
                type="button"
                onClick={() => {
                  setRows([]);
                  setApplySummary(null);
                  setParseError(null);
                  setOrderVerification(null);
                  setPipelineSummary(null);
                  setUploadedFileSnapshot(null);
                }}
                className="px-3 py-2 rounded-sm bg-light-surface-container-lowest border border-light-outline-variant text-light-on-surface-variant hover:bg-light-surface-container-low font-label text-label-md cursor-pointer"
              >
                Clear preview
              </button>
              <button
                type="button"
                onClick={handleApplySelected}
                disabled={applying || counts.selectedCount === 0 || hasBlockedDiscontinuedSelection}
                className="inline-flex items-center gap-gutter-xs px-4 py-2 rounded-sm bg-success text-on-success font-label text-label-lg cursor-pointer disabled:opacity-60"
              >
                <span className="material-symbols-outlined text-[18px]" aria-hidden="true">
                  check_circle
                </span>
                <span>
                  {applying
                    ? 'Verifying & saving updates...'
                    : `Approve & Save ${counts.selectedCount} Update(s)`}
                </span>
              </button>
            </div>
          </footer>
        </section>
      )}

      {/* Saved University Readmission Orders Archive */}
      <section
        aria-label="Saved university readmission orders archive"
        className="bg-light-surface-container-lowest border border-light-outline-variant rounded p-gutter-md flex flex-col gap-gutter-md"
      >
        <header className="flex flex-wrap items-center justify-between gap-gutter-sm pb-gutter-sm border-b border-light-outline-variant">
          <div className="flex items-center gap-gutter-sm">
            <span className="w-8 h-8 rounded-full bg-light-surface-container-high text-light-primary flex items-center justify-center shrink-0">
              <span className="material-symbols-outlined text-[18px]" aria-hidden="true">
                inventory_2
              </span>
            </span>
            <div>
              <h2 className="font-title text-title-md text-light-on-surface">
                Saved Readmission Orders Archive ({savedReadmissionOrders.length})
              </h2>
              <p className="font-body text-body-md text-light-on-surface-variant">
                Every applied university proceedings copy (PDF/scan/Excel) and all matched student entries are permanently stored in your SQLite database with full historical preservation.
              </p>
            </div>
          </div>
        </header>

        {savedReadmissionOrders.length === 0 ? (
          <p className="font-body text-body-md text-light-on-surface-variant py-4 text-center">
            No readmission orders archived yet. Upload an AKNU proceedings file above and click Approve &amp; Save to store the order copy and student updates.
          </p>
        ) : (
          <div className="overflow-x-auto border border-light-outline-variant rounded">
            <table className="w-full border-collapse text-left">
              <thead>
                <tr className="bg-light-surface-container-low border-b border-light-outline-variant">
                  <th className="px-3 py-2 font-label text-label-sm text-light-on-surface-variant uppercase">
                    Order Reference &amp; File
                  </th>
                  <th className="px-3 py-2 font-label text-label-sm text-light-on-surface-variant uppercase">
                    Academic Year
                  </th>
                  <th className="px-3 py-2 font-label text-label-sm text-light-on-surface-variant uppercase">
                    Students Applied
                  </th>
                  <th className="px-3 py-2 font-label text-label-sm text-light-on-surface-variant uppercase">
                    Saved By
                  </th>
                  <th className="px-3 py-2 font-label text-label-sm text-light-on-surface-variant uppercase text-right">
                    Actions
                  </th>
                </tr>
              </thead>
              <tbody className="divide-y divide-light-outline-variant">
                {savedReadmissionOrders.map((ord) => (
                  <tr
                    key={ord.id}
                    data-nav-row-id={ord.id}
                    className="hover:bg-light-surface-container-low"
                  >
                    <td className="px-3 py-2.5 align-top">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="font-mono text-mono-sm text-light-primary font-semibold break-all">
                          {ord.orderNo || 'University Readmission Order'}
                        </span>
                        {ord.orderVerified && (
                          <span className="inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded-xs bg-success-container text-on-success-container font-label text-[11px]">
                            <span className="material-symbols-outlined text-[13px]" aria-hidden="true">
                              verified
                            </span>
                            <span>Verified Original</span>
                          </span>
                        )}
                      </div>
                      <div className="font-body text-[12px] text-light-on-surface-variant mt-0.5">
                        {ord.orderDate ? `Dt. ${ord.orderDate}` : ''}
                        {ord.orderDate && ord.sourceFileName ? ' · ' : ''}
                        {ord.sourceFileName
                          ? `${ord.sourceFileName} (${Math.max(1, Math.round(ord.sourceFileSize / 1024))} KB)`
                          : 'No attached file'}
                        {ord.sourceFileSha256 ? ` · SHA-256 ${ord.sourceFileSha256.slice(0, 12)}…` : ''}
                      </div>
                    </td>
                    <td className="px-3 py-2.5 align-top font-mono text-mono-sm text-light-on-surface whitespace-nowrap">
                      {ord.academicYear || '—'}
                    </td>
                    <td className="px-3 py-2.5 align-top font-body text-body-md text-light-on-surface whitespace-nowrap">
                      <span>{ord.updatedCount} updated</span>
                      {ord.addedCount > 0 && <span> · {ord.addedCount} added</span>}
                      <div className="font-mono text-[11px] text-light-on-surface-variant">
                        {ord.entries.length} total row(s) recorded
                      </div>
                    </td>
                    <td className="px-3 py-2.5 align-top font-body text-body-md text-light-on-surface-variant whitespace-nowrap">
                      <div>{ord.appliedByUsername || 'Admin'}</div>
                      <div className="font-mono text-[11px]">
                        {new Date(ord.createdAt).toLocaleDateString('en-IN', {
                          day: '2-digit',
                          month: 'short',
                          year: 'numeric',
                        })}
                      </div>
                    </td>
                    <td className="px-3 py-2.5 align-top text-right whitespace-nowrap">
                      <div className="inline-flex items-center gap-gutter-xs">
                        <button
                          type="button"
                          onClick={() => openOrderViewer(ord)}
                          className="inline-flex items-center gap-1 px-2.5 py-1 rounded-sm bg-light-primary text-light-on-primary hover:bg-light-primary-container font-label text-label-sm cursor-pointer"
                        >
                          <span className="material-symbols-outlined text-[15px]" aria-hidden="true">
                            visibility
                          </span>
                          <span>View Order</span>
                        </button>
                        {ord.hasFileCopy && (
                          <button
                            type="button"
                            disabled={downloadingId === ord.id}
                            onClick={() => handleDownloadSavedCopy(ord)}
                            className="inline-flex items-center gap-1 px-2.5 py-1 rounded-sm bg-light-surface-container-lowest border border-light-outline-variant text-light-primary hover:bg-light-surface-container font-label text-label-sm cursor-pointer disabled:opacity-60"
                          >
                            <span className="material-symbols-outlined text-[15px]" aria-hidden="true">
                              download
                            </span>
                            <span>{downloadingId === ord.id ? '...' : 'Copy'}</span>
                          </button>
                        )}
                        {canDelete && (
                          confirmDeleteId === ord.id ? (
                            <button
                              type="button"
                              onClick={async () => {
                                await deleteSavedReadmissionOrder(ord.id);
                                setConfirmDeleteId(null);
                              }}
                              className="px-2 py-1 rounded-sm bg-light-error text-light-on-error font-label text-label-sm cursor-pointer"
                            >
                              Confirm
                            </button>
                          ) : (
                            <button
                              type="button"
                              onClick={() => setConfirmDeleteId(ord.id)}
                              aria-label="Delete saved order"
                              className="p-1 rounded-sm text-light-on-surface-variant hover:text-light-error hover:bg-light-error-container/40 cursor-pointer"
                            >
                              <span className="material-symbols-outlined text-[16px]" aria-hidden="true">
                                delete
                              </span>
                            </button>
                          )
                        )}
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      {/* Continuous Learning: Learned Extraction Corrections Memory */}
      <section
        aria-label="Learned extraction corrections memory"
        className="bg-light-surface-container-lowest border border-light-outline-variant rounded p-gutter-md flex flex-col gap-gutter-sm"
      >
        <div className="flex flex-wrap items-center justify-between gap-gutter-sm">
          <div>
            <h2 className="font-title text-title-md text-light-on-surface">
              Learned Extraction Corrections ({savedCorrections.length})
            </h2>
            <p className="font-body text-body-md text-light-on-surface-variant">
              Administrator-verified edits made during review are remembered locally so recurring OCR quirks, register numbers, or college/course names are automatically fixed on future uploads.
            </p>
          </div>
          <button
            type="button"
            onClick={() => setShowCorrectionsPanel((v) => !v)}
            className="px-2.5 py-1.5 rounded-sm border border-light-outline-variant text-light-primary font-label text-label-md hover:bg-light-surface-container-low cursor-pointer"
          >
            {showCorrectionsPanel ? 'Hide patterns' : `View ${savedCorrections.length} pattern(s)`}
          </button>
        </div>

        {showCorrectionsPanel && (
          savedCorrections.length === 0 ? (
            <p className="font-body text-body-md text-light-on-surface-variant py-3 text-center">
              No correction patterns stored yet. Whenever you edit an extracted field in the review table and save an order, it is stored here automatically.
            </p>
          ) : (
            <div className="overflow-x-auto border border-light-outline-variant rounded-sm">
              <table className="w-full border-collapse text-left">
                <thead>
                  <tr className="bg-light-surface-container-low border-b border-light-outline-variant">
                    <th className="px-3 py-1.5 font-label text-label-sm text-light-on-surface-variant uppercase">
                      Field
                    </th>
                    <th className="px-3 py-1.5 font-label text-label-sm text-light-on-surface-variant uppercase">
                      Extracted Raw Text
                    </th>
                    <th className="px-3 py-1.5 font-label text-label-sm text-light-on-surface-variant uppercase">
                      Verified Correction
                    </th>
                    <th className="px-3 py-1.5 font-label text-label-sm text-light-on-surface-variant uppercase">
                      Uses
                    </th>
                    <th className="px-3 py-1.5 font-label text-label-sm text-light-on-surface-variant uppercase text-right">
                      Remove
                    </th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-light-outline-variant">
                  {savedCorrections.map((c) => (
                    <tr key={c.id}>
                      <td className="px-3 py-1.5 font-mono text-[12px] text-light-on-surface-variant uppercase">
                        {c.fieldType}
                      </td>
                      <td className="px-3 py-1.5 font-mono text-[12px] text-light-on-surface">
                        {c.rawValue}
                      </td>
                      <td className="px-3 py-1.5 font-mono text-[12px] text-light-primary font-semibold">
                        {c.correctedValue}
                      </td>
                      <td className="px-3 py-1.5 font-mono text-[12px] text-light-on-surface-variant tabular-nums">
                        {c.hitCount}×
                      </td>
                      <td className="px-3 py-1.5 text-right">
                        {canProcess && (
                          <button
                            type="button"
                            onClick={async () => {
                              await deleteReadmissionCorrection(c.id);
                              setSavedCorrections((prev) => prev.filter((item) => item.id !== c.id));
                            }}
                            aria-label="Remove learned correction"
                            className="p-1 rounded-sm text-light-on-surface-variant hover:text-light-error cursor-pointer"
                          >
                            <span className="material-symbols-outlined text-[16px]" aria-hidden="true">
                              delete
                            </span>
                          </button>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )
        )}
      </section>

      <ReadmissionOrderViewerModal
        order={viewingOrder}
        onClose={() => goBack('upload')}
      />
    </div>
  );
};
