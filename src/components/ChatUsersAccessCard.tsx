import React, { useEffect, useMemo, useRef, useState } from 'react';
import type { User } from 'firebase/auth';
import {
  Users,
  RefreshCw,
  ShieldBan,
  ShieldCheck,
  FileSpreadsheet,
  ChevronDown,
  ChevronUp,
  Copy,
  Check,
  Save,
  Trash2,
} from 'lucide-react';
import {
  getAccessToken,
  syncCashFlowToGoogleSheet,
  syncChatUsersToGoogleSheet,
  type SheetSyncUserInput,
} from '../lib/firebaseAuth';
import {
  deleteChatUser,
  getSheetSyncSetting,
  markCashFlowEntriesSynced,
  saveSheetSyncSetting,
  subscribeCashFlowEntries,
  subscribeChatUsers,
  type ChatUserRecord,
  type StoredCashFlowRecord,
} from '../lib/firebaseDb';
import type { SheetData, UiLanguage } from '../types';

const ADMIN_EMAIL = 'mostofarenew@gmail.com';
const BLOCKED_STATUS_REGEX =
  /\b(block|blocked|deny|denied|no|false|disable|disabled|off|not\s*allowed|restricted|inactive|stop|ban|banned)\b|বন্ধ|না/i;

interface ChatUsersAccessCardProps {
  lang: UiLanguage;
  user: User | null;
  adminToken?: string;
  hasGoogleToken: boolean;
  sheet: SheetData;
  onConnectGoogle: () => Promise<void>;
  onSheetUpdated: (nextSheet: SheetData) => void;
}

function formatDateLabel(d: Date | null): string {
  if (!d) return '';
  return d.toLocaleString('en-GB', {
    year: 'numeric',
    month: 'short',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
  });
}

function computeSheetBlockedEmails(sheet: SheetData): Map<string, string> {
  const map = new Map<string, string>();
  const tabs =
    sheet.tabs && sheet.tabs.length > 0
      ? sheet.tabs
      : [{ tabName: sheet.sheetTabName, headers: sheet.headers, rows: sheet.rows }];

  for (const tab of tabs) {
    const tabTitle = (tab.tabName || '').trim();
    const emailIdx = tab.headers.findIndex((h) => /email|mail/i.test(h));
    const statusIdx = tab.headers.findIndex((h) =>
      /status|access|block|allow|active/i.test(h),
    );

    if (/block/i.test(tabTitle)) {
      for (const row of tab.rows) {
        const em =
          emailIdx !== -1
            ? (row[emailIdx] ?? '').trim().toLowerCase()
            : row.find((c) => c.includes('@'))?.trim().toLowerCase() || '';
        if (em && em.includes('@')) {
          map.set(em, `Blocked (${tabTitle})`);
        }
      }
    }

    if (
      /chat\s*users|access|allowed|man\s*power/i.test(tabTitle) &&
      emailIdx !== -1 &&
      statusIdx !== -1
    ) {
      for (const row of tab.rows) {
        const em = (row[emailIdx] ?? '').trim().toLowerCase();
        const status = (row[statusIdx] ?? '').trim();
        if (em && em.includes('@') && BLOCKED_STATUS_REGEX.test(status)) {
          map.set(em, 'Blocked');
        }
      }
    }
  }
  return map;
}

