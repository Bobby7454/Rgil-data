import React, { useEffect, useMemo, useState } from 'react';
import { AddResultModal } from '../components/AddResultModal';
import { AddStudentModal } from '../components/AddStudentModal';
import { MarksMemoPrintView } from '../components/MarksMemoPrintView';
import { ReadmissionOrderViewerModal } from '../components/ReadmissionOrderViewerModal';
import { useRecords } from '../context/RecordsContext';
import {
  canonicalCohortKey,
  courseKeyOf,
  DISCONTINUATION_REASONS,
  evaluateStudentDiscontinuation,
  extractPaperNoFromCode,
  gradeFromMarks,
  resolvePaperMaxMarks,
  totalSemestersForCourse,
} from '../data/aknuCatalog';
import type {
  PaperResultRecord,
  ReadmissionHistoryRecord,
  SavedReadmissionOrder,
  StudentIdentifierSummary,
  StudentStatus,
} from '../types/academic';
import {
  getRouteDisplayLabel,
  parseEnumParam,
} from '../utils/navigationState';
import { computeContinuingBatch, semesterToRoman } from '../utils/readmission';

function getInitials(name: string): string {
  const parts = name.trim().split(/\s+/);
  if (parts.length === 0) return 'ST';
  if (parts.length === 1) return parts[0].slice(0, 2).toUpperCase();
  return `${parts[0][0]}${parts[parts.length - 1][0]}`.toUpperCase();
}

function getStatusBadgeClass(status: string): string {
  if (status === 'Final') return 'bg-success-container text-on-success-container';
  if (status === 'Discontinued') return 'bg-light-error-container text-light-on-error-container border border-light-error/30';
  if (status === 'Arrears') return 'bg-light-error-container text-light-on-error-container';
  return 'bg-warning-container text-on-warning-container';
}

function getStatusTextClass(status: string): string {
  if (status === 'Final') return 'text-success';
  if (status === 'Arrears' || status === 'Discontinued') return 'text-light-error';
  return 'text-warning';
}

function getSafeHttpUrl(raw?: string): string | null {
  const trimmed = String(raw ?? '').trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol === 'https:' || parsed.protocol === 'http:') {
      return parsed.href;
    }
    return null;
  } catch {
    return null;
  }
}

function isServerPhotoUrl(raw?: string): boolean {
  const trimmed = String(raw ?? '').trim();
  return /^\/api\/students\/[a-zA-Z0-9_%-]+\/photo(?:\?v=\d+)?$/.test(trimmed);
}

function displayText(value?: string | number | null, fallback = '—'): string {
  const s = String(value ?? '').trim();
  return s ? s : fallback;
}

