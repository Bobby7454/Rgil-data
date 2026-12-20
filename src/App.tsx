/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */
import React, { useState } from 'react';
import { AccountCredentialsModal } from './components/AccountCredentialsModal';
import { ErrorBoundary } from './components/ErrorBoundary';
import { LocalLlmPanel } from './components/LocalLlmPanel';
import { WorkspaceLoadingBanner } from './components/RecordsLoadingState';
import { Sidebar } from './components/Sidebar';
import { RecordsProvider, useRecords } from './context/RecordsContext';
import { AnalyticsReportView } from './views/AnalyticsReportView';
import { AutomationView } from './views/AutomationView';
import { BulkUploadView } from './views/BulkUploadView';
import { CorrectionsView } from './views/CorrectionsView';
import { DashboardView } from './views/DashboardView';
import { ExamsView } from './views/ExamsView';
import { ExportView } from './views/ExportView';
import { FetchAknuView } from './views/FetchAknuView';
import { LoginView } from './views/LoginView';
import { ResultsView } from './views/ResultsView';
import { StudentDetailsView } from './views/StudentDetailsView';
import { StudentsView } from './views/StudentsView';
import { UsersAccessView } from './views/UsersAccessView';

const WorkspaceShell: React.FC = () => {
  const { authReady, isLoadingRecords, user, currentPage, currentRoute, toast } = useRecords();
  const [dismissedForceBanner, setDismissedForceBanner] = useState(false);
  const [credentialsOpen, setCredentialsOpen] = useState(false);

  if (!authReady) {
    return (
      <div className="min-h-screen flex items-center justify-center bg-light-background text-light-on-background font-body">
        <div className="flex items-center gap-gutter-sm px-4 py-3 rounded-sm bg-light-surface-container-lowest border border-light-outline-variant">
          <div className="w-7 h-7 rounded-sm bg-light-primary text-light-on-primary flex items-center justify-center">
            <span className="material-symbols-outlined text-[16px]" aria-hidden="true">
              balance
            </span>
          </div>
          <span className="font-label text-label-lg text-light-on-surface">
            Connecting to RGIL records server...
          </span>
        </div>
      </div>
    );
  }

  if (!user) {
    return (
      <>
        <LoginView />
        {toast && (
          <div
            role="status"
            aria-live="polite"
            className="fixed bottom-5 right-5 z-50 px-4 py-2.5 rounded-sm bg-light-inverse-surface text-light-inverse-on-surface border border-light-outline-variant shadow-md font-label text-label-md no-print"
          >
            {toast}
          </div>
        )}
      </>
    );
  }

  const renderView = () => {
    switch (currentPage) {
      case 'dashboard':
        return <DashboardView />;
      case 'analytics':
        return <AnalyticsReportView />;
      case 'students':
        return <StudentsView />;
      case 'student-details':
        return <StudentDetailsView />;
      case 'results':
        return <ResultsView />;
      case 'exams':
        return <ExamsView initialSection={currentRoute.examSection} />;
      case 'exam-fees':
        return <ExamsView initialSection="fee-ledger" />;
      case 'automation':
        return <AutomationView />;
      case 'local-ai':
        return (
          <div className="flex flex-col gap-gutter-md">
            <header className="pb-gutter-sm border-b border-light-outline-variant">
              <h1 className="font-headline text-headline-lg text-light-on-surface text-balance">
                RGIL Offline AI Assistant
              </h1>
              <p className="font-body text-body-md text-light-on-surface-variant mt-0.5 text-pretty">
                Ask natural-language questions about curriculum, legal concepts, student records, examination analytics, or uploaded documents — powered locally by Ollama (Qwen3.5 4B) and offline SQLite RAG.
              </p>
            </header>
            <LocalLlmPanel />
          </div>
        );
      case 'corrections':
        return <CorrectionsView />;
      case 'upload':
        return <BulkUploadView />;
      case 'aknu':
        return <FetchAknuView />;
      case 'export':
        return <ExportView />;
      case 'users':
        return <UsersAccessView />;
      default:
        return <DashboardView />;
    }
  };

  return (
    <div className="min-h-screen flex flex-col lg:flex-row bg-light-background text-light-on-background font-body antialiased">
      <Sidebar />
      <main className="flex-1 min-w-0 p-gutter-lg max-w-[1440px] flex flex-col gap-gutter-md">
        {user.mustChangePassword && !dismissedForceBanner && (
          <div
            role="alert"
            className="px-4 py-3 rounded-sm bg-warning-container border border-warning text-on-warning-container flex flex-wrap items-center justify-between gap-gutter-sm no-print"
          >
            <div className="flex items-center gap-gutter-sm">
              <span className="material-symbols-outlined text-[20px] shrink-0" aria-hidden="true">
                key
              </span>
              <span className="font-body text-body-md">
                <strong>Action recommended:</strong> You are signed in with a temporary or initial password. Update your credentials now to secure your account.
              </span>
            </div>
            <div className="flex items-center gap-gutter-xs shrink-0">
              <button
                type="button"
                onClick={() => setCredentialsOpen(true)}
                className="px-3 py-1.5 rounded-sm bg-light-primary text-light-on-primary font-label text-label-md cursor-pointer"
              >
                Update credentials
              </button>
              <button
                type="button"
                onClick={() => setDismissedForceBanner(true)}
                className="px-2.5 py-1.5 rounded-sm border border-warning/40 text-on-warning-container font-label text-label-md cursor-pointer"
              >
                Later
              </button>
            </div>
          </div>
        )}
        {isLoadingRecords && <WorkspaceLoadingBanner />}
        {renderView()}
      </main>

      <AccountCredentialsModal open={credentialsOpen} onClose={() => setCredentialsOpen(false)} />

      {toast && (
        <div
          role="status"
          aria-live="polite"
          className="fixed bottom-5 right-5 z-50 px-4 py-2.5 rounded-sm bg-light-inverse-surface text-light-inverse-on-surface border border-light-outline-variant shadow-md font-label text-label-md no-print"
        >
          {toast}
        </div>
      )}
    </div>
  );
};

export default function App() {
  return (
    <ErrorBoundary>
      <RecordsProvider>
        <WorkspaceShell />
      </RecordsProvider>
    </ErrorBoundary>
  );
}
