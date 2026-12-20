import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { useRecords } from '../context/RecordsContext';
import { parseEnumParam } from '../utils/navigationState';
import type { AuthUser, UserPermissions, UserRole } from '../types/academic';

const VALID_USERS_TABS = ['users', 'create', 'audit'] as const;
const VALID_USER_FILTERS = ['all', 'super_admin', 'admin', 'restricted'] as const;

const DEFAULT_ADMIN_PERMS: UserPermissions = {
  canView: true,
  canAdd: false,
  canEdit: false,
  canDelete: false,
  canBulkUpload: false,
  canAknuSync: false,
  canExport: true,
};

const ADD_EDIT_PERMS: UserPermissions = {
  canView: true,
  canAdd: true,
  canEdit: true,
  canDelete: false,
  canBulkUpload: true,
  canAknuSync: true,
  canExport: true,
};

const ALL_PERMS: UserPermissions = {
  canView: true,
  canAdd: true,
  canEdit: true,
  canDelete: true,
  canBulkUpload: true,
  canAknuSync: true,
  canExport: true,
};

const PERMISSION_ITEMS: { key: keyof UserPermissions; label: string; hint: string }[] = [
  { key: 'canView', label: 'Supervise / View', hint: 'View dashboard, students, results, analytics' },
  { key: 'canAdd', label: 'Add details', hint: 'Add new students & enter new marks' },
  { key: 'canEdit', label: 'Edit details', hint: 'Edit profiles, photos, status, marks & corrections' },
  { key: 'canDelete', label: 'Delete records', hint: 'Remove/archive student records' },
  { key: 'canBulkUpload', label: 'Bulk upload', hint: 'Import Excel/CSV students, results & bulk photos' },
  { key: 'canAknuSync', label: 'AKNU sync', hint: 'Fetch & save live AKNU university results' },
  { key: 'canExport', label: 'Export Excel', hint: 'Download spreadsheets & full workbook' },
];

