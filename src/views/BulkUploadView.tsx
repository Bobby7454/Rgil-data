import React, { useEffect, useMemo, useState } from 'react';
import { FileCheck2, Images, Lock, Table } from 'lucide-react';
import { BulkPhotoUploadPanel } from '../components/BulkPhotoUploadPanel';
import { ReadmissionOrderPanel } from '../components/ReadmissionOrderPanel';
import { useRecords } from '../context/RecordsContext';
import { parseEnumParam } from '../utils/navigationState';
import {
  downloadResultsTemplate,
  downloadStudentsTemplate,
  parseSpreadsheetFile,
} from '../utils/spreadsheet';

const VALID_UPLOAD_TABS = ['spreadsheets', 'photos', 'readmission'] as const;

export const BulkUploadView: React.FC = () => {
  const {
    bulkImportStudents,
    bulkImportResults,
    showToast,
    hasPermission,
    currentRoute,
    updateRouteQuery,
  } = useRecords();
  const canBulkUpload = hasPermission('canBulkUpload');
  const canProcessReadmissions = hasPermission('canEdit') || hasPermission('canBulkUpload');

  const qObj = useMemo(
    () => (currentRoute.routeKey === 'upload' ? currentRoute.query : {}),
    [currentRoute.routeKey, currentRoute.query],
  );
  const defaultTab: 'spreadsheets' | 'photos' | 'readmission' =
    !canBulkUpload && canProcessReadmissions ? 'readmission' : 'spreadsheets';
  const activeTab = parseEnumParam(qObj.tab, VALID_UPLOAD_TABS, defaultTab);

  // Consume optional session hint (e.g. from StudentDetails button) cleanly into URL query
  useEffect(() => {
    if (currentRoute.routeKey !== 'upload' || qObj.tab) return;
    try {
      const hint = window.sessionStorage.getItem('rgil_upload_tab');
      if (hint === 'readmission' || hint === 'photos') {
        window.sessionStorage.removeItem('rgil_upload_tab');
        if (canProcessReadmissions) {
          updateRouteQuery({ ...qObj, tab: hint });
        }
      }
    } catch {
      // ignore storage restrictions
    }
  }, [canProcessReadmissions, currentRoute.routeKey, qObj, updateRouteQuery]);

  const setActiveTab = (next: 'spreadsheets' | 'photos' | 'readmission') => {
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
            Upload student rosters, examination results spreadsheets, or official AKNU CDC Readmission / On-TC proceedings documents.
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