interface SemesterSummary {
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

const PaperTable: React.FC<{ papers: PaperResultRecord[]; courseKey: 'LLB' | 'BALLB' }> = ({
  papers,
  courseKey,
}) => (
  <div className="overflow-x-auto">
    <table className="w-full border-collapse text-left">
      <thead>
        <tr className="border-b border-light-outline-variant bg-light-surface-container-lowest">
          <th scope="col" className="px-4 py-2.5 text-light-on-surface-variant uppercase">
            <span className="font-label text-label-md">Paper</span>
          </th>
          <th scope="col" className="px-4 py-2.5 text-light-on-surface-variant uppercase">
            <span className="font-label text-label-md">Subject</span>
          </th>
          <th scope="col" className="px-4 py-2.5 text-light-on-surface-variant uppercase text-right">
            <span className="font-label text-label-md">Int.</span>
          </th>
          <th scope="col" className="px-4 py-2.5 text-light-on-surface-variant uppercase text-right">
            <span className="font-label text-label-md">Ext.</span>
          </th>
          <th scope="col" className="px-4 py-2.5 text-light-on-surface-variant uppercase text-right">
            <span className="font-label text-label-md">Marks</span>
          </th>
          <th scope="col" className="px-4 py-2.5 text-light-on-surface-variant uppercase text-right">
            <span className="font-label text-label-md">Credits</span>
          </th>
          <th scope="col" className="px-4 py-2.5 text-light-on-surface-variant uppercase text-center">
            <span className="font-label text-label-md">Grade</span>
          </th>
          <th scope="col" className="px-4 py-2.5 text-light-on-surface-variant uppercase">
            <span className="font-label text-label-md">Result</span>
          </th>
          <th scope="col" className="px-4 py-2.5 text-light-on-surface-variant uppercase">
            <span className="font-label text-label-md">Cleared in</span>
          </th>
          <th scope="col" className="px-4 py-2.5 text-light-on-surface-variant uppercase text-right">
            <span className="font-label text-label-md">Attempts</span>
          </th>
        </tr>
      </thead>
      <tbody className="divide-y divide-light-outline-variant">
        {papers.map((p) => {
          const spec = resolvePaperMaxMarks(
            courseKey,
            p.semester,
            p.subject,
            extractPaperNoFromCode(p.paperCode),
          );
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

          return (
            <tr key={p.id}>
              <td className="px-4 py-2.5 font-mono text-mono-md text-light-primary tabular-nums">{p.paperCode}</td>
              <td className="px-4 py-2.5 font-body text-body-md text-light-on-surface">
                <div>{p.subject}</div>
                {externalOnly && (
                  <div className="font-mono text-[11px] text-light-on-surface-variant">
                    External only ({spec.maxExternal} marks · no internal)
                  </div>
                )}
              </td>
              <td
                className="px-4 py-2.5 font-mono text-mono-md text-light-on-surface-variant text-right tabular-nums"
                title={externalOnly ? 'No internal marks (100 external only)' : undefined}
              >
                {displayInt}
              </td>
              <td
                className="px-4 py-2.5 font-mono text-mono-md text-light-on-surface-variant text-right tabular-nums"
                title={internalOnly ? 'Internal evaluation only (100 internal)' : undefined}
              >
                {displayExt}
              </td>
              <td
                className={`px-4 py-2.5 font-mono text-mono-md text-right tabular-nums ${
                  p.status === 'Pass' ? 'text-light-on-surface' : 'text-light-error'
                }`}
              >
                {p.status === 'AB' ? 'AB' : p.totalMarks}
              </td>
              <td className="px-4 py-2.5 font-mono text-mono-md text-light-on-surface-variant text-right tabular-nums">
                {p.credits}
              </td>
              <td
                className={`px-4 py-2.5 font-mono text-mono-md text-center ${
                  p.status === 'Pass' ? 'text-light-on-surface' : 'text-light-error'
                }`}
              >
                {p.grade}
              </td>
              <td className="px-4 py-2.5">
                <span
                  className={`inline-flex items-center px-2 py-0.5 rounded-xs font-label text-label-md ${
                    p.status === 'Pass'
                      ? 'bg-success-container text-on-success-container'
                      : 'bg-light-error-container text-light-on-error-container'
                  }`}
                >
                  {p.status}
                </span>
              </td>
              <td className="px-4 py-2.5">
                {p.clearedThrough === 'Revaluation' ? (
                  <span className="inline-flex items-center px-2 py-0.5 rounded-xs bg-light-secondary-container text-light-on-secondary-container font-label text-label-md">
                    Revaluation
                  </span>
                ) : p.clearedThrough === 'Supplementary' ? (
                  <span className="inline-flex items-center px-2 py-0.5 rounded-xs bg-warning-container text-on-warning-container font-label text-label-md">
                    Supplementary
                  </span>
                ) : (
                  <span className="font-body text-body-md text-light-on-surface-variant">{p.clearedThrough}</span>
                )}
              </td>
              <td className="px-4 py-2.5 font-mono text-mono-md text-light-on-surface-variant text-right tabular-nums">
                <div>{p.attempts}</div>
                {p.history && (
                  <div className="text-[11px] text-light-on-surface-variant/80 whitespace-nowrap">{p.history}</div>
                )}
              </td>
            </tr>
          );
        })}
      </tbody>
    </table>
  </div>
);

export const StudentDetailsView: React.FC = () => {
  const {
    selectedStudent,
    selectedStudentId,
    students,
    isLoadingRecords,
    results,
    cohortProgressMap,
    savedReadmissionOrders,
    currentRoute,
    historyState,
    navigate,
    updateRouteQuery,
    goBack,
    updateStudent,
    deleteStudent,
    fetchSingleStudentFromAknu,
    setStudentDiscontinuation,
    reEvaluateStudentStatus,
    uploadStudentPhoto,
    deleteStudentPhoto,
    fetchStudentReadmissionHistory,
    examFees,
    examFeesLastSynced,
    examFeesError,
    refreshExamFees,
    fetchAadhaarKeyStatus,
    fetchStudentIdentifiers,
    revealStudentAadhaar,
    deleteStudentAadhaar,
    hasPermission,
    showToast,
  } = useRecords();
  const canAdd = hasPermission('canAdd');
  const canEdit = hasPermission('canEdit');
  const canDelete = hasPermission('canDelete');
  const canAknuSync = hasPermission('canAknuSync');
  const canBulkUpload = hasPermission('canBulkUpload');

  const activeTab = parseEnumParam(
    currentRoute.query.tab,
    ['details', 'results'] as const,
    'details',
  );
  const jumpFilter = currentRoute.query.sem || 'all';
  const orderIdFromUrl = currentRoute.query.orderId || '';

  const [editOpen, setEditOpen] = useState(false);
  const [readmissionHistory, setReadmissionHistory] = useState<ReadmissionHistoryRecord[]>([]);
  const [resultModal, setResultModal] = useState<{ open: boolean; semester?: number }>({ open: false });
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [syncing, setSyncing] = useState(false);
  const [photoBusy, setPhotoBusy] = useState(false);
  const [photoFailedUrl, setPhotoFailedUrl] = useState<string | null>(null);
  const [photoLightboxOpen, setPhotoLightboxOpen] = useState(false);
  const [printMemoOpen, setPrintMemoOpen] = useState(false);
  const [printMemoScope, setPrintMemoScope] = useState<string>('all');
  const [trackedStudentId, setTrackedStudentId] = useState<string>('');

  const [editingStatus, setEditingStatus] = useState(false);
  const [aadhaarKeyConfigured, setAadhaarKeyConfigured] = useState(true);
  const [identifierPayload, setIdentifierPayload] = useState<{
    regNoPending: boolean;
    admissionNo: string;
    aadhaarMasked: string;
    aadhaarConsentNote: string;
    hasStoredAadhaar: boolean;
    identifiers: StudentIdentifierSummary[];
  } | null>(null);
  const [identifiersLoading, setIdentifiersLoading] = useState(false);
  const [revealModalOpen, setRevealModalOpen] = useState(false);
  const [revealReason, setRevealReason] = useState('');
  const [revealLoading, setRevealLoading] = useState(false);
  const [revealError, setRevealError] = useState('');
  const [revealedAadhaar, setRevealedAadhaar] = useState<{
    formatted: string;
    consentNote: string;
  } | null>(null);
  const [deleteAadhaarModalOpen, setDeleteAadhaarModalOpen] = useState(false);
  const [deleteAadhaarReason, setDeleteAadhaarReason] = useState('');
  const [deleteAadhaarLoading, setDeleteAadhaarLoading] = useState(false);
  const [deleteAadhaarError, setDeleteAadhaarError] = useState('');

  const viewingOrder = useMemo(() => {
    if (!orderIdFromUrl) return null;
    return savedReadmissionOrders.find((o) => o.id === orderIdFromUrl) || null;
  }, [orderIdFromUrl, savedReadmissionOrders]);

  const setActiveTab = (tab: 'details' | 'results') => {
    updateRouteQuery({
      ...currentRoute.query,
      tab: tab === 'results' ? 'results' : undefined,
      sem: tab === 'results' && jumpFilter !== 'all' ? jumpFilter : undefined,
    });
  };

  const setJumpFilter = (val: string) => {
    updateRouteQuery({
      ...currentRoute.query,
      tab: 'results',
      sem: val === 'all' ? undefined : val,
    });
  };

  const openOrderModal = (order: SavedReadmissionOrder) => {
    updateRouteQuery(
      {
        ...currentRoute.query,
        orderId: order.id,
      },
      { push: true },
    );
  };

  const closeOrderModal = () => {
    if (orderIdFromUrl) {
      goBack('student-details');
    }
  };

  const fallbackRouteKey = historyState?.fromRouteKey || 'students';
  const backLabel = historyState?.fromLabel || getRouteDisplayLabel(fallbackRouteKey);

  const peerIds = useMemo(() => {
    const raw = historyState?.peerStudentIds;
    if (!Array.isArray(raw) || raw.length <= 1) return [];
    return raw;
  }, [historyState?.peerStudentIds]);

  const peerIndex = useMemo(() => {
    if (!selectedStudent || peerIds.length === 0) return -1;
    const byId = peerIds.indexOf(selectedStudent.id);
    if (byId >= 0) return byId;
    return peerIds.indexOf(selectedStudent.regNo);
  }, [peerIds, selectedStudent]);

  const prevPeerId = peerIndex > 0 ? peerIds[peerIndex - 1] : '';
  const nextPeerId = peerIndex >= 0 && peerIndex < peerIds.length - 1 ? peerIds[peerIndex + 1] : '';

  const stepToPeer = (targetId: string) => {
    if (!targetId) return;
    navigate('student-details', {
      studentId: targetId,
      replace: true,
      peerStudentIds: peerIds,
    });
  };

  useEffect(() => {
    let active = true;
    const stuId = selectedStudent?.id || '';
    if (!stuId) {
      setReadmissionHistory([]);
      return;
    }
    fetchStudentReadmissionHistory(stuId)
      .then((rows) => {
        if (active) setReadmissionHistory(rows);
      })
      .catch(() => {
        if (active) setReadmissionHistory([]);
      });
    return () => {
      active = false;
    };
  }, [fetchStudentReadmissionHistory, selectedStudent?.id, selectedStudent?.readmissionOrderId]);

  useEffect(() => {
    let active = true;
    const stuId = selectedStudent?.id || '';
    setRevealedAadhaar(null);
    setRevealModalOpen(false);
    setDeleteAadhaarModalOpen(false);
    if (!stuId) {
      setIdentifierPayload(null);
      return;
    }
    setIdentifiersLoading(true);
    void Promise.all([
      fetchStudentIdentifiers(stuId).catch(() => null),
      fetchAadhaarKeyStatus().catch(() => true),
    ]).then(([ident, keyOk]) => {
      if (!active) return;
      if (ident) setIdentifierPayload(ident);
      setAadhaarKeyConfigured(Boolean(keyOk));
      setIdentifiersLoading(false);
    });
    return () => {
      active = false;
    };
  }, [fetchAadhaarKeyStatus, fetchStudentIdentifiers, selectedStudent?.id, selectedStudent?.aadhaarMasked, selectedStudent?.regNo]);

  if (selectedStudent && selectedStudent.id !== trackedStudentId) {
    setTrackedStudentId(selectedStudent.id);
    setEditingStatus(false);
    setPhotoFailedUrl(null);
    setPhotoLightboxOpen(false);
    setPrintMemoOpen(false);
    setRevealedAadhaar(null);
    setRevealModalOpen(false);
    setDeleteAadhaarModalOpen(false);
  }

  // Esc closes nested preview or returns to parent list; Left/Right cycles prev/next student
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      const tag = target?.tagName?.toUpperCase() || '';
      const isInputFocused =
        tag === 'INPUT' ||
        tag === 'TEXTAREA' ||
        tag === 'SELECT' ||
        Boolean(target?.isContentEditable);

      if (e.key === 'Escape') {
        if (isInputFocused) return;
        if (photoLightboxOpen) {
          e.preventDefault();
          setPhotoLightboxOpen(false);
          return;
        }
        if (confirmDelete) {
          e.preventDefault();
          setConfirmDelete(false);
          return;
        }
        if (editOpen || resultModal.open || printMemoOpen || editingStatus) {
          return;
        }
        if (orderIdFromUrl) {
          e.preventDefault();
          goBack('student-details');
          return;
        }
        e.preventDefault();
        goBack(fallbackRouteKey);
        return;
      }

      if (
        !isInputFocused &&
        !editOpen &&
        !resultModal.open &&
        !printMemoOpen &&
        !photoLightboxOpen &&
        !editingStatus &&
        !orderIdFromUrl &&
        !e.metaKey &&
        !e.ctrlKey &&
        !e.altKey
      ) {
        if (e.key === 'ArrowLeft' && prevPeerId) {
          e.preventDefault();
          stepToPeer(prevPeerId);
        } else if (e.key === 'ArrowRight' && nextPeerId) {
          e.preventDefault();
          stepToPeer(nextPeerId);
        }
      }
    };

    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  });

  const [statusBusy, setStatusBusy] = useState(false);
  const [draftStatus, setDraftStatus] = useState<StudentStatus>('Provisional');
  const [draftReasonPreset, setDraftReasonPreset] = useState<string>(DISCONTINUATION_REASONS[0]);
  const [draftCustomReason, setDraftCustomReason] = useState('');
  const [draftDiscontinuedSem, setDraftDiscontinuedSem] = useState<number>(0);
  const [draftBreakAvailed, setDraftBreakAvailed] = useState(false);

  const studentResults = useMemo(() => {
    if (!selectedStudent) return [];
    return results.filter(
      (r) => r.studentId === selectedStudent.id || r.regNo === selectedStudent.regNo,
    );
  }, [results, selectedStudent]);

  const studentExamFees = useMemo(() => {
    if (!selectedStudent) return [];
    const stuRegNorm = String(selectedStudent.regNo || '').trim().toUpperCase().replace(/\s+/g, '');
    return examFees
      .filter((f) => {
        if (f.matchedStudentId && f.matchedStudentId === selectedStudent.id) return true;
        const feeRollNorm = String(f.rollNo || '').trim().toUpperCase().replace(/\s+/g, '');
        return Boolean(stuRegNorm && feeRollNorm && feeRollNorm === stuRegNorm);
      })
      .sort((a, b) => String(b.receiptDate || '').localeCompare(String(a.receiptDate || '')));
  }, [examFees, selectedStudent]);

  const studentExamFeeTotals = useMemo(() => {
    let total = 0;
    let regular = 0;
    let supplementary = 0;
    for (const f of studentExamFees) {
      const amt = Number(f.amount || 0);
      total += amt;
      if (f.feeType === 'Regular') regular += amt;
      else supplementary += amt;
    }
    return { total, regular, supplementary };
  }, [studentExamFees]);

  const discontinuationEval = useMemo(() => {
    if (!selectedStudent) return evaluateStudentDiscontinuation(studentResults);
    const cohort = cohortProgressMap.get(
      canonicalCohortKey(selectedStudent.course, selectedStudent.batch, selectedStudent.regNo),
    );
    return evaluateStudentDiscontinuation(studentResults, {
      cohortCompletedSemester: cohort?.completedSemester,
      cohortPublishedSemesters: cohort?.publishedSemesters,
      batchLabel: selectedStudent.batch,
      totalSemesters:
        selectedStudent.totalSemesters || totalSemestersForCourse(selectedStudent.course),
      readmittedSemester: selectedStudent.readmittedSemester || 0,
      allowZeroPaperCohortCheck: /synced from aknu|discontinued check/i.test(
        selectedStudent.lastSynced || '',
      ),
    });
  }, [cohortProgressMap, selectedStudent, studentResults]);

  const linkedReadmissionOrder = useMemo(() => {
    if (!selectedStudent) return null;
    if (selectedStudent.readmissionOrderId) {
      const byId = savedReadmissionOrders.find((o) => o.id === selectedStudent.readmissionOrderId);
      if (byId) return byId;
    }
    if (selectedStudent.readmissionOrderNo) {
      const byNo = savedReadmissionOrders.find(
        (o) =>
          o.orderNo === selectedStudent.readmissionOrderNo ||
          o.appliedRegNos.includes(selectedStudent.regNo),
      );
      if (byNo) return byNo;
    }
    return null;
  }, [savedReadmissionOrders, selectedStudent]);

  const semesterSummaries = useMemo<SemesterSummary[]>(() => {
    const bySem = new Map<number, PaperResultRecord[]>();
    for (const r of studentResults) {
      const list = bySem.get(r.semester) || [];
      list.push(r);
      bySem.set(r.semester, list);
    }

    const sems = Array.from(bySem.keys()).sort((a, b) => b - a);
    return sems.map((sem) => {
      const papers = (bySem.get(sem) || []).sort((a, b) => a.paperCode.localeCompare(b.paperCode));
      const credits = papers.reduce((sum, p) => sum + p.credits, 0);
      const marksObtained = papers.reduce((sum, p) => sum + p.totalMarks, 0);
      const maxMarks = papers.length * 100;
      const arrears = papers.filter((p) => p.status !== 'Pass').length;
      const points = papers.reduce((sum, p) => {
        if (p.status !== 'Pass') return sum;
        const gp =
          typeof p.gradePoint === 'number' && p.gradePoint > 0
            ? p.gradePoint
            : gradeFromMarks(p.totalMarks, selectedStudent?.regNo || '', selectedStudent?.batch || '', false).gradePoint;
        return sum + p.credits * gp;
      }, 0);
      const computedSgpa = credits > 0 ? (points / credits).toFixed(2) : '0.00';
      return {
        semester: sem,
        session: papers[0]?.session || '—',
        papers,
        credits,
        marksObtained,
        maxMarks,
        sgpa: Number(computedSgpa) > 10 ? '10.00' : computedSgpa,
        arrears,
        passed: arrears === 0,
      };
    });
  }, [selectedStudent?.batch, selectedStudent?.regNo, studentResults]);

  const creditStats = useMemo(() => {
    const totalCredits = studentResults.reduce((sum, p) => sum + p.credits, 0);
    const earnedCredits = studentResults
      .filter((p) => p.status === 'Pass')
      .reduce((sum, p) => sum + p.credits, 0);
    const regularCount = studentResults.filter((p) => p.clearedThrough === 'Regular').length;
    const revalCount = studentResults.filter((p) => p.clearedThrough === 'Revaluation').length;
    const suppCount = studentResults.filter((p) => p.clearedThrough === 'Supplementary').length;
    return {
      totalCredits,
      earnedCredits,
      totalPapers: studentResults.length,
      regularCount,
      revalCount,
      suppCount,
    };
  }, [studentResults]);

  if (!selectedStudent) {
    if (selectedStudentId && (isLoadingRecords || students.length === 0)) {
      return (
        <div className="bg-light-surface-container-lowest border border-light-outline-variant rounded p-gutter-lg flex items-center justify-between gap-gutter-md">
          <div className="flex items-center gap-gutter-sm">
            <span className="material-symbols-outlined text-[20px] text-light-primary animate-spin" aria-hidden="true">
              progress_activity
            </span>
            <p className="font-body text-body-md text-light-on-surface-variant">
              Loading student record ({selectedStudentId})...
            </p>
          </div>
          <button
            type="button"
            onClick={() => goBack(fallbackRouteKey)}
            className="inline-flex items-center gap-gutter-xs text-light-primary hover:underline cursor-pointer"
          >
            <span className="material-symbols-outlined text-[16px]" aria-hidden="true">
              arrow_back
            </span>
            <span className="font-label text-label-md">Back to {backLabel}</span>
          </button>
        </div>
      );
    }

    return (
      <div className="bg-light-surface-container-lowest border border-light-outline-variant rounded p-gutter-lg flex flex-col gap-gutter-sm">
        <p className="font-title text-title-md text-light-on-surface">
          {selectedStudentId ? 'Student record not found' : 'No student selected'}
        </p>
        <p className="font-body text-body-md text-light-on-surface-variant">
          {selectedStudentId
            ? `No active student matches "${selectedStudentId}".`
            : 'Choose a student from the list to view full details.'}
        </p>
        <div>
          <button
            type="button"
            onClick={() => goBack(fallbackRouteKey)}
            className="inline-flex items-center gap-gutter-xs px-3 py-1.5 rounded-sm bg-light-primary text-light-on-primary font-label text-label-md cursor-pointer"
          >
            <span className="material-symbols-outlined text-[16px]" aria-hidden="true">
              arrow_back
            </span>
            <span>Back to {backLabel}</span>
          </button>
        </div>
      </div>
    );
  }

  const handleFetchSingle = async () => {
    setSyncing(true);
    try {
      await fetchSingleStudentFromAknu(selectedStudent.id);
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Could not fetch live AKNU results for this student.');
    } finally {
      setSyncing(false);
    }
  };

  const handleConfirmDelete = async () => {
    await deleteStudent(selectedStudent.id);
    setConfirmDelete(false);
    goBack(fallbackRouteKey);
  };

  const isDiscontinuedLocked = selectedStudent.status === 'Discontinued';

  const openStatusEditor = () => {
    if (isDiscontinuedLocked) {
      showToast('Manual status editing is locked for Discontinued students. Upload a verified AKNU Readmission Order.');
      return;
    }
    setDraftStatus(selectedStudent.status);
    const existingReason = selectedStudent.discontinuedReason || '';
    if (existingReason && DISCONTINUATION_REASONS.includes(existingReason)) {
      setDraftReasonPreset(existingReason);
      setDraftCustomReason('');
    } else if (existingReason) {
      setDraftReasonPreset('__custom__');
      setDraftCustomReason(existingReason);
    } else {
      setDraftReasonPreset(DISCONTINUATION_REASONS[0]);
      setDraftCustomReason('');
    }
    setDraftDiscontinuedSem(selectedStudent.discontinuedSemester || 0);
    setDraftBreakAvailed(Boolean(selectedStudent.breakOfStudyAvailed));
    setEditingStatus(true);
  };

  const handleSaveStatus = async (e: React.FormEvent) => {
    e.preventDefault();
    if (isDiscontinuedLocked) {
      setEditingStatus(false);
      return;
    }
    setStatusBusy(true);
    try {
      const reasonToSave =
        draftStatus === 'Discontinued'
          ? draftReasonPreset === '__custom__'
            ? draftCustomReason.trim() || 'Discontinued — Administrative / Fee / Attendance'
            : draftReasonPreset
          : '';
      await setStudentDiscontinuation(selectedStudent.id, {
        status: draftStatus,
        discontinuedReason: reasonToSave,
        discontinuedSemester: draftStatus === 'Discontinued' ? draftDiscontinuedSem : 0,
        breakOfStudyAvailed: draftBreakAvailed,
        statusManuallyEdited: true,
      });
      setEditingStatus(false);
    } finally {
      setStatusBusy(false);
    }
  };

  const handleAutoEvaluate = async () => {
    if (isDiscontinuedLocked) {
      showToast('Auto-evaluate is locked for Discontinued students. Upload a verified AKNU Readmission Order.');
      return;
    }
    setStatusBusy(true);
    try {
      await reEvaluateStudentStatus(selectedStudent.id);
      setEditingStatus(false);
    } finally {
      setStatusBusy(false);
    }
  };

  const studentCourseKey = courseKeyOf(selectedStudent.course, selectedStudent.regNo);
  const visibleSemesters =
    jumpFilter === 'all'
      ? semesterSummaries
      : semesterSummaries.filter((s) => String(s.semester) === jumpFilter);

  const openPrintMemo = (scope = 'all') => {
    setPrintMemoScope(scope);
    setPrintMemoOpen(true);
  };

  return (
    <div className="flex flex-col gap-gutter-md">
      {/* Contextual Detail Header */}
      <header className="flex flex-col gap-gutter-md pb-gutter-md border-b border-light-outline-variant">
        <div className="flex flex-wrap items-center justify-between gap-gutter-sm">
          <button
            type="button"
            onClick={() => goBack(fallbackRouteKey)}
            className="inline-flex items-center gap-gutter-xs text-light-primary hover:underline cursor-pointer"
          >
            <span className="material-symbols-outlined text-[16px]" aria-hidden="true">
              arrow_back
            </span>
            <span className="font-label text-label-md">Back to {backLabel}</span>
          </button>

          {peerIndex >= 0 && peerIds.length > 1 && (
            <div className="inline-flex items-center gap-gutter-xs">
              <span className="font-label text-label-sm text-light-on-surface-variant tabular-nums mr-1">
                {peerIndex + 1} of {peerIds.length}
              </span>
              <button
                type="button"
                disabled={!prevPeerId}
                onClick={() => stepToPeer(prevPeerId)}
                title="Previous student (Left Arrow)"
                className="inline-flex items-center gap-1 px-2.5 py-1 rounded-sm bg-light-surface-container-lowest border border-light-outline-variant text-light-primary hover:bg-light-surface-container-low font-label text-label-sm cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed"
              >
                <span className="material-symbols-outlined text-[15px]" aria-hidden="true">
                  chevron_left
                </span>
                <span>Prev</span>
              </button>
              <button
                type="button"
                disabled={!nextPeerId}
                onClick={() => stepToPeer(nextPeerId)}
                title="Next student (Right Arrow)"
                className="inline-flex items-center gap-1 px-2.5 py-1 rounded-sm bg-light-surface-container-lowest border border-light-outline-variant text-light-primary hover:bg-light-surface-container-low font-label text-label-sm cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed"
              >
                <span>Next</span>
                <span className="material-symbols-outlined text-[15px]" aria-hidden="true">
                  chevron_right
                </span>
              </button>
            </div>
          )}
        </div>

        <div className="flex flex-col md:flex-row md:items-center md:justify-between gap-gutter-md">
          <div className="flex items-center gap-gutter-md min-w-0">
            {isServerPhotoUrl(selectedStudent.passportPhotoUrl) &&
            photoFailedUrl !== selectedStudent.passportPhotoUrl ? (
              <button
                type="button"
                onClick={() => setPhotoLightboxOpen(true)}
                title="Click to view full-size photograph"
                className="group relative rounded-sm border-2 border-light-outline-variant bg-light-surface-container-lowest shadow-sm overflow-hidden shrink-0 cursor-zoom-in focus:outline-none focus:ring-2 focus:ring-light-primary"
              >
                <img
                  src={selectedStudent.passportPhotoUrl}
                  alt={selectedStudent.fullName}
                  onError={() => setPhotoFailedUrl(selectedStudent.passportPhotoUrl || null)}
                  className="w-28 h-36 sm:w-32 sm:h-40 object-cover object-top block"
                />
                <span className="no-print absolute inset-x-0 bottom-0 bg-black/55 text-white text-[10px] font-label py-0.5 text-center opacity-0 group-hover:opacity-100 transition-opacity">
                  View larger
                </span>
              </button>
            ) : (
              <div className="w-24 h-30 sm:w-28 sm:h-34 rounded-sm bg-light-primary text-light-on-primary flex items-center justify-center shrink-0 border border-light-outline-variant">
                <span className="font-headline text-headline-md">{getInitials(selectedStudent.fullName)}</span>
              </div>
            )}
            <div className="min-w-0">
              <div className="flex flex-wrap items-center gap-gutter-sm">
                <h1 className="font-headline text-headline-lg text-light-on-surface text-balance">
                  {selectedStudent.fullName}
                </h1>
                <span
                  className={`inline-flex items-center px-2.5 py-0.5 rounded-xs font-label text-label-md ${getStatusBadgeClass(
                    selectedStudent.status,
                  )}`}
                >
                  {selectedStudent.status}
                </span>
              </div>
              <p className="font-body text-body-md text-light-on-surface-variant text-pretty flex flex-wrap items-center gap-x-1.5 gap-y-1">
                {selectedStudent.regNo ? (
                  <span>Reg. {selectedStudent.regNo}</span>
                ) : (
                  <span className="inline-flex items-center px-2 py-0.5 rounded-xs bg-warning-container text-on-warning-container font-label text-label-sm">
                    Register No pending
                  </span>
                )}
                <span>· Adm. {selectedStudent.admissionNo || '—'} · {selectedStudent.course} · Batch {selectedStudent.batch}</span>
                {selectedStudent.originalBatch && selectedStudent.originalBatch !== selectedStudent.batch
                  ? <span>(Orig. {selectedStudent.originalBatch})</span>
                  : null}
                <span>· {selectedStudent.caste || '—'}</span>
              </p>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-gutter-sm shrink-0">
            {canAknuSync && (
              <button
                type="button"
                onClick={handleFetchSingle}
                disabled={syncing}
                className="inline-flex items-center gap-gutter-xs px-3 py-2 rounded-sm bg-light-surface-container-lowest text-light-primary border border-light-outline-variant hover:bg-light-surface-container-low transition-colors duration-state-change cursor-pointer disabled:opacity-60"
              >
                <span className="material-symbols-outlined text-[18px]" aria-hidden="true">
                  sync
                </span>
                <span className="font-label text-label-md">{syncing ? 'Fetching...' : 'Fetch from AKNU'}</span>
              </button>
            )}
            <button
              type="button"
              onClick={() => openPrintMemo(activeTab === 'results' && jumpFilter !== 'all' ? jumpFilter : 'all')}
              className="inline-flex items-center gap-gutter-xs px-3 py-2 rounded-sm bg-light-surface-container-lowest text-light-primary border border-light-outline-variant hover:bg-light-surface-container-low transition-colors duration-state-change cursor-pointer"
            >
              <span className="material-symbols-outlined text-[18px]" aria-hidden="true">
                print
              </span>
              <span className="font-label text-label-md">Print Marks Memo</span>
            </button>
            {canEdit && (
              <button
                type="button"
                onClick={() => setEditOpen(true)}
                className="inline-flex items-center gap-gutter-xs px-4 py-2 rounded-sm bg-light-primary text-light-on-primary hover:bg-light-primary-container transition-colors duration-state-change cursor-pointer"
              >
                <span className="material-symbols-outlined text-[18px]" aria-hidden="true">
                  edit
                </span>
                <span className="font-label text-label-lg">Edit details</span>
              </button>
            )}
          </div>
        </div>
      </header>

      {/* Overall 6-Metric Summary Strip */}
      <section aria-label="Academic summary" className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 gap-gutter-sm">
        <div className="bg-light-surface-container-lowest border border-light-outline-variant rounded p-gutter-md flex flex-col gap-gutter-xs">
          <span className="font-label text-label-md text-light-on-surface-variant">Status</span>
          <span className={`font-title text-title-lg ${getStatusTextClass(selectedStudent.status)}`}>
            {selectedStudent.status}
          </span>
        </div>
        <div className="bg-light-surface-container-lowest border border-light-outline-variant rounded p-gutter-md flex flex-col gap-gutter-xs">
          <span className="font-label text-label-md text-light-on-surface-variant">CGPA</span>
          <span className="font-title text-title-lg text-light-primary tabular-nums">
            {selectedStudent.cgpa.toFixed(2)}
          </span>
        </div>
        <div className="bg-light-surface-container-lowest border border-light-outline-variant rounded p-gutter-md flex flex-col gap-gutter-xs">
          <span className="font-label text-label-md text-light-on-surface-variant">Percentage</span>
          <span className="font-title text-title-lg text-light-on-surface tabular-nums">
            {selectedStudent.percentage.toFixed(2)}%
          </span>
        </div>
        <div className="bg-light-surface-container-lowest border border-light-outline-variant rounded p-gutter-md flex flex-col gap-gutter-xs">
          <span className="font-label text-label-md text-light-on-surface-variant">Class</span>
          <span className="font-title text-title-lg text-light-on-surface">{selectedStudent.studentClass}</span>
        </div>
        <div className="bg-light-surface-container-lowest border border-light-outline-variant rounded p-gutter-md flex flex-col gap-gutter-xs">
          <span className="font-label text-label-md text-light-on-surface-variant">Semesters entered</span>
          <span className="font-title text-title-lg text-light-on-surface tabular-nums">
            {selectedStudent.semestersEntered} / {selectedStudent.totalSemesters}
          </span>
        </div>
        <div className="bg-light-surface-container-lowest border border-light-outline-variant rounded p-gutter-md flex flex-col gap-gutter-xs">
          <span className="font-label text-label-md text-light-on-surface-variant">Arrears</span>
          <span
            className={`font-title text-title-lg tabular-nums ${
              selectedStudent.arrearsCount > 0 ? 'text-light-error' : 'text-light-on-surface'
            }`}
          >
            {selectedStudent.arrearsCount}
          </span>
        </div>
      </section>

      {/* Detail View Tabs */}
      <div role="tablist" aria-label="Student record sections" className="flex items-center gap-gutter-md border-b border-light-outline-variant">
        <button
          type="button"
          role="tab"
          aria-selected={activeTab === 'details'}
          onClick={() => setActiveTab('details')}
          className={`inline-flex items-center gap-gutter-xs px-1 py-2.5 border-b-2 cursor-pointer transition-colors duration-state-change ${
            activeTab === 'details'
              ? 'border-light-primary text-light-primary'
              : 'border-transparent text-light-on-surface-variant hover:text-light-on-surface'
          }`}
        >
          <span className="material-symbols-outlined text-[18px]" aria-hidden="true">
            badge
          </span>
          <span className="font-label text-label-lg">Student Details</span>
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={activeTab === 'results'}
          onClick={() => setActiveTab('results')}
          className={`inline-flex items-center gap-gutter-xs px-1 py-2.5 border-b-2 cursor-pointer transition-colors duration-state-change ${
            activeTab === 'results'
              ? 'border-light-primary text-light-primary'
              : 'border-transparent text-light-on-surface-variant hover:text-light-on-surface'
          }`}
        >
          <span className="material-symbols-outlined text-[18px]" aria-hidden="true">
            menu_book
          </span>
          <span className="font-label text-label-lg">
            Results ({selectedStudent.semestersEntered} Semesters)
          </span>
        </button>
      </div>

      {/* Tab 1: Student Whole Details */}
      {activeTab === 'details' ? (
        <div role="tabpanel" className="flex flex-col gap-gutter-md">
          {/* Promotion, Discontinuation & Readmission (AKNU Rules) */}
          <section
            aria-labelledby="sec-discontinuation"
            className="bg-light-surface-container-lowest border border-light-outline-variant rounded p-gutter-md flex flex-col gap-gutter-md"
          >
            <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-gutter-sm pb-gutter-sm border-b border-light-outline-variant">
              <div>
                <h2 id="sec-discontinuation" className="font-title text-title-md text-light-on-surface">
                  Promotion, Discontinuation &amp; Readmission (AKNU Rules)
                </h2>
                <p className="font-body text-body-md text-light-on-surface-variant">
                  Rule 9 (6 June 2023 Clarification): attending at least one theory or practical paper establishes promotion eligibility; all-AB or absent regular-semester results flag Discontinued.
                </p>
              </div>
              {(isDiscontinuedLocked ? (canEdit || canBulkUpload) : canEdit) && (
                <div className="flex flex-wrap items-center gap-gutter-xs shrink-0">
                  {isDiscontinuedLocked ? (
                    <button
                      type="button"
                      onClick={() => {
                        navigate('upload', { query: { tab: 'readmission' } });
                      }}
                      className="inline-flex items-center gap-gutter-xs px-3 py-1.5 rounded-sm bg-light-primary text-light-on-primary hover:bg-light-primary-container font-label text-label-md cursor-pointer"
                    >
                      <span className="material-symbols-outlined text-[16px]" aria-hidden="true">
                        upload_file
                      </span>
                      <span>Upload Official Readmission Order</span>
                    </button>
                  ) : (
                    <>
                      <button
                        type="button"
                        onClick={handleAutoEvaluate}
                        disabled={statusBusy}
                        className="px-3 py-1.5 rounded-sm bg-light-surface-container-low border border-light-outline-variant text-light-on-surface hover:bg-light-surface-container font-label text-label-md cursor-pointer disabled:opacity-60"
                      >
                        Auto-evaluate
                      </button>
                      {!editingStatus && (
                        <button
                          type="button"
                          onClick={openStatusEditor}
                          className="px-3 py-1.5 rounded-sm bg-light-primary text-light-on-primary hover:bg-light-primary-container font-label text-label-md cursor-pointer"
                        >
                          Edit status
                        </button>
                      )}
                    </>
                  )}
                </div>
              )}
            </div>

            {(!editingStatus || isDiscontinuedLocked) ? (
              <div className="flex flex-col gap-gutter-sm">
                <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-gutter-md">
                  <div className="flex flex-col gap-gutter-xs">
                    <span className="font-label text-label-md text-light-on-surface-variant">Academic status</span>
                    <div className="flex items-center gap-gutter-xs">
                      <span
                        className={`inline-flex items-center px-2.5 py-0.5 rounded-xs font-label text-label-md ${getStatusBadgeClass(
                          selectedStudent.status,
                        )}`}
                      >
                        {selectedStudent.status}
                      </span>
                      <span className="font-body text-body-md text-light-on-surface-variant">
                        {selectedStudent.statusManuallyEdited ? '(Manual override)' : '(Auto-evaluated)'}
                      </span>
                    </div>
                  </div>
                  <div className="flex flex-col gap-gutter-xs">
                    <span className="font-label text-label-md text-light-on-surface-variant">
                      Discontinued semester
                    </span>
                    <span className="font-mono text-mono-md text-light-on-surface tabular-nums">
                      {selectedStudent.discontinuedSemester
                        ? `Semester ${selectedStudent.discontinuedSemester}`
                        : '—'}
                    </span>
                  </div>
                  <div className="flex flex-col gap-gutter-xs">
                    <span className="font-label text-label-md text-light-on-surface-variant">
                      Rule 5 Break of Study
                    </span>
                    <span className="font-body text-body-md text-light-on-surface">
                      {selectedStudent.breakOfStudyAvailed ? 'Availed (one-time 2-yr max)' : 'Not availed'}
                    </span>
                  </div>
                  <div className="flex flex-col gap-gutter-xs">
                    <span className="font-label text-label-md text-light-on-surface-variant">
                      Rule 9 One-Paper Check
                    </span>
                    <span
                      className={`font-body text-body-md ${
                        discontinuationEval.discontinued ? 'text-light-error' : 'text-success'
                      }`}
                    >
                      {discontinuationEval.semesters.length === 0
                        ? 'No semester papers recorded'
                        : discontinuationEval.discontinued
                          ? `Flagged (${discontinuationEval.reason})`
                          : `Satisfied in Sem ${discontinuationEval.rule9EligibleSemesters.join(', ')}`}
                    </span>
                  </div>
                </div>

                {selectedStudent.status === 'Discontinued' && (
                  <div className="px-3 py-2.5 rounded-sm bg-light-error-container border border-light-error/30 text-light-on-error-container flex flex-col gap-1">
                    {selectedStudent.discontinuedReason && (
                      <div className="font-body text-body-md">
                        <strong>Discontinuation reason:</strong> {selectedStudent.discontinuedReason}
                      </div>
                    )}
                    <div className="flex items-start gap-gutter-xs font-body text-body-md">
                      <span className="material-symbols-outlined text-[17px] mt-0.5 shrink-0" aria-hidden="true">
                        lock
                      </span>
                      <span>
                        Manual status editing is locked for Discontinued students. Status can only be changed to Continuing / Provisional after uploading a legitimate, original AKNU Readmission Order (PDF or official scan) that lists this student.
                      </span>
                    </div>
                  </div>
                )}

                {(selectedStudent.readmissionOrderNo ||
                  selectedStudent.transferStatus ||
                  readmissionHistory.length > 0 ||
                  (selectedStudent.originalBatch && selectedStudent.originalBatch !== selectedStudent.batch)) && (
                  <div className="p-3 rounded-sm bg-light-surface-container-low border border-light-outline-variant flex flex-col gap-gutter-xs">
                    <div className="flex flex-wrap items-center justify-between gap-gutter-xs">
                      <div className="flex flex-wrap items-center gap-gutter-xs">
                        <span className="font-label text-label-md text-light-primary uppercase">
                          University Readmission / Transfer Record
                        </span>
                        {linkedReadmissionOrder?.orderVerified && (
                          <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-xs bg-success-container text-on-success-container font-label text-label-sm">
                            <span className="material-symbols-outlined text-[14px]" aria-hidden="true">
                              verified
                            </span>
                            <span>Verified Official Order</span>
                          </span>
                        )}
                      </div>
                      <div className="flex flex-wrap items-center gap-gutter-xs">
                        {linkedReadmissionOrder && (
                          <button
                            type="button"
                            onClick={() => openOrderModal(linkedReadmissionOrder)}
                            className="inline-flex items-center gap-1 px-2.5 py-1 rounded-sm bg-light-primary text-light-on-primary hover:bg-light-primary-container font-label text-label-sm cursor-pointer"
                          >
                            <span className="material-symbols-outlined text-[15px]" aria-hidden="true">
                              description
                            </span>
                            <span>
                              {linkedReadmissionOrder.hasFileCopy ? 'View Order Copy' : 'View Saved Order'}
                            </span>
                          </button>
                        )}
                        {selectedStudent.transferStatus && (
                          <span
                            className={`inline-flex items-center px-2 py-0.5 rounded-xs font-label text-label-sm ${
                              selectedStudent.transferStatus === 'Transferred Out'
                                ? 'bg-light-error-container text-light-on-error-container'
                                : 'bg-success-container text-on-success-container'
                            }`}
                          >
                            {selectedStudent.transferStatus}
                          </span>
                        )}
                      </div>
                    </div>
                    {(() => {
                      const expectedCohort =
                        selectedStudent.transferStatus !== 'Transferred Out' &&
                        selectedStudent.readmittedAcademicYear &&
                        selectedStudent.readmittedSemester
                          ? computeContinuingBatch(
                              selectedStudent.course,
                              selectedStudent.readmittedAcademicYear,
                              selectedStudent.readmittedSemester,
                              selectedStudent.regNo,
                            )?.continuingBatch || ''
                          : '';
                      if (!expectedCohort || expectedCohort === selectedStudent.batch) return null;
                      return (
                        <div className="mt-1 px-3 py-2 rounded-sm bg-warning-container border border-warning/40 text-on-warning-container flex flex-wrap items-center justify-between gap-gutter-sm">
                          <span className="font-body text-body-sm">
                            <strong>Cohort mismatch:</strong> Sem {semesterToRoman(selectedStudent.readmittedSemester || 0)} in AY{' '}
                            {selectedStudent.readmittedAcademicYear} belongs to the{' '}
                            <strong className="font-mono">{expectedCohort}</strong> continuing batch (currently{' '}
                            <span className="font-mono">{selectedStudent.batch}</span>).
                          </span>
                          {canEdit && (
                            <button
                              type="button"
                              disabled={statusBusy}
                              onClick={async () => {
                                setStatusBusy(true);
                                try {
                                  await updateStudent(selectedStudent.id, {
                                    batch: expectedCohort,
                                    originalBatch:
                                      selectedStudent.originalBatch ||
                                      (selectedStudent.batch !== expectedCohort ? selectedStudent.batch : ''),
                                  });
                                  showToast(
                                    `Moved ${selectedStudent.fullName} to continuing batch ${expectedCohort} (original batch ${selectedStudent.originalBatch || selectedStudent.batch} preserved).`,
                                  );
                                } catch (err) {
                                  showToast(
                                    err instanceof Error ? err.message : 'Unable to shift continuing cohort.',
                                  );
                                } finally {
                                  setStatusBusy(false);
                                }
                              }}
                              className="px-3 py-1 rounded-sm bg-light-primary text-light-on-primary hover:bg-light-primary-container font-label text-label-sm cursor-pointer disabled:opacity-50 shrink-0"
                            >
                              Move to {expectedCohort} Cohort
                            </button>
                          )}
                        </div>
                      );
                    })()}
                    <dl className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-x-gutter-md gap-y-gutter-xs">
                      <div>
                        <dt className="font-label text-label-sm text-light-on-surface-variant">Continuing batch</dt>
                        <dd className="font-mono text-mono-md text-light-on-surface">
                          {selectedStudent.batch}
                          {selectedStudent.originalBatch && selectedStudent.originalBatch !== selectedStudent.batch
                            ? ` (from ${selectedStudent.originalBatch})`
                            : ''}
                        </dd>
                      </div>
                      {(selectedStudent.readmittedSemester || selectedStudent.readmittedAcademicYear) && (
                        <div>
                          <dt className="font-label text-label-sm text-light-on-surface-variant">
                            Readmitted into
                          </dt>
                          <dd className="font-body text-body-md text-light-on-surface">
                            {selectedStudent.readmittedSemester
                              ? `Sem ${semesterToRoman(selectedStudent.readmittedSemester)}`
                              : '—'}
                            {selectedStudent.readmittedAcademicYear
                              ? ` · AY ${selectedStudent.readmittedAcademicYear}`
                              : ''}
                          </dd>
                        </div>
                      )}
                      {selectedStudent.readmissionOrderNo && (
                        <div>
                          <dt className="font-label text-label-sm text-light-on-surface-variant">
                            AKNU order reference
                          </dt>
                          <dd className="font-mono text-mono-sm text-light-on-surface break-all">
                            {selectedStudent.readmissionOrderNo}
                            {selectedStudent.readmissionDate ? ` (${selectedStudent.readmissionDate})` : ''}
                          </dd>
                        </div>
                      )}
                      {selectedStudent.breakOfStudyYears && (
                        <div>
                          <dt className="font-label text-label-sm text-light-on-surface-variant">Break of study</dt>
                          <dd className="font-body text-body-md text-light-on-surface">
                            {selectedStudent.breakOfStudyYears}
                          </dd>
                        </div>
                      )}
                      {selectedStudent.transferCollege && (
                        <div className="sm:col-span-2">
                          <dt className="font-label text-label-sm text-light-on-surface-variant">
                            {selectedStudent.transferStatus === 'Transferred Out'
                              ? 'Transferred to college'
                              : 'Previous college'}
                          </dt>
                          <dd className="font-body text-body-md text-light-on-surface">
                            {selectedStudent.transferCollege}
                          </dd>
                        </div>
                      )}
                      {selectedStudent.readmissionRemarks && (
                        <div className="sm:col-span-2 lg:col-span-4">
                          <dt className="font-label text-label-sm text-light-on-surface-variant">Order remarks</dt>
                          <dd className="font-body text-body-md text-light-on-surface">
                            {selectedStudent.readmissionRemarks}
                          </dd>
                        </div>
                      )}
                    </dl>

                    {readmissionHistory.length > 0 && (
                      <div className="mt-2 pt-2 border-t border-light-outline-variant flex flex-col gap-1.5">
                        <div className="font-label text-label-sm text-light-on-surface-variant uppercase">
                          Preserved Readmission / Transfer History ({readmissionHistory.length})
                        </div>
                        <div className="flex flex-col gap-1.5">
                          {readmissionHistory.map((h) => {
                            const matchedOrd = savedReadmissionOrders.find(
                              (o) => o.id === h.orderId || (h.orderNo && o.orderNo === h.orderNo),
                            );
                            return (
                              <div
                                key={h.id}
                                className="px-2.5 py-2 rounded-sm bg-light-surface-container-lowest border border-light-outline-variant flex flex-wrap items-start justify-between gap-2"
                              >
                                <div className="flex flex-col gap-0.5 min-w-0">
                                  <div className="flex flex-wrap items-center gap-1.5">
                                    <span className="font-mono text-mono-sm text-light-primary font-semibold break-all">
                                      {h.orderNo || 'University Readmission Order'}
                                    </span>
                                    {h.orderDate && (
                                      <span className="font-mono text-[11px] text-light-on-surface-variant">
                                        Dt. {h.orderDate}
                                      </span>
                                    )}
                                    <span className="px-1.5 py-0.5 rounded-xs bg-light-surface-container-high font-label text-[11px] text-light-on-surface-variant">
                                      {h.transferStatus || 'Readmitted'}
                                    </span>
                                  </div>
                                  <div className="font-body text-[12px] text-light-on-surface">
                                    {h.prevSemester || h.prevAcademicYear ? (
                                      <>
                                        Prev:{' '}
                                        <strong>
                                          {h.prevSemester ? `Sem ${semesterToRoman(h.prevSemester)}` : '—'}
                                          {h.prevAcademicYear ? ` (${h.prevAcademicYear})` : ''}
                                        </strong>
                                        {' → '}
                                      </>
                                    ) : null}
                                    {h.breakOfStudyYears ? (
                                      <>
                                        Break: <strong>{h.breakOfStudyYears}</strong>
                                        {' → '}
                                      </>
                                    ) : null}
                                    Target:{' '}
                                    <strong>
                                      {h.targetSemester ? `Sem ${semesterToRoman(h.targetSemester)}` : '—'}
                                      {h.targetAcademicYear ? ` (${h.targetAcademicYear})` : ''}
                                    </strong>
                                    {h.continuingBatch ? (
                                      <span className="font-mono text-light-on-surface-variant">
                                        {' · Batch '}
                                        {h.originalBatch && h.originalBatch !== h.continuingBatch
                                          ? `${h.originalBatch} → ${h.continuingBatch}`
                                          : h.continuingBatch}
                                      </span>
                                    ) : null}
                                  </div>
                                  {h.remarks && (
                                    <div className="font-body text-[12px] text-light-on-surface-variant">
                                      {h.remarks}
                                    </div>
                                  )}
                                </div>
                                {matchedOrd && (
                                  <button
                                    type="button"
                                    onClick={() => openOrderModal(matchedOrd)}
                                    className="px-2 py-1 rounded-sm border border-light-outline-variant bg-light-surface-container-low hover:bg-light-surface-container font-label text-[11px] text-light-primary cursor-pointer shrink-0"
                                  >
                                    View Order
                                  </button>
                                )}
                              </div>
                            );
                          })}
                        </div>
                      </div>
                    )}
                  </div>
                )}

                {discontinuationEval.semesters.length > 0 && (() => {
                  const maxAttendedSem = discontinuationEval.rule9EligibleSemesters.reduce(
                    (m, sem) => Math.max(m, sem),
                    0,
                  );
                  return (
                    <div className="flex flex-wrap gap-gutter-xs pt-1">
                      {discontinuationEval.semesters.map((s) => {
                        const isSupersededAllAb = s.allAbsent && s.semester < maxAttendedSem;
                        return (
                          <span
                            key={s.semester}
                            className={`px-2.5 py-1 rounded-xs font-mono text-mono-md border ${
                              s.allAbsent && !isSupersededAllAb
                                ? 'bg-light-error-container text-light-on-error-container border-light-error/30'
                                : 'bg-light-surface-container-low text-light-on-surface border-light-outline-variant'
                            }`}
                          >
                            Sem {s.semester}: {s.attendedCount}/{s.totalPapers} attended
                            {s.allAbsent
                              ? isSupersededAllAb
                                ? ` · All AB (superseded by Sem ${maxAttendedSem})`
                                : ' · All AB'
                              : ' · Rule 9 OK'}
                          </span>
                        );
                      })}
                    </div>
                  );
                })()}
              </div>
            ) : (
              <form onSubmit={handleSaveStatus} className="grid grid-cols-1 md:grid-cols-2 gap-gutter-md bg-light-surface-container-low p-gutter-md rounded-sm border border-light-outline-variant">
                <label className="flex flex-col gap-gutter-xs">
                  <span className="font-label text-label-md text-light-on-surface-variant">Academic status</span>
                  <select
                    value={draftStatus}
                    onChange={(e) => setDraftStatus(e.target.value as StudentStatus)}
                    className="px-3 py-2 rounded-sm bg-light-surface-container-lowest border border-light-outline-variant font-body text-body-md text-light-on-surface"
                  >
                    <option value="Provisional">Provisional</option>
                    <option value="Final">Final</option>
                    <option value="Arrears">Arrears</option>
                    <option value="Discontinued">Discontinued</option>
                  </select>
                </label>

                <label className="flex flex-col gap-gutter-xs">
                  <span className="font-label text-label-md text-light-on-surface-variant">
                    Discontinued semester (if applicable)
                  </span>
                  <select
                    value={draftDiscontinuedSem}
                    disabled={draftStatus !== 'Discontinued'}
                    onChange={(e) => setDraftDiscontinuedSem(Number(e.target.value))}
                    className="px-3 py-2 rounded-sm bg-light-surface-container-lowest border border-light-outline-variant font-body text-body-md text-light-on-surface disabled:opacity-50"
                  >
                    <option value={0}>Not specified</option>
                    {Array.from({ length: selectedStudent.totalSemesters || 10 }, (_, i) => i + 1).map((sem) => (
                      <option key={sem} value={sem}>
                        Semester {sem}
                      </option>
                    ))}
                  </select>
                </label>

                {draftStatus === 'Discontinued' && (
                  <>
                    <label className="flex flex-col gap-gutter-xs md:col-span-2">
                      <span className="font-label text-label-md text-light-on-surface-variant">
                        Discontinuation / Readmission category (AKNU 2019 Guidelines)
                      </span>
                      <select
                        value={draftReasonPreset}
                        onChange={(e) => setDraftReasonPreset(e.target.value)}
                        className="px-3 py-2 rounded-sm bg-light-surface-container-lowest border border-light-outline-variant font-body text-body-md text-light-on-surface"
                      >
                        {DISCONTINUATION_REASONS.map((r) => (
                          <option key={r} value={r}>
                            {r}
                          </option>
                        ))}
                        <option value="__custom__">Custom reason...</option>
                      </select>
                    </label>

                    {draftReasonPreset === '__custom__' && (
                      <label className="flex flex-col gap-gutter-xs md:col-span-2">
                        <span className="font-label text-label-md text-light-on-surface-variant">Custom reason</span>
                        <input
                          type="text"
                          value={draftCustomReason}
                          maxLength={160}
                          onChange={(e) => setDraftCustomReason(e.target.value)}
                          placeholder="Enter university proceedings / reason..."
                          className="px-3 py-2 rounded-sm bg-light-surface-container-lowest border border-light-outline-variant font-body text-body-md text-light-on-surface"
                        />
                      </label>
                    )}
                  </>
                )}

                <label className="flex items-center gap-gutter-sm md:col-span-2 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={draftBreakAvailed}
                    onChange={(e) => setDraftBreakAvailed(e.target.checked)}
                    className="w-4 h-4 accent-light-primary"
                  />
                  <span className="font-body text-body-md text-light-on-surface">
                    One-time Break of Study availed under Rule 5 (maximum 2 years break allowed)
                  </span>
                </label>

                <div className="md:col-span-2 flex flex-wrap items-center justify-end gap-gutter-sm pt-1">
                  <button
                    type="button"
                    onClick={() => setEditingStatus(false)}
                    className="px-3 py-1.5 rounded-sm bg-light-surface-container-lowest border border-light-outline-variant text-light-on-surface font-label text-label-md cursor-pointer"
                  >
                    Cancel
                  </button>
                  <button
                    type="submit"
                    disabled={statusBusy}
                    className="px-4 py-1.5 rounded-sm bg-light-primary text-light-on-primary hover:bg-light-primary-container font-label text-label-md cursor-pointer disabled:opacity-60"
                  >
                    {statusBusy ? 'Saving...' : 'Save status'}
                  </button>
                </div>
              </form>
            )}
          </section>

          {/* Student Information */}
          <section
            aria-labelledby="sec-student-info"
            className="bg-light-surface-container-lowest border border-light-outline-variant rounded p-gutter-md flex flex-col gap-gutter-md"
          >
            <div className="flex items-center justify-between gap-gutter-sm pb-gutter-sm border-b border-light-outline-variant">
              <h2 id="sec-student-info" className="font-title text-title-md text-light-on-surface">
                Student information
              </h2>
              <span className="font-label text-label-md text-light-on-surface-variant">
                Admission, LAWCET &amp; identity
              </span>
            </div>

            <dl className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-x-gutter-lg gap-y-gutter-md">
              <div className="flex flex-col gap-gutter-xs">
                <dt className="font-label text-label-md text-light-on-surface-variant">
                  Full name (as per SSC)
                </dt>
                <dd className="font-body text-body-md text-light-on-surface">
                  {displayText(selectedStudent.fullName)}
                </dd>
              </div>
              <div className="flex flex-col gap-gutter-xs">
                <dt className="font-label text-label-md text-light-on-surface-variant">Register number</dt>
                <dd className="font-mono text-mono-md text-light-primary tabular-nums">
                  {selectedStudent.regNo ? (
                    selectedStudent.regNo
                  ) : (
                    <span className="inline-flex items-center px-2 py-0.5 rounded-xs bg-warning-container text-on-warning-container font-label text-label-sm">
                      Register No pending
                    </span>
                  )}
                </dd>
              </div>
              <div className="flex flex-col gap-gutter-xs">
                <dt className="font-label text-label-md text-light-on-surface-variant">Admission number</dt>
                <dd className="font-mono text-mono-md text-light-on-surface tabular-nums">
                  {displayText(selectedStudent.admissionNo)}
                </dd>
              </div>
              <div className="flex flex-col gap-gutter-xs">
                <dt className="font-label text-label-md text-light-on-surface-variant">Course &amp; batch</dt>
                <dd className="font-body text-body-md text-light-on-surface">
                  {selectedStudent.course} · {selectedStudent.batch}
                  {selectedStudent.originalBatch && selectedStudent.originalBatch !== selectedStudent.batch && (
                    <span className="block font-mono text-[12px] text-light-on-surface-variant">
                      Original batch: {selectedStudent.originalBatch}
                    </span>
                  )}
                </dd>
              </div>
              <div className="flex flex-col gap-gutter-xs">
                <dt className="font-label text-label-md text-light-on-surface-variant">
                  AP LAWCET hall ticket
                </dt>
                <dd className="font-mono text-mono-md text-light-on-surface tabular-nums">
                  {displayText(selectedStudent.lawcetHallTicket)}
                </dd>
              </div>
              <div className="flex flex-col gap-gutter-xs">
                <dt className="font-label text-label-md text-light-on-surface-variant">AP LAWCET rank</dt>
                <dd className="font-mono text-mono-md text-light-on-surface tabular-nums">
                  {selectedStudent.lawcetRank ? selectedStudent.lawcetRank : '—'}
                </dd>
              </div>
              <div className="flex flex-col gap-gutter-xs">
                <dt className="font-label text-label-md text-light-on-surface-variant">Gender</dt>
                <dd className="font-body text-body-md text-light-on-surface">
                  {displayText(selectedStudent.gender)}
                </dd>
              </div>
              <div className="flex flex-col gap-gutter-xs">
                <dt className="font-label text-label-md text-light-on-surface-variant">
                  Date of birth{selectedStudent.age ? ' & age' : ''}
                </dt>
                <dd className="font-body text-body-md text-light-on-surface tabular-nums">
                  {selectedStudent.dob || 'Not entered'}
                  {selectedStudent.age > 0 ? ` (${selectedStudent.age} yrs)` : ''}
                </dd>
              </div>
              <div className="flex flex-col gap-gutter-xs">
                <dt className="font-label text-label-md text-light-on-surface-variant">Aadhaar number</dt>
                <dd className="font-mono text-mono-md text-light-on-surface tabular-nums">
                  {selectedStudent.aadhaarMasked || 'Missing'}
                </dd>
              </div>
              <div className="flex flex-col gap-gutter-xs">
                <dt className="font-label text-label-md text-light-on-surface-variant">
                  Name as per Aadhaar card
                </dt>
                <dd className="font-body text-body-md text-light-on-surface">
                  {displayText(selectedStudent.aadhaarName)}
                </dd>
              </div>
              <div className="flex flex-col gap-gutter-xs">
                <dt className="font-label text-label-md text-light-on-surface-variant">APAAR ID</dt>
                <dd className="font-mono text-mono-md text-light-on-surface tabular-nums">
                  {displayText(selectedStudent.apaarId)}
                </dd>
              </div>
              <div className="flex flex-col gap-gutter-xs">
                <dt className="font-label text-label-md text-light-on-surface-variant">Blood group</dt>
                <dd className="font-body text-body-md text-light-on-surface">
                  {displayText(selectedStudent.bloodGroup)}
                </dd>
              </div>
              <div className="flex flex-col gap-gutter-xs">
                <dt className="font-label text-label-md text-light-on-surface-variant">Caste</dt>
                <dd className="font-body text-body-md text-light-on-surface">
                  {displayText(selectedStudent.caste)}
                </dd>
              </div>
              <div className="flex flex-col gap-gutter-xs">
                <dt className="font-label text-label-md text-light-on-surface-variant">Sub-caste</dt>
                <dd className="font-body text-body-md text-light-on-surface">
                  {displayText(selectedStudent.subCaste)}
                </dd>
              </div>
              <div className="flex flex-col gap-gutter-xs">
                <dt className="font-label text-label-md text-light-on-surface-variant">
                  Scholarship eligible
                </dt>
                <dd className="font-body text-body-md text-light-on-surface">
                  {displayText(selectedStudent.scholarship)}
                </dd>
              </div>
              <div className="flex flex-col gap-gutter-xs">
                <dt className="font-label text-label-md text-light-on-surface-variant">
                  Admission quota
                </dt>
                <dd className="font-body text-body-md text-light-on-surface">
                  {displayText(selectedStudent.admissionCategory)}
                </dd>
              </div>
              <div className="flex flex-col gap-gutter-xs">
                <dt className="font-label text-label-md text-light-on-surface-variant">
                  Special category
                </dt>
                <dd className="font-body text-body-md text-light-on-surface">
                  {displayText(selectedStudent.specialCategory || 'None')}
                </dd>
              </div>
              <div className="flex flex-col gap-gutter-xs sm:col-span-2">
                <dt className="font-label text-label-md text-light-on-surface-variant">
                  Identification marks (moles as per SSC)
                </dt>
                <dd className="font-body text-body-md text-light-on-surface">
                  {displayText(selectedStudent.identificationMarks)}
                </dd>
              </div>
              <div className="flex flex-col gap-gutter-xs">
                <dt className="font-label text-label-md text-light-on-surface-variant">
                  Passport-size photograph
                </dt>
                <dd className="font-body text-body-md text-light-on-surface break-all flex flex-col gap-2">
                  {(() => {
                    const rawPhoto = selectedStudent.passportPhotoUrl;
                    if (isServerPhotoUrl(rawPhoto) && photoFailedUrl !== rawPhoto) {
                      return (
                        <div className="flex items-start gap-3">
                          <button
                            type="button"
                            onClick={() => setPhotoLightboxOpen(true)}
                            title="Click to enlarge photograph"
                            className="rounded-sm border border-light-outline-variant bg-light-surface-container-lowest shadow-xs overflow-hidden shrink-0 cursor-zoom-in"
                          >
                            <img
                              src={rawPhoto}
                              alt={`${selectedStudent.fullName} passport photo`}
                              onError={() => setPhotoFailedUrl(rawPhoto || null)}
                              className="w-28 h-36 object-cover object-top block"
                            />
                          </button>
                          <div className="flex flex-col gap-1.5 pt-1">
                            <button
                              type="button"
                              onClick={() => setPhotoLightboxOpen(true)}
                              className="inline-flex items-center gap-1 text-light-primary hover:underline font-label text-label-md cursor-pointer"
                            >
                              <span className="material-symbols-outlined text-[16px]" aria-hidden="true">
                                zoom_in
                              </span>
                              <span>View full size</span>
                            </button>
                            <a
                              href={rawPhoto}
                              target="_blank"
                              rel="noopener noreferrer"
                              className="inline-flex items-center gap-1 text-light-on-surface-variant hover:text-light-primary hover:underline font-label text-label-sm"
                            >
                              <span className="material-symbols-outlined text-[14px]" aria-hidden="true">
                                open_in_new
                              </span>
                              <span>Open image file</span>
                            </a>
                          </div>
                        </div>
                      );
                    }
                    const safeUrl = getSafeHttpUrl(rawPhoto);
                    if (safeUrl) {
                      return (
                        <a
                          href={safeUrl}
                          target="_blank"
                          rel="noopener noreferrer"
                          className="inline-flex items-center gap-1 text-light-primary hover:underline font-label text-label-md"
                        >
                          <span className="material-symbols-outlined text-[16px]" aria-hidden="true">
                            photo_camera
                          </span>
                          <span>View photograph</span>
                        </a>
                      );
                    }
                    return <span>{displayText(rawPhoto)}</span>;
                  })()}
                  {canEdit && (
                    <div className="flex flex-wrap items-center gap-2 no-print">
                      <label className="inline-flex items-center gap-1 px-2.5 py-1 rounded-xs border border-light-outline-variant bg-light-surface-container-low text-light-primary hover:bg-light-surface-container font-label text-label-sm cursor-pointer">
                        <span className="material-symbols-outlined text-[14px]" aria-hidden="true">
                          add_a_photo
                        </span>
                        <span>{photoBusy ? 'Uploading...' : isServerPhotoUrl(selectedStudent.passportPhotoUrl) ? 'Replace photo' : 'Upload photo'}</span>
                        <input
                          type="file"
                          accept="image/jpeg,image/png,image/webp,.jpg,.jpeg,.png,.webp"
                          disabled={photoBusy}
                          className="hidden"
                          onChange={(e) => {
                            const file = e.target.files?.[0];
                            e.target.value = '';
                            if (!file) return;
                            setPhotoBusy(true);
                            setPhotoFailedUrl(null);
                            void uploadStudentPhoto(selectedStudent.id, file)
                              .catch((err) => {
                                showToast(err instanceof Error ? err.message : 'Unable to upload photograph.');
                              })
                              .finally(() => setPhotoBusy(false));
                          }}
                        />
                      </label>
                      {isServerPhotoUrl(selectedStudent.passportPhotoUrl) && (
                        <button
                          type="button"
                          disabled={photoBusy}
                          onClick={() => {
                            setPhotoBusy(true);
                            void deleteStudentPhoto(selectedStudent.id)
                              .catch((err) => {
                                showToast(err instanceof Error ? err.message : 'Unable to remove photograph.');
                              })
                              .finally(() => setPhotoBusy(false));
                          }}
                          className="px-2 py-1 rounded-xs border border-light-outline-variant text-light-error hover:bg-light-error-container font-label text-label-sm cursor-pointer disabled:opacity-60"
                        >
                          Remove
                        </button>
                      )}
                    </div>
                  )}
                </dd>
              </div>
              <div className="flex flex-col gap-gutter-xs">
                <dt className="font-label text-label-md text-light-on-surface-variant">
                  Allotment order (scholarship)
                </dt>
                <dd className="font-body text-body-md text-light-on-surface break-all">
                  {(() => {
                    const safeUrl = getSafeHttpUrl(selectedStudent.allotmentOrderUrl);
                    if (safeUrl) {
                      return (
                        <a
                          href={safeUrl}
                          target="_blank"
                          rel="noopener noreferrer"
                          className="inline-flex items-center gap-1 text-light-primary hover:underline font-label text-label-md"
                        >
                          <span className="material-symbols-outlined text-[16px]" aria-hidden="true">
                            description
                          </span>
                          <span>View allotment order</span>
                        </a>
                      );
                    }
                    return displayText(selectedStudent.allotmentOrderUrl);
                  })()}
                </dd>
              </div>
            </dl>
          </section>

          {/* Identifiers & Aadhaar Privacy */}
          <section
            aria-labelledby="sec-identifiers-aadhaar"
            className="bg-light-surface-container-lowest border border-light-outline-variant rounded p-gutter-md flex flex-col gap-gutter-sm"
          >
            <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-gutter-sm pb-gutter-sm border-b border-light-outline-variant">
              <div>
                <h2 id="sec-identifiers-aadhaar" className="font-title text-title-md text-light-on-surface">
                  Identifiers &amp; Aadhaar Privacy
                </h2>
                <p className="font-body text-body-md text-light-on-surface-variant">
                  Masked student identifiers used for matching fee counter receipts and university records.
                </p>
              </div>
              <div className="flex flex-wrap items-center gap-gutter-xs shrink-0">
                {identifierPayload?.hasStoredAadhaar && (
                  <>
                    <button
                      type="button"
                      onClick={() => {
                        setRevealReason('');
                        setRevealError('');
                        setRevealedAadhaar(null);
                        setRevealModalOpen(true);
                      }}
                      className="inline-flex items-center gap-1 px-3 py-1.5 rounded-sm bg-light-surface-container-low border border-light-outline-variant text-light-primary hover:bg-light-surface-container font-label text-label-md cursor-pointer"
                    >
                      <span className="material-symbols-outlined text-[16px]" aria-hidden="true">
                        visibility
                      </span>
                      <span>View Full Aadhaar</span>
                    </button>
                    {canEdit && (
                      <button
                        type="button"
                        onClick={() => {
                          setDeleteAadhaarReason('');
                          setDeleteAadhaarError('');
                          setDeleteAadhaarModalOpen(true);
                        }}
                        className="inline-flex items-center gap-1 px-3 py-1.5 rounded-sm border border-red-300 bg-red-50 text-red-900 hover:bg-red-100 font-label text-label-md cursor-pointer"
                      >
                        <span className="material-symbols-outlined text-[16px]" aria-hidden="true">
                          delete_forever
                        </span>
                        <span>Delete Aadhaar</span>
                      </button>
                    )}
                  </>
                )}
              </div>
            </div>

            {!aadhaarKeyConfigured && (
              <div className="px-3 py-2 rounded-sm bg-warning-container border border-warning/40 text-on-warning-container font-body text-body-sm">
                <strong>AADHAAR_KEY not set in .env:</strong> Full Aadhaar encryption &amp; reveal require a 32-byte key in <code className="font-mono">.env</code>.
              </div>
            )}

            <dl className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-gutter-md">
              <div className="flex flex-col gap-gutter-xs">
                <dt className="font-label text-label-sm text-light-on-surface-variant">Admission Number</dt>
                <dd className="font-mono text-mono-md text-light-on-surface">
                  {displayText(identifierPayload?.admissionNo || selectedStudent.admissionNo)}
                </dd>
              </div>
              <div className="flex flex-col gap-gutter-xs">
                <dt className="font-label text-label-sm text-light-on-surface-variant">University Register No.</dt>
                <dd className="font-mono text-mono-md text-light-primary">
                  {selectedStudent.regNo ? (
                    selectedStudent.regNo
                  ) : (
                    <span className="inline-flex items-center px-2 py-0.5 rounded-xs bg-warning-container text-on-warning-container font-label text-[11px]">
                      Register No pending
                    </span>
                  )}
                </dd>
              </div>
              <div className="flex flex-col gap-gutter-xs">
                <dt className="font-label text-label-sm text-light-on-surface-variant">Primary Aadhaar</dt>
                <dd className="font-mono text-mono-md text-light-on-surface tabular-nums">
                  {identifierPayload?.aadhaarMasked || selectedStudent.aadhaarMasked || 'Not stored'}
                </dd>
              </div>
              <div className="flex flex-col gap-gutter-xs">
                <dt className="font-label text-label-sm text-light-on-surface-variant">Consent / Verification Note</dt>
                <dd className="font-body text-body-sm text-light-on-surface">
                  {displayText(identifierPayload?.aadhaarConsentNote || selectedStudent.aadhaarConsentNote)}
                </dd>
              </div>
            </dl>

            {identifiersLoading ? (
              <div className="font-body text-body-sm text-light-on-surface-variant">Loading linked identifiers...</div>
            ) : identifierPayload && identifierPayload.identifiers.length > 0 ? (
              <div className="overflow-x-auto border border-light-outline-variant rounded-xs">
                <table className="w-full text-left border-collapse font-body text-body-sm">
                  <thead className="bg-light-surface-container-low border-b border-light-outline-variant font-label text-label-sm text-light-on-surface-variant uppercase">
                    <tr>
                      <th className="px-3 py-1.5">Type</th>
                      <th className="px-3 py-1.5">Masked Value</th>
                      <th className="px-3 py-1.5">Source</th>
                      <th className="px-3 py-1.5">Added</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-light-outline-variant">
                    {identifierPayload.identifiers.map((ident) => (
                      <tr key={ident.id}>
                        <td className="px-3 py-1.5 font-label text-label-sm text-light-primary">
                          {ident.type}
                          {ident.isPrimary ? (
                            <span className="ml-1.5 px-1.5 py-0.5 rounded-xs bg-light-surface-container-low border border-light-outline-variant text-[10px]">
                              Primary
                            </span>
                          ) : null}
                        </td>
                        <td className="px-3 py-1.5 font-mono text-mono-sm tabular-nums">{ident.maskedValue}</td>
                        <td className="px-3 py-1.5 text-light-on-surface-variant">{ident.source || '—'}</td>
                        <td className="px-3 py-1.5 font-mono text-[11px] text-light-on-surface-variant tabular-nums">
                          {ident.createdAt ? new Date(ident.createdAt).toLocaleDateString('en-IN') : '—'}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            ) : null}
          </section>

          {/* Parent & Contact Details + Complete Address */}
          <div className="grid grid-cols-1 lg:grid-cols-2 gap-gutter-md items-stretch">
            <section
              aria-labelledby="sec-parent"
              className="bg-light-surface-container-lowest border border-light-outline-variant rounded p-gutter-md flex flex-col gap-gutter-md h-full"
            >
              <div className="flex items-center justify-between gap-gutter-sm pb-gutter-sm border-b border-light-outline-variant">
                <h2 id="sec-parent" className="font-title text-title-md text-light-on-surface">
                  Parents &amp; contact details
                </h2>
                <span className="font-label text-label-md text-light-on-surface-variant">
                  Guardian &amp; communication
                </span>
              </div>

              <dl className="grid grid-cols-1 sm:grid-cols-2 gap-x-gutter-lg gap-y-gutter-md">
                <div className="flex flex-col gap-gutter-xs">
                  <dt className="font-label text-label-md text-light-on-surface-variant">
                    Father&apos;s name (as per SSC/10th)
                  </dt>
                  <dd className="font-body text-body-md text-light-on-surface">
                    {displayText(selectedStudent.fatherName)}
                  </dd>
                </div>
                <div className="flex flex-col gap-gutter-xs">
                  <dt className="font-label text-label-md text-light-on-surface-variant">
                    Mother&apos;s name (as per SSC/10th)
                  </dt>
                  <dd className="font-body text-body-md text-light-on-surface">
                    {displayText(selectedStudent.motherName)}
                  </dd>
                </div>
                <div className="flex flex-col gap-gutter-xs">
                  <dt className="font-label text-label-md text-light-on-surface-variant">Mobile number</dt>
                  <dd className="font-mono text-mono-md text-light-on-surface tabular-nums">
                    {selectedStudent.mobile || 'Missing'}
                  </dd>
                </div>
                <div className="flex flex-col gap-gutter-xs">
                  <dt className="font-label text-label-md text-light-on-surface-variant">
                    Alternate / WhatsApp mobile
                  </dt>
                  <dd className="font-mono text-mono-md text-light-on-surface tabular-nums">
                    {displayText(selectedStudent.alternateMobile || selectedStudent.parentMobile)}
                  </dd>
                </div>
                <div className="flex flex-col gap-gutter-xs">
                  <dt className="font-label text-label-md text-light-on-surface-variant">Email ID</dt>
                  <dd className="font-body text-body-md text-light-on-surface break-all">
                    {displayText(selectedStudent.email || selectedStudent.formEmail)}
                  </dd>
                </div>
                {selectedStudent.formEmail &&
                  selectedStudent.formEmail.toLowerCase() !==
                    (selectedStudent.email || '').toLowerCase() && (
                    <div className="flex flex-col gap-gutter-xs">
                      <dt className="font-label text-label-md text-light-on-surface-variant">
                        Form email address
                      </dt>
                      <dd className="font-body text-body-md text-light-on-surface break-all">
                        {displayText(selectedStudent.formEmail)}
                      </dd>
                    </div>
                  )}
                {(selectedStudent.parentMobile || selectedStudent.occupation) && (
                  <>
                    <div className="flex flex-col gap-gutter-xs">
                      <dt className="font-label text-label-md text-light-on-surface-variant">
                        Parent mobile
                      </dt>
                      <dd className="font-mono text-mono-md text-light-on-surface tabular-nums">
                        {displayText(selectedStudent.parentMobile)}
                      </dd>
                    </div>
                    <div className="flex flex-col gap-gutter-xs">
                      <dt className="font-label text-label-md text-light-on-surface-variant">Occupation</dt>
                      <dd className="font-body text-body-md text-light-on-surface">
                        {displayText(selectedStudent.occupation)}
                      </dd>
                    </div>
                  </>
                )}
              </dl>
            </section>

            <section
              aria-labelledby="sec-address"
              className="bg-light-surface-container-lowest border border-light-outline-variant rounded p-gutter-md flex flex-col gap-gutter-md h-full"
            >
              <div className="flex items-center justify-between gap-gutter-sm pb-gutter-sm border-b border-light-outline-variant">
                <h2 id="sec-address" className="font-title text-title-md text-light-on-surface">
                  Residential address
                </h2>
                <span className="font-label text-label-md text-light-on-surface-variant">
                  Permanent residence
                </span>
              </div>

              <dl className="grid grid-cols-1 sm:grid-cols-2 gap-x-gutter-lg gap-y-gutter-md">
                <div className="flex flex-col gap-gutter-xs">
                  <dt className="font-label text-label-md text-light-on-surface-variant">Door no.</dt>
                  <dd className="font-body text-body-md text-light-on-surface">
                    {displayText(selectedStudent.doorNo || selectedStudent.doorStreet)}
                  </dd>
                </div>
                <div className="flex flex-col gap-gutter-xs">
                  <dt className="font-label text-label-md text-light-on-surface-variant">Street</dt>
                  <dd className="font-body text-body-md text-light-on-surface">
                    {displayText(selectedStudent.street)}
                  </dd>
                </div>
                <div className="flex flex-col gap-gutter-xs">
                  <dt className="font-label text-label-md text-light-on-surface-variant">
                    Area / location
                  </dt>
                  <dd className="font-body text-body-md text-light-on-surface">
                    {displayText(selectedStudent.areaLocation || selectedStudent.areaMandal)}
                  </dd>
                </div>
                <div className="flex flex-col gap-gutter-xs">
                  <dt className="font-label text-label-md text-light-on-surface-variant">
                    Village / town
                  </dt>
                  <dd className="font-body text-body-md text-light-on-surface">
                    {displayText(selectedStudent.villageTown)}
                  </dd>
                </div>
                <div className="flex flex-col gap-gutter-xs">
                  <dt className="font-label text-label-md text-light-on-surface-variant">Mandal</dt>
                  <dd className="font-body text-body-md text-light-on-surface">
                    {displayText(selectedStudent.mandal)}
                  </dd>
                </div>
                <div className="flex flex-col gap-gutter-xs">
                  <dt className="font-label text-label-md text-light-on-surface-variant">District</dt>
                  <dd className="font-body text-body-md text-light-on-surface">
                    {displayText(selectedStudent.district)}
                  </dd>
                </div>
                <div className="flex flex-col gap-gutter-xs">
                  <dt className="font-label text-label-md text-light-on-surface-variant">State</dt>
                  <dd className="font-body text-body-md text-light-on-surface">
                    {displayText(selectedStudent.state)}
                  </dd>
                </div>
                <div className="flex flex-col gap-gutter-xs">
                  <dt className="font-label text-label-md text-light-on-surface-variant">PIN code</dt>
                  <dd className="font-mono text-mono-md text-light-on-surface tabular-nums">
                    {displayText(selectedStudent.pinCode)}
                  </dd>
                </div>
              </dl>
            </section>
          </div>

          {/* Educational Details */}
          <section
            aria-labelledby="sec-education"
            className="bg-light-surface-container-lowest border border-light-outline-variant rounded p-gutter-md flex flex-col gap-gutter-md"
          >
            <div className="flex items-center justify-between gap-gutter-sm pb-gutter-sm border-b border-light-outline-variant">
              <h2 id="sec-education" className="font-title text-title-md text-light-on-surface">
                Educational details
              </h2>
              <span className="font-label text-label-md text-light-on-surface-variant">
                {studentCourseKey === 'BALLB'
                  ? 'Intermediate (10+2) / Diploma & 10th / SSC'
                  : 'Degree, Intermediate / Diploma & 10th / SSC'}
              </span>
            </div>

            {/* Degree / Graduation Card — Applicable only to LL.B. (3-Year) */}
            {studentCourseKey !== 'BALLB' && (
              <div className="p-gutter-md rounded-sm bg-light-surface-container-low border border-light-outline-variant flex flex-col gap-gutter-sm">
                <div className="flex items-center justify-between gap-gutter-sm">
                  <span className="font-title text-title-md text-light-on-surface">
                    Degree / Graduation
                  </span>
                  <span className="font-mono text-mono-md text-light-primary tabular-nums">
                    {displayText(selectedStudent.degreeCgpaPercentage)}
                  </span>
                </div>
                <dl className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-x-gutter-md gap-y-gutter-sm">
                  <div>
                    <dt className="font-label text-label-md text-light-on-surface-variant">
                      Name of the degree course
                    </dt>
                    <dd className="font-body text-body-md text-light-on-surface">
                      {displayText(selectedStudent.degreeCourseName)}
                    </dd>
                  </div>
                  <div>
                    <dt className="font-label text-label-md text-light-on-surface-variant">
                      Branch / specialization
                    </dt>
                    <dd className="font-body text-body-md text-light-on-surface">
                      {displayText(selectedStudent.degreeBranch)}
                    </dd>
                  </div>
                  <div>
                    <dt className="font-label text-label-md text-light-on-surface-variant">
                      Degree hall ticket number
                    </dt>
                    <dd className="font-mono text-mono-md text-light-on-surface tabular-nums">
                      {displayText(selectedStudent.degreeHallTicket)}
                    </dd>
                  </div>
                  <div>
                    <dt className="font-label text-label-md text-light-on-surface-variant">
                      Passed out year &amp; month
                    </dt>
                    <dd className="font-body text-body-md text-light-on-surface tabular-nums">
                      {displayText(selectedStudent.degreePassedYearMonth)}
                    </dd>
                  </div>
                  <div>
                    <dt className="font-label text-label-md text-light-on-surface-variant">
                      Degree college name
                    </dt>
                    <dd className="font-body text-body-md text-light-on-surface">
                      {displayText(selectedStudent.degreeCollegeName)}
                    </dd>
                  </div>
                  <div>
                    <dt className="font-label text-label-md text-light-on-surface-variant">
                      Name of the university
                    </dt>
                    <dd className="font-body text-body-md text-light-on-surface">
                      {displayText(selectedStudent.degreeUniversity)}
                    </dd>
                  </div>
                </dl>
              </div>
            )}

            <div className="grid grid-cols-1 md:grid-cols-2 gap-gutter-md items-stretch">
              <div className="p-gutter-md rounded-sm bg-light-surface-container-low border border-light-outline-variant flex flex-col gap-gutter-sm h-full">
                <div className="flex items-center justify-between gap-gutter-sm">
                  <span className="font-title text-title-md text-light-on-surface">
                    Intermediate / Diploma
                  </span>
                  <span className="font-mono text-mono-md text-light-primary tabular-nums">
                    {displayText(selectedStudent.interMarks || selectedStudent.interPercentage)}
                  </span>
                </div>
                <dl className="grid grid-cols-1 sm:grid-cols-2 gap-x-gutter-md gap-y-gutter-xs">
                  <div>
                    <dt className="font-label text-label-md text-light-on-surface-variant">Board name</dt>
                    <dd className="font-body text-body-md text-light-on-surface">
                      {displayText(selectedStudent.interBoardName || selectedStudent.interBoardYear)}
                    </dd>
                  </div>
                  <div>
                    <dt className="font-label text-label-md text-light-on-surface-variant">
                      Other board name
                    </dt>
                    <dd className="font-body text-body-md text-light-on-surface">
                      {displayText(selectedStudent.interOtherBoardName)}
                    </dd>
                  </div>
                  <div>
                    <dt className="font-label text-label-md text-light-on-surface-variant">
                      Hall ticket number
                    </dt>
                    <dd className="font-mono text-mono-md text-light-on-surface tabular-nums">
                      {displayText(selectedStudent.interHallTicket)}
                    </dd>
                  </div>
                  <div>
                    <dt className="font-label text-label-md text-light-on-surface-variant">
                      Passed out year &amp; month
                    </dt>
                    <dd className="font-body text-body-md text-light-on-surface tabular-nums">
                      {displayText(selectedStudent.interPassedYearMonth)}
                    </dd>
                  </div>
                  <div className="sm:col-span-2">
                    <dt className="font-label text-label-md text-light-on-surface-variant">
                      College name
                    </dt>
                    <dd className="font-body text-body-md text-light-on-surface">
                      {displayText(selectedStudent.interInstitution)}
                    </dd>
                  </div>
                  {selectedStudent.interGroup && (
                    <div className="sm:col-span-2">
                      <dt className="font-label text-label-md text-light-on-surface-variant">Group</dt>
                      <dd className="font-body text-body-md text-light-on-surface">
                        {selectedStudent.interGroup}
                      </dd>
                    </div>
                  )}
                </dl>
              </div>

              <div className="p-gutter-md rounded-sm bg-light-surface-container-low border border-light-outline-variant flex flex-col gap-gutter-sm h-full">
                <div className="flex items-center justify-between gap-gutter-sm">
                  <span className="font-title text-title-md text-light-on-surface">10th / SSC</span>
                  <span className="font-mono text-mono-md text-light-primary tabular-nums">
                    {displayText(selectedStudent.sscGpa)}
                  </span>
                </div>
                <dl className="grid grid-cols-1 sm:grid-cols-2 gap-x-gutter-md gap-y-gutter-xs">
                  <div>
                    <dt className="font-label text-label-md text-light-on-surface-variant">
                      Name of the board
                    </dt>
                    <dd className="font-body text-body-md text-light-on-surface">
                      {displayText(selectedStudent.sscBoardName || selectedStudent.sscBoardYear)}
                    </dd>
                  </div>
                  <div>
                    <dt className="font-label text-label-md text-light-on-surface-variant">
                      Other than AP state board
                    </dt>
                    <dd className="font-body text-body-md text-light-on-surface">
                      {displayText(selectedStudent.sscOtherBoardName)}
                    </dd>
                  </div>
                  <div>
                    <dt className="font-label text-label-md text-light-on-surface-variant">
                      Hall ticket number
                    </dt>
                    <dd className="font-mono text-mono-md text-light-on-surface tabular-nums">
                      {displayText(selectedStudent.sscHallTicket)}
                    </dd>
                  </div>
                  <div>
                    <dt className="font-label text-label-md text-light-on-surface-variant">
                      Passed out year &amp; month
                    </dt>
                    <dd className="font-body text-body-md text-light-on-surface tabular-nums">
                      {displayText(selectedStudent.sscPassedYearMonth)}
                    </dd>
                  </div>
                  <div className="sm:col-span-2">
                    <dt className="font-label text-label-md text-light-on-surface-variant">
                      School name
                    </dt>
                    <dd className="font-body text-body-md text-light-on-surface">
                      {displayText(selectedStudent.sscSchool)}
                    </dd>
                  </div>
                  {selectedStudent.sscMedium && (
                    <div className="sm:col-span-2">
                      <dt className="font-label text-label-md text-light-on-surface-variant">Medium</dt>
                      <dd className="font-body text-body-md text-light-on-surface">
                        {selectedStudent.sscMedium}
                      </dd>
                    </div>
                  )}
                </dl>
              </div>
            </div>
          </section>

          {/* Exam & Supplementary Fees */}
          <section
            aria-labelledby="sec-student-exam-fees"
            className="bg-light-surface-container-lowest border border-light-outline-variant rounded p-gutter-md flex flex-col gap-gutter-sm"
          >
            <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-gutter-sm pb-gutter-sm border-b border-light-outline-variant">
              <div>
                <h2 id="sec-student-exam-fees" className="font-title text-title-md text-light-on-surface">
                  Exam Fees
                </h2>
                <p className="font-body text-body-md text-light-on-surface-variant">
                  Regular and supplementary examination fee receipts synced from the fee counter.
                  {examFeesLastSynced
                    ? ` Last synced: ${new Date(examFeesLastSynced).toLocaleString('en-IN')}`
                    : ''}
                </p>
              </div>
              <div className="flex flex-wrap items-center gap-gutter-xs shrink-0">
                <span className="inline-flex items-center px-2.5 py-1 rounded-xs bg-light-surface-container-low border border-light-outline-variant font-label text-label-md text-light-primary tabular-nums">
                  Total paid: ₹{studentExamFeeTotals.total.toLocaleString('en-IN')}
                </span>
                {studentExamFeeTotals.regular > 0 && (
                  <span className="inline-flex items-center px-2.5 py-1 rounded-xs bg-success-container text-on-success-container font-label text-label-md tabular-nums">
                    Regular: ₹{studentExamFeeTotals.regular.toLocaleString('en-IN')}
                  </span>
                )}
                {studentExamFeeTotals.supplementary > 0 && (
                  <span className="inline-flex items-center px-2.5 py-1 rounded-xs bg-warning-container text-on-warning-container font-label text-label-md tabular-nums">
                    Supply: ₹{studentExamFeeTotals.supplementary.toLocaleString('en-IN')}
                  </span>
                )}
              </div>
            </div>

            {examFeesError ? (
              <div className="px-3 py-2.5 rounded-sm bg-light-error-container border border-light-error/30 text-light-on-error-container flex flex-wrap items-center justify-between gap-gutter-sm">
                <span className="font-body text-body-md">Unable to load exam fee receipts: {examFeesError}</span>
                <button
                  type="button"
                  onClick={() => void refreshExamFees().catch(() => undefined)}
                  className="px-2.5 py-1 rounded-sm bg-light-primary text-light-on-primary font-label text-label-md cursor-pointer"
                >
                  Retry
                </button>
              </div>
            ) : studentExamFees.length === 0 ? (
              <p className="font-body text-body-md text-light-on-surface-variant py-2">
                No regular or supplementary exam fee payments recorded for this student yet.
              </p>
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full border-collapse text-left">
                  <thead>
                    <tr className="bg-light-surface-container-low border-b border-light-outline-variant">
                      <th scope="col" className="px-3 py-2 font-label text-label-md text-light-on-surface-variant uppercase">Date</th>
                      <th scope="col" className="px-3 py-2 font-label text-label-md text-light-on-surface-variant uppercase">Receipt No</th>
                      <th scope="col" className="px-3 py-2 font-label text-label-md text-light-on-surface-variant uppercase">Academic Year</th>
                      <th scope="col" className="px-3 py-2 font-label text-label-md text-light-on-surface-variant uppercase">Fee Head</th>
                      <th scope="col" className="px-3 py-2 font-label text-label-md text-light-on-surface-variant uppercase">Type</th>
                      <th scope="col" className="px-3 py-2 font-label text-label-md text-light-on-surface-variant uppercase">Mode / Ref</th>
                      <th scope="col" className="px-3 py-2 font-label text-label-md text-light-on-surface-variant uppercase">Counter</th>
                      <th scope="col" className="px-3 py-2 font-label text-label-md text-light-on-surface-variant uppercase text-right">Amount</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-light-outline-variant">
                    {studentExamFees.map((fee) => (
                      <tr key={fee.id} className="hover:bg-light-surface-container-low">
                        <td className="px-3 py-2 font-mono text-mono-md text-light-on-surface-variant tabular-nums whitespace-nowrap">
                          {fee.receiptDate || '—'}
                        </td>
                        <td className="px-3 py-2 font-mono text-mono-md text-light-primary tabular-nums whitespace-nowrap">
                          {fee.receiptNo || '—'}
                        </td>
                        <td className="px-3 py-2 font-mono text-mono-md text-light-on-surface tabular-nums whitespace-nowrap">
                          {fee.academicYear || '—'}
                        </td>
                        <td className="px-3 py-2 font-body text-body-md text-light-on-surface whitespace-nowrap">
                          {fee.feeHead}
                        </td>
                        <td className="px-3 py-2 whitespace-nowrap">
                          <span
                            className={`inline-flex items-center px-2 py-0.5 rounded-xs font-label text-label-md ${
                              fee.feeType === 'Regular'
                                ? 'bg-success-container text-on-success-container'
                                : 'bg-warning-container text-on-warning-container'
                            }`}
                          >
                            {fee.feeType}
                          </span>
                        </td>
                        <td className="px-3 py-2 font-body text-body-md text-light-on-surface-variant whitespace-nowrap">
                          {fee.paymentMode || '—'}
                          {fee.paymentRef ? ` · ${fee.paymentRef}` : ''}
                        </td>
                        <td className="px-3 py-2 font-body text-body-md text-light-on-surface-variant whitespace-nowrap">
                          {fee.counter || '—'}
                        </td>
                        <td className="px-3 py-2 font-mono text-mono-md text-light-on-surface font-semibold text-right tabular-nums whitespace-nowrap">
                          ₹{Number(fee.amount || 0).toLocaleString('en-IN')}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                  <tfoot>
                    <tr className="bg-light-surface-container-low border-t border-light-outline-variant">
                      <td colSpan={7} className="px-3 py-2 font-label text-label-md text-light-on-surface text-right">
                        Total Exam Fees Paid ({studentExamFees.length} receipt{studentExamFees.length === 1 ? '' : 's'})
                      </td>
                      <td className="px-3 py-2 font-mono text-mono-md text-light-primary font-semibold text-right tabular-nums whitespace-nowrap">
                        ₹{studentExamFeeTotals.total.toLocaleString('en-IN')}
                      </td>
                    </tr>
                  </tfoot>
                </table>
              </div>
            )}
          </section>

          {/* Record Metadata & Isolated Destructive Action */}
          <footer className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-gutter-sm pt-gutter-sm border-t border-light-outline-variant">
            <span className="font-body text-body-md text-light-on-surface-variant">
              {selectedStudent.lastSynced}
            </span>

            {canDelete && (
              !confirmDelete ? (
                <button
                  type="button"
                  onClick={() => setConfirmDelete(true)}
                  className="inline-flex items-center gap-gutter-xs px-3 py-1.5 rounded-sm bg-light-surface-container-lowest text-light-error border border-light-outline-variant hover:bg-light-error-container hover:text-light-on-error-container transition-colors duration-state-change cursor-pointer self-start sm:self-auto"
                >
                  <span className="material-symbols-outlined text-[18px]" aria-hidden="true">
                    delete
                  </span>
                  <span className="font-label text-label-md">Delete student</span>
                </button>
              ) : (
                <div className="flex items-center gap-gutter-sm">
                  <span className="font-label text-label-md text-light-error">Confirm removal?</span>
                  <button
                    type="button"
                    onClick={handleConfirmDelete}
                    className="px-3 py-1.5 rounded-sm bg-light-error text-light-on-error font-label text-label-md cursor-pointer"
                  >
                    Yes, delete
                  </button>
                  <button
                    type="button"
                    onClick={() => setConfirmDelete(false)}
                    className="px-3 py-1.5 rounded-sm bg-light-surface-container-lowest border border-light-outline-variant text-light-on-surface font-label text-label-md cursor-pointer"
                  >
                    Cancel
                  </button>
                </div>
              )
            )}
          </footer>
        </div>
      ) : (
        /* Tab 2: Semester-by-Semester Results */
        <div role="tabpanel" className="flex flex-col gap-gutter-md">
          {/* Results Filter & Credit Summary Bar */}
          <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-gutter-sm bg-light-surface-container-lowest border border-light-outline-variant rounded p-gutter-md">
            <div className="flex flex-wrap items-center gap-gutter-sm">
              <span className="font-label text-label-md text-light-on-surface tabular-nums">
                {creditStats.earnedCredits} / {creditStats.totalCredits} credits earned
              </span>
              <span className="font-body text-body-md text-light-on-surface-variant">·</span>
              <span className="font-label text-label-md text-success">
                {creditStats.regularCount} / {creditStats.totalPapers} papers cleared Regular
              </span>
              {creditStats.revalCount > 0 && (
                <>
                  <span className="font-body text-body-md text-light-on-surface-variant">·</span>
                  <span className="font-label text-label-md text-light-secondary">
                    {creditStats.revalCount} cleared via Revaluation
                  </span>
                </>
              )}
              {creditStats.suppCount > 0 && (
                <>
                  <span className="font-body text-body-md text-light-on-surface-variant">·</span>
                  <span className="font-label text-label-md text-warning">
                    {creditStats.suppCount} cleared via Supplementary
                  </span>
                </>
              )}
            </div>
            <div className="flex flex-wrap items-center gap-gutter-sm shrink-0">
              {(canAdd || canEdit) && (
                <button
                  type="button"
                  onClick={() =>
                    setResultModal({
                      open: true,
                      semester: Math.min(
                        selectedStudent.totalSemesters || 6,
                        Math.max(1, (selectedStudent.semestersEntered || 0) + 1),
                      ),
                    })
                  }
                  className="inline-flex items-center gap-gutter-xs px-3 py-1.5 rounded-sm bg-light-primary text-light-on-primary hover:bg-light-primary-container font-label text-label-md cursor-pointer"
                >
                  <span className="material-symbols-outlined text-[16px]" aria-hidden="true">
                    post_add
                  </span>
                  <span>{canAdd && canEdit ? 'Add / Edit results' : canAdd ? 'Add results' : 'Edit results'}</span>
                </button>
              )}
              <button
                type="button"
                onClick={() => openPrintMemo(jumpFilter !== 'all' ? jumpFilter : 'all')}
                className="inline-flex items-center gap-gutter-xs px-3 py-1.5 rounded-sm bg-light-surface-container-lowest border border-light-outline-variant text-light-primary hover:bg-light-surface-container font-label text-label-md cursor-pointer"
              >
                <span className="material-symbols-outlined text-[16px]" aria-hidden="true">
                  print
                </span>
                <span>Print CMM</span>
              </button>
              <label className="flex items-center gap-gutter-xs shrink-0">
                <span className="font-label text-label-md text-light-on-surface-variant">Jump to</span>
                <select
                  value={jumpFilter}
                  onChange={(e) => setJumpFilter(e.target.value)}
                  className="px-3 py-1.5 rounded-sm bg-light-surface-container-lowest border border-light-outline-variant text-light-on-surface font-body text-body-md focus:border-light-primary"
                >
                  <option value="all">All {semesterSummaries.length} semesters</option>
                  {semesterSummaries.map((s) => (
                    <option key={s.semester} value={String(s.semester)}>
                      Semester {s.semester} ({s.session})
                    </option>
                  ))}
                </select>
              </label>
            </div>
          </div>

          {semesterSummaries.length === 0 ? (
            <div className="bg-light-surface-container-lowest border border-light-outline-variant rounded p-gutter-lg text-center flex flex-col items-center gap-gutter-sm">
              <p className="font-body text-body-md text-light-on-surface-variant">
                No semester paper records entered yet for {selectedStudent.fullName}.
              </p>
              {canAdd && (
                <button
                  type="button"
                  onClick={() => setResultModal({ open: true, semester: 1 })}
                  className="inline-flex items-center gap-gutter-xs px-4 py-2 rounded-sm bg-light-primary text-light-on-primary hover:bg-light-primary-container font-label text-label-md cursor-pointer"
                >
                  <span className="material-symbols-outlined text-[16px]" aria-hidden="true">
                    post_add
                  </span>
                  <span>Enter Semester 1 results manually</span>
                </button>
              )}
            </div>
          ) : (
            <div className="flex flex-col gap-gutter-md">
              {visibleSemesters.map((sem) => (
                <section
                  key={sem.semester}
                  aria-labelledby={`sem-${sem.semester}-heading`}
                  className="bg-light-surface-container-lowest border border-light-outline-variant rounded overflow-hidden"
                >
                  <div className="px-4 py-3 bg-light-surface-container-low border-b border-light-outline-variant flex flex-col sm:flex-row sm:items-center sm:justify-between gap-gutter-sm">
                    <div className="flex items-center gap-gutter-sm">
                      <h2 id={`sem-${sem.semester}-heading`} className="font-title text-title-md text-light-on-surface">
                        Semester {sem.semester} · {sem.session}
                      </h2>
                      <span
                        className={`inline-flex items-center px-2 py-0.5 rounded-xs font-label text-label-md ${
                          sem.passed
                            ? 'bg-success-container text-on-success-container'
                            : 'bg-light-error-container text-light-on-error-container'
                        }`}
                      >
                        {sem.passed ? 'Pass' : 'Arrears'}
                      </span>
                    </div>
                    <div className="flex flex-wrap items-center gap-gutter-md">
                      <span className="font-label text-label-md text-light-primary tabular-nums">
                        SGPA {sem.sgpa}
                      </span>
                      <span className="font-body text-body-md text-light-on-surface-variant tabular-nums">
                        {sem.marksObtained} / {sem.maxMarks} marks
                      </span>
                      <span className="font-body text-body-md text-light-on-surface-variant tabular-nums">
                        {sem.credits} credits
                      </span>
                      <span className="font-body text-body-md text-light-on-surface-variant tabular-nums">
                        {sem.arrears} {sem.arrears === 1 ? 'arrear' : 'arrears'}
                      </span>
                      <button
                        type="button"
                        onClick={() => openPrintMemo(String(sem.semester))}
                        className="font-label text-label-md text-light-secondary hover:underline cursor-pointer"
                      >
                        Print memo
                      </button>
                      {canEdit && (
                        <button
                          type="button"
                          onClick={() => setResultModal({ open: true, semester: sem.semester })}
                          className="font-label text-label-md text-light-primary hover:underline cursor-pointer"
                        >
                          Edit marks
                        </button>
                      )}
                    </div>
                  </div>

                  <PaperTable papers={sem.papers} courseKey={studentCourseKey} />
                </section>
              ))}
            </div>
          )}
        </div>
      )}

      <AddStudentModal
        open={editOpen}
        onClose={() => setEditOpen(false)}
        editingStudent={selectedStudent}
      />

      <AddResultModal
        open={resultModal.open}
        onClose={() => setResultModal({ open: false })}
        initialStudentId={selectedStudent.id}
        initialSemester={resultModal.semester}
      />

      <ReadmissionOrderViewerModal
        order={viewingOrder}
        onClose={closeOrderModal}
      />

      <MarksMemoPrintView
        open={printMemoOpen}
        onClose={() => setPrintMemoOpen(false)}
        student={selectedStudent}
        semesterSummaries={semesterSummaries}
        initialScope={printMemoScope}
      />

      {photoLightboxOpen &&
        isServerPhotoUrl(selectedStudent.passportPhotoUrl) &&
        photoFailedUrl !== selectedStudent.passportPhotoUrl && (
          <div
            role="dialog"
            aria-modal="true"
            aria-label={`${selectedStudent.fullName} photograph`}
            onClick={() => setPhotoLightboxOpen(false)}
            className="no-print fixed inset-0 z-50 flex items-center justify-center bg-black/75 p-gutter-lg cursor-zoom-out"
          >
            <div
              onClick={(e) => e.stopPropagation()}
              className="bg-light-surface-container-lowest border border-light-outline-variant rounded shadow-2xl p-gutter-md max-w-md w-full flex flex-col gap-gutter-sm cursor-default"
            >
              <div className="flex items-center justify-between gap-gutter-sm">
                <div className="min-w-0">
                  <p className="font-title text-title-md text-light-on-surface truncate">
                    {selectedStudent.fullName}
                  </p>
                  <p className="font-mono text-mono-md text-light-on-surface-variant">
                    {selectedStudent.regNo
                      ? `Reg. ${selectedStudent.regNo}`
                      : `Adm. ${selectedStudent.admissionNo || 'Register No pending'}`}
                  </p>
                </div>
                <button
                  type="button"
                  onClick={() => setPhotoLightboxOpen(false)}
                  aria-label="Close photo preview"
                  className="p-1.5 rounded-sm text-light-on-surface-variant hover:bg-light-surface-container cursor-pointer"
                >
                  <span className="material-symbols-outlined text-[20px]">close</span>
                </button>
              </div>
              <div className="bg-light-surface-container-low rounded-sm border border-light-outline-variant p-2 flex items-center justify-center">
                <img
                  src={selectedStudent.passportPhotoUrl}
                  alt={selectedStudent.fullName}
                  className="max-h-[70vh] w-auto object-contain rounded-xs"
                />
              </div>
            </div>
          </div>
        )}

      {/* Audited Full Aadhaar Reveal Modal */}
      {revealModalOpen && (
        <div
          role="dialog"
          aria-modal="true"
          aria-label="View Full Aadhaar Number"
          className="no-print fixed inset-0 z-50 bg-black/55 flex items-center justify-center p-4"
        >
          <div className="w-full max-w-md rounded-sm bg-light-surface-container-lowest border border-light-outline-variant p-5 flex flex-col gap-3">
            <div className="flex items-start justify-between border-b border-light-outline-variant pb-2">
              <div>
                <h3 className="font-title text-title-md text-light-primary">View Full Aadhaar Number</h3>
                <p className="font-body text-body-sm text-light-on-surface-variant">
                  {selectedStudent.fullName} · Every full reveal is permanently recorded in the admin audit log.
                </p>
              </div>
              <button
                type="button"
                onClick={() => {
                  setRevealedAadhaar(null);
                  setRevealModalOpen(false);
                }}
                className="text-light-on-surface-variant hover:text-light-on-surface cursor-pointer"
              >
                <span className="material-symbols-outlined">close</span>
              </button>
            </div>

            {revealedAadhaar ? (
              <div className="flex flex-col gap-3">
                <div className="p-3.5 rounded-sm bg-light-surface-container-low border border-light-primary/30 text-center">
                  <div className="font-label text-label-sm text-light-on-surface-variant mb-1">
                    Full Aadhaar Number (Plaintext clears on close)
                  </div>
                  <div className="font-mono text-headline-sm text-light-primary tracking-wider tabular-nums select-all">
                    {revealedAadhaar.formatted}
                  </div>
                  {revealedAadhaar.consentNote && (
                    <div className="mt-1.5 font-body text-body-sm text-light-on-surface-variant">
                      Consent note: {revealedAadhaar.consentNote}
                    </div>
                  )}
                </div>
                <div className="flex justify-end">
                  <button
                    type="button"
                    onClick={() => {
                      setRevealedAadhaar(null);
                      setRevealModalOpen(false);
                    }}
                    className="px-4 py-1.5 rounded-sm bg-light-primary text-light-on-primary font-label text-label-md cursor-pointer"
                  >
                    Close &amp; Clear
                  </button>
                </div>
              </div>
            ) : (
              <form
                onSubmit={async (e) => {
                  e.preventDefault();
                  const reasonClean = revealReason.trim();
                  if (!reasonClean) {
                    setRevealError('Enter a mandatory reason before viewing the full Aadhaar number.');
                    return;
                  }
                  setRevealError('');
                  setRevealLoading(true);
                  try {
                    const res = await revealStudentAadhaar(selectedStudent.id, reasonClean);
                    setRevealedAadhaar({ formatted: res.formatted, consentNote: res.consentNote });
                  } catch (err) {
                    setRevealError(err instanceof Error ? err.message : 'Unable to reveal Aadhaar number.');
                  } finally {
                    setRevealLoading(false);
                  }
                }}
                className="flex flex-col gap-3"
              >
                <label className="flex flex-col gap-1">
                  <span className="font-label text-label-md">Mandatory Reason *</span>
                  <input
                    type="text"
                    required
                    value={revealReason}
                    onChange={(e) => setRevealReason(e.target.value)}
                    placeholder="e.g. Verifying scholarship application / exam counter mismatch"
                    className="px-3 py-2 rounded-sm border border-light-outline-variant bg-white font-body text-body-sm"
                  />
                </label>
                {revealError && (
                  <div className="font-body text-body-sm text-light-error">{revealError}</div>
                )}
                <div className="flex justify-end gap-2">
                  <button
                    type="button"
                    onClick={() => setRevealModalOpen(false)}
                    className="px-3.5 py-1.5 rounded-sm border border-light-outline-variant font-label text-label-md cursor-pointer"
                  >
                    Cancel
                  </button>
                  <button
                    type="submit"
                    disabled={revealLoading || !revealReason.trim()}
                    className="px-4 py-1.5 rounded-sm bg-light-primary text-light-on-primary font-label text-label-md cursor-pointer disabled:opacity-50"
                  >
                    {revealLoading ? 'Verifying...' : 'Reveal Aadhaar'}
                  </button>
                </div>
              </form>
            )}
          </div>
        </div>
      )}

      {/* Audited Delete Aadhaar Modal */}
      {deleteAadhaarModalOpen && (
        <div
          role="dialog"
          aria-modal="true"
          aria-label="Delete Stored Aadhaar Data"
          className="no-print fixed inset-0 z-50 bg-black/55 flex items-center justify-center p-4"
        >
          <form
            onSubmit={async (e) => {
              e.preventDefault();
              const reasonClean = deleteAadhaarReason.trim();
              if (!reasonClean) {
                setDeleteAadhaarError('Enter a mandatory reason before deleting Aadhaar data.');
                return;
              }
              setDeleteAadhaarError('');
              setDeleteAadhaarLoading(true);
              try {
                await deleteStudentAadhaar(selectedStudent.id, reasonClean);
                const refreshed = await fetchStudentIdentifiers(selectedStudent.id).catch(() => null);
                if (refreshed) setIdentifierPayload(refreshed);
                setDeleteAadhaarModalOpen(false);
              } catch (err) {
                setDeleteAadhaarError(err instanceof Error ? err.message : 'Unable to delete Aadhaar data.');
              } finally {
                setDeleteAadhaarLoading(false);
              }
            }}
            className="w-full max-w-md rounded-sm bg-light-surface-container-lowest border border-red-400 p-5 flex flex-col gap-3"
          >
            <div className="flex items-start justify-between border-b border-light-outline-variant pb-2">
              <h3 className="font-title text-title-md text-red-900">Delete Stored Aadhaar Data</h3>
              <button
                type="button"
                onClick={() => setDeleteAadhaarModalOpen(false)}
                className="text-light-on-surface-variant hover:text-light-on-surface cursor-pointer"
              >
                <span className="material-symbols-outlined">close</span>
              </button>
            </div>
            <p className="font-body text-body-sm text-light-on-surface-variant">
              This permanently erases the encrypted Aadhaar ciphertext, HMAC lookup hashes, and Aadhaar identifier entries for <strong>{selectedStudent.fullName}</strong>.
            </p>
            <label className="flex flex-col gap-1">
              <span className="font-label text-label-md">Mandatory Reason *</span>
              <input
                type="text"
                required
                value={deleteAadhaarReason}
                onChange={(e) => setDeleteAadhaarReason(e.target.value)}
                placeholder="e.g. Wrong Aadhaar entered / student privacy request"
                className="px-3 py-2 rounded-sm border border-red-300 bg-white font-body text-body-sm"
              />
            </label>
            {deleteAadhaarError && (
              <div className="font-body text-body-sm text-light-error">{deleteAadhaarError}</div>
            )}
            <div className="flex justify-end gap-2">
              <button
                type="button"
                onClick={() => setDeleteAadhaarModalOpen(false)}
                className="px-3.5 py-1.5 rounded-sm border border-light-outline-variant font-label text-label-md cursor-pointer"
              >
                Cancel
              </button>
              <button
                type="submit"
                disabled={deleteAadhaarLoading || !deleteAadhaarReason.trim()}
                className="px-4 py-1.5 rounded-sm bg-red-700 text-white font-label text-label-md cursor-pointer disabled:opacity-50"
              >
                {deleteAadhaarLoading ? 'Deleting...' : 'Delete Aadhaar'}
              </button>
            </div>
          </form>
        </div>
      )}
    </div>
  );
};