const APPS_SCRIPT_SNIPPET = `function doPost(e) {
  var data = JSON.parse(e.postData.contents);
  var ss = SpreadsheetApp.getActiveSpreadsheet();

  if (data.action === 'cashflow_append') {
    var cfName = data.sheetName || 'CashFlow';
    var cfSheet = ss.getSheetByName(cfName) || ss.insertSheet(cfName);
    if (cfSheet.getLastRow() === 0) {
      cfSheet.appendRow(['Date', 'Description', 'Category', 'Credit', 'Debit', 'Entered By', 'Raw Note', 'Created At']);
    }
    var rows = Array.isArray(data.rows) ? data.rows : [];
    for (var r = 0; r < rows.length; r++) {
      var item = rows[r] || {};
      cfSheet.appendRow([
        item.date || '',
        item.description || '',
        item.category || 'Other',
        Number(item.credit) || 0,
        Number(item.debit) || 0,
        item.enteredBy || '',
        item.rawNote || '',
        item.createdAt || new Date().toISOString()
      ]);
    }
    return ContentService.createTextOutput(JSON.stringify({ ok: true, appended: rows.length }))
      .setMimeType(ContentService.MimeType.JSON);
  }

  var sheet = ss.getSheetByName('Chat Users') || ss.insertSheet('Chat Users');
  if (sheet.getLastRow() === 0) {
    sheet.appendRow(['SL', 'Name', 'Email', 'Status', 'First Login', 'Last Login', 'Total Logins']);
  }
  var values = sheet.getDataRange().getValues();
  var emailLower = String(data.email || '').trim().toLowerCase();
  var nowStr = Utilities.formatDate(new Date(), Session.getScriptTimeZone(), 'yyyy-MM-dd HH:mm');
  for (var i = 1; i < values.length; i++) {
    if (String(values[i][2] || '').trim().toLowerCase() === emailLower) {
      sheet.getRange(i + 1, 2).setValue(data.name || values[i][1]);
      sheet.getRange(i + 1, 6).setValue(nowStr);
      sheet.getRange(i + 1, 7).setValue((Number(values[i][6]) || 0) + 1);
      return ContentService.createTextOutput(JSON.stringify({ ok: true }))
        .setMimeType(ContentService.MimeType.JSON);
    }
  }
  sheet.appendRow([values.length, data.name, data.email, 'Allowed', nowStr, nowStr, 1]);
  return ContentService.createTextOutput(JSON.stringify({ ok: true }))
    .setMimeType(ContentService.MimeType.JSON);
}`;

