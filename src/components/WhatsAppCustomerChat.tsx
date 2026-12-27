import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  RotateCcw,
  ArrowLeft,
  CheckCheck,
  LogOut,
  ShieldAlert,
  Loader2,
} from 'lucide-react';
import type { User } from 'firebase/auth';
import {
  googleProfileSignIn,
  logoutGoogle,
  subscribeToAuthUser,
} from '../lib/firebaseAuth';
import {
  fetchCashFlowEntries,
  getPublicBotConfig,
  recordVisitorSignIn,
  saveCashFlowEntries,
} from '../lib/firebaseDb';
import {
  buildWelcomeMessage,
  extractVisitorSalutation,
  getTimeGreetingBn,
} from '../lib/greeting';
import { renderWhatsAppFormattedText } from '../lib/whatsappFormat';
import { ChatComposer } from './ChatComposer';
import { ChatImageGallery } from './ChatImageGallery';
import { QrBarcodeScanModal } from './QrBarcodeScanModal';
import { SheetLookupCards } from './SheetLookupCards';
import type {
  CashFlowEntry,
  ChatImageItem,
  ChatTurn,
  LookupMatchItem,
  PublicBotInfo,
} from '../types';

interface WhatsAppCustomerChatProps {
  isPreviewMode?: boolean;
  onExitPreview?: () => void;
}

function nowTimeLabel(): string {
  return new Date().toLocaleTimeString([], {
    hour: '2-digit',
    minute: '2-digit',
  });
}

const PRE_LOGIN_BRAND = 'Tata Spare Parts';
const CHAT_ACCESS_CACHE_TTL_MS = 30 * 60 * 1000;

interface CachedChatAccess {
  uid: string;
  email: string;
  allowed: boolean;
  location?: string;
  staffDirectory?: Record<string, string>;
  staffLocationDirectory?: Record<string, string>;
  verifiedAt: number;
}

function getAccessCacheKey(uid: string, sheetId: string): string {
  return `sheetbot_chat_auth_v1:${uid}:${sheetId || 'default'}`;
}

function readCachedChatAccess(
  uid: string,
  sheetId: string,
): CachedChatAccess | null {
  try {
    const raw = window.localStorage.getItem(getAccessCacheKey(uid, sheetId));
    if (!raw) return null;
    const parsed = JSON.parse(raw) as CachedChatAccess;
    if (
      parsed &&
      parsed.uid === uid &&
      parsed.allowed === true &&
      typeof parsed.verifiedAt === 'number' &&
      Date.now() - parsed.verifiedAt < CHAT_ACCESS_CACHE_TTL_MS
    ) {
      return parsed;
    }
    return null;
  } catch {
    return null;
  }
}

function writeCachedChatAccess(
  uid: string,
  sheetId: string,
  payload: Omit<CachedChatAccess, 'uid' | 'verifiedAt'>,
): void {
  try {
    const record: CachedChatAccess = {
      uid,
      ...payload,
      verifiedAt: Date.now(),
    };
    window.localStorage.setItem(
      getAccessCacheKey(uid, sheetId),
      JSON.stringify(record),
    );
  } catch {
    // Ignore quota errors
  }
}

function clearCachedChatAccess(uid: string, sheetId: string): void {
  try {
    window.localStorage.removeItem(getAccessCacheKey(uid, sheetId));
  } catch {
    // Ignore storage errors
  }
}

