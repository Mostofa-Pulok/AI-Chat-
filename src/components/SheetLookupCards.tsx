import React, { useMemo, useState } from 'react';
import type { User } from 'firebase/auth';
import {
  MapPin,
  ZoomIn,
  ImageOff,
  Share2,
  Truck,
  User as UserIcon,
  Gauge,
  Calendar,
  Wrench,
  FileText,
  ChevronRight,
  Package,
} from 'lucide-react';
import {
  ImageLightboxModal,
  isSafeClientImageUrl,
  type LightboxImageData,
} from './ChatImageGallery';
import {
  JobCardItemsModal,
  type SelectedJobCardInfo,
} from './JobCardItemsModal';
import {
  ItemCodeDetailsModal,
  type SelectedItemCodeInfo,
} from './ItemCodeDetailsModal';
import type { LookupMatchItem } from '../types';

interface SheetLookupCardsProps {
  matches: LookupMatchItem[];
  variant?: 'modal' | 'chat';
  authUser?: User | null;
  sheetId?: string;
  gid?: string;
}

function parseJobCardNumForSort(raw: string): number {
  const cleaned = String(raw ?? '')
    .replace(/^#|^jc\s*#?\s*/i, '')
    .replace(/,/g, '')
    .trim();
  if (!cleaned) return -1;
  const n = Number(cleaned);
  if (Number.isFinite(n)) return n;
  const m = cleaned.match(/\d+/);
  return m ? Number(m[0]) : -1;
}

export function buildWhatsAppShareUrl(text: string): string {
  return `https://wa.me/?text=${encodeURIComponent(text)}`;
}

function getFieldValue(item: LookupMatchItem, pattern: RegExp): string {
  const hit = item.fields?.find((f) => pattern.test(f.label.trim()));
  return hit?.value?.trim() || '';
}

export function formatLookupItemForWhatsApp(item: LookupMatchItem): string {
  if (item.category === 'job_card') {
    const jcNo = getFieldValue(item, /^job\s*card\s*no$/i);
    const serviceType = getFieldValue(item, /^service\s*type$/i);
    const jobDate = getFieldValue(item, /^job\s*date$/i) || item.stockUpdatedAt || '';
    const customer = getFieldValue(item, /^customer\s*name$/i);
    const regNo = getFieldValue(item, /^veh\.?\s*reg\.?\s*no$/i) || item.title;
    const km = getFieldValue(item, /^km$/i);
    const engineNo = getFieldValue(item, /^engine\s*no$/i);
    const floorGroup = getFieldValue(item, /^floor\s*group$/i);
    const closeStatus = getFieldValue(item, /^close\s*status$/i);
    const billStatus = getFieldValue(item, /^bill\s*status$/i);
    const labourAmt = getFieldValue(item, /^labour\s*amt$/i);
    const spareAmt = getFieldValue(item, /^spare\s*amt$/i);
    const totalAmt = getFieldValue(item, /^total\s*amt$/i);

    const lines: string[] = [];
    lines.push(
      `*${jcNo ? `Job Card #${jcNo}` : 'Vehicle Job Card'}*${serviceType ? ` — ${serviceType}` : ''}`,
    );
    if (regNo) lines.push(`Reg No: *${regNo}*`);
    if (item.model) lines.push(`Model: ${item.model}`);
    if (item.itemCode) lines.push(`Chassis: *${item.itemCode}*`);
    if (engineNo) lines.push(`Engine: ${engineNo}`);
    if (customer) lines.push(`Customer: ${customer}`);
    if (jobDate) lines.push(`Date: ${jobDate}`);
    if (km) lines.push(`KM: ${km}`);
    if (floorGroup) lines.push(`Floor: ${floorGroup}`);
    const statuses: string[] = [];
    if (closeStatus) statuses.push(`Close: ${closeStatus}`);
    if (billStatus) statuses.push(`Bill: ${billStatus}`);
    if (statuses.length > 0) lines.push(statuses.join(' | '));

    const costs: string[] = [];
    if (labourAmt) costs.push(`Labour: ${labourAmt}/-`);
    if (spareAmt) costs.push(`Spare: ${spareAmt}/-`);
    if (totalAmt) costs.push(`*Total: ${totalAmt}/-*`);
    if (costs.length > 0) lines.push(costs.join(' | '));

    return lines.join('\n').trim();
  }

  const lines: string[] = [];
  const headingText =
    item.itemCode && item.title
      ? `${item.itemCode} - ${item.title}`
      : item.title || (item.itemCode ? `Code: ${item.itemCode}` : '');

  if (headingText) {
    lines.push(`*${headingText}*`);
  }

  const metaParts: string[] = [];
  if (item.tabName) metaParts.push(item.tabName);
  if (item.category === 'current_stock' && item.originType === 'F') {
    metaParts.push('F · Original');
  } else if (item.category === 'current_stock' && item.originType === 'L') {
    metaParts.push('L · Local (MRP Only)');
  }
  if (metaParts.length > 0) {
    lines.push(metaParts.join(' | '));
  }

  if (item.model) lines.push(`Model: ${item.model}`);
  if (item.stock) {
    lines.push(
      item.stockUpdatedAt
        ? `Stock: *${item.stock}* (${item.stockUpdatedAt})`
        : `Stock: *${item.stock}*`,
    );
  } else if (item.stockUpdatedAt) {
    lines.push(`Updated: ${item.stockUpdatedAt}`);
  }
  if (item.location) lines.push(`Location: *${item.location}*`);

  const prices: string[] = [];
  if (item.category === 'spd_stock') {
    if (item.mrp) prices.push(`MRP Price: ${item.mrp}/-`);
    if (item.ptsPrice) prices.push(`PTS Price: *${item.ptsPrice}/-*`);
  } else {
    if (item.ptsPrice) prices.push(`PTS Offer: ${item.ptsPrice}/-`);
    if (item.otcPrice) prices.push(`OTC: ${item.otcPrice}/-`);
    if (item.mrp) prices.push(`MRP: ${item.mrp}/-`);
  }
  if (prices.length > 0) lines.push(prices.join(' | '));

  if (item.fields && item.fields.length > 0) {
    if (item.category === 'shipment_info') {
      item.fields.slice(0, 9).forEach((f, idx) => {
        if (f.label && f.value) {
          lines.push(`${idx + 1}. ${f.label}: ${f.value}`);
        }
      });
      for (const f of item.fields.slice(9, 14)) {
        if (f.label && f.value) {
          lines.push(`${f.label}: ${f.value}`);
        }
      }
    } else {
      for (const f of item.fields.slice(0, 10)) {
        if (f.label && f.value) {
          lines.push(`${f.label}: ${f.value}`);
        }
      }
    }
  }

  return lines.join('\n').trim();
}

export function formatLookupBatchForWhatsApp(
  scannedCode: string,
  items: LookupMatchItem[],
): string {
  if (!items || items.length === 0) {
    return scannedCode ? `Code: *${scannedCode}*` : '';
  }
  const sections = items
    .map((item) => formatLookupItemForWhatsApp(item))
    .filter(Boolean);
  if (sections.length === 1) return sections[0];
  const isChassis = /^MAT[A-Z0-9]{8,}$/i.test(
    scannedCode.replace(/[\s-]+/g, ''),
  );
  const header = scannedCode
    ? `*${isChassis ? 'Chassis No' : 'Scanned Code'}:* ${scannedCode}\n\n`
    : '';
  return `${header}${sections.join('\n\n──────────\n\n')}`;
}

export const SheetLookupCards: React.FC<SheetLookupCardsProps> = ({
  matches,
  variant = 'chat',
  authUser,
  sheetId,
  gid,
}) => {
  const [lightboxImage, setLightboxImage] = useState<LightboxImageData | null>(
    null,
  );
  const [failedImgs, setFailedImgs] = useState<Record<string, boolean>>({});
  const [selectedJobCard, setSelectedJobCard] =
    useState<SelectedJobCardInfo | null>(null);
  const [selectedIssuedItem, setSelectedIssuedItem] =
    useState<SelectedItemCodeInfo | null>(null);

  const orderedMatches = useMemo(() => {
    if (!matches || matches.length <= 1) return matches || [];
    const jobCards = matches.filter((m) => m.category === 'job_card');
    if (jobCards.length <= 1) return matches;
    const others = matches.filter((m) => m.category !== 'job_card');
    const sortedJobCards = [...jobCards].sort((a, b) => {
      const aNum = parseJobCardNumForSort(
        getFieldValue(a, /^job\s*card\s*no$/i),
      );
      const bNum = parseJobCardNumForSort(
        getFieldValue(b, /^job\s*card\s*no$/i),
      );
      return bNum - aNum || b.rowNum - a.rowNum;
    });
    return [...sortedJobCards, ...others];
  }, [matches]);

  if (!orderedMatches || orderedMatches.length === 0) return null;

  const containerClass =
    variant === 'modal'
      ? 'space-y-2 max-h-72 overflow-y-auto pr-0.5'
      : 'space-y-2';

  return (
    <>
      <div className={containerClass}>
        {(() => {
          const seenImageUrls = new Set<string>();
          const seenImageCodes = new Set<string>();

          return orderedMatches.map((item, idx) => {
            if (item.category === 'job_card') {
              const jcNo = getFieldValue(item, /^job\s*card\s*no$/i);
              const serviceType = getFieldValue(item, /^service\s*type$/i);
              const jobDate =
                getFieldValue(item, /^job\s*date$/i) ||
                item.stockUpdatedAt ||
                '';
              const customer = getFieldValue(item, /^customer\s*name$/i);
              const regNo =
                getFieldValue(item, /^veh\.?\s*reg\.?\s*no$/i) || item.title;
              const km = getFieldValue(item, /^km$/i);
              const engineNo = getFieldValue(item, /^engine\s*no$/i);
              const floorGroup = getFieldValue(item, /^floor\s*group$/i);
              const closeStatus = getFieldValue(item, /^close\s*status$/i);
              const billStatus = getFieldValue(item, /^bill\s*status$/i);
              const labourAmt = getFieldValue(item, /^labour\s*amt$/i);
              const spareAmt = getFieldValue(item, /^spare\s*amt$/i);
              const totalAmt = getFieldValue(item, /^total\s*amt$/i);
              const isCompleted = /complet|close|done/i.test(closeStatus);
              const isBillDone = /complet|paid|done/i.test(billStatus);

              const formattedKm = (() => {
                if (!km) return '';
                const n = Number(km.replace(/,/g, ''));
                return Number.isFinite(n)
                  ? `${n.toLocaleString('en-IN')} km`
                  : km;
              })();

              const openIssuedItems = () => {
                if (!jcNo) return;
                setSelectedJobCard({
                  jobCardNo: jcNo,
                  regNo: regNo || undefined,
                  chassisNo: item.itemCode || undefined,
                  customer: customer || undefined,
                  jobDate: jobDate || undefined,
                });
              };

              return (
                <div
                  key={`${item.tabName}-${item.rowNum}-${idx}`}
                  role={jcNo ? 'button' : undefined}
                  tabIndex={jcNo ? 0 : undefined}
                  onClick={jcNo ? openIssuedItems : undefined}
                  onKeyDown={
                    jcNo
                      ? (e) => {
                          if (e.key === 'Enter' || e.key === ' ') {
                            e.preventDefault();
                            openIssuedItems();
                          }
                        }
                      : undefined
                  }
                  className={`p-3 rounded-xl border border-indigo-200/90 bg-gradient-to-b from-indigo-50/60 via-white to-slate-50/90 space-y-2.5 text-left shadow-2xs transition-colors ${
                    jcNo
                      ? 'cursor-pointer hover:border-indigo-400 hover:shadow-xs focus:outline-none focus:ring-2 focus:ring-indigo-400/50'
                      : ''
                  }`}
                >
                  {/* Header badges + Close status + Share */}
                  <div className="flex items-start justify-between gap-2">
                    <div className="flex flex-wrap items-center gap-1 min-w-0">
                      <span className="inline-flex items-center gap-1 text-[10px] font-semibold px-2 py-0.5 rounded bg-indigo-100 text-indigo-800">
                        <FileText className="w-3 h-3" />
                        <span>{item.tabName}</span>
                      </span>
                      {jcNo && (
                        <span className="inline-block text-[10px] font-bold px-1.5 py-0.5 rounded bg-slate-900 text-white tabular-nums">
                          JC #{jcNo}
                        </span>
                      )}
                      {serviceType && (
                        <span className="inline-flex items-center gap-1 text-[10px] font-semibold px-1.5 py-0.5 rounded bg-teal-50 text-teal-800 border border-teal-200">
                          <Wrench className="w-2.5 h-2.5" />
                          <span>{serviceType}</span>
                        </span>
                      )}
                    </div>
                    <div className="shrink-0 flex items-center gap-1.5">
                      {closeStatus && (
                        <span
                          className={`text-[10px] font-bold uppercase tracking-wide px-2 py-0.5 rounded-md border ${
                            isCompleted
                              ? 'bg-emerald-50 text-emerald-800 border-emerald-200'
                              : 'bg-amber-50 text-amber-800 border-amber-200'
                          }`}
                        >
                          {closeStatus}
                        </span>
                      )}
                      <a
                        href={buildWhatsAppShareUrl(
                          formatLookupItemForWhatsApp(item),
                        )}
                        target="_blank"
                        rel="noopener noreferrer"
                        onClick={(e) => e.stopPropagation()}
                        title="Share job card on WhatsApp"
                        aria-label="Share job card details on WhatsApp"
                        className="w-7 h-7 rounded-lg bg-emerald-50 hover:bg-emerald-100 border border-emerald-200 text-[#075E54] inline-flex items-center justify-center transition-colors shrink-0"
                      >
                        <Share2 className="w-3.5 h-3.5" />
                      </a>
                    </div>
                  </div>

                  {/* Vehicle identity */}
                  <div className="flex items-start gap-2.5">
                    <div className="w-9 h-9 rounded-lg bg-indigo-600/10 text-indigo-700 flex items-center justify-center shrink-0 mt-0.5">
                      <Truck className="w-4.5 h-4.5" />
                    </div>
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-baseline justify-between gap-x-2 gap-y-0.5">
                        <h3 className="text-sm font-bold text-slate-900 leading-snug break-words">
                          {regNo || item.itemCode}
                        </h3>
                        {jobDate && (
                          <span className="inline-flex items-center gap-1 text-[10px] text-slate-500 font-medium tabular-nums shrink-0">
                            <Calendar className="w-3 h-3" />
                            <span>{jobDate}</span>
                          </span>
                        )}
                      </div>
                      {item.model && (
                        <p className="text-[11px] font-medium text-slate-600 break-words">
                          {item.model}
                        </p>
                      )}
                      {item.itemCode && (
                        <p className="text-[11px] font-mono font-semibold text-indigo-900 mt-0.5 break-all">
                          Chassis: {item.itemCode}
                        </p>
                      )}
                    </div>
                  </div>

                  {/* Key Vehicle & Customer Details Grid */}
                  <div className="grid grid-cols-2 gap-1.5 text-[11px] bg-white p-2.5 rounded-lg border border-slate-200/80">
                    {customer && (
                      <div className="col-span-2 flex items-center gap-1.5 min-w-0">
                        <UserIcon className="w-3.5 h-3.5 text-slate-400 shrink-0" />
                        <span className="text-slate-500 shrink-0">
                          Customer:
                        </span>
                        <span className="font-semibold text-slate-900 break-words min-w-0">
                          {customer}
                        </span>
                      </div>
                    )}
                    {formattedKm && (
                      <div className="flex items-center gap-1 min-w-0">
                        <Gauge className="w-3.5 h-3.5 text-slate-400 shrink-0" />
                        <span className="text-slate-500">KM:</span>
                        <span className="font-semibold text-slate-900 tabular-nums truncate">
                          {formattedKm}
                        </span>
                      </div>
                    )}
                    {floorGroup && (
                      <div className="break-words">
                        <span className="text-slate-500">Floor: </span>
                        <span className="font-semibold text-slate-900">
                          {floorGroup}
                        </span>
                      </div>
                    )}
                    {engineNo && (
                      <div className="col-span-2 break-all">
                        <span className="text-slate-500">Engine No: </span>
                        <span className="font-mono font-medium text-slate-800">
                          {engineNo}
                        </span>
                      </div>
                    )}
                    {billStatus && (
                      <div className="col-span-2 flex items-center gap-1.5">
                        <span className="text-slate-500">Bill Status:</span>
                        <span
                          className={`text-[10px] font-bold px-1.5 py-0.5 rounded ${
                            isBillDone
                              ? 'bg-emerald-50 text-emerald-700 border border-emerald-200'
                              : 'bg-amber-50 text-amber-700 border border-amber-200'
                          }`}
                        >
                          {billStatus}
                        </span>
                      </div>
                    )}
                  </div>

                  {/* Cost Summary Strip */}
                  {(labourAmt || spareAmt || totalAmt) && (
                    <div className="grid grid-cols-3 gap-1.5 text-[11px] bg-slate-900 text-white px-2.5 py-2 rounded-lg">
                      <div className="min-w-0">
                        <div className="text-[10px] text-slate-300 leading-tight">
                          Labour
                        </div>
                        <div className="font-semibold tabular-nums truncate">
                          {labourAmt ? `${labourAmt}/-` : '0/-'}
                        </div>
                      </div>
                      <div className="min-w-0">
                        <div className="text-[10px] text-slate-300 leading-tight">
                          Spare
                        </div>
                        <div className="font-semibold tabular-nums truncate">
                          {spareAmt ? `${spareAmt}/-` : '0/-'}
                        </div>
                      </div>
                      <div className="min-w-0 text-right">
                        <div className="text-[10px] text-emerald-300 leading-tight">
                          Total
                        </div>
                        <div className="font-bold text-emerald-300 tabular-nums truncate">
                          {totalAmt ? `${totalAmt}/-` : '0/-'}
                        </div>
                      </div>
                    </div>
                  )}

                  {jcNo && (
                    <div className="pt-0.5 flex items-center justify-between gap-2 px-2.5 py-1.5 rounded-lg bg-indigo-50/90 border border-indigo-200/80 text-indigo-900">
                      <span className="inline-flex items-center gap-1.5 text-[11px] font-semibold">
                        <Package className="w-3.5 h-3.5 text-indigo-700 shrink-0" />
                        <span>Issued Items দেখুন (Issue Report)</span>
                      </span>
                      <ChevronRight className="w-4 h-4 text-indigo-600 shrink-0" />
                    </div>
                  )}
                </div>
              );
            }

            const isSpd = item.category === 'spd_stock';
            const isShipment = item.category === 'shipment_info';
            const spdMetaFields = isSpd
              ? item.fields.filter((f) => /^(?:cat|ob)$/i.test(f.label.trim()))
              : [];
            const safeImageUrl = isSafeClientImageUrl(item.imageUrl);
            const codeKey = (item.itemCode || '').trim().toUpperCase();
            const isDuplicateImage =
              Boolean(safeImageUrl) &&
              (seenImageUrls.has(safeImageUrl!) ||
                (codeKey ? seenImageCodes.has(codeKey) : false));
            const shouldShowImage = Boolean(safeImageUrl) && !isDuplicateImage;
            if (shouldShowImage && safeImageUrl) {
              seenImageUrls.add(safeImageUrl);
              if (codeKey) seenImageCodes.add(codeKey);
            }
            const imageFailed = safeImageUrl
              ? Boolean(failedImgs[safeImageUrl])
              : false;
            const badgeClass =
              item.category === 'current_stock'
                ? 'bg-emerald-100 text-emerald-800'
                : item.category === 'alternative_code'
                  ? 'bg-sky-100 text-sky-800'
                  : item.category === 'spd_stock'
                    ? 'bg-amber-100 text-amber-800'
                    : item.category === 'shipment_info'
                      ? 'bg-purple-100 text-purple-800'
                      : 'bg-emerald-100 text-emerald-800';

            const headingText =
              item.itemCode && item.title
                ? `${item.itemCode} - ${item.title}`
                : item.title || (item.itemCode ? `Code: ${item.itemCode}` : '');

            return (
              <div
                key={`${item.tabName}-${item.rowNum}-${idx}`}
                className="p-2.5 sm:p-3 rounded-xl border border-slate-200 bg-slate-50 space-y-2 text-left"
              >
                <div className="flex items-start justify-between gap-2">
                  <div className="min-w-0">
                    <div className="flex flex-wrap items-center gap-1 mb-1">
                      <span
                        className={`inline-block text-[10px] font-semibold px-2 py-0.5 rounded ${badgeClass}`}
                      >
                        {item.tabName}
                      </span>
                      {item.category === 'current_stock' &&
                        item.originType === 'F' && (
                          <span className="inline-block text-[10px] font-semibold px-1.5 py-0.5 rounded bg-teal-50 text-teal-800 border border-teal-200">
                            F · Original
                          </span>
                        )}
                      {item.category === 'current_stock' &&
                        item.originType === 'L' && (
                          <span className="inline-block text-[10px] font-semibold px-1.5 py-0.5 rounded bg-orange-50 text-orange-800 border border-orange-200">
                            L · Local (MRP Only)
                          </span>
                        )}
                    </div>
                    {headingText && (
                      <h3 className="text-xs sm:text-[13px] font-bold text-slate-900 leading-snug break-words">
                        {headingText}
                      </h3>
                    )}
                    {item.model && (
                      <p className="text-[11px] font-medium text-slate-500 break-words mt-0.5">
                        Model: {item.model}
                      </p>
                    )}
                    {!headingText && !isShipment && item.itemCode && (
                      <p className="text-[11px] font-mono text-slate-500 break-words">
                        Code: {item.itemCode}
                      </p>
                    )}
                  </div>
                  <div className="shrink-0 flex flex-col items-end gap-1">
                    <div className="flex items-center justify-end gap-1.5">
                      {item.stock && (
                        <span className="text-xs font-bold px-2 py-1 rounded-lg bg-white border border-slate-200 text-slate-900">
                          Stock: {item.stock}
                        </span>
                      )}
                      <a
                        href={buildWhatsAppShareUrl(
                          formatLookupItemForWhatsApp(item),
                        )}
                        target="_blank"
                        rel="noopener noreferrer"
                        title="Share on WhatsApp"
                        aria-label="Share item details on WhatsApp"
                        className="w-7 h-7 rounded-lg bg-emerald-50 hover:bg-emerald-100 border border-emerald-200 text-[#075E54] inline-flex items-center justify-center transition-colors shrink-0"
                      >
                        <Share2 className="w-3.5 h-3.5" />
                      </a>
                    </div>
                    {item.stockUpdatedAt && (
                      <span
                        className={
                          item.stock
                            ? 'text-[10px] leading-tight text-slate-500 font-medium text-right'
                            : 'text-[10px] leading-tight text-slate-600 font-medium text-right px-2 py-0.5 rounded-md bg-white border border-slate-200/80'
                        }
                      >
                        {item.stock
                          ? item.stockUpdatedAt
                          : `Updated: ${item.stockUpdatedAt}`}
                      </span>
                    )}
                  </div>
                </div>

                {isSpd && (item.mrp || item.ptsPrice || spdMetaFields.length > 0) && (
                  <div className="flex flex-wrap items-center justify-end gap-1.5">
                    {item.mrp && (
                      <div className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md bg-white border border-slate-200 text-[10px] sm:text-[11px] leading-tight whitespace-nowrap">
                        <span className="text-slate-500 font-medium">MRP:</span>
                        <span className="font-bold text-slate-900 tabular-nums">
                          {item.mrp}/-
                        </span>
                      </div>
                    )}
                    {item.ptsPrice && (
                      <div className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md bg-emerald-50/90 border border-emerald-200 text-[10px] sm:text-[11px] leading-tight whitespace-nowrap">
                        <span className="text-emerald-800 font-semibold">
                          PTS:
                        </span>
                        <span className="font-extrabold text-emerald-900 tabular-nums">
                          {item.ptsPrice}/-
                        </span>
                      </div>
                    )}
                    {spdMetaFields.map((f, fIdx) => {
                      const displayLabel = /^ob$/i.test(f.label.trim())
                        ? 'OB'
                        : /^cat$/i.test(f.label.trim())
                          ? 'Cat'
                          : f.label;
                      return (
                        <div
                          key={fIdx}
                          className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded-md bg-white border border-slate-200 text-[10px] sm:text-[11px] leading-tight whitespace-nowrap"
                        >
                          <span className="text-slate-500 font-medium">
                            {displayLabel}:
                          </span>
                          <span className="font-bold text-slate-900">
                            {f.value}
                          </span>
                        </div>
                      );
                    })}
                  </div>
                )}

                {item.location && (
                  <div className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg bg-amber-50 border border-amber-300/80 text-amber-950 shadow-2xs">
                    <MapPin className="w-3.5 h-3.5 text-amber-700 shrink-0" />
                    <span className="text-[11px] font-semibold text-amber-800">
                      Location:
                    </span>
                    <span className="text-xs font-extrabold tracking-wide text-amber-950">
                      {item.location}
                    </span>
                  </div>
                )}

                {!isSpd && (item.ptsPrice || item.otcPrice || item.mrp) && (
                  <div className="grid grid-cols-2 sm:grid-cols-3 gap-1.5 text-[11px] bg-white p-2 rounded-lg border border-slate-200/80">
                    {item.ptsPrice && (
                      <div className="break-words">
                        <span className="text-slate-500">PTS Offer: </span>
                        <span className="font-bold text-emerald-700">
                          {item.ptsPrice}/-
                        </span>
                      </div>
                    )}
                    {item.otcPrice && (
                      <div className="break-words">
                        <span className="text-slate-500">OTC: </span>
                        <span className="font-bold text-slate-900">
                          {item.otcPrice}/-
                        </span>
                      </div>
                    )}
                    {item.mrp && (
                      <div className="break-words">
                        <span className="text-slate-500">MRP: </span>
                        <span className="font-semibold text-slate-800">
                          {item.mrp}/-
                        </span>
                      </div>
                    )}
                  </div>
                )}

                {isSpd && item.fields.length > 0 && (() => {
                  const primaryStockOrder = [
                    /^spd\s*stock$/i,
                    /^tr\s*stock$/i,
                    /^whkp\s*stock$/i,
                  ];
                  const secondaryStockOrder = [
                    /^pts\s*a\s*stock$/i,
                    /^pts\s*b\s*stock$/i,
                  ];
                  const primaryStockFields = primaryStockOrder.flatMap((pat) => {
                    const hit = item.fields.find((f) =>
                      pat.test(f.label.trim()),
                    );
                    return hit ? [hit] : [];
                  });
                  const secondaryStockFields = secondaryStockOrder.flatMap(
                    (pat) => {
                      const hit = item.fields.find((f) =>
                        pat.test(f.label.trim()),
                      );
                      return hit ? [hit] : [];
                    },
                  );
                  const otherStockFields = item.fields.filter(
                    (f) =>
                      !/^(?:cat|ob)$/i.test(f.label.trim()) &&
                      !primaryStockOrder.some((pat) =>
                        pat.test(f.label.trim()),
                      ) &&
                      !secondaryStockOrder.some((pat) =>
                        pat.test(f.label.trim()),
                      ),
                  );

                  const renderStockTile = (
                    f: { label: string; value: string },
                    key: string,
                  ) => {
                    const numVal = Number(String(f.value).replace(/,/g, ''));
                    const hasStock = Number.isFinite(numVal) && numVal > 0;
                    return (
                      <div
                        key={key}
                        className={`px-2 py-2 rounded-lg border text-center ${
                          hasStock
                            ? 'bg-emerald-100 border-emerald-400'
                            : 'bg-white border-slate-200'
                        }`}
                      >
                        <div
                          className={`text-[10px] leading-tight font-semibold truncate ${
                            hasStock ? 'text-emerald-800' : 'text-slate-500'
                          }`}
                        >
                          {f.label}
                        </div>
                        <div
                          className={`text-sm font-extrabold leading-tight mt-0.5 tabular-nums ${
                            hasStock ? 'text-emerald-950' : 'text-slate-400'
                          }`}
                        >
                          {f.value}
                        </div>
                      </div>
                    );
                  };

                  if (
                    primaryStockFields.length === 0 &&
                    secondaryStockFields.length === 0 &&
                    otherStockFields.length === 0
                  ) {
                    return null;
                  }

                  return (
                    <div className="space-y-1.5">
                      {primaryStockFields.length > 0 && (
                        <div className="grid grid-cols-3 gap-1.5">
                          {primaryStockFields.map((f, fIdx) =>
                            renderStockTile(f, `p-${fIdx}`),
                          )}
                        </div>
                      )}
                      {secondaryStockFields.length > 0 && (
                        <div className="grid grid-cols-2 gap-1.5">
                          {secondaryStockFields.map((f, fIdx) =>
                            renderStockTile(f, `s-${fIdx}`),
                          )}
                        </div>
                      )}
                      {otherStockFields.length > 0 && (
                        <div className="grid grid-cols-2 gap-1.5">
                          {otherStockFields.map((f, fIdx) =>
                            renderStockTile(f, `o-${fIdx}`),
                          )}
                        </div>
                      )}
                    </div>
                  );
                })()}

                {!isSpd && isShipment && item.fields.length > 0 && (() => {
                  const ordered = item.fields.slice(0, 9);
                  const extras = item.fields.slice(9, 14);
                  const renderShipCell = (
                    f: { label: string; value: string } | undefined,
                    fullWidth = false,
                  ) => {
                    if (!f) return null;
                    const isPending = /^pending$/i.test(f.value.trim());
                    return (
                      <div
                        className={`px-2.5 py-1.5 rounded-lg border flex flex-wrap items-baseline gap-x-1.5 gap-y-0.5 ${
                          isPending
                            ? 'bg-slate-50/80 border-slate-200/80'
                            : 'bg-white border-slate-200'
                        } ${fullWidth ? 'w-full' : 'min-w-0'}`}
                      >
                        <span className="text-[11px] font-medium text-slate-500 leading-tight">
                          {f.label}:
                        </span>
                        <span
                          className={`text-[11px] sm:text-xs tabular-nums leading-tight break-words ${
                            isPending
                              ? 'font-semibold text-amber-700'
                              : 'font-bold text-slate-900'
                          }`}
                        >
                          {f.value}
                        </span>
                      </div>
                    );
                  };
                  return (
                    <div className="space-y-1.5">
                      <div className="grid grid-cols-2 gap-1.5">
                        {renderShipCell(ordered[0])}
                        {renderShipCell(ordered[1])}
                      </div>
                      {renderShipCell(ordered[2], true)}
                      <div className="grid grid-cols-2 gap-1.5">
                        {renderShipCell(ordered[3])}
                        {renderShipCell(ordered[4])}
                      </div>
                      {renderShipCell(ordered[5], true)}
                      <div className="grid grid-cols-2 gap-1.5">
                        {renderShipCell(ordered[6])}
                        {renderShipCell(ordered[7])}
                      </div>
                      {renderShipCell(ordered[8], true)}
                      {extras.length > 0 && (
                        <div className="grid grid-cols-2 gap-x-3 gap-y-1 text-[11px] bg-white px-2.5 py-2 rounded-lg border border-slate-200/80">
                          {extras.map((f, fIdx) => (
                            <div key={fIdx} className="break-words">
                              <span className="text-slate-500">{f.label}: </span>
                              <span className="font-medium text-slate-800">
                                {f.value}
                              </span>
                            </div>
                          ))}
                        </div>
                      )}
                    </div>
                  );
                })()}

                {!isSpd && !isShipment && item.fields.length > 0 && (
                  <div className="grid grid-cols-2 gap-x-3 gap-y-1 text-[11px] bg-white p-2 rounded-lg border border-slate-200/80">
                    {item.fields.slice(0, 10).map((f, fIdx) => (
                      <div key={fIdx} className="break-words">
                        <span className="text-slate-500">{f.label}: </span>
                        <span className="font-medium text-slate-800">
                          {f.value}
                        </span>
                      </div>
                    ))}
                  </div>
                )}

                {shouldShowImage && safeImageUrl && !imageFailed && (
                  <button
                    type="button"
                    onClick={() =>
                      setLightboxImage({
                        itemCode: item.itemCode,
                        title: item.title || item.itemCode,
                        imageUrl: safeImageUrl,
                        model: item.model,
                      })
                    }
                    className="group relative w-full h-36 sm:h-44 rounded-lg bg-white border border-slate-200 hover:border-emerald-400 overflow-hidden flex items-center justify-center p-2 transition-colors"
                  >
                    <img
                      src={safeImageUrl}
                      alt={item.title || item.itemCode}
                      loading="lazy"
                      onError={() =>
                        setFailedImgs((prev) => ({
                          ...prev,
                          [safeImageUrl]: true,
                        }))
                      }
                      className="max-h-full w-auto max-w-full object-contain group-hover:scale-[1.03] transition-transform duration-200"
                    />
                    <span className="absolute bottom-1.5 right-1.5 w-6 h-6 rounded-full bg-slate-900/65 text-white inline-flex items-center justify-center opacity-85 group-hover:opacity-100">
                      <ZoomIn className="w-3.5 h-3.5" />
                    </span>
                  </button>
                )}

                {shouldShowImage && safeImageUrl && imageFailed && (
                  <div className="w-full py-3 rounded-lg bg-white border border-slate-200 flex items-center justify-center gap-1.5 text-[11px] text-slate-400">
                    <ImageOff className="w-4 h-4" />
                    <span>Image unavailable</span>
                  </div>
                )}
              </div>
            );
          });
        })()}
      </div>

      <ImageLightboxModal
        image={lightboxImage}
        onClose={() => setLightboxImage(null)}
      />

      <JobCardItemsModal
        jobCard={selectedJobCard}
        authUser={authUser}
        sheetId={sheetId}
        gid={gid}
        hasChildModalOpen={Boolean(selectedIssuedItem)}
        onSelectItem={(item) => setSelectedIssuedItem(item)}
        onClose={() => {
          setSelectedIssuedItem(null);
          setSelectedJobCard(null);
        }}
      />

      <ItemCodeDetailsModal
        item={selectedIssuedItem}
        authUser={authUser}
        sheetId={sheetId}
        gid={gid}
        buildShareUrl={(code, list) =>
          buildWhatsAppShareUrl(formatLookupBatchForWhatsApp(code, list))
        }
        renderCards={(itemMatches) => (
          <SheetLookupCards
            matches={itemMatches}
            variant="chat"
            authUser={authUser}
            sheetId={sheetId}
            gid={gid}
          />
        )}
        onClose={() => setSelectedIssuedItem(null)}
      />
    </>
  );
};
