import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Mic, MicOff, ScanBarcode, Send, Square, X } from 'lucide-react';

type VoiceLang = 'bn' | 'en';

interface SpeechRecognitionAlternativeLike {
  transcript: string;
}

interface SpeechRecognitionResultLike {
  isFinal: boolean;
  length: number;
  [index: number]: SpeechRecognitionAlternativeLike;
}

interface SpeechRecognitionEventLike {
  resultIndex: number;
  results: {
    length: number;
    [index: number]: SpeechRecognitionResultLike;
  };
}

interface SpeechRecognitionErrorEventLike {
  error: string;
}

interface SpeechRecognitionLike {
  lang: string;
  continuous: boolean;
  interimResults: boolean;
  onresult: ((ev: SpeechRecognitionEventLike) => void) | null;
  onerror: ((ev: SpeechRecognitionErrorEventLike) => void) | null;
  onend: (() => void) | null;
  start: () => void;
  stop: () => void;
  abort: () => void;
}

interface ChatComposerProps {
  value: string;
  onChange: (next: string) => void;
  onSubmit: (text: string) => void;
  onOpenScanner: () => void;
  placeholder: string;
  disabled?: boolean;
  safeAreaBottom?: boolean;
  surfaceClassName?: string;
  onTextareaFocus?: () => void;
}

const VOICE_LANG_STORAGE_KEY = 'sheetbot_voice_lang';

function getSpeechRecognitionCtor(): (new () => SpeechRecognitionLike) | null {
  if (typeof window === 'undefined') return null;
  const w = window as unknown as {
    SpeechRecognition?: new () => SpeechRecognitionLike;
    webkitSpeechRecognition?: new () => SpeechRecognitionLike;
  };
  return w.SpeechRecognition || w.webkitSpeechRecognition || null;
}

function formatDuration(sec: number): string {
  const m = Math.floor(sec / 60);
  const s = sec % 60;
  return `${m}:${String(s).padStart(2, '0')}`;
}

