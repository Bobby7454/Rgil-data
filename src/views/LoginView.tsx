import React, { useState } from 'react';
import { useRecords } from '../context/RecordsContext';
import campusEditorialImg from '../assets/images/rgil_law_campus_editorial_1797188127026.jpg';

export const LoginView: React.FC = () => {
  const { needsInitialSetup, initializeSuperAdmin, signIn } = useRecords();

  const [username, setUsername] = useState(needsInitialSetup ? 'superadmin' : '');
  const [fullName, setFullName] = useState('Super Administrator');
  const [password, setPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [imgError, setImgError] = useState(false);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setErrorMsg(null);

    const cleanUser = username.trim().toLowerCase();
    if (!cleanUser) {
      setErrorMsg('Enter your username.');
      return;
    }

    if (needsInitialSetup) {
      if (!/^[a-zA-Z0-9._-]{3,40}$/.test(cleanUser)) {
        setErrorMsg('Username must be 3–40 characters (letters, numbers, dots, underscores, or hyphens).');
        return;
      }
      if (!fullName.trim()) {
        setErrorMsg('Enter the administrator display name.');
        return;
      }
      if (password.length < 8) {
        setErrorMsg('Password must be at least 8 characters and include letters plus a number or symbol.');
        return;
      }
      if (password !== confirmPassword) {
        setErrorMsg('Passwords do not match.');
        return;
      }
    } else if (!password) {
      setErrorMsg('Enter your password.');
      return;
    }

    setSubmitting(true);
    try {
      if (needsInitialSetup) {
        await initializeSuperAdmin({
          username: cleanUser,
          fullName: fullName.trim(),
          password,
        });
      } else {
        await signIn(cleanUser, password);
      }
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Unable to sign in. Please try again.');
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="min-h-screen w-full grid grid-cols-1 lg:grid-cols-12 bg-white text-[#14172B] font-body antialiased">
      {/* Left Architectural Institutional Showcase */}
      <aside className="hidden lg:flex lg:col-span-6 xl:col-span-7 relative overflow-hidden bg-[#15182E]">
        {!imgError ? (
          <img
            src={campusEditorialImg}
            alt="Classical sandstone colonnade and teakwood law library at Rajiv Gandhi Institute of Law"
            referrerPolicy="no-referrer"
            onError={() => setImgError(true)}
            className="absolute inset-0 h-full w-full object-cover object-center"
          />
        ) : (
          <div
            aria-hidden="true"
            className="absolute inset-0 bg-gradient-to-br from-[#1C2142] via-[#15182E] to-[#0D1020]"
          />
        )}

        {/* Measured multi-stop scrim for crisp legibility over photography */}
        <div
          aria-hidden="true"
          className="absolute inset-0 bg-gradient-to-t from-[#0F1224] via-[#15182E]/70 to-[#0F1224]/55"
        />
        <div
          aria-hidden="true"
          className="absolute inset-0 bg-gradient-to-r from-[#0F1224]/40 via-transparent to-[#0F1224]/25"
        />

        {/* Editorial Content Rail */}
        <div className="relative z-10 flex flex-col justify-between w-full p-12 xl:p-16">
          {/* Top Institutional Crest Lockup */}
          <div className="flex items-center gap-3.5">
            <div className="w-11 h-11 rounded-lg bg-[#15182E]/80 backdrop-blur-sm border border-[#D4C089]/45 text-[#E8D7A8] flex items-center justify-center shrink-0">
              <span className="material-symbols-outlined text-[22px]" aria-hidden="true">
                balance
              </span>
            </div>
            <div className="min-w-0">
              <p className="font-headline text-[19px] font-semibold tracking-[-0.01em] text-white leading-snug">
                Rajiv Gandhi Institute of Law
              </p>
              <p className="text-[13px] text-white/70 leading-snug">
                Kakinada · Andhra Pradesh
              </p>
            </div>
          </div>

          {/* Bottom-Anchored Editorial Statement */}
          <div className="max-w-[540px] flex flex-col gap-7">
            <div className="flex flex-col gap-3">
              <p className="text-[13px] font-semibold text-[#E8D7A8] tracking-[0.01em]">
                Affiliated to Adikavi Nannaya University, Rajamahendravaram
              </p>
              <h1 className="font-headline text-[36px] xl:text-[42px] font-bold leading-[1.12] tracking-[-0.02em] text-white text-balance">
                Academic Records &amp; Examination Portal
              </h1>
              <p className="text-[15px] leading-[1.6] text-white/78 max-w-[46ch] text-pretty">
                Unified administration for student admissions, semester results, readmissions, and official academic reporting.
              </p>
            </div>

            <div className="grid grid-cols-2 gap-8 pt-6 border-t border-white/15">
              <div>
                <p className="text-[12px] font-semibold text-[#E8D7A8]">Programmes</p>
                <p className="text-[14px] text-white/90 mt-1">
                  LL.B. (3-Year) · B.A. LL.B. (5-Year)
                </p>
              </div>
              <div>
                <p className="text-[12px] font-semibold text-[#E8D7A8]">Division</p>
                <p className="text-[14px] text-white/90 mt-1">
                  Academic &amp; Examination Cell
                </p>
              </div>
            </div>

            <p className="text-[12px] text-white/50">
              © Rajiv Gandhi Institute of Law, Kakinada
            </p>
          </div>
        </div>
      </aside>

      {/* Right Sign-In Workspace — Single Aligned Vertical Rail */}
      <main className="lg:col-span-6 xl:col-span-5 min-h-screen flex flex-col justify-between bg-white px-6 py-8 sm:px-12 sm:py-10 lg:px-14 xl:px-16">
        {/* Top Bar: Mobile Crest / Desktop Quiet Identifier */}
        <div className="w-full max-w-[388px] mx-auto">
          <div className="flex lg:hidden items-center gap-3 pb-6 border-b border-slate-200">
            <div className="w-10 h-10 rounded-lg bg-[#292E52] text-[#E8D7A8] flex items-center justify-center shrink-0">
              <span className="material-symbols-outlined text-[20px]" aria-hidden="true">
                balance
              </span>
            </div>
            <div className="min-w-0">
              <p className="font-headline text-[17px] font-bold text-[#14172B] leading-tight truncate">
                Rajiv Gandhi Institute of Law
              </p>
              <p className="text-[12px] text-slate-500 leading-tight mt-0.5">
                Kakinada · Andhra Pradesh
              </p>
            </div>
          </div>

          <div className="hidden lg:flex items-center justify-between text-[13px] text-slate-400">
            <span>RGIL Academic Portal</span>
            <span>Staff Access</span>
          </div>
        </div>

        {/* Center Sign-In Form */}
        <div className="w-full max-w-[388px] mx-auto my-auto py-10 flex flex-col gap-7">
          <header className="flex flex-col gap-2">
            <p className="text-[13px] font-semibold text-[#6E5D28]">
              {needsInitialSetup ? 'Initial Setup' : 'Account Sign In'}
            </p>
            <h2 className="font-headline text-[30px] sm:text-[32px] font-bold leading-[1.18] tracking-[-0.02em] text-[#14172B] text-balance">
              {needsInitialSetup ? 'Create administrator account' : 'Welcome back'}
            </h2>
            <p className="text-[15px] leading-[1.5] text-slate-500 text-pretty">
              {needsInitialSetup
                ? 'Set up the primary administrator account to begin using the portal.'
                : 'Enter your staff credentials to continue.'}
            </p>
          </header>

          {errorMsg && (
            <div
              role="alert"
              className="flex items-start gap-2.5 px-3.5 py-3 rounded-lg bg-[#FEF2F2] border border-[#FECACA] text-[#991B1B] text-[14px] leading-snug"
            >
              <span className="material-symbols-outlined text-[18px] mt-0.5 shrink-0" aria-hidden="true">
                error
              </span>
              <span>{errorMsg}</span>
            </div>
          )}

          <form onSubmit={handleSubmit} className="flex flex-col gap-5" noValidate>
            <div className="flex flex-col gap-1.5">
              <label htmlFor="login-username" className="text-[13px] font-semibold text-slate-700">
                Username
              </label>
              <input
                id="login-username"
                type="text"
                required
                autoComplete="username"
                value={username}
                onChange={(e) => setUsername(e.target.value)}
                placeholder={needsInitialSetup ? 'superadmin' : 'Enter your username'}
                className="h-11 w-full px-3.5 rounded-lg bg-white border border-slate-300 text-[15px] text-[#14172B] placeholder:text-slate-400 transition-colors duration-150 hover:border-slate-400 focus:border-[#292E52] focus:ring-4 focus:ring-[#292E52]/10 focus:outline-none"
              />
            </div>

            {needsInitialSetup && (
              <div className="flex flex-col gap-1.5">
                <label htmlFor="login-fullname" className="text-[13px] font-semibold text-slate-700">
                  Full name
                </label>
                <input
                  id="login-fullname"
                  type="text"
                  required
                  value={fullName}
                  onChange={(e) => setFullName(e.target.value)}
                  placeholder="Principal / Registrar"
                  className="h-11 w-full px-3.5 rounded-lg bg-white border border-slate-300 text-[15px] text-[#14172B] placeholder:text-slate-400 transition-colors duration-150 hover:border-slate-400 focus:border-[#292E52] focus:ring-4 focus:ring-[#292E52]/10 focus:outline-none"
                />
              </div>
            )}

            <div className="flex flex-col gap-1.5">
              <label htmlFor="login-password" className="text-[13px] font-semibold text-slate-700">
                Password
              </label>
              <div className="relative">
                <input
                  id="login-password"
                  type={showPassword ? 'text' : 'password'}
                  required
                  autoComplete={needsInitialSetup ? 'new-password' : 'current-password'}
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  placeholder={needsInitialSetup ? 'Minimum 8 characters' : 'Enter your password'}
                  className="h-11 w-full pl-3.5 pr-11 rounded-lg bg-white border border-slate-300 text-[15px] text-[#14172B] placeholder:text-slate-400 transition-colors duration-150 hover:border-slate-400 focus:border-[#292E52] focus:ring-4 focus:ring-[#292E52]/10 focus:outline-none"
                />
                <button
                  type="button"
                  onClick={() => setShowPassword((prev) => !prev)}
                  aria-label={showPassword ? 'Hide password' : 'Show password'}
                  className="absolute right-0.5 top-1/2 -translate-y-1/2 w-10 h-10 rounded-md flex items-center justify-center text-slate-400 hover:text-slate-700 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#292E52]/30 transition-colors duration-150 cursor-pointer"
                >
                  <span className="material-symbols-outlined text-[19px]" aria-hidden="true">
                    {showPassword ? 'visibility_off' : 'visibility'}
                  </span>
                </button>
              </div>
            </div>

            {needsInitialSetup && (
              <div className="flex flex-col gap-1.5">
                <label htmlFor="login-confirm-password" className="text-[13px] font-semibold text-slate-700">
                  Confirm password
                </label>
                <input
                  id="login-confirm-password"
                  type={showPassword ? 'text' : 'password'}
                  required
                  autoComplete="new-password"
                  value={confirmPassword}
                  onChange={(e) => setConfirmPassword(e.target.value)}
                  placeholder="Re-enter your password"
                  className="h-11 w-full px-3.5 rounded-lg bg-white border border-slate-300 text-[15px] text-[#14172B] placeholder:text-slate-400 transition-colors duration-150 hover:border-slate-400 focus:border-[#292E52] focus:ring-4 focus:ring-[#292E52]/10 focus:outline-none"
                />
              </div>
            )}

            <button
              type="submit"
              disabled={submitting}
              className="mt-1 h-11 w-full inline-flex items-center justify-center gap-2 px-5 rounded-lg bg-[#292E52] text-white text-[15px] font-semibold hover:bg-[#1E2240] active:scale-[0.99] focus-visible:outline-none focus-visible:ring-4 focus-visible:ring-[#292E52]/25 transition-all duration-150 cursor-pointer disabled:opacity-60 disabled:pointer-events-none whitespace-nowrap"
            >
              <span>
                {submitting
                  ? 'Signing in…'
                  : needsInitialSetup
                    ? 'Create account & continue'
                    : 'Sign in'}
              </span>
              {!submitting && (
                <span className="material-symbols-outlined text-[18px]" aria-hidden="true">
                  arrow_forward
                </span>
              )}
            </button>
          </form>
        </div>

        {/* Bottom Quiet Footnote */}
        <footer className="w-full max-w-[388px] mx-auto pt-6 border-t border-slate-100 flex items-center justify-between gap-4 text-[12px] text-slate-400">
          <span>Authorized faculty &amp; administrative staff only.</span>
          <span className="lg:hidden whitespace-nowrap shrink-0">© RGIL</span>
        </footer>
      </main>
    </div>
  );
};
