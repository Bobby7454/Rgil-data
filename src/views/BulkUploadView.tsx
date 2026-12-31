import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { FileCheck2, Hash, Images, Lock, Table, UserPlus } from 'lucide-react';
import { BulkPhotoUploadPanel } from '../components/BulkPhotoUploadPanel';
import { ReadmissionOrderPanel } from '../components/ReadmissionOrderPanel';
import { useRecords } from '../context/RecordsContext';
import type {
  FirstYearUploadBatchRecord,
  FirstYearUploadPreviewResult,
  RegNoMappingBatchRecord,
  RegNoMappingPreviewResult,
} from '../types/academic';
import { parseEnumParam } from '../utils/navigationState';
import {
  downloadFirstYearTemplate,
  downloadPendingRegNoAlphabeticalWorksheet,
  downloadRegNoMappingTemplate,
  downloadResultsTemplate,
  downloadStudentsTemplate,
  exportRegNoMappingFailuresExcel,
  parseSpreadsheetFile,
} from '../utils/spreadsheet';

const VALID_UPLOAD_TABS = [
  'spreadsheets',
  'first-year',
  'reg-no-mapping',
  'photos',
  'readmission',
] as const;
type UploadTab = (typeof VALID_UPLOAD_TABS)[number];

export const BulkUploadView: React.FC = () => {
  const {
    students,
    bulkImportStudents,
    bulkImportResults,
    fetchAadhaarKeyStatus,
    previewFirstYearStudents,
    importFirstYearStudents,
    fetchFirstYearBatches,
    undoFirstYearBatch,
    previewRegNoMapping,
    applyRegNoMapping,
    fetchRegNoMappingBatches,
    undoRegNoMappingBatch,
    showToast,
    hasPermission,
    currentRoute,
    updateRouteQuery,
  } = useRecords();
  const pendingRegNoCount = useMemo(
    () => students.filter((s) => !s.deleted && !String(s.regNo || '').trim()).length,
    [students],
  );
  const canBulkUpload = hasPermission('canBulkUpload');
  const canProcessReadmissions = hasPermission('canEdit') || hasPermission('canBulkUpload');

  const qObj = useMemo(
    () => (currentRoute.routeKey === 'upload' ? currentRoute.query : {}),
    [currentRoute.routeKey, currentRoute.query],
  );
  const defaultTab: UploadTab =
    !canBulkUpload && canProcessReadmissions ? 'readmission' : 'spreadsheets';
  const activeTab = parseEnumParam(qObj.tab, VALID_UPLOAD_TABS, defaultTab);

  // Consume optional session hint (e.g. from StudentDetails button) cleanly into URL query
  useEffect(() => {
    if (currentRoute.routeKey !== 'upload' || qObj.tab) return;
    try {
      const hint = window.sessionStorage.getItem('rgil_upload_tab');
      if (hint === 'readmission' || hint === 'photos' || hint === 'first-year') {
        window.sessionStorage.removeItem('rgil_upload_tab');
        if (canProcessReadmissions) {
          updateRouteQuery({ ...qObj, tab: hint });
        }
      }
    } catch {
      // ignore storage restrictions
    }
  }, [canProcessReadmissions, currentRoute.routeKey, qObj, updateRouteQuery]);

  const setActiveTab = (next: UploadTab) => {
    if (currentRoute.routeKey !== 'upload') return;
    updateRouteQuery({
      ...qObj,
      tab: next === defaultTab ? undefined : next,
      orderId: next === 'readmission' ? qObj.orderId : undefined,
    });
  };

  const [studentFile, setStudentFile] = useState<File | null>(null);
  const [resultsFile, setResultsFile] = useState<File | null>(null);
  const [uploadingStudents, setUploadingStudents] = useState(false);
  const [uploadingResults, setUploadingResults] = useState(false);
  const [studentSummary, setStudentSummary] = useState<string | null>(null);
  const [resultsSummary, setResultsSummary] = useState<string | null>(null);

  // First-year upload state
  const [aadhaarKeyConfigured, setAadhaarKeyConfigured] = useState<boolean | null>(null);
  const [fyFile, setFyFile] = useState<File | null>(null);
  const [fyRawRows, setFyRawRows] = useState<Record<string, unknown>[]>([]);
  const [fyPreview, setFyPreview] = useState<FirstYearUploadPreviewResult | null>(null);
  const [fyPreviewing, setFyPreviewing] = useState(false);
  const [fyImporting, setFyImporting] = useState(false);
  const [fySkipInvalid, setFySkipInvalid] = useState(true);
  const [fyImportSummary, setFyImportSummary] = useState<string | null>(null);
  const [fyBatches, setFyBatches] = useState<FirstYearUploadBatchRecord[]>([]);
  const [fyBatchesLoading, setFyBatchesLoading] = useState(false);
  const [undoingBatchId, setUndoingBatchId] = useState<string | null>(null);
  const [undoConfirmBatch, setUndoConfirmBatch] = useState<FirstYearUploadBatchRecord | null>(null);
  const [undoReason, setUndoReason] = useState('');

  const loadFirstYearMeta = useCallback(async () => {
    setFyBatchesLoading(true);
    try {
      const [keyOk, batches] = await Promise.all([
        fetchAadhaarKeyStatus().catch(() => false),
        fetchFirstYearBatches().catch(() => [] as FirstYearUploadBatchRecord[]),
      ]);
      setAadhaarKeyConfigured(keyOk);
      setFyBatches(batches);
    } finally {
      setFyBatchesLoading(false);
    }
  }, [fetchAadhaarKeyStatus, fetchFirstYearBatches]);

  useEffect(() => {
    if (activeTab === 'first-year' && canBulkUpload) {
      void loadFirstYearMeta();
    }
  }, [activeTab, canBulkUpload, loadFirstYearMeta]);

  const handleFirstYearFilePicked = async (file: File | null) => {
    setFyFile(file);
    setFyPreview(null);
    setFyImportSummary(null);
    if (!file) {
      setFyRawRows([]);
      return;
    }
    setFyPreviewing(true);
    try {
      const rows = await parseSpreadsheetFile(file);
      setFyRawRows(rows);
      if (rows.length === 0) {
        showToast('The selected spreadsheet contains no data rows.');
        return;
      }
      const preview = await previewFirstYearStudents(rows);
      setFyPreview(preview);
      setAadhaarKeyConfigured(preview.aadhaarKeyConfigured);
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Unable to preview first-year file.');
    } finally {
      setFyPreviewing(false);
    }
  };

  const handleConfirmFirstYearImport = async () => {
    if (!fyPreview || fyRawRows.length === 0) return;
    setFyImporting(true);
    try {
      const res = await importFirstYearStudents({
        rows: fyRawRows,
        fileName: fyFile?.name || 'first-year-upload.xlsx',
        skipInvalidAndDuplicates: fySkipInvalid,
      });
      setFyImportSummary(
        `Imported ${res.importedCount} first-year student(s)${
          res.skippedCount > 0 ? ` (${res.skippedCount} skipped)` : ''
        }${
          res.autoLinkedFeesCount > 0
            ? ` and auto-linked ${res.autoLinkedFeesCount} waiting fee receipt(s)`
            : ''
        }.`,
      );
      setFyFile(null);
      setFyRawRows([]);
      setFyPreview(null);
      await loadFirstYearMeta();
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Failed to import first-year students.');
    } finally {
      setFyImporting(false);
    }
  };

  const handleUndoFirstYearBatch = async () => {
    if (!undoConfirmBatch) return;
    setUndoingBatchId(undoConfirmBatch.id);
    try {
      await undoFirstYearBatch(undoConfirmBatch.id, undoReason.trim() || undefined);
      setUndoConfirmBatch(null);
      setUndoReason('');
      await loadFirstYearMeta();
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Unable to undo batch.');
    } finally {
      setUndoingBatchId(null);
    }
  };

  // Register Number Mapping state
  const [mapFile, setMapFile] = useState<File | null>(null);
  const [mapRawRows, setMapRawRows] = useState<Record<string, unknown>[]>([]);
  const [mapPreview, setMapPreview] = useState<RegNoMappingPreviewResult | null>(null);
  const [mapPreviewing, setMapPreviewing] = useState(false);
  const [mapApplying, setMapApplying] = useState(false);
  const [mapSummary, setMapSummary] = useState<string | null>(null);
  const [mapBatches, setMapBatches] = useState<RegNoMappingBatchRecord[]>([]);
  const [mapBatchesLoading, setMapBatchesLoading] = useState(false);
  const [undoingMapBatchId, setUndoingMapBatchId] = useState<string | null>(null);
  const [undoConfirmMapBatch, setUndoConfirmMapBatch] = useState<RegNoMappingBatchRecord | null>(null);
  const [undoMapReason, setUndoMapReason] = useState('');

  const loadMapMeta = useCallback(async () => {
    setMapBatchesLoading(true);
    try {
      const batches = await fetchRegNoMappingBatches().catch(() => [] as RegNoMappingBatchRecord[]);
      setMapBatches(batches);
    } finally {
      setMapBatchesLoading(false);
    }
  }, [fetchRegNoMappingBatches]);

  useEffect(() => {
    if (activeTab === 'reg-no-mapping' && canBulkUpload) {
      void loadMapMeta();
    }
  }, [activeTab, canBulkUpload, loadMapMeta]);

  const handleMapFilePicked = async (file: File | null) => {
    setMapFile(file);
    setMapPreview(null);
    setMapSummary(null);
    if (!file) {
      setMapRawRows([]);
      return;
    }
    setMapPreviewing(true);
    try {
      const rows = await parseSpreadsheetFile(file);
      setMapRawRows(rows);
      if (rows.length === 0) {
        showToast('The selected spreadsheet contains no data rows.');
        return;
      }
      const preview = await previewRegNoMapping(rows);
      setMapPreview(preview);
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Unable to preview register-number mapping file.');
    } finally {
      setMapPreviewing(false);
    }
  };

  const handleConfirmMapApply = async () => {
    if (!mapPreview || mapRawRows.length === 0 || mapPreview.matchedCount === 0) return;
    setMapApplying(true);
    try {
      const res = await applyRegNoMapping({
        rows: mapRawRows,
        fileName: mapFile?.name || 'reg-no-mapping.xlsx',
      });
      setMapSummary(
        `Mapped ${res.matchedCount} Register Number(s)${
          res.autoLinkedFeesCount > 0 ? `, auto-linked ${res.autoLinkedFeesCount} waiting receipt(s)` : ''
        }${
          res.reconciledNotificationsCount > 0
            ? `, updated ${res.reconciledNotificationsCount} open notification(s)`
            : ''
        }.`,
      );
      setMapPreview(res.preview);
      setMapFile(null);
      setMapRawRows([]);
      await loadMapMeta();
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Failed to apply register-number mappings.');
    } finally {
      setMapApplying(false);
    }
  };

  const handleUndoMapBatch = async () => {
    if (!undoConfirmMapBatch) return;
    setUndoingMapBatchId(undoConfirmMapBatch.id);
    try {
      await undoRegNoMappingBatch(undoConfirmMapBatch.id, undoMapReason.trim() || undefined);
      setUndoConfirmMapBatch(null);
      setUndoMapReason('');
      await loadMapMeta();
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Unable to undo mapping batch.');
    } finally {
      setUndoingMapBatchId(null);
    }
  };

  const handleUploadStudents = async () => {
    if (!studentFile) {
      showToast('Select a student .xlsx, .xls, or .csv file first');
      return;
    }
    setUploadingStudents(true);
    try {
      const rows = await parseSpreadsheetFile(studentFile);
      const { added, updated, skipped } = await bulkImportStudents(rows);
      setStudentSummary(
        skipped > 0
          ? `Processed ${rows.length} rows: ${added} added, ${updated} updated (${skipped} skipped — missing Register Number or Full Name).`
          : `Processed ${rows.length} rows: ${added} added, ${updated} updated.`,
      );
      setStudentFile(null);
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Unable to parse student spreadsheet';
      showToast(msg);
    } finally {
      setUploadingStudents(false);
    }
  };

  const handleUploadResults = async () => {
    if (!resultsFile) {
      showToast('Select a results .xlsx, .xls, or .csv file first');
      return;
    }
    setUploadingResults(true);
    try {
      const rows = await parseSpreadsheetFile(resultsFile);
      const { imported } = await bulkImportResults(rows);
      setResultsSummary(`Processed ${rows.length} rows: ${imported} paper records imported.`);
      setResultsFile(null);
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Unable to parse results spreadsheet';
      showToast(msg);
    } finally {
      setUploadingResults(false);
    }
  };

  return (
    <div className="flex flex-col gap-gutter-md">
      <header className="pb-gutter-sm border-b border-light-outline-variant flex flex-col gap-gutter-sm">
        <div>
          <h1 className="font-headline text-headline-lg text-light-on-surface text-balance">
            Bulk upload &amp; university orders
          </h1>
          <p className="font-body text-body-md text-light-on-surface-variant text-pretty">
            Upload student rosters, first-year students awaiting register numbers, examination results, or official AKNU CDC Readmission / On-TC proceedings documents.
          </p>
        </div>

        <div
          role="tablist"
          aria-label="Upload mode"
          className="flex flex-wrap items-center gap-6 pt-1"
        >
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === 'spreadsheets'}
            onClick={() => setActiveTab('spreadsheets')}
            className={`inline-flex items-center gap-2 px-1 py-2 border-b-2 cursor-pointer transition-colors duration-state-change ${
              activeTab === 'spreadsheets'
                ? 'border-light-primary text-light-primary'
                : 'border-transparent text-light-on-surface-variant hover:text-light-on-surface'
            }`}
          >
            <Table className="w-4 h-4 shrink-0" aria-hidden="true" />
            <span className="font-label text-label-lg whitespace-nowrap">Students &amp; Results Sheets</span>
          </button>

          <button
            type="button"
            role="tab"
            aria-selected={activeTab === 'first-year'}
            onClick={() => setActiveTab('first-year')}
            className={`inline-flex items-center gap-2 px-1 py-2 border-b-2 cursor-pointer transition-colors duration-state-change ${
              activeTab === 'first-year'
                ? 'border-light-primary text-light-primary'
                : 'border-transparent text-light-on-surface-variant hover:text-light-on-surface'
            }`}
          >
            <UserPlus className="w-4 h-4 shrink-0" aria-hidden="true" />
            <span className="font-label text-label-lg whitespace-nowrap">
              First-Year Upload (No Register No)
            </span>
          </button>

          <button
            type="button"
            role="tab"
            aria-selected={activeTab === 'reg-no-mapping'}
            onClick={() => setActiveTab('reg-no-mapping')}
            className={`inline-flex items-center gap-2 px-1 py-2 border-b-2 cursor-pointer transition-colors duration-state-change ${
              activeTab === 'reg-no-mapping'
                ? 'border-light-primary text-light-primary'
                : 'border-transparent text-light-on-surface-variant hover:text-light-on-surface'
            }`}
          >
            <Hash className="w-4 h-4 shrink-0" aria-hidden="true" />
            <span className="font-label text-label-lg whitespace-nowrap">
              Map Register Numbers
            </span>
          </button>

          <button
            type="button"
            role="tab"
            aria-selected={activeTab === 'photos'}
            onClick={() => setActiveTab('photos')}
            className={`inline-flex items-center gap-2 px-1 py-2 border-b-2 cursor-pointer transition-colors duration-state-change ${
              activeTab === 'photos'
                ? 'border-light-primary text-light-primary'
                : 'border-transparent text-light-on-surface-variant hover:text-light-on-surface'
            }`}
          >
            <Images className="w-4 h-4 shrink-0" aria-hidden="true" />
            <span className="font-label text-label-lg whitespace-nowrap">Student Photos (Bulk by Reg.No)</span>
          </button>

          <button
            type="button"
            role="tab"
            aria-selected={activeTab === 'readmission'}
            onClick={() => setActiveTab('readmission')}
            className={`inline-flex items-center gap-2 px-1 py-2 border-b-2 cursor-pointer transition-colors duration-state-change ${
              activeTab === 'readmission'
                ? 'border-light-primary text-light-primary'
                : 'border-transparent text-light-on-surface-variant hover:text-light-on-surface'
            }`}
          >
            <FileCheck2 className="w-4 h-4 shrink-0" aria-hidden="true" />
            <span className="font-label text-label-lg whitespace-nowrap">
              AKNU Readmission / On-TC Order (PDF &amp; Cohort Shift)
            </span>
          </button>
        </div>
      </header>

      {activeTab === 'readmission' ? (
        <ReadmissionOrderPanel />
      ) : activeTab === 'photos' ? (
        <BulkPhotoUploadPanel />
      ) : !canBulkUpload ? (
        <section className="bg-light-surface-container-lowest border border-light-outline-variant rounded p-gutter-lg flex items-start gap-gutter-md">
          <Lock
            className="w-5 h-5 text-light-on-surface-variant shrink-0 mt-0.5"
            aria-hidden="true"
          />
          <div className="flex flex-col gap-gutter-xs">
            <h2 className="font-title text-title-md text-light-on-surface">
              Bulk upload permission required
            </h2>
            <p className="font-body text-body-md text-light-on-surface-variant">
              Your account is currently in supervise mode for bulk imports. Ask the Super Admin to enable Bulk Upload access for your account.
            </p>
          </div>
        </section>
      ) : activeTab === 'first-year' ? (
        <div className="flex flex-col gap-gutter-md">
          {aadhaarKeyConfigured === false && (
            <div
              role="alert"
              className="px-4 py-3 rounded-sm bg-light-error-container border border-light-error/40 text-light-on-error-container flex items-start gap-gutter-sm"
            >
              <span className="material-symbols-outlined text-[20px] shrink-0 mt-0.5" aria-hidden="true">
                vpn_key_off
              </span>
              <div className="font-body text-body-md">
                <strong>AADHAAR_KEY is not configured in server .env.</strong> Encrypting Aadhaar numbers and matching fee counter receipts by Aadhaar requires <span className="font-mono">AADHAAR_KEY</span> (32+ byte base64 or passphrase) in <span className="font-mono">.env</span> followed by a server restart.
              </div>
            </div>
          )}

          <section className="bg-light-surface-container-lowest border border-light-outline-variant rounded p-gutter-md flex flex-col gap-gutter-md">
            <header className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-gutter-sm pb-gutter-sm border-b border-light-outline-variant">
              <div>
                <h2 className="font-title text-title-md text-light-on-surface">
                  First-Year Students Without Register Numbers
                </h2>
                <p className="font-body text-body-md text-light-on-surface-variant">
                  Import newly admitted students using their Admission Number and Aadhaar. University Register Numbers stay pending until issued, while fee counter receipts billed by Aadhaar link automatically.
                </p>
              </div>
              <button
                type="button"
                onClick={() => {
                  downloadFirstYearTemplate();
                  showToast('Downloaded rgil-first-year-template.xlsx');
                }}
                className="inline-flex items-center gap-gutter-xs px-4 py-2 rounded-sm bg-light-surface-container-lowest text-light-primary border border-light-outline-variant hover:bg-light-surface-container-low font-label text-label-lg cursor-pointer shrink-0"
              >
                <span className="material-symbols-outlined text-[18px]" aria-hidden="true">
                  download
                </span>
                <span>Download First-Year Template</span>
              </button>
            </header>

            <label
              onDragOver={(e) => e.preventDefault()}
              onDrop={(e) => {
                e.preventDefault();
                const dropped = e.dataTransfer.files?.[0];
                if (dropped) void handleFirstYearFilePicked(dropped);
              }}
              className="border-2 border-dashed border-light-outline-variant rounded bg-light-surface-container-low hover:border-light-primary hover:bg-light-surface-container p-8 flex flex-col items-center justify-center gap-gutter-xs text-center cursor-pointer transition-colors duration-state-change"
            >
              <span
                className="material-symbols-outlined text-light-primary text-[32px]"
                aria-hidden="true"
              >
                upload_file
              </span>
              <span className="font-title text-title-md text-light-on-surface">
                {fyPreviewing
                  ? 'Validating rows & checking duplicates...'
                  : fyFile
                    ? fyFile.name
                    : 'Drop the first-year admission sheet here'}
              </span>
              <span className="font-body text-body-md text-light-on-surface-variant">
                {fyFile
                  ? `${Math.max(1, Math.round(fyFile.size / 1024))} KB selected · .xlsx, .xls, or .csv`
                  : 'Columns: admission_no, name, father_name, dob, gender, aadhaar, course, batch'}
              </span>
              <input
                type="file"
                accept=".xlsx,.xls,.csv"
                onChange={(e) => {
                  const picked = e.target.files?.[0] || null;
                  e.target.value = '';
                  void handleFirstYearFilePicked(picked);
                }}
                className="hidden"
              />
            </label>

            {fyImportSummary && (
              <div className="px-3.5 py-2.5 rounded-sm bg-success-container text-on-success-container font-label text-label-md">
                {fyImportSummary}
              </div>
            )}

            {fyPreview && (
              <div className="flex flex-col gap-gutter-sm">
                <div className="flex flex-wrap items-center justify-between gap-gutter-sm p-3 rounded-sm bg-light-surface-container-low border border-light-outline-variant">
                  <div className="flex flex-wrap items-center gap-gutter-sm font-label text-label-md tabular-nums">
                    <span className="px-2.5 py-1 rounded-xs bg-white border border-light-outline-variant text-light-on-surface">
                      Total: {fyPreview.totalRows}
                    </span>
                    <span className="px-2.5 py-1 rounded-xs bg-success-container text-on-success-container">
                      Valid: {fyPreview.validCount}
                    </span>
                    {fyPreview.errorCount > 0 && (
                      <span className="px-2.5 py-1 rounded-xs bg-light-error-container text-light-on-error-container">
                        Errors: {fyPreview.errorCount}
                      </span>
                    )}
                    {fyPreview.duplicateCount > 0 && (
                      <span className="px-2.5 py-1 rounded-xs bg-warning-container text-on-warning-container">
                        Duplicates: {fyPreview.duplicateCount}
                      </span>
                    )}
                  </div>

                  <div className="flex flex-wrap items-center gap-gutter-sm">
                    {(fyPreview.errorCount > 0 || fyPreview.duplicateCount > 0) && (
                      <label className="inline-flex items-center gap-1.5 font-body text-body-sm text-light-on-surface cursor-pointer">
                        <input
                          type="checkbox"
                          checked={fySkipInvalid}
                          onChange={(e) => setFySkipInvalid(e.target.checked)}
                        />
                        <span>Skip error &amp; duplicate rows</span>
                      </label>
                    )}
                    <button
                      type="button"
                      disabled={
                        fyImporting ||
                        fyPreview.validCount === 0 ||
                        (!fySkipInvalid && (fyPreview.errorCount > 0 || fyPreview.duplicateCount > 0))
                      }
                      onClick={() => void handleConfirmFirstYearImport()}
                      className="px-4 py-2 rounded-sm bg-light-primary text-light-on-primary hover:bg-light-primary-container font-label text-label-lg cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed"
                    >
                      {fyImporting
                        ? 'Importing...'
                        : `Import ${fyPreview.validCount} Valid Student${fyPreview.validCount === 1 ? '' : 's'}`}
                    </button>
                  </div>
                </div>

                <div className="border border-light-outline-variant rounded overflow-hidden">
                  <div className="max-h-96 overflow-auto">
                    <table className="w-full border-collapse text-left">
                      <thead className="sticky top-0 bg-light-surface-container-low border-b border-light-outline-variant">
                        <tr>
                          <th className="px-3 py-2 font-label text-label-sm uppercase text-light-on-surface-variant">#</th>
                          <th className="px-3 py-2 font-label text-label-sm uppercase text-light-on-surface-variant">Status</th>
                          <th className="px-3 py-2 font-label text-label-sm uppercase text-light-on-surface-variant">Admission No</th>
                          <th className="px-3 py-2 font-label text-label-sm uppercase text-light-on-surface-variant">Name</th>
                          <th className="px-3 py-2 font-label text-label-sm uppercase text-light-on-surface-variant">Father&apos;s Name</th>
                          <th className="px-3 py-2 font-label text-label-sm uppercase text-light-on-surface-variant">Course &amp; Batch</th>
                          <th className="px-3 py-2 font-label text-label-sm uppercase text-light-on-surface-variant">Aadhaar</th>
                          <th className="px-3 py-2 font-label text-label-sm uppercase text-light-on-surface-variant">Validation / Notes</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-light-outline-variant font-body text-body-sm">
                        {fyPreview.rows.map((row) => (
                          <tr
                            key={row.rowNumber}
                            className={
                              row.status === 'error'
                                ? 'bg-light-error-container/35'
                                : row.status === 'duplicate'
                                  ? 'bg-warning-container/35'
                                  : ''
                            }
                          >
                            <td className="px-3 py-2 font-mono text-mono-sm tabular-nums">{row.rowNumber}</td>
                            <td className="px-3 py-2 whitespace-nowrap">
                              <span
                                className={`inline-flex items-center px-2 py-0.5 rounded-xs font-label text-label-sm ${
                                  row.status === 'valid'
                                    ? 'bg-success-container text-on-success-container'
                                    : row.status === 'duplicate'
                                      ? 'bg-warning-container text-on-warning-container'
                                      : 'bg-light-error-container text-light-on-error-container'
                                }`}
                              >
                                {row.status === 'valid'
                                  ? 'Valid'
                                  : row.status === 'duplicate'
                                    ? 'Duplicate'
                                    : 'Error'}
                              </span>
                            </td>
                            <td className="px-3 py-2 font-mono text-mono-sm text-light-primary whitespace-nowrap">
                              {row.admissionNo || '—'}
                            </td>
                            <td className="px-3 py-2 font-semibold">{row.fullName || '—'}</td>
                            <td className="px-3 py-2">{row.fatherName || '—'}</td>
                            <td className="px-3 py-2 whitespace-nowrap">
                              {row.course || '—'} · {row.batch || '—'}
                            </td>
                            <td className="px-3 py-2 font-mono text-mono-sm whitespace-nowrap">
                              <div className="flex items-center gap-1.5">
                                <span>{row.aadhaarMasked || '—'}</span>
                                {row.verhoeffValid === true && (
                                  <span className="px-1.5 py-0.5 rounded-xs bg-success-container text-on-success-container font-label text-[10px]">
                                    Verhoeff OK
                                  </span>
                                )}
                                {row.verhoeffValid === false && (
                                  <span className="px-1.5 py-0.5 rounded-xs bg-light-error-container text-light-on-error-container font-label text-[10px]">
                                    Invalid Checksum
                                  </span>
                                )}
                              </div>
                            </td>
                            <td className="px-3 py-2 text-xs">
                              {row.errors.length > 0 ? (
                                <span className="text-light-error">{row.errors.join('; ')}</span>
                              ) : row.duplicateReason ? (
                                <span className="text-on-warning-container">{row.duplicateReason}</span>
                              ) : (
                                <span className="text-success">Ready to import</span>
                              )}
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                </div>
              </div>
            )}
          </section>

          {/* Recent First-Year Upload Batches */}
          <section className="bg-light-surface-container-lowest border border-light-outline-variant rounded p-gutter-md flex flex-col gap-gutter-sm">
            <div className="flex items-center justify-between gap-gutter-sm pb-gutter-xs border-b border-light-outline-variant">
              <div>
                <h2 className="font-title text-title-md text-light-on-surface">
                  Recent First-Year Upload Batches
                </h2>
                <p className="font-body text-body-sm text-light-on-surface-variant">
                  Undo an entire import batch to revert its newly added students and unlink any auto-matched Aadhaar receipts.
                </p>
              </div>
              <button
                type="button"
                disabled={fyBatchesLoading}
                onClick={() => void loadFirstYearMeta()}
                className="px-3 py-1.5 rounded-sm border border-light-outline-variant bg-light-surface-container-low text-light-primary font-label text-label-sm cursor-pointer disabled:opacity-60"
              >
                {fyBatchesLoading ? 'Loading...' : 'Refresh'}
              </button>
            </div>

            {fyBatches.length === 0 ? (
              <p className="font-body text-body-md text-light-on-surface-variant py-2">
                No first-year bulk upload batches recorded yet.
              </p>
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full border-collapse text-left">
                  <thead>
                    <tr className="bg-light-surface-container-low border-b border-light-outline-variant">
                      <th className="px-3 py-2 font-label text-label-sm uppercase text-light-on-surface-variant">File Name</th>
                      <th className="px-3 py-2 font-label text-label-sm uppercase text-light-on-surface-variant text-right">Imported</th>
                      <th className="px-3 py-2 font-label text-label-sm uppercase text-light-on-surface-variant">Uploaded By</th>
                      <th className="px-3 py-2 font-label text-label-sm uppercase text-light-on-surface-variant">Date</th>
                      <th className="px-3 py-2 font-label text-label-sm uppercase text-light-on-surface-variant">Status</th>
                      <th className="px-3 py-2 font-label text-label-sm uppercase text-light-on-surface-variant text-right">Action</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-light-outline-variant font-body text-body-sm">
                    {fyBatches.map((b) => (
                      <tr key={b.id}>
                        <td className="px-3 py-2 font-mono text-mono-sm text-light-on-surface">{b.fileName}</td>
                        <td className="px-3 py-2 font-mono text-mono-sm text-right tabular-nums">{b.importedCount}</td>
                        <td className="px-3 py-2">{b.createdBy}</td>
                        <td className="px-3 py-2 font-mono text-mono-sm tabular-nums">
                          {new Date(b.createdAt).toLocaleString('en-IN')}
                        </td>
                        <td className="px-3 py-2">
                          {b.undoneAt ? (
                            <span className="inline-flex items-center px-2 py-0.5 rounded-xs bg-slate-100 border border-slate-300 text-slate-700 font-label text-label-sm">
                              Undone by {b.undoneBy || 'staff'}
                            </span>
                          ) : (
                            <span className="inline-flex items-center px-2 py-0.5 rounded-xs bg-success-container text-on-success-container font-label text-label-sm">
                              Active
                            </span>
                          )}
                        </td>
                        <td className="px-3 py-2 text-right">
                          {!b.undoneAt ? (
                            <button
                              type="button"
                              disabled={undoingBatchId === b.id}
                              onClick={() => {
                                setUndoConfirmBatch(b);
                                setUndoReason('');
                              }}
                              className="px-2.5 py-1 rounded-xs border border-red-300 bg-red-50 text-red-900 hover:bg-red-100 font-label text-label-sm cursor-pointer disabled:opacity-50"
                            >
                              Undo Batch
                            </button>
                          ) : (
                            <span className="text-xs text-light-on-surface-variant">{b.undoReason || '—'}</span>
                          )}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </section>

          {undoConfirmBatch && (
            <div
              role="dialog"
              aria-modal="true"
              aria-label="Confirm Undo First-Year Upload Batch"
              className="fixed inset-0 z-50 bg-black/50 flex items-center justify-center p-4"
            >
              <div className="w-full max-w-md rounded-sm bg-light-surface-container-lowest border border-light-outline-variant p-5 flex flex-col gap-3">
                <h3 className="font-title text-title-md text-light-on-surface">
                  Undo First-Year Upload Batch?
                </h3>
                <p className="font-body text-body-sm text-light-on-surface-variant">
                  This removes the <strong>{undoConfirmBatch.importedCount}</strong> student record(s) added from{' '}
                  <span className="font-mono">{undoConfirmBatch.fileName}</span> and unlinks any fee receipts matched to them.
                </p>
                <label className="flex flex-col gap-1">
                  <span className="font-label text-label-sm text-light-on-surface-variant">
                    Reason (Optional)
                  </span>
                  <input
                    type="text"
                    value={undoReason}
                    onChange={(e) => setUndoReason(e.target.value)}
                    placeholder="e.g. Uploaded wrong batch spreadsheet"
                    className="px-3 py-2 rounded-sm border border-light-outline-variant bg-white font-body text-body-sm"
                  />
                </label>
                <div className="flex justify-end gap-2 pt-2">
                  <button
                    type="button"
                    onClick={() => setUndoConfirmBatch(null)}
                    className="px-3 py-1.5 rounded-sm border border-light-outline-variant font-label text-label-md cursor-pointer"
                  >
                    Cancel
                  </button>
                  <button
                    type="button"
                    disabled={undoingBatchId === undoConfirmBatch.id}
                    onClick={() => void handleUndoFirstYearBatch()}
                    className="px-4 py-1.5 rounded-sm bg-red-700 text-white font-label text-label-md cursor-pointer disabled:opacity-50"
                  >
                    {undoingBatchId === undoConfirmBatch.id ? 'Undoing...' : 'Confirm Undo'}
                  </button>
                </div>
              </div>
            </div>
          )}
        </div>
      ) : activeTab === 'reg-no-mapping' ? (
        <div className="flex flex-col gap-gutter-md">
          <section className="bg-light-surface-container-lowest border border-light-outline-variant rounded p-gutter-md flex flex-col gap-gutter-md">
            <header className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-gutter-sm pb-gutter-sm border-b border-light-outline-variant">
              <div>
                <h2 className="font-title text-title-md text-light-on-surface">
                  Bulk Map University Register Numbers
                </h2>
                <p className="font-body text-body-md text-light-on-surface-variant">
                  Upload AKNU&apos;s newly allotted Register Numbers and match pending students via Admission Number, Aadhaar, or Name + Father&apos;s Name + DOB. All existing Aadhaar and Admission aliases remain preserved.
                </p>
              </div>
              <div className="flex flex-wrap items-center gap-gutter-sm shrink-0">
                {pendingRegNoCount > 0 && (
                  <button
                    type="button"
                    onClick={() => {
                      const count = downloadPendingRegNoAlphabeticalWorksheet(students);
                      if (count > 0) {
                        showToast(
                          `Exported ${count} pending student(s) in A–Z name order with YY90297/YY90296 format.`,
                        );
                      }
                    }}
                    className="inline-flex items-center gap-gutter-xs px-4 py-2 rounded-sm bg-light-surface-container-lowest text-light-primary border border-light-outline-variant hover:bg-light-surface-container-low font-label text-label-lg cursor-pointer"
                  >
                    <span className="material-symbols-outlined text-[18px]" aria-hidden="true">
                      sort_by_alpha
                    </span>
                    <span>Pending A–Z Sheet ({pendingRegNoCount})</span>
                  </button>
                )}
                <button
                  type="button"
                  onClick={() => {
                    downloadRegNoMappingTemplate();
                    showToast('Downloaded rgil-reg-no-mapping-template.xlsx');
                  }}
                  className="inline-flex items-center gap-gutter-xs px-4 py-2 rounded-sm bg-light-surface-container-lowest text-light-primary border border-light-outline-variant hover:bg-light-surface-container-low font-label text-label-lg cursor-pointer"
                >
                  <span className="material-symbols-outlined text-[18px]" aria-hidden="true">
                    download
                  </span>
                  <span>Download Mapping Template</span>
                </button>
              </div>
            </header>

            <label
              onDragOver={(e) => e.preventDefault()}
              onDrop={(e) => {
                e.preventDefault();
                const dropped = e.dataTransfer.files?.[0];
                if (dropped) void handleMapFilePicked(dropped);
              }}
              className="border-2 border-dashed border-light-outline-variant rounded bg-light-surface-container-low hover:border-light-primary hover:bg-light-surface-container p-8 flex flex-col items-center justify-center gap-gutter-xs text-center cursor-pointer transition-colors duration-state-change"
            >
              <span
                className="material-symbols-outlined text-light-primary text-[32px]"
                aria-hidden="true"
              >
                fact_check
              </span>
              <span className="font-title text-title-md text-light-on-surface">
                {mapPreviewing
                  ? 'Matching students & checking conflicts...'
                  : mapFile
                    ? mapFile.name
                    : 'Drop the Register Number allotment sheet here'}
              </span>
              <span className="font-body text-body-md text-light-on-surface-variant">
                {mapFile
                  ? `${Math.max(1, Math.round(mapFile.size / 1024))} KB selected · .xlsx, .xls, or .csv`
                  : 'Columns: register_no + at least one of admission_no, aadhaar, or (name + father_name + dob)'}
              </span>
              <input
                type="file"
                accept=".xlsx,.xls,.csv"
                onChange={(e) => {
                  const picked = e.target.files?.[0] || null;
                  e.target.value = '';
                  void handleMapFilePicked(picked);
                }}
                className="hidden"
              />
            </label>

            {mapSummary && (
              <div className="px-3.5 py-2.5 rounded-sm bg-success-container text-on-success-container font-label text-label-md">
                {mapSummary}
              </div>
            )}

            {mapPreview && (
              <div className="flex flex-col gap-gutter-sm">
                <div className="flex flex-wrap items-center justify-between gap-gutter-sm p-3 rounded-sm bg-light-surface-container-low border border-light-outline-variant">
                  <div className="flex flex-wrap items-center gap-1.5 font-label text-label-sm tabular-nums">
                    <span className="px-2.5 py-1 rounded-xs bg-white border border-light-outline-variant text-light-on-surface">
                      Total: {mapPreview.totalRows}
                    </span>
                    <span className="px-2.5 py-1 rounded-xs bg-success-container text-on-success-container">
                      Matched: {mapPreview.matchedCount}
                    </span>
                    {mapPreview.alreadyHasRegNoCount > 0 && (
                      <span className="px-2.5 py-1 rounded-xs bg-slate-100 border border-slate-300 text-slate-800">
                        Already Mapped: {mapPreview.alreadyHasRegNoCount}
                      </span>
                    )}
                    {mapPreview.ambiguousCount > 0 && (
                      <span className="px-2.5 py-1 rounded-xs bg-warning-container text-on-warning-container">
                        Ambiguous: {mapPreview.ambiguousCount}
                      </span>
                    )}
                    {mapPreview.notFoundCount > 0 && (
                      <span className="px-2.5 py-1 rounded-xs bg-warning-container text-on-warning-container">
                        Not Found: {mapPreview.notFoundCount}
                      </span>
                    )}
                    {mapPreview.duplicateRegNoCount > 0 && (
                      <span className="px-2.5 py-1 rounded-xs bg-light-error-container text-light-on-error-container">
                        Duplicate RegNo: {mapPreview.duplicateRegNoCount}
                      </span>
                    )}
                    {mapPreview.invalidFormatCount > 0 && (
                      <span className="px-2.5 py-1 rounded-xs bg-light-error-container text-light-on-error-container">
                        Invalid Format: {mapPreview.invalidFormatCount}
                      </span>
                    )}
                  </div>

                  <div className="flex flex-wrap items-center gap-gutter-sm">
                    {mapPreview.rows.some((r) => r.status !== 'matched') && (
                      <button
                        type="button"
                        onClick={() => {
                          exportRegNoMappingFailuresExcel(mapPreview.rows);
                          showToast('Downloaded non-matched / conflict mapping rows.');
                        }}
                        className="inline-flex items-center gap-1 px-3 py-1.5 rounded-sm border border-light-outline-variant bg-white text-light-on-surface hover:bg-light-surface-container-low font-label text-label-sm cursor-pointer"
                      >
                        <span className="material-symbols-outlined text-[16px]" aria-hidden="true">
                          download
                        </span>
                        <span>Download Non-Matched Report</span>
                      </button>
                    )}
                    {mapRawRows.length > 0 && (
                      <button
                        type="button"
                        disabled={mapApplying || mapPreview.matchedCount === 0}
                        onClick={() => void handleConfirmMapApply()}
                        className="px-4 py-2 rounded-sm bg-light-primary text-light-on-primary hover:bg-light-primary-container font-label text-label-lg cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed"
                      >
                        {mapApplying
                          ? 'Mapping Register Numbers...'
                          : `Confirm & Map ${mapPreview.matchedCount} Student${mapPreview.matchedCount === 1 ? '' : 's'}`}
                      </button>
                    )}
                  </div>
                </div>

                <div className="border border-light-outline-variant rounded overflow-hidden">
                  <div className="max-h-96 overflow-auto">
                    <table className="w-full border-collapse text-left">
                      <thead className="sticky top-0 bg-light-surface-container-low border-b border-light-outline-variant">
                        <tr>
                          <th className="px-3 py-2 font-label text-label-sm uppercase text-light-on-surface-variant">#</th>
                          <th className="px-3 py-2 font-label text-label-sm uppercase text-light-on-surface-variant">Status</th>
                          <th className="px-3 py-2 font-label text-label-sm uppercase text-light-on-surface-variant">Register No</th>
                          <th className="px-3 py-2 font-label text-label-sm uppercase text-light-on-surface-variant">Admission No</th>
                          <th className="px-3 py-2 font-label text-label-sm uppercase text-light-on-surface-variant">Aadhaar</th>
                          <th className="px-3 py-2 font-label text-label-sm uppercase text-light-on-surface-variant">Matched Student</th>
                          <th className="px-3 py-2 font-label text-label-sm uppercase text-light-on-surface-variant">Notes / Reason</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-light-outline-variant font-body text-body-sm">
                        {mapPreview.rows.map((row) => (
                          <tr
                            key={row.rowNumber}
                            className={
                              row.status === 'invalid_format' || row.status === 'duplicate_reg_no'
                                ? 'bg-light-error-container/35'
                                : row.status === 'ambiguous' || row.status === 'not_found'
                                  ? 'bg-warning-container/30'
                                  : row.status === 'already_has_reg_no'
                                    ? 'bg-slate-50'
                                    : ''
                            }
                          >
                            <td className="px-3 py-2 font-mono text-mono-sm tabular-nums">{row.rowNumber}</td>
                            <td className="px-3 py-2 whitespace-nowrap">
                              <span
                                className={`inline-flex items-center px-2 py-0.5 rounded-xs font-label text-label-sm ${
                                  row.status === 'matched'
                                    ? 'bg-success-container text-on-success-container'
                                    : row.status === 'already_has_reg_no'
                                      ? 'bg-slate-100 border border-slate-300 text-slate-800'
                                      : row.status === 'duplicate_reg_no' || row.status === 'invalid_format'
                                        ? 'bg-light-error-container text-light-on-error-container'
                                        : 'bg-warning-container text-on-warning-container'
                                }`}
                              >
                                {row.status.replace(/_/g, ' ')}
                              </span>
                            </td>
                            <td className="px-3 py-2 font-mono text-mono-sm text-light-primary whitespace-nowrap">
                              {row.registerNo || '—'}
                            </td>
                            <td className="px-3 py-2 font-mono text-mono-sm whitespace-nowrap">
                              {row.admissionNo || '—'}
                            </td>
                            <td className="px-3 py-2 font-mono text-mono-sm whitespace-nowrap">
                              {row.aadhaarMasked || '—'}
                            </td>
                            <td className="px-3 py-2">
                              {row.matchedStudentName ? (
                                <span>
                                  <strong>{row.matchedStudentName}</strong>
                                  {row.course ? ` · ${row.course}` : ''}
                                  {row.batch ? ` · ${row.batch}` : ''}
                                  {row.existingRegNo ? ` (Has: ${row.existingRegNo})` : ''}
                                </span>
                              ) : (
                                row.fullName || '—'
                              )}
                            </td>
                            <td className="px-3 py-2 text-xs">{row.reason}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                </div>
              </div>
            )}
          </section>

          {/* Recent Register Number Mapping Batches */}
          <section className="bg-light-surface-container-lowest border border-light-outline-variant rounded p-gutter-md flex flex-col gap-gutter-sm">
            <div className="flex items-center justify-between gap-gutter-sm pb-gutter-xs border-b border-light-outline-variant">
              <div>
                <h2 className="font-title text-title-md text-light-on-surface">
                  Recent Register-Number Mapping Batches
                </h2>
                <p className="font-body text-body-sm text-light-on-surface-variant">
                  Undo a mapping batch to restore previous blank Register Numbers (blocked only if an active Issued acknowledgement already uses the newly mapped Register Number).
                </p>
              </div>
              <button
                type="button"
                disabled={mapBatchesLoading}
                onClick={() => void loadMapMeta()}
                className="px-3 py-1.5 rounded-sm border border-light-outline-variant bg-light-surface-container-low text-light-primary font-label text-label-sm cursor-pointer disabled:opacity-60"
              >
                {mapBatchesLoading ? 'Loading...' : 'Refresh'}
              </button>
            </div>

            {mapBatches.length === 0 ? (
              <p className="font-body text-body-md text-light-on-surface-variant py-2">
                No Register Number mapping batches recorded yet.
              </p>
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full border-collapse text-left">
                  <thead>
                    <tr className="bg-light-surface-container-low border-b border-light-outline-variant">
                      <th className="px-3 py-2 font-label text-label-sm uppercase text-light-on-surface-variant">File Name</th>
                      <th className="px-3 py-2 font-label text-label-sm uppercase text-light-on-surface-variant text-right">Mapped</th>
                      <th className="px-3 py-2 font-label text-label-sm uppercase text-light-on-surface-variant">Uploaded By</th>
                      <th className="px-3 py-2 font-label text-label-sm uppercase text-light-on-surface-variant">Date</th>
                      <th className="px-3 py-2 font-label text-label-sm uppercase text-light-on-surface-variant">Status</th>
                      <th className="px-3 py-2 font-label text-label-sm uppercase text-light-on-surface-variant text-right">Action</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-light-outline-variant font-body text-body-sm">
                    {mapBatches.map((b) => (
                      <tr key={b.id}>
                        <td className="px-3 py-2 font-mono text-mono-sm text-light-on-surface">{b.fileName}</td>
                        <td className="px-3 py-2 font-mono text-mono-sm text-right tabular-nums">{b.matchedCount}</td>
                        <td className="px-3 py-2">{b.createdBy}</td>
                        <td className="px-3 py-2 font-mono text-mono-sm tabular-nums">
                          {new Date(b.createdAt).toLocaleString('en-IN')}
                        </td>
                        <td className="px-3 py-2">
                          {b.undoneAt ? (
                            <span className="inline-flex items-center px-2 py-0.5 rounded-xs bg-slate-100 border border-slate-300 text-slate-700 font-label text-label-sm">
                              Undone by {b.undoneBy || 'staff'}
                            </span>
                          ) : (
                            <span className="inline-flex items-center px-2 py-0.5 rounded-xs bg-success-container text-on-success-container font-label text-label-sm">
                              Active
                            </span>
                          )}
                        </td>
                        <td className="px-3 py-2 text-right">
                          {!b.undoneAt ? (
                            <button
                              type="button"
                              disabled={undoingMapBatchId === b.id}
                              onClick={() => {
                                setUndoConfirmMapBatch(b);
                                setUndoMapReason('');
                              }}
                              className="px-2.5 py-1 rounded-xs border border-red-300 bg-red-50 text-red-900 hover:bg-red-100 font-label text-label-sm cursor-pointer disabled:opacity-50"
                            >
                              Undo Mapping
                            </button>
                          ) : (
                            <span className="text-xs text-light-on-surface-variant">{b.undoReason || '—'}</span>
                          )}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </section>

          {undoConfirmMapBatch && (
            <div
              role="dialog"
              aria-modal="true"
              aria-label="Confirm Undo Register Number Mapping Batch"
              className="fixed inset-0 z-50 bg-black/50 flex items-center justify-center p-4"
            >
              <div className="w-full max-w-md rounded-sm bg-light-surface-container-lowest border border-light-outline-variant p-5 flex flex-col gap-3">
                <h3 className="font-title text-title-md text-light-on-surface">
                  Undo Register Number Mapping Batch?
                </h3>
                <p className="font-body text-body-sm text-light-on-surface-variant">
                  This clears the Register Numbers assigned to <strong>{undoConfirmMapBatch.matchedCount}</strong> student(s) from{' '}
                  <span className="font-mono">{undoConfirmMapBatch.fileName}</span> and restores their pending status.
                </p>
                <label className="flex flex-col gap-1">
                  <span className="font-label text-label-sm text-light-on-surface-variant">
                    Reason (Optional)
                  </span>
                  <input
                    type="text"
                    value={undoMapReason}
                    onChange={(e) => setUndoMapReason(e.target.value)}
                    placeholder="e.g. Uploaded incorrect batch mapping"
                    className="px-3 py-2 rounded-sm border border-light-outline-variant bg-white font-body text-body-sm"
                  />
                </label>
                <div className="flex justify-end gap-2 pt-2">
                  <button
                    type="button"
                    onClick={() => setUndoConfirmMapBatch(null)}
                    className="px-3 py-1.5 rounded-sm border border-light-outline-variant font-label text-label-md cursor-pointer"
                  >
                    Cancel
                  </button>
                  <button
                    type="button"
                    disabled={undoingMapBatchId === undoConfirmMapBatch.id}
                    onClick={() => void handleUndoMapBatch()}
                    className="px-4 py-1.5 rounded-sm bg-red-700 text-white font-label text-label-md cursor-pointer disabled:opacity-50"
                  >
                    {undoingMapBatchId === undoConfirmMapBatch.id ? 'Undoing...' : 'Confirm Undo'}
                  </button>
                </div>
              </div>
            </div>
          )}
        </div>
      ) : (
        <section
          aria-label="Upload steps"
          className="grid grid-cols-1 lg:grid-cols-2 gap-gutter-md items-stretch"
        >
          {/* Step 1: Student Data */}
          <article className="bg-light-surface-container-lowest border border-light-outline-variant rounded p-gutter-md flex flex-col justify-between gap-gutter-md h-full">
            <div className="flex flex-col gap-gutter-md">
              <header className="flex items-center gap-gutter-sm">
                <span className="w-7 h-7 rounded-full bg-light-primary text-light-on-primary flex items-center justify-center font-label text-label-md shrink-0">
                  1
                </span>
                <div>
                  <h2 className="font-title text-title-md text-light-on-surface">Student data</h2>
                  <p className="font-body text-body-md text-light-on-surface-variant">
                    One row per student using admission form columns
                  </p>
                </div>
              </header>

              <label
                onDragOver={(e) => e.preventDefault()}
                onDrop={(e) => {
                  e.preventDefault();
                  const dropped = e.dataTransfer.files?.[0];
                  if (dropped) setStudentFile(dropped);
                }}
                className="border-2 border-dashed border-light-outline-variant rounded bg-light-surface-container-low hover:border-light-primary hover:bg-light-surface-container p-8 flex flex-col items-center justify-center gap-gutter-xs text-center cursor-pointer transition-colors duration-state-change"
              >
                <span
                  className="material-symbols-outlined text-light-primary text-[32px]"
                  aria-hidden="true"
                >
                  upload_file
                </span>
                <span className="font-title text-title-md text-light-on-surface">
                  {studentFile ? studentFile.name : 'Drop the students file here'}
                </span>
                <span className="font-body text-body-md text-light-on-surface-variant">
                  {studentFile
                    ? `${Math.max(1, Math.round(studentFile.size / 1024))} KB ready to import`
                    : 'or click to choose .xlsx, .xls, or .csv'}
                </span>
                <input
                  type="file"
                  accept=".xlsx,.xls,.csv"
                  onChange={(e) => setStudentFile(e.target.files?.[0] || null)}
                  className="hidden"
                />
              </label>

              <p className="font-body text-body-md text-light-on-surface-variant">
                Required columns:{' '}
                <span className="font-mono text-mono-md text-light-primary">Register Number</span> and{' '}
                <span className="font-mono text-mono-md text-light-primary">
                  FULL NAME AS PER SSC
                </span>
                . Supports both the updated RGIL template and Google Form response sheets.
              </p>

              {studentSummary && (
                <div className="px-3 py-2 rounded-sm bg-success-container text-on-success-container font-label text-label-md">
                  {studentSummary}
                </div>
              )}
            </div>

            <footer className="pt-gutter-sm border-t border-light-outline-variant flex flex-wrap items-center gap-gutter-sm">
              <button
                type="button"
                onClick={handleUploadStudents}
                disabled={uploadingStudents}
                className="inline-flex items-center gap-gutter-xs px-4 py-2 rounded-sm bg-light-primary text-light-on-primary hover:bg-light-primary-container font-label text-label-lg cursor-pointer disabled:opacity-60"
              >
                {uploadingStudents ? 'Uploading...' : 'Upload students'}
              </button>
              <button
                type="button"
                onClick={() => {
                  downloadStudentsTemplate();
                  showToast('Downloaded rgil-students-template.xlsx');
                }}
                className="inline-flex items-center gap-gutter-xs px-4 py-2 rounded-sm bg-light-surface-container-lowest text-light-primary border border-light-outline-variant hover:bg-light-surface-container-low font-label text-label-lg cursor-pointer"
              >
                Download template
              </button>
            </footer>
          </article>

          {/* Step 2: Results */}
          <article className="bg-light-surface-container-lowest border border-light-outline-variant rounded p-gutter-md flex flex-col justify-between gap-gutter-md h-full">
            <div className="flex flex-col gap-gutter-md">
              <header className="flex items-center gap-gutter-sm">
                <span className="w-7 h-7 rounded-full bg-success text-on-success flex items-center justify-center font-label text-label-md shrink-0">
                  2
                </span>
                <div>
                  <h2 className="font-title text-title-md text-light-on-surface">Results</h2>
                  <p className="font-body text-body-md text-light-on-surface-variant">
                    One row per student per paper (use AB for absent)
                  </p>
                </div>
              </header>

              <label
                onDragOver={(e) => e.preventDefault()}
                onDrop={(e) => {
                  e.preventDefault();
                  const dropped = e.dataTransfer.files?.[0];
                  if (dropped) setResultsFile(dropped);
                }}
                className="border-2 border-dashed border-light-outline-variant rounded bg-light-surface-container-low hover:border-light-primary hover:bg-light-surface-container p-8 flex flex-col items-center justify-center gap-gutter-xs text-center cursor-pointer transition-colors duration-state-change"
              >
                <span
                  className="material-symbols-outlined text-success text-[32px]"
                  aria-hidden="true"
                >
                  upload_file
                </span>
                <span className="font-title text-title-md text-light-on-surface">
                  {resultsFile ? resultsFile.name : 'Drop the results file here'}
                </span>
                <span className="font-body text-body-md text-light-on-surface-variant">
                  {resultsFile
                    ? `${Math.max(1, Math.round(resultsFile.size / 1024))} KB ready to import`
                    : 'or click to choose .xlsx, .xls, or .csv'}
                </span>
                <input
                  type="file"
                  accept=".xlsx,.xls,.csv"
                  onChange={(e) => setResultsFile(e.target.files?.[0] || null)}
                  className="hidden"
                />
              </label>

              <p className="font-body text-body-md text-light-on-surface-variant">
                Columns:{' '}
                <span className="font-mono text-mono-md text-light-primary">
                  regNo, semester, paperNo, marks, status, session
                </span>
              </p>

              {resultsSummary && (
                <div className="px-3 py-2 rounded-sm bg-success-container text-on-success-container font-label text-label-md">
                  {resultsSummary}
                </div>
              )}
            </div>

            <footer className="pt-gutter-sm border-t border-light-outline-variant flex flex-wrap items-center gap-gutter-sm">
              <button
                type="button"
                onClick={handleUploadResults}
                disabled={uploadingResults}
                className="inline-flex items-center gap-gutter-xs px-4 py-2 rounded-sm bg-success text-on-success font-label text-label-lg cursor-pointer disabled:opacity-60"
              >
                {uploadingResults ? 'Uploading...' : 'Upload results'}
              </button>
              <button
                type="button"
                onClick={() => {
                  downloadResultsTemplate();
                  showToast('Downloaded rgil-results-template.xlsx');
                }}
                className="inline-flex items-center gap-gutter-xs px-4 py-2 rounded-sm bg-light-surface-container-lowest text-light-primary border border-light-outline-variant hover:bg-light-surface-container-low font-label text-label-lg cursor-pointer"
              >
                Download template
              </button>
            </footer>
          </article>
        </section>
      )}
    </div>
  );
};