export const WhatsAppCustomerChat: React.FC<WhatsAppCustomerChatProps> = ({
  isPreviewMode = false,
  onExitPreview,
}) => {
  const [botInfo, setBotInfo] = useState<PublicBotInfo>({
    businessName: PRE_LOGIN_BRAND,
    botName: PRE_LOGIN_BRAND,
    sheetTitle: 'Database',
    rowCount: 0,
    replyLanguage: 'auto',
  });

  const [authUser, setAuthUser] = useState<User | null>(null);
  const [authReady, setAuthReady] = useState(false);
  const [accessStatus, setAccessStatus] = useState<
    'pending' | 'allowed' | 'blocked'
  >('pending');
  const [blockedReason, setBlockedReason] = useState<string>('');
  const [signingIn, setSigningIn] = useState(false);
  const [authError, setAuthError] = useState<string | null>(null);

  const [messages, setMessages] = useState<ChatTurn[]>([]);
  const [input, setInput] = useState('');
  const [isSending, setIsSending] = useState(false);
  const [scannerOpen, setScannerOpen] = useState(false);
  const [mobileViewport, setMobileViewport] = useState<{
    height: number;
    offsetTop: number;
  } | null>(null);

  const scrollEndRef = useRef<HTMLDivElement | null>(null);
  const recordedUidRef = useRef<string | null>(null);
  const forceAccountSelectRef = useRef(false);

  const urlParams = new URLSearchParams(window.location.search);
  const sheetIdParam = urlParams.get('sheet')?.trim() || '';
  const gidParam = urlParams.get('gid')?.trim() || '';

  const activeEmail = authUser?.email || '';
  const salutationName = useMemo(
    () =>
      extractVisitorSalutation({
        email: activeEmail,
        displayName: authUser?.displayName,
        staffDirectory: botInfo.staffDirectory,
      }),
    [activeEmail, authUser?.displayName, botInfo.staffDirectory],
  );
  const userLocation = useMemo(() => {
    const normalized = activeEmail.trim().toLowerCase();
    return (
      (normalized && botInfo.staffLocationDirectory?.[normalized]) ||
      botInfo.userLocation ||
      ''
    );
  }, [activeEmail, botInfo.staffLocationDirectory, botInfo.userLocation]);
  const displayBotName =
    userLocation || botInfo.botName || PRE_LOGIN_BRAND;

  useEffect(() => {
    const unsubscribe = subscribeToAuthUser((u, ready) => {
      setAuthUser(u);
      setAuthReady(ready);
      if (!u) {
        recordedUidRef.current = null;
        setAccessStatus('pending');
        setBlockedReason('');
      }
    });
    return () => unsubscribe();
  }, []);

  useEffect(() => {
    const updateViewport = () => {
      if (window.innerWidth >= 640) {
        setMobileViewport(null);
        return;
      }
      const vv = window.visualViewport;
      if (vv) {
        setMobileViewport({
          height: Math.round(vv.height),
          offsetTop: Math.round(vv.offsetTop),
        });
      } else {
        setMobileViewport({
          height: window.innerHeight,
          offsetTop: 0,
        });
      }
    };

    updateViewport();
    window.visualViewport?.addEventListener('resize', updateViewport);
    window.visualViewport?.addEventListener('scroll', updateViewport);
    window.addEventListener('resize', updateViewport);
    return () => {
      window.visualViewport?.removeEventListener('resize', updateViewport);
      window.visualViewport?.removeEventListener('scroll', updateViewport);
      window.removeEventListener('resize', updateViewport);
    };
  }, []);

  useEffect(() => {
    let active = true;
    async function loadBot() {
      try {
        const query = new URLSearchParams();
        if (sheetIdParam) query.set('sheet', sheetIdParam);
        if (gidParam) query.set('gid', gidParam);
        const querySuffix = query.toString() ? `?${query.toString()}` : '';

        const [res, publicCfg] = await Promise.all([
          fetch(`/api/public-bot${querySuffix}`),
          getPublicBotConfig().catch(() => null),
        ]);
        if (!res.ok) {
          if (publicCfg && active) {
            setBotInfo((prev) => ({
              ...prev,
              businessName: publicCfg.businessName || prev.businessName,
              botName: publicCfg.botName || prev.botName,
              replyLanguage: publicCfg.replyLanguage || prev.replyLanguage,
            }));
          }
          return;
        }
        const rawData: PublicBotInfo = await res.json();
        const data: PublicBotInfo = {
          ...rawData,
          ...(publicCfg
            ? {
                businessName: publicCfg.businessName || rawData.businessName,
                botName: publicCfg.botName || rawData.botName,
                replyLanguage: publicCfg.replyLanguage || rawData.replyLanguage,
              }
            : {}),
        };
        if (!active) return;
        setBotInfo(data);
        if (data.sheetError) {
          setMessages([
            {
              id: 'init-sheet-error',
              role: 'bot',
              text: data.sheetError,
              timestamp: nowTimeLabel(),
              isoTimestamp: new Date().toISOString(),
              error: true,
            },
          ]);
        } else {
          setMessages([
            {
              id: 'init-1',
              role: 'bot',
              text: buildWelcomeMessage({
                botName:
                  (activeEmail.trim().toLowerCase() &&
                    data.staffLocationDirectory?.[
                      activeEmail.trim().toLowerCase()
                    ]) ||
                  data.botName ||
                  PRE_LOGIN_BRAND,
                salutationName,
              }),
              timestamp: nowTimeLabel(),
              isoTimestamp: new Date().toISOString(),
            },
          ]);
        }
      } catch {
        if (!active) return;
        setMessages([
          {
            id: 'init-fallback',
            role: 'bot',
            text: buildWelcomeMessage({
              botName: botInfo.botName || PRE_LOGIN_BRAND,
              salutationName,
            }),
            timestamp: nowTimeLabel(),
            isoTimestamp: new Date().toISOString(),
          },
        ]);
      }
    }
    loadBot();
    return () => {
      active = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sheetIdParam, gidParam]);

  useEffect(() => {
    if (!authReady || !authUser) return;
    let active = true;
    const currentUser = authUser;

    async function verifyAccess() {
      const cached = readCachedChatAccess(currentUser.uid, sheetIdParam);
      if (cached) {
        setBotInfo((prev) => ({
          ...prev,
          ...(cached.staffDirectory
            ? { staffDirectory: cached.staffDirectory }
            : {}),
          ...(cached.staffLocationDirectory
            ? { staffLocationDirectory: cached.staffLocationDirectory }
            : {}),
          ...(typeof cached.location === 'string'
            ? { userLocation: cached.location }
            : {}),
        }));
        setAccessStatus('allowed');
      } else {
        setAccessStatus('pending');
      }
      setAuthError(null);
      try {
        const idToken = await currentUser.getIdToken(false);
        const res = await fetch('/api/chat-auth/verify', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'X-Firebase-Auth': idToken,
          },
          body: JSON.stringify({
            isNewSession: recordedUidRef.current !== currentUser.uid,
            ...(sheetIdParam ? { sheetId: sheetIdParam } : {}),
            ...(gidParam ? { gid: gidParam } : {}),
          }),
          signal: AbortSignal.timeout(12_000),
        });
        const data = await res.json().catch(() => ({}));
        if (!active) return;

        if (res.status === 401) {
          clearCachedChatAccess(currentUser.uid, sheetIdParam);
          await logoutGoogle().catch(() => {});
          setAuthUser(null);
          return;
        }

        if (res.status === 403 || data.allowed === false) {
          clearCachedChatAccess(currentUser.uid, sheetIdParam);
          setAccessStatus('blocked');
          setBlockedReason(
            data.error ||
              'দুঃখিত, এই ইমেইল অ্যাকাউন্টটি অ্যাডমিন দ্বারা বন্ধ (Blocked) করা হয়েছে।',
          );
          return;
        }

        if (
          data.staffDirectory ||
          data.staffLocationDirectory ||
          typeof data.location === 'string'
        ) {
          setBotInfo((prev) => ({
            ...prev,
            ...(data.staffDirectory ? { staffDirectory: data.staffDirectory } : {}),
            ...(data.staffLocationDirectory
              ? { staffLocationDirectory: data.staffLocationDirectory }
              : {}),
            ...(typeof data.location === 'string'
              ? { userLocation: data.location }
              : {}),
          }));
        }

        writeCachedChatAccess(currentUser.uid, sheetIdParam, {
          email: currentUser.email || '',
          allowed: true,
          ...(typeof data.location === 'string' ? { location: data.location } : {}),
          ...(data.staffDirectory ? { staffDirectory: data.staffDirectory } : {}),
          ...(data.staffLocationDirectory
            ? { staffLocationDirectory: data.staffLocationDirectory }
            : {}),
        });

        setAccessStatus('allowed');
        if (recordedUidRef.current !== currentUser.uid) {
          recordedUidRef.current = currentUser.uid;
          void recordVisitorSignIn(
            currentUser,
            data.name || currentUser.displayName || undefined,
          ).catch(() => {});
        }
      } catch {
        if (!active) return;
        setAccessStatus('allowed');
      }
    }

    void verifyAccess();
    return () => {
      active = false;
    };
  }, [authReady, authUser, sheetIdParam, gidParam]);

  useEffect(() => {
    setMessages((prev) => {
      if (
        prev.length === 1 &&
        !prev[0].error &&
        (prev[0].id.startsWith('init-') || prev[0].id.startsWith('reset-'))
      ) {
        const updatedText = buildWelcomeMessage({
          botName: displayBotName,
          salutationName,
        });
        if (prev[0].text === updatedText) return prev;
        return [{ ...prev[0], text: updatedText }];
      }
      return prev;
    });
  }, [displayBotName, salutationName]);

  useEffect(() => {
    scrollEndRef.current?.scrollIntoView({ behavior: 'smooth' });
  }, [messages, isSending, mobileViewport?.height]);

  const handleGoogleSignIn = async () => {
    setAuthError(null);
    setSigningIn(true);
    try {
      const signedInUser = await googleProfileSignIn(
        forceAccountSelectRef.current,
      );
      if (signedInUser) {
        forceAccountSelectRef.current = false;
        setAuthUser(signedInUser);
      }
    } catch (err: any) {
      setAuthError(
        err?.message ||
          'Google Sign-In সম্পূর্ণ হয়নি। অনুগ্রহ করে পপআপ Allow করে আবার চেষ্টা করুন।',
      );
    } finally {
      setSigningIn(false);
    }
  };

  const handleSignOut = async () => {
    if (authUser?.uid) {
      clearCachedChatAccess(authUser.uid, sheetIdParam);
    }
    recordedUidRef.current = null;
    forceAccountSelectRef.current = true;
    await logoutGoogle().catch(() => {});
    setAuthUser(null);
    setAccessStatus('pending');
    setBlockedReason('');
    setBotInfo((prev) => ({ ...prev, userLocation: undefined }));
    setMessages([
      {
        id: `init-${Date.now()}`,
        role: 'bot',
        text: buildWelcomeMessage({
          botName: botInfo.botName,
          salutationName: null,
        }),
        timestamp: nowTimeLabel(),
        isoTimestamp: new Date().toISOString(),
      },
    ]);
  };

  const sendMessage = async (textToSend: string) => {
    const trimmed = textToSend.trim();
    if (!trimmed || isSending || !authUser) return;

    const userTurn: ChatTurn = {
      id: `u-${Date.now()}`,
      role: 'user',
      text: trimmed,
      timestamp: nowTimeLabel(),
    };

    const nextHistory = [...messages, userTurn];
    setMessages(nextHistory);
    setInput('');
    setIsSending(true);

    try {
      const idToken = await authUser.getIdToken();
      const needsCashFlowHistory =
        /^\s*cash\s*@|cash\s*flow|cashflow|cash|khoroch|balance|hisab|hishab|joma|baki|courier|currier|conveyance|convance|convenc|ক্যাশ|খরচ|হিসাব|জমা|বাকি|হাতে\s*কত\s*টাকা/iu.test(
          trimmed,
        );
      const cashflowHistory = needsCashFlowHistory
        ? await fetchCashFlowEntries(250).catch(() => [])
        : [];
      const payload = JSON.stringify({
        message: trimmed,
        history: messages.slice(-6).map((m) => ({
          role: m.role,
          text: m.text.slice(0, 600),
        })),
        ...(cashflowHistory.length > 0 ? { cashflowHistory } : {}),
        ...(sheetIdParam ? { sheetId: sheetIdParam } : {}),
        ...(gidParam ? { gid: gidParam } : {}),
      });

      let data: {
        reply?: string;
        cards?: LookupMatchItem[];
        images?: ChatImageItem[];
        cashflowEntries?: CashFlowEntry[];
        latencyMs?: number;
        error?: string;
        code?: string;
      } | null = null;
      let lastResOk = false;
      let lastStatus = 0;

      const CLIENT_DEADLINE_MS = 55_000;
      const reqStartMs = Date.now();

      for (let attempt = 0; attempt < 2; attempt++) {
        const remainingMs = CLIENT_DEADLINE_MS - (Date.now() - reqStartMs);
        if (remainingMs <= 1500) {
          throw new Error(
            'সার্ভার থেকে উত্তর আসতে ১ মিনিটের বেশি সময় লাগছে। অনুগ্রহ করে আবার চেষ্টা করুন। (TIMEOUT)',
          );
        }

        let res: Response;
        try {
          res = await fetch('/api/chat', {
            method: 'POST',
            credentials: 'same-origin',
            headers: {
              Accept: 'application/json',
              'Content-Type': 'application/json',
              'X-Firebase-Auth': idToken,
            },
            body: payload,
            signal: AbortSignal.timeout(remainingMs),
          });
        } catch (fetchErr: any) {
          const isTimeout =
            fetchErr?.name === 'TimeoutError' || fetchErr?.name === 'AbortError';
          if (
            !isTimeout &&
            attempt === 0 &&
            CLIENT_DEADLINE_MS - (Date.now() - reqStartMs) > 8_000
          ) {
            await new Promise((resolve) => setTimeout(resolve, 1000));
            continue;
          }
          if (isTimeout) {
            throw new Error(
              'উত্তর পেতে সময় বেশি লাগছে (১ মিনিটের সীমা শেষ)। অনুগ্রহ করে আবার চেষ্টা করুন। (TIMEOUT)',
            );
          }
          const netCode = fetchErr?.name || 'NETWORK_ERROR';
          throw new Error(
            `সার্ভারটি সাময়িকভাবে চালু হচ্ছে বা ব্যস্ত আছে। অনুগ্রহ করে কয়েক সেকেন্ড পর আবার চেষ্টা করুন। (${netCode})`,
          );
        }

        lastStatus = res.status;
        const contentType = (res.headers.get('content-type') || '').toLowerCase();
        const rawText = await res.text();
        const isProxyHtmlRedirect =
          res.redirected ||
          res.url.includes('__cookie_check') ||
          contentType.includes('text/html') ||
          /^\s*(?:<!doctype|<html)/i.test(rawText) ||
          rawText.includes('__cookie_check') ||
          rawText.includes('_aistudio-iframe.js');

        if (isProxyHtmlRedirect) {
          if (
            attempt === 0 &&
            CLIENT_DEADLINE_MS - (Date.now() - reqStartMs) > 8_000
          ) {
            await fetch('/api/health', {
              cache: 'no-store',
              credentials: 'same-origin',
            }).catch(() => {});
            await new Promise((resolve) => setTimeout(resolve, 700));
            continue;
          }
          throw new Error(
            `ব্রাউজার সেশন কুকির মেয়াদ শেষ হয়েছে বা প্রিভিউ প্রক্সি পেজটি রিডাইরেক্ট হয়েছে (Proxy Redirect - HTTP ${lastStatus || 200})। অনুগ্রহ করে পেজটি একবার Reload / Refresh করুন অথবা সরাসরি ব্রাউজারের নতুন ট্যাবে ওপেন করে আবার চেষ্টা করুন।`,
          );
        }

        try {
          data = JSON.parse(rawText);
          lastResOk = res.ok;
          if (
            res.status >= 502 &&
            res.status <= 503 &&
            attempt === 0 &&
            CLIENT_DEADLINE_MS - (Date.now() - reqStartMs) > 8_000
          ) {
            await new Promise((resolve) => setTimeout(resolve, 1000));
            continue;
          }
          break;
        } catch {
          if (
            attempt === 0 &&
            CLIENT_DEADLINE_MS - (Date.now() - reqStartMs) > 8_000
          ) {
            await new Promise((resolve) => setTimeout(resolve, 1000));
            continue;
          }
          const codeLabel = lastStatus ? `HTTP ${lastStatus}` : 'INVALID_JSON';
          throw new Error(
            `সার্ভারটি সাময়িকভাবে চালু হচ্ছে বা ব্যস্ত আছে। অনুগ্রহ করে কয়েক সেকেন্ড পর আবার চেষ্টা করুন। (${codeLabel})`,
          );
        }
      }

      if (lastStatus === 401) {
        await handleSignOut();
        return;
      }

      if (lastStatus === 403 && data?.code === 'EMAIL_BLOCKED') {
        setAccessStatus('blocked');
        setBlockedReason(
          data.error ||
            'দুঃখিত, আপনার ইমেইল অ্যাকাউন্টটি চ্যাটবট ব্যবহারের জন্য বন্ধ করা হয়েছে।',
        );
        return;
      }

      if (!lastResOk || !data) {
        const baseErr = data?.error || 'Could not get reply.';
        const errCode = data?.code || (lastStatus ? `HTTP ${lastStatus}` : 'ERROR');
        const withCode = /\([^)]+\)\s*$/.test(baseErr)
          ? baseErr
          : `${baseErr} (${errCode})`;
        throw new Error(withCode);
      }

      if (
        Array.isArray(data.cashflowEntries) &&
        data.cashflowEntries.length > 0 &&
        authUser
      ) {
        void saveCashFlowEntries(authUser, data.cashflowEntries).catch(() => {});
      }

      setMessages((prev) => [
        ...prev,
        {
          id: `b-${Date.now()}`,
          role: 'bot',
          text: data.reply || '',
          timestamp: nowTimeLabel(),
          isoTimestamp: new Date().toISOString(),
          latencyMs: data.latencyMs,
          ...(Array.isArray(data.cards) && data.cards.length > 0
            ? { cards: data.cards }
            : {}),
          ...(Array.isArray(data.images) && data.images.length > 0
            ? { images: data.images }
            : {}),
          ...(Array.isArray(data.cashflowEntries) &&
          data.cashflowEntries.length > 0
            ? { cashflowEntries: data.cashflowEntries }
            : {}),
        },
      ]);
    } catch (err: any) {
      setMessages((prev) => [
        ...prev,
        {
          id: `err-${Date.now()}`,
          role: 'bot',
          text: err?.message || 'Unable to reply right now. Please try again.',
          timestamp: nowTimeLabel(),
          error: true,
        },
      ]);
    } finally {
      setIsSending(false);
    }
  };

  const handleReset = () => {
    setMessages([
      {
        id: `reset-${Date.now()}`,
        role: 'bot',
        text: buildWelcomeMessage({
          botName: displayBotName,
          salutationName,
        }),
        timestamp: nowTimeLabel(),
        isoTimestamp: new Date().toISOString(),
      },
    ]);
  };

  const showChatReady = authReady && Boolean(authUser) && accessStatus === 'allowed';
  const defaultBotBrand = botInfo.botName || PRE_LOGIN_BRAND;
  const headerTitle = showChatReady ? displayBotName : defaultBotBrand;
  const avatarLetter = (headerTitle || 'T').charAt(0).toUpperCase();

  return (
    <div
      style={
        mobileViewport
          ? {
              height: `${mobileViewport.height}px`,
              top: `${mobileViewport.offsetTop}px`,
            }
          : undefined
      }
      className="fixed inset-x-0 top-0 h-[100dvh] sm:static sm:min-h-[100dvh] bg-[#D1D7DB] flex items-center justify-center sm:p-4 md:p-6 overflow-hidden"
    >
      <div className="w-full max-w-2xl h-full sm:h-[88dvh] sm:max-h-[820px] flex flex-col bg-[#EFEAE2] sm:rounded-2xl overflow-hidden shadow-lg border border-black/10">
        {/* WhatsApp Top Bar */}
        <header className="px-4 py-3 bg-[#075E54] text-white flex items-center justify-between gap-2 shrink-0 z-10">
          <div className="flex items-center gap-3 min-w-0">
            {isPreviewMode && onExitPreview && (
              <button
                type="button"
                onClick={onExitPreview}
                className="h-9 px-2.5 -ml-1 rounded-lg hover:bg-white/10 transition-colors inline-flex items-center gap-1.5 text-xs font-medium text-emerald-50 shrink-0"
              >
                <ArrowLeft className="w-4 h-4" />
                Dashboard
              </button>
            )}
            <div className="w-10 h-10 rounded-full bg-emerald-100 text-[#075E54] font-bold text-base flex items-center justify-center shrink-0">
              {avatarLetter}
            </div>
            <div className="min-w-0">
              <h1 className="text-sm sm:text-base font-semibold truncate leading-tight">
                {headerTitle}
              </h1>
              <p className="text-[11px] text-emerald-100/90 truncate">
                {showChatReady
                  ? [salutationName || '', 'Online'].filter(Boolean).join(' · ')
                  : authUser?.email
                    ? authUser.email
                    : 'Sign in required'}
              </p>
            </div>
          </div>

          {authUser && (
            <div className="flex items-center gap-1 shrink-0">
              {showChatReady && (
                <button
                  type="button"
                  onClick={handleReset}
                  title="New Chat"
                  className="h-9 px-2.5 sm:px-3 rounded-lg hover:bg-white/10 transition-colors inline-flex items-center gap-1.5 text-xs font-medium text-emerald-50 shrink-0"
                >
                  <RotateCcw className="w-3.5 h-3.5" />
                  <span className="hidden sm:inline">New Chat</span>
                </button>
              )}
              <button
                type="button"
                onClick={handleSignOut}
                title={`Signed in as ${authUser.email} — Sign Out`}
                className="h-9 px-2.5 rounded-lg hover:bg-white/10 transition-colors inline-flex items-center gap-1.5 text-xs font-medium text-emerald-50 shrink-0"
              >
                <LogOut className="w-3.5 h-3.5" />
                <span className="hidden sm:inline">Sign Out</span>
              </button>
            </div>
          )}
        </header>

        {/* Body Content: Gate / Loading / Blocked / Chat */}
        {!authReady || (authUser && accessStatus === 'pending') ? (
          <div
            className="flex-1 flex flex-col items-center justify-center p-6 text-center"
            style={{
              backgroundImage:
                'radial-gradient(rgba(15, 23, 42, 0.07) 1px, transparent 1px)',
              backgroundSize: '20px 20px',
            }}
          >
            <div className="bg-white rounded-2xl shadow-sm border border-black/5 px-6 py-7 max-w-sm w-full space-y-3">
              <Loader2 className="w-7 h-7 text-[#075E54] animate-spin mx-auto" />
              <p className="text-sm font-semibold text-slate-900">
                অ্যাকাউন্ট যাচাই করা হচ্ছে...
              </p>
              <p className="text-xs text-slate-500">
                অনুগ্রহ করে কিছুক্ষণ অপেক্ষা করুন।
              </p>
            </div>
          </div>
        ) : !authUser ? (
          <div
            className="flex-1 flex flex-col items-center justify-center p-5 sm:p-8"
            style={{
              backgroundImage:
                'radial-gradient(rgba(15, 23, 42, 0.07) 1px, transparent 1px)',
              backgroundSize: '20px 20px',
            }}
          >
            <div className="bg-white rounded-2xl shadow-md border border-black/5 p-6 sm:p-8 max-w-md w-full space-y-5 text-center">
              <div className="w-14 h-14 rounded-full bg-emerald-50 text-[#075E54] font-bold text-2xl flex items-center justify-center mx-auto border border-emerald-200">
                {avatarLetter}
              </div>

              <div className="space-y-2">
                <p className="text-xs font-medium text-[#075E54]">
                  আসসালামু আলাইকুম! {getTimeGreetingBn()}।
                </p>
                <h2 className="text-lg font-bold text-slate-900">
                  {defaultBotBrand}-এ স্বাগতম
                </h2>
                <p className="text-sm text-slate-600 leading-relaxed">
                  চ্যাটবট ব্যবহার করতে অনুগ্রহ করে প্রথমবার আপনার{' '}
                  <strong className="font-semibold text-slate-800">
                    Google অ্যাকাউন্ট
                  </strong>{' '}
                  দিয়ে Sign In করুন। একবার Sign In করলে পরবর্তীতে স্বয়ংক্রিয়ভাবে প্রবেশ করতে পারবেন।
                </p>
              </div>

              {authError && (
                <div className="p-3 rounded-lg bg-rose-50 border border-rose-200 text-xs text-rose-700 text-left">
                  {authError}
                </div>
              )}

              <button
                type="button"
                disabled={signingIn}
                onClick={handleGoogleSignIn}
                className="w-full h-11 px-4 rounded-xl bg-[#075E54] hover:bg-[#064E46] text-white font-semibold text-sm transition-colors inline-flex items-center justify-center gap-2.5 shadow-sm disabled:opacity-60"
              >
                {signingIn ? (
                  <>
                    <Loader2 className="w-4 h-4 animate-spin" />
                    <span>Signing in...</span>
                  </>
                ) : (
                  <>
                    <svg className="w-4 h-4 bg-white rounded-full p-0.5" viewBox="0 0 24 24">
                      <path
                        fill="#4285F4"
                        d="M22.56 12.25c0-.78-.07-1.53-.2-2.25H12v4.26h5.92c-.26 1.37-1.04 2.53-2.21 3.31v2.77h3.57c2.08-1.92 3.28-4.74 3.28-8.09z"
                      />
                      <path
                        fill="#34A853"
                        d="M12 23c2.97 0 5.46-.98 7.28-2.66l-3.57-2.77c-.98.66-2.23 1.06-3.71 1.06-2.86 0-5.29-1.93-6.16-4.53H2.18v2.84C3.99 20.53 7.7 23 12 23z"
                      />
                      <path
                        fill="#FBBC05"
                        d="M5.84 14.09c-.22-.66-.35-1.36-.35-2.09s.13-1.43.35-2.09V7.07H2.18C1.43 8.55 1 10.22 1 12s.43 3.45 1.18 4.93l2.85-2.22.81-.62z"
                      />
                      <path
                        fill="#EA4335"
                        d="M12 5.38c1.62 0 3.06.56 4.21 1.64l3.15-3.15C17.45 2.09 14.97 1 12 1 7.7 1 3.99 3.47 2.18 7.07l3.66 2.84c.87-2.6 3.3-4.53 6.16-4.53z"
                      />
                    </svg>
                    <span>Continue with Google</span>
                  </>
                )}
              </button>
            </div>
          </div>
        ) : accessStatus === 'blocked' ? (
          <div
            className="flex-1 flex flex-col items-center justify-center p-5 sm:p-8"
            style={{
              backgroundImage:
                'radial-gradient(rgba(15, 23, 42, 0.07) 1px, transparent 1px)',
              backgroundSize: '20px 20px',
            }}
          >
            <div className="bg-white rounded-2xl shadow-md border border-rose-200 p-6 sm:p-8 max-w-md w-full space-y-4 text-center">
              <div className="w-12 h-12 rounded-full bg-rose-50 text-rose-600 flex items-center justify-center mx-auto border border-rose-200">
                <ShieldAlert className="w-6 h-6" />
              </div>
              <div className="space-y-2">
                <h2 className="text-base font-bold text-slate-900">
                  প্রবেশাধিকার বন্ধ রয়েছে (Access Blocked)
                </h2>
                <p className="text-xs font-mono text-slate-500 bg-slate-100 rounded-md py-1 px-2.5 inline-block">
                  {authUser.email}
                </p>
                <p className="text-sm text-slate-700 leading-relaxed pt-1">
                  {blockedReason}
                </p>
              </div>
              <button
                type="button"
                onClick={handleSignOut}
                className="w-full h-10 px-4 rounded-xl bg-slate-900 hover:bg-slate-800 text-white text-xs font-semibold transition-colors inline-flex items-center justify-center gap-2"
              >
                <LogOut className="w-3.5 h-3.5" />
                অন্য Google অ্যাকাউন্ট দিয়ে চেষ্টা করুন
              </button>
            </div>
          </div>
        ) : (
          <>
            {/* Chat Messages Area */}
            <div
              className="flex-1 min-h-0 px-4 sm:px-6 py-4 overflow-y-auto overscroll-contain space-y-3"
              style={{
                backgroundImage:
                  'radial-gradient(rgba(15, 23, 42, 0.07) 1px, transparent 1px)',
                backgroundSize: '20px 20px',
              }}
            >
              <div className="flex justify-center pb-1">
                <span className="text-[11px] font-medium text-slate-600 bg-white/85 px-2.5 py-0.5 rounded-md shadow-xs">
                  Today
                </span>
              </div>

              {messages.map((msg) => {
                const isUser = msg.role === 'user';
                const hasCards = Boolean(msg.cards && msg.cards.length > 0);
                const hasImages = Boolean(msg.images && msg.images.length > 0);
                const hasRichMedia = hasCards || hasImages;
                return (
                  <div
                    key={msg.id}
                    className={`flex ${isUser ? 'justify-end' : 'justify-start'}`}
                  >
                    <div
                      className={`${
                        hasRichMedia
                          ? 'w-full max-w-[94%] sm:max-w-[88%]'
                          : 'max-w-[85%] sm:max-w-[78%]'
                      } rounded-xl px-3.5 py-2.5 text-[14px] leading-relaxed shadow-xs ${
                        isUser
                          ? 'bg-[#D9FDD3] text-slate-900 rounded-tr-none'
                          : msg.error
                            ? 'bg-rose-50 border border-rose-200 text-rose-900 rounded-tl-none'
                            : 'bg-white text-slate-800 rounded-tl-none'
                      }`}
                    >
                      {msg.text && (
                        <div className="break-words">
                          {renderWhatsAppFormattedText(msg.text)}
                        </div>
                      )}
                      {hasCards && msg.cards && (
                        <div className={msg.text ? 'mt-2.5' : ''}>
                          <SheetLookupCards
                            matches={msg.cards}
                            variant="chat"
                            authUser={authUser}
                            sheetId={sheetIdParam || undefined}
                            gid={gidParam || undefined}
                          />
                        </div>
                      )}
                      {hasImages && msg.images && (
                        <div className={msg.text || hasCards ? 'mt-2.5' : ''}>
                          <ChatImageGallery images={msg.images} />
                        </div>
                      )}
                      <div className="mt-1.5 flex items-center justify-end gap-1.5 text-[11px] text-slate-500 tabular-nums select-none">
                        <time dateTime={msg.isoTimestamp}>{msg.timestamp}</time>
                        {isUser && (
                          <CheckCheck className="w-3.5 h-3.5 text-sky-600" />
                        )}
                      </div>
                    </div>
                  </div>
                );
              })}

              {isSending && (
                <div className="flex justify-start">
                  <div className="bg-white text-slate-500 text-xs px-4 py-2.5 rounded-xl rounded-tl-none shadow-xs">
                    typing...
                  </div>
                </div>
              )}
              <div ref={scrollEndRef} />
            </div>

            {/* Floating Command Dock Composer with Voice & Scan */}
            <ChatComposer
              value={input}
              onChange={setInput}
              onSubmit={(msg) => void sendMessage(msg)}
              onOpenScanner={() => setScannerOpen(true)}
              placeholder="Ask in Bangla, Banglish, or English..."
              disabled={isSending}
              safeAreaBottom
              surfaceClassName="bg-[#EFEAE2]/90 backdrop-blur-sm"
              onTextareaFocus={() => {
                setTimeout(() => {
                  scrollEndRef.current?.scrollIntoView({ behavior: 'smooth' });
                }, 150);
              }}
            />
          </>
        )}
      </div>

      <QrBarcodeScanModal
        isOpen={scannerOpen}
        onClose={() => setScannerOpen(false)}
        authUser={authUser}
        sheetId={sheetIdParam || undefined}
        gid={gidParam || undefined}
        onSendMessage={(msg) => {
          void sendMessage(msg);
        }}
      />
    </div>
  );
};
