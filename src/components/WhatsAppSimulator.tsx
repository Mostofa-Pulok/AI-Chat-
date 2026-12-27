import React, { useEffect, useMemo, useRef, useState } from 'react';
import type { User } from 'firebase/auth';
import {
  RotateCcw,
  MessageSquare,
  ExternalLink,
  CheckCheck,
  LogIn,
} from 'lucide-react';
import {
  fetchCashFlowEntries,
  saveCashFlowEntries,
} from '../lib/firebaseDb';
import {
  buildWelcomeMessage,
  extractVisitorSalutation,
} from '../lib/greeting';
import { renderWhatsAppFormattedText } from '../lib/whatsappFormat';
import { ChatComposer } from './ChatComposer';
import { ChatImageGallery } from './ChatImageGallery';
import { QrBarcodeScanModal } from './QrBarcodeScanModal';
import { SheetLookupCards } from './SheetLookupCards';
import type {
  BotConfig,
  CashFlowEntry,
  ChatImageItem,
  ChatTurn,
  LookupMatchItem,
  UiLanguage,
} from '../types';
import { t } from '../lib/i18n';

interface WhatsAppSimulatorProps {
  lang: UiLanguage;
  botConfig: BotConfig;
  sheetTitle: string;
  user: User | null;
  onSignInRequest: () => Promise<void>;
  staffDirectory?: Record<string, string>;
  staffLocationDirectory?: Record<string, string>;
}

function nowTimeLabel(): string {
  return new Date().toLocaleTimeString([], {
    hour: 'numeric',
    minute: '2-digit',
  });
}