function checkPasswordRules(pw: string) {
  const hasMinLen = pw.length >= 8;
  const hasLetter = /[a-zA-Z]/.test(pw);
  const hasDigitOrSymbol = /[0-9!@#$%^&*()_+\-=[\]{};':"\\|,.<>/?`~]/.test(pw);
  return {
    hasMinLen,
    hasLetter,
    hasDigitOrSymbol,
    valid: hasMinLen && hasLetter && hasDigitOrSymbol && pw.length <= 128,
  };
}

function generateStrongPassword(): string {
  const upper = 'ABCDEFGHJKLMNPQRSTUVWXYZ';
  const lower = 'abcdefghijkmnopqrstuvwxyz';
  const digits = '23456789';
  const symbols = '@#$%&*!';
  const all = upper + lower + digits + symbols;
  const bytes = new Uint8Array(12);
  window.crypto.getRandomValues(bytes);
  const chars = [
    upper[bytes[0] % upper.length],
    lower[bytes[1] % lower.length],
    digits[bytes[2] % digits.length],
    symbols[bytes[3] % symbols.length],
    ...Array.from(bytes.slice(4), (b) => all[b % all.length]),
  ];
  // Shuffle deterministically with additional random bytes
  const shuf = new Uint8Array(chars.length);
  window.crypto.getRandomValues(shuf);
  for (let i = chars.length - 1; i > 0; i--) {
    const j = shuf[i] % (i + 1);
    [chars[i], chars[j]] = [chars[j], chars[i]];
  }
  return chars.join('');
}

const INPUT_CLASS =
  'w-full px-3 py-2 rounded-sm bg-light-surface-container-lowest border border-light-outline-variant text-light-on-surface placeholder:text-light-on-surface-variant font-body text-body-md focus:border-light-primary focus:outline-none';

const MONO_INPUT_CLASS =
  'w-full px-3 py-2 rounded-sm bg-light-surface-container-lowest border border-light-outline-variant text-light-on-surface placeholder:text-light-on-surface-variant font-mono text-mono-md focus:border-light-primary focus:outline-none';

export const UsersAccessView: React.FC = () => {
  const {
    user: currentUser,
    isSuperAdmin,
    staffUsers,
    auditLogs,
    refreshStaffUsers,
    refreshAuditLogs,
    createStaffUser,
    updateStaffUser,
    deleteStaffUser,
    revokeStaffSessions,
    currentRoute,
    navigationNonce,
    updateRouteQuery,
    resetRouteFilters,
  } = useRecords();

  const isUsersRoute = currentRoute.routeKey === 'users';
  const qObj = useMemo(
    () => (isUsersRoute ? currentRoute.query : {}),
    [isUsersRoute, currentRoute.query],
  );
  const activeTab = parseEnumParam(qObj.tab, VALID_USERS_TABS, 'users');

  const [loadingList, setLoadingList] = useState(false);
  const [busyUserId, setBusyUserId] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [successMsg, setSuccessMsg] = useState<string | null>(null);

  // Filters (URL-synced)
  const userSearch = qObj.uq || '';
  const [userSearchInput, setUserSearchInput] = useState(userSearch);
  useEffect(() => {
    setUserSearchInput((prev) => (prev.trim() === userSearch ? prev : userSearch));
  }, [userSearch, navigationNonce]);

  const userFilter = parseEnumParam(qObj.ufilter, VALID_USER_FILTERS, 'all');

  const auditSearch = qObj.aq || '';
  const [auditSearchInput, setAuditSearchInput] = useState(auditSearch);
  useEffect(() => {
    setAuditSearchInput((prev) => (prev.trim() === auditSearch ? prev : auditSearch));
  }, [auditSearch, navigationNonce]);

  const updateUsersQuery = useCallback(
    (patch: Record<string, string | number | boolean | null | undefined>) => {
      if (!isUsersRoute) return;
      updateRouteQuery({ ...qObj, ...patch });
    },
    [isUsersRoute, qObj, updateRouteQuery],
  );

  // Create user form state
  const [username, setUsername] = useState('');
  const [fullName, setFullName] = useState('');
  const [password, setPassword] = useState('');
  const [showCreatePassword, setShowCreatePassword] = useState(false);
  const [role, setRole] = useState<UserRole>('admin');
  const [mustChange, setMustChange] = useState(true);
  const [perms, setPerms] = useState<UserPermissions>({ ...DEFAULT_ADMIN_PERMS });

  // Inline edit profile/role state
  const [editTargetId, setEditTargetId] = useState<string | null>(null);
  const [editFullName, setEditFullName] = useState('');
  const [editRole, setEditRole] = useState<UserRole>('admin');

  // Inline password reset & delete confirmation state
  const [resetTargetId, setResetTargetId] = useState<string | null>(null);
  const [resetPasswordValue, setResetPasswordValue] = useState('');
  const [showResetPassword, setShowResetPassword] = useState(false);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);

  const loadAll = async () => {
    if (!isSuperAdmin) return;
    setLoadingList(true);
    setErrorMsg(null);
    try {
      await Promise.all([refreshStaffUsers(), refreshAuditLogs()]);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Unable to load staff accounts from server.');
    } finally {
      setLoadingList(false);
    }
  };

  useEffect(() => {
    if (isSuperAdmin) {
      void loadAll();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isSuperAdmin]);

  const kpis = useMemo(() => {
    const total = staffUsers.length;
    const superCount = staffUsers.filter((u) => u.role === 'super_admin').length;
    const adminCount = total - superCount;
    const activeSessions = staffUsers.reduce((acc, u) => acc + (u.activeSessions || 0), 0);
    const restricted = staffUsers.filter(
      (u) => !u.isActive || Boolean(u.lockedUntil && u.lockedUntil > Date.now()),
    ).length;
    return { total, superCount, adminCount, activeSessions, restricted };
  }, [staffUsers]);

  const filteredUsers = useMemo(() => {
    const q = userSearch.trim().toLowerCase();
    return staffUsers.filter((u) => {
      if (userFilter === 'super_admin' && u.role !== 'super_admin') return false;
      if (userFilter === 'admin' && u.role !== 'admin') return false;
      if (userFilter === 'restricted') {
        const locked = Boolean(u.lockedUntil && u.lockedUntil > Date.now());
        if (u.isActive && !locked) return false;
      }
      if (!q) return true;
      return (
        u.username.toLowerCase().includes(q) ||
        u.fullName.toLowerCase().includes(q) ||
        u.role.toLowerCase().includes(q)
      );
    });
  }, [staffUsers, userFilter, userSearch]);

  const filteredLogs = useMemo(() => {
    const q = auditSearch.trim().toLowerCase();
    if (!q) return auditLogs;
    return auditLogs.filter(
      (l) =>
        l.actorUsername.toLowerCase().includes(q) ||
        l.action.toLowerCase().includes(q) ||
        (l.target || '').toLowerCase().includes(q) ||
        (l.details || '').toLowerCase().includes(q),
    );
  }, [auditLogs, auditSearch]);

  const createPwRules = checkPasswordRules(password);
  const resetPwRules = checkPasswordRules(resetPasswordValue);

  if (!isSuperAdmin) {
    return (
      <section className="bg-light-surface-container-lowest border border-light-outline-variant rounded p-gutter-lg flex items-start gap-gutter-md">
        <span
          className="material-symbols-outlined text-light-on-surface-variant text-[24px] shrink-0"
          aria-hidden="true"
        >
          admin_panel_settings
        </span>
        <div className="flex flex-col gap-gutter-xs">
          <h1 className="font-headline text-headline-md text-light-on-surface">
            Super Admin Access Required
          </h1>
          <p className="font-body text-body-md text-light-on-surface-variant">
            Only the Super Admin can create staff accounts, manage permissions, or view the security audit log.
          </p>
        </div>
      </section>
    );
  }

  const handleCreate = async (e: React.FormEvent) => {
    e.preventDefault();
    setErrorMsg(null);
    setSuccessMsg(null);

    const cleanUser = username.trim().toLowerCase();
    if (!/^[a-zA-Z0-9._-]{3,40}$/.test(cleanUser)) {
      setErrorMsg(
        'Username must be 3–40 characters using only letters, numbers, dots (.), underscores (_), or hyphens (-).',
      );
      return;
    }
    if (!fullName.trim()) {
      setErrorMsg('Full name is required.');
      return;
    }
    if (!createPwRules.valid) {
      setErrorMsg('Password must be at least 8 characters and contain both letters and a number or symbol.');
      return;
    }

    setCreating(true);
    try {
      const created = await createStaffUser({
        username: cleanUser,
        fullName: fullName.trim(),
        password,
        role,
        mustChangePassword: mustChange,
        permissions: role === 'super_admin' ? ALL_PERMS : perms,
      });
      setUsername('');
      setFullName('');
      setPassword('');
      setRole('admin');
      setMustChange(true);
      setPerms({ ...DEFAULT_ADMIN_PERMS });
      setShowCreatePassword(false);
      setUserSearchInput('');
      updateUsersQuery({ tab: undefined, uq: undefined, ufilter: undefined });
      setSuccessMsg(
        `Created ${created.role === 'super_admin' ? 'Super Admin' : 'Normal Admin'} account "@${created.username}" (${created.fullName}).`,
      );
      await Promise.all([refreshStaffUsers(), refreshAuditLogs()]).catch(() => {});
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Unable to create user account.');
    } finally {
      setCreating(false);
    }
  };

  const handleTogglePerm = async (target: AuthUser, key: keyof UserPermissions) => {
    if (target.role === 'super_admin') return;
    setErrorMsg(null);
    setSuccessMsg(null);
    setBusyUserId(target.id);
    try {
      await updateStaffUser(target.id, {
        permissions: {
          ...target.permissions,
          [key]: !target.permissions[key],
        },
      });
      setSuccessMsg(`Updated permissions for @${target.username}.`);
      void refreshAuditLogs().catch(() => {});
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Unable to update permission.');
    } finally {
      setBusyUserId(null);
    }
  };

  const handleApplyPreset = async (target: AuthUser, presetName: string, preset: UserPermissions) => {
    if (target.role === 'super_admin') return;
    setErrorMsg(null);
    setSuccessMsg(null);
    setBusyUserId(target.id);
    try {
      await updateStaffUser(target.id, { permissions: preset });
      setSuccessMsg(`Applied "${presetName}" rights to @${target.username}.`);
      void refreshAuditLogs().catch(() => {});
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Unable to apply permission preset.');
    } finally {
      setBusyUserId(null);
    }
  };

  const handleSaveProfileEdit = async (target: AuthUser) => {
    setErrorMsg(null);
    setSuccessMsg(null);
    const trimmedName = editFullName.trim();
    if (!trimmedName) {
      setErrorMsg('Display name cannot be empty.');
      return;
    }
    setBusyUserId(target.id);
    try {
      await updateStaffUser(target.id, {
        fullName: trimmedName,
        role: editRole,
      });
      setEditTargetId(null);
      setSuccessMsg(`Saved profile & role changes for @${target.username}.`);
      await Promise.all([refreshStaffUsers(), refreshAuditLogs()]).catch(() => {});
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Unable to update user profile.');
    } finally {
      setBusyUserId(null);
    }
  };

  const handleToggleActive = async (target: AuthUser) => {
    setErrorMsg(null);
    setSuccessMsg(null);
    setBusyUserId(target.id);
    try {
      await updateStaffUser(target.id, { isActive: !target.isActive });
      setSuccessMsg(
        target.isActive
          ? `Suspended @${target.username} and signed out active sessions.`
          : `Re-activated @${target.username}.`,
      );
      void refreshAuditLogs().catch(() => {});
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Unable to update account status.');
    } finally {
      setBusyUserId(null);
    }
  };

  const handleUnlock = async (target: AuthUser) => {
    setErrorMsg(null);
    setSuccessMsg(null);
    setBusyUserId(target.id);
    try {
      await updateStaffUser(target.id, { unlockAccount: true });
      setSuccessMsg(`Unlocked @${target.username}.`);
      void refreshAuditLogs().catch(() => {});
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Unable to unlock account.');
    } finally {
      setBusyUserId(null);
    }
  };

  const handleResetPasswordSubmit = async (target: AuthUser) => {
    setErrorMsg(null);
    setSuccessMsg(null);
    if (!resetPwRules.valid) {
      setErrorMsg('Temporary password must be at least 8 characters with letters and a number/symbol.');
      return;
    }
    setBusyUserId(target.id);
    try {
      await updateStaffUser(target.id, {
        resetPassword: resetPasswordValue,
        mustChangePassword: true,
      });
      setResetTargetId(null);
      setResetPasswordValue('');
      setShowResetPassword(false);
      setSuccessMsg(`Password reset for @${target.username}. Active sessions were signed out.`);
      void refreshAuditLogs().catch(() => {});
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Unable to reset password.');
    } finally {
      setBusyUserId(null);
    }
  };

  const handleForceSignOut = async (target: AuthUser) => {
    setErrorMsg(null);
    setSuccessMsg(null);
    setBusyUserId(target.id);
    try {
      await revokeStaffSessions(target.id);
      setSuccessMsg(`Signed out all active sessions for @${target.username}.`);
      void refreshAuditLogs().catch(() => {});
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Unable to revoke sessions.');
    } finally {
      setBusyUserId(null);
    }
  };

  const handleDelete = async (target: AuthUser) => {
    setErrorMsg(null);
    setSuccessMsg(null);
    setBusyUserId(target.id);
    try {
      await deleteStaffUser(target.id);
      setConfirmDeleteId(null);
      setSuccessMsg(`Deleted account "@${target.username}".`);
      void refreshAuditLogs().catch(() => {});
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Unable to delete user.');
    } finally {
      setBusyUserId(null);
    }
  };

  return (
    <div className="flex flex-col gap-gutter-md text-light-on-surface">
      {/* Page Header */}
      <header className="pb-gutter-sm border-b border-light-outline-variant flex flex-col gap-gutter-sm">
        <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-gutter-sm">
          <div>
            <h1 className="font-headline text-headline-lg text-light-on-surface text-balance">
              Users &amp; Access Control
            </h1>
            <p className="font-body text-body-md text-light-on-surface-variant text-pretty">
              Create or delete staff accounts, assign granular supervise/add/edit/delete/upload rights per admin, and review security audit logs.
            </p>
          </div>
          <div className="flex items-center gap-gutter-xs shrink-0">
            <button
              type="button"
              disabled={loadingList}
              onClick={() => void loadAll()}
              className="inline-flex items-center gap-1.5 px-3 py-2 rounded-sm bg-light-surface-container-lowest text-light-primary border border-light-outline-variant hover:bg-light-surface-container-low font-label text-label-md cursor-pointer disabled:opacity-60"
            >
              <span className="material-symbols-outlined text-[18px]" aria-hidden="true">
                refresh
              </span>
              <span>{loadingList ? 'Refreshing...' : 'Refresh'}</span>
            </button>
            <button
              type="button"
              onClick={() => {
                setErrorMsg(null);
                setSuccessMsg(null);
                updateUsersQuery({ tab: 'create' });
              }}
              className="inline-flex items-center gap-1.5 px-4 py-2 rounded-sm bg-light-primary text-light-on-primary hover:bg-light-primary-container font-label text-label-lg cursor-pointer"
            >
              <span className="material-symbols-outlined text-[18px]" aria-hidden="true">
                person_add
              </span>
              <span>Add new user</span>
            </button>
          </div>
        </div>

        {/* Summary KPI Strip */}
        <div className="grid grid-cols-2 sm:grid-cols-5 gap-gutter-sm pt-1">
          <div className="bg-light-surface-container-lowest border border-light-outline-variant rounded p-3 flex flex-col gap-0.5">
            <span className="font-label text-label-sm uppercase text-light-on-surface-variant">
              Total Accounts
            </span>
            <span className="font-title text-title-lg text-light-primary tabular-nums">{kpis.total}</span>
          </div>
          <div className="bg-light-surface-container-lowest border border-light-outline-variant rounded p-3 flex flex-col gap-0.5">
            <span className="font-label text-label-sm uppercase text-light-on-surface-variant">
              Super Admins
            </span>
            <span className="font-title text-title-lg text-light-on-surface tabular-nums">
              {kpis.superCount}
            </span>
          </div>
          <div className="bg-light-surface-container-lowest border border-light-outline-variant rounded p-3 flex flex-col gap-0.5">
            <span className="font-label text-label-sm uppercase text-light-on-surface-variant">
              Normal Admins
            </span>
            <span className="font-title text-title-lg text-light-on-surface tabular-nums">
              {kpis.adminCount}
            </span>
          </div>
          <div className="bg-light-surface-container-lowest border border-light-outline-variant rounded p-3 flex flex-col gap-0.5">
            <span className="font-label text-label-sm uppercase text-light-on-surface-variant">
              Active Sessions
            </span>
            <span className="font-title text-title-lg text-success tabular-nums">
              {kpis.activeSessions}
            </span>
          </div>
          <div className="bg-light-surface-container-lowest border border-light-outline-variant rounded p-3 flex flex-col gap-0.5">
            <span className="font-label text-label-sm uppercase text-light-on-surface-variant">
              Suspended / Locked
            </span>
            <span
              className={`font-title text-title-lg tabular-nums ${
                kpis.restricted > 0 ? 'text-light-error' : 'text-light-on-surface-variant'
              }`}
            >
              {kpis.restricted}
            </span>
          </div>
        </div>

        {/* Section Tabs */}
        <div role="tablist" aria-label="User Access sections" className="flex flex-wrap items-center gap-gutter-md pt-1">
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === 'users'}
            onClick={() => {
              updateUsersQuery({ tab: undefined });
              setErrorMsg(null);
            }}
            className={`inline-flex items-center gap-gutter-xs px-1 py-2 border-b-2 cursor-pointer transition-colors ${
              activeTab === 'users'
                ? 'border-light-primary text-light-primary'
                : 'border-transparent text-light-on-surface-variant hover:text-light-on-surface'
            }`}
          >
            <span className="material-symbols-outlined text-[18px]" aria-hidden="true">
              manage_accounts
            </span>
            <span className="font-label text-label-lg">Staff Accounts ({staffUsers.length})</span>
          </button>

          <button
            type="button"
            role="tab"
            aria-selected={activeTab === 'create'}
            onClick={() => {
              updateUsersQuery({ tab: 'create' });
              setErrorMsg(null);
              setSuccessMsg(null);
            }}
            className={`inline-flex items-center gap-gutter-xs px-1 py-2 border-b-2 cursor-pointer transition-colors ${
              activeTab === 'create'
                ? 'border-light-primary text-light-primary'
                : 'border-transparent text-light-on-surface-variant hover:text-light-on-surface'
            }`}
          >
            <span className="material-symbols-outlined text-[18px]" aria-hidden="true">
              person_add
            </span>
            <span className="font-label text-label-lg">+ Add New User</span>
          </button>

          <button
            type="button"
            role="tab"
            aria-selected={activeTab === 'audit'}
            onClick={() => {
              updateUsersQuery({ tab: 'audit' });
              setErrorMsg(null);
              void refreshAuditLogs().catch(() => {});
            }}
            className={`inline-flex items-center gap-gutter-xs px-1 py-2 border-b-2 cursor-pointer transition-colors ${
              activeTab === 'audit'
                ? 'border-light-primary text-light-primary'
                : 'border-transparent text-light-on-surface-variant hover:text-light-on-surface'
            }`}
          >
            <span className="material-symbols-outlined text-[18px]" aria-hidden="true">
              history
            </span>
            <span className="font-label text-label-lg">Security Audit Log ({auditLogs.length})</span>
          </button>
        </div>
      </header>

      {/* Inline Feedback Banners */}
      {successMsg && (
        <div
          role="status"
          className="px-4 py-2.5 rounded-sm bg-success-container border border-success/40 text-on-success-container flex items-center justify-between gap-gutter-sm font-body text-body-md"
        >
          <span>{successMsg}</span>
          <button
            type="button"
            onClick={() => setSuccessMsg(null)}
            aria-label="Dismiss message"
            className="p-0.5 rounded-xs hover:bg-black/5 cursor-pointer"
          >
            <span className="material-symbols-outlined text-[16px]" aria-hidden="true">
              close
            </span>
          </button>
        </div>
      )}

      {errorMsg && (
        <div
          role="alert"
          className="px-4 py-2.5 rounded-sm bg-light-error-container border border-light-error text-light-on-error-container flex items-center justify-between gap-gutter-sm font-body text-body-md"
        >
          <span>{errorMsg}</span>
          <button
            type="button"
            onClick={() => setErrorMsg(null)}
            aria-label="Dismiss error"
            className="p-0.5 rounded-xs hover:bg-black/5 cursor-pointer"
          >
            <span className="material-symbols-outlined text-[16px]" aria-hidden="true">
              close
            </span>
          </button>
        </div>
      )}

      {/* TAB 1: Staff Accounts */}
      {activeTab === 'users' && (
        <div className="flex flex-col gap-gutter-md">
          {/* Search & Filter Bar */}
          <div className="bg-light-surface-container-lowest border border-light-outline-variant rounded p-gutter-sm flex flex-col sm:flex-row items-stretch sm:items-center gap-gutter-sm">
            <div className="relative flex-1">
              <span
                className="material-symbols-outlined text-[18px] text-light-on-surface-variant absolute left-3 top-1/2 -translate-y-1/2"
                aria-hidden="true"
              >
                search
              </span>
              <input
                type="search"
                value={userSearchInput}
                onChange={(e) => {
                  const raw = e.target.value;
                  setUserSearchInput(raw);
                  updateUsersQuery({ uq: raw.trim() || undefined });
                }}
                placeholder="Search staff by name or @username..."
                className="w-full pl-9 pr-3 py-2 rounded-sm bg-light-surface-container-lowest border border-light-outline-variant text-light-on-surface placeholder:text-light-on-surface-variant font-body text-body-md focus:border-light-primary focus:outline-none"
              />
            </div>
            <select
              aria-label="Filter staff accounts"
              value={userFilter}
              onChange={(e) => {
                const v = e.target.value;
                updateUsersQuery({ ufilter: v === 'all' ? undefined : v });
              }}
              className="px-3 py-2 rounded-sm bg-light-surface-container-lowest border border-light-outline-variant text-light-on-surface font-body text-body-md"
            >
              <option value="all">All accounts ({staffUsers.length})</option>
              <option value="super_admin">Super Admins ({kpis.superCount})</option>
              <option value="admin">Normal Admins ({kpis.adminCount})</option>
              <option value="restricted">Suspended / Locked ({kpis.restricted})</option>
            </select>
            {(userSearch.trim() !== '' || userFilter !== 'all') && (
              <button
                type="button"
                onClick={() => {
                  setUserSearchInput('');
                  resetRouteFilters('users', qObj.aq ? { aq: qObj.aq } : undefined);
                }}
                className="px-3 py-2 rounded-sm border border-light-outline-variant bg-light-surface-container-lowest text-light-primary hover:bg-light-surface-container-low font-label text-label-md cursor-pointer whitespace-nowrap"
              >
                Reset filters
              </button>
            )}
          </div>

          {loadingList && staffUsers.length === 0 ? (
            <div className="bg-light-surface-container-lowest border border-light-outline-variant rounded p-8 text-center font-body text-body-md text-light-on-surface-variant">
              Loading staff accounts...
            </div>
          ) : filteredUsers.length === 0 ? (
            <div className="bg-light-surface-container-lowest border border-light-outline-variant rounded p-8 text-center flex flex-col items-center gap-gutter-sm">
              <p className="font-body text-body-md text-light-on-surface-variant">
                {staffUsers.length === 0
                  ? 'No staff accounts loaded. Click Refresh to retry.'
                  : 'No staff accounts match your current search or filter.'}
              </p>
              {staffUsers.length === 0 && (
                <button
                  type="button"
                  onClick={() => void loadAll()}
                  className="px-3 py-1.5 rounded-sm bg-light-primary text-light-on-primary font-label text-label-md cursor-pointer"
                >
                  Retry loading users
                </button>
              )}
            </div>
          ) : (
            <div className="flex flex-col gap-gutter-sm">
              {filteredUsers.map((u) => {
                const isSelf = currentUser?.id === u.id;
                const isLocked = Boolean(u.lockedUntil && u.lockedUntil > Date.now());
                const rowBusy = busyUserId === u.id;
                const isEditingThis = editTargetId === u.id;
                const isResettingThis = resetTargetId === u.id;

                return (
                  <article
                    key={u.id}
                    data-nav-row-id={u.id}
                    className={`border rounded p-gutter-md flex flex-col gap-gutter-sm ${
                      u.isActive
                        ? 'border-light-outline-variant bg-light-surface-container-lowest'
                        : 'border-light-error/40 bg-light-surface-container-low opacity-90'
                    }`}
                  >
                    <div className="flex flex-col lg:flex-row lg:items-center lg:justify-between gap-gutter-sm">
                      <div className="min-w-0">
                        <div className="flex flex-wrap items-center gap-gutter-xs">
                          <span className="font-title text-title-md text-light-on-surface">
                            {u.fullName}
                          </span>
                          <span className="font-mono text-mono-md text-light-primary">
                            @{u.username}
                          </span>
                          <span
                            className={`px-2 py-0.5 rounded-xs font-label text-label-sm uppercase ${
                              u.role === 'super_admin'
                                ? 'bg-light-primary text-light-on-primary'
                                : 'bg-light-secondary-container text-light-on-secondary-container'
                            }`}
                          >
                            {u.role === 'super_admin' ? 'Super Admin' : 'Normal Admin'}
                          </span>
                          {!u.isActive && (
                            <span className="px-2 py-0.5 rounded-xs bg-light-error-container text-light-on-error-container font-label text-label-sm">
                              Suspended
                            </span>
                          )}
                          {isLocked && (
                            <span className="px-2 py-0.5 rounded-xs bg-warning-container text-on-warning-container font-label text-label-sm">
                              Locked out
                            </span>
                          )}
                          {u.mustChangePassword && (
                            <span className="px-2 py-0.5 rounded-xs bg-warning-container/70 text-on-warning-container font-label text-label-sm">
                              Temp password
                            </span>
                          )}
                          {isSelf && (
                            <span className="px-2 py-0.5 rounded-xs bg-success-container text-on-success-container font-label text-label-sm">
                              You
                            </span>
                          )}
                        </div>
                        <div className="font-body text-label-md text-light-on-surface-variant mt-1">
                          Last sign-in:{' '}
                          {u.lastLoginAt ? new Date(u.lastLoginAt).toLocaleString() : 'Never'} · Active
                          sessions: {u.activeSessions ?? 0}
                          {u.createdBy ? ` · Created by ${u.createdBy}` : ''}
                        </div>
                      </div>

                      <div className="flex flex-wrap items-center gap-gutter-xs shrink-0">
                        {isLocked && (
                          <button
                            type="button"
                            disabled={rowBusy}
                            onClick={() => void handleUnlock(u)}
                            className="px-2.5 py-1.5 rounded-xs bg-warning-container text-on-warning-container font-label text-label-md cursor-pointer disabled:opacity-60"
                          >
                            Unlock
                          </button>
                        )}
                        {!isSelf && (
                          <>
                            <button
                              type="button"
                              disabled={rowBusy}
                              onClick={() => {
                                if (isEditingThis) {
                                  setEditTargetId(null);
                                } else {
                                  setEditTargetId(u.id);
                                  setEditFullName(u.fullName);
                                  setEditRole(u.role);
                                  setResetTargetId(null);
                                }
                              }}
                              className="px-2.5 py-1.5 rounded-xs border border-light-outline-variant bg-light-surface-container-low text-light-on-surface font-label text-label-md hover:bg-light-surface-container cursor-pointer disabled:opacity-60"
                            >
                              {isEditingThis ? 'Cancel edit' : 'Edit name / role'}
                            </button>
                            <button
                              type="button"
                              disabled={rowBusy}
                              onClick={() => {
                                setResetTargetId(isResettingThis ? null : u.id);
                                setResetPasswordValue('');
                                setShowResetPassword(false);
                                setEditTargetId(null);
                              }}
                              className="px-2.5 py-1.5 rounded-xs border border-light-outline-variant bg-light-surface-container-low text-light-on-surface font-label text-label-md hover:bg-light-surface-container cursor-pointer disabled:opacity-60"
                            >
                              Reset password
                            </button>
                            {(u.activeSessions ?? 0) > 0 && (
                              <button
                                type="button"
                                disabled={rowBusy}
                                onClick={() => void handleForceSignOut(u)}
                                className="px-2.5 py-1.5 rounded-xs border border-light-outline-variant bg-light-surface-container-low text-light-on-surface font-label text-label-md hover:bg-light-surface-container cursor-pointer disabled:opacity-60"
                              >
                                Force sign-out
                              </button>
                            )}
                            <button
                              type="button"
                              disabled={rowBusy}
                              onClick={() => void handleToggleActive(u)}
                              className="px-2.5 py-1.5 rounded-xs border border-light-outline-variant bg-light-surface-container-low text-light-on-surface font-label text-label-md hover:bg-light-surface-container cursor-pointer disabled:opacity-60"
                            >
                              {u.isActive ? 'Suspend' : 'Activate'}
                            </button>
                            {confirmDeleteId === u.id ? (
                              <div className="inline-flex items-center gap-1">
                                <button
                                  type="button"
                                  disabled={rowBusy}
                                  onClick={() => void handleDelete(u)}
                                  className="px-2.5 py-1.5 rounded-xs bg-light-error text-light-on-error font-label text-label-md cursor-pointer disabled:opacity-60"
                                >
                                  {rowBusy ? 'Deleting...' : 'Confirm delete'}
                                </button>
                                <button
                                  type="button"
                                  onClick={() => setConfirmDeleteId(null)}
                                  className="px-2 py-1.5 rounded-xs border border-light-outline-variant text-light-on-surface font-label text-label-md cursor-pointer"
                                >
                                  Cancel
                                </button>
                              </div>
                            ) : (
                              <button
                                type="button"
                                disabled={rowBusy}
                                onClick={() => setConfirmDeleteId(u.id)}
                                className="px-2.5 py-1.5 rounded-xs bg-light-error-container text-light-on-error-container font-label text-label-md cursor-pointer disabled:opacity-60"
                              >
                                Delete
                              </button>
                            )}
                          </>
                        )}
                      </div>
                    </div>

                    {/* Inline Profile & Role Editor */}
                    {isEditingThis && (
                      <div className="p-3 rounded-sm bg-light-surface-container-low border border-light-outline-variant grid grid-cols-1 sm:grid-cols-3 gap-gutter-sm items-end">
                        <label className="flex flex-col gap-gutter-xs">
                          <span className="font-label text-label-sm text-light-on-surface-variant">
                            Display Name
                          </span>
                          <input
                            type="text"
                            value={editFullName}
                            onChange={(e) => setEditFullName(e.target.value)}
                            className={INPUT_CLASS}
                          />
                        </label>
                        <label className="flex flex-col gap-gutter-xs">
                          <span className="font-label text-label-sm text-light-on-surface-variant">
                            Account Role
                          </span>
                          <select
                            value={editRole}
                            onChange={(e) => setEditRole(e.target.value as UserRole)}
                            className={INPUT_CLASS}
                          >
                            <option value="admin">Normal Admin</option>
                            <option value="super_admin">Super Admin</option>
                          </select>
                        </label>
                        <div className="flex items-center gap-gutter-xs">
                          <button
                            type="button"
                            disabled={rowBusy}
                            onClick={() => void handleSaveProfileEdit(u)}
                            className="px-3.5 py-2 rounded-sm bg-light-primary text-light-on-primary font-label text-label-md cursor-pointer disabled:opacity-60"
                          >
                            {rowBusy ? 'Saving...' : 'Save changes'}
                          </button>
                          <button
                            type="button"
                            onClick={() => setEditTargetId(null)}
                            className="px-3 py-2 rounded-sm border border-light-outline-variant bg-light-surface-container-lowest text-light-on-surface font-label text-label-md cursor-pointer"
                          >
                            Cancel
                          </button>
                        </div>
                      </div>
                    )}

                    {/* Inline Password Reset Form */}
                    {isResettingThis && (
                      <div className="p-3 rounded-sm bg-light-surface-container-low border border-light-outline-variant flex flex-col gap-2">
                        <div className="flex flex-col sm:flex-row items-stretch sm:items-center gap-gutter-xs">
                          <div className="relative flex-1">
                            <input
                              type={showResetPassword ? 'text' : 'password'}
                              value={resetPasswordValue}
                              onChange={(e) => setResetPasswordValue(e.target.value)}
                              placeholder="New temporary password (min 8 chars, letter + number/symbol)"
                              className="w-full px-3 py-1.5 pr-14 rounded-sm bg-light-surface-container-lowest border border-light-outline-variant text-light-on-surface placeholder:text-light-on-surface-variant font-body text-body-md"
                            />
                            <button
                              type="button"
                              onClick={() => setShowResetPassword((s) => !s)}
                              className="absolute right-2 top-1/2 -translate-y-1/2 px-1.5 py-0.5 font-label text-label-sm text-light-primary hover:underline cursor-pointer"
                            >
                              {showResetPassword ? 'Hide' : 'Show'}
                            </button>
                          </div>
                          <button
                            type="button"
                            onClick={() => {
                              setResetPasswordValue(generateStrongPassword());
                              setShowResetPassword(true);
                            }}
                            className="px-3 py-1.5 rounded-sm border border-light-outline-variant bg-light-surface-container-lowest text-light-primary font-label text-label-md cursor-pointer whitespace-nowrap"
                          >
                            Generate
                          </button>
                          <button
                            type="button"
                            disabled={rowBusy || !resetPwRules.valid}
                            onClick={() => void handleResetPasswordSubmit(u)}
                            className="px-3.5 py-1.5 rounded-sm bg-light-primary text-light-on-primary font-label text-label-md cursor-pointer disabled:opacity-50 whitespace-nowrap"
                          >
                            {rowBusy ? 'Resetting...' : 'Apply reset'}
                          </button>
                          <button
                            type="button"
                            onClick={() => setResetTargetId(null)}
                            className="px-3 py-1.5 rounded-sm border border-light-outline-variant bg-light-surface-container-lowest text-light-on-surface font-label text-label-md cursor-pointer"
                          >
                            Cancel
                          </button>
                        </div>
                        <div className="flex flex-wrap items-center gap-3 font-label text-label-sm">
                          <span className={resetPwRules.hasMinLen ? 'text-success' : 'text-light-on-surface-variant'}>
                            {resetPwRules.hasMinLen ? '✓' : '○'} 8+ characters
                          </span>
                          <span className={resetPwRules.hasLetter ? 'text-success' : 'text-light-on-surface-variant'}>
                            {resetPwRules.hasLetter ? '✓' : '○'} Contains a letter
                          </span>
                          <span
                            className={
                              resetPwRules.hasDigitOrSymbol ? 'text-success' : 'text-light-on-surface-variant'
                            }
                          >
                            {resetPwRules.hasDigitOrSymbol ? '✓' : '○'} Contains a number or symbol
                          </span>
                        </div>
                      </div>
                    )}

                    {/* Per-User Granular Permissions Matrix */}
                    <div className="pt-2 border-t border-light-outline-variant flex flex-col gap-2">
                      {u.role === 'super_admin' ? (
                        <span className="font-body text-label-md text-light-on-surface-variant">
                          Full unrestricted access (User Management, Audit Logs, Supervise, Add, Edit, Delete, Bulk Upload, AKNU Sync, Export).
                        </span>
                      ) : (
                        <>
                          <div className="flex flex-wrap items-center justify-between gap-gutter-xs">
                            <span className="font-label text-label-sm uppercase text-light-on-surface-variant">
                              Assigned Permissions {rowBusy ? '· Saving...' : ''}
                            </span>
                            <div className="flex flex-wrap items-center gap-1.5">
                              <button
                                type="button"
                                disabled={rowBusy}
                                onClick={() => void handleApplyPreset(u, 'Supervise only', DEFAULT_ADMIN_PERMS)}
                                className="px-2 py-0.5 rounded-xs border border-light-outline-variant bg-light-surface-container-low text-light-on-surface hover:bg-light-surface-container font-label text-label-sm cursor-pointer disabled:opacity-50"
                              >
                                Supervise only
                              </button>
                              <button
                                type="button"
                                disabled={rowBusy}
                                onClick={() => void handleApplyPreset(u, 'Supervise + Add/Edit', ADD_EDIT_PERMS)}
                                className="px-2 py-0.5 rounded-xs border border-light-outline-variant bg-light-surface-container-low text-light-on-surface hover:bg-light-surface-container font-label text-label-sm cursor-pointer disabled:opacity-50"
                              >
                                Supervise + Add/Edit
                              </button>
                              <button
                                type="button"
                                disabled={rowBusy}
                                onClick={() => void handleApplyPreset(u, 'Full Staff', ALL_PERMS)}
                                className="px-2 py-0.5 rounded-xs border border-light-outline-variant bg-light-surface-container-low text-light-on-surface hover:bg-light-surface-container font-label text-label-sm cursor-pointer disabled:opacity-50"
                              >
                                Full Staff
                              </button>
                            </div>
                          </div>
                          <div className="flex flex-wrap items-center gap-2">
                            {PERMISSION_ITEMS.map((item) => {
                              const enabled = Boolean(u.permissions[item.key]);
                              return (
                                <label
                                  key={item.key}
                                  title={item.hint}
                                  className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded-xs border font-label text-label-md cursor-pointer transition-colors ${
                                    enabled
                                      ? 'bg-success-container border-success/40 text-on-success-container'
                                      : 'bg-light-surface-container-low border-light-outline-variant text-light-on-surface-variant hover:border-light-primary'
                                  }`}
                                >
                                  <input
                                    type="checkbox"
                                    checked={enabled}
                                    disabled={rowBusy || item.key === 'canView'}
                                    onChange={() => void handleTogglePerm(u, item.key)}
                                    className="w-3.5 h-3.5 accent-light-primary"
                                  />
                                  <span>{item.label}</span>
                                </label>
                              );
                            })}
                          </div>
                        </>
                      )}
                    </div>
                  </article>
                );
              })}
            </div>
          )}
        </div>
      )}

      {/* TAB 2: Add New User */}
      {activeTab === 'create' && (
        <section className="bg-light-surface-container-lowest border border-light-outline-variant rounded p-gutter-lg">
          <form onSubmit={handleCreate} className="flex flex-col gap-gutter-md max-w-3xl">
            <div className="pb-gutter-sm border-b border-light-outline-variant">
              <h2 className="font-title text-title-md text-light-on-surface">
                Create New Staff Account
              </h2>
              <p className="font-body text-body-md text-light-on-surface-variant">
                Assign sign-in credentials and exact module permissions. Normal Admins default to supervise-only unless additional rights are selected.
              </p>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-gutter-md">
              <label className="flex flex-col gap-gutter-xs">
                <span className="font-label text-label-md text-light-on-surface-variant">
                  Username *
                </span>
                <input
                  type="text"
                  required
                  value={username}
                  onChange={(e) => setUsername(e.target.value)}
                  placeholder="e.g. exam_clerk1"
                  className={MONO_INPUT_CLASS}
                />
                <span className="font-body text-label-sm text-light-on-surface-variant">
                  3–40 chars (letters, numbers, dots, underscores, hyphens)
                </span>
              </label>

              <label className="flex flex-col gap-gutter-xs">
                <span className="font-label text-label-md text-light-on-surface-variant">
                  Full Name *
                </span>
                <input
                  type="text"
                  required
                  value={fullName}
                  onChange={(e) => setFullName(e.target.value)}
                  placeholder="e.g. K. Venkata Rao"
                  className={INPUT_CLASS}
                />
              </label>

              <div className="flex flex-col gap-gutter-xs">
                <div className="flex items-center justify-between">
                  <span className="font-label text-label-md text-light-on-surface-variant">
                    Initial Password *
                  </span>
                  <button
                    type="button"
                    onClick={() => {
                      setPassword(generateStrongPassword());
                      setShowCreatePassword(true);
                    }}
                    className="font-label text-label-sm text-light-primary hover:underline cursor-pointer"
                  >
                    Generate strong password
                  </button>
                </div>
                <div className="relative">
                  <input
                    type={showCreatePassword ? 'text' : 'password'}
                    required
                    value={password}
                    onChange={(e) => setPassword(e.target.value)}
                    placeholder="Min. 8 chars (letters + number/symbol)"
                    className="w-full px-3 py-2 pr-14 rounded-sm bg-light-surface-container-lowest border border-light-outline-variant text-light-on-surface placeholder:text-light-on-surface-variant font-body text-body-md focus:border-light-primary focus:outline-none"
                  />
                  <button
                    type="button"
                    onClick={() => setShowCreatePassword((s) => !s)}
                    className="absolute right-2 top-1/2 -translate-y-1/2 px-1.5 py-0.5 text-label-sm font-label text-light-primary hover:underline cursor-pointer"
                  >
                    {showCreatePassword ? 'Hide' : 'Show'}
                  </button>
                </div>
                <div className="flex flex-wrap items-center gap-3 font-label text-label-sm pt-0.5">
                  <span className={createPwRules.hasMinLen ? 'text-success' : 'text-light-on-surface-variant'}>
                    {createPwRules.hasMinLen ? '✓' : '○'} 8+ chars
                  </span>
                  <span className={createPwRules.hasLetter ? 'text-success' : 'text-light-on-surface-variant'}>
                    {createPwRules.hasLetter ? '✓' : '○'} Letter
                  </span>
                  <span
                    className={
                      createPwRules.hasDigitOrSymbol ? 'text-success' : 'text-light-on-surface-variant'
                    }
                  >
                    {createPwRules.hasDigitOrSymbol ? '✓' : '○'} Number / symbol
                  </span>
                </div>
              </div>

              <label className="flex flex-col gap-gutter-xs">
                <span className="font-label text-label-md text-light-on-surface-variant">
                  Account Role
                </span>
                <select
                  value={role}
                  onChange={(e) => setRole(e.target.value as UserRole)}
                  className={INPUT_CLASS}
                >
                  <option value="admin">Normal Admin (Supervise + Selected Rights)</option>
                  <option value="super_admin">Super Admin (Full System Control)</option>
                </select>
              </label>
            </div>

            {role === 'admin' && (
              <div className="p-gutter-md rounded-sm bg-light-surface-container-low border border-light-outline-variant flex flex-col gap-gutter-sm">
                <div className="flex flex-wrap items-center justify-between gap-gutter-sm">
                  <span className="font-label text-label-md text-light-on-surface">
                    Assign Permissions for This Normal Admin
                  </span>
                  <div className="flex flex-wrap items-center gap-gutter-xs">
                    <button
                      type="button"
                      onClick={() => setPerms({ ...DEFAULT_ADMIN_PERMS })}
                      className="px-2.5 py-1 rounded-xs border border-light-outline-variant bg-light-surface-container-lowest text-light-on-surface hover:bg-light-surface-container font-label text-label-sm cursor-pointer"
                    >
                      Supervise only
                    </button>
                    <button
                      type="button"
                      onClick={() => setPerms({ ...ADD_EDIT_PERMS })}
                      className="px-2.5 py-1 rounded-xs border border-light-outline-variant bg-light-surface-container-lowest text-light-on-surface hover:bg-light-surface-container font-label text-label-sm cursor-pointer"
                    >
                      Supervise + Add/Edit
                    </button>
                    <button
                      type="button"
                      onClick={() => setPerms({ ...ALL_PERMS })}
                      className="px-2.5 py-1 rounded-xs border border-light-outline-variant bg-light-surface-container-lowest text-light-on-surface hover:bg-light-surface-container font-label text-label-sm cursor-pointer"
                    >
                      All staff rights
                    </button>
                  </div>
                </div>
                <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-gutter-xs">
                  {PERMISSION_ITEMS.map((item) => (
                    <label
                      key={item.key}
                      className="p-2.5 rounded-xs bg-light-surface-container-lowest border border-light-outline-variant flex items-start gap-2 cursor-pointer"
                    >
                      <input
                        type="checkbox"
                        checked={perms[item.key]}
                        disabled={item.key === 'canView'}
                        onChange={(e) =>
                          setPerms((prev) => ({ ...prev, [item.key]: e.target.checked }))
                        }
                        className="mt-0.5 w-4 h-4 accent-light-primary"
                      />
                      <div>
                        <div className="font-label text-label-md text-light-on-surface">
                          {item.label}
                        </div>
                        <div className="font-body text-label-sm text-light-on-surface-variant">
                          {item.hint}
                        </div>
                      </div>
                    </label>
                  ))}
                </div>
              </div>
            )}

            <label className="inline-flex items-center gap-gutter-xs font-body text-body-md text-light-on-surface cursor-pointer">
              <input
                type="checkbox"
                checked={mustChange}
                onChange={(e) => setMustChange(e.target.checked)}
                className="w-4 h-4 accent-light-primary"
              />
              <span>Prompt user to change password on first sign-in</span>
            </label>

            <div className="flex flex-wrap items-center justify-end gap-gutter-sm pt-gutter-sm border-t border-light-outline-variant">
              <button
                type="button"
                onClick={() => updateUsersQuery({ tab: undefined })}
                className="px-4 py-2 rounded-sm border border-light-outline-variant bg-light-surface-container-lowest text-light-on-surface hover:bg-light-surface-container font-label text-label-md cursor-pointer"
              >
                Cancel
              </button>
              <button
                type="submit"
                disabled={creating}
                className="inline-flex items-center gap-gutter-xs px-5 py-2 rounded-sm bg-light-primary text-light-on-primary hover:bg-light-primary-container font-label text-label-lg cursor-pointer disabled:opacity-60"
              >
                <span className="material-symbols-outlined text-[18px]" aria-hidden="true">
                  person_add
                </span>
                <span>{creating ? 'Creating account...' : 'Create user account'}</span>
              </button>
            </div>
          </form>
        </section>
      )}

      {/* TAB 3: Security Audit Log */}
      {activeTab === 'audit' && (
        <div className="flex flex-col gap-gutter-sm">
          <div className="bg-light-surface-container-lowest border border-light-outline-variant rounded p-gutter-sm flex flex-col sm:flex-row items-stretch sm:items-center gap-gutter-sm">
            <div className="relative flex-1">
              <span
                className="material-symbols-outlined text-[18px] text-light-on-surface-variant absolute left-3 top-1/2 -translate-y-1/2"
                aria-hidden="true"
              >
                search
              </span>
              <input
                type="search"
                value={auditSearchInput}
                onChange={(e) => {
                  const raw = e.target.value;
                  setAuditSearchInput(raw);
                  updateUsersQuery({ aq: raw.trim() || undefined });
                }}
                placeholder="Filter audit log by username, action, student Reg.No, or details..."
                className="w-full pl-9 pr-3 py-2 rounded-sm bg-light-surface-container-lowest border border-light-outline-variant text-light-on-surface placeholder:text-light-on-surface-variant font-body text-body-md focus:border-light-primary focus:outline-none"
              />
            </div>
            {auditSearch.trim() !== '' && (
              <button
                type="button"
                onClick={() => {
                  setAuditSearchInput('');
                  updateUsersQuery({ aq: undefined });
                }}
                className="px-3 py-2 rounded-sm border border-light-outline-variant bg-light-surface-container-lowest text-light-primary hover:bg-light-surface-container-low font-label text-label-md cursor-pointer whitespace-nowrap"
              >
                Reset filters
              </button>
            )}
            <button
              type="button"
              onClick={() => void refreshAuditLogs()}
              className="px-3 py-2 rounded-sm border border-light-outline-variant bg-light-surface-container-lowest text-light-primary hover:bg-light-surface-container-low font-label text-label-md cursor-pointer whitespace-nowrap"
            >
              Reload logs
            </button>
          </div>

          <section className="bg-light-surface-container-lowest border border-light-outline-variant rounded overflow-x-auto">
            <table className="w-full border-collapse text-left">
              <thead>
                <tr className="bg-light-surface-container-low border-b border-light-outline-variant">
                  <th className="px-4 py-2.5 font-label text-label-sm uppercase text-light-on-surface-variant">
                    Time
                  </th>
                  <th className="px-4 py-2.5 font-label text-label-sm uppercase text-light-on-surface-variant">
                    Actor
                  </th>
                  <th className="px-4 py-2.5 font-label text-label-sm uppercase text-light-on-surface-variant">
                    Action
                  </th>
                  <th className="px-4 py-2.5 font-label text-label-sm uppercase text-light-on-surface-variant">
                    Target &amp; Details
                  </th>
                  <th className="px-4 py-2.5 font-label text-label-sm uppercase text-light-on-surface-variant">
                    IP
                  </th>
                </tr>
              </thead>
              <tbody className="divide-y divide-light-outline-variant">
                {filteredLogs.length === 0 ? (
                  <tr>
                    <td
                      colSpan={5}
                      className="px-4 py-8 text-center font-body text-body-md text-light-on-surface-variant"
                    >
                      No audit events found.
                    </td>
                  </tr>
                ) : (
                  filteredLogs.map((log) => (
                    <tr key={log.id}>
                      <td className="px-4 py-2.5 font-mono text-label-sm text-light-on-surface-variant whitespace-nowrap tabular-nums">
                        {new Date(log.createdAt).toLocaleString()}
                      </td>
                      <td className="px-4 py-2.5 font-mono text-mono-md text-light-on-surface whitespace-nowrap">
                        @{log.actorUsername}
                      </td>
                      <td className="px-4 py-2.5 font-mono text-label-sm text-light-primary whitespace-nowrap">
                        {log.action}
                      </td>
                      <td className="px-4 py-2.5 font-body text-body-md text-light-on-surface-variant">
                        {log.target ? (
                          <strong className="text-light-on-surface">{log.target}: </strong>
                        ) : null}
                        {log.details || '—'}
                      </td>
                      <td className="px-4 py-2.5 font-mono text-label-sm text-light-on-surface-variant whitespace-nowrap">
                        {log.ipAddress || '—'}
                      </td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </section>
        </div>
      )}
    </div>
  );
};
