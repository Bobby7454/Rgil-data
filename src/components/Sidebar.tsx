import React, { useState } from 'react';
import {
  BookOpen,
  Bot,
  CalendarDays,
  Download,
  FileEdit,
  KeyRound,
  LayoutDashboard,
  LogOut,
  Receipt,
  RefreshCw,
  Scale,
  ShieldCheck,
  Sparkles,
  Upload,
  Users,
} from 'lucide-react';
import { useRecords } from '../context/RecordsContext';
import type { NavPage } from '../types/academic';
import { AccountCredentialsModal } from './AccountCredentialsModal';

export const Sidebar: React.FC = () => {
  const {
    currentPage,
    navigate,
    metrics,
    examSchedules,
    user,
    isSuperAdmin,
    hasPermission,
    staffUsers,
    signOutUser,
  } = useRecords();
  const pendingExamResults = examSchedules.filter((e) => e.status === 'Completed').length;
  const [credentialsModalOpen, setCredentialsModalOpen] = useState(false);

  const navItems: {
    id: NavPage;
    label: string;
    icon: React.ComponentType<{ className?: string; 'aria-hidden'?: boolean }>;
    isActive: (page: NavPage) => boolean;
    badge?: number;
    badgeTone?: 'error' | 'neutral';
    visible?: boolean;
  }[] = [
    {
      id: 'dashboard',
      label: 'Dashboard',
      icon: LayoutDashboard,
      isActive: (p) => p === 'dashboard' || p === 'analytics',
      visible: true,
    },
    {
      id: 'students',
      label: 'Students',
      icon: Users,
      isActive: (p) => p === 'students' || p === 'student-details',
      visible: true,
    },
    {
      id: 'results',
      label: 'Results',
      icon: BookOpen,
      isActive: (p) => p === 'results',
      visible: true,
    },
    {
      id: 'exams',
      label: 'Examinations',
      icon: CalendarDays,
      isActive: (p) => p === 'exams',
      badge: pendingExamResults,
      badgeTone: 'neutral',
      visible: true,
    },
    {
      id: 'exam-fees',
      label: 'Exam Fees',
      icon: Receipt,
      isActive: (p) => p === 'exam-fees',
      visible: true,
    },
    {
      id: 'automation',
      label: 'Automation & Insights',
      icon: Sparkles,
      isActive: (p) => p === 'automation',
      visible: true,
    },
    {
      id: 'local-ai',
      label: 'Local AI Assistant',
      icon: Bot,
      isActive: (p) => p === 'local-ai',
      visible: true,
    },
    {
      id: 'corrections',
      label: 'Corrections',
      icon: FileEdit,
      isActive: (p) => p === 'corrections',
      badge: metrics.correctionsCount,
      badgeTone: 'error',
      visible: true,
    },
    {
      id: 'upload',
      label: 'Upload Data',
      icon: Upload,
      isActive: (p) => p === 'upload',
      visible: hasPermission('canBulkUpload') || hasPermission('canEdit'),
    },
    {
      id: 'aknu',
      label: 'Fetch from AKNU',
      icon: RefreshCw,
      isActive: (p) => p === 'aknu',
      visible: true,
    },
    {
      id: 'export',
      label: 'Export',
      icon: Download,
      isActive: (p) => p === 'export',
      visible: hasPermission('canExport'),
    },
    {
      id: 'users',
      label: 'Users & Access',
      icon: ShieldCheck,
      isActive: (p) => p === 'users',
      badge: staffUsers.length,
      badgeTone: 'neutral',
      visible: isSuperAdmin,
    },
  ];

  const accessSummary = (() => {
    if (!user) return '';
    if (isSuperAdmin) return 'Super Admin · Full access';
    const rights: string[] = ['Supervise'];
    if (user.permissions.canAdd) rights.push('Add');
    if (user.permissions.canEdit) rights.push('Edit');
    if (user.permissions.canDelete) rights.push('Delete');
    return rights.join(' · ');
  })();

  return (
    <>
      <aside className="w-full lg:w-64 lg:min-h-screen shrink-0 bg-light-primary text-light-on-primary flex flex-col justify-between p-gutter-md gap-gutter-lg border-b lg:border-b-0 lg:border-r border-light-primary-container no-print">
        <div className="flex flex-col gap-gutter-lg">
          {/* Brand Header */}
          <div className="flex items-center justify-between gap-gutter-sm border-b border-light-primary-container pb-gutter-md">
            <button
              type="button"
              onClick={() => navigate('dashboard')}
              className="flex items-center gap-3 px-2 py-1.5 text-left cursor-pointer min-w-0"
            >
              <div className="w-9 h-9 rounded-sm bg-light-tertiary-container text-light-on-tertiary-container flex items-center justify-center shrink-0">
                <Scale className="w-5 h-5 shrink-0" aria-hidden={true} />
              </div>
              <div className="min-w-0">
                <div className="font-headline text-title-md text-light-on-primary leading-tight">
                  RGIL
                </div>
                <div className="font-body text-label-md text-light-on-primary-container truncate">
                  Student records &amp; results
                </div>
              </div>
            </button>

            {user && (
              <div className="lg:hidden flex items-center gap-2 shrink-0">
                <button
                  type="button"
                  onClick={() => setCredentialsModalOpen(true)}
                  aria-label="My credentials"
                  className="inline-flex items-center justify-center gap-1.5 px-2.5 py-1.5 rounded-sm bg-light-primary-container text-light-on-primary font-label text-label-md cursor-pointer shrink-0"
                >
                  <KeyRound className="w-4 h-4 shrink-0" aria-hidden={true} />
                </button>
                <button
                  type="button"
                  onClick={() => void signOutUser()}
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-sm bg-light-primary-container text-light-on-primary font-label text-label-md cursor-pointer whitespace-nowrap shrink-0"
                >
                  <LogOut className="w-4 h-4 shrink-0" aria-hidden={true} />
                  <span>Sign out</span>
                </button>
              </div>
            )}
          </div>

          {/* Primary Navigation */}
          <nav
            aria-label="Primary navigation"
            className="flex lg:flex-col gap-1.5 overflow-x-auto lg:overflow-visible pb-1 lg:pb-0"
          >
            {navItems
              .filter((item) => item.visible !== false)
              .map((item) => {
                const active = item.isActive(currentPage);
                const Icon = item.icon;
                return (
                  <button
                    key={item.id}
                    type="button"
                    onClick={() => navigate(item.id)}
                    aria-current={active ? 'page' : undefined}
                    className={`flex items-center justify-between gap-3 px-3 py-2.5 rounded-sm shrink-0 transition-colors duration-state-change cursor-pointer text-left whitespace-nowrap ${
                      active
                        ? 'bg-light-surface-container-lowest text-light-primary'
                        : 'text-light-on-primary hover:bg-light-primary-container'
                    }`}
                  >
                    <span className="inline-flex items-center gap-2.5 min-w-0">
                      <Icon className="w-[18px] h-[18px] shrink-0" aria-hidden={true} />
                      <span className="font-label text-label-lg leading-none whitespace-nowrap">
                        {item.label}
                      </span>
                    </span>
                    {typeof item.badge === 'number' && item.badge > 0 && (
                      <span
                        role="status"
                        className={`inline-flex items-center justify-center min-w-6 px-1.5 py-0.5 rounded-full tabular-nums shrink-0 ${
                          item.badgeTone === 'error'
                            ? 'bg-light-error-container text-light-on-error-container'
                            : active
                              ? 'bg-light-primary/15 text-light-primary'
                              : 'bg-light-primary-container text-light-on-primary'
                        }`}
                      >
                        <span className="font-label text-label-md">{item.badge}</span>
                      </span>
                    )}
                  </button>
                );
              })}
          </nav>
        </div>

        {/* Sidebar Footer */}
        <div className="hidden lg:flex flex-col gap-1.5 pt-gutter-md border-t border-light-primary-container">
          {user && (
            <>
              <div className="px-3 pb-1 flex flex-col gap-0.5">
                <div className="font-label text-label-lg text-light-on-primary truncate" title={user.fullName}>
                  {user.fullName}
                </div>
                <div className="font-mono text-label-sm text-light-on-primary-container truncate">
                  @{user.username}
                </div>
                <div className="font-body text-label-sm text-light-tertiary-container truncate">
                  {accessSummary}
                </div>
              </div>

              <button
                type="button"
                onClick={() => setCredentialsModalOpen(true)}
                className="flex items-center gap-2.5 px-3 py-2 rounded-sm text-light-on-primary-container hover:bg-light-primary-container hover:text-light-on-primary transition-colors duration-state-change cursor-pointer whitespace-nowrap"
              >
                <KeyRound className="w-4 h-4 shrink-0" aria-hidden={true} />
                <span className="font-label text-label-lg">My credentials</span>
              </button>

              <button
                type="button"
                onClick={() => void signOutUser()}
                className="flex items-center gap-2.5 px-3 py-2 rounded-sm text-light-on-primary-container hover:bg-light-primary-container hover:text-light-on-primary transition-colors duration-state-change cursor-pointer whitespace-nowrap"
              >
                <LogOut className="w-4 h-4 shrink-0" aria-hidden={true} />
                <span className="font-label text-label-lg">Sign out</span>
              </button>
            </>
          )}
          <p className="px-3 pt-1 font-body text-label-md text-light-on-primary-container">
            AKNU 2024–25 regulations
          </p>
        </div>
      </aside>

      <AccountCredentialsModal
        open={credentialsModalOpen}
        onClose={() => setCredentialsModalOpen(false)}
      />
    </>
  );
};
