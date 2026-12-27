import React, { useMemo, useState } from 'react';
import type { User } from 'firebase/auth';
import {
  Search,
  RefreshCw,
  Plus,
  RotateCcw,
  Link2,
  Table2,
  LogOut,
  Check,
  AlertCircle,
} from 'lucide-react';
import type { SheetData, UiLanguage } from '../types';
import { t } from '../lib/i18n';
import {
  extractSpreadsheetId,
  fetchSpreadsheetMetadata,
  fetchSheetTabValues,
  getAccessToken,
  googleSignIn,
  logoutGoogle,
} from '../lib/firebaseAuth';

interface SheetKnowledgePanelProps {
  lang: UiLanguage;
  sheet: SheetData;
  user: User | null;
  hasGoogleToken: boolean;
  adminToken?: string;
  onAuthChange: (user: User | null, hasToken: boolean) => void;
  onSheetUpdated: (nextSheet: SheetData) => void;
}

type SourceTab = 'account' | 'public_url' | 'add_row';

export const SheetKnowledgePanel: React.FC<SheetKnowledgePanelProps> = ({
  lang,
  sheet,
  user,
  hasGoogleToken,
  adminToken,
  onAuthChange,
  onSheetUpdated,
}) => {
  const copy = t(lang);
  const [activeTab, setActiveTab] = useState<SourceTab>('account');
  const [searchQuery, setSearchQuery] = useState('');
  const [visibleLimit, setVisibleLimit] = useState(200);

  // Google Account OAuth sheet state
  const [isSigningIn, setIsSigningIn] = useState(false);
  const [sheetInput, setSheetInput] = useState('');
  const [loadedSpreadsheetId, setLoadedSpreadsheetId] = useState<string | null>(
    null,
  );
  const [loadedTitle, setLoadedTitle] = useState('');
  const [availableTabs, setAvailableTabs] = useState<
    Array<{ sheetId: number; title: string }>
  >([]);
  const [selectedTab, setSelectedTab] = useState('__ALL_TABS__');
  const [viewedTabIdx, setViewedTabIdx] = useState(0);
  const [isLoadingTabs, setIsLoadingTabs] = useState(false);
  const [isSyncingTab, setIsSyncingTab] = useState(false);

  // Public URL state
  const [publicUrl, setPublicUrl] = useState(sheet.sourceUrl || '');
  const [isFetchingPublic, setIsFetchingPublic] = useState(false);

  // Add row state
  const [newRowValues, setNewRowValues] = useState<string[]>([]);
  const [isSavingRow, setIsSavingRow] = useState(false);

  // Feedback message
  const [statusMessage, setStatusMessage] = useState<{
    type: 'success' | 'error';
    text: string;
  } | null>(null);

  const sheetTabs = useMemo(() => {
    if (Array.isArray(sheet.tabs) && sheet.tabs.length > 0) {
      return sheet.tabs;
    }
    return [
      {
        tabName: sheet.sheetTabName || 'Sheet1',
        headers: sheet.headers,
        rows: sheet.rows,
      },
    ];
  }, [sheet.tabs, sheet.sheetTabName, sheet.headers, sheet.rows]);

  const safeViewedTabIdx =
    viewedTabIdx < sheetTabs.length ? viewedTabIdx : 0;
  const activeViewTab = sheetTabs[safeViewedTabIdx] || {
    tabName: sheet.sheetTabName,
    headers: sheet.headers,
    rows: sheet.rows,
  };

  const totalRowCount = useMemo(
    () => sheetTabs.reduce((sum, tab) => sum + tab.rows.length, 0),
    [sheetTabs],
  );

  const filteredRows = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    if (!q) return activeViewTab.rows;
    return activeViewTab.rows.filter((row) =>
      row.some((cell) => cell.toLowerCase().includes(q)),
    );
  }, [activeViewTab.rows, searchQuery]);

  const displayedRows = useMemo(
    () => filteredRows.slice(0, visibleLimit),
    [filteredRows, visibleLimit],
  );

  const handleGoogleLogin = async () => {
    setStatusMessage(null);
    setIsSigningIn(true);
    try {
      const result = await googleSignIn();
      if (result) {
        onAuthChange(result.user, true);
        setStatusMessage({
          type: 'success',
          text:
            lang === 'bn'
              ? `Google অ্যাকাউন্ট যুক্ত হয়েছে (${result.user.email})`
              : `Connected Google account (${result.user.email})`,
        });
      }
    } catch (err: any) {
      setStatusMessage({
        type: 'error',
        text: err?.message || 'Google Sign-In failed.',
      });
    } finally {
      setIsSigningIn(false);
    }
  };

  const handleLogout = async () => {
    await logoutGoogle();
    onAuthChange(null, false);
    setAvailableTabs([]);
    setLoadedSpreadsheetId(null);
    setStatusMessage(null);
  };

  const handleLoadTabs = async (e: React.FormEvent) => {
    e.preventDefault();
    setStatusMessage(null);
    const token = getAccessToken();
    if (!token) {
      setStatusMessage({
        type: 'error',
        text: 'Please sign in with Google first to access your sheets.',
      });
      return;
    }

    const id = extractSpreadsheetId(sheetInput);
    if (!id) {
      setStatusMessage({
        type: 'error',
        text: 'Enter a valid Google Sheets URL or Spreadsheet ID.',
      });
      return;
    }

    setIsLoadingTabs(true);
    try {
      const meta = await fetchSpreadsheetMetadata(id, token);
      setLoadedSpreadsheetId(id);
      setLoadedTitle(meta.title);
      setAvailableTabs(meta.tabs);
      if (meta.tabs.length > 0) {
        setSelectedTab('__ALL_TABS__');
      }
      setStatusMessage({
        type: 'success',
        text: `Loaded "${meta.title}" (${meta.tabs.length} tab${meta.tabs.length === 1 ? '' : 's'}). Click Sync to load all sheets.`,
      });
    } catch (err: any) {
      setStatusMessage({
        type: 'error',
        text: err?.message || 'Could not load spreadsheet metadata.',
      });
    } finally {
      setIsLoadingTabs(false);
    }
  };

  const handleSyncOAuthTab = async () => {
    if (!loadedSpreadsheetId || !selectedTab) return;
    const token = getAccessToken();
    if (!token) {
      setStatusMessage({
        type: 'error',
        text: 'Google session expired. Please sign in again.',
      });
      return;
    }

    setStatusMessage(null);
    setIsSyncingTab(true);
    try {
      const tabsToFetch =
        selectedTab === '__ALL_TABS__'
          ? availableTabs.slice(0, 25)
          : availableTabs.filter((t) => t.title === selectedTab);

      const fetchedTabs = await Promise.all(
        tabsToFetch.map(async (tab) => {
          const { headers, rows } = await fetchSheetTabValues(
            loadedSpreadsheetId,
            tab.title,
            token,
          );
          return {
            tabName: tab.title,
            gid: String(tab.sheetId),
            headers,
            rows,
          };
        }),
      );

      const nonEmptyTabs = fetchedTabs.filter((t) => t.headers.length > 0);
      if (nonEmptyTabs.length === 0) {
        throw new Error('Selected sheet tabs have no headers or rows.');
      }

      const sheetTabName =
        nonEmptyTabs.length > 1
          ? `All ${nonEmptyTabs.length} Sheets (${nonEmptyTabs.map((t) => t.tabName).join(', ')})`
          : nonEmptyTabs[0].tabName;

      const syncRes = await fetch('/api/sheet/sync', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(adminToken ? { 'X-Admin-Session': adminToken } : {}),
        },
        body: JSON.stringify({
          sheet: {
            spreadsheetId: loadedSpreadsheetId,
            spreadsheetTitle: loadedTitle,
            sheetTabName,
            sourceType: 'oauth',
            sourceUrl: `https://docs.google.com/spreadsheets/d/${loadedSpreadsheetId}/edit`,
            headers: nonEmptyTabs[0].headers,
            rows: nonEmptyTabs[0].rows,
            tabs: nonEmptyTabs,
          },
        }),
      });

      const data = await syncRes.json();
      if (!syncRes.ok) {
        throw new Error(data.error || 'Failed to sync sheet to bot backend.');
      }

      setViewedTabIdx(0);
      onSheetUpdated(data.sheet);
      const syncedTotal = (data.sheet.tabs || []).reduce(
        (sum: number, tab: { rows: string[][] }) => sum + tab.rows.length,
        0,
      ) || data.sheet.rows.length;
      setStatusMessage({
        type: 'success',
        text: `Synced ${syncedTotal} rows across ${nonEmptyTabs.length} sheet(s) from "${loadedTitle}".`,
      });
    } catch (err: any) {
      setStatusMessage({
        type: 'error',
        text: err?.message || 'Failed to read tab values.',
      });
    } finally {
      setIsSyncingTab(false);
    }
  };

  const handleFetchPublicUrl = async (e: React.FormEvent) => {
    e.preventDefault();
    setStatusMessage(null);
    setIsFetchingPublic(true);
    try {
      const res = await fetch('/api/sheet/fetch-public', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(adminToken ? { 'X-Admin-Session': adminToken } : {}),
        },
        body: JSON.stringify({ url: publicUrl }),
      });
      const data = await res.json();
      if (!res.ok) {
        throw new Error(data.error || 'Could not fetch public Google Sheet.');
      }
      setViewedTabIdx(0);
      onSheetUpdated(data.sheet);
      const tabCount = data.sheet.tabs?.length || 1;
      const syncedTotal = (data.sheet.tabs || []).reduce(
        (sum: number, tab: { rows: string[][] }) => sum + tab.rows.length,
        0,
      ) || data.sheet.rows.length;
      setStatusMessage({
        type: 'success',
        text: `Synced ${syncedTotal} rows across ${tabCount} sheet(s) from public Google Sheet.`,
      });
    } catch (err: any) {
      setStatusMessage({
        type: 'error',
        text: err?.message || 'Failed to fetch public sheet.',
      });
    } finally {
      setIsFetchingPublic(false);
    }
  };

  const handleResetDemo = async () => {
    setStatusMessage(null);
    try {
      const res = await fetch('/api/sheet/reset-demo', {
        method: 'POST',
        headers: adminToken ? { 'X-Admin-Session': adminToken } : undefined,
      });
      const data = await res.json();
      if (res.ok && data.sheet) {
        onSheetUpdated(data.sheet);
        setStatusMessage({
          type: 'success',
          text:
            lang === 'bn'
              ? 'স্যাম্পল Google Sheet রিসেট করা হয়েছে।'
              : 'Restored default sample Google Sheet.',
        });
      }
    } catch {
      setStatusMessage({
        type: 'error',
        text: 'Failed to reset sample sheet.',
      });
    }
  };

  const handleAddRowSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const padded = activeViewTab.headers.map((_, idx) =>
      String(newRowValues[idx] ?? '').trim(),
    );
    if (!padded.some((cell) => cell.length > 0)) {
      setStatusMessage({
        type: 'error',
        text: 'Enter at least one field before adding a row.',
      });
      return;
    }

    setIsSavingRow(true);
    setStatusMessage(null);
    try {
      const updatedTabs = sheetTabs.map((tab, idx) =>
        idx === safeViewedTabIdx
          ? { ...tab, rows: [padded, ...tab.rows] }
          : tab,
      );
      const res = await fetch('/api/sheet/sync', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(adminToken ? { 'X-Admin-Session': adminToken } : {}),
        },
        body: JSON.stringify({
          sheet: {
            ...sheet,
            sourceType: sheet.sourceType === 'demo' ? 'manual' : sheet.sourceType,
            headers: updatedTabs[0].headers,
            rows: updatedTabs[0].rows,
            tabs: updatedTabs,
          },
        }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Failed to add row.');
      onSheetUpdated(data.sheet);
      setNewRowValues([]);
      setStatusMessage({
        type: 'success',
        text:
          lang === 'bn'
            ? 'নতুন সারি Google Sheet নলেজ বেসে যোগ করা হয়েছে।'
            : 'Added row to active knowledge base.',
      });
    } catch (err: any) {
      setStatusMessage({
        type: 'error',
        text: err?.message || 'Failed to save row.',
      });
    } finally {
      setIsSavingRow(false);
    }
  };

  const formattedSyncTime = useMemo(() => {
    try {
      return new Date(sheet.lastSyncedAt).toLocaleTimeString([], {
        hour: '2-digit',
        minute: '2-digit',
      });
    } catch {
      return 'Just now';
    }
  }, [sheet.lastSyncedAt]);

  return (
    <section
      id="sheet-data"
      className="flex flex-col bg-white border border-slate-200 rounded-xl overflow-hidden"
    >
      {/* Panel Header */}
      <div className="px-5 py-4 border-b border-slate-200 flex flex-wrap items-center justify-between gap-4">
        <div className="min-w-0">
          <div className="flex items-center gap-2">
            <Table2 className="w-4 h-4 text-teal-700 shrink-0" />
            <h2 className="text-base font-semibold text-slate-900 truncate">
              {sheet.spreadsheetTitle}
            </h2>
          </div>
          <p className="mt-0.5 text-xs text-slate-500 tabular-nums">
            <span>{sheet.sheetTabName}</span>
            <span aria-hidden="true" className="mx-1.5">
              ·
            </span>
            <span>{totalRowCount} rows</span>
            <span aria-hidden="true" className="mx-1.5">
              ·
            </span>
            <span>Synced {formattedSyncTime}</span>
          </p>
        </div>

        {/* Segmented Source Selector */}
        <div className="flex items-center gap-1 p-1 bg-slate-100 rounded-lg shrink-0">
          <button
            type="button"
            onClick={() => setActiveTab('account')}
            className={`px-3 py-1.5 text-xs font-medium rounded-md transition-colors whitespace-nowrap shrink-0 ${
              activeTab === 'account'
                ? 'bg-white text-slate-900 shadow-sm'
                : 'text-slate-600 hover:text-slate-900'
            }`}
          >
            {copy.sourceAccount}
          </button>
          <button
            type="button"
            onClick={() => setActiveTab('public_url')}
            className={`px-3 py-1.5 text-xs font-medium rounded-md transition-colors whitespace-nowrap shrink-0 ${
              activeTab === 'public_url'
                ? 'bg-white text-slate-900 shadow-sm'
                : 'text-slate-600 hover:text-slate-900'
            }`}
          >
            {copy.sourcePublicUrl}
          </button>
          <button
            type="button"
            onClick={() => setActiveTab('add_row')}
            className={`px-3 py-1.5 text-xs font-medium rounded-md transition-colors whitespace-nowrap shrink-0 ${
              activeTab === 'add_row'
                ? 'bg-white text-slate-900 shadow-sm'
                : 'text-slate-600 hover:text-slate-900'
            }`}
          >
            {copy.sourceAddRow}
          </button>
        </div>
      </div>

      {/* Connection Controls Area */}
      <div className="px-5 py-4 bg-slate-50/70 border-b border-slate-200 space-y-3">
        {activeTab === 'account' && (
          <div className="space-y-3">
            {!hasGoogleToken ? (
              <div className="flex flex-wrap items-center justify-between gap-4">
                <p className="text-sm text-slate-600 max-w-md">
                  {copy.signInPrompt}
                </p>
                <button
                  type="button"
                  onClick={handleGoogleLogin}
                  disabled={isSigningIn}
                  className="gsi-material-button shrink-0"
                >
                  <div className="gsi-material-button-content-wrapper">
                    <div className="gsi-material-button-icon">
                      <svg
                        version="1.1"
                        xmlns="http://www.w3.org/2000/svg"
                        viewBox="0 0 48 48"
                        style={{ display: 'block' }}
                      >
                        <path
                          fill="#EA4335"
                          d="M24 9.5c3.54 0 6.71 1.22 9.21 3.6l6.85-6.85C35.9 2.38 30.47 0 24 0 14.62 0 6.51 5.38 2.56 13.22l7.98 6.19C12.43 13.72 17.74 9.5 24 9.5z"
                        />
                        <path
                          fill="#4285F4"
                          d="M46.98 24.55c0-1.57-.15-3.09-.38-4.55H24v9.02h12.94c-.58 2.96-2.26 5.48-4.78 7.18l7.73 6c4.51-4.18 7.09-10.36 7.09-17.65z"
                        />
                        <path
                          fill="#FBBC05"
                          d="M10.53 28.59c-.48-1.45-.76-2.99-.76-4.59s.27-3.14.76-4.59l-7.98-6.19C.92 16.46 0 20.12 0 24c0 3.88.92 7.54 2.56 10.78l7.97-6.19z"
                        />
                        <path
                          fill="#34A853"
                          d="M24 48c6.48 0 11.93-2.13 15.89-5.81l-7.73-6c-2.15 1.45-4.92 2.3-8.16 2.3-6.26 0-11.57-4.22-13.47-9.91l-7.98 6.19C6.51 42.62 14.62 48 24 48z"
                        />
                      </svg>
                    </div>
                    <span>
                      {isSigningIn ? 'Signing in...' : 'Sign in with Google'}
                    </span>
                  </div>
                </button>
              </div>
            ) : (
              <div className="space-y-3">
                <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-slate-600">
                  <span>
                    Signed in as{' '}
                    <strong className="font-medium text-slate-900">
                      {user?.email || 'Google User'}
                    </strong>
                  </span>
                  <button
                    type="button"
                    onClick={handleLogout}
                    className="inline-flex items-center gap-1.5 text-slate-600 hover:text-slate-900 font-medium"
                  >
                    <LogOut className="w-3.5 h-3.5" />
                    Sign out
                  </button>
                </div>

                <form
                  onSubmit={handleLoadTabs}
                  className="flex flex-col sm:flex-row gap-2"
                >
                  <input
                    type="text"
                    value={sheetInput}
                    onChange={(e) => setSheetInput(e.target.value)}
                    placeholder={copy.sheetIdPlaceholder}
                    className="flex-1 h-10 px-3 text-sm bg-white border border-slate-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-teal-700/20 focus:border-teal-700"
                  />
                  <button
                    type="submit"
                    disabled={isLoadingTabs}
                    className="h-10 px-4 text-xs font-semibold text-white bg-slate-900 hover:bg-slate-800 rounded-lg transition-colors whitespace-nowrap shrink-0 disabled:opacity-60 inline-flex items-center justify-center gap-1.5"
                  >
                    <RefreshCw
                      className={`w-3.5 h-3.5 ${isLoadingTabs ? 'animate-spin' : ''}`}
                    />
                    {copy.loadTabs}
                  </button>
                </form>

                {availableTabs.length > 0 && (
                  <div className="flex flex-col sm:flex-row items-stretch sm:items-center gap-2 pt-1">
                    <select
                      value={selectedTab}
                      onChange={(e) => setSelectedTab(e.target.value)}
                      className="flex-1 h-10 px-3 text-sm bg-white border border-slate-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-teal-700/20 focus:border-teal-700"
                    >
                      {availableTabs.length > 1 && (
                        <option value="__ALL_TABS__">
                          All Sheets ({availableTabs.length} tabs)
                        </option>
                      )}
                      {availableTabs.map((tab) => (
                        <option key={tab.sheetId} value={tab.title}>
                          {tab.title}
                        </option>
                      ))}
                    </select>
                    <button
                      type="button"
                      onClick={handleSyncOAuthTab}
                      disabled={isSyncingTab}
                      className="h-10 px-4 text-xs font-semibold text-white bg-teal-700 hover:bg-teal-800 rounded-lg transition-colors whitespace-nowrap shrink-0 disabled:opacity-60"
                    >
                      {isSyncingTab ? 'Syncing...' : copy.syncTab}
                    </button>
                  </div>
                )}
              </div>
            )}
          </div>
        )}

        {activeTab === 'public_url' && (
          <div className="space-y-2.5">
            <p className="text-xs text-slate-600">{copy.publicUrlHelp}</p>
            <form
              onSubmit={handleFetchPublicUrl}
              className="flex flex-col sm:flex-row gap-2"
            >
              <div className="relative flex-1">
                <Link2 className="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2" />
                <input
                  type="url"
                  value={publicUrl}
                  onChange={(e) => setPublicUrl(e.target.value)}
                  placeholder={copy.publicUrlPlaceholder}
                  required
                  className="w-full h-10 pl-9 pr-3 text-sm bg-white border border-slate-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-teal-700/20 focus:border-teal-700"
                />
              </div>
              <button
                type="submit"
                disabled={isFetchingPublic}
                className="h-10 px-4 text-xs font-semibold text-white bg-teal-700 hover:bg-teal-800 rounded-lg transition-colors whitespace-nowrap shrink-0 disabled:opacity-60"
              >
                {isFetchingPublic ? 'Syncing...' : copy.fetchPublicBtn}
              </button>
            </form>
          </div>
        )}

        {activeTab === 'add_row' && (
          <form onSubmit={handleAddRowSubmit} className="space-y-3">
            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-2">
              {activeViewTab.headers.map((header, idx) => (
                <input
                  key={`${header}-${idx}`}
                  type="text"
                  value={newRowValues[idx] || ''}
                  onChange={(e) => {
                    const next = [...newRowValues];
                    next[idx] = e.target.value;
                    setNewRowValues(next);
                  }}
                  placeholder={header}
                  className="h-9 px-3 text-xs bg-white border border-slate-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-teal-700/20 focus:border-teal-700"
                />
              ))}
            </div>
            <div className="flex flex-wrap items-center justify-between gap-2">
              <button
                type="submit"
                disabled={isSavingRow}
                className="h-9 px-4 text-xs font-semibold text-white bg-teal-700 hover:bg-teal-800 rounded-lg transition-colors inline-flex items-center gap-1.5 whitespace-nowrap"
              >
                <Plus className="w-3.5 h-3.5" />
                {copy.addRowBtn}
              </button>
              <button
                type="button"
                onClick={handleResetDemo}
                className="h-9 px-3 text-xs font-medium text-slate-600 hover:text-slate-900 bg-white border border-slate-200 rounded-lg inline-flex items-center gap-1.5 whitespace-nowrap"
              >
                <RotateCcw className="w-3.5 h-3.5" />
                {copy.resetDemoBtn}
              </button>
            </div>
          </form>
        )}

        {statusMessage && (
          <div
            role="status"
            className={`flex items-start gap-2 text-xs px-3 py-2 rounded-lg border ${
              statusMessage.type === 'success'
                ? 'bg-emerald-50/70 border-emerald-200 text-emerald-900'
                : 'bg-rose-50 border-rose-200 text-rose-900'
            }`}
          >
            {statusMessage.type === 'success' ? (
              <Check className="w-4 h-4 text-emerald-700 shrink-0 mt-0.5" />
            ) : (
              <AlertCircle className="w-4 h-4 text-rose-700 shrink-0 mt-0.5" />
            )}
            <span>{statusMessage.text}</span>
          </div>
        )}
      </div>

      {/* Sheet Tabs Switcher when Spreadsheet has multiple tabs */}
      {sheetTabs.length > 1 && (
        <div className="px-5 py-2.5 bg-slate-50 border-b border-slate-200 flex items-center gap-1.5 overflow-x-auto">
          {sheetTabs.map((tab, idx) => {
            const isSelected = idx === safeViewedTabIdx;
            return (
              <button
                key={`${tab.tabName}-${idx}`}
                type="button"
                onClick={() => {
                  setViewedTabIdx(idx);
                  setVisibleLimit(200);
                }}
                className={`px-3 py-1.5 text-xs font-medium rounded-md transition-colors whitespace-nowrap shrink-0 tabular-nums ${
                  isSelected
                    ? 'bg-teal-700 text-white'
                    : 'bg-white text-slate-600 border border-slate-200 hover:text-slate-900'
                }`}
              >
                {tab.tabName} ({tab.rows.length})
              </button>
            );
          })}
        </div>
      )}

      {/* Table Filter Toolbar */}
      <div className="px-5 py-3 border-b border-slate-200 flex items-center justify-between gap-3">
        <div className="relative flex-1 max-w-sm">
          <Search className="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2" />
          <input
            type="text"
            value={searchQuery}
            onChange={(e) => {
              setSearchQuery(e.target.value);
              setVisibleLimit(200);
            }}
            placeholder={copy.searchRowsPlaceholder}
            className="w-full h-9 pl-9 pr-3 text-xs bg-slate-50 border border-slate-200 rounded-lg focus:outline-none focus:bg-white focus:border-teal-700"
          />
        </div>
        <span className="text-xs text-slate-500 tabular-nums shrink-0">
          {filteredRows.length} / {activeViewTab.rows.length} rows
        </span>
      </div>

      {/* High-Density Data Grid */}
      <div className="overflow-x-auto flex-1 max-h-[420px] overflow-y-auto">
        {activeViewTab.headers.length === 0 ? (
          <div className="p-8 text-center text-sm text-slate-500">
            No columns found in this sheet.
          </div>
        ) : (
          <table className="w-full text-left border-collapse text-xs">
            <thead className="sticky top-0 bg-slate-50 border-b border-slate-200 z-10">
              <tr>
                {activeViewTab.headers.map((header, idx) => (
                  <th
                    key={`${header}-${idx}`}
                    className="py-2.5 px-4 font-semibold text-slate-700 whitespace-nowrap"
                  >
                    {header}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {filteredRows.length === 0 ? (
                <tr>
                  <td
                    colSpan={activeViewTab.headers.length}
                    className="py-10 px-4 text-center text-slate-500"
                  >
                    No matching rows found for "{searchQuery}".
                  </td>
                </tr>
              ) : (
                displayedRows.map((row, rIdx) => (
                  <tr
                    key={rIdx}
                    className="hover:bg-slate-50/90 transition-colors"
                  >
                    {activeViewTab.headers.map((_, cIdx) => {
                      const val = row[cIdx] || '—';
                      const isNumeric =
                        /[0-9]/.test(val) &&
                        (val.includes('BDT') ||
                          val.startsWith('ORD-') ||
                          val.startsWith('PRD-'));
                      return (
                        <td
                          key={cIdx}
                          className={`py-2.5 px-4 text-slate-700 align-top ${
                            isNumeric ? 'font-mono tabular-nums whitespace-nowrap' : ''
                          } ${cIdx === 0 ? 'font-medium text-slate-900' : ''}`}
                        >
                          {val}
                        </td>
                      );
                    })}
                  </tr>
                ))
              )}
            </tbody>
          </table>
        )}
      </div>

      {filteredRows.length > visibleLimit && (
        <div className="px-5 py-3 bg-slate-50 border-t border-slate-200 flex items-center justify-between gap-3 text-xs">
          <span className="text-slate-600 tabular-nums">
            Showing {displayedRows.length} of {filteredRows.length} rows
          </span>
          <button
            type="button"
            onClick={() => setVisibleLimit((prev) => prev + 200)}
            className="px-3 py-1.5 font-medium text-teal-800 bg-white border border-slate-200 hover:border-teal-700 rounded-md transition-colors whitespace-nowrap"
          >
            Load 200 more rows
          </button>
        </div>
      )}
    </section>
  );
};