export const ChatComposer: React.FC<ChatComposerProps> = ({
  value,
  onChange,
  onSubmit,
  onOpenScanner,
  placeholder,
  disabled = false,
  safeAreaBottom = false,
  surfaceClassName = 'bg-[#F0F2F5]',
  onTextareaFocus,
}) => {
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const recognitionRef = useRef<SpeechRecognitionLike | null>(null);
  const baseTextRef = useRef('');
  const finalTranscriptRef = useRef('');
  const timerRef = useRef<number | null>(null);
  const errorTimerRef = useRef<number | null>(null);
  const manualStopRef = useRef(false);

  const [voiceLang, setVoiceLang] = useState<VoiceLang>(() => {
    try {
      const saved = window.localStorage.getItem(VOICE_LANG_STORAGE_KEY);
      return saved === 'en' ? 'en' : 'bn';
    } catch {
      return 'bn';
    }
  });
  const [isListening, setIsListening] = useState(false);
  const [isFocused, setIsFocused] = useState(false);
  const [elapsedSec, setElapsedSec] = useState(0);
  const [voiceError, setVoiceError] = useState<string | null>(null);

  const clearVoiceErrorLater = useCallback(() => {
    if (errorTimerRef.current) {
      window.clearTimeout(errorTimerRef.current);
    }
    errorTimerRef.current = window.setTimeout(() => {
      setVoiceError(null);
    }, 4500);
  }, []);

  const showVoiceError = useCallback(
    (msg: string) => {
      setVoiceError(msg);
      clearVoiceErrorLater();
    },
    [clearVoiceErrorLater],
  );

  const stopTimer = useCallback(() => {
    if (timerRef.current) {
      window.clearInterval(timerRef.current);
      timerRef.current = null;
    }
  }, []);

  const stopVoice = useCallback(() => {
    manualStopRef.current = true;
    stopTimer();
    const rec = recognitionRef.current;
    recognitionRef.current = null;
    if (rec) {
      try {
        rec.onresult = null;
        rec.onerror = null;
        rec.onend = null;
        rec.stop();
      } catch {
        // Ignore stop errors if already ended.
      }
    }
    setIsListening(false);
    setElapsedSec(0);
  }, [stopTimer]);

  useEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${Math.min(el.scrollHeight, 160)}px`;
  }, [value]);

  useEffect(() => {
    return () => {
      stopTimer();
      if (errorTimerRef.current) {
        window.clearTimeout(errorTimerRef.current);
      }
      const rec = recognitionRef.current;
      if (rec) {
        try {
          rec.abort();
        } catch {
          // Ignore unmount abort errors.
        }
      }
    };
  }, [stopTimer]);

  const startVoiceWithLang = useCallback(
    (targetLang: VoiceLang) => {
      const Ctor = getSpeechRecognitionCtor();
      if (!Ctor) {
        showVoiceError(
          'এই ব্রাউজারে ভয়েস টাইপিং সাপোর্ট করে না। অনুগ্রহ করে Google Chrome বা Edge ব্যবহার করুন।',
        );
        return;
      }

      stopVoice();
      setVoiceError(null);
      manualStopRef.current = false;

      baseTextRef.current = value.trim();
      finalTranscriptRef.current = '';

      let rec: SpeechRecognitionLike;
      try {
        rec = new Ctor();
      } catch {
        showVoiceError('মাইক্রোফোন চালু করা যায়নি। আবার চেষ্টা করুন।');
        return;
      }

      rec.lang = targetLang === 'bn' ? 'bn-BD' : 'en-US';
      rec.continuous = true;
      rec.interimResults = true;

      rec.onresult = (event: SpeechRecognitionEventLike) => {
        let interim = '';
        let newlyFinal = '';
        for (let i = event.resultIndex; i < event.results.length; i++) {
          const result = event.results[i];
          const text = result?.[0]?.transcript || '';
          if (result?.isFinal) {
            newlyFinal += text;
          } else {
            interim += text;
          }
        }
        if (newlyFinal) {
          finalTranscriptRef.current = `${finalTranscriptRef.current} ${newlyFinal}`
            .replace(/\s+/g, ' ')
            .trim();
        }
        const spoken = `${finalTranscriptRef.current} ${interim}`
          .replace(/\s+/g, ' ')
          .trim();
        const combined = baseTextRef.current
          ? spoken
            ? `${baseTextRef.current} ${spoken}`
            : baseTextRef.current
          : spoken;
        onChange(combined);
      };

      rec.onerror = (event: SpeechRecognitionErrorEventLike) => {
        if (manualStopRef.current) return;
        const code = event?.error || '';
        if (code === 'not-allowed' || code === 'service-not-allowed') {
          showVoiceError(
            'মাইক্রোফোনের অনুমতি দেওয়া হয়নি। ব্রাউজার সেটিংস থেকে Mic Allow করুন।',
          );
          stopVoice();
        } else if (code === 'audio-capture') {
          showVoiceError('কোনো মাইক্রোফোন পাওয়া যায়নি। ডিভাইসটি চেক করুন।');
          stopVoice();
        } else if (code === 'no-speech') {
          showVoiceError('কোনো কথা শোনা যায়নি। আবার Mic চেপে বলুন।');
        } else if (code === 'network') {
          showVoiceError('নেটওয়ার্ক সমস্যার কারণে ভয়েস শনাক্ত করা যায়নি।');
          stopVoice();
        }
      };

      rec.onend = () => {
        if (!manualStopRef.current) {
          stopTimer();
          recognitionRef.current = null;
          setIsListening(false);
          setElapsedSec(0);
          textareaRef.current?.focus();
        }
      };

      recognitionRef.current = rec;
      try {
        rec.start();
        setIsListening(true);
        setElapsedSec(0);
        timerRef.current = window.setInterval(() => {
          setElapsedSec((prev) => prev + 1);
        }, 1000);
      } catch {
        recognitionRef.current = null;
        showVoiceError('মাইক্রোফোন চালু করা যায়নি। একটু পর আবার চেষ্টা করুন।');
      }
    },
    [onChange, showVoiceError, stopTimer, stopVoice, value],
  );

  const handleToggleVoice = () => {
    if (disabled) return;
    if (isListening) {
      stopVoice();
      textareaRef.current?.focus();
      return;
    }
    startVoiceWithLang(voiceLang);
  };

  const handleSwitchVoiceLang = (next: VoiceLang) => {
    setVoiceLang(next);
    try {
      window.localStorage.setItem(VOICE_LANG_STORAGE_KEY, next);
    } catch {
      // Ignore storage failures.
    }
    if (isListening) {
      startVoiceWithLang(next);
    }
  };

  const handleSend = () => {
    const trimmed = value.trim();
    if (!trimmed || disabled) return;
    if (isListening) stopVoice();
    onSubmit(value);
  };

  const handleOpenScanner = () => {
    if (isListening) stopVoice();
    onOpenScanner();
  };

  const handleClear = () => {
    if (isListening) stopVoice();
    onChange('');
    textareaRef.current?.focus();
  };

  const hasText = value.trim().length > 0;
  const showSendButton = hasText || isFocused || isListening;
  const speechSupported = Boolean(getSpeechRecognitionCtor());

  return (
    <div
      style={
        safeAreaBottom
          ? { paddingBottom: 'max(0.75rem, env(safe-area-inset-bottom))' }
          : undefined
      }
      className={`px-3 sm:px-4 pt-2.5 pb-3 border-t border-black/[0.06] shrink-0 z-10 ${surfaceClassName}`}
    >
      {voiceError && (
        <div className="mb-2 px-3 py-2 rounded-xl bg-rose-50 text-rose-700 ring-1 ring-rose-200/80 text-xs flex items-center justify-between gap-2">
          <span className="leading-snug">{voiceError}</span>
          <button
            type="button"
            onClick={() => setVoiceError(null)}
            aria-label="Dismiss voice notice"
            className="p-0.5 text-rose-500 hover:text-rose-800 shrink-0"
          >
            <X className="w-3.5 h-3.5" />
          </button>
        </div>
      )}

      <form
        onSubmit={(e) => {
          e.preventDefault();
          handleSend();
        }}
        className={`rounded-[22px] bg-white transition-all duration-150 ${
          isListening
            ? 'ring-2 ring-rose-500/45 shadow-[0_10px_28px_-10px_rgba(225,29,72,0.28)]'
            : 'ring-1 ring-slate-200/90 shadow-[0_6px_22px_-10px_rgba(7,94,84,0.24)] focus-within:ring-2 focus-within:ring-[#075E54]/30 focus-within:shadow-[0_10px_28px_-10px_rgba(7,94,84,0.32)]'
        }`}
      >
        {isListening && (
          <div className="px-3.5 py-2 border-b border-rose-100/90 bg-rose-50/60 rounded-t-[22px] flex items-center justify-between gap-2">
            <div className="flex items-center gap-2.5 min-w-0">
              <div
                className="flex items-center gap-[3px] h-4 shrink-0"
                aria-hidden="true"
              >
                <span className="w-[3px] h-full rounded-full bg-rose-500 voice-wave-bar [animation-delay:0ms]" />
                <span className="w-[3px] h-full rounded-full bg-rose-500 voice-wave-bar [animation-delay:160ms]" />
                <span className="w-[3px] h-full rounded-full bg-rose-500 voice-wave-bar [animation-delay:320ms]" />
                <span className="w-[3px] h-full rounded-full bg-rose-500 voice-wave-bar [animation-delay:120ms]" />
              </div>
              <span className="text-xs font-medium text-rose-700 truncate">
                {voiceLang === 'bn' ? 'শুনছি, বলুন...' : 'Listening, speak now...'}
              </span>
              <span className="text-xs font-mono tabular-nums text-rose-500 shrink-0">
                {formatDuration(elapsedSec)}
              </span>
            </div>
            <button
              type="button"
              onClick={stopVoice}
              className="h-7 px-2.5 rounded-lg bg-rose-600 hover:bg-rose-700 text-white text-[11px] font-semibold inline-flex items-center gap-1 transition-colors shrink-0"
            >
              <Square className="w-2.5 h-2.5 fill-current" />
              Stop
            </button>
          </div>
        )}

        <textarea
          ref={textareaRef}
          rows={1}
          value={value}
          onChange={(e) => onChange(e.target.value)}
          onKeyDown={(e) => {
            if (
              e.key === 'Enter' &&
              !e.shiftKey &&
              !e.nativeEvent.isComposing &&
              window.innerWidth >= 640
            ) {
              e.preventDefault();
              handleSend();
            }
          }}
          onFocus={() => {
            setIsFocused(true);
            onTextareaFocus?.();
          }}
          onBlur={() => setIsFocused(false)}
          placeholder={placeholder}
          disabled={disabled}
          className="w-full min-h-[44px] max-h-[160px] px-4 pt-3 pb-1.5 text-base sm:text-sm leading-relaxed text-slate-900 placeholder:text-slate-400 bg-transparent resize-none overflow-y-auto focus:outline-none disabled:opacity-60"
        />

        <div className="px-2.5 pb-2 pt-1 grid grid-cols-[1fr_auto_1fr] items-center gap-2">
          <div className="flex items-center justify-self-start min-w-0">
            {speechSupported && (
              <div
                className="inline-flex items-center p-0.5 rounded-lg bg-slate-100 shrink-0"
                role="group"
                aria-label="Voice language"
              >
                <button
                  type="button"
                  onClick={() => handleSwitchVoiceLang('bn')}
                  className={`h-7 px-2 rounded-md text-[11px] font-semibold transition-colors whitespace-nowrap ${
                    voiceLang === 'bn'
                      ? 'bg-white text-[#075E54] shadow-xs'
                      : 'text-slate-500 hover:text-slate-800'
                  }`}
                >
                  বাংলা
                </button>
                <button
                  type="button"
                  onClick={() => handleSwitchVoiceLang('en')}
                  className={`h-7 px-2 rounded-md text-[11px] font-semibold transition-colors whitespace-nowrap ${
                    voiceLang === 'en'
                      ? 'bg-white text-[#075E54] shadow-xs'
                      : 'text-slate-500 hover:text-slate-800'
                  }`}
                >
                  EN
                </button>
              </div>
            )}
          </div>

          <button
            type="button"
            disabled={disabled}
            onClick={handleToggleVoice}
            title={
              speechSupported
                ? isListening
                  ? 'Stop voice input'
                  : `Voice typing (${voiceLang === 'bn' ? 'Bangla' : 'English'})`
                : 'Voice typing unavailable in this browser'
            }
            aria-label={isListening ? 'Stop voice typing' : 'Start voice typing'}
            className={`justify-self-center h-10 min-w-[40px] px-3 rounded-[14px] transition-all duration-150 inline-flex items-center justify-center gap-1.5 text-xs font-semibold shrink-0 active:scale-95 disabled:opacity-50 ${
              isListening
                ? 'bg-rose-600 text-white shadow-[0_4px_12px_-4px_rgba(225,29,72,0.55)] hover:bg-rose-700'
                : speechSupported
                  ? 'bg-emerald-50 text-[#075E54] hover:bg-emerald-100/90 ring-1 ring-emerald-200/80'
                  : 'bg-slate-100 text-slate-400 hover:bg-slate-200/70'
            }`}
          >
            {speechSupported ? (
              <Mic className="w-4 h-4" />
            ) : (
              <MicOff className="w-4 h-4" />
            )}
            <span className="whitespace-nowrap">
              {isListening ? 'Listening' : 'Voice'}
            </span>
          </button>

          <div className="flex items-center justify-self-end gap-1.5 shrink-0">
            {value.trim().length > 15 && !disabled && (
              <button
                type="button"
                onClick={handleClear}
                title="Clear message"
                aria-label="Clear message"
                className="h-9 w-9 rounded-xl text-slate-400 hover:text-slate-700 hover:bg-slate-100 transition-colors inline-flex items-center justify-center"
              >
                <X className="w-4 h-4" />
              </button>
            )}

            {showSendButton ? (
              <button
                key="send-btn"
                type="submit"
                disabled={disabled || !hasText}
                aria-label="Send message"
                title="Send message"
                className={`h-10 min-w-[40px] px-3.5 rounded-[14px] text-white text-xs font-semibold inline-flex items-center justify-center gap-1.5 transition-all duration-150 shrink-0 active:scale-95 ${
                  hasText && !disabled
                    ? 'bg-gradient-to-br from-[#0B806F] to-[#075E54] hover:brightness-110 shadow-[0_4px_12px_-4px_rgba(7,94,84,0.55)]'
                    : 'bg-slate-200 text-slate-400 cursor-not-allowed'
                }`}
              >
                <Send className="w-4 h-4" />
                <span className="hidden sm:inline whitespace-nowrap">Send</span>
              </button>
            ) : (
              <button
                key="scan-btn"
                type="button"
                disabled={disabled}
                onClick={handleOpenScanner}
                title="Scan QR Code or Barcode"
                aria-label="Scan QR Code or Barcode"
                className="h-10 min-w-[40px] px-3.5 rounded-[14px] bg-gradient-to-br from-[#0B806F] to-[#075E54] hover:brightness-110 text-white text-xs font-semibold inline-flex items-center justify-center gap-1.5 shadow-[0_4px_12px_-4px_rgba(7,94,84,0.55)] transition-all duration-150 shrink-0 active:scale-95 disabled:opacity-50"
              >
                <ScanBarcode className="w-4 h-4" />
                <span className="hidden sm:inline whitespace-nowrap">Scan</span>
              </button>
            )}
          </div>
        </div>
      </form>
    </div>
  );
};
