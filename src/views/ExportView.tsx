import React from 'react';
import { useRecords } from '../context/RecordsContext';
import { exportFullWorkbook } from '../utils/spreadsheet';

export const ExportView: React.FC = () => {
  const { activeStudents, results, metrics, showToast, hasPermission } = useRecords();
  const canExport = hasPermission('canExport');

  const handleDownload = () => {
    if (!canExport) return;
    exportFullWorkbook(activeStudents, results);
    showToast('Downloaded results-export.xlsx');
  };

  return (
    <div className="flex flex-col gap-gutter-md">
      <header className="pb-gutter-sm border-b border-light-outline-variant">
        <h1 className="font-headline text-headline-lg text-light-on-surface text-balance">Export</h1>
        <p className="font-body text-body-md text-light-on-surface-variant text-pretty max-w-prose">
          Download everything as one Excel workbook containing Students, Results, and Summary sheets.
        </p>
      </header>

      {!canExport ? (
        <section className="bg-light-surface-container-lowest border border-light-outline-variant rounded p-gutter-lg flex items-start gap-gutter-md">
          <span className="material-symbols-outlined text-light-on-surface-variant text-[24px] shrink-0" aria-hidden="true">
            lock
          </span>
          <div className="flex flex-col gap-gutter-xs">
            <h2 className="font-title text-title-md text-light-on-surface">Export permission required</h2>
            <p className="font-body text-body-md text-light-on-surface-variant">
              Your account is currently in supervise mode for exports. Ask the Super Admin to grant Export access for your account.
            </p>
          </div>
        </section>
      ) : (
        <section
          aria-label="Full workbook export"
          className="bg-light-surface-container-lowest border border-light-outline-variant rounded p-gutter-md flex flex-col gap-gutter-md"
        >
          <header>
            <h2 className="font-title text-title-md text-light-on-surface">Complete institutional workbook</h2>
            <p className="font-body text-body-md text-light-on-surface-variant">
              Three structured worksheets formatted for AKNU registrar audits
            </p>
          </header>

          <div className="grid grid-cols-1 md:grid-cols-3 gap-gutter-md">
            <div className="bg-light-surface-container-low rounded-sm p-gutter-md flex flex-col gap-gutter-xs">
              <span className="font-title text-title-md text-light-on-surface">1. Students</span>
              <span className="font-body text-body-md text-light-on-surface-variant">
                Admission form columns with Aadhaar masked
              </span>
              <span className="font-mono text-mono-md text-light-primary tabular-nums">
                {metrics.totalEnrolled.toLocaleString()} rows
              </span>
            </div>
            <div className="bg-light-surface-container-low rounded-sm p-gutter-md flex flex-col gap-gutter-xs">
              <span className="font-title text-title-md text-light-on-surface">2. Results</span>
              <span className="font-body text-body-md text-light-on-surface-variant">
                Every paper attempt, marks, grade, and mode
              </span>
              <span className="font-mono text-mono-md text-light-primary tabular-nums">
                {metrics.totalPapers.toLocaleString()} rows
              </span>
            </div>
            <div className="bg-light-surface-container-low rounded-sm p-gutter-md flex flex-col gap-gutter-xs">
              <span className="font-title text-title-md text-light-on-surface">3. Summary</span>
              <span className="font-body text-body-md text-light-on-surface-variant">
                Arrears count, CGPA, percentage, and class
              </span>
              <span className="font-mono text-mono-md text-light-primary tabular-nums">
                {metrics.totalEnrolled.toLocaleString()} rows
              </span>
            </div>
          </div>

          <footer className="pt-gutter-sm border-t border-light-outline-variant flex flex-wrap items-center justify-between gap-gutter-md">
            <button
              type="button"
              onClick={handleDownload}
              className="inline-flex items-center gap-gutter-sm px-4 py-2 rounded-sm bg-light-primary text-light-on-primary hover:bg-light-primary-container font-label text-label-lg cursor-pointer"
            >
              <span className="material-symbols-outlined text-[18px]" aria-hidden="true">
                download
              </span>
              <span>Download results-export.xlsx</span>
            </button>
            <span className="font-body text-body-md text-light-on-surface-variant">
              For filtered subsets, use Export list in Students or Results.
            </span>
          </footer>
        </section>
      )}
    </div>
  );
};
