import { useEffect, useMemo, useState } from 'react';
import type { User } from 'firebase/auth';
import { googleSignIn, initAuth } from './lib/firebaseAuth';
import { getPublicBotConfig } from './lib/firebaseDb';
import { t } from './lib/i18n';
import { SheetKnowledgePanel } from './components/SheetKnowledgePanel';
import { WhatsAppSimulator } from './components/WhatsAppSimulator';
import { ShareChatLinkCard } from './components/ShareChatLinkCard';
import { ChatUsersAccessCard } from './components/ChatUsersAccessCard';
import { WhatsAppCustomerChat } from './components/WhatsAppCustomerChat';
import type {
  BotConfig,
  ServerCapabilities,
  SheetData,
  UiLanguage,
} from './types';

function isDirectChatRoute(): boolean {
  const path = window.location.pathname.replace(/\/+$/, '');
  const params = new URLSearchParams(window.location.search);
  return path === '/chat' || params.get('chat') === '1';
}

export default function App() {
  const [directChat] = useState<boolean>(() => isDirectChatRoute());
  const [previewFullChat, setPreviewFullChat] = useState(false);
  const [lang, setLang] = useState<UiLanguage>('en');
  const copy = t(lang);

  const [user, setUser] = useState<User | null>(null);
  const [hasGoogleToken, setHasGoogleToken] = useState(false);

  const [sheet, setSheet] = useState<SheetData | null>(null);
  const [botConfig, setBotConfig] = useState<BotConfig | null>(null);
  const [capabilities, setCapabilities] = useState<ServerCapabilities | null>(
    null,
  );
  const [loadError, setLoadError] = useState<string | null>(null);

  const { staffDirectory, staffLocationDirectory } = useMemo(() => {
    const dir: Record<string, string> = {};
    const locDir: Record<string, string> = {};
    if (!sheet) return { staffDirectory: dir, staffLocationDirectory: locDir };
    const tabs =
      sheet.tabs && sheet.tabs.length > 0
        ? sheet.tabs
        : [{ tabName: sheet.sheetTabName || '', headers: sheet.headers, rows: sheet.rows }];
    const hasExactManPower = tabs.some((t) =>
      /pts[-\s]*a\s*man\s*power\s*\(\s*spd\s*\)/i.test((t.tabName || '').trim()),
    );
    for (const tab of tabs) {
      const nameColIdx = tab.headers.findIndex((h) => /^name$/i.test(h.trim()));
      const emailColIndices: number[] = [];
      tab.headers.forEach((h, i) => {
        if (/email|mail|gmail/i.test(h.trim())) emailColIndices.push(i);
      });
      const isExactManPower = /pts[-\s]*a\s*man\s*power\s*\(\s*spd\s*\)/i.test(
        (tab.tabName || '').trim(),
      );
      const isManPower = hasExactManPower
        ? isExactManPower
        : /man\s*power/i.test(tab.tabName || '');
      if (isManPower && tab.headers.length > 8 && !emailColIndices.includes(8)) {
        emailColIndices.push(8);
      }
      let locColIdx = tab.headers.findIndex((h) =>
        /^pts\s*location$/i.test(h.trim()),
      );
      if (locColIdx === -1) {
        locColIdx = tab.headers.findIndex((h) => /location/i.test(h.trim()));
      }
      if (emailColIndices.length === 0) continue;
      if (locColIdx === -1 && isManPower && tab.headers.length > 2) {
        locColIdx = 2;
      }
      for (const row of tab.rows) {
        const rawName = nameColIdx !== -1 ? (row[nameColIdx] ?? '').trim() : '';
        const rawLoc = locColIdx !== -1 ? (row[locColIdx] ?? '').trim() : '';
        const validLoc =
          rawLoc && !/^[-–—]+$/.test(rawLoc) && !/^n\/a$/i.test(rawLoc)
            ? rawLoc
            : '';
        for (const colIdx of emailColIndices) {
          const rawEmail = (row[colIdx] ?? '').trim().toLowerCase();
          if (!rawEmail || !rawEmail.includes('@')) continue;
          if (rawName) dir[rawEmail] = rawName;
          if (validLoc && isManPower && !locDir[rawEmail]) {
            locDir[rawEmail] = validLoc;
          }
        }
      }
    }
    return { staffDirectory: dir, staffLocationDirectory: locDir };
  }, [sheet]);

  useEffect(() => {
    if (directChat) return;
    const unsubscribe = initAuth(
      (authedUser) => {
        setUser(authedUser);
        setHasGoogleToken(true);
      },
      (authedUser) => {
        setUser(authedUser);
        setHasGoogleToken(false);
      },
    );
    return () => unsubscribe();
  }, [directChat]);

  useEffect(() => {
    if (directChat) return;
    let active = true;
    async function loadInitialState() {
      try {
        const headers: Record<string, string> = {};
        if (user) {
          const idToken = await user.getIdToken().catch(() => '');
          if (idToken) headers['X-Firebase-Auth'] = idToken;
        }
        const [sheetRes, configRes, publicCfg] = await Promise.all([
          fetch('/api/sheet', { headers }),
          fetch('/api/config'),
          getPublicBotConfig().catch(() => null),
        ]);
        if (!sheetRes.ok || !configRes.ok) {
          throw new Error('Failed to load workspace configuration.');
        }
        const sheetJson = await sheetRes.json();
        const configJson = await configRes.json();

        if (!active) return;
        setSheet(sheetJson.sheet);
        setBotConfig({
          ...sheetJson.botConfig,
          ...(publicCfg
            ? {
                businessName: publicCfg.businessName,
                botName: publicCfg.botName,
                replyLanguage: publicCfg.replyLanguage,
                ...(publicCfg.fallbackMessage
                  ? { fallbackMessage: publicCfg.fallbackMessage }
                  : {}),
              }
            : {}),
        });
        setCapabilities(configJson);
      } catch (err: any) {
        if (!active) return;
        setLoadError(err?.message || 'Unable to connect to backend server.');
      }
    }
    loadInitialState();
    return () => {
      active = false;
    };
  }, [directChat, user]);

  if (directChat) {
    return <WhatsAppCustomerChat />;
  }

  if (previewFullChat) {
    return (
      <WhatsAppCustomerChat
        isPreviewMode
        onExitPreview={() => setPreviewFullChat(false)}
      />
    );
  }

  const scrollToSection = (id: string) => {
    const el = document.getElementById(id);
    el?.scrollIntoView({ behavior: 'smooth', block: 'start' });
  };

  const handleDashboardGoogleSignIn = async () => {
    const res = await googleSignIn();
    if (res) {
      setUser(res.user);
      setHasGoogleToken(true);
    }
  };

  return (
    <div className="min-h-screen flex flex-col bg-[#F8FAFC] text-slate-900">
      {/* Top Bar Contract: 3 zones separated by gap-8 */}
      <header className="sticky top-0 z-30 bg-white/95 backdrop-blur border-b border-slate-200">
        <div className="max-w-[1360px] mx-auto px-6 h-16 flex items-center justify-between gap-8">
          {/* Zone 1: Single text element wordmark */}
          <a
            href="#overview"
            onClick={(e) => {
              e.preventDefault();
              scrollToSection('overview');
            }}
            className="text-lg font-bold tracking-tight text-slate-900 whitespace-nowrap shrink-0 font-display"
          >
            SheetBot
          </a>

          {/* Zone 2: 4 clean single-line text nav links */}
          <nav className="hidden md:flex items-center gap-6 text-sm font-medium text-slate-600">
            <a
              href="#overview"
              onClick={(e) => {
                e.preventDefault();
                scrollToSection('overview');
              }}
              className="hover:text-slate-900 transition-colors whitespace-nowrap shrink-0"
            >
              {copy.navOverview}
            </a>
            <a
              href="#sheet-data"
              onClick={(e) => {
                e.preventDefault();
                scrollToSection('sheet-data');
              }}
              className="hover:text-slate-900 transition-colors whitespace-nowrap shrink-0"
            >
              {copy.navSheet}
            </a>
            <a
              href="#whatsapp-test"
              onClick={(e) => {
                e.preventDefault();
                scrollToSection('whatsapp-test');
              }}
              className="hover:text-slate-900 transition-colors whitespace-nowrap shrink-0"
            >
              {copy.navSimulator}
            </a>
            <a
              href="#setup-guide"
              onClick={(e) => {
                e.preventDefault();
                scrollToSection('setup-guide');
              }}
              className="hover:text-slate-900 transition-colors whitespace-nowrap shrink-0"
            >
              {copy.navGuide}
            </a>
            <a
              href="#chat-users"
              onClick={(e) => {
                e.preventDefault();
                scrollToSection('chat-users');
              }}
              className="hover:text-slate-900 transition-colors whitespace-nowrap shrink-0"
            >
              {lang === 'bn' ? 'ইউজার লগ' : 'Chat Users'}
            </a>
          </nav>

          {/* Zone 3: 1 primary action */}
          <div className="shrink-0">
            <button
              type="button"
              onClick={() => setPreviewFullChat(true)}
              className="h-9 px-4 text-xs font-semibold text-white bg-[#075E54] hover:bg-[#064E46] rounded-lg transition-colors whitespace-nowrap shrink-0"
            >
              {copy.topCta}
            </button>
          </div>
        </div>
      </header>

      <main className="flex-1 max-w-[1360px] w-full mx-auto px-6 py-8 space-y-10">
        {/* Hero & Workspace Toolbar */}
        <section
          id="overview"
          className="flex flex-col md:flex-row md:items-end justify-between gap-6 pb-6 border-b border-slate-200"
        >
          <div className="space-y-2 max-w-2xl">
            <h1 className="text-2xl sm:text-3xl font-bold tracking-tight text-slate-900 text-balance">
              {copy.heroTitle}
            </h1>
            <p className="text-sm sm:text-base text-slate-600 leading-relaxed">
              {copy.heroSubtitle}
            </p>
            <p className="text-xs text-slate-500 pt-1">
              <span>Google Sheets API v4</span>
              <span aria-hidden="true" className="mx-2">
                ·
              </span>
              <span>Shareable WhatsApp-Style Chat Link</span>
              <span aria-hidden="true" className="mx-2">
                ·
              </span>
              <span>Bangla, Banglish & English</span>
            </p>
          </div>

          {/* Language Switcher in Workspace Toolbar */}
          <div className="flex items-center gap-1 p-1 bg-slate-200/70 rounded-lg self-start md:self-auto shrink-0">
            <button
              type="button"
              onClick={() => setLang('en')}
              className={`px-3 py-1.5 text-xs font-medium rounded-md transition-colors whitespace-nowrap ${
                lang === 'en'
                  ? 'bg-white text-slate-900 shadow-sm'
                  : 'text-slate-600 hover:text-slate-900'
              }`}
            >
              English
            </button>
            <button
              type="button"
              onClick={() => setLang('bn')}
              className={`px-3 py-1.5 text-xs font-medium rounded-md transition-colors whitespace-nowrap ${
                lang === 'bn'
                  ? 'bg-white text-slate-900 shadow-sm'
                  : 'text-slate-600 hover:text-slate-900'
              }`}
            >
              বাংলা
            </button>
          </div>
        </section>

        {loadError ? (
          <div className="bg-rose-50 border border-rose-200 text-rose-900 rounded-xl p-6 text-sm">
            {loadError}
          </div>
        ) : !sheet || !botConfig ? (
          <div className="grid grid-cols-1 lg:grid-cols-12 gap-6">
            <div className="lg:col-span-7 h-[580px] bg-white border border-slate-200 rounded-xl animate-pulse" />
            <div className="lg:col-span-5 h-[580px] bg-white border border-slate-200 rounded-xl animate-pulse" />
          </div>
        ) : (
          <>
            {/* Primary 2-Column Workspace */}
            <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 items-stretch">
              <div className="lg:col-span-7 flex flex-col">
                <SheetKnowledgePanel
                  lang={lang}
                  sheet={sheet}
                  user={user}
                  hasGoogleToken={hasGoogleToken}
                  onAuthChange={(nextUser, hasTok) => {
                    setUser(nextUser);
                    setHasGoogleToken(hasTok);
                  }}
                  onSheetUpdated={(nextSheet) => setSheet(nextSheet)}
                />
              </div>
              <div className="lg:col-span-5 flex flex-col">
                <WhatsAppSimulator
                  lang={lang}
                  botConfig={botConfig}
                  sheetTitle={sheet.spreadsheetTitle}
                  user={user}
                  onSignInRequest={handleDashboardGoogleSignIn}
                  staffDirectory={staffDirectory}
                  staffLocationDirectory={staffLocationDirectory}
                />
              </div>
            </div>

            {/* Settings & Shareable Chat Link */}
            <ShareChatLinkCard
              lang={lang}
              user={user}
              botConfig={botConfig}
              capabilities={capabilities}
              onConfigSaved={(nextConfig) => setBotConfig(nextConfig)}
              onOpenFullPreview={() => setPreviewFullChat(true)}
            />

            {/* Signed-In Users & Sheet Access Control */}
            <ChatUsersAccessCard
              lang={lang}
              user={user}
              hasGoogleToken={hasGoogleToken}
              sheet={sheet}
              onConnectGoogle={handleDashboardGoogleSignIn}
              onSheetUpdated={(nextSheet) => setSheet(nextSheet)}
            />
          </>
        )}
      </main>

      <footer className="border-t border-slate-200 bg-white mt-12">
        <div className="max-w-[1360px] mx-auto px-6 py-5 flex flex-wrap items-center justify-between gap-4 text-xs text-slate-500">
          <span>SheetBot — Google Sheets to WhatsApp-Style Chat Link</span>
          <a
            href="/chat"
            target="_blank"
            rel="noopener noreferrer"
            className="text-teal-800 hover:underline font-medium"
          >
            Open Customer Chat Link (/chat)
          </a>
        </div>
      </footer>
    </div>
  );
}
