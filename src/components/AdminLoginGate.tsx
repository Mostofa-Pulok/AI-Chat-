import React, { useState } from 'react';
import { Eye, EyeOff, Lock, MessageCircle, ShieldCheck } from 'lucide-react';

interface AdminLoginGateProps {
  needsSetup: boolean;
  initialAdminId?: string;
  onAuthenticated: (token: string, adminId: string) => void;
}

export const AdminLoginGate: React.FC<AdminLoginGateProps> = ({
  needsSetup,
  initialAdminId = '',
  onAuthenticated,
}) => {
  const [adminId, setAdminId] = useState(initialAdminId);
  const [password, setPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState('');

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError('');

    const cleanId = adminId.trim();
    if (!cleanId) {
      setError('Admin ID দিন।');
      return;
    }
    if (!password) {
      setError('Password দিন।');
      return;
    }
    if (needsSetup) {
      if (password.length < 8) {
        setError('Password কমপক্ষে ৮ অক্ষরের হতে হবে।');
        return;
      }
      if (password !== confirmPassword) {
        setError('দুটি Password মিলছে না।');
        return;
      }
    }

    setSubmitting(true);
    try {
      const endpoint = needsSetup
        ? '/api/admin/auth/setup'
        : '/api/admin/auth/login';
      const res = await fetch(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ adminId: cleanId, password }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data?.token) {
        setError(data?.error || 'Login failed. Please check your credentials.');
        return;
      }
      setPassword('');
      setConfirmPassword('');
      onAuthenticated(data.token, data.adminId || cleanId);
    } catch {
      setError('Server-এর সাথে সংযোগ পাওয়া যায়নি। আবার চেষ্টা করুন।');
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="min-h-screen bg-[#F8FAFC] flex flex-col items-center justify-center px-4 py-10">
      <div className="w-full max-w-md bg-white border border-slate-200 rounded-2xl shadow-sm overflow-hidden">
        <div className="bg-[#075E54] px-6 py-5 text-white flex items-center gap-3">
          <div className="w-10 h-10 rounded-xl bg-white/15 flex items-center justify-center shrink-0">
            {needsSetup ? (
              <ShieldCheck className="w-5 h-5" />
            ) : (
              <Lock className="w-5 h-5" />
            )}
          </div>
          <div className="min-w-0">
            <h1 className="text-base font-bold leading-tight">
              {needsSetup ? 'Set Admin Dashboard Login' : 'Admin Dashboard Login'}
            </h1>
            <p className="text-xs text-emerald-100 mt-0.5">
              {needsSetup
                ? 'প্রথমবার ড্যাশবোর্ড লক করতে Admin ID ও Password সেট করুন'
                : 'Dashboard দেখতে Admin ID ও Password দিন'}
            </p>
          </div>
        </div>

        <form onSubmit={handleSubmit} className="p-6 space-y-4">
          {needsSetup && (
            <div className="rounded-xl bg-amber-50 border border-amber-200 px-3.5 py-2.5 text-xs text-amber-900 leading-relaxed">
              এই Admin ID ও Password শুধুমাত্র ড্যাশবোর্ড (<code>/</code>)-এর জন্য।{' '}
              <code>/chat</code> লিংকে যেতে কোনো ID বা Password লাগবে না।
            </div>
          )}

          <div className="space-y-1.5">
            <label
              htmlFor="admin-id"
              className="block text-xs font-semibold text-slate-700"
            >
              Admin ID
            </label>
            <input
              id="admin-id"
              type="text"
              autoComplete="username"
              value={adminId}
              onChange={(e) => setAdminId(e.target.value)}
              placeholder="e.g. admin বা your email"
              className="w-full h-10 px-3 rounded-lg border border-slate-300 bg-white text-sm text-slate-900 placeholder:text-slate-400 focus:outline-none focus:ring-2 focus:ring-[#075E54]/30 focus:border-[#075E54]"
            />
          </div>

          <div className="space-y-1.5">
            <label
              htmlFor="admin-password"
              className="block text-xs font-semibold text-slate-700"
            >
              Password
            </label>
            <div className="relative">
              <input
                id="admin-password"
                type={showPassword ? 'text' : 'password'}
                autoComplete={needsSetup ? 'new-password' : 'current-password'}
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                placeholder={needsSetup ? 'কমপক্ষে ৮ অক্ষর' : 'আপনার Password দিন'}
                className="w-full h-10 pl-3 pr-10 rounded-lg border border-slate-300 bg-white text-sm text-slate-900 placeholder:text-slate-400 focus:outline-none focus:ring-2 focus:ring-[#075E54]/30 focus:border-[#075E54]"
              />
              <button
                type="button"
                onClick={() => setShowPassword((prev) => !prev)}
                aria-label={showPassword ? 'Hide password' : 'Show password'}
                className="absolute right-2.5 top-1/2 -translate-y-1/2 text-slate-400 hover:text-slate-700 p-1"
              >
                {showPassword ? (
                  <EyeOff className="w-4 h-4" />
                ) : (
                  <Eye className="w-4 h-4" />
                )}
              </button>
            </div>
          </div>

          {needsSetup && (
            <div className="space-y-1.5">
              <label
                htmlFor="admin-password-confirm"
                className="block text-xs font-semibold text-slate-700"
              >
                Confirm Password
              </label>
              <input
                id="admin-password-confirm"
                type={showPassword ? 'text' : 'password'}
                autoComplete="new-password"
                value={confirmPassword}
                onChange={(e) => setConfirmPassword(e.target.value)}
                placeholder="Password আবার লিখুন"
                className="w-full h-10 px-3 rounded-lg border border-slate-300 bg-white text-sm text-slate-900 placeholder:text-slate-400 focus:outline-none focus:ring-2 focus:ring-[#075E54]/30 focus:border-[#075E54]"
              />
            </div>
          )}

          {error && (
            <div className="rounded-lg bg-rose-50 border border-rose-200 px-3 py-2 text-xs text-rose-800">
              {error}
            </div>
          )}

          <button
            type="submit"
            disabled={submitting}
            className="w-full h-10 rounded-lg bg-[#075E54] hover:bg-[#064E46] disabled:opacity-60 text-white text-sm font-semibold transition-colors"
          >
            {submitting
              ? needsSetup
                ? 'Saving...'
                : 'Signing in...'
              : needsSetup
                ? 'Save & Open Dashboard'
                : 'Unlock Dashboard'}
          </button>

          <div className="pt-2 border-t border-slate-100 flex items-center justify-between text-xs text-slate-500">
            <span>Chat ব্যবহার করতে চান?</span>
            <a
              href="/chat"
              className="inline-flex items-center gap-1 font-semibold text-[#075E54] hover:underline"
            >
              <MessageCircle className="w-3.5 h-3.5" />
              Open /chat
            </a>
          </div>
        </form>
      </div>
    </div>
  );
};