export const WhatsAppSimulator: React.FC<WhatsAppSimulatorProps> = ({
  lang,
  botConfig,
  user,
  onSignInRequest,
  staffDirectory,
  staffLocationDirectory,
}) => {
  const copy = t(lang);
  const salutationName = useMemo(
    () =>
      extractVisitorSalutation({
        email: user?.email,
        displayName: user?.displayName,
        staffDirectory,
      }),
    [user?.email, user?.displayName, staffDirectory],
  );
  const userLocation = useMemo(() => {
    const email = user?.email?.trim().toLowerCase() || '';
    return (email && staffLocationDirectory?.[email]) || '';
  }, [user?.email, staffLocationDirectory]);
  const displayBotName = userLocation || botConfig.botName;

  const [messages, setMessages] = useState<ChatTurn[]>(() => [
    {
      id: 'welcome-1',
      role: 'bot',
      text: buildWelcomeMessage({
        botName: displayBotName,
        lang,
        salutationName,
      }),
      timestamp: nowTimeLabel(),
      isoTimestamp: new Date().toISOString(),
    },
  ]);
  const [input, setInput] = useState('');
  const [isSending, setIsSending] = useState(false);
  const [signingIn, setSigningIn] = useState(false);
  const [scannerOpen, setScannerOpen] = useState(false);
  const scrollEndRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    setMessages((prev) => {
      if (prev.length === 1 && prev[0].id.startsWith('welcome-')) {
        const nextWelcome = buildWelcomeMessage({
          botName: displayBotName,
          lang,
          salutationName,
        });
        if (prev[0].text === nextWelcome) return prev;
        return [{ ...prev[0], text: nextWelcome }];
      }
      return prev;
    });
  }, [displayBotName, lang, salutationName]);

  useEffect(() => {
    scrollEndRef.current?.scrollIntoView({ behavior: 'smooth' });
  }, [messages, isSending]);

  const sendMessage = async (textToSend: string) => {
    const trimmed = textToSend.trim();
    if (!trimmed || isSending) return;

    if (!user) {
      setMessages((prev) => [
        ...prev,
        {
          id: `err-${Date.now()}`,
          role: 'bot',
          text:
            lang === 'bn'
              ? 'লাইভ রিপ্লাই টেস্ট করতে অনুগ্রহ করে নিচের "Sign in with Google" বাটনে ক্লিক করুন।'
              : 'Please click "Sign in with Google" below before testing live replies.',
          timestamp: nowTimeLabel(),
          isoTimestamp: new Date().toISOString(),
          error: true,
        },
      ]);
      return;
    }

    const userTurn: ChatTurn = {
      id: `u-${Date.now()}`,
      role: 'user',
      text: trimmed,
      timestamp: nowTimeLabel(),
      isoTimestamp: new Date().toISOString(),
    };

    const nextHistory = [...messages, userTurn];
    setMessages(nextHistory);
    setInput('');
    setIsSending(true);

    try {
      const idToken = await user.getIdToken();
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

      if (!lastResOk || !data) {
        const baseErr = data?.error || 'Could not reach chatbot endpoint.';
        const errCode = data?.code || (lastStatus ? `HTTP ${lastStatus}` : 'ERROR');
        const withCode = /\([^)]+\)\s*$/.test(baseErr)
          ? baseErr
          : `${baseErr} (${errCode})`;
        throw new Error(withCode);
      }

      if (
        Array.isArray(data.cashflowEntries) &&
        data.cashflowEntries.length > 0 &&
        user
      ) {
        void saveCashFlowEntries(user, data.cashflowEntries).catch(() => {});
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
          text: err?.message || 'Unable to generate reply.',
          timestamp: nowTimeLabel(),
          isoTimestamp: new Date().toISOString(),
          error: true,
        },
      ]);
    } finally {
      setIsSending(false);
    }
  };

  const handleResetChat = () => {
    setMessages([
      {
        id: `welcome-${Date.now()}`,
        role: 'bot',
        text: buildWelcomeMessage({
          botName: displayBotName,
          lang,
          salutationName,
        }),
        timestamp: nowTimeLabel(),
        isoTimestamp: new Date().toISOString(),
      },
    ]);
  };

  return (
    <section
      id="whatsapp-test"
      className="flex flex-col bg-white border border-slate-200 rounded-xl overflow-hidden h-[72dvh] min-h-[440px] max-h-[620px] lg:h-full lg:min-h-[580px] lg:max-h-none"
    >
      {/* WhatsApp Style Header */}
      <div className="px-4 py-3.5 bg-[#075E54] text-white flex items-center justify-between gap-3 shrink-0">
        <div className="flex items-center gap-3 min-w-0">
          <div className="w-9 h-9 rounded-full bg-white/15 flex items-center justify-center shrink-0">
            <MessageSquare className="w-4 h-4 text-white" />
          </div>
          <div className="min-w-0">
            <h2 className="text-sm font-semibold truncate">
              {displayBotName}
            </h2>
            <p className="text-[11px] text-emerald-100/90 truncate">
              {copy.simHeaderRole}
            </p>
          </div>
        </div>
        <div className="flex items-center gap-1 shrink-0">
          <a
            href="/chat"
            target="_blank"
            rel="noopener noreferrer"
            title="Open Chat Link"
            className="h-8 px-2.5 text-xs font-medium text-emerald-50 hover:bg-white/10 rounded-md transition-colors inline-flex items-center gap-1.5 whitespace-nowrap"
          >
            <ExternalLink className="w-3.5 h-3.5" />
            <span className="hidden sm:inline">Link</span>
          </a>
          <button
            type="button"
            onClick={handleResetChat}
            className="h-8 px-2.5 text-xs font-medium text-emerald-50 hover:bg-white/10 rounded-md transition-colors inline-flex items-center gap-1.5 whitespace-nowrap"
          >
            <RotateCcw className="w-3.5 h-3.5" />
            {copy.simClear}
          </button>
        </div>
      </div>

      {/* Chat Viewport */}
      <div
        className="flex-1 min-h-0 px-4 py-4 overflow-y-auto overscroll-contain space-y-3 bg-[#EFEAE2]"
        style={{
          backgroundImage:
            'radial-gradient(rgba(15, 23, 42, 0.06) 1px, transparent 1px)',
          backgroundSize: '18px 18px',
        }}
      >
        <div className="flex justify-center pb-1">
          <span className="text-[11px] font-medium text-slate-600 bg-white/85 px-2.5 py-0.5 rounded-md shadow-xs">
            {lang === 'bn' ? 'আজ' : 'Today'}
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
                  hasRichMedia ? 'w-full max-w-[94%]' : 'max-w-[85%]'
                } rounded-lg px-3.5 py-2.5 text-[13.5px] leading-relaxed shadow-xs ${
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
                    <SheetLookupCards matches={msg.cards} variant="chat" />
                  </div>
                )}
                {hasImages && msg.images && (
                  <div className={msg.text || hasCards ? 'mt-2.5' : ''}>
                    <ChatImageGallery images={msg.images} />
                  </div>
                )}
                <div className="mt-1.5 flex items-center justify-end gap-1.5 text-[11px] text-slate-500 tabular-nums select-none">
                  {msg.latencyMs !== undefined && (
                    <>
                      <span>{(msg.latencyMs / 1000).toFixed(2)}s</span>
                      <span aria-hidden="true">·</span>
                    </>
                  )}
                  <time dateTime={msg.isoTimestamp}>{msg.timestamp}</time>
                  {isUser && (
                    <CheckCheck
                      aria-label="Read"
                      className="w-3.5 h-3.5 text-sky-600 shrink-0"
                    />
                  )}
                </div>
              </div>
            </div>
          );
        })}

        {isSending && (
          <div className="flex justify-start">
            <div className="bg-white text-slate-500 text-xs px-3.5 py-2.5 rounded-lg rounded-tl-none shadow-xs">
              Reading Google Sheet & typing reply...
            </div>
          </div>
        )}
        <div ref={scrollEndRef} />
      </div>

      {/* Sign-in Prompt if unauthenticated */}
      {!user ? (
        <div className="p-3 bg-[#F0F2F5] border-t border-slate-200 flex items-center justify-between gap-3 shrink-0">
          <p className="text-xs text-slate-700">
            {lang === 'bn'
              ? 'সিমুলেটরে টেস্ট করতে Google দিয়ে Sign in করুন।'
              : 'Sign in with Google to test live replies.'}
          </p>
          <button
            type="button"
            disabled={signingIn}
            onClick={async () => {
              setSigningIn(true);
              try {
                await onSignInRequest();
              } finally {
                setSigningIn(false);
              }
            }}
            className="h-9 px-3.5 bg-[#075E54] hover:bg-[#064E46] text-white text-xs font-semibold rounded-lg transition-colors inline-flex items-center gap-1.5 shrink-0 disabled:opacity-50"
          >
            <LogIn className="w-3.5 h-3.5" />
            {signingIn ? 'Signing in...' : 'Sign in'}
          </button>
        </div>
      ) : (
        <ChatComposer
          value={input}
          onChange={setInput}
          onSubmit={(msg) => void sendMessage(msg)}
          onOpenScanner={() => setScannerOpen(true)}
          placeholder={copy.simPlaceholder}
          disabled={isSending}
          surfaceClassName="bg-[#EFEAE2]/90 backdrop-blur-sm"
        />
      )}

      <QrBarcodeScanModal
        isOpen={scannerOpen}
        onClose={() => setScannerOpen(false)}
        authUser={user}
        onSendMessage={(msg) => {
          void sendMessage(msg);
        }}
      />
    </section>
  );
};
