import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { useRecords } from '../context/RecordsContext';
import { useRouteRestoration } from '../hooks/useRouteRestoration';
import { parseEnumParam } from '../utils/navigationState';
import type {
  ExamLateFeeTier,
  ExamNotificationPreviewResponse,
  ExamNotificationRecord,
  ExamNotificationStatus,
  ExamOtherFeeItem,
  LastChanceRule,
  NotificationDeletePreview,
  NotificationPdfParseResult,
  NotificationProgrammeKey,
  UniversityFeeSchedule,
} from '../types/academic';
import {
  CATALOG_INCONSISTENCIES,
  DEFAULT_FEE_SCHEDULE_RATES,
  findMissingNotificationOptionalTargets,
  getPrefilledOptionalPapers,
  getRequiredOptionalTargetsForNotification,
} from '../utils/examLogic';

interface ExamNotificationsPanelProps {
  selectedNotificationId: string;
  onSelectNotification: (id: string) => void;
  onOpenCandidates: (notificationId: string) => void;
}

const VALID_LIST_FILTERS = ['active', 'deleted'] as const;
const LLB_SEMS = [1, 2, 3, 4, 5, 6];
const BALLB_SEMS = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10];

function emptyUniversityFeeSchedule(): UniversityFeeSchedule {
  return {
    regularFee: null,
    backlogPerPaperFee: null,
    backlogMaxFee: null,
    registrationFee: null,
    fineTiers: [],
  };
}

function arrayBufferToBase64(buf: ArrayBuffer): string {
  const bytes = new Uint8Array(buf);
  let binary = '';
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
  }
  return btoa(binary);
}

function formatInr(amount: number | null | undefined): string {
  if (amount === null || amount === undefined || !Number.isFinite(Number(amount))) return '—';
  const num = Number(amount);
  return `₹${num.toLocaleString('en-IN', {
    minimumFractionDigits: num % 1 === 0 ? 0 : 2,
    maximumFractionDigits: 2,
  })}`;
}

function daysLeftInRestoreWindow(deletedAt?: string | null): number {
  if (!deletedAt) return 0;
  const deletedMs = Date.parse(deletedAt);
  if (!Number.isFinite(deletedMs)) return 0;
  const thirtyDaysMs = 30 * 24 * 60 * 60 * 1000;
  const remainingMs = deletedMs + thirtyDaysMs - Date.now();
  if (remainingMs <= 0) return 0;
  return Math.ceil(remainingMs / (24 * 60 * 60 * 1000));
}

