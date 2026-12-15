import React, { useEffect, useState } from 'react';
import { useRecords } from '../context/RecordsContext';

interface AccountCredentialsModalProps {
  open: boolean;
  onClose: () => void;
}

export const AccountCredentialsModal: React.FC<AccountCredentialsModalProps> = ({ open, onClose }) => {
  const { user, isSuperAdmin, changeOwnCredentials } = useRecords();

  const [newUsername, setNewUsername] = useState('');
  const [newFullName, setNewFullName] = useState('');
  const [currentPassword, setCurrentPassword] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [showPasswords, setShowPasswords] = useState(false);
  const [busy, setBusy] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  useEffect(() => {
    if (open && user) {
      setNewUsername(user.username);
      setNewFullName(user.fullName);
      setCurrentPassword('');
      setNewPassword('');
      setConfirmPassword('');
      setErrorMsg(null);
    }
  }, [open, user]);

  if (!open || !user) return null;

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setErrorMsg(null);

    if (!currentPassword) {
      setErrorMsg('Enter your current password to confirm changes.');
      return;
    }
    if (newPassword && newPassword.length < 8) {
      setErrorMsg('New password must be at least 8 characters with letters and a number or symbol.');
      return;
    }
    if (newPassword && newPassword !== confirmPassword) {
      setErrorMsg('New password and confirmation do not match.');
      return;
    }

    setBusy(true);
    try {
      await changeOwnCredentials({
        currentPassword,
        ...(isSuperAdmin && newUsername.trim() && newUsername.trim().toLowerCase() !== user.username
          ? { newUsername: newUsername.trim().toLowerCase() }
          : {}),
        ...(newFullName.trim() && newFullName.trim() !== user.fullName
          ? { newFullName: newFullName.trim() }
          : {}),
        ...(newPassword ? { newPassword } : {}),
      });
      onClose();
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Unable to update credentials.');
    } finally {
      setBusy(false);
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/45 p-gutter-md"
      role="dialog"
      aria-modal="true"
      aria-labelledby="account-credentials-title"
    >
      <div className="w-full max-w-md bg-light-surface-container-lowest border border-light-outline-variant rounded shadow-lg overflow-hidden flex flex-col max-h-[92vh]">
        <header className="px-gutter-md py-gutter-sm border-b border-light-outline-variant flex items-center justify-between gap-gutter-sm bg-light-surface-container-low">
          <div>
            <h2 id="account-credentials-title" className="font-title text-title-md text-light-on-surface">
              My Account &amp; Credentials
            </h2>
            <p className="font-body text-body-md text-light-on-surface-variant">
              {isSuperAdmin
                ? 'Update your Super Admin username, display name, or password.'
                : 'Update your display name or change your sign-in password.'}
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close credentials modal"
            className="p-1.5 rounded-sm text-light-on-surface-variant hover:bg-light-surface-container cursor-pointer"
          >
            <span className="material-symbols-outlined text-[20px]" aria-hidden="true">
              close
            </span>
          </button>
        </header>

        <form onSubmit={handleSubmit} className="p-gutter-md flex flex-col gap-gutter-md overflow-y-auto">
          {errorMsg && (
            <div
              role="alert"
              className="px-3 py-2 rounded-sm bg-light-error-container border border-light-error text-light-on-error-container font-body text-body-md"
            >
              {errorMsg}
            </div>
          )}

          <label className="flex flex-col gap-gutter-xs">
            <span className="font-label text-label-md text-light-on-surface-variant">
              Username {!isSuperAdmin && '(managed by Super Admin)'}
            </span>
            <input
              type="text"
              value={newUsername}
              disabled={!isSuperAdmin}
              onChange={(e) => setNewUsername(e.target.value)}
              className="w-full px-3 py-2 rounded-sm bg-light-surface-container-lowest border border-light-outline-variant text-light-on-surface font-mono text-mono-md disabled:bg-light-surface-container-low disabled:text-light-on-surface-variant focus:border-light-primary focus:outline-none"
            />
          </label>

          <label className="flex flex-col gap-gutter-xs">
            <span className="font-label text-label-md text-light-on-surface-variant">Display name</span>
            <input
              type="text"
              value={newFullName}
              onChange={(e) => setNewFullName(e.target.value)}
              className="w-full px-3 py-2 rounded-sm bg-light-surface-container-lowest border border-light-outline-variant text-light-on-surface font-body text-body-md focus:border-light-primary focus:outline-none"
            />
          </label>

          <div className="border-t border-light-outline-variant pt-gutter-sm flex flex-col gap-gutter-sm">
            <label className="flex flex-col gap-gutter-xs">
              <span className="font-label text-label-md text-light-on-surface-variant">
                Current password (required)
              </span>
              <input
                type={showPasswords ? 'text' : 'password'}
                required
                autoComplete="current-password"
                value={currentPassword}
                onChange={(e) => setCurrentPassword(e.target.value)}
                placeholder="Enter your current password"
                className="w-full px-3 py-2 rounded-sm bg-light-surface-container-lowest border border-light-outline-variant text-light-on-surface font-body text-body-md focus:border-light-primary focus:outline-none"
              />
            </label>

            <label className="flex flex-col gap-gutter-xs">
              <span className="font-label text-label-md text-light-on-surface-variant">
                New password (leave blank to keep existing)
              </span>
              <input
                type={showPasswords ? 'text' : 'password'}
                autoComplete="new-password"
                value={newPassword}
                onChange={(e) => setNewPassword(e.target.value)}
                placeholder="Min. 8 chars (letters + number/symbol)"
                className="w-full px-3 py-2 rounded-sm bg-light-surface-container-lowest border border-light-outline-variant text-light-on-surface font-body text-body-md focus:border-light-primary focus:outline-none"
              />
            </label>

            {newPassword.length > 0 && (
              <label className="flex flex-col gap-gutter-xs">
                <span className="font-label text-label-md text-light-on-surface-variant">
                  Confirm new password
                </span>
                <input
                  type={showPasswords ? 'text' : 'password'}
                  autoComplete="new-password"
                  value={confirmPassword}
                  onChange={(e) => setConfirmPassword(e.target.value)}
                  placeholder="Re-enter new password"
                  className="w-full px-3 py-2 rounded-sm bg-light-surface-container-lowest border border-light-outline-variant text-light-on-surface font-body text-body-md focus:border-light-primary focus:outline-none"
                />
              </label>
            )}

            <label className="inline-flex items-center gap-gutter-xs font-body text-body-md text-light-on-surface-variant cursor-pointer">
              <input
                type="checkbox"
                checked={showPasswords}
                onChange={(e) => setShowPasswords(e.target.checked)}
                className="w-4 h-4 accent-light-primary"
              />
              <span>Show passwords</span>
            </label>
          </div>

          <footer className="pt-gutter-sm border-t border-light-outline-variant flex items-center justify-end gap-gutter-sm">
            <button
              type="button"
              onClick={onClose}
              className="px-3.5 py-2 rounded-sm border border-light-outline-variant bg-light-surface-container-lowest text-light-on-surface font-label text-label-md hover:bg-light-surface-container cursor-pointer"
            >
              Cancel
            </button>
            <button
              type="submit"
              disabled={busy}
              className="px-4 py-2 rounded-sm bg-light-primary text-light-on-primary hover:bg-light-primary-container font-label text-label-md cursor-pointer disabled:opacity-60"
            >
              {busy ? 'Saving...' : 'Save credentials'}
            </button>
          </footer>
        </form>
      </div>
    </div>
  );
};
