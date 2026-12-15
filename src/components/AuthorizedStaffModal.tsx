import React, { useEffect, useState } from 'react';
import { useRecords } from '../context/RecordsContext';
import type { AuthUser, UserPermissions, UserRole } from '../types/academic';

interface AuthorizedStaffModalProps {
  open: boolean;
  onClose: () => void;
}

const DEFAULT_ADMIN_PERMS: UserPermissions = {
  canView: true,
  canAdd: false,
  canEdit: false,
  canDelete: false,
  canBulkUpload: false,
  canAknuSync: false,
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
  { key: 'canEdit', label: 'Edit details', hint: 'Edit profiles, status, marks & corrections' },
  { key: 'canDelete', label: 'Delete records', hint: 'Remove/archive student records' },
  { key: 'canBulkUpload', label: 'Bulk upload', hint: 'Import Excel/CSV students & results' },
  { key: 'canAknuSync', label: 'AKNU sync', hint: 'Fetch & save live AKNU university results' },
  { key: 'canExport', label: 'Export Excel', hint: 'Download spreadsheets & full workbook' },
];

export const AuthorizedStaffModal: React.FC<AuthorizedStaffModalProps> = ({ open, onClose }) => {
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
  } = useRecords();

  const [activeTab, setActiveTab] = useState<'users' | 'create' | 'audit'>('users');
  const [busy, setBusy] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  // Create user form state
  const [username, setUsername] = useState('');
  const [fullName, setFullName] = useState('');
  const [password, setPassword] = useState('');
  const [role, setRole] = useState<UserRole>('admin');
  const [mustChange, setMustChange] = useState(true);
  const [perms, setPerms] = useState<UserPermissions>({ ...DEFAULT_ADMIN_PERMS });

  // Inline password reset & delete confirmation state
  const [resetTargetId, setResetTargetId] = useState<string | null>(null);
  const [resetPasswordValue, setResetPasswordValue] = useState('');
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);

  useEffect(() => {
    if (open && isSuperAdmin) {
      setErrorMsg(null);
      void refreshStaffUsers();
      void refreshAuditLogs();
    }
  }, [isSuperAdmin, open, refreshAuditLogs, refreshStaffUsers]);

  if (!open || !isSuperAdmin) return null;

  const handleCreate = async (e: React.FormEvent) => {
    e.preventDefault();
    setErrorMsg(null);
    const cleanUser = username.trim().toLowerCase();
    if (!/^[a-zA-Z0-9._-]{3,40}$/.test(cleanUser)) {
      setErrorMsg('Username must be 3–40 characters (letters, numbers, dots, underscores, hyphens).');
      return;
    }
    if (!fullName.trim()) {
      setErrorMsg('Full name is required.');
      return;
    }
    if (password.length < 8) {
      setErrorMsg('Password must be at least 8 characters and include letters plus a number or symbol.');
      return;
    }

    setBusy(true);
    try {
      await createStaffUser({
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
      setActiveTab('users');
      void refreshAuditLogs();
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Unable to create user.');
    } finally {
      setBusy(false);
    }
  };

  const handleTogglePerm = async (target: AuthUser, key: keyof UserPermissions) => {
    if (target.role === 'super_admin') return;
    setErrorMsg(null);
    setBusy(true);
    try {
      await updateStaffUser(target.id, {
        permissions: {
          ...target.permissions,
          [key]: !target.permissions[key],
        },
      });
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Unable to update permission.');
    } finally {
      setBusy(false);
    }
  };

  const handleToggleActive = async (target: AuthUser) => {
    setErrorMsg(null);
    setBusy(true);
    try {
      await updateStaffUser(target.id, { isActive: !target.isActive });
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Unable to update account status.');
    } finally {
      setBusy(false);
    }
  };

  const handleUnlock = async (target: AuthUser) => {
    setErrorMsg(null);
    setBusy(true);
    try {
      await updateStaffUser(target.id, { unlockAccount: true });
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Unable to unlock account.');
    } finally {
      setBusy(false);
    }
  };

  const handleResetPasswordSubmit = async (target: AuthUser) => {
    setErrorMsg(null);
    if (resetPasswordValue.length < 8) {
      setErrorMsg('Temporary password must be at least 8 characters with letters and a number/symbol.');
      return;
    }
    setBusy(true);
    try {
      await updateStaffUser(target.id, {
        resetPassword: resetPasswordValue,
        mustChangePassword: true,
      });
      setResetTargetId(null);
      setResetPasswordValue('');
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Unable to reset password.');
    } finally {
      setBusy(false);
    }
  };

  const handleDelete = async (targetId: string) => {
    setErrorMsg(null);
    setBusy(true);
    try {
      await deleteStaffUser(targetId);
      setConfirmDeleteId(null);
      void refreshAuditLogs();
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Unable to delete user.');
    } finally {
      setBusy(false);
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/45 p-gutter-md"
      role="dialog"
      aria-modal="true"
      aria-labelledby="super-admin-panel-title"
    >
      <div className="w-full max-w-4xl bg-light-surface-container-lowest border border-light-outline-variant rounded shadow-lg overflow-hidden flex flex-col max-h-[92vh]">
        <header className="px-gutter-md py-gutter-sm border-b border-light-outline-variant flex items-center justify-between gap-gutter-sm bg-light-surface-container-low">
          <div>
            <h2 id="super-admin-panel-title" className="font-title text-title-md text-light-on-surface">
              Super Admin — Users, Permissions &amp; Security Audit
            </h2>
            <p className="font-body text-body-md text-light-on-surface-variant">
              Create or remove staff accounts and assign exact supervise, add, edit, delete, upload, and AKNU rights per user.
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close Super Admin panel"
            className="p-1.5 rounded-sm text-light-on-surface-variant hover:bg-light-surface-container cursor-pointer"
          >
            <span className="material-symbols-outlined text-[20px]" aria-hidden="true">
              close
            </span>
          </button>
        </header>

        {/* Panel Navigation Tabs */}
        <div className="px-gutter-md pt-2 border-b border-light-outline-variant flex items-center gap-gutter-md bg-light-surface-container-lowest">
          <button
            type="button"
            onClick={() => setActiveTab('users')}
            className={`px-1 py-2 border-b-2 font-label text-label-md cursor-pointer ${
              activeTab === 'users'
                ? 'border-light-primary text-light-primary'
                : 'border-transparent text-light-on-surface-variant hover:text-light-on-surface'
            }`}
          >
            Staff Accounts ({staffUsers.length})
          </button>
          <button
            type="button"
            onClick={() => setActiveTab('create')}
            className={`px-1 py-2 border-b-2 font-label text-label-md cursor-pointer ${
              activeTab === 'create'
                ? 'border-light-primary text-light-primary'
                : 'border-transparent text-light-on-surface-variant hover:text-light-on-surface'
            }`}
          >
            + Add New User
          </button>
          <button
            type="button"
            onClick={() => {
              setActiveTab('audit');
              void refreshAuditLogs();
            }}
            className={`px-1 py-2 border-b-2 font-label text-label-md cursor-pointer ${
              activeTab === 'audit'
                ? 'border-light-primary text-light-primary'
                : 'border-transparent text-light-on-surface-variant hover:text-light-on-surface'
            }`}
          >
            Security Audit Log
          </button>
        </div>

        <div className="p-gutter-md flex flex-col gap-gutter-md overflow-y-auto flex-1">
          {errorMsg && (
            <div
              role="alert"
              className="px-3 py-2 rounded-sm bg-light-error-container border border-light-error text-light-on-error-container font-body text-body-md"
            >
              {errorMsg}
            </div>
          )}

          {activeTab === 'users' && (
            <div className="flex flex-col gap-gutter-sm">
              {staffUsers.map((u) => {
                const isSelf = currentUser?.id === u.id;
                const isLocked = Boolean(u.lockedUntil && u.lockedUntil > Date.now());
                return (
                  <article
                    key={u.id}
                    className={`border rounded-sm p-gutter-sm flex flex-col gap-gutter-sm ${
                      u.isActive
                        ? 'border-light-outline-variant bg-light-surface-container-lowest'
                        : 'border-light-error/35 bg-light-surface-container-low opacity-85'
                    }`}
                  >
                    <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-gutter-sm">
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
                          {isSelf && (
                            <span className="px-2 py-0.5 rounded-xs bg-success-container text-on-success-container font-label text-label-sm">
                              You
                            </span>
                          )}
                        </div>
                        <div className="font-body text-label-md text-light-on-surface-variant mt-0.5">
                          Last sign-in:{' '}
                          {u.lastLoginAt ? new Date(u.lastLoginAt).toLocaleString() : 'Never'} · Active
                          sessions: {u.activeSessions ?? 0}
                        </div>
                      </div>

                      <div className="flex flex-wrap items-center gap-gutter-xs shrink-0">
                        {isLocked && (
                          <button
                            type="button"
                            disabled={busy}
                            onClick={() => void handleUnlock(u)}
                            className="px-2.5 py-1 rounded-xs bg-warning-container text-on-warning-container font-label text-label-md cursor-pointer"
                          >
                            Unlock
                          </button>
                        )}
                        {!isSelf && (
                          <>
                            <button
                              type="button"
                              disabled={busy}
                              onClick={() => {
                                setResetTargetId(resetTargetId === u.id ? null : u.id);
                                setResetPasswordValue('');
                              }}
                              className="px-2.5 py-1 rounded-xs border border-light-outline-variant bg-light-surface-container-low text-light-on-surface font-label text-label-md hover:bg-light-surface-container cursor-pointer"
                            >
                              Reset password
                            </button>
                            {(u.activeSessions ?? 0) > 0 && (
                              <button
                                type="button"
                                disabled={busy}
                                onClick={() => void revokeStaffSessions(u.id)}
                                className="px-2.5 py-1 rounded-xs border border-light-outline-variant bg-light-surface-container-low text-light-on-surface font-label text-label-md hover:bg-light-surface-container cursor-pointer"
                              >
                                Force sign-out
                              </button>
                            )}
                            <button
                              type="button"
                              disabled={busy}
                              onClick={() => void handleToggleActive(u)}
                              className="px-2.5 py-1 rounded-xs border border-light-outline-variant bg-light-surface-container-low text-light-on-surface font-label text-label-md hover:bg-light-surface-container cursor-pointer"
                            >
                              {u.isActive ? 'Suspend' : 'Activate'}
                            </button>
                            {confirmDeleteId === u.id ? (
                              <div className="inline-flex items-center gap-1">
                                <button
                                  type="button"
                                  disabled={busy}
                                  onClick={() => void handleDelete(u.id)}
                                  className="px-2.5 py-1 rounded-xs bg-light-error text-light-on-error font-label text-label-md cursor-pointer"
                                >
                                  Confirm delete
                                </button>
                                <button
                                  type="button"
                                  onClick={() => setConfirmDeleteId(null)}
                                  className="px-2 py-1 rounded-xs border border-light-outline-variant font-label text-label-md cursor-pointer"
                                >
                                  Cancel
                                </button>
                              </div>
                            ) : (
                              <button
                                type="button"
                                disabled={busy}
                                onClick={() => setConfirmDeleteId(u.id)}
                                className="px-2.5 py-1 rounded-xs bg-light-error-container text-light-on-error-container font-label text-label-md cursor-pointer"
                              >
                                Delete
                              </button>
                            )}
                          </>
                        )}
                      </div>
                    </div>

                    {/* Inline Password Reset Form */}
                    {resetTargetId === u.id && (
                      <div className="p-2.5 rounded-sm bg-light-surface-container-low border border-light-outline-variant flex flex-col sm:flex-row items-stretch sm:items-center gap-gutter-xs">
                        <input
                          type="password"
                          value={resetPasswordValue}
                          onChange={(e) => setResetPasswordValue(e.target.value)}
                          placeholder="New temporary password (min 8 chars)"
                          className="flex-1 px-3 py-1.5 rounded-sm bg-light-surface-container-lowest border border-light-outline-variant font-body text-body-md"
                        />
                        <button
                          type="button"
                          disabled={busy}
                          onClick={() => void handleResetPasswordSubmit(u)}
                          className="px-3 py-1.5 rounded-sm bg-light-primary text-light-on-primary font-label text-label-md cursor-pointer"
                        >
                          Apply reset
                        </button>
                        <button
                          type="button"
                          onClick={() => setResetTargetId(null)}
                          className="px-3 py-1.5 rounded-sm border border-light-outline-variant font-label text-label-md cursor-pointer"
                        >
                          Cancel
                        </button>
                      </div>
                    )}

                    {/* Per-User Granular Permissions Matrix */}
                    <div className="pt-2 border-t border-light-outline-variant flex flex-wrap items-center gap-2">
                      {u.role === 'super_admin' ? (
                        <span className="font-body text-label-md text-light-on-surface-variant">
                          Full unrestricted access (User Management, Audit Logs, Supervise, Add, Edit, Delete, Bulk Upload, AKNU Sync, Export).
                        </span>
                      ) : (
                        PERMISSION_ITEMS.map((item) => {
                          const enabled = Boolean(u.permissions[item.key]);
                          return (
                            <label
                              key={item.key}
                              title={item.hint}
                              className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded-xs border font-label text-label-md cursor-pointer transition-colors ${
                                enabled
                                  ? 'bg-success-container border-success/40 text-on-success-container'
                                  : 'bg-light-surface-container-low border-light-outline-variant text-light-on-surface-variant'
                              }`}
                            >
                              <input
                                type="checkbox"
                                checked={enabled}
                                disabled={busy || item.key === 'canView'}
                                onChange={() => void handleTogglePerm(u, item.key)}
                                className="w-3.5 h-3.5 accent-light-primary"
                              />
                              <span>{item.label}</span>
                            </label>
                          );
                        })
                      )}
                    </div>
                  </article>
                );
              })}
            </div>
          )}

          {activeTab === 'create' && (
            <form onSubmit={handleCreate} className="flex flex-col gap-gutter-md">
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-gutter-sm">
                <label className="flex flex-col gap-gutter-xs">
                  <span className="font-label text-label-md text-light-on-surface-variant">Username</span>
                  <input
                    type="text"
                    required
                    value={username}
                    onChange={(e) => setUsername(e.target.value)}
                    placeholder="e.g. exam_clerk1"
                    className="w-full px-3 py-2 rounded-sm bg-light-surface-container-lowest border border-light-outline-variant font-mono text-mono-md focus:border-light-primary focus:outline-none"
                  />
                </label>

                <label className="flex flex-col gap-gutter-xs">
                  <span className="font-label text-label-md text-light-on-surface-variant">Full name</span>
                  <input
                    type="text"
                    required
                    value={fullName}
                    onChange={(e) => setFullName(e.target.value)}
                    placeholder="e.g. K. Venkata Rao"
                    className="w-full px-3 py-2 rounded-sm bg-light-surface-container-lowest border border-light-outline-variant font-body text-body-md focus:border-light-primary focus:outline-none"
                  />
                </label>

                <label className="flex flex-col gap-gutter-xs">
                  <span className="font-label text-label-md text-light-on-surface-variant">
                    Initial password
                  </span>
                  <input
                    type="password"
                    required
                    value={password}
                    onChange={(e) => setPassword(e.target.value)}
                    placeholder="Min. 8 chars (letters + number/symbol)"
                    className="w-full px-3 py-2 rounded-sm bg-light-surface-container-lowest border border-light-outline-variant font-body text-body-md focus:border-light-primary focus:outline-none"
                  />
                </label>

                <label className="flex flex-col gap-gutter-xs">
                  <span className="font-label text-label-md text-light-on-surface-variant">Account role</span>
                  <select
                    value={role}
                    onChange={(e) => setRole(e.target.value as UserRole)}
                    className="w-full px-3 py-2 rounded-sm bg-light-surface-container-lowest border border-light-outline-variant font-body text-body-md"
                  >
                    <option value="admin">Normal Admin (Supervise + Selected Rights)</option>
                    <option value="super_admin">Super Admin (Full System Control)</option>
                  </select>
                </label>
              </div>

              {role === 'admin' && (
                <div className="p-gutter-sm rounded-sm bg-light-surface-container-low border border-light-outline-variant flex flex-col gap-gutter-sm">
                  <div className="flex items-center justify-between gap-gutter-sm">
                    <span className="font-label text-label-md text-light-on-surface">
                      Assign permissions for this Normal Admin
                    </span>
                    <div className="flex items-center gap-gutter-xs">
                      <button
                        type="button"
                        onClick={() => setPerms({ ...DEFAULT_ADMIN_PERMS })}
                        className="px-2 py-0.5 rounded-xs border border-light-outline-variant bg-light-surface-container-lowest font-label text-label-sm cursor-pointer"
                      >
                        Supervise only
                      </button>
                      <button
                        type="button"
                        onClick={() =>
                          setPerms({
                            ...DEFAULT_ADMIN_PERMS,
                            canAdd: true,
                            canEdit: true,
                          })
                        }
                        className="px-2 py-0.5 rounded-xs border border-light-outline-variant bg-light-surface-container-lowest font-label text-label-sm cursor-pointer"
                      >
                        Supervise + Add/Edit
                      </button>
                    </div>
                  </div>
                  <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-gutter-xs">
                    {PERMISSION_ITEMS.map((item) => (
                      <label
                        key={item.key}
                        className="p-2 rounded-xs bg-light-surface-container-lowest border border-light-outline-variant flex items-start gap-2 cursor-pointer"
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

              <div className="flex justify-end">
                <button
                  type="submit"
                  disabled={busy}
                  className="inline-flex items-center gap-gutter-xs px-4 py-2 rounded-sm bg-light-primary text-light-on-primary hover:bg-light-primary-container font-label text-label-lg cursor-pointer disabled:opacity-60"
                >
                  <span className="material-symbols-outlined text-[18px]" aria-hidden="true">
                    person_add
                  </span>
                  <span>{busy ? 'Creating...' : 'Create user account'}</span>
                </button>
              </div>
            </form>
          )}

          {activeTab === 'audit' && (
            <div className="border border-light-outline-variant rounded-sm overflow-x-auto">
              <table className="w-full border-collapse text-left">
                <thead>
                  <tr className="bg-light-surface-container-low border-b border-light-outline-variant">
                    <th className="px-3 py-2 font-label text-label-sm uppercase text-light-on-surface-variant">
                      Time
                    </th>
                    <th className="px-3 py-2 font-label text-label-sm uppercase text-light-on-surface-variant">
                      Actor
                    </th>
                    <th className="px-3 py-2 font-label text-label-sm uppercase text-light-on-surface-variant">
                      Action
                    </th>
                    <th className="px-3 py-2 font-label text-label-sm uppercase text-light-on-surface-variant">
                      Target &amp; Details
                    </th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-light-outline-variant">
                  {auditLogs.length === 0 ? (
                    <tr>
                      <td colSpan={4} className="px-3 py-6 text-center font-body text-body-md text-light-on-surface-variant">
                        No audit events recorded yet.
                      </td>
                    </tr>
                  ) : (
                    auditLogs.map((log) => (
                      <tr key={log.id}>
                        <td className="px-3 py-2 font-mono text-label-sm text-light-on-surface-variant whitespace-nowrap tabular-nums">
                          {new Date(log.createdAt).toLocaleString()}
                        </td>
                        <td className="px-3 py-2 font-mono text-mono-md text-light-on-surface whitespace-nowrap">
                          @{log.actorUsername}
                        </td>
                        <td className="px-3 py-2 font-mono text-label-sm text-light-primary whitespace-nowrap">
                          {log.action}
                        </td>
                        <td className="px-3 py-2 font-body text-body-md text-light-on-surface-variant">
                          {log.target ? <strong>{log.target}: </strong> : null}
                          {log.details || '—'}
                        </td>
                      </tr>
                    ))
                  )}
                </tbody>
              </table>
            </div>
          )}
        </div>

        <footer className="px-gutter-md py-gutter-sm border-t border-light-outline-variant bg-light-surface-container-low flex justify-end">
          <button
            type="button"
            onClick={onClose}
            className="px-4 py-1.5 rounded-sm border border-light-outline-variant bg-light-surface-container-lowest text-light-on-surface font-label text-label-md hover:bg-light-surface-container cursor-pointer"
          >
            Close
          </button>
        </footer>
      </div>
    </div>
  );
};
