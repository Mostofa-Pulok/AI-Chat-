import React, { useCallback, useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import type { User } from 'firebase/auth';
import {
  AlertCircle,
  Calendar,
  ChevronRight,
  FileText,
  Loader2,
  Package,
  RefreshCw,
  Share2,
  Truck,
  X,
} from 'lucide-react';
import type { JobCardIssuedItem, JobCardItemsResponse } from '../types';

export interface SelectedJobCardInfo {
  jobCardNo: string;
  regNo?: string;
  chassisNo?: string;
  customer?: string;
  jobDate?: string;
}

interface JobCardItemsModalProps {
  jobCard: SelectedJobCardInfo | null;
  authUser?: User | null;
  sheetId?: string;
  gid?: string;
  hasChildModalOpen?: boolean;
  onSelectItem?: (item: { itemCode: string; description?: string }) => void;
  onClose: () => void;
}

function formatMoney(val: number | string): string {
  const n =
    typeof val === 'number'
      ? val
      : Number(String(val ?? '').replace(/,/g, '').trim());
  if (!Number.isFinite(n)) return String(val ?? '').trim();
  return n.toLocaleString('en-IN', {
    minimumFractionDigits: n % 1 === 0 ? 0 : 2,
    maximumFractionDigits: 2,
  });
}

function formatIssuedItemsForWhatsApp(
  jobCard: SelectedJobCardInfo,
  data: JobCardItemsResponse,
): string {
  const lines: string[] = [];
  lines.push(`*Job Card #${jobCard.jobCardNo} — Issued Items*`);
  if (jobCard.regNo) lines.push(`Reg No: *${jobCard.regNo}*`);
  if (jobCard.chassisNo) lines.push(`Chassis: ${jobCard.chassisNo}`);
  if (jobCard.customer) lines.push(`Customer: ${jobCard.customer}`);
  if (data.issueDate || jobCard.jobDate) {
    lines.push(`Date: ${data.issueDate || jobCard.jobDate}`);
  }
  lines.push('');

  data.items.forEach((it, idx) => {
    const title = it.description || it.addlDescription || it.itemCode;
    lines.push(`${idx + 1}. *${it.itemCode}* — ${title}`);
    const meta: string[] = [];
    if (it.qty) meta.push(`Qty: *${it.qty}*`);
    if (it.unitPrice) meta.push(`Rate: ${formatMoney(it.unitPrice)}/-`);
    if (it.amount) meta.push(`Amt: *${formatMoney(it.amount)}/-*`);
    if (it.issueType) meta.push(it.issueType);
    if (meta.length > 0) lines.push(`   ${meta.join(' | ')}`);
  });

  if (data.items.length > 0) {
    lines.push('');
    lines.push(
      `*Total Items:* ${data.items.length} | *Total Qty:* ${formatMoney(data.totalQty)} | *Total Amt:* ${formatMoney(data.totalAmount)}/-`,
    );
  }
  return lines.join('\n').trim();
}

export const JobCardItemsModal: React.FC<JobCardItemsModalProps> = ({
  jobCard,
  authUser,
  sheetId,
  gid,
  hasChildModalOpen = false,
  onSelectItem,
  onClose,
}) => {
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [data, setData] = useState<JobCardItemsResponse | null>(null);

  const fetchItems = useCallback(async () => {
    if (!jobCard?.jobCardNo) return;
    if (!authUser) {
      setError('অনুগ্রহ করে আগে Google দিয়ে Sign In করুন।');
      return;
    }

    setLoading(true);
    setError('');
    setData(null);

    try {
      const idToken = await authUser.getIdToken();
      const resp = await fetch('/api/sheet/job-card-items', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${idToken}`,
        },
        body: JSON.stringify({
          jobCardNo: jobCard.jobCardNo,
          sheetId: sheetId || undefined,
          gid: gid || undefined,
        }),
        signal: AbortSignal.timeout(20_000),
      });

      const payload = (await resp.json().catch(() => ({}))) as Partial<JobCardItemsResponse> & {
        error?: string;
      };

      if (!resp.ok) {
        throw new Error(
          payload.error || 'Issue Report থেকে তথ্য আনতে সমস্যা হয়েছে।',
        );
      }

      setData({
        jobCardNo: payload.jobCardNo || jobCard.jobCardNo,
        tabName: payload.tabName || 'Issue Report',
        issueDate: payload.issueDate || '',
        items: Array.isArray(payload.items)
          ? (payload.items as JobCardIssuedItem[])
          : [],
        totalQty: Number(payload.totalQty || 0),
        totalAmount: Number(payload.totalAmount || 0),
      });
    } catch (err: any) {
      const isTimeout =
        err?.name === 'TimeoutError' || err?.name === 'AbortError';
      setError(
        isTimeout
          ? 'তথ্য আনতে বেশি সময় লাগছে। অনুগ্রহ করে আবার চেষ্টা করুন।'
          : err?.message || 'Issue Report থেকে তথ্য পাওয়া যায়নি।',
      );
    } finally {
      setLoading(false);
    }
  }, [authUser, gid, jobCard?.jobCardNo, sheetId]);

  useEffect(() => {
    if (!jobCard) return;
    void fetchItems();
  }, [fetchItems, jobCard]);

  useEffect(() => {
    if (!jobCard || hasChildModalOpen) return;
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation();
        onClose();
      }
    };
    window.addEventListener('keydown', handleKeyDown, true);
    return () => window.removeEventListener('keydown', handleKeyDown, true);
  }, [hasChildModalOpen, jobCard, onClose]);

  if (!jobCard) return null;

  const shareUrl =
    data && data.items.length > 0
      ? `https://wa.me/?text=${encodeURIComponent(
          formatIssuedItemsForWhatsApp(jobCard, data),
        )}`
      : '';

  const modalContent = (
    <div
      className="fixed inset-0 z-[70] bg-slate-950/70 backdrop-blur-xs flex items-end sm:items-center justify-center p-0 sm:p-4"
      role="dialog"
      aria-modal="true"
      aria-label={`Issued items for Job Card ${jobCard.jobCardNo}`}
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="w-full sm:max-w-lg max-h-[88dvh] bg-white rounded-t-2xl sm:rounded-2xl shadow-2xl border border-slate-200 flex flex-col overflow-hidden">
        {/* Header */}
        <div className="px-4 py-3 bg-[#075E54] text-white flex items-start justify-between gap-3 shrink-0">
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-1.5">
              <FileText className="w-4 h-4 text-emerald-200 shrink-0" />
              <h2 className="text-sm sm:text-base font-bold leading-tight tabular-nums">
                Job Card #{jobCard.jobCardNo}
              </h2>
              <span className="text-[10px] font-semibold px-1.5 py-0.5 rounded bg-white/15 text-emerald-50">
                {data?.tabName || 'Issue Report'}
              </span>
            </div>
            {(jobCard.regNo || data?.issueDate || jobCard.jobDate) && (
              <div className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-0.5 text-[11px] text-emerald-100">
                {jobCard.regNo && (
                  <span className="inline-flex items-center gap-1 font-medium">
                    <Truck className="w-3 h-3 shrink-0" />
                    <span>{jobCard.regNo}</span>
                  </span>
                )}
                {(data?.issueDate || jobCard.jobDate) && (
                  <span className="inline-flex items-center gap-1 tabular-nums">
                    <Calendar className="w-3 h-3 shrink-0" />
                    <span>{data?.issueDate || jobCard.jobDate}</span>
                  </span>
                )}
              </div>
            )}
          </div>
          <div className="flex items-center gap-1.5 shrink-0">
            {shareUrl && (
              <a
                href={shareUrl}
                target="_blank"
                rel="noopener noreferrer"
                title="Share issued items on WhatsApp"
                aria-label="Share issued items on WhatsApp"
                className="h-8 px-2.5 rounded-lg bg-emerald-500/25 hover:bg-emerald-500/40 border border-emerald-200/40 text-white text-[11px] font-semibold inline-flex items-center gap-1 transition-colors"
              >
                <Share2 className="w-3.5 h-3.5" />
                <span className="hidden sm:inline">Share</span>
              </a>
            )}
            <button
              type="button"
              onClick={onClose}
              aria-label="Close issued items popup"
              className="w-8 h-8 rounded-lg bg-white/10 hover:bg-white/20 text-white inline-flex items-center justify-center transition-colors"
            >
              <X className="w-4 h-4" />
            </button>
          </div>
        </div>

        {/* Summary Strip */}
        {data && data.items.length > 0 && (
          <div className="grid grid-cols-3 gap-2 px-4 py-2.5 bg-slate-900 text-white text-[11px] shrink-0">
            <div>
              <div className="text-[10px] text-slate-300 leading-tight">
                Total Items
              </div>
              <div className="text-sm font-bold tabular-nums">
                {data.items.length}
              </div>
            </div>
            <div>
              <div className="text-[10px] text-slate-300 leading-tight">
                Total Qty
              </div>
              <div className="text-sm font-bold tabular-nums">
                {formatMoney(data.totalQty)}
              </div>
            </div>
            <div className="text-right">
              <div className="text-[10px] text-emerald-300 leading-tight">
                Total Amount
              </div>
              <div className="text-sm font-bold text-emerald-300 tabular-nums">
                {formatMoney(data.totalAmount)}/-
              </div>
            </div>
          </div>
        )}

        {/* Body */}
        <div className="flex-1 overflow-y-auto p-3.5 sm:p-4 space-y-2 bg-slate-50">
          {loading ? (
            <div className="py-12 flex flex-col items-center justify-center gap-2.5 text-slate-600">
              <Loader2 className="w-6 h-6 animate-spin text-[#075E54]" />
              <p className="text-xs font-medium">
                Issue Report থেকে আইটেম খোঁজা হচ্ছে...
              </p>
            </div>
          ) : error ? (
            <div className="p-4 rounded-xl border border-amber-200 bg-amber-50 text-amber-900 space-y-2.5">
              <div className="flex items-start gap-2 text-xs font-medium">
                <AlertCircle className="w-4 h-4 shrink-0 mt-0.5 text-amber-700" />
                <span>{error}</span>
              </div>
              <button
                type="button"
                onClick={() => void fetchItems()}
                className="h-8 px-3 rounded-lg bg-white border border-amber-300 hover:bg-amber-100 text-amber-900 text-xs font-semibold inline-flex items-center gap-1.5 transition-colors"
              >
                <RefreshCw className="w-3.5 h-3.5" />
                <span>আবার চেষ্টা করুন</span>
              </button>
            </div>
          ) : data && data.items.length === 0 ? (
            <div className="py-10 px-4 rounded-xl border border-slate-200 bg-white text-center space-y-2">
              <Package className="w-7 h-7 text-slate-400 mx-auto" />
              <p className="text-xs sm:text-sm font-semibold text-slate-800">
                এই Job Card (#{jobCard.jobCardNo}) এ কোনো আইটেম ইস্যু পাওয়া যায়নি।
              </p>
              <p className="text-[11px] text-slate-500">
                Issue Report ট্যাবে এই Job Card No টি এখনো এন্ট্রি না থাকলে এখানে দেখাবে না।
              </p>
            </div>
          ) : (
            data?.items.map((item, idx) => {
              const canOpenDetails = Boolean(onSelectItem && item.itemCode);
              const handleOpenItemDetails = () => {
                if (!canOpenDetails || !onSelectItem) return;
                onSelectItem({
                  itemCode: item.itemCode,
                  description: item.description || item.addlDescription || undefined,
                });
              };

              return (
                <div
                  key={`${item.itemCode}-${item.sl || idx}`}
                  role={canOpenDetails ? 'button' : undefined}
                  tabIndex={canOpenDetails ? 0 : undefined}
                  onClick={canOpenDetails ? handleOpenItemDetails : undefined}
                  onKeyDown={
                    canOpenDetails
                      ? (e) => {
                          if (e.key === 'Enter' || e.key === ' ') {
                            e.preventDefault();
                            handleOpenItemDetails();
                          }
                        }
                      : undefined
                  }
                  className={`p-3 rounded-xl bg-white border border-slate-200 shadow-2xs space-y-1.5 text-left transition-colors ${
                    canOpenDetails
                      ? 'cursor-pointer hover:border-emerald-400 hover:bg-emerald-50/20 focus:outline-none focus:ring-2 focus:ring-emerald-400/50'
                      : ''
                  }`}
                >
                  <div className="flex items-start justify-between gap-2">
                    <div className="min-w-0">
                      <div className="flex flex-wrap items-center gap-1 mb-0.5">
                        <span className="text-[10px] font-bold px-1.5 py-0.5 rounded bg-slate-100 text-slate-600 tabular-nums">
                          #{idx + 1}
                        </span>
                        {item.itemCode && (
                          <span className="text-[11px] font-mono font-bold text-indigo-800">
                            {item.itemCode}
                          </span>
                        )}
                        {item.issueType && (
                          <span
                            className={`text-[10px] font-semibold px-1.5 py-0.5 rounded border ${
                              /free|warranty|foc/i.test(item.issueType)
                                ? 'bg-emerald-50 text-emerald-800 border-emerald-200'
                                : 'bg-sky-50 text-sky-800 border-sky-200'
                            }`}
                          >
                            {item.issueType}
                          </span>
                        )}
                      </div>
                      <h3 className="text-xs sm:text-[13px] font-bold text-slate-900 leading-snug break-words">
                        {item.description || item.addlDescription || 'Item'}
                      </h3>
                      {(item.addlDescription &&
                        item.addlDescription !== item.description) ||
                      item.group ||
                      item.purchaseType ? (
                        <p className="text-[10px] text-slate-500 mt-0.5 break-words">
                          {[
                            item.addlDescription &&
                            item.addlDescription !== item.description
                              ? item.addlDescription
                              : '',
                            item.group,
                            item.purchaseType,
                          ]
                            .filter(Boolean)
                            .join(' · ')}
                        </p>
                      ) : null}
                    </div>
                    <div className="shrink-0 text-right">
                      <span className="inline-block text-xs font-extrabold px-2 py-0.5 rounded-lg bg-emerald-50 border border-emerald-200 text-emerald-900 tabular-nums">
                        Qty: {item.qty || '0'}
                      </span>
                      {item.issueDate && (
                        <div className="text-[10px] text-slate-500 mt-0.5 tabular-nums">
                          {item.issueDate}
                        </div>
                      )}
                    </div>
                  </div>

                  {(item.unitPrice || item.amount || canOpenDetails) && (
                    <div className="flex items-center justify-between gap-2 pt-1.5 border-t border-slate-100 text-[11px] tabular-nums">
                      <div className="flex flex-wrap items-center gap-x-3 gap-y-0.5 min-w-0">
                        {item.unitPrice && (
                          <span className="text-slate-500">
                            Unit:{' '}
                            <strong className="text-slate-800">
                              {formatMoney(item.unitPrice)}/-
                            </strong>
                          </span>
                        )}
                        {item.amount && (
                          <span className="text-slate-500">
                            Amt:{' '}
                            <strong className="text-emerald-800">
                              {formatMoney(item.amount)}/-
                            </strong>
                          </span>
                        )}
                      </div>
                      {canOpenDetails && (
                        <span className="inline-flex items-center gap-0.5 text-[10px] font-bold text-[#075E54] shrink-0">
                          <span>বিস্তারিত</span>
                          <ChevronRight className="w-3.5 h-3.5" />
                        </span>
                      )}
                    </div>
                  )}
                </div>
              );
            })
          )}
        </div>

        {/* Footer */}
        <div className="px-4 py-2.5 bg-white border-t border-slate-200 flex items-center justify-end gap-2 shrink-0">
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