export const ChatUsersAccessCard: React.FC<ChatUsersAccessCardProps> = ({
  lang,
  user,
  adminToken,
  hasGoogleToken,
  sheet,
  onConnectGoogle,
  onSheetUpdated,
}) => {
  const isAdmin = user?.email?.toLowerCase() === ADMIN_EMAIL;

  const [chatUsers, setChatUsers] = useState<ChatUserRecord[]>([]);
  const [cashFlowEntries, setCashFlowEntries] = useState<StoredCashFlowRecord[]>([]);
  const [isSyncingCashFlow, setIsSyncingCashFlow] = useState(false);
  const [statusMessage, setStatusMessage] = useState<string | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [isSyncing, setIsSyncing] = useState(false);
  const [isRefreshing, setIsRefreshing] = useState(false);
  const [confirmRemoveUid, setConfirmRemoveUid] = useState<string | null>(null);
  const [removingUid, setRemovingUid] = useState<string | null>(null);

  const [showWebhookPanel, setShowWebhookPanel] = useState(false);
  const [webhookUrl, setWebhookUrl] = useState('');
  const [savingWebhook, setSavingWebhook] = useState(false);
  const [copiedScript, setCopiedScript] = useState(false);

  const lastAutoSyncSignatureRef = useRef<string>('');

  useEffect(() => {
    if (!isAdmin) {
      setChatUsers([]);
      setCashFlowEntries([]);
      return;
    }
    const unsub = subscribeChatUsers(
      (rows) => {
        setChatUsers(rows);
      },
      (err) => {
        setErrorMessage(err.message);
      },
    );
    const unsubCash = subscribeCashFlowEntries(
      (rows) => {
        setCashFlowEntries(rows);
      },
      () => {},
    );
    void getSheetSyncSetting()
      .then((setting) => {
        if (setting?.webhookUrl) {
          setWebhookUrl(setting.webhookUrl);
        }
      })
      .catch(() => {});

    return () => {
      unsub();
      unsubCash();
    };
  }, [isAdmin]);

  const unsyncedCashFlow = useMemo(
    () => cashFlowEntries.filter((e) => !e.sheetSynced),
    [cashFlowEntries],
  );

  const blockedMap = useMemo(() => computeSheetBlockedEmails(sheet), [sheet]);

  const toSyncInputs = (records: ChatUserRecord[]): SheetSyncUserInput[] =>
    records.map((u) => ({
      displayName: u.displayName,
      email: u.email,
      firstLoginAtLabel: formatDateLabel(u.firstLoginAt),
      lastLoginAtLabel: formatDateLabel(u.lastLoginAt),
      loginCount: u.loginCount,
    }));

  const refreshServerSheet = async () => {
    const res = await fetch('/api/sheet/refresh', {
      method: 'POST',
      headers: adminToken ? { 'X-Admin-Session': adminToken } : undefined,
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data?.error || 'Failed to refresh sheet.');
    if (data.sheet) {
      onSheetUpdated(data.sheet);
    }
  };

  useEffect(() => {
    if (
      !isAdmin ||
      !hasGoogleToken ||
      !sheet.spreadsheetId ||
      chatUsers.length === 0
    ) {
      return;
    }
    const token = getAccessToken();
    if (!token) return;

    const signature = chatUsers
      .map((u) => `${u.uid}:${u.loginCount}`)
      .join('|');
    if (lastAutoSyncSignatureRef.current === signature) return;
    lastAutoSyncSignatureRef.current = signature;

    void syncChatUsersToGoogleSheet({
      spreadsheetId: sheet.spreadsheetId,
      accessToken: token,
      users: toSyncInputs(chatUsers),
    })
      .then(() => refreshServerSheet())
      .catch(() => {});
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isAdmin, hasGoogleToken, sheet.spreadsheetId, chatUsers]);

  const handleManualSync = async () => {
    setErrorMessage(null);
    setStatusMessage(null);
    if (!sheet.spreadsheetId) {
      setErrorMessage('No Google Sheet ID connected.');
      return;
    }

    let token = getAccessToken();
    if (!token) {
      await onConnectGoogle();
      token = getAccessToken();
    }
    if (!token) {
      setErrorMessage('Google Sheets write permission required to sync.');
      return;
    }

    setIsSyncing(true);
    try {
      const res = await syncChatUsersToGoogleSheet({
        spreadsheetId: sheet.spreadsheetId,
        accessToken: token,
        users: toSyncInputs(chatUsers),
      });
      await refreshServerSheet();
      setStatusMessage(
        lang === 'bn'
          ? `"${res.tabTitle}" ট্যাবে ${res.syncedCount} জন ইউজারের তথ্য সেভ হয়েছে।`
          : `Synced ${res.syncedCount} users to "${res.tabTitle}" tab in Google Sheets.`,
      );
    } catch (err: any) {
      setErrorMessage(err?.message || 'Failed to sync users to Google Sheet.');
    } finally {
      setIsSyncing(false);
    }
  };

  const handleSyncCashFlow = async () => {
    setErrorMessage(null);
    setStatusMessage(null);
    if (!sheet.spreadsheetId) {
      setErrorMessage('No Google Sheet ID connected.');
      return;
    }
    if (unsyncedCashFlow.length === 0) {
      setStatusMessage(
        lang === 'bn'
          ? 'সব CashFlow এন্ট্রি ইতিমধ্যেই Google Sheet-এ Sync করা আছে।'
          : 'All CashFlow entries are already synced to Google Sheets.',
      );
      return;
    }

    let token = getAccessToken();
    if (!token) {
      await onConnectGoogle();
      token = getAccessToken();
    }
    if (!token) {
      setErrorMessage('Google Sheets write permission required to sync CashFlow.');
      return;
    }

    setIsSyncingCashFlow(true);
    try {
      const res = await syncCashFlowToGoogleSheet({
        spreadsheetId: sheet.spreadsheetId,
        accessToken: token,
        entries: unsyncedCashFlow.map((e) => ({
          id: e.id,
          date: e.date,
          description: e.description,
          category: e.category,
          credit: e.credit,
          debit: e.debit,
          enteredBy: e.enteredBy,
          rawNote: e.rawNote,
          createdAt: e.createdAt,
        })),
      });
      if (res.syncedIds.length > 0) {
        await markCashFlowEntriesSynced(res.syncedIds);
      }
      await refreshServerSheet();
      setStatusMessage(
        lang === 'bn'
          ? `"${res.tabTitle}" ট্যাবে ${res.syncedCount}টি নতুন CashFlow এন্ট্রি সেভ হয়েছে।`
          : `Synced ${res.syncedCount} new CashFlow entries to "${res.tabTitle}" tab.`,
      );
    } catch (err: any) {
      setErrorMessage(err?.message || 'Failed to sync CashFlow to Google Sheet.');
    } finally {
      setIsSyncingCashFlow(false);
    }
  };

  const handleToggleUserStatus = async (
    email: string,
    nextStatus: 'Allowed' | 'Blocked',
  ) => {
    setErrorMessage(null);
    setStatusMessage(null);
    if (!sheet.spreadsheetId) return;

    let token = getAccessToken();
    if (!token) {
      await onConnectGoogle();
      token = getAccessToken();
    }
    if (!token) {
      setErrorMessage(
        'Status পরিবর্তন করতে প্রথমে Google Sheets connect করুন অথবা সরাসরি Google Sheet-এর "Chat Users" ট্যাবে Status = Blocked লিখুন।',
      );
      return;
    }

    setIsSyncing(true);
    try {
      await syncChatUsersToGoogleSheet({
        spreadsheetId: sheet.spreadsheetId,
        accessToken: token,
        users: toSyncInputs(chatUsers),
        overrideStatus: { email, status: nextStatus },
      });
      await refreshServerSheet();
      setStatusMessage(
        `${email} -> ${nextStatus} আপডেট হয়েছে।`,
      );
    } catch (err: any) {
      setErrorMessage(err?.message || 'Failed to update status.');
    } finally {
      setIsSyncing(false);
    }
  };

  const handleRemoveUser = async (targetUser: ChatUserRecord) => {
    setErrorMessage(null);
    setStatusMessage(null);
    if (targetUser.email.toLowerCase() === ADMIN_EMAIL) return;

    setRemovingUid(targetUser.uid);
    try {
      const remainingUsers = chatUsers.filter((u) => u.uid !== targetUser.uid);
      lastAutoSyncSignatureRef.current = remainingUsers
        .map((u) => `${u.uid}:${u.loginCount}`)
        .join('|');

      await deleteChatUser(targetUser.uid);
      setConfirmRemoveUid(null);

      const token = getAccessToken();
      if (sheet.spreadsheetId && token) {
        await syncChatUsersToGoogleSheet({
          spreadsheetId: sheet.spreadsheetId,
          accessToken: token,
          users: toSyncInputs(remainingUsers),
          removeEmail: targetUser.email,
        });
        await refreshServerSheet();
        setStatusMessage(
          lang === 'bn'
            ? `${targetUser.email} লিস্ট ও Google Sheet-এর "Chat Users" ট্যাব থেকে রিমুভ করা হয়েছে।`
            : `Removed ${targetUser.email} from the list and the "Chat Users" sheet tab.`,
        );
      } else {
        setStatusMessage(
          lang === 'bn'
            ? `${targetUser.email} চ্যাট ইউজার লিস্ট থেকে রিমুভ করা হয়েছে। (Google Sheet-এর "Chat Users" ট্যাব থেকেও মুছতে চাইলে আগে Google Connect করে Remove বা Sheet থেকে রো-টি ডিলিট করুন।)`
            : `Removed ${targetUser.email} from the list. Connect Google Sheets if you also want to delete this row from the "Chat Users" tab.`,
        );
      }
    } catch (err: any) {
      setErrorMessage(err?.message || 'Failed to remove user.');
    } finally {
      setRemovingUid(null);
    }
  };

  const handleRefreshFromSheet = async () => {
    setErrorMessage(null);
    setStatusMessage(null);
    setIsRefreshing(true);
    try {
      await refreshServerSheet();
      setStatusMessage(
        lang === 'bn'
          ? 'Google Sheet থেকে সর্বশেষ Status লোড করা হয়েছে।'
          : 'Refreshed latest access rules from Google Sheet.',
      );
    } catch (err: any) {
      setErrorMessage(err?.message || 'Failed to refresh sheet.');
    } finally {
      setIsRefreshing(false);
    }
  };

  const handleSaveWebhook = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!user) return;
    setErrorMessage(null);
    setStatusMessage(null);
    setSavingWebhook(true);
    try {
      const idToken = await user.getIdToken();
      const res = await fetch('/api/admin/webhook', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Firebase-Auth': idToken,
          ...(adminToken ? { 'X-Admin-Session': adminToken } : {}),
        },
        body: JSON.stringify({ webhookUrl: webhookUrl.trim() }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data?.error || 'Failed to save webhook URL.');
      await saveSheetSyncSetting({
        uid: user.uid,
        webhookUrl: webhookUrl.trim(),
      });
      setStatusMessage(
        webhookUrl.trim()
          ? 'Instant Google Sheet webhook saved.'
          : 'Webhook cleared.',
      );
    } catch (err: any) {
      setErrorMessage(err?.message || 'Failed to save webhook.');
    } finally {
      setSavingWebhook(false);
    }
  };

  const handleCopySnippet = async () => {
    try {
      await navigator.clipboard.writeText(APPS_SCRIPT_SNIPPET);
      setCopiedScript(true);
      setTimeout(() => setCopiedScript(false), 1800);
    } catch {
      setCopiedScript(false);
    }
  };

  return (
    <section
      id="chat-users"
      className="bg-white border border-slate-200 rounded-xl p-6 space-y-5"
    >
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
        <div className="space-y-1">
          <div className="flex items-center gap-2">
            <Users className="w-4 h-4 text-[#075E54]" />
            <h2 className="text-base font-semibold text-slate-900">
              {lang === 'bn'
                ? 'চ্যাট ইউজার লগ ও ইমেইল কন্ট্রোল'
                : 'Signed-In Chat Users & Email Access Control'}
            </h2>
          </div>
          <p className="text-xs text-slate-600 leading-relaxed">
            {lang === 'bn'
              ? 'যারা চ্যাটবটে Sign In করবে তাদের নাম ও ইমেইল সেভ থাকবে। Google Sheet-এর "Chat Users" ট্যাবে Status = Blocked লিখলে বা নিচ থেকে Block করলে ওই ইমেইল আর ঢুকতে পারবে না।'
              : 'Everyone signing in to /chat is logged automatically. Set Status = "Blocked" in the "Chat Users" Google Sheet tab (or add a "Blocked Emails" tab) to restrict any email.'}
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2 shrink-0">
          {!isAdmin ? (
            <button
              type="button"
              onClick={onConnectGoogle}
              className="h-9 px-3.5 text-xs font-semibold text-white bg-[#075E54] hover:bg-[#064E46] rounded-lg transition-colors inline-flex items-center gap-1.5"
            >
              <FileSpreadsheet className="w-3.5 h-3.5" />
              {user
                ? lang === 'bn'
                  ? 'অ্যাডমিন অ্যাকাউন্ট দিয়ে Sign In'
                  : 'Switch to Admin Account'
                : lang === 'bn'
                  ? 'অ্যাডমিন Sign In করুন'
                  : 'Admin Sign In'}
            </button>
          ) : (
            <>
              <button
                type="button"
                disabled={isRefreshing}
                onClick={handleRefreshFromSheet}
                className="h-9 px-3 text-xs font-medium text-slate-700 bg-white border border-slate-300 hover:bg-slate-50 rounded-lg transition-colors inline-flex items-center gap-1.5 disabled:opacity-50"
              >
                <RefreshCw
                  className={`w-3.5 h-3.5 ${isRefreshing ? 'animate-spin' : ''}`}
                />
                {lang === 'bn' ? 'Sheet রিফ্রেশ' : 'Refresh from Sheet'}
              </button>
              <button
                type="button"
                disabled={isSyncingCashFlow}
                onClick={handleSyncCashFlow}
                className="h-9 px-3 text-xs font-semibold text-amber-900 bg-amber-50 hover:bg-amber-100 border border-amber-300 rounded-lg transition-colors inline-flex items-center gap-1.5 disabled:opacity-50"
              >
                <FileSpreadsheet className="w-3.5 h-3.5" />
                {isSyncingCashFlow
                  ? 'Syncing...'
                  : unsyncedCashFlow.length > 0
                    ? `Sync CashFlow (${unsyncedCashFlow.length})`
                    : 'Sync CashFlow'}
              </button>
              <button
                type="button"
                disabled={isSyncing}
                onClick={handleManualSync}
                className="h-9 px-3.5 text-xs font-semibold text-white bg-[#075E54] hover:bg-[#064E46] rounded-lg transition-colors inline-flex items-center gap-1.5 disabled:opacity-50"
              >
                <FileSpreadsheet className="w-3.5 h-3.5" />
                {isSyncing
                  ? 'Syncing...'
                  : lang === 'bn'
                    ? 'Google Sheet-এ Sync করুন'
                    : 'Sync to Chat Users Tab'}
              </button>
            </>
          )}
        </div>
      </div>

      {statusMessage && (
        <div className="px-3.5 py-2.5 rounded-lg bg-emerald-50 border border-emerald-200 text-xs text-emerald-800">
          {statusMessage}
        </div>
      )}
      {errorMessage && (
        <div className="px-3.5 py-2.5 rounded-lg bg-rose-50 border border-rose-200 text-xs text-rose-700">
          {errorMessage}
        </div>
      )}

      {!isAdmin ? (
        <div className="p-4 rounded-lg bg-slate-50 border border-slate-200 text-xs text-slate-600">
          {user
            ? `Signed in as ${user.email}. Only the owner (${ADMIN_EMAIL}) can view all visitor sign-in records and sync them to Google Sheets.`
            : `Sign in as ${ADMIN_EMAIL} to view signed-in visitors and sync them to the "Chat Users" tab in Google Sheets.`}
        </div>
      ) : chatUsers.length === 0 ? (
        <div className="p-5 rounded-lg bg-slate-50 border border-slate-200 text-xs text-slate-500 text-center">
          No visitors have signed in to /chat yet. Once someone signs in on /chat, their name, email, and login time will appear here and sync to Google Sheets.
        </div>
      ) : (
        <div className="overflow-x-auto border border-slate-200 rounded-lg">
          <table className="w-full text-left border-collapse text-xs">
            <thead>
              <tr className="bg-slate-50 border-b border-slate-200 text-slate-600">
                <th className="py-2.5 px-3 font-semibold">Name</th>
                <th className="py-2.5 px-3 font-semibold">Email</th>
                <th className="py-2.5 px-3 font-semibold">Sheet Access</th>
                <th className="py-2.5 px-3 font-semibold">Last Login</th>
                <th className="py-2.5 px-3 font-semibold text-right">Logins</th>
                <th className="py-2.5 px-3 font-semibold text-right">Action</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {chatUsers.map((u) => {
                const emailLower = u.email.toLowerCase();
                const isSelfAdmin = emailLower === ADMIN_EMAIL;
                const blockedLabel = blockedMap.get(emailLower);
                const isBlocked = !isSelfAdmin && Boolean(blockedLabel);

                return (
                  <tr key={u.uid} className="hover:bg-slate-50/70">
                    <td className="py-2.5 px-3 font-medium text-slate-900">
                      {u.displayName}
                    </td>
                    <td className="py-2.5 px-3 font-mono text-slate-700">
                      {u.email}
                    </td>
                    <td className="py-2.5 px-3">
                      {isBlocked ? (
                        <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded bg-rose-50 text-rose-700 border border-rose-200 font-medium">
                          <ShieldBan className="w-3 h-3" />
                          {blockedLabel}
                        </span>
                      ) : (
                        <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded bg-emerald-50 text-emerald-700 border border-emerald-200 font-medium">
                          <ShieldCheck className="w-3 h-3" />
                          Allowed
                        </span>
                      )}
                    </td>
                    <td className="py-2.5 px-3 text-slate-500 whitespace-nowrap">
                      {formatDateLabel(u.lastLoginAt) || '—'}
                    </td>
                    <td className="py-2.5 px-3 text-right tabular-nums text-slate-700">
                      {u.loginCount}
                    </td>
                    <td className="py-2.5 px-3 text-right whitespace-nowrap">
                      {isSelfAdmin ? (
                        <span className="text-[11px] text-slate-400">Owner</span>
                      ) : confirmRemoveUid === u.uid ? (
                        <div className="inline-flex items-center gap-1.5">
                          <button
                            type="button"
                            disabled={removingUid === u.uid}
                            onClick={() => void handleRemoveUser(u)}
                            className="h-7 px-2.5 rounded text-[11px] font-semibold bg-rose-600 text-white hover:bg-rose-700 transition-colors disabled:opacity-50"
                          >
                            {removingUid === u.uid
                              ? 'Removing...'
                              : lang === 'bn'
                                ? 'হ্যাঁ, Remove'
                                : 'Confirm'}
                          </button>
                          <button
                            type="button"
                            disabled={removingUid === u.uid}
                            onClick={() => setConfirmRemoveUid(null)}
                            className="h-7 px-2 rounded text-[11px] font-medium bg-white text-slate-600 hover:bg-slate-100 border border-slate-300 transition-colors disabled:opacity-50"
                          >
                            {lang === 'bn' ? 'না' : 'Cancel'}
                          </button>
                        </div>
                      ) : (
                        <div className="inline-flex items-center gap-1.5">
                          <button
                            type="button"
                            disabled={isSyncing || removingUid === u.uid}
                            onClick={() =>
                              handleToggleUserStatus(
                                u.email,
                                isBlocked ? 'Allowed' : 'Blocked',
                              )
                            }
                            className={`h-7 px-2.5 rounded text-[11px] font-semibold transition-colors disabled:opacity-50 ${
                              isBlocked
                                ? 'bg-emerald-50 text-emerald-800 hover:bg-emerald-100 border border-emerald-200'
                                : 'bg-rose-50 text-rose-700 hover:bg-rose-100 border border-rose-200'
                            }`}
                          >
                            {isBlocked ? 'Allow' : 'Block'}
                          </button>
                          <button
                            type="button"
                            disabled={isSyncing || removingUid === u.uid}
                            onClick={() => setConfirmRemoveUid(u.uid)}
                            title={
                              lang === 'bn'
                                ? 'লিস্ট থেকে Remove করুন'
                                : 'Remove user'
                            }
                            className="h-7 px-2 rounded text-[11px] font-medium bg-slate-100 text-slate-700 hover:bg-rose-50 hover:text-rose-700 hover:border-rose-200 border border-slate-200 transition-colors inline-flex items-center gap-1 disabled:opacity-50"
                          >
                            <Trash2 className="w-3 h-3" />
                            Remove
                          </button>
                        </div>
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}

      {/* Optional Instant Webhook Panel */}
      {isAdmin && (
        <div className="pt-2 border-t border-slate-100">
          <button
            type="button"
            onClick={() => setShowWebhookPanel((v) => !v)}
            className="text-xs font-medium text-slate-600 hover:text-slate-900 inline-flex items-center gap-1.5"
          >
            {showWebhookPanel ? (
              <ChevronUp className="w-3.5 h-3.5" />
            ) : (
              <ChevronDown className="w-3.5 h-3.5" />
            )}
            Optional: Instant Background Google Sheet Sync (Apps Script Webhook)
          </button>

          {showWebhookPanel && (
            <div className="mt-3 p-4 rounded-lg bg-slate-50 border border-slate-200 space-y-3">
              <p className="text-xs text-slate-600 leading-relaxed">
                By default, signing in saves users and <strong>Cash@</strong> notes immediately in Firebase and syncs to your <strong>Chat Users</strong> and <strong>CashFlow</strong> sheet tabs from this Dashboard. To auto-write both directly to Google Sheets even while this Dashboard is closed, paste the updated Google Apps Script Web App URL below.
              </p>
              <form onSubmit={handleSaveWebhook} className="flex flex-col sm:flex-row gap-2">
                <input
                  type="url"
                  value={webhookUrl}
                  onChange={(e) => setWebhookUrl(e.target.value)}
                  placeholder="https://script.google.com/macros/s/.../exec"
                  className="flex-1 h-9 px-3 text-xs bg-white border border-slate-300 rounded-lg focus:outline-none focus:border-[#075E54]"
                />
                <button
                  type="submit"
                  disabled={savingWebhook}
                  className="h-9 px-3.5 text-xs font-semibold text-white bg-slate-900 hover:bg-slate-800 rounded-lg transition-colors inline-flex items-center justify-center gap-1.5 shrink-0 disabled:opacity-50"
                >
                  <Save className="w-3.5 h-3.5" />
                  {savingWebhook ? 'Saving...' : 'Save Webhook'}
                </button>
              </form>
              <div className="flex items-center justify-between pt-1">
                <span className="text-[11px] font-medium text-slate-600">
                  Apps Script code (Extensions → Apps Script → Deploy as Web App):
                </span>
                <button
                  type="button"
                  onClick={handleCopySnippet}
                  className="h-7 px-2.5 text-[11px] font-medium bg-white border border-slate-300 rounded hover:bg-slate-100 inline-flex items-center gap-1"
                >
                  {copiedScript ? (
                    <Check className="w-3 h-3 text-emerald-700" />
                  ) : (
                    <Copy className="w-3 h-3" />
                  )}
                  {copiedScript ? 'Copied' : 'Copy Script'}
                </button>
              </div>
              <pre className="p-2.5 rounded bg-slate-900 text-slate-100 text-[11px] overflow-x-auto leading-relaxed">
                {APPS_SCRIPT_SNIPPET}
              </pre>
            </div>
          )}
        </div>
      )}
    </section>
  );
};