export const ExamNotificationsPanel: React.FC<ExamNotificationsPanelProps> = ({
  selectedNotificationId,
  onSelectNotification,
  onOpenCandidates,
}) => {
  const {
    examNotifications,
    deletedExamNotifications,
    paperCatalog,
    batchSemesterProgress,
    hasPermission,
    refreshDeletedExamNotifications,
    parseNotificationPdf,
    previewExamNotification,
    createExamNotification,
    updateExamNotification,
    previewNotificationDelete,
    softDeleteExamNotification,
    restoreExamNotification,
    updateExamNotificationStatus,
    updateNotificationOptionalPapers,
    saveNotificationFeeSchedule,
    updateBatchSemesterProgress,
    confirmAllBatchSemesters,
    fetchNotificationFile,
    currentRoute,
    historyState,
    navigationNonce,
    updateRouteQuery,
    consumeRowHighlight,
    goBack,
    resetRouteFilters,
    showToast,
  } = useRecords();

  const canCreate =
    hasPermission('canAdd') || hasPermission('canEdit') || hasPermission('canBulkUpload');
  const canEdit = hasPermission('canEdit');
  const canDelete = hasPermission('canDelete');

  const isNotificationsRoute = currentRoute.routeKey === 'exams/notifications';
  const qObj = useMemo(
    () => (isNotificationsRoute ? currentRoute.query : {}),
    [isNotificationsRoute, currentRoute.query],
  );

  // Active vs Deleted view toggle (URL-synced via ?filter=active|deleted)
  const listFilter = parseEnumParam(qObj.filter, VALID_LIST_FILTERS, 'active');
  const docId = qObj.docId || '';
  const [loadingDeleted, setLoadingDeleted] = useState(false);

  // Create / Edit Notification 4-Step Wizard modal state
  const [formOpen, setFormOpen] = useState(false);
  const [wizardStep, setWizardStep] = useState<1 | 2 | 3 | 4>(1);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [savingForm, setSavingForm] = useState(false);
  const [loadingPreview, setLoadingPreview] = useState(false);
  const [parsingPdf, setParsingPdf] = useState(false);
  const [pdfParseResult, setPdfParseResult] = useState<NotificationPdfParseResult | null>(null);
  const [previewData, setPreviewData] = useState<ExamNotificationPreviewResponse | null>(null);

  const [reference, setReference] = useState('');
  const [title, setTitle] = useState('');
  const [sessionLabel, setSessionLabel] = useState('');
  const [llbSems, setLlbSems] = useState<number[]>([]);
  const [ballbSems, setBallbSems] = useState<number[]>([]);
  const [bballbSems, setBballbSems] = useState<number[]>([]);
  const [showExtraSupp, setShowExtraSupp] = useState(false);
  const [extraLlbSems, setExtraLlbSems] = useState<number[]>([]);
  const [extraBallbSems, setExtraBallbSems] = useState<number[]>([]);
  const [extraBballbSems, setExtraBballbSems] = useState<number[]>([]);
  const [maxArrearYears, setMaxArrearYears] = useState(0);
  const [maxArrearAttempts, setMaxArrearAttempts] = useState(0);

  // CRITICAL DATES RULE: Dates are NEVER auto-filled from PDF — users confirm manually!
  const [applyFrom, setApplyFrom] = useState('');
  const [startDate, setStartDate] = useState('');
  const [lastDateNoFine, setLastDateNoFine] = useState('');
  const [lastDateWithFine, setLastDateWithFine] = useState('');
  const [examStartDate, setExamStartDate] = useState('');
  const [status, setStatus] = useState<ExamNotificationStatus>('draft');

  const [attachedFile, setAttachedFile] = useState<{
    fileName: string;
    mimeType: string;
    dataBase64: string;
  } | null>(null);
  const [clearAttachment, setClearAttachment] = useState(false);

  // Dual Fee Sets: University Fee Schedule + Last Chance Rules + College Fee Schedule
  const [univFeeSchedule, setUnivFeeSchedule] = useState<UniversityFeeSchedule>(
    emptyUniversityFeeSchedule(),
  );
  const [lastChanceRules, setLastChanceRules] = useState<LastChanceRule[]>([]);

  const [wizRegularFee, setWizRegularFee] = useState<string>(
    String(DEFAULT_FEE_SCHEDULE_RATES.regularFeePerSemester),
  );
  const [wizTier1, setWizTier1] = useState<string>(
    String(DEFAULT_FEE_SCHEDULE_RATES.supplementaryTier1Fee),
  );
  const [wizTier2, setWizTier2] = useState<string>(
    String(DEFAULT_FEE_SCHEDULE_RATES.supplementaryTier2Fee),
  );
  const [wizTier3Plus, setWizTier3Plus] = useState<string>(
    String(DEFAULT_FEE_SCHEDULE_RATES.supplementaryTier3PlusFee),
  );
  const [wizSeminarFlat, setWizSeminarFlat] = useState<string>(
    String(DEFAULT_FEE_SCHEDULE_RATES.supplementarySeminarFlatFee),
  );

  // Fee schedule editor modal state
  const [feeModalNotifId, setFeeModalNotifId] = useState<string | null>(null);
  const [regularFeePerSemester, setRegularFeePerSemester] = useState<string>('1000');
  const [suppTier1Fee, setSuppTier1Fee] = useState<string>('500');
  const [suppTier2Fee, setSuppTier2Fee] = useState<string>('750');
  const [suppTier3PlusFee, setSuppTier3PlusFee] = useState<string>('1000');
  const [suppSeminarFlatFee, setSuppSeminarFlatFee] = useState<string>('1000');
  const [improvementFee, setImprovementFee] = useState<string>('');
  const [lateTiers, setLateTiers] = useState<ExamLateFeeTier[]>([]);
  const [otherFees, setOtherFees] = useState<ExamOtherFeeItem[]>([]);
  const [savingFee, setSavingFee] = useState(false);

  // Soft-Delete Confirmation modal state
  const [deleteTargetNotif, setDeleteTargetNotif] = useState<ExamNotificationRecord | null>(null);
  const [deletePreview, setDeletePreview] = useState<NotificationDeletePreview | null>(null);
  const [loadingDeletePreview, setLoadingDeletePreview] = useState(false);
  const [deleteConfirmText, setDeleteConfirmText] = useState('');
  const [deleteReason, setDeleteReason] = useState('');
  const [deletingNotif, setDeletingNotif] = useState(false);
  const [restoringId, setRestoringId] = useState<string | null>(null);

  // Attachment preview state (keyed by ?docId=<notifId>)
  const [previewDoc, setPreviewDoc] = useState<{
    notifId: string;
    url: string;
    mimeType: string;
    fileName: string;
  } | null>(null);

  // Paper catalog drawer
  const [showCatalogManager, setShowCatalogManager] = useState(false);
  const [catalogCourseFilter, setCatalogCourseFilter] = useState<'ALL' | 'LLB' | 'BALLB'>('ALL');

  // Batch Semesters management modal & Step 4 inline editing
  const [showBatchSemestersModal, setShowBatchSemestersModal] = useState(false);
  const [modalBatchSemDrafts, setModalBatchSemDrafts] = useState<Record<string, number>>({});
  const [modalBatchReason, setModalBatchReason] = useState('');
  const [savingModalBatchId, setSavingModalBatchId] = useState<string | null>(null);
  const [confirmingAllBatches, setConfirmingAllBatches] = useState(false);
  const [step4BatchDrafts, setStep4BatchDrafts] = useState<Record<string, number>>({});
  const [savingStep4BatchId, setSavingStep4BatchId] = useState<string | null>(null);

  // Expanded batch details in Step 4 confirmation
  const [expandedBatchIds, setExpandedBatchIds] = useState<Set<string>>(new Set());

  // Step 3 Optional Papers wizard state
  const [optionalPapersByTarget, setOptionalPapersByTarget] = useState<Record<string, string>>({});
  const [prefillSourceByTarget, setPrefillSourceByTarget] = useState<
    Record<string, { notificationId: string; title: string }>
  >({});
  const [confirmOptionalPapers, setConfirmOptionalPapers] = useState(false);

  // Dedicated Optional Papers Editor Modal (supports post-issuance Void & Reissue)
  const [optModalNotif, setOptModalNotif] = useState<ExamNotificationRecord | null>(null);
  const [optModalValues, setOptModalValues] = useState<Record<string, string>>({});
  const [optModalPrefillSource, setOptModalPrefillSource] = useState<
    Record<string, { notificationId: string; title: string }>
  >({});
  const [optModalConfirmed, setOptModalConfirmed] = useState(false);
  const [optModalVoidPrompt, setOptModalVoidPrompt] = useState<{
    affectedCount: number;
    affectedStudents: Array<{ studentId: string; rollNo: string; acknowledgementNo: string }>;
    error: string;
  } | null>(null);
  const [optModalReason, setOptModalReason] = useState('');
  const [optModalReissue, setOptModalReissue] = useState(true);
  const [savingOptModal, setSavingOptModal] = useState(false);

  useEffect(() => {
    return () => {
      if (previewDoc?.url) URL.revokeObjectURL(previewDoc.url);
    };
  }, [previewDoc]);

  const updateNotifQuery = useCallback(
    (
      patch: Record<string, string | number | boolean | null | undefined>,
      options?: { push?: boolean; highlightId?: string },
    ) => {
      if (!isNotificationsRoute) return;
      updateRouteQuery({ ...qObj, ...patch }, options);
    },
    [isNotificationsRoute, qObj, updateRouteQuery],
  );

  // Fetch deleted list automatically when ?filter=deleted is restored on reload / popstate
  useEffect(() => {
    if (listFilter !== 'deleted') return;
    let cancelled = false;
    setLoadingDeleted(true);
    void refreshDeletedExamNotifications()
      .catch(() => {
        // handled in context
      })
      .finally(() => {
        if (!cancelled) setLoadingDeleted(false);
      });
    return () => {
      cancelled = true;
    };
  }, [listFilter, refreshDeletedExamNotifications]);

  // Fetch notification PDF/image attachment when ?docId=<id> is pushed/restored
  useEffect(() => {
    if (!docId) {
      setPreviewDoc((prev) => {
        if (prev?.url) URL.revokeObjectURL(prev.url);
        return null;
      });
      return;
    }
    if (previewDoc?.notifId === docId) return;
    let cancelled = false;
    void (async () => {
      try {
        const { blob, mimeType, fileName } = await fetchNotificationFile(docId);
        if (cancelled) return;
        const url = URL.createObjectURL(blob);
        setPreviewDoc({ notifId: docId, url, mimeType, fileName });
      } catch (err) {
        if (!cancelled) {
          showToast(err instanceof Error ? err.message : 'Unable to open notification attachment.');
          goBack('exams/notifications');
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [docId, fetchNotificationFile, goBack, previewDoc?.notifId, showToast]);

  useEffect(() => {
    if (!previewDoc) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        goBack('exams/notifications');
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [goBack, previewDoc]);

  useRouteRestoration({
    routeKey: 'exams/notifications',
    ready: listFilter === 'active' || !loadingDeleted,
    historyState,
    navigationNonce,
    onConsumeHighlight: consumeRowHighlight,
  });

  const handleSwitchListFilter = (next: 'active' | 'deleted') => {
    updateNotifQuery({ filter: next === 'active' ? undefined : 'deleted', docId: undefined });
  };

  const openCreateForm = () => {
    setEditingId(null);
    setWizardStep(1);
    setPdfParseResult(null);
    setPreviewData(null);
    setReference('');
    setTitle('');
    setSessionLabel('');
    setLlbSems([]);
    setBallbSems([]);
    setBballbSems([]);
    setShowExtraSupp(false);
    setExtraLlbSems([]);
    setExtraBallbSems([]);
    setExtraBballbSems([]);
    setMaxArrearYears(0);
    setMaxArrearAttempts(0);
    setApplyFrom('');
    setStartDate('');
    setLastDateNoFine('');
    setLastDateWithFine('');
    setExamStartDate('');
    setStatus('draft');
    setAttachedFile(null);
    setClearAttachment(false);
    setUnivFeeSchedule(emptyUniversityFeeSchedule());
    setLastChanceRules([]);
    setWizRegularFee(String(DEFAULT_FEE_SCHEDULE_RATES.regularFeePerSemester));
    setWizTier1(String(DEFAULT_FEE_SCHEDULE_RATES.supplementaryTier1Fee));
    setWizTier2(String(DEFAULT_FEE_SCHEDULE_RATES.supplementaryTier2Fee));
    setWizTier3Plus(String(DEFAULT_FEE_SCHEDULE_RATES.supplementaryTier3PlusFee));
    setWizSeminarFlat(String(DEFAULT_FEE_SCHEDULE_RATES.supplementarySeminarFlatFee));
    setOptionalPapersByTarget({});
    setPrefillSourceByTarget({});
    setConfirmOptionalPapers(false);
    setExpandedBatchIds(new Set());
    setFormOpen(true);
  };

  const openEditForm = (n: ExamNotificationRecord) => {
    setEditingId(n.id);
    setWizardStep(1);
    setPdfParseResult(null);
    setPreviewData(null);
    setReference(n.reference || '');
    setTitle(n.title);
    setSessionLabel(n.sessionLabel);
    setLlbSems(n.semestersByProgramme.LLB || []);
    setBallbSems(n.semestersByProgramme.BALLB || []);
    setBballbSems(n.semestersByProgramme.BBALLB || []);
    const hasExtra =
      (n.extraSupplementaryByProgramme.LLB?.length || 0) > 0 ||
      (n.extraSupplementaryByProgramme.BALLB?.length || 0) > 0 ||
      (n.extraSupplementaryByProgramme.BBALLB?.length || 0) > 0;
    setShowExtraSupp(hasExtra);
    setExtraLlbSems(n.extraSupplementaryByProgramme.LLB || []);
    setExtraBallbSems(n.extraSupplementaryByProgramme.BALLB || []);
    setExtraBballbSems(n.extraSupplementaryByProgramme.BBALLB || []);
    setMaxArrearYears(n.maxArrearYears);
    setMaxArrearAttempts(n.maxArrearAttempts);
    setApplyFrom(n.applyFrom || '');
    setStartDate(n.startDate);
    setLastDateNoFine(n.lastDateNoFine);
    setLastDateWithFine(n.lastDateWithFine);
    setExamStartDate(n.examStartDate);
    setStatus(n.status);
    setAttachedFile(null);
    setClearAttachment(false);
    setUnivFeeSchedule(
      n.universityFeeSchedule ? { ...n.universityFeeSchedule } : emptyUniversityFeeSchedule(),
    );
    setLastChanceRules(n.lastChanceRules ? [...n.lastChanceRules] : []);
    if (n.feeSchedule) {
      setWizRegularFee(String(n.feeSchedule.regularFeePerSemester));
      setWizTier1(String(n.feeSchedule.supplementaryTier1Fee));
      setWizTier2(String(n.feeSchedule.supplementaryTier2Fee));
      setWizTier3Plus(String(n.feeSchedule.supplementaryTier3PlusFee));
      setWizSeminarFlat(String(n.feeSchedule.supplementarySeminarFlatFee));
    }
    setOptionalPapersByTarget({ ...(n.optionalPapersByTarget || {}) });
    setPrefillSourceByTarget({});
    setConfirmOptionalPapers(Object.keys(n.optionalPapersByTarget || {}).length > 0);
    setExpandedBatchIds(new Set());
    setFormOpen(true);
  };

  const toggleSem = (
    setter: React.Dispatch<React.SetStateAction<number[]>>,
    sem: number,
  ) => {
    setter((prev) =>
      prev.includes(sem) ? prev.filter((x) => x !== sem) : [...prev, sem].sort((a, b) => a - b),
    );
  };

  const handleFilePick = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    if (file.size > 12 * 1024 * 1024) {
      showToast('Notification attachment must be under 12 MB.');
      return;
    }
    const buf = await file.arrayBuffer();
    const dataBase64 = arrayBufferToBase64(buf);
    const mimeType = file.type || 'application/pdf';
    setAttachedFile({
      fileName: file.name,
      mimeType,
      dataBase64,
    });
    setClearAttachment(false);

    // Run automatic PDF / Image parsing immediately — NEVER touches date inputs!
    setParsingPdf(true);
    try {
      const parsed = await parseNotificationPdf({
        fileName: file.name,
        mimeType,
        dataBase64,
        useLlm: true,
      });
      setPdfParseResult(parsed);

      if (parsed.fields.reference.value && !reference.trim()) {
        setReference(parsed.fields.reference.value);
      } else if (parsed.fields.reference.value) {
        setReference(parsed.fields.reference.value);
      }
      if (parsed.fields.title.value) {
        setTitle(parsed.fields.title.value);
      }
      if (parsed.fields.sessionLabel.value) {
        setSessionLabel(parsed.fields.sessionLabel.value);
      }

      const detectedProgs = parsed.fields.programmes.value || [];
      const detectedSems = parsed.fields.semesters.value || [];
      if (detectedSems.length > 0) {
        if (detectedProgs.includes('LLB') || detectedProgs.length === 0) {
          setLlbSems(detectedSems.filter((s) => s >= 1 && s <= 6));
        }
        if (detectedProgs.includes('BALLB') || detectedProgs.length === 0) {
          setBallbSems(detectedSems.filter((s) => s >= 1 && s <= 10));
        }
        if (detectedProgs.includes('BBALLB')) {
          setBballbSems(detectedSems.filter((s) => s >= 1 && s <= 10));
        }
      }

      if (parsed.fields.universityFeeSchedule.value) {
        const u = parsed.fields.universityFeeSchedule.value;
        setUnivFeeSchedule({
          regularFee: u.regularFee ?? null,
          backlogPerPaperFee: u.backlogPerPaperFee ?? null,
          backlogMaxFee: u.backlogMaxFee ?? null,
          registrationFee: u.registrationFee ?? null,
          fineTiers: (u.fineTiers || []).map((t) => ({
            ...t,
            chargeToStudent: false, // Always default OFF
          })),
        });
      }

      if (parsed.fields.lastChanceRules.value?.length) {
        setLastChanceRules(parsed.fields.lastChanceRules.value);
      }

      if (parsed.duplicateWarning?.exists) {
        showToast(
          `Duplicate file detected: matches "${parsed.duplicateWarning.notificationTitle || 'existing notification'}".`,
        );
      } else {
        showToast(
          `Parsed notification (${parsed.usedOcr ? 'OCR' : 'PDF text'}${parsed.usedLlm ? ' + AI' : ''}). Dates left blank for manual entry.`,
        );
      }
    } catch {
      // Non-fatal: user can still enter fields manually and keep file attached
    } finally {
      setParsingPdf(false);
    }
  };

  const hasAnySelectedSemester =
    llbSems.length > 0 ||
    ballbSems.length > 0 ||
    bballbSems.length > 0 ||
    extraLlbSems.length > 0 ||
    extraBallbSems.length > 0 ||
    extraBballbSems.length > 0;

  const requiredOptionalTargets = useMemo(
    () =>
      getRequiredOptionalTargetsForNotification(
        { LLB: llbSems, BALLB: ballbSems, BBALLB: bballbSems },
        {},
        paperCatalog,
      ).filter((t) => t.hasRegularSemester),
    [ballbSems, bballbSems, llbSems, paperCatalog],
  );

  const missingWizardOptionalTargets = useMemo(
    () =>
      findMissingNotificationOptionalTargets(
        { LLB: llbSems, BALLB: ballbSems, BBALLB: bballbSems },
        optionalPapersByTarget,
        paperCatalog,
      ),
    [ballbSems, bballbSems, llbSems, optionalPapersByTarget, paperCatalog],
  );

  const handleGoToStep2 = () => {
    if (!title.trim()) {
      showToast('Enter a notification title first.');
      return;
    }
    if (!hasAnySelectedSemester) {
      showToast('Select at least one semester for LL.B., B.A. LL.B., or BBA.LL.B.');
      return;
    }
    setWizardStep(2);
  };

  const handleGoToOptionalStep = () => {
    if (!title.trim()) {
      showToast('Enter a notification title first.');
      return;
    }
    if (!hasAnySelectedSemester) {
      showToast('Select at least one semester for LL.B., B.A. LL.B., or BBA.LL.B.');
      return;
    }
    const { optionalPapersByTarget: prefilled, prefillSourceByTarget: sources } =
      getPrefilledOptionalPapers(examNotifications, editingId || undefined);

    setOptionalPapersByTarget((prev) => {
      const next = { ...prev };
      const nextSources: Record<string, { notificationId: string; title: string }> = {};
      for (const t of requiredOptionalTargets) {
        const existing = next[t.targetKey] || next[`${t.courseKey}:${t.semester}`];
        if (!existing) {
          const pf = prefilled[t.targetKey] || prefilled[`${t.courseKey}:${t.semester}`];
          if (pf && t.options.some((o) => o.paperCode.toUpperCase() === pf)) {
            next[t.targetKey] = pf;
            const src = sources[t.targetKey] || sources[`${t.courseKey}:${t.semester}`];
            if (src) nextSources[t.targetKey] = src;
          }
        } else {
          next[t.targetKey] = existing;
        }
      }
      setPrefillSourceByTarget(nextSources);
      return next;
    });

    if (requiredOptionalTargets.length === 0) {
      setConfirmOptionalPapers(true);
    } else if (!editingId) {
      setConfirmOptionalPapers(false);
    }
    setWizardStep(3);
  };

  const handlePreviewStep = async () => {
    if (!title.trim()) {
      showToast('Enter a notification title first.');
      return;
    }
    if (!hasAnySelectedSemester) {
      showToast('Select at least one semester for LL.B., B.A. LL.B., or BBA.LL.B.');
      return;
    }
    if (missingWizardOptionalTargets.length > 0) {
      showToast(
        `Select an optional paper for ${missingWizardOptionalTargets
          .map((t) => `${t.programmeLabel} Sem ${t.semester}`)
          .join(', ')} first.`,
      );
      return;
    }
    if (requiredOptionalTargets.length > 0 && !confirmOptionalPapers) {
      showToast('Confirm the session optional paper selection before reviewing batches.');
      return;
    }
    setLoadingPreview(true);
    try {
      const preview = await previewExamNotification({
        semestersByProgramme: { LLB: llbSems, BALLB: ballbSems, BBALLB: bballbSems },
        extraSupplementaryByProgramme: {
          LLB: extraLlbSems,
          BALLB: extraBallbSems,
          BBALLB: extraBballbSems,
        },
        lastChanceRules,
        sessionLabel: sessionLabel.trim(),
        examStartDate,
      });
      setPreviewData(preview);
      setWizardStep(4);
    } catch {
      // toast handled in context
    } finally {
      setLoadingPreview(false);
    }
  };

  const handleSaveForm = async (overrideStatus?: ExamNotificationStatus) => {
    if (!title.trim()) {
      showToast('Enter a notification title.');
      return;
    }
    if (!hasAnySelectedSemester) {
      showToast('Select at least one semester for LL.B., B.A. LL.B., or BBA.LL.B.');
      return;
    }
    if (missingWizardOptionalTargets.length > 0) {
      showToast(
        `Select an optional paper for ${missingWizardOptionalTargets
          .map((t) => `${t.programmeLabel} Sem ${t.semester}`)
          .join(', ')} before confirming.`,
      );
      setWizardStep(3);
      return;
    }

    setSavingForm(true);
    try {
      let saved: ExamNotificationRecord;
      if (editingId) {
        saved = await updateExamNotification(editingId, {
          reference: reference.trim(),
          title: title.trim(),
          sessionLabel: sessionLabel.trim(),
          semestersByProgramme: { LLB: llbSems, BALLB: ballbSems, BBALLB: bballbSems },
          extraSupplementaryByProgramme: {
            LLB: extraLlbSems,
            BALLB: extraBallbSems,
            BBALLB: extraBballbSems,
          },
          optionalPapersByTarget,
          confirmOptionalPapers: true,
          maxArrearYears,
          maxArrearAttempts,
          applyFrom,
          startDate,
          lastDateNoFine,
          lastDateWithFine,
          examStartDate,
          sourceFile: attachedFile,
          clearAttachment,
          extractedText: pdfParseResult?.extractedText,
          universityFeeSchedule: univFeeSchedule,
          lastChanceRules,
        });
      } else {
        saved = await createExamNotification({
          reference: reference.trim(),
          title: title.trim(),
          sessionLabel: sessionLabel.trim(),
          semestersByProgramme: { LLB: llbSems, BALLB: ballbSems, BBALLB: bballbSems },
          extraSupplementaryByProgramme: {
            LLB: extraLlbSems,
            BALLB: extraBallbSems,
            BBALLB: extraBballbSems,
          },
          optionalPapersByTarget,
          confirmOptionalPapers: true,
          maxArrearYears,
          maxArrearAttempts,
          applyFrom,
          startDate,
          lastDateNoFine,
          lastDateWithFine,
          examStartDate,
          status: overrideStatus || status,
          sourceFile: attachedFile,
          extractedText: pdfParseResult?.extractedText,
          confirmAutoDetectedSemesters: true,
          universityFeeSchedule: univFeeSchedule,
          lastChanceRules,
          feeSchedule: {
            regularFeePerSemester:
              Number(wizRegularFee) || DEFAULT_FEE_SCHEDULE_RATES.regularFeePerSemester,
            supplementaryTier1Fee:
              Number(wizTier1) || DEFAULT_FEE_SCHEDULE_RATES.supplementaryTier1Fee,
            supplementaryTier2Fee:
              Number(wizTier2) || DEFAULT_FEE_SCHEDULE_RATES.supplementaryTier2Fee,
            supplementaryTier3PlusFee:
              Number(wizTier3Plus) || DEFAULT_FEE_SCHEDULE_RATES.supplementaryTier3PlusFee,
            supplementarySeminarFlatFee:
              Number(wizSeminarFlat) || DEFAULT_FEE_SCHEDULE_RATES.supplementarySeminarFlatFee,
          },
        });
      }
      onSelectNotification(saved.id);
      setFormOpen(false);
    } catch {
      // handled via toast in context
    } finally {
      setSavingForm(false);
    }
  };

  const openOptionalPapersModal = (n: ExamNotificationRecord) => {
    const targets = getRequiredOptionalTargetsForNotification(
      n.semestersByProgramme,
      {},
      paperCatalog,
    ).filter((t) => t.hasRegularSemester);
    const { optionalPapersByTarget: prefilled, prefillSourceByTarget: sources } =
      getPrefilledOptionalPapers(examNotifications, n.id);
    const initialVals: Record<string, string> = { ...(n.optionalPapersByTarget || {}) };
    const matchedSources: Record<string, { notificationId: string; title: string }> = {};
    for (const t of targets) {
      const existing = initialVals[t.targetKey] || initialVals[`${t.courseKey}:${t.semester}`];
      if (!existing) {
        const pf = prefilled[t.targetKey] || prefilled[`${t.courseKey}:${t.semester}`];
        if (pf && t.options.some((o) => o.paperCode.toUpperCase() === pf)) {
          initialVals[t.targetKey] = pf;
          const src = sources[t.targetKey] || sources[`${t.courseKey}:${t.semester}`];
          if (src) matchedSources[t.targetKey] = src;
        }
      } else {
        initialVals[t.targetKey] = existing;
      }
    }
    setOptModalNotif(n);
    setOptModalValues(initialVals);
    setOptModalPrefillSource(matchedSources);
    setOptModalConfirmed(false);
    setOptModalVoidPrompt(null);
    setOptModalReason('');
    setOptModalReissue(true);
  };

  const handleSaveOptModal = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!optModalNotif) return;
    const targets = getRequiredOptionalTargetsForNotification(
      optModalNotif.semestersByProgramme,
      {},
      paperCatalog,
    ).filter((t) => t.hasRegularSemester);
    const missing = findMissingNotificationOptionalTargets(
      optModalNotif.semestersByProgramme,
      optModalValues,
      paperCatalog,
    );
    if (missing.length > 0) {
      showToast(
        `Select an optional paper for ${missing.map((m) => `${m.programmeLabel} Sem ${m.semester}`).join(', ')}.`,
      );
      return;
    }
    if (targets.length > 0 && !optModalConfirmed) {
      showToast('Please tick the confirmation checkbox before saving.');
      return;
    }
    if (optModalVoidPrompt && !optModalReason.trim()) {
      showToast('Enter a mandatory reason to Void & Reissue affected acknowledgements.');
      return;
    }
    setSavingOptModal(true);
    try {
      const resp = await updateNotificationOptionalPapers(optModalNotif.id, {
        optionalPapersByTarget: optModalValues,
        confirmOptionalPapers: true,
        confirmVoidAcknowledgements: Boolean(optModalVoidPrompt),
        reissueAfterVoid: optModalReissue,
        reason: optModalReason.trim() || 'Updated session optional papers',
      });
      if (!resp.ok) {
        setOptModalVoidPrompt({
          affectedCount: resp.affectedCount,
          affectedStudents: resp.affectedStudents,
          error: resp.error,
        });
        return;
      }
      setOptModalNotif(null);
      setOptModalVoidPrompt(null);
    } finally {
      setSavingOptModal(false);
    }
  };

  const openFeeModal = (n: ExamNotificationRecord) => {
    setFeeModalNotifId(n.id);
    const fs = n.feeSchedule;
    setRegularFeePerSemester(
      String(fs?.regularFeePerSemester ?? DEFAULT_FEE_SCHEDULE_RATES.regularFeePerSemester),
    );
    setSuppTier1Fee(
      String(fs?.supplementaryTier1Fee ?? DEFAULT_FEE_SCHEDULE_RATES.supplementaryTier1Fee),
    );
    setSuppTier2Fee(
      String(fs?.supplementaryTier2Fee ?? DEFAULT_FEE_SCHEDULE_RATES.supplementaryTier2Fee),
    );
    setSuppTier3PlusFee(
      String(fs?.supplementaryTier3PlusFee ?? DEFAULT_FEE_SCHEDULE_RATES.supplementaryTier3PlusFee),
    );
    setSuppSeminarFlatFee(
      String(
        fs?.supplementarySeminarFlatFee ?? DEFAULT_FEE_SCHEDULE_RATES.supplementarySeminarFlatFee,
      ),
    );
    setImprovementFee(
      fs?.improvementFee !== null && fs?.improvementFee !== undefined ? String(fs.improvementFee) : '',
    );
    setLateTiers(fs?.lateFeeTiers ? [...fs.lateFeeTiers] : []);
    setOtherFees(fs?.otherFees ? [...fs.otherFees] : []);
  };

  const handleSaveFeeSchedule = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!feeModalNotifId) return;
    setSavingFee(true);
    try {
      const toReq = (v: string, fallback: number) => {
        const n = Number(v.trim());
        return v.trim() !== '' && Number.isFinite(n) && n >= 0 ? n : fallback;
      };
      const toOpt = (v: string): number | null => {
        const t = v.trim();
        if (!t) return null;
        const n = Number(t);
        return Number.isFinite(n) && n >= 0 ? n : null;
      };
      await saveNotificationFeeSchedule(feeModalNotifId, {
        regularFeePerSemester: toReq(
          regularFeePerSemester,
          DEFAULT_FEE_SCHEDULE_RATES.regularFeePerSemester,
        ),
        supplementaryTier1Fee: toReq(
          suppTier1Fee,
          DEFAULT_FEE_SCHEDULE_RATES.supplementaryTier1Fee,
        ),
        supplementaryTier2Fee: toReq(
          suppTier2Fee,
          DEFAULT_FEE_SCHEDULE_RATES.supplementaryTier2Fee,
        ),
        supplementaryTier3PlusFee: toReq(
          suppTier3PlusFee,
          DEFAULT_FEE_SCHEDULE_RATES.supplementaryTier3PlusFee,
        ),
        supplementarySeminarFlatFee: toReq(
          suppSeminarFlatFee,
          DEFAULT_FEE_SCHEDULE_RATES.supplementarySeminarFlatFee,
        ),
        improvementFee: toOpt(improvementFee),
        lateFeeTiers: lateTiers,
        otherFees,
      });
      setFeeModalNotifId(null);
    } catch {
      // toast handled in context
    } finally {
      setSavingFee(false);
    }
  };

  const openDeleteDialog = async (n: ExamNotificationRecord) => {
    setDeleteTargetNotif(n);
    setDeletePreview(null);
    setDeleteConfirmText('');
    setDeleteReason('');
    setLoadingDeletePreview(true);
    try {
      const preview = await previewNotificationDelete(n.id);
      setDeletePreview(preview);
    } catch {
      setDeleteTargetNotif(null);
    } finally {
      setLoadingDeletePreview(false);
    }
  };

  const handleConfirmSoftDelete = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!deleteTargetNotif || !deletePreview) return;
    if (deletePreview.requiresTypedConfirmation) {
      const clean = deleteConfirmText.trim();
      const matches =
        clean.toLowerCase() === deletePreview.title.trim().toLowerCase() ||
        clean.toUpperCase() === 'DELETE';
      if (!matches) {
        showToast(`Type "${deletePreview.title}" or DELETE to confirm.`);
        return;
      }
      if (!deleteReason.trim()) {
        showToast('Enter a reason before deleting a notification with payments or acknowledgements.');
        return;
      }
    }
    setDeletingNotif(true);
    try {
      await softDeleteExamNotification(deleteTargetNotif.id, {
        confirmText: deleteConfirmText.trim(),
        reason: deleteReason.trim(),
      });
      if (selectedNotificationId === deleteTargetNotif.id) {
        onSelectNotification('');
      }
      setDeleteTargetNotif(null);
      setDeletePreview(null);
    } catch {
      // toast handled in context
    } finally {
      setDeletingNotif(false);
    }
  };

  const handleRestoreNotification = async (n: ExamNotificationRecord) => {
    setRestoringId(n.id);
    try {
      const restored = await restoreExamNotification(n.id);
      onSelectNotification(restored.id);
    } catch {
      // toast handled in context
    } finally {
      setRestoringId(null);
    }
  };

  const handleViewAttachment = (notifId: string) => {
    updateNotifQuery({ docId: notifId }, { push: true, highlightId: notifId });
  };

  const openBatchSemestersModal = () => {
    const drafts: Record<string, number> = {};
    for (const bp of batchSemesterProgress) {
      drafts[bp.id] = bp.currentSemester;
    }
    setModalBatchSemDrafts(drafts);
    setModalBatchReason('');
    setShowBatchSemestersModal(true);
  };

  const handleSaveModalBatchSemester = async (bpId: string) => {
    const existing = batchSemesterProgress.find((b) => b.id === bpId);
    if (!existing) return;
    const nextSem = modalBatchSemDrafts[bpId] ?? existing.currentSemester;
    setSavingModalBatchId(bpId);
    try {
      await updateBatchSemesterProgress(bpId, {
        currentSemester: nextSem,
        additionalSemesters: existing.additionalSemesters || [],
        confirmed: true,
        reason:
          modalBatchReason.trim() ||
          `Updated active semester for ${existing.batch} to ${nextSem === 0 ? 'Completed' : `Sem ${nextSem}`}`,
      });
    } finally {
      setSavingModalBatchId(null);
    }
  };

  const handleConfirmAllBatchesFromModal = async () => {
    setConfirmingAllBatches(true);
    try {
      await confirmAllBatchSemesters(
        modalBatchReason.trim() || 'Confirmed batch semesters from Notifications panel',
      );
    } finally {
      setConfirmingAllBatches(false);
    }
  };

  const handleStep4SaveBatchSemester = async (
    bpId: string,
    batchLabel: string,
    existingSem: number,
    additionalSemesters: number[] = [],
  ) => {
    const nextSem = step4BatchDrafts[bpId] ?? existingSem;
    setSavingStep4BatchId(bpId);
    try {
      await updateBatchSemesterProgress(bpId, {
        currentSemester: nextSem,
        additionalSemesters,
        confirmed: true,
        reason: `Adjusted during notification Step 4 review (${title.trim() || batchLabel})`,
      });
      const updatedPreview = await previewExamNotification({
        semestersByProgramme: { LLB: llbSems, BALLB: ballbSems, BBALLB: bballbSems },
        extraSupplementaryByProgramme: {
          LLB: extraLlbSems,
          BALLB: extraBallbSems,
          BBALLB: extraBballbSems,
        },
        lastChanceRules,
        sessionLabel: sessionLabel.trim(),
        examStartDate,
      });
      setPreviewData(updatedPreview);
    } catch {
      // toast handled in context
    } finally {
      setSavingStep4BatchId(null);
    }
  };

  const filteredCatalog = useMemo(() => {
    return paperCatalog.filter(
      (p) => catalogCourseFilter === 'ALL' || p.courseKey === catalogCourseFilter,
    );
  }, [catalogCourseFilter, paperCatalog]);

  const dateHints = pdfParseResult?.dateHints;

  return (
    <div className="flex flex-col gap-gutter-md">
      {/* Toolbar */}
      <div className="flex flex-wrap items-center justify-between gap-gutter-sm px-4 py-3 rounded-sm bg-light-surface-container-lowest border border-light-outline-variant">
        <div>
          <h2 className="font-title text-title-sm text-light-primary">
            University Exam Notifications &amp; Fee Schedules
          </h2>
          <p className="font-body text-body-sm text-light-on-surface-variant">
            Upload an official notification PDF to extract details and dual fee sets, review extracted evidence, and confirm auto-detected batches before opening.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-gutter-xs">
          <div className="inline-flex rounded-sm border border-light-outline-variant bg-light-surface-container-low p-0.5">
            <button
              type="button"
              onClick={() => handleSwitchListFilter('active')}
              className={`px-3 py-1.5 rounded-xs font-label text-label-md cursor-pointer ${
                listFilter === 'active'
                  ? 'bg-light-primary text-light-on-primary'
                  : 'text-light-on-surface-variant hover:text-light-on-surface'
              }`}
            >
              Active ({examNotifications.length})
            </button>
            <button
              type="button"
              onClick={() => handleSwitchListFilter('deleted')}
              className={`px-3 py-1.5 rounded-xs font-label text-label-md cursor-pointer ${
                listFilter === 'deleted'
                  ? 'bg-light-primary text-light-on-primary'
                  : 'text-light-on-surface-variant hover:text-light-on-surface'
              }`}
            >
              Deleted ({deletedExamNotifications.length})
            </button>
          </div>

          {listFilter !== 'active' && (
            <button
              type="button"
              onClick={() => resetRouteFilters('exams/notifications')}
              className="px-2.5 py-1.5 rounded-sm border border-light-outline-variant bg-white text-light-primary font-label text-label-sm hover:bg-light-surface-container-low cursor-pointer"
            >
              Reset filters
            </button>
          )}

          <button
            type="button"
            onClick={openBatchSemestersModal}
            className="inline-flex items-center gap-1.5 px-3 py-2 rounded-sm bg-light-surface-container-lowest border border-light-outline-variant text-light-primary font-label text-label-md hover:bg-light-surface-container-low cursor-pointer"
          >
            <span className="material-symbols-outlined text-[17px]" aria-hidden="true">
              event_upcoming
            </span>
            <span>Batch Semesters ({batchSemesterProgress.length})</span>
            {batchSemesterProgress.some((b) => !b.confirmed) && (
              <span className="px-1.5 py-0.5 rounded-xs bg-amber-100 text-amber-900 border border-amber-300 text-[11px] tabular-nums">
                {batchSemesterProgress.filter((b) => !b.confirmed).length} unconfirmed
              </span>
            )}
          </button>

          <button
            type="button"
            onClick={() => setShowCatalogManager((v) => !v)}
            className="inline-flex items-center gap-1.5 px-3 py-2 rounded-sm bg-light-surface-container-lowest border border-light-outline-variant text-light-primary font-label text-label-md hover:bg-light-surface-container-low cursor-pointer"
          >
            <span className="material-symbols-outlined text-[17px]" aria-hidden="true">
              menu_book
            </span>
            <span>
              {showCatalogManager
                ? 'Hide Subject Catalog'
                : `Subject Catalog (${paperCatalog.length})`}
            </span>
          </button>

          {canCreate && (
            <button
              type="button"
              onClick={openCreateForm}
              className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-sm bg-light-primary text-light-on-primary font-label text-label-md hover:bg-light-primary-container cursor-pointer"
            >
              <span className="material-symbols-outlined text-[17px]" aria-hidden="true">
                add
              </span>
              <span>New Exam Notification</span>
            </button>
          )}
        </div>
      </div>

      {/* Catalog Drawer */}
      {showCatalogManager && (
        <section className="p-4 rounded-sm bg-light-surface-container-lowest border border-light-outline-variant flex flex-col gap-gutter-md">
          <div className="flex flex-wrap items-center justify-between gap-gutter-sm pb-2 border-b border-light-outline-variant">
            <div>
              <h3 className="font-title text-title-sm text-light-primary">
                AKNU Subject Catalog &amp; Fee Rules
              </h3>
              <p className="font-body text-body-sm text-light-on-surface-variant">
                All papers count for examination fees. Seminar &amp; Clinical Legal Education in any supplementary semester triggers the flat ₹1,000 seminar rule for that semester.
              </p>
            </div>
            <div className="flex items-center gap-1.5">
              {(['ALL', 'BALLB', 'LLB'] as const).map((k) => (
                <button
                  key={k}
                  type="button"
                  onClick={() => setCatalogCourseFilter(k)}
                  className={`px-2.5 py-1 rounded-sm font-label text-label-md border cursor-pointer ${
                    catalogCourseFilter === k
                      ? 'bg-light-primary text-light-on-primary border-light-primary'
                      : 'bg-light-surface-container-lowest text-light-on-surface border-light-outline-variant'
                  }`}
                >
                  {k === 'ALL' ? 'All Programmes' : k === 'BALLB' ? 'B.A. LL.B.' : 'LL.B.'}
                </button>
              ))}
            </div>
          </div>

          <div className="p-3 rounded-sm bg-light-tertiary-container/25 border border-light-tertiary/40">
            <div className="font-label text-label-md text-light-on-surface mb-1">
              Catalog Notes &amp; Inconsistencies vs Legacy Memos ({CATALOG_INCONSISTENCIES.length})
            </div>
            <ul className="list-disc pl-5 space-y-1 font-body text-body-sm text-light-on-surface-variant">
              {CATALOG_INCONSISTENCIES.map((note, idx) => (
                <li key={idx}>{note}</li>
              ))}
            </ul>
          </div>

          <div className="max-h-80 overflow-auto border border-light-outline-variant rounded-sm">
            <table className="w-full text-left border-collapse">
              <thead className="bg-light-surface-container-low sticky top-0 border-b border-light-outline-variant">
                <tr className="font-label text-label-sm text-light-on-surface-variant uppercase">
                  <th className="px-3 py-2">Prog</th>
                  <th className="px-3 py-2">Sem</th>
                  <th className="px-3 py-2">Code</th>
                  <th className="px-3 py-2">Paper Name</th>
                  <th className="px-3 py-2">Type</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-light-outline-variant font-body text-body-sm">
                {filteredCatalog.map((p) => (
                  <tr key={p.id} className="hover:bg-light-surface-container-low/60">
                    <td className="px-3 py-2 font-label text-label-sm text-light-primary whitespace-nowrap">
                      {p.courseKey}
                    </td>
                    <td className="px-3 py-2 tabular-nums">Sem {p.semester}</td>
                    <td className="px-3 py-2 font-mono text-label-sm">{p.paperCode}</td>
                    <td className="px-3 py-2">
                      <div className="text-light-on-surface">{p.paperName}</div>
                      {p.officialLabel !== p.paperName && (
                        <div className="text-label-sm text-light-on-surface-variant">
                          Official label: {p.officialLabel}
                        </div>
                      )}
                    </td>
                    <td className="px-3 py-2 whitespace-nowrap">
                      <span
                        className={`px-2 py-0.5 rounded-xs border font-label text-label-sm ${
                          p.paperType === 'seminar_clinical'
                            ? 'bg-light-tertiary-container/50 text-light-on-tertiary-container border-light-tertiary/50'
                            : 'bg-light-surface-container-low text-light-on-surface border-light-outline-variant'
                        }`}
                      >
                        {p.paperType === 'seminar_clinical'
                          ? 'Seminar / Clinical (Flat Rule)'
                          : p.paperType === 'optional'
                            ? `Optional (${p.optionalGroup})`
                            : 'Theory'}
                      </span>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>
      )}

      {/* Deleted Notifications (30-Day Restore View) */}
      {listFilter === 'deleted' ? (
        loadingDeleted ? (
          <div className="p-8 rounded-sm bg-light-surface-container-lowest border border-light-outline-variant text-center font-body text-body-md text-light-on-surface-variant">
            Loading deleted notifications...
          </div>
        ) : deletedExamNotifications.length === 0 ? (
          <div className="p-8 rounded-sm bg-light-surface-container-lowest border border-light-outline-variant text-center flex flex-col items-center gap-2">
            <span className="material-symbols-outlined text-[32px] text-light-on-surface-variant" aria-hidden="true">
              delete_sweep
            </span>
            <h3 className="font-title text-title-sm text-light-on-surface">
              No Deleted Exam Notifications
            </h3>
            <p className="font-body text-body-md text-light-on-surface-variant max-w-lg">
              Soft-deleted exam notifications remain here for 30 days so administrators can inspect deletion reasons or restore them if needed.
            </p>
          </div>
        ) : (
          <div className="grid grid-cols-1 gap-gutter-md">
            {deletedExamNotifications.map((n) => {
              const daysLeft = daysLeftInRestoreWindow(n.deletedAt);
              const expired = daysLeft <= 0;
              return (
                <article
                  key={n.id}
                  className="p-4 rounded-sm bg-light-surface-container-lowest border border-red-200 flex flex-col lg:flex-row lg:items-center lg:justify-between gap-3"
                >
                  <div className="flex flex-col gap-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="px-2 py-0.5 rounded-xs border border-red-300 bg-red-50 text-red-800 font-label text-label-sm uppercase">
                        Deleted
                      </span>
                      <span
                        className={`px-2 py-0.5 rounded-xs border font-label text-label-sm tabular-nums ${
                          expired
                            ? 'border-slate-300 bg-slate-100 text-slate-700'
                            : 'border-amber-300 bg-amber-50 text-amber-900'
                        }`}
                      >
                        {expired
                          ? '30-day restore window expired'
                          : `${daysLeft} day${daysLeft === 1 ? '' : 's'} left to restore`}
                      </span>
                      {n.reference && (
                        <span className="px-2 py-0.5 rounded-xs bg-light-primary text-light-on-primary font-mono text-label-sm">
                          {n.reference}
                        </span>
                      )}
                    </div>
                    <h3 className="font-title text-title-md text-light-primary">{n.title}</h3>
                    <div className="flex flex-wrap gap-x-4 gap-y-1 font-body text-body-sm text-light-on-surface-variant">
                      <span>
                        Deleted by <strong>{n.deletedBy || 'admin'}</strong> on{' '}
                        {n.deletedAt ? new Date(n.deletedAt).toLocaleString('en-IN') : '—'}
                      </span>
                      {n.deleteReason && (
                        <span>
                          Reason: <strong>{n.deleteReason}</strong>
                        </span>
                      )}
                    </div>
                  </div>
                  <div className="flex items-center gap-2 shrink-0">
                    {canDelete && (
                      <button
                        type="button"
                        disabled={expired || restoringId === n.id}
                        onClick={() => void handleRestoreNotification(n)}
                        className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-sm bg-emerald-700 text-white font-label text-label-md cursor-pointer disabled:opacity-50"
                      >
                        <span className="material-symbols-outlined text-[16px]" aria-hidden="true">
                          restore_from_trash
                        </span>
                        <span>{restoringId === n.id ? 'Restoring...' : 'Restore'}</span>
                      </button>
                    )}
                  </div>
                </article>
              );
            })}
          </div>
        )
      ) : examNotifications.length === 0 ? (
        <div className="p-8 rounded-sm bg-light-surface-container-lowest border border-light-outline-variant text-center flex flex-col items-center gap-2">
          <span className="material-symbols-outlined text-[32px] text-light-primary" aria-hidden="true">
            campaign
          </span>
          <h3 className="font-title text-title-sm text-light-on-surface">
            No Examination Notifications Yet
          </h3>
          <p className="font-body text-body-md text-light-on-surface-variant max-w-lg">
            Upload an official notification PDF or enter details manually, verify the extracted fields and auto-detected batch counts, and set dates and dual fee schedules.
          </p>
          {canCreate && (
            <button
              type="button"
              onClick={openCreateForm}
              className="mt-2 inline-flex items-center gap-1.5 px-4 py-2 rounded-sm bg-light-primary text-light-on-primary font-label text-label-md cursor-pointer"
            >
              <span className="material-symbols-outlined text-[17px]" aria-hidden="true">
                add
              </span>
              <span>Create First Notification</span>
            </button>
          )}
        </div>
      ) : (
        <div className="grid grid-cols-1 gap-gutter-md">
          {examNotifications.map((n) => {
            const isSelected = n.id === selectedNotificationId;
            const fs = n.feeSchedule;
            const ufs = n.universityFeeSchedule;
            const bballbSems = n.semestersByProgramme.BBALLB || [];
            const extraBballb = n.extraSupplementaryByProgramme.BBALLB || [];
            const statusStyle =
              n.status === 'open'
                ? 'bg-emerald-50 text-emerald-800 border-emerald-300'
                : n.status === 'closed'
                  ? 'bg-slate-100 text-slate-700 border-slate-300'
                  : 'bg-light-tertiary-container/40 text-light-on-tertiary-container border-light-tertiary/50';

            const missingOpt = findMissingNotificationOptionalTargets(
              n.semestersByProgramme,
              n.optionalPapersByTarget,
              paperCatalog,
            );
            const requiredOpt = getRequiredOptionalTargetsForNotification(
              n.semestersByProgramme,
              {},
              paperCatalog,
            ).filter((t) => t.hasRegularSemester);
            const optMap = n.optionalPapersByTarget || {};

            return (
              <article
                key={n.id}
                data-nav-row-id={n.id}
                className={`p-4 rounded-sm bg-light-surface-container-lowest border transition-colors ${
                  isSelected
                    ? 'border-light-primary ring-1 ring-light-primary/20'
                    : 'border-light-outline-variant'
                }`}
              >
                <div className="flex flex-col lg:flex-row lg:items-start lg:justify-between gap-gutter-sm">
                  <div className="flex flex-col gap-1.5">
                    <div className="flex flex-wrap items-center gap-2">
                      <span
                        className={`px-2 py-0.5 rounded-xs border font-label text-label-sm uppercase ${statusStyle}`}
                      >
                        {n.status}
                      </span>
                      {n.reference && (
                        <span className="px-2 py-0.5 rounded-xs bg-light-primary text-light-on-primary font-mono text-label-sm">
                          {n.reference}
                        </span>
                      )}
                      {n.sessionLabel && (
                        <span className="px-2 py-0.5 rounded-xs bg-light-surface-container-low border border-light-outline-variant font-label text-label-sm text-light-on-surface-variant">
                          {n.sessionLabel}
                        </span>
                      )}
                      {n.lastChanceRules && n.lastChanceRules.length > 0 && (
                        <span className="px-2 py-0.5 rounded-xs bg-amber-100 text-amber-900 border border-amber-300 font-label text-label-sm">
                          Last-Chance Rules ({n.lastChanceRules.length})
                        </span>
                      )}
                      {missingOpt.length > 0 && (
                        <span className="px-2 py-0.5 rounded-xs bg-amber-100 text-amber-950 border border-amber-400 font-label text-label-sm">
                          Optional Paper Unset ({missingOpt.length})
                        </span>
                      )}
                      {(!n.applyFrom || !n.paymentWindow?.isConfigured) && (
                        <span className="px-2 py-0.5 rounded-xs bg-amber-100 text-amber-950 border border-amber-400 font-label text-label-sm">
                          Set Apply From to enable payment matching
                        </span>
                      )}
                    </div>

                    <h3 className="font-title text-title-md text-light-primary">{n.title}</h3>

                    <div className="flex flex-wrap gap-x-5 gap-y-1 font-body text-body-sm text-light-on-surface-variant">
                      <span>
                        <strong>Covered Semesters (Regular &amp; Supp):</strong>{' '}
                        B.A. LL.B. [{n.semestersByProgramme.BALLB.join(', ') || 'None'}]
                        {bballbSems.length > 0 ? ` · BBA.LL.B. [${bballbSems.join(', ')}]` : ''} ·
                        LL.B. [{n.semestersByProgramme.LLB.join(', ') || 'None'}]
                      </span>
                      {(n.extraSupplementaryByProgramme.BALLB.length > 0 ||
                        extraBballb.length > 0 ||
                        n.extraSupplementaryByProgramme.LLB.length > 0) && (
                        <span>
                          <strong>Extra Supp-Only Semesters:</strong>{' '}
                          B.A. LL.B. [{n.extraSupplementaryByProgramme.BALLB.join(', ') || '—'}]
                          {extraBballb.length > 0 ? ` · BBA.LL.B. [${extraBballb.join(', ')}]` : ''} ·
                          LL.B. [{n.extraSupplementaryByProgramme.LLB.join(', ') || '—'}]
                        </span>
                      )}
                    </div>

                    {requiredOpt.length > 0 && (
                      <div className="flex flex-wrap items-center gap-1.5 font-body text-body-sm">
                        <span className="font-label text-label-sm text-light-on-surface-variant">
                          Session Optional Papers:
                        </span>
                        {requiredOpt.map((t) => {
                          const chosenCode =
                            optMap[t.targetKey] || optMap[`${t.courseKey}:${t.semester}`] || '';
                          const chosenOpt = t.options.find(
                            (o) => o.paperCode.toUpperCase() === chosenCode.toUpperCase(),
                          );
                          return (
                            <span
                              key={t.targetKey}
                              className={`px-2 py-0.5 rounded-xs border font-label text-label-sm ${
                                chosenOpt
                                  ? 'bg-light-surface-container-low border-light-outline-variant text-light-primary'
                                  : 'bg-amber-50 border-amber-300 text-amber-900'
                              }`}
                            >
                              {t.programmeKey} S{t.semester}:{' '}
                              {chosenOpt
                                ? `${chosenOpt.paperCode} — ${chosenOpt.paperName}`
                                : 'Not selected'}
                            </span>
                          );
                        })}
                      </div>
                    )}

                    <div className="flex flex-wrap gap-x-5 gap-y-1 font-body text-body-sm text-light-on-surface-variant tabular-nums">
                      <span
                        className={
                          n.paymentWindow?.isConfigured
                            ? 'text-emerald-800 font-medium'
                            : 'text-amber-900 font-semibold'
                        }
                      >
                        Payment Window:{' '}
                        {n.paymentWindow?.isConfigured
                          ? `${n.paymentWindow.applyFrom} → ${n.paymentWindow.endDate}`
                          : 'Set Apply From to enable payment matching'}
                      </span>
                      <span>Start: {n.startDate || '—'}</span>
                      <span>No Fine Until: {n.lastDateNoFine || '—'}</span>
                      <span>With Fine Until: {n.lastDateWithFine || '—'}</span>
                      <span>Exam Start: {n.examStartDate || '—'}</span>
                    </div>
                    {(!n.applyFrom || !n.paymentWindow?.isConfigured) && (
                      <div
                        role="alert"
                        className="mt-1 px-3 py-1.5 rounded-xs bg-amber-50 border border-amber-400 font-body text-body-sm text-amber-950 flex items-center justify-between gap-2"
                      >
                        <span>
                          <strong>Action required:</strong> Set Apply From to enable payment matching. Receipts are not counted automatically until Apply From is saved.
                        </span>
                        {canEdit && (
                          <button
                            type="button"
                            onClick={() => openEditForm(n)}
                            className="px-2 py-0.5 rounded-xs bg-amber-200 hover:bg-amber-300 text-amber-950 border border-amber-400 font-label text-label-sm shrink-0 cursor-pointer"
                          >
                            Set Apply From
                          </button>
                        )}
                      </div>
                    )}
                  </div>

                  <div className="flex flex-wrap items-center gap-gutter-xs shrink-0">
                    <button
                      type="button"
                      onClick={() => onOpenCandidates(n.id)}
                      className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-sm bg-light-primary text-light-on-primary font-label text-label-md hover:bg-light-primary-container cursor-pointer"
                    >
                      <span className="material-symbols-outlined text-[16px]" aria-hidden="true">
                        groups
                      </span>
                      <span>View Candidates</span>
                    </button>

                    {canEdit && (
                      <>
                        {requiredOpt.length > 0 && (
                          <button
                            type="button"
                            onClick={() => openOptionalPapersModal(n)}
                            className={`inline-flex items-center gap-1 px-2.5 py-1.5 rounded-sm border font-label text-label-md cursor-pointer ${
                              missingOpt.length > 0
                                ? 'bg-amber-100 text-amber-950 border-amber-400'
                                : 'bg-light-surface-container-lowest text-light-primary border-light-outline-variant'
                            }`}
                          >
                            <span
                              className="material-symbols-outlined text-[16px]"
                              aria-hidden="true"
                            >
                              menu_book
                            </span>
                            <span>Optional Papers</span>
                          </button>
                        )}
                        <button
                          type="button"
                          onClick={() => openFeeModal(n)}
                          className="inline-flex items-center gap-1 px-3 py-1.5 rounded-sm bg-light-tertiary-container text-light-on-tertiary-container font-label text-label-md cursor-pointer"
                        >
                          <span className="material-symbols-outlined text-[16px]" aria-hidden="true">
                            payments
                          </span>
                          <span>Fee Schedule</span>
                        </button>
                        <button
                          type="button"
                          onClick={() => openEditForm(n)}
                          className="px-2.5 py-1.5 rounded-sm bg-light-surface-container-lowest border border-light-outline-variant text-light-primary font-label text-label-md cursor-pointer"
                        >
                          Edit
                        </button>
                        {n.status !== 'open' && (
                          <button
                            type="button"
                            disabled={missingOpt.length > 0}
                            title={
                              missingOpt.length > 0
                                ? 'Set all required Optional Papers before opening this notification'
                                : 'Open notification'
                            }
                            onClick={() => void updateExamNotificationStatus(n.id, 'open')}
                            className="px-2.5 py-1.5 rounded-sm bg-emerald-700 text-white font-label text-label-md cursor-pointer disabled:opacity-50"
                          >
                            Open
                          </button>
                        )}
                        {n.status === 'open' && (
                          <button
                            type="button"
                            onClick={() => void updateExamNotificationStatus(n.id, 'closed')}
                            className="px-2.5 py-1.5 rounded-sm bg-slate-700 text-white font-label text-label-md cursor-pointer"
                          >
                            Close
                          </button>
                        )}
                      </>
                    )}

                    {n.hasFileCopy && (
                      <button
                        type="button"
                        onClick={() => handleViewAttachment(n.id)}
                        className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-sm bg-light-surface-container-lowest border border-light-outline-variant text-light-primary font-label text-label-md cursor-pointer"
                      >
                        <span className="material-symbols-outlined text-[16px]" aria-hidden="true">
                          description
                        </span>
                        <span>Attachment</span>
                      </button>
                    )}

                    {canDelete && (
                      <button
                        type="button"
                        onClick={() => void openDeleteDialog(n)}
                        className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-sm border border-red-300 bg-red-50 text-red-800 font-label text-label-md hover:bg-red-100 cursor-pointer"
                      >
                        <span className="material-symbols-outlined text-[16px]" aria-hidden="true">
                          delete
                        </span>
                        <span>Delete</span>
                      </button>
                    )}
                  </div>
                </div>

                {/* Dual Fee Summary Strip */}
                <div className="mt-3 pt-3 border-t border-light-outline-variant flex flex-wrap items-center gap-x-6 gap-y-1 font-body text-body-sm tabular-nums">
                  <span className="text-light-on-surface-variant">
                    <strong>College Regular / Sem:</strong>{' '}
                    {formatInr(
                      fs?.regularFeePerSemester ?? DEFAULT_FEE_SCHEDULE_RATES.regularFeePerSemester,
                    )}
                  </span>
                  <span className="text-light-on-surface-variant">
                    <strong>College Supp / Sem:</strong> 1p{' '}
                    {formatInr(fs?.supplementaryTier1Fee ?? 500)} · 2p{' '}
                    {formatInr(fs?.supplementaryTier2Fee ?? 750)} · 3+p{' '}
                    {formatInr(fs?.supplementaryTier3PlusFee ?? 1000)} · Seminar{' '}
                    {formatInr(fs?.supplementarySeminarFlatFee ?? 1000)}
                  </span>
                  {ufs && (ufs.regularFee !== null || ufs.backlogPerPaperFee !== null) && (
                    <span className="text-light-on-surface-variant">
                      <strong>AKNU DD Rates:</strong> Reg {formatInr(ufs.regularFee)} · Backlog{' '}
                      {formatInr(ufs.backlogPerPaperFee)}/paper (max {formatInr(ufs.backlogMaxFee)})
                      {ufs.registrationFee ? ` · Regn ${formatInr(ufs.registrationFee)}` : ''}
                    </span>
                  )}
                </div>
              </article>
            );
          })}
        </div>
      )}

      {/* Create / Edit Notification 4-Step Wizard Modal */}
      {formOpen && (
        <div
          role="dialog"
          aria-modal="true"
          className="fixed inset-0 z-50 bg-black/50 flex items-center justify-center p-4"
        >
          <div className="w-full max-w-4xl max-h-[92vh] overflow-y-auto rounded-sm bg-light-surface-container-lowest border border-light-outline-variant p-5 flex flex-col gap-4">
            <div className="flex items-center justify-between border-b border-light-outline-variant pb-3">
              <div>
                <h3 className="font-title text-title-md text-light-primary">
                  {editingId ? 'Edit Exam Notification' : 'Create Exam Notification'} · Step{' '}
                  {wizardStep} of 4
                </h3>
                <p className="font-body text-body-sm text-light-on-surface-variant">
                  {wizardStep === 1
                    ? 'Upload notification PDF to extract details automatically (or enter manually). Enter dates manually.'
                    : wizardStep === 2
                      ? 'Side-by-side review of extracted fields, source evidence snippets, and dual fee schedules.'
                      : wizardStep === 3
                        ? 'Select the conducting optional paper for each covered semester (applies automatically to all Regular candidates in that semester).'
                        : 'Final confirmation step: review auto-detected batches, regular/arrear counts, and warnings.'}
                </p>
              </div>
              <button
                type="button"
                onClick={() => setFormOpen(false)}
                className="text-light-on-surface-variant hover:text-light-on-surface cursor-pointer"
              >
                <span className="material-symbols-outlined">close</span>
              </button>
            </div>

            {/* Step 1: Details & PDF Upload */}
            {wizardStep === 1 && (
              <div className="flex flex-col gap-4">
                {/* Notification File Upload + Auto-Extraction */}
                <div className="p-3.5 rounded-sm bg-light-surface-container-low border border-light-outline-variant flex flex-col gap-2">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div>
                      <div className="font-label text-label-md text-light-primary">
                        Upload Official University Notification (PDF / Image, max 12 MB)
                      </div>
                      <div className="font-body text-body-sm text-light-on-surface-variant">
                        {parsingPdf
                          ? 'Extracting text and parsing notification structure...'
                          : attachedFile
                            ? `Selected: ${attachedFile.fileName}`
                            : editingId && !clearAttachment
                              ? 'Keep existing attached file (if any) or upload a replacement'
                              : 'Automatically detects Reference, Title, Session, Programmes, Semesters, University Fees & Last-Chance Rules. Dates remain blank for manual confirmation.'}
                      </div>
                    </div>
                    <div className="flex items-center gap-2">
                      <input
                        type="file"
                        accept=".pdf,.png,.jpg,.jpeg,.webp"
                        disabled={parsingPdf}
                        onChange={(e) => void handleFilePick(e)}
                        className="text-body-sm"
                      />
                      {editingId && (
                        <button
                          type="button"
                          onClick={() => {
                            setAttachedFile(null);
                            setClearAttachment(true);
                            setPdfParseResult(null);
                          }}
                          className="px-2 py-1 rounded-xs border border-light-outline-variant font-label text-label-sm cursor-pointer"
                        >
                          Clear File
                        </button>
                      )}
                    </div>
                  </div>

                  {pdfParseResult?.duplicateWarning?.exists && (
                    <div
                      role="alert"
                      className="p-2.5 rounded-xs bg-amber-50 border border-amber-400 font-body text-body-sm text-amber-950"
                    >
                      <strong>Duplicate document SHA-256 detected:</strong> This file matches{' '}
                      <strong>
                        {pdfParseResult.duplicateWarning.notificationTitle || 'an existing record'}
                      </strong>{' '}
                      {pdfParseResult.duplicateWarning.uploadedAt
                        ? `(uploaded ${new Date(pdfParseResult.duplicateWarning.uploadedAt).toLocaleDateString('en-IN')})`
                        : ''}
                      . Verify you are not creating a duplicate notification.
                    </div>
                  )}
                </div>

                <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                  <label className="flex flex-col gap-1 md:col-span-2">
                    <span className="font-label text-label-md text-light-on-surface">
                      Notification Title *
                    </span>
                    <input
                      type="text"
                      required
                      value={title}
                      onChange={(e) => setTitle(e.target.value)}
                      placeholder="e.g. AKNU Law III & V Semester Examinations Dec 2026"
                      className="px-3 py-2 rounded-sm border border-light-outline-variant bg-white font-body text-body-md"
                    />
                  </label>

                  <label className="flex flex-col gap-1">
                    <span className="font-label text-label-md text-light-on-surface">
                      Notification Reference No.
                    </span>
                    <input
                      type="text"
                      value={reference}
                      onChange={(e) => setReference(e.target.value)}
                      placeholder="e.g. No.ANUR./UG Prof. Courses/Notification/..."
                      className="px-3 py-2 rounded-sm border border-light-outline-variant bg-white font-body text-body-md"
                    />
                  </label>

                  <label className="flex flex-col gap-1">
                    <span className="font-label text-label-md text-light-on-surface">
                      Session Label
                    </span>
                    <input
                      type="text"
                      value={sessionLabel}
                      onChange={(e) => setSessionLabel(e.target.value)}
                      placeholder="e.g. Dec 2026"
                      className="px-3 py-2 rounded-sm border border-light-outline-variant bg-white font-body text-body-md"
                    />
                  </label>
                </div>

                {/* Covered Semesters (Regular & Supplementary Together) */}
                <div className="p-3 rounded-sm bg-light-surface-container-low border border-light-outline-variant flex flex-col gap-2.5">
                  <div>
                    <div className="font-label text-label-md text-light-primary">
                      Semesters Covered (Regular + Supplementary)
                    </div>
                    <p className="font-body text-body-sm text-light-on-surface-variant">
                      Active students auto-detected at these semesters become Regular candidates; uncleared papers in these semesters appear as Supplementary arrears.
                    </p>
                  </div>
                  <div className="flex flex-col gap-2">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className="w-32 font-label text-label-sm text-light-on-surface-variant">
                        B.A. LL.B. (5Y):
                      </span>
                      {BALLB_SEMS.map((s) => (
                        <button
                          key={`cov-ballb-${s}`}
                          type="button"
                          onClick={() => toggleSem(setBallbSems, s)}
                          className={`px-2.5 py-1 rounded-xs border font-label text-label-sm cursor-pointer ${
                            ballbSems.includes(s)
                              ? 'bg-light-primary text-light-on-primary border-light-primary'
                              : 'bg-white text-light-on-surface border-light-outline-variant'
                          }`}
                        >
                          S{s}
                        </button>
                      ))}
                    </div>
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className="w-32 font-label text-label-sm text-light-on-surface-variant">
                        BBA.LL.B. (5Y):
                      </span>
                      {BALLB_SEMS.map((s) => (
                        <button
                          key={`cov-bballb-${s}`}
                          type="button"
                          onClick={() => toggleSem(setBballbSems, s)}
                          className={`px-2.5 py-1 rounded-xs border font-label text-label-sm cursor-pointer ${
                            bballbSems.includes(s)
                              ? 'bg-light-primary text-light-on-primary border-light-primary'
                              : 'bg-white text-light-on-surface border-light-outline-variant'
                          }`}
                        >
                          S{s}
                        </button>
                      ))}
                    </div>
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className="w-32 font-label text-label-sm text-light-on-surface-variant">
                        LL.B. (3Y):
                      </span>
                      {LLB_SEMS.map((s) => (
                        <button
                          key={`cov-llb-${s}`}
                          type="button"
                          onClick={() => toggleSem(setLlbSems, s)}
                          className={`px-2.5 py-1 rounded-xs border font-label text-label-sm cursor-pointer ${
                            llbSems.includes(s)
                              ? 'bg-light-primary text-light-on-primary border-light-primary'
                              : 'bg-white text-light-on-surface border-light-outline-variant'
                          }`}
                        >
                          S{s}
                        </button>
                      ))}
                    </div>
                  </div>

                  {/* Optional Extra Supplementary-Only Semesters */}
                  <div className="pt-2 border-t border-light-outline-variant/60">
                    <button
                      type="button"
                      onClick={() => setShowExtraSupp((v) => !v)}
                      className="font-label text-label-sm text-light-primary underline cursor-pointer"
                    >
                      {showExtraSupp
                        ? 'Hide Extra Supplementary-Only Semesters'
                        : '+ Add Extra Supplementary-Only Semesters (for special backlog circulars)'}
                    </button>

                    {showExtraSupp && (
                      <div className="mt-2 flex flex-col gap-2">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <span className="w-32 font-label text-label-sm text-light-on-surface-variant">
                            B.A. LL.B. Supp:
                          </span>
                          {BALLB_SEMS.map((s) => (
                            <button
                              key={`extra-ballb-${s}`}
                              type="button"
                              onClick={() => toggleSem(setExtraBallbSems, s)}
                              className={`px-2.5 py-1 rounded-xs border font-label text-label-sm cursor-pointer ${
                                extraBallbSems.includes(s)
                                  ? 'bg-light-tertiary-container text-light-on-tertiary-container border-light-tertiary'
                                  : 'bg-white text-light-on-surface border-light-outline-variant'
                              }`}
                            >
                              S{s}
                            </button>
                          ))}
                        </div>
                        <div className="flex flex-wrap items-center gap-1.5">
                          <span className="w-32 font-label text-label-sm text-light-on-surface-variant">
                            BBA.LL.B. Supp:
                          </span>
                          {BALLB_SEMS.map((s) => (
                            <button
                              key={`extra-bballb-${s}`}
                              type="button"
                              onClick={() => toggleSem(setExtraBballbSems, s)}
                              className={`px-2.5 py-1 rounded-xs border font-label text-label-sm cursor-pointer ${
                                extraBballbSems.includes(s)
                                  ? 'bg-light-tertiary-container text-light-on-tertiary-container border-light-tertiary'
                                  : 'bg-white text-light-on-surface border-light-outline-variant'
                              }`}
                            >
                              S{s}
                            </button>
                          ))}
                        </div>
                        <div className="flex flex-wrap items-center gap-1.5">
                          <span className="w-32 font-label text-label-sm text-light-on-surface-variant">
                            LL.B. Supp:
                          </span>
                          {LLB_SEMS.map((s) => (
                            <button
                              key={`extra-llb-${s}`}
                              type="button"
                              onClick={() => toggleSem(setExtraLlbSems, s)}
                              className={`px-2.5 py-1 rounded-xs border font-label text-label-sm cursor-pointer ${
                                extraLlbSems.includes(s)
                                  ? 'bg-light-tertiary-container text-light-on-tertiary-container border-light-tertiary'
                                  : 'bg-white text-light-on-surface border-light-outline-variant'
                              }`}
                            >
                              S{s}
                            </button>
                          ))}
                        </div>
                      </div>
                    )}
                  </div>
                </div>

                {/* Dates (NEVER auto-filled; PDF dates appear strictly as hints) */}
                <div className="flex flex-col gap-2">
                  {dateHints &&
                    (dateHints.notificationDateHint ||
                      dateHints.lastDateNoFineHint ||
                      dateHints.ddDateHint ||
                      dateHints.examStartDateHint ||
                      dateHints.fineDateHints.length > 0) && (
                      <div className="px-3 py-2 rounded-xs bg-amber-50 border border-amber-300 font-body text-body-sm text-amber-950">
                        <strong>Date Hints Detected from PDF (not auto-filled — enter manually below):</strong>{' '}
                        {[
                          dateHints.notificationDateHint && `Notice: ${dateHints.notificationDateHint}`,
                          dateHints.lastDateNoFineHint && `No Fine: ${dateHints.lastDateNoFineHint}`,
                          dateHints.ddDateHint && `DD Due: ${dateHints.ddDateHint}`,
                          dateHints.specialMessengerHint && `Messenger: ${dateHints.specialMessengerHint}`,
                          dateHints.fineDateHints.length > 0 &&
                            `Fines: ${dateHints.fineDateHints
                              .map((f) => `₹${f.amount}: ${f.dateHint || 'see notice'}`)
                              .join(', ')}`,
                          dateHints.examStartDateHint && `Exam Start: ${dateHints.examStartDateHint}`,
                        ]
                          .filter(Boolean)
                          .join(' · ')}
                      </div>
                    )}

                  <div className="grid grid-cols-2 md:grid-cols-5 gap-3">
                    <label className="flex flex-col gap-1">
                      <span className="font-label text-label-sm text-light-on-surface-variant">
                        Apply From (Payment Window)
                      </span>
                      <input
                        type="date"
                        value={applyFrom}
                        onChange={(e) => setApplyFrom(e.target.value)}
                        className={`px-2.5 py-1.5 rounded-sm border bg-white font-body text-body-sm ${
                          !applyFrom.trim()
                            ? 'border-amber-500 ring-1 ring-amber-300'
                            : 'border-light-outline-variant'
                        }`}
                      />
                      {!applyFrom.trim() ? (
                        <span className="text-[11px] font-body font-medium text-amber-900">
                          Set Apply From to enable payment matching — without it, receipts are not auto-matched.
                        </span>
                      ) : (
                        <span className="text-[11px] font-body text-light-on-surface-variant">
                          Receipts earlier than this stay Historical
                        </span>
                      )}
                    </label>
                    <label className="flex flex-col gap-1">
                      <span className="font-label text-label-sm text-light-on-surface-variant">
                        Start Date
                      </span>
                      <input
                        type="date"
                        value={startDate}
                        onChange={(e) => setStartDate(e.target.value)}
                        className="px-2.5 py-1.5 rounded-sm border border-light-outline-variant bg-white font-body text-body-sm"
                      />
                      {dateHints?.notificationDateHint && (
                        <span className="text-[11px] font-body text-light-on-surface-variant">
                          PDF Notice Date hint: {dateHints.notificationDateHint}
                        </span>
                      )}
                    </label>
                    <label className="flex flex-col gap-1">
                      <span className="font-label text-label-sm text-light-on-surface-variant">
                        Last Date (No Fine)
                      </span>
                      <input
                        type="date"
                        value={lastDateNoFine}
                        onChange={(e) => setLastDateNoFine(e.target.value)}
                        className="px-2.5 py-1.5 rounded-sm border border-light-outline-variant bg-white font-body text-body-sm"
                      />
                      {dateHints?.lastDateNoFineHint && (
                        <span className="text-[11px] font-body text-light-on-surface-variant">
                          PDF hint: {dateHints.lastDateNoFineHint}
                        </span>
                      )}
                    </label>
                    <label className="flex flex-col gap-1">
                      <span className="font-label text-label-sm text-light-on-surface-variant">
                        Last Date (With Fine)
                      </span>
                      <input
                        type="date"
                        value={lastDateWithFine}
                        onChange={(e) => setLastDateWithFine(e.target.value)}
                        className="px-2.5 py-1.5 rounded-sm border border-light-outline-variant bg-white font-body text-body-sm"
                      />
                      {dateHints && dateHints.fineDateHints.length > 0 && (
                        <span className="text-[11px] font-body text-light-on-surface-variant">
                          PDF hints:{' '}
                          {dateHints.fineDateHints
                            .map((f) => `${f.dateHint || '—'} (₹${f.amount})`)
                            .join(', ')}
                        </span>
                      )}
                    </label>
                    <label className="flex flex-col gap-1">
                      <span className="font-label text-label-sm text-light-on-surface-variant">
                        Exam Start Date
                      </span>
                      <input
                        type="date"
                        value={examStartDate}
                        onChange={(e) => setExamStartDate(e.target.value)}
                        className="px-2.5 py-1.5 rounded-sm border border-light-outline-variant bg-white font-body text-body-sm"
                      />
                      {dateHints?.examStartDateHint && (
                        <span className="text-[11px] font-body text-light-on-surface-variant">
                          PDF hint: {dateHints.examStartDateHint}
                        </span>
                      )}
                    </label>
                  </div>
                </div>

                <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                  <label className="flex flex-col gap-1">
                    <span className="font-label text-label-sm text-light-on-surface-variant">
                      Max Arrear Years After Batch Start (0 = no limit)
                    </span>
                    <input
                      type="number"
                      min={0}
                      max={20}
                      value={maxArrearYears}
                      onChange={(e) => setMaxArrearYears(Math.max(0, Number(e.target.value) || 0))}
                      className="px-3 py-1.5 rounded-sm border border-light-outline-variant bg-white font-body text-body-sm"
                    />
                  </label>
                  <label className="flex flex-col gap-1">
                    <span className="font-label text-label-sm text-light-on-surface-variant">
                      Max Arrear Attempts per Paper (0 = no limit)
                    </span>
                    <input
                      type="number"
                      min={0}
                      max={20}
                      value={maxArrearAttempts}
                      onChange={(e) =>
                        setMaxArrearAttempts(Math.max(0, Number(e.target.value) || 0))
                      }
                      className="px-3 py-1.5 rounded-sm border border-light-outline-variant bg-white font-body text-body-sm"
                    />
                  </label>
                </div>

                <div className="flex items-center justify-end gap-2 pt-2 border-t border-light-outline-variant">
                  {editingId && canDelete && (
                    <button
                      type="button"
                      onClick={() => {
                        const target = examNotifications.find((item) => item.id === editingId);
                        if (target) {
                          setFormOpen(false);
                          void openDeleteDialog(target);
                        }
                      }}
                      className="mr-auto px-3 py-2 rounded-sm border border-red-300 bg-red-50 text-red-800 font-label text-label-md cursor-pointer"
                    >
                      Delete Notification
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={() => setFormOpen(false)}
                    className="px-4 py-2 rounded-sm border border-light-outline-variant font-label text-label-md cursor-pointer"
                  >
                    Cancel
                  </button>
                  <button
                    type="button"
                    disabled={parsingPdf}
                    onClick={handleGoToStep2}
                    className="px-4 py-2 rounded-sm bg-light-primary text-light-on-primary font-label text-label-md cursor-pointer disabled:opacity-60"
                  >
                    Next: Review Extracted Fields &amp; Fees →
                  </button>
                </div>
              </div>
            )}

            {/* Step 2: Side-by-Side Review of Extracted Evidence & Dual Fee Sets */}
            {wizardStep === 2 && (
              <div className="flex flex-col gap-4">
                {pdfParseResult && (
                  <div className="border border-light-outline-variant rounded-sm overflow-hidden">
                    <div className="px-3 py-2 bg-light-surface-container-low border-b border-light-outline-variant flex flex-wrap items-center justify-between gap-2">
                      <span className="font-label text-label-md text-light-primary">
                        Extracted Fields Side-by-Side Review ({pdfParseResult.fileName})
                      </span>
                      <span className="font-label text-label-sm text-light-on-surface-variant">
                        {pdfParseResult.usedOcr ? 'OCR fallback used' : 'PDF text layer'} ·{' '}
                        {pdfParseResult.pageCount} page(s)
                        {pdfParseResult.usedLlm ? ' · Local AI verified' : ''}
                      </span>
                    </div>
                    <table className="w-full text-left border-collapse">
                      <thead className="bg-light-surface-container-low/60 border-b border-light-outline-variant font-label text-label-sm text-light-on-surface-variant uppercase">
                        <tr>
                          <th className="px-3 py-2 w-40">Field</th>
                          <th className="px-3 py-2">Extracted Value</th>
                          <th className="px-3 py-2">Source Evidence Snippet</th>
                          <th className="px-3 py-2 w-28">Status</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-light-outline-variant font-body text-body-sm">
                        {[
                          {
                            label: 'Reference No.',
                            val: reference || '—',
                            snippet: pdfParseResult.fields.reference.snippet,
                            uncertain: pdfParseResult.fields.reference.uncertain,
                          },
                          {
                            label: 'Title',
                            val: title || '—',
                            snippet: pdfParseResult.fields.title.snippet,
                            uncertain: pdfParseResult.fields.title.uncertain,
                          },
                          {
                            label: 'Session Label',
                            val: sessionLabel || '—',
                            snippet: pdfParseResult.fields.sessionLabel.snippet,
                            uncertain: pdfParseResult.fields.sessionLabel.uncertain,
                          },
                          {
                            label: 'Programmes',
                            val: [
                              ballbSems.length > 0 && 'BALLB',
                              bballbSems.length > 0 && 'BBALLB',
                              llbSems.length > 0 && 'LLB',
                            ]
                              .filter(Boolean)
                              .join(', ') || '—',
                            snippet: pdfParseResult.fields.programmes.snippet,
                            uncertain: pdfParseResult.fields.programmes.uncertain,
                          },
                          {
                            label: 'Semesters',
                            val: `BALLB [${ballbSems.join(', ') || '—'}] · BBALLB [${bballbSems.join(', ') || '—'}] · LLB [${llbSems.join(', ') || '—'}]`,
                            snippet: pdfParseResult.fields.semesters.snippet,
                            uncertain: pdfParseResult.fields.semesters.uncertain,
                          },
                          {
                            label: 'University Fees',
                            val: `Reg ${formatInr(univFeeSchedule.regularFee)} · Backlog ${formatInr(univFeeSchedule.backlogPerPaperFee)}/p (max ${formatInr(univFeeSchedule.backlogMaxFee)}) · Regn ${formatInr(univFeeSchedule.registrationFee)}`,
                            snippet: pdfParseResult.fields.universityFeeSchedule.snippet,
                            uncertain: pdfParseResult.fields.universityFeeSchedule.uncertain,
                          },
                          {
                            label: 'Last-Chance Rules',
                            val:
                              lastChanceRules.length > 0
                                ? lastChanceRules
                                    .map((r) => `${r.year} ${r.programme}`)
                                    .join(', ')
                                : 'None',
                            snippet: pdfParseResult.fields.lastChanceRules.snippet,
                            uncertain: pdfParseResult.fields.lastChanceRules.uncertain,
                          },
                        ].map((row) => (
                          <tr key={row.label} className="align-top">
                            <td className="px-3 py-2 font-label text-label-sm text-light-primary">
                              {row.label}
                            </td>
                            <td className="px-3 py-2 text-light-on-surface">{row.val}</td>
                            <td className="px-3 py-2 font-mono text-[11px] text-light-on-surface-variant whitespace-pre-wrap">
                              {row.snippet || '—'}
                            </td>
                            <td className="px-3 py-2">
                              <span
                                className={`px-2 py-0.5 rounded-xs border font-label text-label-sm ${
                                  row.uncertain
                                    ? 'bg-amber-100 text-amber-900 border-amber-300'
                                    : 'bg-emerald-50 text-emerald-800 border-emerald-300'
                                }`}
                              >
                                {row.uncertain ? 'Uncertain' : 'Detected'}
                              </span>
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}

                {/* Dual Fee Set 1: University Fee Structure */}
                <div className="p-3.5 rounded-sm bg-light-surface-container-low border border-light-outline-variant flex flex-col gap-3">
                  <div>
                    <div className="font-label text-label-md text-light-primary">
                      University Circular Fee Structure (AKNU DD / Remittance Schedule)
                    </div>
                    <p className="font-body text-body-sm text-light-on-surface-variant">
                      Stored alongside the RGIL college fee schedule for university DD reconciliation. University fine tiers keep &ldquo;Charge to student&rdquo; OFF by default.
                    </p>
                  </div>
                  <div className="grid grid-cols-2 md:grid-cols-4 gap-2">
                    <label className="flex flex-col gap-1">
                      <span className="font-label text-label-sm text-light-on-surface-variant">
                        Univ. Regular Fee (₹)
                      </span>
                      <input
                        type="number"
                        min={0}
                        value={univFeeSchedule.regularFee ?? ''}
                        onChange={(e) =>
                          setUnivFeeSchedule((prev) => ({
                            ...prev,
                            regularFee: e.target.value === '' ? null : Number(e.target.value),
                          }))
                        }
                        placeholder="e.g. 750"
                        className="px-2 py-1.5 rounded-xs border border-light-outline-variant bg-white font-body text-body-sm"
                      />
                    </label>
                    <label className="flex flex-col gap-1">
                      <span className="font-label text-label-sm text-light-on-surface-variant">
                        Backlog / Paper (₹)
                      </span>
                      <input
                        type="number"
                        min={0}
                        value={univFeeSchedule.backlogPerPaperFee ?? ''}
                        onChange={(e) =>
                          setUnivFeeSchedule((prev) => ({
                            ...prev,
                            backlogPerPaperFee: e.target.value === '' ? null : Number(e.target.value),
                          }))
                        }
                        placeholder="e.g. 250"
                        className="px-2 py-1.5 rounded-xs border border-light-outline-variant bg-white font-body text-body-sm"
                      />
                    </label>
                    <label className="flex flex-col gap-1">
                      <span className="font-label text-label-sm text-light-on-surface-variant">
                        Backlog Max Fee (₹)
                      </span>
                      <input
                        type="number"
                        min={0}
                        value={univFeeSchedule.backlogMaxFee ?? ''}
                        onChange={(e) =>
                          setUnivFeeSchedule((prev) => ({
                            ...prev,
                            backlogMaxFee: e.target.value === '' ? null : Number(e.target.value),
                          }))
                        }
                        placeholder="e.g. 750"
                        className="px-2 py-1.5 rounded-xs border border-light-outline-variant bg-white font-body text-body-sm"
                      />
                    </label>
                    <label className="flex flex-col gap-1">
                      <span className="font-label text-label-sm text-light-on-surface-variant">
                        App. Registration Fee (₹)
                      </span>
                      <input
                        type="number"
                        min={0}
                        value={univFeeSchedule.registrationFee ?? ''}
                        onChange={(e) =>
                          setUnivFeeSchedule((prev) => ({
                            ...prev,
                            registrationFee: e.target.value === '' ? null : Number(e.target.value),
                          }))
                        }
                        placeholder="e.g. 55"
                        className="px-2 py-1.5 rounded-xs border border-light-outline-variant bg-white font-body text-body-sm"
                      />
                    </label>
                  </div>

                  {/* University Fine Tiers */}
                  <div className="flex flex-col gap-1.5">
                    <div className="flex items-center justify-between">
                      <span className="font-label text-label-sm text-light-on-surface-variant">
                        University Fine Tiers ({univFeeSchedule.fineTiers.length})
                      </span>
                      <button
                        type="button"
                        onClick={() =>
                          setUnivFeeSchedule((prev) => ({
                            ...prev,
                            fineTiers: [
                              ...prev.fineTiers,
                              {
                                label: `Fine ₹0`,
                                amount: 0,
                                dateHint: '',
                                deadlineRule: '',
                                chargeToStudent: false,
                              },
                            ],
                          }))
                        }
                        className="px-2 py-0.5 rounded-xs border border-light-outline-variant bg-white font-label text-label-sm cursor-pointer"
                      >
                        + Add Fine Tier
                      </button>
                    </div>
                    {univFeeSchedule.fineTiers.map((tier, idx) => (
                      <div
                        key={idx}
                        className="grid grid-cols-1 md:grid-cols-12 gap-2 items-center bg-white p-2 rounded-xs border border-light-outline-variant"
                      >
                        <input
                          type="number"
                          min={0}
                          value={tier.amount}
                          onChange={(e) =>
                            setUnivFeeSchedule((prev) => ({
                              ...prev,
                              fineTiers: prev.fineTiers.map((t, i) =>
                                i === idx ? { ...t, amount: Number(e.target.value) || 0 } : t,
                              ),
                            }))
                          }
                          placeholder="Amount ₹"
                          className="md:col-span-2 px-2 py-1 rounded-xs border border-light-outline-variant text-body-sm"
                        />
                        <input
                          type="text"
                          value={tier.dateHint}
                          onChange={(e) =>
                            setUnivFeeSchedule((prev) => ({
                              ...prev,
                              fineTiers: prev.fineTiers.map((t, i) =>
                                i === idx ? { ...t, dateHint: e.target.value } : t,
                              ),
                            }))
                          }
                          placeholder="Date hint / deadline rule"
                          className="md:col-span-5 px-2 py-1 rounded-xs border border-light-outline-variant text-body-sm"
                        />
                        <label className="md:col-span-4 flex items-center gap-1.5 font-label text-label-sm text-light-on-surface cursor-pointer">
                          <input
                            type="checkbox"
                            checked={tier.chargeToStudent}
                            onChange={(e) =>
                              setUnivFeeSchedule((prev) => ({
                                ...prev,
                                fineTiers: prev.fineTiers.map((t, i) =>
                                  i === idx ? { ...t, chargeToStudent: e.target.checked } : t,
                                ),
                              }))
                            }
                          />
                          <span>Charge to student</span>
                        </label>
                        <button
                          type="button"
                          onClick={() =>
                            setUnivFeeSchedule((prev) => ({
                              ...prev,
                              fineTiers: prev.fineTiers.filter((_, i) => i !== idx),
                            }))
                          }
                          className="md:col-span-1 text-red-700 font-label text-label-md cursor-pointer"
                        >
                          ×
                        </button>
                      </div>
                    ))}
                  </div>
                </div>

                {/* Dual Fee Set 2: RGIL College Fee Structure */}
                {!editingId && (
                  <div className="p-3.5 rounded-sm bg-light-surface-container-low border border-light-outline-variant flex flex-col gap-2">
                    <div className="font-label text-label-md text-light-primary">
                      College Fee Rates (Used for Student Fee Due Ledger)
                    </div>
                    <div className="grid grid-cols-2 md:grid-cols-5 gap-2">
                      <label className="flex flex-col gap-1">
                        <span className="font-label text-label-sm text-light-on-surface-variant">
                          Regular / Sem (₹)
                        </span>
                        <input
                          type="number"
                          min={0}
                          value={wizRegularFee}
                          onChange={(e) => setWizRegularFee(e.target.value)}
                          className="px-2 py-1.5 rounded-xs border border-light-outline-variant bg-white font-body text-body-sm"
                        />
                      </label>
                      <label className="flex flex-col gap-1">
                        <span className="font-label text-label-sm text-light-on-surface-variant">
                          Supp 1 Paper (₹)
                        </span>
                        <input
                          type="number"
                          min={0}
                          value={wizTier1}
                          onChange={(e) => setWizTier1(e.target.value)}
                          className="px-2 py-1.5 rounded-xs border border-light-outline-variant bg-white font-body text-body-sm"
                        />
                      </label>
                      <label className="flex flex-col gap-1">
                        <span className="font-label text-label-sm text-light-on-surface-variant">
                          Supp 2 Papers (₹)
                        </span>
                        <input
                          type="number"
                          min={0}
                          value={wizTier2}
                          onChange={(e) => setWizTier2(e.target.value)}
                          className="px-2 py-1.5 rounded-xs border border-light-outline-variant bg-white font-body text-body-sm"
                        />
                      </label>
                      <label className="flex flex-col gap-1">
                        <span className="font-label text-label-sm text-light-on-surface-variant">
                          Supp 3+ Papers (₹)
                        </span>
                        <input
                          type="number"
                          min={0}
                          value={wizTier3Plus}
                          onChange={(e) => setWizTier3Plus(e.target.value)}
                          className="px-2 py-1.5 rounded-xs border border-light-outline-variant bg-white font-body text-body-sm"
                        />
                      </label>
                      <label className="flex flex-col gap-1">
                        <span className="font-label text-label-sm text-light-on-surface-variant">
                          Seminar Flat (₹)
                        </span>
                        <input
                          type="number"
                          min={0}
                          value={wizSeminarFlat}
                          onChange={(e) => setWizSeminarFlat(e.target.value)}
                          className="px-2 py-1.5 rounded-xs border border-light-outline-variant bg-white font-body text-body-sm"
                        />
                      </label>
                    </div>
                  </div>
                )}

                {/* Last-Chance Rules Editor */}
                <div className="p-3.5 rounded-sm bg-light-surface-container-low border border-light-outline-variant flex flex-col gap-2">
                  <div className="flex items-center justify-between">
                    <span className="font-label text-label-md text-light-primary">
                      Last-Chance Batch Alerts ({lastChanceRules.length})
                    </span>
                    <button
                      type="button"
                      onClick={() =>
                        setLastChanceRules((prev) => [
                          ...prev,
                          { year: 2022, programme: 'LLB', note: 'CBCS Final Chance' },
                        ])
                      }
                      className="px-2.5 py-1 rounded-xs bg-white border border-light-outline-variant font-label text-label-sm cursor-pointer"
                    >
                      + Add Last-Chance Rule
                    </button>
                  </div>
                  {lastChanceRules.length === 0 ? (
                    <p className="font-body text-body-sm text-light-on-surface-variant">
                      No last-chance batch rules configured.
                    </p>
                  ) : (
                    <div className="flex flex-col gap-1.5">
                      {lastChanceRules.map((rule, idx) => (
                        <div key={idx} className="grid grid-cols-1 md:grid-cols-12 gap-2 items-center">
                          <input
                            type="number"
                            min={2010}
                            max={2099}
                            value={rule.year}
                            onChange={(e) =>
                              setLastChanceRules((prev) =>
                                prev.map((r, i) =>
                                  i === idx ? { ...r, year: Number(e.target.value) || 2020 } : r,
                                ),
                              )
                            }
                            className="md:col-span-2 px-2 py-1 rounded-xs border border-light-outline-variant bg-white text-body-sm"
                          />
                          <select
                            value={rule.programme}
                            onChange={(e) =>
                              setLastChanceRules((prev) =>
                                prev.map((r, i) =>
                                  i === idx
                                    ? {
                                        ...r,
                                        programme: e.target.value as NotificationProgrammeKey,
                                      }
                                    : r,
                                ),
                              )
                            }
                            className="md:col-span-3 px-2 py-1 rounded-xs border border-light-outline-variant bg-white text-body-sm"
                          >
                            <option value="LLB">LL.B. (3Y)</option>
                            <option value="BALLB">B.A. LL.B. (5Y)</option>
                            <option value="BBALLB">BBA.LL.B. (5Y)</option>
                          </select>
                          <input
                            type="text"
                            value={rule.note}
                            onChange={(e) =>
                              setLastChanceRules((prev) =>
                                prev.map((r, i) =>
                                  i === idx ? { ...r, note: e.target.value } : r,
                                ),
                              )
                            }
                            placeholder="Note displayed on matching students"
                            className="md:col-span-6 px-2 py-1 rounded-xs border border-light-outline-variant bg-white text-body-sm"
                          />
                          <button
                            type="button"
                            onClick={() =>
                              setLastChanceRules((prev) => prev.filter((_, i) => i !== idx))
                            }
                            className="md:col-span-1 text-red-700 font-label text-label-md cursor-pointer"
                          >
                            ×
                          </button>
                        </div>
                      ))}
                    </div>
                  )}
                </div>

                <div className="flex flex-wrap items-center justify-between gap-2 pt-2 border-t border-light-outline-variant">
                  <button
                    type="button"
                    onClick={() => setWizardStep(1)}
                    className="px-4 py-2 rounded-sm border border-light-outline-variant font-label text-label-md cursor-pointer"
                  >
                    ← Back to Details
                  </button>
                  <button
                    type="button"
                    onClick={handleGoToOptionalStep}
                    className="px-4 py-2 rounded-sm bg-light-primary text-light-on-primary font-label text-label-md cursor-pointer"
                  >
                    Next: Optional Papers →
                  </button>
                </div>
              </div>
            )}

            {/* Step 3: Session Optional Papers Setup (Before Candidate/Batch Confirmation) */}
            {wizardStep === 3 && (
              <div className="flex flex-col gap-4">
                {requiredOptionalTargets.length === 0 ? (
                  <div className="p-4 rounded-sm bg-emerald-50 border border-emerald-300 font-body text-body-md text-emerald-950">
                    No optional-group semesters selected for Regular candidates (B.A. LL.B. /
                    BBA.LL.B. Sem 9–10 or LL.B. Sem 5–6). You can proceed directly to batch and
                    candidate confirmation.
                  </div>
                ) : (
                  <>
                    <div className="p-3 rounded-sm bg-light-surface-container-low border border-light-outline-variant font-body text-body-sm text-light-on-surface-variant">
                      Select which optional paper is conducted this session for each semester below.
                      Your selection applies automatically to every Regular student in that
                      semester (you can still set individual student exceptions later from the
                      Candidates tab). Supplementary students continue to use the optional paper
                      recorded in their original result/attempt.
                    </div>

                    <div className="flex flex-col gap-3">
                      {requiredOptionalTargets.map((target) => {
                        const selectedCode =
                          optionalPapersByTarget[target.targetKey] ||
                          optionalPapersByTarget[`${target.courseKey}:${target.semester}`] ||
                          '';
                        const prefillSrc = prefillSourceByTarget[target.targetKey];
                        return (
                          <div
                            key={target.targetKey}
                            className="p-3.5 rounded-sm bg-white border border-light-outline-variant flex flex-col gap-2"
                          >
                            <div className="flex flex-wrap items-center justify-between gap-2">
                              <div>
                                <div className="font-title text-title-sm text-light-primary">
                                  {target.programmeLabel} — Semester {target.semester}
                                </div>
                                <div className="font-label text-label-sm text-light-on-surface-variant">
                                  Group: {target.optionalGroup}
                                </div>
                              </div>
                              {prefillSrc && (
                                <span className="px-2 py-0.5 rounded-xs bg-amber-100 text-amber-900 border border-amber-300 font-label text-label-sm">
                                  Prefilled from {prefillSrc.title} — please confirm
                                </span>
                              )}
                            </div>

                            <div className="grid grid-cols-1 md:grid-cols-2 gap-2 pt-1">
                              {target.options.map((opt) => {
                                const checked =
                                  selectedCode.toUpperCase() === opt.paperCode.toUpperCase();
                                return (
                                  <label
                                    key={opt.paperCode}
                                    className={`p-2.5 rounded-sm border flex items-start gap-2 cursor-pointer ${
                                      checked
                                        ? 'bg-light-primary text-light-on-primary border-light-primary'
                                        : 'bg-light-surface-container-low text-light-on-surface border-light-outline-variant'
                                    }`}
                                  >
                                    <input
                                      type="radio"
                                      name={`wiz-opt-${target.targetKey}`}
                                      checked={checked}
                                      onChange={() =>
                                        setOptionalPapersByTarget((prev) => ({
                                          ...prev,
                                          [target.targetKey]: opt.paperCode,
                                        }))
                                      }
                                      className="mt-1"
                                    />
                                    <div>
                                      <div className="font-mono text-label-sm">{opt.paperCode}</div>
                                      <div className="font-body text-body-sm font-medium">
                                        {opt.paperName}
                                      </div>
                                    </div>
                                  </label>
                                );
                              })}
                            </div>
                          </div>
                        );
                      })}
                    </div>

                    <label className="p-3 rounded-sm bg-light-surface-container-low border border-light-outline-variant flex items-center gap-2 font-label text-label-md text-light-primary cursor-pointer">
                      <input
                        type="checkbox"
                        checked={confirmOptionalPapers}
                        onChange={(e) => setConfirmOptionalPapers(e.target.checked)}
                      />
                      <span>
                        I confirm the session optional papers selected above apply to all Regular
                        students in those semesters.
                      </span>
                    </label>
                  </>
                )}

                <div className="flex flex-wrap items-center justify-between gap-2 pt-2 border-t border-light-outline-variant">
                  <button
                    type="button"
                    onClick={() => setWizardStep(2)}
                    className="px-4 py-2 rounded-sm border border-light-outline-variant font-label text-label-md cursor-pointer"
                  >
                    ← Back to Review &amp; Fees
                  </button>
                  <button
                    type="button"
                    disabled={
                      loadingPreview ||
                      missingWizardOptionalTargets.length > 0 ||
                      (requiredOptionalTargets.length > 0 && !confirmOptionalPapers)
                    }
                    onClick={() => void handlePreviewStep()}
                    className="px-4 py-2 rounded-sm bg-light-primary text-light-on-primary font-label text-label-md cursor-pointer disabled:opacity-50"
                  >
                    {loadingPreview
                      ? 'Detecting Student Semesters...'
                      : 'Next: Confirm Batches & Candidates →'}
                  </button>
                </div>
              </div>
            )}

            {/* Step 4: Final Confirmation Step (Auto-Detected Semesters & Warnings) */}
            {wizardStep === 4 && (
              <div className="flex flex-col gap-4">
                {previewData && (
                  <>
                    <div className="grid grid-cols-3 gap-3">
                      <div className="p-3 rounded-sm bg-light-surface-container-low border border-light-outline-variant">
                        <div className="font-label text-label-sm text-light-on-surface-variant uppercase">
                          Regular Registrations
                        </div>
                        <div className="font-title text-title-lg text-light-primary tabular-nums">
                          {previewData.totalRegularRegistrations}
                        </div>
                      </div>
                      <div className="p-3 rounded-sm bg-light-surface-container-low border border-light-outline-variant">
                        <div className="font-label text-label-sm text-light-on-surface-variant uppercase">
                          Supplementary Candidates
                        </div>
                        <div className="font-title text-title-lg text-light-primary tabular-nums">
                          {previewData.totalArrearCandidates}
                        </div>
                      </div>
                      <div className="p-3 rounded-sm bg-light-surface-container-low border border-light-outline-variant">
                        <div className="font-label text-label-sm text-light-on-surface-variant uppercase">
                          Warnings / Outliers
                        </div>
                        <div className="font-title text-title-lg text-light-primary tabular-nums">
                          {previewData.warningsCount ?? 0}
                        </div>
                      </div>
                    </div>

                    {/* Required Single Confirmation Table */}
                    <div className="border border-light-outline-variant rounded-sm overflow-hidden">
                      <table className="w-full text-left border-collapse">
                        <thead className="bg-light-surface-container-low border-b border-light-outline-variant font-label text-label-sm text-light-on-surface-variant uppercase">
                          <tr>
                            <th className="px-3 py-2">Programme</th>
                            <th className="px-3 py-2">Semester</th>
                            <th className="px-3 py-2">Batches Detected</th>
                            <th className="px-3 py-2 text-right">Regular Candidates</th>
                            <th className="px-3 py-2 text-right">Arrear Candidates</th>
                            <th className="px-3 py-2">Warnings</th>
                          </tr>
                        </thead>
                        <tbody className="divide-y divide-light-outline-variant font-body text-body-sm">
                          {previewData.targets.map((t) => (
                            <tr key={`${t.courseKey}-${t.semester}`} className="align-top">
                              <td className="px-3 py-2 font-label text-label-sm text-light-primary">
                                {t.programme}
                                {t.isExtraSupplementary && (
                                  <span className="ml-1.5 px-1.5 py-0.5 rounded-xs bg-light-tertiary-container text-light-on-tertiary-container text-[11px]">
                                    Supp Only
                                  </span>
                                )}
                              </td>
                              <td className="px-3 py-2 tabular-nums">Sem {t.semester}</td>
                              <td className="px-3 py-2">
                                {t.matchedBatches.length > 0 ? t.matchedBatches.join(', ') : '—'}
                              </td>
                              <td className="px-3 py-2 text-right tabular-nums font-label">
                                {t.regularCount}
                              </td>
                              <td className="px-3 py-2 text-right tabular-nums font-label">
                                {t.arrearCount}
                              </td>
                              <td className="px-3 py-2">
                                {t.warnings && t.warnings.length > 0 ? (
                                  <ul className="list-disc pl-4 space-y-0.5 text-amber-900 text-body-sm">
                                    {t.warnings.map((w, i) => (
                                      <li key={i}>{w}</li>
                                    ))}
                                  </ul>
                                ) : (
                                  <span className="text-emerald-800 font-label text-label-sm">
                                    OK
                                  </span>
                                )}
                              </td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>

                    {/* Auto-Detected Batch Details (Outliers, No-Results, Conflicts, Last-Chance) */}
                    {previewData.detectedBatches && previewData.detectedBatches.length > 0 && (
                      <div className="border border-light-outline-variant rounded-sm overflow-hidden">
                        <div className="px-3 py-2 bg-light-surface-container-low border-b border-light-outline-variant font-label text-label-md text-light-primary">
                          Auto-Detected Active Batches ({previewData.detectedBatches.length})
                        </div>
                        <div className="divide-y divide-light-outline-variant">
                          {previewData.detectedBatches.map((b) => {
                            const isOpen = expandedBatchIds.has(b.id);
                            const hasDetails =
                              b.outliers.length > 0 ||
                              b.noResultsStudents.length > 0 ||
                              b.warnings.length > 0;
                            const bp = batchSemesterProgress.find(
                              (row) => row.courseKey === b.courseKey && row.batch === b.batch,
                            );
                            const currentSem = bp
                              ? bp.currentSemester
                              : (b.configuredSemester ?? b.majoritySemester);
                            const maxSem = b.courseKey === 'BALLB' ? 10 : 6;
                            const draftSem = bp ? (step4BatchDrafts[bp.id] ?? currentSem) : currentSem;
                            const coveredRegSems =
                              b.notificationProgrammeKey === 'BBALLB'
                                ? bballbSems
                                : b.courseKey === 'BALLB'
                                  ? ballbSems
                                  : llbSems;
                            const isOutsideNotif =
                              currentSem > 0 &&
                              coveredRegSems.length > 0 &&
                              !coveredRegSems.includes(currentSem);
                            return (
                              <div key={b.id} className="px-3 py-2.5">
                                <div className="flex flex-wrap items-center justify-between gap-2">
                                  <div className="flex flex-wrap items-center gap-2">
                                    <span className="font-label text-label-md text-light-primary">
                                      {b.programme} · Batch {b.batch}
                                    </span>
                                    <span
                                      className={`px-2 py-0.5 rounded-xs border font-label text-label-sm tabular-nums ${
                                        isOutsideNotif
                                          ? 'bg-amber-50 text-amber-950 border-amber-300'
                                          : 'bg-light-surface-container-low border-light-outline-variant text-light-primary'
                                      }`}
                                    >
                                      {currentSem === 0
                                        ? 'Current: Completed'
                                        : `Current: Sem ${currentSem}`}
                                    </span>
                                    {currentSem !== b.majoritySemester && (
                                      <span className="px-2 py-0.5 rounded-xs bg-slate-100 text-slate-700 border border-slate-300 font-label text-label-sm tabular-nums">
                                        {b.majoritySemester === 0
                                          ? 'Results suggest: Completed'
                                          : `Results suggest: Sem ${b.majoritySemester}`}
                                      </span>
                                    )}
                                    <span className="px-2 py-0.5 rounded-xs bg-white text-light-on-surface-variant border border-light-outline-variant font-label text-label-sm tabular-nums">
                                      Reg: {b.regularCandidateCount} · Supp: {b.arrearCandidateCount}
                                    </span>
                                    {b.isLastChance && (
                                      <span className="px-2 py-0.5 rounded-xs bg-amber-100 text-amber-900 border border-amber-300 font-label text-label-sm">
                                        Last chance
                                      </span>
                                    )}
                                    {b.outliers.length > 0 && (
                                      <span className="px-2 py-0.5 rounded-xs bg-amber-50 text-amber-900 border border-amber-300 font-label text-label-sm tabular-nums">
                                        {b.outliers.length} outlier(s)
                                      </span>
                                    )}
                                    {b.noResultsStudents.length > 0 && (
                                      <span className="px-2 py-0.5 rounded-xs bg-slate-100 text-slate-800 border border-slate-300 font-label text-label-sm tabular-nums">
                                        {b.noResultsStudents.length} no results
                                      </span>
                                    )}
                                  </div>
                                  <div className="flex flex-wrap items-center gap-2">
                                    {canEdit && bp && (
                                      <div className="inline-flex items-center gap-1.5">
                                        <select
                                          aria-label={`Active semester for ${b.programme} ${b.batch}`}
                                          value={draftSem}
                                          onChange={(e) => {
                                            const val = Number(e.target.value);
                                            setStep4BatchDrafts((prev) => ({
                                              ...prev,
                                              [bp.id]: val,
                                            }));
                                          }}
                                          disabled={savingStep4BatchId === bp.id}
                                          className="px-2 py-1 rounded-xs border border-light-outline-variant bg-white font-body text-body-sm text-light-on-surface"
                                        >
                                          <option value={0}>Completed (0)</option>
                                          {Array.from({ length: maxSem }, (_, idx) => idx + 1).map(
                                            (semNum) => (
                                              <option key={semNum} value={semNum}>
                                                Sem {semNum}
                                              </option>
                                            ),
                                          )}
                                        </select>
                                        <button
                                          type="button"
                                          disabled={
                                            savingStep4BatchId === bp.id ||
                                            (draftSem === currentSem && bp.confirmed)
                                          }
                                          onClick={() =>
                                            void handleStep4SaveBatchSemester(
                                              bp.id,
                                              b.batch,
                                              currentSem,
                                              bp.additionalSemesters || [],
                                            )
                                          }
                                          className="px-2.5 py-1 rounded-xs bg-light-primary text-light-on-primary font-label text-label-sm cursor-pointer disabled:opacity-50"
                                        >
                                          {savingStep4BatchId === bp.id
                                            ? 'Saving...'
                                            : draftSem === currentSem && !bp.confirmed
                                              ? 'Confirm'
                                              : 'Update Sem'}
                                        </button>
                                      </div>
                                    )}
                                    {hasDetails && (
                                      <button
                                        type="button"
                                        onClick={() =>
                                          setExpandedBatchIds((prev) => {
                                            const next = new Set(prev);
                                            if (next.has(b.id)) next.delete(b.id);
                                            else next.add(b.id);
                                            return next;
                                          })
                                        }
                                        className="font-label text-label-sm text-light-primary underline cursor-pointer"
                                      >
                                        {isOpen ? 'Hide details' : 'Show details'}
                                      </button>
                                    )}
                                  </div>
                                </div>
                                {isOutsideNotif && (
                                  <div className="mt-1.5 px-2.5 py-1.5 rounded-xs bg-amber-50 border border-amber-200 font-body text-body-sm text-amber-950">
                                    Currently set to Sem {currentSem} (not in notification Regular semesters [{coveredRegSems.join(', ')}]). If prior semester results are pending, change this batch to its current running semester above.
                                  </div>
                                )}
                                {isOpen && (
                                  <div className="mt-2 pl-2 border-l-2 border-light-outline-variant flex flex-col gap-1 font-body text-body-sm text-light-on-surface-variant">
                                    {b.lastChanceNote && (
                                      <div className="text-amber-900">
                                        <strong>Last-Chance Notice:</strong> {b.lastChanceNote}
                                      </div>
                                    )}
                                    {b.outliers.length > 0 && (
                                      <div>
                                        <strong>Outliers:</strong>{' '}
                                        {b.outliers
                                          .slice(0, 8)
                                          .map(
                                            (o) =>
                                              `${o.regNo} ${o.fullName} (${o.detectedSemester === 0 ? 'Completed' : `Sem ${o.detectedSemester}`})`,
                                          )
                                          .join('; ')}
                                        {b.outliers.length > 8
                                          ? ` +${b.outliers.length - 8} more`
                                          : ''}
                                      </div>
                                    )}
                                    {b.noResultsStudents.length > 0 && (
                                      <div>
                                        <strong>No Stored Results Yet:</strong>{' '}
                                        {b.noResultsStudents
                                          .slice(0, 8)
                                          .map((s) => `${s.regNo} ${s.fullName}`)
                                          .join('; ')}
                                        {b.noResultsStudents.length > 8
                                          ? ` +${b.noResultsStudents.length - 8} more`
                                          : ''}
                                      </div>
                                    )}
                                  </div>
                                )}
                              </div>
                            );
                          })}
                        </div>
                      </div>
                    )}
                  </>
                )}

                <div className="flex flex-wrap items-center justify-between gap-2 pt-2 border-t border-light-outline-variant">
                  <button
                    type="button"
                    onClick={() => setWizardStep(3)}
                    className="px-4 py-2 rounded-sm border border-light-outline-variant font-label text-label-md cursor-pointer"
                  >
                    ← Back to Optional Papers
                  </button>
                  <div className="flex items-center gap-2">
                    {editingId ? (
                      <button
                        type="button"
                        disabled={savingForm || missingWizardOptionalTargets.length > 0}
                        onClick={() => void handleSaveForm()}
                        className="px-4 py-2 rounded-sm bg-light-primary text-light-on-primary font-label text-label-md cursor-pointer disabled:opacity-60"
                      >
                        {savingForm ? 'Saving...' : 'Save Notification Changes'}
                      </button>
                    ) : (
                      <>
                        <button
                          type="button"
                          disabled={savingForm || missingWizardOptionalTargets.length > 0}
                          onClick={() => void handleSaveForm('draft')}
                          className="px-4 py-2 rounded-sm border border-light-outline-variant bg-white text-light-primary font-label text-label-md cursor-pointer disabled:opacity-60"
                        >
                          Confirm &amp; Save as Draft
                        </button>
                        <button
                          type="button"
                          disabled={savingForm || missingWizardOptionalTargets.length > 0}
                          onClick={() => void handleSaveForm('open')}
                          className="px-4 py-2 rounded-sm bg-emerald-700 text-white font-label text-label-md cursor-pointer disabled:opacity-60"
                        >
                          {savingForm ? 'Opening...' : 'Confirm & Open Notification'}
                        </button>
                      </>
                    )}
                  </div>
                </div>
              </div>
            )}
          </div>
        </div>
      )}

      {/* Soft Delete Confirmation Modal */}
      {deleteTargetNotif && (
        <div
          role="dialog"
          aria-modal="true"
          className="fixed inset-0 z-50 bg-black/50 flex items-center justify-center p-4"
        >
          <form
            onSubmit={handleConfirmSoftDelete}
            className="w-full max-w-lg rounded-sm bg-light-surface-container-lowest border border-red-300 p-5 flex flex-col gap-4"
          >
            <div className="flex items-center justify-between border-b border-light-outline-variant pb-3">
              <div>
                <h3 className="font-title text-title-md text-red-800">
                  Soft-Delete Exam Notification?
                </h3>
                <p className="font-body text-body-sm text-light-on-surface-variant">
                  {deleteTargetNotif.title} (recoverable for 30 days from Deleted tab)
                </p>
              </div>
              <button
                type="button"
                onClick={() => setDeleteTargetNotif(null)}
                className="cursor-pointer"
              >
                <span className="material-symbols-outlined">close</span>
              </button>
            </div>

            {loadingDeletePreview || !deletePreview ? (
              <div className="py-4 text-center font-body text-body-md text-light-on-surface-variant">
                Checking linked records...
              </div>
            ) : (
              <>
                <div className="grid grid-cols-2 sm:grid-cols-3 gap-2">
                  {[
                    { label: 'Registrations', count: deletePreview.registrationsCount },
                    { label: 'Matched Payments', count: deletePreview.matchedPaymentsCount },
                    {
                      label: 'Issued Acknowledgements',
                      count: deletePreview.issuedAcknowledgementsCount,
                    },
                    { label: 'Timetables', count: deletePreview.timetablesCount },
                    { label: 'Source Documents', count: deletePreview.sourceDocumentsCount },
                  ].map((item) => (
                    <div
                      key={item.label}
                      className="p-2.5 rounded-xs bg-light-surface-container-low border border-light-outline-variant"
                    >
                      <div className="font-label text-label-sm text-light-on-surface-variant">
                        {item.label}
                      </div>
                      <div className="font-title text-title-md text-light-primary tabular-nums">
                        {item.count}
                      </div>
                    </div>
                  ))}
                </div>

                {deletePreview.requiresTypedConfirmation && (
                  <div className="p-3 rounded-xs bg-red-50 border border-red-300 font-body text-body-sm text-red-950">
                    This notification has{' '}
                    <strong>{deletePreview.matchedPaymentsCount} matched payment(s)</strong> and{' '}
                    <strong>
                      {deletePreview.issuedAcknowledgementsCount} issued acknowledgement(s)
                    </strong>
                    . Deleting will void those acknowledgements and unlink matched payments back to
                    Unmatched receipts (no fee receipts are deleted).
                  </div>
                )}

                {deletePreview.requiresTypedConfirmation && (
                  <label className="flex flex-col gap-1">
                    <span className="font-label text-label-md text-light-on-surface">
                      Type <strong>DELETE</strong> or exact title{' '}
                      <span className="font-mono text-label-sm">({deletePreview.title})</span> *
                    </span>
                    <input
                      type="text"
                      required
                      value={deleteConfirmText}
                      onChange={(e) => setDeleteConfirmText(e.target.value)}
                      placeholder="DELETE"
                      className="px-3 py-2 rounded-sm border border-red-300 bg-white font-body text-body-md"
                    />
                  </label>
                )}

                <label className="flex flex-col gap-1">
                  <span className="font-label text-label-md text-light-on-surface">
                    Reason {deletePreview.requiresReason ? '*' : '(optional)'}
                  </span>
                  <input
                    type="text"
                    required={deletePreview.requiresReason}
                    value={deleteReason}
                    onChange={(e) => setDeleteReason(e.target.value)}
                    placeholder="e.g. Superseded by revised AKNU circular"
                    className="px-3 py-2 rounded-sm border border-light-outline-variant bg-white font-body text-body-md"
                  />
                </label>
              </>
            )}

            <div className="flex justify-end gap-2 pt-2 border-t border-light-outline-variant">
              <button
                type="button"
                onClick={() => setDeleteTargetNotif(null)}
                className="px-4 py-2 rounded-sm border border-light-outline-variant font-label text-label-md cursor-pointer"
              >
                Cancel
              </button>
              <button
                type="submit"
                disabled={loadingDeletePreview || !deletePreview || deletingNotif}
                className="px-4 py-2 rounded-sm bg-red-700 text-white font-label text-label-md cursor-pointer disabled:opacity-60"
              >
                {deletingNotif ? 'Deleting...' : 'Confirm Soft Delete'}
              </button>
            </div>
          </form>
        </div>
      )}

      {/* College Fee Schedule Editor Modal */}
      {feeModalNotifId && (
        <div
          role="dialog"
          aria-modal="true"
          className="fixed inset-0 z-50 bg-black/50 flex items-center justify-center p-4"
        >
          <form
            onSubmit={handleSaveFeeSchedule}
            className="w-full max-w-2xl max-h-[90vh] overflow-y-auto rounded-sm bg-light-surface-container-lowest border border-light-outline-variant p-5 flex flex-col gap-4"
          >
            <div className="flex items-center justify-between border-b border-light-outline-variant pb-3">
              <div>
                <h3 className="font-title text-title-md text-light-primary">
                  College Notification Fee Schedule
                </h3>
                <p className="font-body text-body-sm text-light-on-surface-variant">
                  Priced per semester. If any selected supplementary paper in a semester is Seminar &amp; Clinical Legal Education, that semester uses the Seminar flat fee.
                </p>
              </div>
              <button
                type="button"
                onClick={() => setFeeModalNotifId(null)}
                className="cursor-pointer"
              >
                <span className="material-symbols-outlined">close</span>
              </button>
            </div>

            <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
              <label className="flex flex-col gap-1">
                <span className="font-label text-label-md text-light-on-surface">
                  Regular Fee per Semester (₹)
                </span>
                <input
                  type="number"
                  min={0}
                  step="0.01"
                  required
                  value={regularFeePerSemester}
                  onChange={(e) => setRegularFeePerSemester(e.target.value)}
                  className="px-3 py-2 rounded-sm border border-light-outline-variant bg-white font-body text-body-md"
                />
              </label>

              <label className="flex flex-col gap-1">
                <span className="font-label text-label-md text-light-on-surface">
                  Supplementary Seminar / Clinical Flat Fee (₹)
                </span>
                <input
                  type="number"
                  min={0}
                  step="0.01"
                  required
                  value={suppSeminarFlatFee}
                  onChange={(e) => setSuppSeminarFlatFee(e.target.value)}
                  className="px-3 py-2 rounded-sm border border-light-outline-variant bg-white font-body text-body-md"
                />
              </label>

              <label className="flex flex-col gap-1">
                <span className="font-label text-label-md text-light-on-surface">
                  Supplementary — 1 Paper (₹ / sem)
                </span>
                <input
                  type="number"
                  min={0}
                  step="0.01"
                  required
                  value={suppTier1Fee}
                  onChange={(e) => setSuppTier1Fee(e.target.value)}
                  className="px-3 py-2 rounded-sm border border-light-outline-variant bg-white font-body text-body-md"
                />
              </label>

              <label className="flex flex-col gap-1">
                <span className="font-label text-label-md text-light-on-surface">
                  Supplementary — 2 Papers (₹ / sem)
                </span>
                <input
                  type="number"
                  min={0}
                  step="0.01"
                  required
                  value={suppTier2Fee}
                  onChange={(e) => setSuppTier2Fee(e.target.value)}
                  className="px-3 py-2 rounded-sm border border-light-outline-variant bg-white font-body text-body-md"
                />
              </label>

              <label className="flex flex-col gap-1">
                <span className="font-label text-label-md text-light-on-surface">
                  Supplementary — 3 or More Papers (₹ / sem)
                </span>
                <input
                  type="number"
                  min={0}
                  step="0.01"
                  required
                  value={suppTier3PlusFee}
                  onChange={(e) => setSuppTier3PlusFee(e.target.value)}
                  className="px-3 py-2 rounded-sm border border-light-outline-variant bg-white font-body text-body-md"
                />
              </label>

              <label className="flex flex-col gap-1">
                <span className="font-label text-label-md text-light-on-surface">
                  Improvement Fee (₹, optional)
                </span>
                <input
                  type="number"
                  min={0}
                  step="0.01"
                  value={improvementFee}
                  onChange={(e) => setImprovementFee(e.target.value)}
                  placeholder="Optional"
                  className="px-3 py-2 rounded-sm border border-light-outline-variant bg-white font-body text-body-md"
                />
              </label>
            </div>

            {/* Late Fee Tiers */}
            <div className="p-3 rounded-sm bg-light-surface-container-low border border-light-outline-variant flex flex-col gap-2">
              <div className="flex items-center justify-between">
                <span className="font-label text-label-md text-light-primary">
                  Late Fee Tiers by Date (Optional)
                </span>
                <button
                  type="button"
                  onClick={() =>
                    setLateTiers((prev) => [
                      ...prev,
                      { label: `Tier ${prev.length + 1}`, fromDate: '', toDate: '', amount: 0 },
                    ])
                  }
                  className="px-2.5 py-1 rounded-xs bg-white border border-light-outline-variant font-label text-label-sm cursor-pointer"
                >
                  + Add Late Tier
                </button>
              </div>
              {lateTiers.length === 0 ? (
                <p className="font-body text-body-sm text-light-on-surface-variant">
                  No late fee tiers configured.
                </p>
              ) : (
                <div className="flex flex-col gap-2">
                  {lateTiers.map((tier, idx) => (
                    <div key={idx} className="grid grid-cols-1 md:grid-cols-4 gap-2 items-center">
                      <input
                        type="text"
                        placeholder="Label"
                        value={tier.label}
                        onChange={(e) =>
                          setLateTiers((prev) =>
                            prev.map((t, i) => (i === idx ? { ...t, label: e.target.value } : t)),
                          )
                        }
                        className="px-2 py-1 rounded-xs border border-light-outline-variant bg-white text-body-sm"
                      />
                      <input
                        type="date"
                        value={tier.fromDate}
                        onChange={(e) =>
                          setLateTiers((prev) =>
                            prev.map((t, i) => (i === idx ? { ...t, fromDate: e.target.value } : t)),
                          )
                        }
                        className="px-2 py-1 rounded-xs border border-light-outline-variant bg-white text-body-sm"
                      />
                      <input
                        type="date"
                        value={tier.toDate}
                        onChange={(e) =>
                          setLateTiers((prev) =>
                            prev.map((t, i) => (i === idx ? { ...t, toDate: e.target.value } : t)),
                          )
                        }
                        className="px-2 py-1 rounded-xs border border-light-outline-variant bg-white text-body-sm"
                      />
                      <div className="flex items-center gap-1">
                        <input
                          type="number"
                          min={0}
                          placeholder="₹"
                          value={tier.amount}
                          onChange={(e) =>
                            setLateTiers((prev) =>
                              prev.map((t, i) =>
                                i === idx ? { ...t, amount: Number(e.target.value) || 0 } : t,
                              ),
                            )
                          }
                          className="w-full px-2 py-1 rounded-xs border border-light-outline-variant bg-white text-body-sm"
                        />
                        <button
                          type="button"
                          onClick={() =>
                            setLateTiers((prev) => prev.filter((_, i) => i !== idx))
                          }
                          className="px-2 py-1 text-red-700 cursor-pointer"
                        >
                          ×
                        </button>
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </div>

            {/* Other Fees */}
            <div className="p-3 rounded-sm bg-light-surface-container-low border border-light-outline-variant flex flex-col gap-2">
              <div className="flex items-center justify-between">
                <span className="font-label text-label-md text-light-primary">
                  Other Notification Fees (Optional)
                </span>
                <button
                  type="button"
                  onClick={() =>
                    setOtherFees((prev) => [
                      ...prev,
                      { label: '', amount: 0, appliesTo: 'Both' },
                    ])
                  }
                  className="px-2.5 py-1 rounded-xs bg-white border border-light-outline-variant font-label text-label-sm cursor-pointer"
                >
                  + Add Other Fee
                </button>
              </div>
              {otherFees.length > 0 && (
                <div className="flex flex-col gap-2">
                  {otherFees.map((item, idx) => (
                    <div key={idx} className="grid grid-cols-1 md:grid-cols-3 gap-2 items-center">
                      <input
                        type="text"
                        placeholder="Fee Label"
                        value={item.label}
                        onChange={(e) =>
                          setOtherFees((prev) =>
                            prev.map((f, i) => (i === idx ? { ...f, label: e.target.value } : f)),
                          )
                        }
                        className="px-2 py-1 rounded-xs border border-light-outline-variant bg-white text-body-sm"
                      />
                      <select
                        value={item.appliesTo}
                        onChange={(e) =>
                          setOtherFees((prev) =>
                            prev.map((f, i) =>
                              i === idx
                                ? {
                                    ...f,
                                    appliesTo: e.target.value as ExamOtherFeeItem['appliesTo'],
                                  }
                                : f,
                            ),
                          )
                        }
                        className="px-2 py-1 rounded-xs border border-light-outline-variant bg-white text-body-sm"
                      >
                        <option value="Both">Both Regular &amp; Supp</option>
                        <option value="Regular">Regular only</option>
                        <option value="Supplementary">Supplementary only</option>
                      </select>
                      <div className="flex items-center gap-1">
                        <input
                          type="number"
                          min={0}
                          placeholder="₹"
                          value={item.amount}
                          onChange={(e) =>
                            setOtherFees((prev) =>
                              prev.map((f, i) =>
                                i === idx ? { ...f, amount: Number(e.target.value) || 0 } : f,
                              ),
                            )
                          }
                          className="w-full px-2 py-1 rounded-xs border border-light-outline-variant bg-white text-body-sm"
                        />
                        <button
                          type="button"
                          onClick={() =>
                            setOtherFees((prev) => prev.filter((_, i) => i !== idx))
                          }
                          className="px-2 py-1 text-red-700 cursor-pointer"
                        >
                          ×
                        </button>
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </div>

            <div className="flex items-center justify-end gap-2 pt-2 border-t border-light-outline-variant">
              <button
                type="button"
                onClick={() => setFeeModalNotifId(null)}
                className="px-4 py-2 rounded-sm border border-light-outline-variant font-label text-label-md cursor-pointer"
              >
                Cancel
              </button>
              <button
                type="submit"
                disabled={savingFee}
                className="px-4 py-2 rounded-sm bg-light-primary text-light-on-primary font-label text-label-md cursor-pointer disabled:opacity-60"
              >
                {savingFee ? 'Saving...' : 'Save Fee Schedule'}
              </button>
            </div>
          </form>
        </div>
      )}

      {/* Notification Attachment Preview Modal */}
      {previewDoc && (
        <div
          role="dialog"
          aria-modal="true"
          className="fixed inset-0 z-50 bg-black/60 flex items-center justify-center p-4"
        >
          <div className="w-full max-w-4xl h-[85vh] bg-white rounded-sm border border-light-outline-variant flex flex-col overflow-hidden">
            <div className="px-4 py-3 bg-light-primary text-light-on-primary flex items-center justify-between">
              <span className="font-label text-label-lg truncate">{previewDoc.fileName}</span>
              <div className="flex items-center gap-2">
                <a
                  href={previewDoc.url}
                  download={previewDoc.fileName}
                  className="px-3 py-1 rounded-xs bg-light-tertiary-container text-light-on-tertiary-container font-label text-label-sm"
                >
                  Download
                </a>
                <button
                  type="button"
                  onClick={() => goBack('exams/notifications')}
                  className="px-2 py-1 cursor-pointer"
                >
                  <span className="material-symbols-outlined">close</span>
                </button>
              </div>
            </div>
            <div className="flex-1 bg-slate-100 overflow-auto flex items-center justify-center">
              {previewDoc.mimeType.startsWith('image/') ? (
                <img
                  src={previewDoc.url}
                  alt={previewDoc.fileName}
                  className="max-w-full max-h-full object-contain"
                />
              ) : (
                <iframe
                  title={previewDoc.fileName}
                  src={previewDoc.url}
                  className="w-full h-full border-0"
                />
              )}
            </div>
          </div>
        </div>
      )}

      {/* Optional Papers Modal (with Void & Reissue Workflow when Acknowledgements Exist) */}
      {optModalNotif && (
        <div
          role="dialog"
          aria-modal="true"
          className="fixed inset-0 z-50 bg-black/50 flex items-center justify-center p-4"
        >
          <form
            onSubmit={handleSaveOptModal}
            className="w-full max-w-2xl max-h-[90vh] overflow-y-auto rounded-sm bg-light-surface-container-lowest border border-light-outline-variant p-5 flex flex-col gap-4"
          >
            <div className="flex items-center justify-between border-b border-light-outline-variant pb-3">
              <div>
                <h3 className="font-title text-title-md text-light-primary">
                  Session Optional Papers — {optModalNotif.title}
                </h3>
                <p className="font-body text-body-sm text-light-on-surface-variant">
                  Applies automatically to all Regular candidates in the covered semester(s).
                </p>
              </div>
              <button
                type="button"
                onClick={() => setOptModalNotif(null)}
                className="cursor-pointer"
              >
                <span className="material-symbols-outlined">close</span>
              </button>
            </div>

            {getRequiredOptionalTargetsForNotification(
              optModalNotif.semestersByProgramme,
              {},
              paperCatalog,
            )
              .filter((t) => t.hasRegularSemester)
              .map((target) => {
                const selectedCode =
                  optModalValues[target.targetKey] ||
                  optModalValues[`${target.courseKey}:${target.semester}`] ||
                  '';
                const prefillSrc = optModalPrefillSource[target.targetKey];
                return (
                  <div
                    key={target.targetKey}
                    className="p-3 rounded-sm bg-white border border-light-outline-variant flex flex-col gap-2"
                  >
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <span className="font-title text-title-sm text-light-primary">
                        {target.programmeLabel} — Semester {target.semester} ({target.optionalGroup})
                      </span>
                      {prefillSrc && (
                        <span className="px-2 py-0.5 rounded-xs bg-amber-100 text-amber-900 border border-amber-300 font-label text-label-sm">
                          Prefilled from {prefillSrc.title} — please confirm
                        </span>
                      )}
                    </div>
                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                      {target.options.map((opt) => {
                        const checked = selectedCode.toUpperCase() === opt.paperCode.toUpperCase();
                        return (
                          <label
                            key={opt.paperCode}
                            className={`p-2 rounded-sm border flex items-start gap-2 cursor-pointer ${
                              checked
                                ? 'bg-light-primary text-light-on-primary border-light-primary'
                                : 'bg-light-surface-container-low text-light-on-surface border-light-outline-variant'
                            }`}
                          >
                            <input
                              type="radio"
                              name={`modal-opt-${target.targetKey}`}
                              checked={checked}
                              onChange={() =>
                                setOptModalValues((prev) => ({
                                  ...prev,
                                  [target.targetKey]: opt.paperCode,
                                }))
                              }
                              className="mt-1"
                            />
                            <div>
                              <div className="font-mono text-label-sm">{opt.paperCode}</div>
                              <div className="font-body text-body-sm">{opt.paperName}</div>
                            </div>
                          </label>
                        );
                      })}
                    </div>
                  </div>
                );
              })}

            <label className="p-2.5 rounded-sm bg-light-surface-container-low border border-light-outline-variant flex items-center gap-2 font-label text-label-md text-light-primary cursor-pointer">
              <input
                type="checkbox"
                checked={optModalConfirmed}
                onChange={(e) => setOptModalConfirmed(e.target.checked)}
              />
              <span>Confirm this optional paper selection for the session.</span>
            </label>

            {optModalVoidPrompt && (
              <div className="p-3.5 rounded-sm bg-amber-50 border border-amber-400 flex flex-col gap-2.5">
                <div className="font-label text-label-md text-amber-950">
                  {optModalVoidPrompt.error}
                </div>
                <div className="font-body text-body-sm text-amber-900">
                  Affected issued acknowledgements ({optModalVoidPrompt.affectedCount}):{' '}
                  {optModalVoidPrompt.affectedStudents
                    .slice(0, 8)
                    .map((s) => `${s.rollNo} (${s.acknowledgementNo})`)
                    .join(', ')}
                  {optModalVoidPrompt.affectedStudents.length > 8
                    ? ` +${optModalVoidPrompt.affectedStudents.length - 8} more`
                    : ''}
                </div>
                <label className="flex flex-col gap-1">
                  <span className="font-label text-label-sm text-amber-950">
                    Reason for Voiding &amp; Updating Optional Paper *
                  </span>
                  <input
                    type="text"
                    required
                    value={optModalReason}
                    onChange={(e) => setOptModalReason(e.target.value)}
                    placeholder="e.g. Revised optional paper selected for this session"
                    className="px-3 py-2 rounded-sm border border-amber-400 bg-white font-body text-body-md"
                  />
                </label>
                <label className="flex items-center gap-2 font-label text-label-sm text-amber-950 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={optModalReissue}
                    onChange={(e) => setOptModalReissue(e.target.checked)}
                  />
                  <span>Automatically reissue updated acknowledgements after voiding</span>
                </label>
              </div>
            )}

            <div className="flex items-center justify-end gap-2 pt-2 border-t border-light-outline-variant">
              <button
                type="button"
                onClick={() => setOptModalNotif(null)}
                className="px-4 py-2 rounded-sm border border-light-outline-variant font-label text-label-md cursor-pointer"
              >
                Cancel
              </button>
              <button
                type="submit"
                disabled={savingOptModal}
                className={`px-4 py-2 rounded-sm font-label text-label-md cursor-pointer disabled:opacity-60 ${
                  optModalVoidPrompt
                    ? 'bg-amber-700 text-white'
                    : 'bg-light-primary text-light-on-primary'
                }`}
              >
                {savingOptModal
                  ? 'Saving...'
                  : optModalVoidPrompt
                    ? 'Confirm Void & Reissue'
                    : 'Save Optional Papers'}
              </button>
            </div>
          </form>
        </div>
      )}

      {/* Batch Semesters Editor Modal */}
      {showBatchSemestersModal && (
        <div
          className="fixed inset-0 z-50 bg-black/50 flex items-center justify-center p-4"
          role="dialog"
          aria-modal="true"
          aria-label="Manage Batch Active Semesters"
        >
          <div className="w-full max-w-4xl max-h-[88vh] overflow-y-auto rounded-sm bg-white border border-light-outline-variant p-5 flex flex-col gap-4">
            <div className="flex items-start justify-between gap-3 pb-3 border-b border-light-outline-variant">
              <div>
                <h3 className="font-title text-title-md text-light-primary">
                  Active Batch Semesters
                </h3>
                <p className="font-body text-body-sm text-light-on-surface-variant">
                  Regular candidates are matched to a notification using each batch&apos;s active semester below. Update a batch here when students are appearing for the next semester while earlier results are still pending.
                </p>
              </div>
              <button
                type="button"
                onClick={() => setShowBatchSemestersModal(false)}
                className="p-1 text-light-on-surface-variant hover:text-light-on-surface cursor-pointer"
                aria-label="Close"
              >
                <span className="material-symbols-outlined">close</span>
              </button>
            </div>

            {canEdit && (
              <div className="flex flex-wrap items-center justify-between gap-2 p-3 rounded-sm bg-light-surface-container-low border border-light-outline-variant">
                <input
                  type="text"
                  value={modalBatchReason}
                  onChange={(e) => setModalBatchReason(e.target.value)}
                  placeholder="Optional reason for audit log (e.g. Sem 2 results pending; Sem 3 running)"
                  className="flex-1 min-w-[260px] px-3 py-1.5 rounded-sm border border-light-outline-variant bg-white font-body text-body-sm"
                />
                {batchSemesterProgress.some((b) => !b.confirmed) && (
                  <button
                    type="button"
                    disabled={confirmingAllBatches}
                    onClick={() => void handleConfirmAllBatchesFromModal()}
                    className="px-3 py-1.5 rounded-sm bg-light-tertiary-container text-light-on-tertiary-container font-label text-label-sm cursor-pointer disabled:opacity-60"
                  >
                    {confirmingAllBatches ? 'Confirming...' : 'Confirm All Unconfirmed'}
                  </button>
                )}
              </div>
            )}

            <div className="border border-light-outline-variant rounded-sm overflow-x-auto">
              <table className="w-full text-left border-collapse">
                <thead className="bg-light-surface-container-low border-b border-light-outline-variant font-label text-label-sm text-light-on-surface-variant uppercase">
                  <tr>
                    <th className="px-3 py-2">Programme</th>
                    <th className="px-3 py-2">Batch</th>
                    <th className="px-3 py-2 text-right">Students</th>
                    <th className="px-3 py-2">Highest Stored Result</th>
                    <th className="px-3 py-2">Current Active Semester</th>
                    <th className="px-3 py-2">Status</th>
                    {canEdit && <th className="px-3 py-2 text-right">Action</th>}
                  </tr>
                </thead>
                <tbody className="divide-y divide-light-outline-variant font-body text-body-sm">
                  {batchSemesterProgress.map((bp) => {
                    const maxSem = bp.courseKey === 'BALLB' ? 10 : 6;
                    const draftSem = modalBatchSemDrafts[bp.id] ?? bp.currentSemester;
                    const hasChange = draftSem !== bp.currentSemester;
                    return (
                      <tr key={bp.id}>
                        <td className="px-3 py-2 font-label text-label-sm text-light-primary">
                          {bp.programme}
                        </td>
                        <td className="px-3 py-2 tabular-nums">{bp.batch}</td>
                        <td className="px-3 py-2 text-right tabular-nums">{bp.studentCount}</td>
                        <td className="px-3 py-2 tabular-nums text-light-on-surface-variant">
                          {bp.highestResultSemester > 0
                            ? `Sem ${bp.highestResultSemester}`
                            : 'No results yet'}
                        </td>
                        <td className="px-3 py-2">
                          {canEdit ? (
                            <select
                              aria-label={`Semester for ${bp.programme} ${bp.batch}`}
                              value={draftSem}
                              onChange={(e) => {
                                const val = Number(e.target.value);
                                setModalBatchSemDrafts((prev) => ({
                                  ...prev,
                                  [bp.id]: val,
                                }));
                              }}
                              disabled={savingModalBatchId === bp.id}
                              className="px-2.5 py-1 rounded-sm border border-light-outline-variant bg-white font-body text-body-sm"
                            >
                              <option value={0}>Completed (0)</option>
                              {Array.from({ length: maxSem }, (_, idx) => idx + 1).map((semNum) => (
                                <option key={semNum} value={semNum}>
                                  Sem {semNum}
                                </option>
                              ))}
                            </select>
                          ) : (
                            <span className="font-label text-label-sm tabular-nums">
                              {bp.currentSemester === 0 ? 'Completed' : `Sem ${bp.currentSemester}`}
                            </span>
                          )}
                        </td>
                        <td className="px-3 py-2">
                          {bp.confirmed ? (
                            <span className="px-2 py-0.5 rounded-xs bg-emerald-50 text-emerald-800 border border-emerald-200 font-label text-label-sm">
                              Confirmed
                            </span>
                          ) : (
                            <span className="px-2 py-0.5 rounded-xs bg-amber-50 text-amber-900 border border-amber-300 font-label text-label-sm">
                              Auto-detected
                            </span>
                          )}
                        </td>
                        {canEdit && (
                          <td className="px-3 py-2 text-right">
                            <button
                              type="button"
                              disabled={savingModalBatchId === bp.id || (!hasChange && bp.confirmed)}
                              onClick={() => void handleSaveModalBatchSemester(bp.id)}
                              className="px-3 py-1 rounded-sm bg-light-primary text-light-on-primary font-label text-label-sm cursor-pointer disabled:opacity-50"
                            >
                              {savingModalBatchId === bp.id
                                ? 'Saving...'
                                : hasChange
                                  ? 'Save Sem'
                                  : bp.confirmed
                                    ? 'Saved'
                                    : 'Confirm'}
                            </button>
                          </td>
                        )}
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>

            <div className="flex justify-end pt-2 border-t border-light-outline-variant">
              <button
                type="button"
                onClick={() => setShowBatchSemestersModal(false)}
                className="px-4 py-2 rounded-sm border border-light-outline-variant font-label text-label-md cursor-pointer"
              >
                Close
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
