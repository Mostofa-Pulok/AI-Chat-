import React, { useEffect, useState } from 'react';
import {
  Copy,
  Check,
  ExternalLink,
  Maximize2,
  Save,
} from 'lucide-react';
import type { User } from 'firebase/auth';
import type {
  BotConfig,
  ServerCapabilities,
  UiLanguage,
} from '../types';
import { t } from '../lib/i18n';
import { savePublicBotConfig } from '../lib/firebaseDb';

const ADMIN_EMAIL = 'mostofarenew@gmail.com';

interface ShareChatLinkCardProps {
  lang: UiLanguage;
  user?: User | null;
  adminToken?: string;
  botConfig: BotConfig;
  capabilities: ServerCapabilities | null;
  onConfigSaved: (nextConfig: BotConfig) => void;
  onOpenFullPreview: () => void;
}

export const ShareChatLinkCard: React.FC<ShareChatLinkCardProps> = ({
  lang,
  user,
  adminToken,
  botConfig,
  capabilities,
  onConfigSaved,
  onOpenFullPreview,
}) => {
  const copy = t(lang);

  const [formState, setFormState] = useState<BotConfig>(botConfig);
  const [isSaving, setIsSaving] = useState(false);
  const [saveFeedback, setSaveFeedback] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    setFormState(botConfig);
  }, [botConfig]);

  const chatUrl = capabilities?.chatUrl || `${window.location.origin}/chat`;
  const chatPath = '/chat';

  const handleSaveConfig = async (e: React.FormEvent) => {
    e.preventDefault();
    setIsSaving(true);
    setSaveFeedback(null);
    try {
      const headers: Record<string, string> = {
        'Content-Type': 'application/json',
        ...(adminToken ? { 'X-Admin-Session': adminToken } : {}),
      };
      if (user) {
        const idToken = await user.getIdToken().catch(() => '');
        if (idToken) headers['X-Firebase-Auth'] = idToken;
      }
      const res = await fetch('/api/sheet/sync', {
        method: 'POST',
        headers,
        body: JSON.stringify({ config: formState }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Failed to save config.');
      const savedConfig: BotConfig = data.botConfig;

      const isAdmin =
        user?.emailVerified && user.email?.toLowerCase() === ADMIN_EMAIL;
      if (isAdmin && user) {
        await savePublicBotConfig(user.uid, savedConfig);
      }

      onConfigSaved(savedConfig);
      if (isAdmin) {
        setSaveFeedback(
          lang === 'bn'
            ? 'সেটিংস স্থায়ীভাবে সেভ হয়েছে।'
            : 'Bot settings saved permanently.',
        );
      } else {
        setSaveFeedback(
          lang === 'bn'
            ? 'সেটিংস সেভ হয়েছে। স্থায়ীভাবে সংরক্ষণ করতে অ্যাডমিন Google অ্যাকাউন্টে Sign In করে Save করুন।'
            : 'Saved locally. Sign in as admin to persist across deployments.',
        );
      }
    } catch (err: any) {
      setSaveFeedback(err?.message || 'Error saving settings.');
    } finally {
      setIsSaving(false);
    }
  };

  const handleCopyLink = async () => {
    try {
      await navigator.clipboard.writeText(chatUrl);
      setCopied(true);
      setTimeout(() => setCopied(false), 1800);
    } catch {
      setCopied(false);
    }
  };

  return (
    <div id="setup-guide" className="grid grid-cols-1 lg:grid-cols-12 gap-6 items-start">
      {/* Left: Bot Settings */}
      <section className="lg:col-span-5 bg-white border border-slate-200 rounded-xl p-6 space-y-5">
        <div>
          <h2 className="text-base font-semibold text-slate-900">
            {copy.settingsTitle}
          </h2>
          <p className="mt-1 text-xs text-slate-500">
            {lang === 'bn'
              ? 'ইউজাররা চ্যাট লিংকে ক্লিক করলে বট কী নামে ও কোন ভাষায় উত্তর দেবে তা ঠিক করুন।'
              : 'Customize the name, language behavior, and fallback message shown inside your chat link.'}
          </p>
        </div>

        <form onSubmit={handleSaveConfig} className="space-y-4">
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div>
              <label className="block text-xs font-medium text-slate-700 mb-1">
                {copy.businessNameLabel}
              </label>
              <input
                type="text"
                value={formState.businessName}
                onChange={(e) =>
                  setFormState({ ...formState, businessName: e.target.value })
                }
                className="w-full h-10 px-3 text-sm bg-white border border-slate-300 rounded-lg focus:outline-none focus:border-teal-700"
              />
            </div>
            <div>
              <label className="block text-xs font-medium text-slate-700 mb-1">
                {copy.botNameLabel}
              </label>
              <input
                type="text"
                value={formState.botName}
                onChange={(e) =>
                  setFormState({ ...formState, botName: e.target.value })
                }
                className="w-full h-10 px-3 text-sm bg-white border border-slate-300 rounded-lg focus:outline-none focus:border-teal-700"
              />
            </div>
          </div>

          <div>
            <label className="block text-xs font-medium text-slate-700 mb-1">
              {copy.replyLangLabel}
            </label>
            <select
              value={formState.replyLanguage}
              onChange={(e) =>
                setFormState({
                  ...formState,
                  replyLanguage: e.target.value as BotConfig['replyLanguage'],
                })
              }
              className="w-full h-10 px-3 text-sm bg-white border border-slate-300 rounded-lg focus:outline-none focus:border-teal-700"
            >
              <option value="auto">
                Auto-detect (Bangla / Banglish / English)
              </option>
              <option value="bn">Always Bangla (বাংলা)</option>
              <option value="banglish">Always Banglish</option>
              <option value="en">Always English</option>
            </select>
          </div>

          <div>
            <label className="block text-xs font-medium text-slate-700 mb-1">
              {copy.fallbackLabel}
            </label>
            <textarea
              rows={3}
              value={formState.fallbackMessage}
              onChange={(e) =>
                setFormState({
                  ...formState,
                  fallbackMessage: e.target.value,
                })
              }
              className="w-full p-3 text-sm bg-white border border-slate-300 rounded-lg focus:outline-none focus:border-teal-700 resize-none"
            />
          </div>

          <div className="flex items-center justify-between gap-3 pt-1">
            <button
              type="submit"
              disabled={isSaving}
              className="h-10 px-4 text-xs font-semibold text-white bg-slate-900 hover:bg-slate-800 rounded-lg transition-colors inline-flex items-center gap-1.5 whitespace-nowrap"
            >
              <Save className="w-3.5 h-3.5" />
              {isSaving ? 'Saving...' : copy.saveSettingsBtn}
            </button>
            {saveFeedback && (
              <span className="text-xs font-medium text-teal-800">
                {saveFeedback}
              </span>
            )}
          </div>
        </form>
      </section>

      {/* Right: Shareable Chat Link & Guide */}
      <section className="lg:col-span-7 bg-white border border-slate-200 rounded-xl p-6 space-y-5">
        <div>
          <h2 className="text-base font-semibold text-slate-900">
            {copy.shareTitle}
          </h2>
          <p className="mt-1 text-sm text-slate-600 leading-relaxed">
            {copy.shareDesc}
          </p>
        </div>

        {/* Shareable Link Box */}
        <div className="space-y-2">
          <label className="block text-xs font-medium text-slate-700">
            {copy.shareUrlLabel}
          </label>
          <div className="flex flex-col sm:flex-row gap-2">
            <a
              href={chatPath}
              target="_blank"
              rel="noopener noreferrer"
              className="flex-1 min-h-[42px] px-3.5 py-2 text-xs bg-slate-50 border border-slate-200 hover:border-teal-700 rounded-lg text-teal-800 font-mono flex items-center overflow-x-auto transition-colors"
            >
              {chatUrl}
            </a>
            <button
              type="button"
              onClick={handleCopyLink}
              className="h-[42px] px-4 text-xs font-semibold text-slate-800 bg-white border border-slate-300 hover:bg-slate-50 rounded-lg transition-colors inline-flex items-center justify-center gap-1.5 whitespace-nowrap shrink-0"
            >
              {copied ? (
                <Check className="w-3.5 h-3.5 text-emerald-700" />
              ) : (
                <Copy className="w-3.5 h-3.5" />
              )}
              {copied ? copy.copiedUrl : copy.copyUrl}
            </button>
          </div>

          <div className="flex flex-wrap items-center gap-2 pt-2">
            <button
              type="button"
              onClick={onOpenFullPreview}
              className="h-10 px-4 text-xs font-semibold text-white bg-[#075E54] hover:bg-[#064E46] rounded-lg transition-colors inline-flex items-center gap-1.5 whitespace-nowrap"
            >
              <Maximize2 className="w-3.5 h-3.5" />
              {copy.previewFullBtn}
            </button>
            <a
              href={chatPath}
              target="_blank"
              rel="noopener noreferrer"
              className="h-10 px-4 text-xs font-semibold text-slate-800 bg-slate-100 hover:bg-slate-200 rounded-lg transition-colors inline-flex items-center gap-1.5 whitespace-nowrap"
            >
              <ExternalLink className="w-3.5 h-3.5" />
              {copy.openNewTab}
            </a>
          </div>
        </div>

        {/* 3-Step Guide */}
        <div className="grid grid-cols-1 md:grid-cols-3 gap-4 pt-4 border-t border-slate-100">
          {copy.steps.map((step) => (
            <div key={step.title} className="space-y-1">
              <h3 className="text-xs font-semibold text-slate-900">
                {step.title}
              </h3>
              <p className="text-xs text-slate-600 leading-relaxed">
                {step.body}
              </p>
            </div>
          ))}
        </div>
      </section>
    </div>
  );
};
