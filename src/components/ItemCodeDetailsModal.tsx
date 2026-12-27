import React, { useCallback, useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import type { User } from 'firebase/auth';
import {
  AlertCircle,
  Check,
  Copy,
  Loader2,
  PackageSearch,
  RefreshCw,
  Share2,
  X,
} from 'lucide-react';
import type { LookupMatchItem } from '../types';

export interface SelectedItemCodeInfo {
  itemCode: string;
  description?: string;
}

interface ItemCodeDetailsModalProps {
  item: SelectedItemCodeInfo | null;
  authUser?: User | null;
  sheetId?: string;
  gid?: string;
  renderCards: (matches: LookupMatchItem[]) => React.ReactNode;
  buildShareUrl?: (scannedCode: string, matches: LookupMatchItem[]) => string;
  onClose: () => void;
}

export const ItemCodeDetailsModal: React.FC<ItemCodeDetailsModalProps> = ({
  item,
  authUser,
  sheetId,
  gid,
  renderCards,
  buildShareUrl,
  onClose,
}) => {
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [matches, setMatches] = useState<LookupMatchItem[]>([]);
  const [scannedCode, setScannedCode] = useState('');
  const [copied, setCopied] = useState(false);

  const fetchItemDetails = useCallback(
    async (forceRefresh = false) => {
      if (!item?.itemCode) return;
      if (!authUser) {
        setError('অনুগ্রহ করে আগে Google দিয়ে Sign In করুন।');
        return;
      }

      setLoading(true);
      setError('');
      setMatches([]);
      setScannedCode(item.itemCode);

      try {
        const idToken = await authUser.getIdToken();
        const resp = await fetch('/api/sheet/lookup-code', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${idToken}`,
          },
          body: JSON.stringify({
            code: item.itemCode,
            description: item.description || undefined,
            sheetId: sheetId || undefined,
            gid: gid || undefined,
            forceRefresh,
          }),
          signal: AbortSignal.timeout(20_000),
        });

        const payload = (await resp.json().catch(() => ({}))) as {
          scannedCode?: string;
          matches?: LookupMatchItem[];
          error?: string;
        };

        if (!resp.ok) {
          throw new Error(
            payload.error || 'আইটেমের বিস্তারিত তথ্য আনতে সমস্যা হয়েছে।',
          );
        }

        setScannedCode(payload.scannedCode || item.itemCode);
        setMatches(Array.isArray(payload.matches) ? payload.matches : []);
      } catch (err: any) {
        const isTimeout =
          err?.name === 'TimeoutError' || err?.name === 'AbortError';
        setError(
          isTimeout
            ? 'তথ্য আনতে বেশি সময় লাগছে। অনুগ্রহ করে আবার চেষ্টা করুন।'
            : err?.message || 'আইটেমের বিস্তারিত পাওয়া যায়নি।',
        );
      } finally {
        setLoading(false);
      }
    },
    [authUser, gid, item?.description, item?.itemCode, sheetId],
  );

  useEffect(() => {
    if (!item) return;
    setCopied(false);
    void fetchItemDetails(false);
  }, [fetchItemDetails, item]);

  useEffect(() => {
    if (!item) return;
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation();
        onClose();
      }
    };
    window.addEventListener('keydown', handleKeyDown, true);
    return () => window.removeEventListener('keydown', handleKeyDown, true);
  }, [item, onClose]);

  if (!item) return null;

  const displayCode = scannedCode || item.itemCode;
  const shareUrl =
    buildShareUrl && matches.length > 0
      ? buildShareUrl(displayCode, matches)
      : '';

  const handleCopy = async () => {
    try {
      await navigator.clipboard.writeText(displayCode);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1800);
    } catch {
      // Ignore clipboard failure
    }
  };

  const modalContent = (
    <div
      className="fixed inset-0 z-[80] bg-slate-950/75 backdrop-blur-xs flex items-end sm:items-center justify-center p-0 sm:p-4"
      role="dialog"
      aria-modal="true"
      aria-label={`Item details for ${displayCode}`}
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="w-full sm:max-w-lg max-h-[88dvh] bg-white rounded-t-2xl sm:rounded-2xl shadow-2xl border border-slate-200 flex flex-col overflow-hidden">
        {/* Header matching QR Scan Details modal */}
        <div className="px-4 py-3 bg-[#075E54] text-white flex items-center justify-between gap-3 shrink-0">
          <div className="flex items-center gap-2.5 min-w-0">
            <div className="w-9 h-9 rounded-xl bg-white/15 flex items-center justify-center shrink-0">
              <PackageSearch className="w-5 h-5 text-emerald-100" />
            </div>
            <div className="min-w-0">
              <h2 className="text-sm sm:text-base font-bold leading-tight truncate">
                Item Details
              </h2>
              <p className="text-[11px] text-emerald-100 truncate">
                {item.description || 'ডাটাবেজ থেকে স্টক ও দামের বিস্তারিত'}
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close item details popup"
            className="w-8 h-8 rounded-lg bg-white/10 hover:bg-white/20 text-white inline-flex items-center justify-center transition-colors shrink-0"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* Code banner */}
        <div className="px-4 py-2.5 bg-emerald-50 border-b border-emerald-200/80 flex items-center justify-between gap-2 shrink-0">
          <div className="min-w-0">
            <div className="text-[10px] font-bold uppercase tracking-wider text-emerald-800">
              Item Code
            </div>
            <div className="text-sm font-mono font-extrabold text-slate-900 break-all">
              {displayCode}
            </div>
          </div>
          <div className="flex items-center gap-1.5 shrink-0">
            <button
              type="button"
              onClick={() => void handleCopy()}
              className="h-8 px-2.5 rounded-lg bg-white hover:bg-emerald-100/70 border border-emerald-200 text-emerald-900 text-xs font-semibold inline-flex items-center gap-1 transition-colors"
            >
              {copied ? (
                <>
                  <Check className="w-3.5 h-3.5 text-emerald-700" />
                  <span>Copied</span>
                </>
              ) : (
                <>
                  <Copy className="w-3.5 h-3.5" />
                  <span>Copy</span>
                </>
              )}
            </button>
            <button
              type="button"
              onClick={() => void fetchItemDetails(true)}
              disabled={loading}
              title="Refresh from Database"
              aria-label="Refresh item details"
              className="w-8 h-8 rounded-lg bg-white hover:bg-emerald-100/70 border border-emerald-200 text-emerald-900 inline-flex items-center justify-center transition-colors disabled:opacity-50"
            >
              <RefreshCw
                className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`}
              />
            </button>
          </div>
        </div>

        {/* Body */}
        <div className="flex-1 overflow-y-auto p-3.5 sm:p-4 bg-white space-y-2.5">
          <div className="flex items-center justify-between gap-2">
            <span className="inline-flex items-center gap-1.5 text-xs font-bold text-slate-700">
              <PackageSearch className="w-3.5 h-3.5 text-[#075E54]" />
              <span>Database Details</span>
            </span>
            {shareUrl && (
              <a
                href={shareUrl}
                target="_blank"
                rel="noopener noreferrer"
                className="h-7 px-2.5 rounded-lg bg-emerald-50 hover:bg-emerald-100 border border-emerald-200 text-[#075E54] text-[11px] font-bold inline-flex items-center gap-1 transition-colors shrink-0"
              >
                <Share2 className="w-3 h-3" />
                <span>
                  {matches.length > 1 ? 'WhatsApp Share All' : 'WhatsApp Share'}
                </span>
              </a>
            )}
          </div>

          {loading ? (
            <div className="py-12 rounded-xl border border-slate-200 bg-slate-50 flex flex-col items-center justify-center gap-2 text-slate-600">
              <Loader2 className="w-5 h-5 animate-spin text-[#075E54]" />
              <span className="text-xs font-medium">
                ডাটাবেজ থেকে আইটেমের বিস্তারিত খোঁজা হচ্ছে...
              </span>
            </div>
          ) : error ? (
            <div className="p-4 rounded-xl border border-amber-200 bg-amber-50 text-amber-900 space-y-2.5">
              <div className="flex items-start gap-2 text-xs font-medium">
                <AlertCircle className="w-4 h-4 shrink-0 mt-0.5 text-amber-700" />
                <span>{error}</span>
              </div>
              <button
                type="button"
                onClick={() => void fetchItemDetails(true)}
                className="h-8 px-3 rounded-lg bg-white border border-amber-300 hover:bg-amber-100 text-amber-900 text-xs font-semibold inline-flex items-center gap-1.5 transition-colors"
              >
                <RefreshCw className="w-3.5 h-3.5" />
                <span>আবার চেষ্টা করুন</span>
              </button>
            </div>
          ) : matches.length === 0 ? (
            <div className="p-4 rounded-xl border border-slate-200 bg-slate-50 text-xs text-slate-600 leading-relaxed flex flex-col sm:flex-row sm:items-center justify-between gap-2.5">
              <span>
                ডাটাবেজে সরাসরি এই কোডের ({displayCode}) বিস্তারিত তথ্য খুঁজে পাওয়া যায়নি।
              </span>
              <button
                type="button"
                onClick={() => void fetchItemDetails(true)}
                className="h-8 px-3 rounded-lg bg-white border border-slate-300 hover:bg-slate-100 text-slate-800 text-[11px] font-semibold inline-flex items-center justify-center gap-1.5 shrink-0 transition-colors"
              >
                <RefreshCw className="w-3 h-3" />
                <span>আবার খুঁজুন</span>
              </button>
            </div>
          ) : (
            renderCards(matches)
          )}
        </div>

        {/* Footer */}
        <div className="px-4 py-2.5 bg-slate-50 border-t border-slate-200 flex items-center justify-end gap-2 shrink-0">
          {shareUrl && (
            <a
              href={shareUrl}
              target="_blank"
              rel="noopener noreferrer"
              className="h-9 px-3.5 rounded-xl bg-emerald-50 hover:bg-emerald-100 border border-emerald-200 text-[#075E54] text-xs font-bold inline-flex items-center gap-1.5 transition-colors"
            >
              <Share2 className="w-3.5 h-3.5" />
              <span>WhatsApp Share</span>
            </a>
          )}
          <button
            type="button"
            onClick={onClose}
            className="h-9 px-4 rounded-xl bg-slate-900 hover:bg-slate-800 text-white text-xs font-bold transition-colors"
          >
            বন্ধ করুন
          </button>
        </div>
      </div>
    </div>
  );

  return typeof document !== 'undefined'
    ? createPortal(modalContent, document.body)
    : modalContent;
};
