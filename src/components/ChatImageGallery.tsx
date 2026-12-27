import React, { useEffect, useState } from 'react';
import { X, ZoomIn, ImageOff } from 'lucide-react';
import type { ChatImageItem } from '../types';

export function isSafeClientImageUrl(rawUrl: string | undefined): string | null {
  const url = (rawUrl ?? '').trim();
  if (!url) return null;
  if (url.startsWith('/api/sheet-image?')) return url;
  try {
    const parsed = new URL(url);
    if (parsed.protocol === 'https:') {
      return parsed.toString();
    }
  } catch {
    return null;
  }
  return null;
}

export interface LightboxImageData {
  itemCode?: string;
  title: string;
  imageUrl: string;
  model?: string;
  remark?: string;
}

interface ImageLightboxModalProps {
  image: LightboxImageData | null;
  onClose: () => void;
}

export const ImageLightboxModal: React.FC<ImageLightboxModalProps> = ({
  image,
  onClose,
}) => {
  const [hasError, setHasError] = useState(false);

  useEffect(() => {
    setHasError(false);
  }, [image?.imageUrl]);

  useEffect(() => {
    if (!image) return;
    const handleKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', handleKey);
    return () => window.removeEventListener('keydown', handleKey);
  }, [image, onClose]);

  const safeUrl = isSafeClientImageUrl(image?.imageUrl);
  if (!image || !safeUrl) return null;

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label={image.title || image.itemCode || 'Item Image Preview'}
      onClick={onClose}
      className="fixed inset-0 z-[90] bg-slate-950/85 backdrop-blur-xs flex items-center justify-center p-3 sm:p-6"
    >
      <div
        onClick={(e) => e.stopPropagation()}
        className="w-full max-w-xl bg-white rounded-2xl overflow-hidden shadow-2xl border border-black/10"
      >
        <div className="px-4 py-3 bg-[#075E54] text-white flex items-center justify-between gap-3">
          <div className="min-w-0">
            {image.itemCode && (
              <p className="text-[11px] font-mono text-emerald-100 truncate">
                {image.itemCode}
              </p>
            )}
            <h3 className="text-sm font-semibold truncate">
              {image.title || image.itemCode}
            </h3>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close image preview"
            className="w-8 h-8 rounded-lg hover:bg-white/15 inline-flex items-center justify-center shrink-0 transition-colors"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <div className="bg-slate-100 flex items-center justify-center p-3 min-h-[220px] max-h-[65dvh]">
          {hasError ? (
            <div className="flex flex-col items-center gap-2 text-slate-500 py-8">
              <ImageOff className="w-8 h-8" />
              <p className="text-xs">ছবিটি লোড করা যায়নি</p>
            </div>
          ) : (
            <img
              src={safeUrl}
              alt={image.title || image.itemCode || 'Item photo'}
              onError={() => setHasError(true)}
              className="max-h-[60dvh] w-auto max-w-full object-contain rounded-lg bg-white"
            />
          )}
        </div>

        {image.model && (
          <div className="px-4 py-2.5 bg-white border-t border-slate-200 text-left">
            <p className="text-xs font-medium text-slate-600">
              <span className="text-slate-400">Model: </span>
              {image.model}
            </p>
          </div>
        )}
      </div>
    </div>
  );
};

interface ChatImageGalleryProps {
  images: ChatImageItem[];
}

export const ChatImageGallery: React.FC<ChatImageGalleryProps> = ({
  images,
}) => {
  const [selected, setSelected] = useState<LightboxImageData | null>(null);
  const [failedUrls, setFailedUrls] = useState<Record<string, boolean>>({});

  const validImages = (images || []).filter((img) =>
    Boolean(isSafeClientImageUrl(img.imageUrl)),
  );
  if (validImages.length === 0) return null;

  const isSingle = validImages.length === 1;

  return (
    <>
      <div
        className={
          isSingle ? 'grid grid-cols-1 gap-2' : 'grid grid-cols-2 gap-2'
        }
      >
        {validImages.map((item, idx) => {
          const safeUrl = isSafeClientImageUrl(item.imageUrl);
          if (!safeUrl) return null;
          const isFailed = Boolean(failedUrls[safeUrl]);

          return (
            <button
              key={`${item.itemCode}-${idx}`}
              type="button"
              onClick={() =>
                setSelected({
                  itemCode: item.itemCode,
                  title: item.title,
                  imageUrl: safeUrl,
                  model: item.model,
                })
              }
              className="group text-left rounded-xl border border-slate-200 bg-slate-50/90 hover:border-emerald-400 hover:bg-white transition-all overflow-hidden flex flex-col shadow-2xs"
            >
              <div
                className={`relative w-full bg-white flex items-center justify-center overflow-hidden border-b border-slate-200/70 ${
                  isSingle ? 'h-48 sm:h-56 p-2' : 'h-28 sm:h-32 p-1.5'
                }`}
              >
                {isFailed ? (
                  <div className="flex flex-col items-center gap-1 text-slate-400">
                    <ImageOff className="w-5 h-5" />
                    <span className="text-[10px]">Image unavailable</span>
                  </div>
                ) : (
                  <img
                    src={safeUrl}
                    alt={item.title || item.itemCode}
                    loading="lazy"
                    onError={() =>
                      setFailedUrls((prev) => ({ ...prev, [safeUrl]: true }))
                    }
                    className="w-full h-full object-contain group-hover:scale-[1.03] transition-transform duration-200"
                  />
                )}
                {!isFailed && (
                  <span className="absolute bottom-1.5 right-1.5 w-6 h-6 rounded-full bg-slate-900/65 text-white inline-flex items-center justify-center opacity-85 group-hover:opacity-100">
                    <ZoomIn className="w-3.5 h-3.5" />
                  </span>
                )}
              </div>

              <div className="p-2 space-y-0.5 min-w-0 w-full">
                <div className="text-[11px] font-mono font-bold text-[#075E54] truncate">
                  {item.itemCode}
                </div>
                <div className="text-[11px] font-semibold text-slate-800 line-clamp-2 leading-snug">
                  {item.title}
                </div>
              </div>
            </button>
          );
        })}
      </div>

      <ImageLightboxModal
        image={selected}
        onClose={() => setSelected(null)}
      />
    </>
  );
};
