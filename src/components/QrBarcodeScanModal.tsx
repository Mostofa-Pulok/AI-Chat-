import React, { useCallback, useEffect, useId, useRef, useState } from 'react';
import { Html5Qrcode, Html5QrcodeSupportedFormats } from 'html5-qrcode';
import jsQR from 'jsqr';
import type { User } from 'firebase/auth';
import {
  Camera,
  Check,
  Copy,
  Flashlight,
  FlashlightOff,
  ImageUp,
  Loader2,
  PackageSearch,
  RefreshCw,
  ScanBarcode,
  Send,
  Share2,
  Truck,
  X,
  ZoomIn,
} from 'lucide-react';
import {
  isChassisBarcode,
  isVehicleRegCode,
  parseScannedItemCode,
} from '../lib/scanCodeParser';
import {
  SheetLookupCards,
  buildWhatsAppShareUrl,
  formatLookupBatchForWhatsApp,
} from './SheetLookupCards';
import type { LookupMatchItem } from '../types';

interface QrBarcodeScanModalProps {
  isOpen: boolean;
  onClose: () => void;
  authUser: User | null;
  sheetId?: string;
  gid?: string;
  onSendMessage: (messageText: string) => void;
}

const DEFAULT_SCAN_MESSAGE = 'share details this item';
const DEFAULT_CHASSIS_MESSAGE = 'share details this vehicle';
const DEFAULT_PLATE_MESSAGE = 'share details this vehicle';

const SUPPORTED_FORMATS = [
  Html5QrcodeSupportedFormats.QR_CODE,
  Html5QrcodeSupportedFormats.CODE_128,
  Html5QrcodeSupportedFormats.CODE_39,
  Html5QrcodeSupportedFormats.CODE_93,
  Html5QrcodeSupportedFormats.EAN_13,
  Html5QrcodeSupportedFormats.EAN_8,
  Html5QrcodeSupportedFormats.UPC_A,
  Html5QrcodeSupportedFormats.UPC_E,
  Html5QrcodeSupportedFormats.ITF,
  Html5QrcodeSupportedFormats.CODABAR,
  Html5QrcodeSupportedFormats.DATA_MATRIX,
  Html5QrcodeSupportedFormats.AZTEC,
  Html5QrcodeSupportedFormats.PDF_417,
];

const NATIVE_FORMAT_CANDIDATES = [
  'qr_code',
  'code_128',
  'code_39',
  'code_93',
  'ean_13',
  'ean_8',
  'upc_a',
  'upc_e',
  'itf',
  'codabar',
  'data_matrix',
  'aztec',
  'pdf417',
];

interface BarcodeDetectorResultLike {
  rawValue?: string;
  format?: string;
}

interface BarcodeDetectorLike {
  detect: (
    source: HTMLVideoElement | HTMLCanvasElement | ImageBitmap | HTMLImageElement,
  ) => Promise<BarcodeDetectorResultLike[]>;
}

interface BarcodeDetectorCtorLike {
  new (options?: { formats?: string[] }): BarcodeDetectorLike;
  getSupportedFormats?: () => Promise<string[]>;
}

interface ExtendedTrackCapabilities extends MediaTrackCapabilities {
  torch?: boolean;
  zoom?: { min: number; max: number; step?: number };
  focusMode?: string[];
}

interface ExtendedConstraintSet extends MediaTrackConstraintSet {
  torch?: boolean;
  zoom?: number;
  focusMode?: string;
}

function isMobileDevice(): boolean {
  if (typeof window === 'undefined') return false;
  const coarsePointer =
    typeof window.matchMedia === 'function' &&
    window.matchMedia('(pointer: coarse)').matches;
  const mobileUa = /Android|iPhone|iPad|iPod|Mobile/i.test(
    navigator.userAgent || '',
  );
  return mobileUa || (coarsePointer && window.innerWidth < 1024);
}

function formatNativeLabel(raw: string | undefined): string {
  if (!raw) return 'QR_CODE';
  return raw.toUpperCase();
}

function playLockFeedback() {
  try {
    navigator.vibrate?.(55);
  } catch {
    // Ignore vibration unsupported
  }
  try {
    const AudioCtx =
      window.AudioContext ||
      (window as unknown as { webkitAudioContext?: typeof AudioContext })
        .webkitAudioContext;
    if (!AudioCtx) return;
    const ctx = new AudioCtx();
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.type = 'sine';
    osc.frequency.setValueAtTime(1180, ctx.currentTime);
    gain.gain.setValueAtTime(0.06, ctx.currentTime);
    gain.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + 0.09);
    osc.connect(gain);
    gain.connect(ctx.destination);
    osc.start();
    osc.stop(ctx.currentTime + 0.095);
    osc.onended = () => {
      void ctx.close().catch(() => {});
    };
  } catch {
    // Ignore audio context errors
  }
}

function stretchContrastGrayscale(imgData: ImageData): ImageData {
  const src = imgData.data;
  const out = new Uint8ClampedArray(src.length);
  let minLum = 255;
  let maxLum = 0;

  for (let i = 0; i < src.length; i += 4) {
    const lum = (src[i] * 77 + src[i + 1] * 150 + src[i + 2] * 29) >> 8;
    if (lum < minLum) minLum = lum;
    if (lum > maxLum) maxLum = lum;
  }

  const range = Math.max(1, maxLum - minLum);
  const scale = range < 200 ? 255 / range : 1;

  for (let i = 0; i < src.length; i += 4) {
    const lum = (src[i] * 77 + src[i + 1] * 150 + src[i + 2] * 29) >> 8;
    let val = range < 200 ? (lum - minLum) * scale : lum;
    // Gentle S-curve boost to sharpen slightly blurry QR stickers
    val = val < 128 ? val * 0.88 : 128 + (val - 128) * 1.15;
    const clamped = val < 0 ? 0 : val > 255 ? 255 : val;
    out[i] = clamped;
    out[i + 1] = clamped;
    out[i + 2] = clamped;
    out[i + 3] = 255;
  }

  return new ImageData(out, imgData.width, imgData.height);
}

async function createNativeBarcodeDetector(): Promise<BarcodeDetectorLike | null> {
  if (typeof window === 'undefined') return null;
  const Ctor = (
    window as unknown as { BarcodeDetector?: BarcodeDetectorCtorLike }
  ).BarcodeDetector;
  if (!Ctor) return null;
  try {
    let formats = NATIVE_FORMAT_CANDIDATES;
    if (typeof Ctor.getSupportedFormats === 'function') {
      const supported: string[] = await Ctor.getSupportedFormats().catch(
        () => [] as string[],
      );
      if (Array.isArray(supported) && supported.length > 0) {
        const filtered = NATIVE_FORMAT_CANDIDATES.filter((f) =>
          supported.includes(f),
        );
        if (filtered.length > 0) formats = filtered;
      }
    }
    return new Ctor({ formats });
  } catch {
    try {
      return new Ctor();
    } catch {
      return null;
    }
  }
}

export const QrBarcodeScanModal: React.FC<QrBarcodeScanModalProps> = ({
  isOpen,
  onClose,
  authUser,
  sheetId,
  gid,
  onSendMessage,
}) => {
  const uniqueId = useId().replace(/[^a-zA-Z0-9_-]/g, '');
  const hiddenReaderId = `qr-file-reader-${uniqueId}`;

  const [scanMode, setScanMode] = useState<'code' | 'plate'>('code');
  const [phase, setPhase] = useState<'scanning' | 'preview'>('scanning');
  const [scannedCode, setScannedCode] = useState('');
  const [scannedDescription, setScannedDescription] = useState('');
  const [scannedFormat, setScannedFormat] = useState('');
  const [manualCode, setManualCode] = useState('');
  const [manualKeypadMode, setManualKeypadMode] = useState<'numeric' | 'text'>(
    'numeric',
  );

  const [cameraError, setCameraError] = useState<string | null>(null);
  const [cameraReady, setCameraReady] = useState(false);
  const [mobileCameraPaused, setMobileCameraPaused] = useState(false);
  const [imageScanBusy, setImageScanBusy] = useState(false);
  const [plateScanBusy, setPlateScanBusy] = useState(false);
  const [capturedPlatePreview, setCapturedPlatePreview] = useState<string | null>(
    null,
  );
  const [plateElapsedSec, setPlateElapsedSec] = useState(0);

  const [torchSupported, setTorchSupported] = useState(false);
  const [torchOn, setTorchOn] = useState(false);
  const [zoomRange, setZoomRange] = useState<{ min: number; max: number } | null>(
    null,
  );
  const [zoomLevel, setZoomLevel] = useState(1);
  const [focusPulse, setFocusPulse] = useState<{ x: number; y: number; key: number } | null>(
    null,
  );

  const [lookupLoading, setLookupLoading] = useState(false);
  const [lookupError, setLookupError] = useState<string | null>(null);
  const [lookupMatches, setLookupMatches] = useState<LookupMatchItem[]>([]);
  const [suggestedPlates, setSuggestedPlates] = useState<
    Array<{ regNo: string; model?: string; customer?: string; jobCount: number }>
  >([]);
  const [editingPlate, setEditingPlate] = useState(false);
  const [plateDraft, setPlateDraft] = useState('');

  const [customMessage, setCustomMessage] = useState(DEFAULT_SCAN_MESSAGE);
  const [copiedCode, setCopiedCode] = useState(false);

  const scanModeRef = useRef<'code' | 'plate'>('code');
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const trackRef = useRef<MediaStreamTrack | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const rafRef = useRef<number | null>(null);
  const detectorRef = useRef<BarcodeDetectorLike | null>(null);
  const fallbackScannerRef = useRef<Html5Qrcode | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const manualInputRef = useRef<HTMLInputElement | null>(null);
  const scanHandledRef = useRef(false);
  const lookupSeqRef = useRef(0);
  const focusTimerRef = useRef<number | null>(null);

  useEffect(() => {
    scanModeRef.current = scanMode;
  }, [scanMode]);

  useEffect(() => {
    if (!plateScanBusy) {
      setPlateElapsedSec(0);
      return;
    }
    const started = Date.now();
    const timer = window.setInterval(() => {
      setPlateElapsedSec(Math.floor((Date.now() - started) / 1000));
    }, 500);
    return () => window.clearInterval(timer);
  }, [plateScanBusy]);

  const stopCameraSafely = useCallback(async () => {
    if (rafRef.current !== null) {
      cancelAnimationFrame(rafRef.current);
      rafRef.current = null;
    }

    const stream = streamRef.current;
    streamRef.current = null;
    trackRef.current = null;
    if (stream) {
      for (const track of stream.getTracks()) {
        try {
          track.stop();
        } catch {
          // Ignore track stop errors
        }
      }
    }

    const vid = videoRef.current;
    if (vid) {
      try {
        vid.pause();
        vid.srcObject = null;
      } catch {
        // Ignore video reset errors
      }
    }

    setTorchOn(false);
    setTorchSupported(false);
    setZoomRange(null);
    setZoomLevel(1);

    const fb = fallbackScannerRef.current;
    fallbackScannerRef.current = null;
    if (fb) {
      try {
        const state = fb.getState();
        if (state === 2 || state === 3) {
          await fb.stop();
        }
      } catch {
        // Ignore stop race
      }
      try {
        fb.clear();
      } catch {
        // Ignore clear errors
      }
    }
  }, []);

  const lookupScannedCode = useCallback(
    async (code: string, description?: string, forceRefresh = false) => {
      const seq = ++lookupSeqRef.current;
      setLookupLoading(true);
      setLookupError(null);
      setLookupMatches([]);

      if (!authUser) {
        setLookupLoading(false);
        return;
      }

      try {
        const idToken = await authUser.getIdToken();
        let lastErr: any = null;
        let finalMatches: LookupMatchItem[] = [];

        for (let attempt = 0; attempt < 2; attempt++) {
          const body = JSON.stringify({
            code,
            ...(description ? { description } : {}),
            ...(sheetId ? { sheetId } : {}),
            ...(gid ? { gid } : {}),
            ...(forceRefresh || attempt > 0 ? { forceRefresh: true } : {}),
          });
          try {
            const res = await fetch('/api/sheet/lookup-code', {
              method: 'POST',
              headers: {
                'Content-Type': 'application/json',
                'X-Firebase-Auth': idToken,
              },
              body,
              signal: AbortSignal.timeout(30_000),
            });
            const data = await res.json().catch(() => ({}));
            if (seq !== lookupSeqRef.current) return;
            if (!res.ok) {
              if (res.status >= 502 && attempt === 0) {
                await new Promise((r) => setTimeout(r, 700));
                continue;
              }
              throw new Error(
                data?.error || `Sheet lookup failed (HTTP ${res.status})`,
              );
            }
            const matches = Array.isArray(data?.matches) ? data.matches : [];
            finalMatches = matches;
            lastErr = null;
            if (matches.length === 0 && attempt === 0 && !forceRefresh) {
              await new Promise((r) => setTimeout(r, 600));
              if (seq !== lookupSeqRef.current) return;
              continue;
            }
            break;
          } catch (err: any) {
            if (seq !== lookupSeqRef.current) return;
            lastErr = err;
            if (attempt === 0) {
              await new Promise((r) => setTimeout(r, 700));
              continue;
            }
          }
        }
        if (seq !== lookupSeqRef.current) return;
        if (lastErr) throw lastErr;
        setLookupMatches(finalMatches);
      } catch (err: any) {
        if (seq !== lookupSeqRef.current) return;
        setLookupError(
          err?.message ||
            'ডাটাবেজ থেকে বিস্তারিত লোড করা যায়নি, তবে আপনি চ্যাটে পাঠাতে পারবেন।',
        );
      } finally {
        if (seq === lookupSeqRef.current) {
          setLookupLoading(false);
        }
      }
    },
    [authUser, sheetId, gid],
  );

  const handleDetectedCode = useCallback(
    async (decodedText: string, formatName = '', playFeedback = true) => {
      const clean = decodedText.trim();
      if (!clean || scanHandledRef.current) return;
      scanHandledRef.current = true;

      if (playFeedback) {
        playLockFeedback();
      }

      const parsed = parseScannedItemCode(clean);
      const itemCode = parsed.itemCode || clean;
      const isChassis =
        parsed.sourceKind === 'barcode_chassis' || isChassisBarcode(itemCode);
      const isReg =
        !isChassis &&
        (parsed.sourceKind === 'vehicle_reg' || isVehicleRegCode(itemCode));

      await stopCameraSafely();
      setMobileCameraPaused(false);
      setScannedCode(itemCode);
      setScannedDescription(parsed.scannedDescription || '');
      setScannedFormat(
        isChassis
          ? 'Vehicle Chassis'
          : isReg
            ? 'Vehicle Plate'
            : formatName,
      );
      setCustomMessage(
        isChassis || isReg ? DEFAULT_CHASSIS_MESSAGE : DEFAULT_SCAN_MESSAGE,
      );
      setPhase('preview');
      void lookupScannedCode(itemCode, parsed.scannedDescription);
    },
    [lookupScannedCode, stopCameraSafely],
  );

  const submitPlateImageForOcr = useCallback(
    async (dataUrl: string, mimeType = 'image/jpeg') => {
      if (!authUser) {
        setCameraError(
          'নম্বর প্লেট স্ক্যান করতে অনুগ্রহ করে আগে Google দিয়ে Sign In করুন।',
        );
        return;
      }
      setCapturedPlatePreview(dataUrl);
      setPlateScanBusy(true);
      setCameraError(null);
      try {
        const idToken = await authUser.getIdToken();
        const res = await fetch('/api/sheet/scan-plate', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'X-Firebase-Auth': idToken,
          },
          body: JSON.stringify({
            imageBase64: dataUrl,
            mimeType,
            ...(sheetId ? { sheetId } : {}),
            ...(gid ? { gid } : {}),
          }),
          signal: AbortSignal.timeout(18_000),
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) {
          throw new Error(
            data?.error || `Plate scan failed (HTTP ${res.status})`,
          );
        }
        if (!data?.found || !data?.plateEnglish) {
          setCameraError(
            'এই ছবিতে কোনো নম্বর প্লেট স্পষ্ট দেখা যায়নি। আরেকটু কাছে গিয়ে বা আলোতে ক্লিক করুন।',
          );
          return;
        }
        playLockFeedback();
        scanHandledRef.current = true;
        await stopCameraSafely();
        setMobileCameraPaused(false);
        setScannedCode(String(data.plateEnglish).trim());
        setScannedDescription(String(data.plateBangla || '').trim());
        setScannedFormat('Bangla → EN');
        setCustomMessage(DEFAULT_PLATE_MESSAGE);
        setLookupMatches(Array.isArray(data.matches) ? data.matches : []);
        setSuggestedPlates(
          Array.isArray(data.suggestedPlates) ? data.suggestedPlates : [],
        );
        setEditingPlate(false);
        setPlateDraft(String(data.plateEnglish).trim());
        setLookupError(null);
        setLookupLoading(false);
        setPhase('preview');
      } catch (err: any) {
        const rawMsg = String(err?.message || '');
        if (/timeout|aborted/i.test(rawMsg)) {
          setCameraError(
            'নেটওয়ার্ক ধীর হওয়ায় সময় বেশি লেগেছে। অনুগ্রহ করে আবার ক্লিক করুন।',
          );
        } else {
          setCameraError(
            rawMsg ||
              'নম্বর প্লেট পড়তে সমস্যা হয়েছে। অনুগ্রহ করে আবার চেষ্টা করুন।',
          );
        }
      } finally {
        setPlateScanBusy(false);
        setCapturedPlatePreview(null);
      }
    },
    [authUser, sheetId, gid, stopCameraSafely],
  );

  const handleCaptureLivePlate = useCallback(async () => {
    const video = videoRef.current;
    if (!video || !video.videoWidth || !video.videoHeight || plateScanBusy) {
      return;
    }
    const maxDim = 1024;
    const scale = Math.min(1, maxDim / Math.max(video.videoWidth, video.videoHeight));
    const w = Math.max(320, Math.round(video.videoWidth * scale));
    const h = Math.max(240, Math.round(video.videoHeight * scale));
    const tmp = document.createElement('canvas');
    tmp.width = w;
    tmp.height = h;
    const ctx = tmp.getContext('2d');
    if (!ctx) return;
    ctx.drawImage(video, 0, 0, w, h);
    const dataUrl = tmp.toDataURL('image/jpeg', 0.80);
    await submitPlateImageForOcr(dataUrl, 'image/jpeg');
  }, [plateScanBusy, submitPlateImageForOcr]);

  // Reset state whenever modal opens/closes
  useEffect(() => {
    if (!isOpen) {
      lookupSeqRef.current++;
      if (focusTimerRef.current) {
        window.clearTimeout(focusTimerRef.current);
        focusTimerRef.current = null;
      }
      setFocusPulse(null);
      void stopCameraSafely();
      scanHandledRef.current = false;
      setPhase('scanning');
      setScannedCode('');
      setScannedDescription('');
      setScannedFormat('');
      setManualCode('');
      setCameraError(null);
      setCameraReady(false);
      setMobileCameraPaused(false);
      setLookupMatches([]);
      setSuggestedPlates([]);
      setEditingPlate(false);
      setPlateDraft('');
      setLookupError(null);
      setCustomMessage(DEFAULT_SCAN_MESSAGE);
      return;
    }
    scanHandledRef.current = false;
    setMobileCameraPaused(false);
    setPhase('scanning');
  }, [isOpen, stopCameraSafely]);

  // High-speed Full-HD live camera + multi-engine full-frame decoder
  useEffect(() => {
    if (!isOpen || phase !== 'scanning' || mobileCameraPaused) return;
    let cancelled = false;

    async function acquireRearStream(): Promise<MediaStream> {
      const hdConstraints: MediaTrackConstraints = {
        width: { ideal: 1920, min: 640 },
        height: { ideal: 1080, min: 480 },
      };

      // 1) Strictly prefer back camera on mobile at Full HD
      try {
        return await navigator.mediaDevices.getUserMedia({
          audio: false,
          video: { ...hdConstraints, facingMode: { exact: 'environment' } },
        });
      } catch (err: any) {
        const msg = String(err?.name || err?.message || err || '');
        if (/NotAllowed|Permission|denied/i.test(msg)) throw err;
      }

      // 2) Enumerate devices to pick rear camera label if available
      let backCamId: string | null = null;
      if (navigator.mediaDevices?.enumerateDevices) {
        const devices = await navigator.mediaDevices
          .enumerateDevices()
          .catch(() => []);
        const backCam = devices.find(
          (d) =>
            d.kind === 'videoinput' &&
            /back|rear|environment/i.test(d.label || ''),
        );
        if (backCam?.deviceId) backCamId = backCam.deviceId;
      }

      try {
        return await navigator.mediaDevices.getUserMedia({
          audio: false,
          video: backCamId
            ? { ...hdConstraints, deviceId: { exact: backCamId } }
            : { ...hdConstraints, facingMode: { ideal: 'environment' } },
        });
      } catch {
        // 3) Graceful minimal constraint fallback (older webcams / Android devices)
        return await navigator.mediaDevices.getUserMedia({
          audio: false,
          video: backCamId
            ? { deviceId: { exact: backCamId } }
            : { facingMode: 'environment' },
        });
      }
    }

    async function startTurboScanner() {
      setCameraError(null);
      setCameraReady(false);
      await stopCameraSafely();
      if (cancelled) return;

      if (!navigator.mediaDevices?.getUserMedia) {
        setCameraError(
          'এই ব্রাউজারে লাইভ ক্যামেরা সাপোর্ট করে না। ছবি থেকে স্ক্যান করুন অথবা নিচে কোড লিখুন।',
        );
        return;
      }

      try {
        let stream = await acquireRearStream();
        if (cancelled) {
          stream.getTracks().forEach((t) => t.stop());
          return;
        }

        // Guard against accidentally opening front camera when a back camera exists
        let track = stream.getVideoTracks()[0];
        if (
          track &&
          track.getSettings?.().facingMode === 'user' &&
          navigator.mediaDevices?.enumerateDevices
        ) {
          const devices = await navigator.mediaDevices
            .enumerateDevices()
            .catch(() => []);
          const backCam = devices.find(
            (d) =>
              d.kind === 'videoinput' &&
              /back|rear|environment/i.test(d.label || ''),
          );
          if (backCam?.deviceId && !cancelled) {
            stream.getTracks().forEach((t) => t.stop());
            stream = await navigator.mediaDevices.getUserMedia({
              audio: false,
              video: {
                deviceId: { exact: backCam.deviceId },
                width: { ideal: 1920 },
                height: { ideal: 1080 },
              },
            });
            track = stream.getVideoTracks()[0];
          }
        }

        if (cancelled) {
          stream.getTracks().forEach((t) => t.stop());
          return;
        }

        streamRef.current = stream;
        trackRef.current = track || null;

        // Apply continuous autofocus & inspect torch / zoom hardware capabilities
        if (track && typeof track.getCapabilities === 'function') {
          try {
            const caps = track.getCapabilities() as ExtendedTrackCapabilities;
            const adv: ExtendedConstraintSet = {};
            if (Array.isArray(caps.focusMode) && caps.focusMode.includes('continuous')) {
              adv.focusMode = 'continuous';
            }
            if (Object.keys(adv).length > 0) {
              await track.applyConstraints({
                advanced: [adv as MediaTrackConstraintSet],
              });
            }
            setTorchSupported(Boolean(caps.torch));
            if (caps.zoom && caps.zoom.max > caps.zoom.min) {
              const clampedMax = Math.min(caps.zoom.max, 3);
              setZoomRange({ min: caps.zoom.min, max: clampedMax });
              setZoomLevel(Math.max(caps.zoom.min, 1));
            }
          } catch {
            // Non-critical capability constraints
          }
        }

        const video = videoRef.current;
        if (!video) return;
        video.srcObject = stream;
        video.setAttribute('playsinline', 'true');
        await video.play();
        if (cancelled) {
          await stopCameraSafely();
          return;
        }

        setCameraReady(true);

        // Prepare native hardware BarcodeDetector (instant on Chrome/Android/Edge)
        const nativeDetector = await createNativeBarcodeDetector();
        detectorRef.current = nativeDetector;

        if (!canvasRef.current) {
          canvasRef.current = document.createElement('canvas');
        }
        const canvas = canvasRef.current;
        const ctx = canvas.getContext('2d', { willReadFrequently: true });

        let frameCount = 0;
        let lastJsQrAt = 0;
        let lastNativeAt = 0;
        let lastBarcode1dAt = 0;
        let nativeBusy = false;
        let fbBusy = false;

        const tick = () => {
          if (cancelled || scanHandledRef.current) return;
          rafRef.current = requestAnimationFrame(tick);

          if (!video || video.readyState < 2 || !video.videoWidth || !video.videoHeight) {
            return;
          }

          // Pause QR/Barcode decoding when in Bangla Number Plate capture mode
          if (scanModeRef.current === 'plate') {
            return;
          }

          const now = performance.now();

          // Engine 1: Native hardware BarcodeDetector (~18 fps, zero-copy GPU frame)
          if (nativeDetector && !nativeBusy && now - lastNativeAt >= 55) {
            lastNativeAt = now;
            nativeBusy = true;
            void nativeDetector
              .detect(video)
              .then((results) => {
                if (cancelled || scanHandledRef.current) return;
                const hit = results.find((r) => r.rawValue && r.rawValue.trim());
                if (hit?.rawValue) {
                  void handleDetectedCode(hit.rawValue, formatNativeLabel(hit.format));
                }
              })
              .catch(() => {})
              .finally(() => {
                nativeBusy = false;
              });
          }

          // Engine 2: jsQR full-frame + center-zoom + contrast-boost turbo pass
          if (ctx && now - lastJsQrAt >= (nativeDetector ? 260 : 80)) {
            lastJsQrAt = now;
            frameCount++;
            const vw = video.videoWidth;
            const vh = video.videoHeight;

            // Alternate between full frame (wide catch) and crisp center crop (tiny TATA stickers!)
            const passType = frameCount % 3;
            let sx = 0;
            let sy = 0;
            let sw = vw;
            let sh = vh;
            let targetMax = 960;

            if (passType === 1) {
              // Center 65% native-detail crop for small dense QR stickers
              sw = Math.floor(vw * 0.65);
              sh = Math.floor(vh * 0.65);
              sx = Math.floor((vw - sw) / 2);
              sy = Math.floor((vh - sh) / 2);
              targetMax = 760;
            }

            const scale = Math.min(1, targetMax / Math.max(sw, sh));
            const cw = Math.max(240, Math.round(sw * scale));
            const ch = Math.max(180, Math.round(sh * scale));

            if (canvas.width !== cw || canvas.height !== ch) {
              canvas.width = cw;
              canvas.height = ch;
            }
            ctx.drawImage(video, sx, sy, sw, sh, 0, 0, cw, ch);

            let imgData = ctx.getImageData(0, 0, cw, ch);
            if (passType === 2) {
              // Contrast-boosted grayscale for shiny stickers / low light / shadows
              imgData = stretchContrastGrayscale(imgData);
            }

            const qrHit = jsQR(imgData.data, imgData.width, imgData.height, {
              inversionAttempts: 'attemptBoth',
            });
            if (qrHit?.data && qrHit.data.trim()) {
              void handleDetectedCode(qrHit.data, 'QR_CODE');
              return;
            }

            // Engine 3: On browsers without native BarcodeDetector (e.g. iOS Safari),
            // also check 1D barcodes every ~480ms via html5-qrcode on the captured frame.
            if (!nativeDetector && !fbBusy && now - lastBarcode1dAt >= 480) {
              lastBarcode1dAt = now;
              fbBusy = true;
              canvas.toBlob(
                (blob) => {
                  if (!blob || cancelled || scanHandledRef.current) {
                    fbBusy = false;
                    return;
                  }
                  const file = new File([blob], 'frame.jpg', { type: 'image/jpeg' });
                  const hiddenEl = document.getElementById(hiddenReaderId);
                  if (!hiddenEl) {
                    fbBusy = false;
                    return;
                  }
                  const fb =
                    fallbackScannerRef.current ||
                    new Html5Qrcode(hiddenReaderId, {
                      formatsToSupport: SUPPORTED_FORMATS,
                      verbose: false,
                    });
                  fallbackScannerRef.current = fb;
                  void fb
                    .scanFile(file, false)
                    .then((decodedText) => {
                      if (!cancelled && !scanHandledRef.current && decodedText) {
                        void handleDetectedCode(decodedText, 'BARCODE');
                      }
                    })
                    .catch(() => {})
                    .finally(() => {
                      fbBusy = false;
                    });
                },
                'image/jpeg',
                0.85,
              );
            }
          }
        };

        rafRef.current = requestAnimationFrame(tick);
      } catch (err: any) {
        if (cancelled) return;
        const msg = String(err?.name || err?.message || err || '');
        if (/permission|notallowed|denied/i.test(msg)) {
          setCameraError(
            'ক্যামেরার পারমিশন পাওয়া যায়নি। ব্রাউজার থেকে Camera Allow করুন অথবা নিচের "ছবি থেকে স্ক্যান করুন" বাটনে ক্লিক করুন।',
          );
        } else if (/notfound|no camera|requested device/i.test(msg)) {
          setCameraError(
            'এই ডিভাইসে ব্যাক ক্যামেরা পাওয়া যায়নি। ছবি আপলোড করে স্ক্যান করুন অথবা নিচে কোড লিখুন।',
          );
        } else {
          setCameraError(
            'লাইভ ক্যামেরা চালু করা যায়নি। ছবি থেকে স্ক্যান করুন অথবা নিচে কোড লিখুন।',
          );
        }
      }
    }

    void startTurboScanner();
    return () => {
      cancelled = true;
      void stopCameraSafely();
    };
  }, [
    isOpen,
    phase,
    mobileCameraPaused,
    hiddenReaderId,
    handleDetectedCode,
    stopCameraSafely,
  ]);

  const handleToggleTorch = async () => {
    const track = trackRef.current;
    if (!track || !torchSupported) return;
    const next = !torchOn;
    try {
      await track.applyConstraints({
        advanced: [{ torch: next } as MediaTrackConstraintSet],
      });
      setTorchOn(next);
    } catch {
      // Ignore torch error
    }
  };

  const handleCycleZoom = async () => {
    const track = trackRef.current;
    if (!track || !zoomRange) return;
    const candidates = [1, 1.5, 2].filter((z) => z <= zoomRange.max + 0.05);
    const maxVal = Number(zoomRange.max.toFixed(1));
    if (candidates.length === 0 || candidates[candidates.length - 1] < maxVal - 0.2) {
      candidates.push(Math.min(maxVal, 2.5));
    }
    const idx = candidates.findIndex((z) => z > zoomLevel + 0.15);
    const next = Math.max(
      zoomRange.min,
      Math.min(zoomRange.max, idx === -1 ? candidates[0] : candidates[idx]),
    );
    try {
      await track.applyConstraints({
        advanced: [{ zoom: next } as MediaTrackConstraintSet],
      });
      setZoomLevel(next);
    } catch {
      // Ignore zoom errors
    }
  };

  const handleTapFocus = async (e: React.MouseEvent<HTMLDivElement>) => {
    if (!cameraReady) return;
    const rect = e.currentTarget.getBoundingClientRect();
    const x = e.clientX - rect.left;
    const y = e.clientY - rect.top;
    setFocusPulse({ x, y, key: Date.now() });
    if (focusTimerRef.current) window.clearTimeout(focusTimerRef.current);
    focusTimerRef.current = window.setTimeout(() => setFocusPulse(null), 650);

    const track = trackRef.current;
    if (track && typeof track.getCapabilities === 'function') {
      try {
        const caps = track.getCapabilities() as ExtendedTrackCapabilities;
        if (Array.isArray(caps.focusMode)) {
          if (caps.focusMode.includes('single-shot')) {
            await track.applyConstraints({
              advanced: [{ focusMode: 'single-shot' } as MediaTrackConstraintSet],
            });
            setTimeout(() => {
              if (caps.focusMode?.includes('continuous') && trackRef.current === track) {
                void track
                  .applyConstraints({
                    advanced: [{ focusMode: 'continuous' } as MediaTrackConstraintSet],
                  })
                  .catch(() => {});
              }
            }, 400);
          } else if (caps.focusMode.includes('continuous')) {
            await track.applyConstraints({
              advanced: [{ focusMode: 'continuous' } as MediaTrackConstraintSet],
            });
          }
        }
      } catch {
        // Ignore focus errors
      }
    }
  };

  const handleImageFileScan = async (
    event: React.ChangeEvent<HTMLInputElement>,
  ) => {
    const file = event.target.files?.[0];
    event.target.value = '';
    if (!file) return;

    if (scanModeRef.current === 'plate') {
      setImageScanBusy(true);
      setCameraError(null);
      try {
        const bitmap = await createImageBitmap(file);
        const maxDim = 1024;
        const scale = Math.min(1, maxDim / Math.max(bitmap.width, bitmap.height));
        const w = Math.max(240, Math.round(bitmap.width * scale));
        const h = Math.max(180, Math.round(bitmap.height * scale));
        const tmp = document.createElement('canvas');
        tmp.width = w;
        tmp.height = h;
        const ctx = tmp.getContext('2d');
        if (!ctx) throw new Error('Canvas unavailable');
        ctx.drawImage(bitmap, 0, 0, w, h);
        bitmap.close();
        const dataUrl = tmp.toDataURL('image/jpeg', 0.80);
        await submitPlateImageForOcr(dataUrl, 'image/jpeg');
      } catch {
        setCameraError(
          'প্লেটের ছবি লোড করা যায়নি। আরেকটি ছবি দিয়ে চেষ্টা করুন।',
        );
      } finally {
        setImageScanBusy(false);
      }
      return;
    }

    setImageScanBusy(true);
    setCameraError(null);
    try {
      await stopCameraSafely();

      // Load image into canvas once for multi-pass decoding
      const bitmap = await createImageBitmap(file).catch(() => null);
      if (bitmap) {
        try {
          // Pass 1: Native BarcodeDetector on full image
          const nativeDetector =
            detectorRef.current || (await createNativeBarcodeDetector());
          if (nativeDetector) {
            const hits = await nativeDetector.detect(bitmap).catch(() => []);
            const found = hits.find((h) => h.rawValue && h.rawValue.trim());
            if (found?.rawValue) {
              bitmap.close();
              await handleDetectedCode(
                found.rawValue,
                formatNativeLabel(found.format),
              );
              return;
            }
          }

          // Pass 2–4: jsQR full image, contrast-enhanced, and center crop
          const tmpCanvas = document.createElement('canvas');
          const tmpCtx = tmpCanvas.getContext('2d', { willReadFrequently: true });
          if (tmpCtx) {
            const passes = [
              { crop: 1, maxSide: 1400, contrast: false },
              { crop: 1, maxSide: 1200, contrast: true },
              { crop: 0.6, maxSide: 1000, contrast: false },
              { crop: 0.6, maxSide: 1000, contrast: true },
            ];
            for (const p of passes) {
              const sw = Math.floor(bitmap.width * p.crop);
              const sh = Math.floor(bitmap.height * p.crop);
              const sx = Math.floor((bitmap.width - sw) / 2);
              const sy = Math.floor((bitmap.height - sh) / 2);
              const scale = Math.min(1, p.maxSide / Math.max(sw, sh));
              const cw = Math.max(120, Math.round(sw * scale));
              const ch = Math.max(120, Math.round(sh * scale));
              tmpCanvas.width = cw;
              tmpCanvas.height = ch;
              tmpCtx.drawImage(bitmap, sx, sy, sw, sh, 0, 0, cw, ch);
              let imgData = tmpCtx.getImageData(0, 0, cw, ch);
              if (p.contrast) imgData = stretchContrastGrayscale(imgData);
              const hit = jsQR(imgData.data, imgData.width, imgData.height, {
                inversionAttempts: 'attemptBoth',
              });
              if (hit?.data && hit.data.trim()) {
                bitmap.close();
                await handleDetectedCode(hit.data, 'QR_CODE');
                return;
              }
            }
          }
          bitmap.close();
        } catch {
          try {
            bitmap.close();
          } catch {
            // Ignore close error
          }
        }
      }

      // Pass 5: Fallback to html5-qrcode for 1D barcodes in uploaded photos
      const fileScanner = new Html5Qrcode(hiddenReaderId, {
        formatsToSupport: SUPPORTED_FORMATS,
        verbose: false,
      });
      fallbackScannerRef.current = fileScanner;
      const decodedText = await fileScanner.scanFile(file, false);
      try {
        fileScanner.clear();
      } catch {
        // Ignore clear error
      }
      fallbackScannerRef.current = null;
      await handleDetectedCode(decodedText, 'Image Scan');
    } catch {
      setCameraError(
        'ছবিতে কোনো স্পষ্ট QR বা Barcode পাওয়া যায়নি। আরেকটু পরিষ্কার ছবি তুলে আবার চেষ্টা করুন।',
      );
      setPhase('scanning');
    } finally {
      setImageScanBusy(false);
    }
  };

  const handleRescan = () => {
    lookupSeqRef.current++;
    scanHandledRef.current = false;
    setMobileCameraPaused(false);
    setScannedCode('');
    setScannedDescription('');
    setScannedFormat('');
    setLookupMatches([]);
    setSuggestedPlates([]);
    setEditingPlate(false);
    setPlateDraft('');
    setLookupError(null);
    setCustomMessage(DEFAULT_SCAN_MESSAGE);
    setPhase('scanning');
  };

  const handleSendToChat = () => {
    if (!scannedCode) return;
    const msg = customMessage.trim() || DEFAULT_SCAN_MESSAGE;
    const alreadyHasCode = msg
      .toLowerCase()
      .includes(scannedCode.toLowerCase());
    const finalText = alreadyHasCode ? msg : `${scannedCode} — ${msg}`;
    onSendMessage(finalText);
    onClose();
  };

  const handleCopyCode = async () => {
    if (!scannedCode) return;
    try {
      await navigator.clipboard.writeText(scannedCode);
      setCopiedCode(true);
      setTimeout(() => setCopiedCode(false), 1500);
    } catch {
      // Ignore clipboard failures
    }
  };

  if (!isOpen) return null;

  return (
    <div
      className="fixed inset-0 z-50 bg-slate-950/70 backdrop-blur-xs flex items-end sm:items-center justify-center p-0 sm:p-4"
      role="dialog"
      aria-modal="true"
      aria-label="QR & Barcode Scanner"
    >
      {/* Hidden container strictly for html5-qrcode 1D barcode fallback */}
      <div id={hiddenReaderId} className="hidden" aria-hidden="true" />

      <div className="bg-white w-full sm:max-w-lg rounded-t-2xl sm:rounded-2xl shadow-2xl border border-black/10 overflow-hidden flex flex-col max-h-[92dvh]">
        {/* Header */}
        <div className="px-4 py-3.5 bg-[#075E54] text-white flex items-center justify-between gap-3 shrink-0">
          <div className="flex items-center gap-2.5 min-w-0">
            <div className="w-8 h-8 rounded-lg bg-white/15 flex items-center justify-center shrink-0">
              <ScanBarcode className="w-4 h-4 text-white" />
            </div>
            <div className="min-w-0">
              <h2 className="text-sm font-semibold truncate">
                {phase === 'scanning'
                  ? 'QR Code & Barcode Scanner'
                  : 'Scanned Item Details'}
              </h2>
              <p className="text-[11px] text-emerald-100/90 truncate">
                {phase === 'scanning'
                  ? scanMode === 'plate'
                    ? 'বাংলা নম্বর প্লেট বক্সে রেখে স্ক্যান বাটনে চাপ দিন'
                    : 'ক্যামেরার যেকোনো অংশে QR বা Barcode ধরুন'
                  : 'বিস্তারিত দেখে মেসেজ এডিট করে Send করুন'}
              </p>
            </div>
          </div>

          <button
            type="button"
            onClick={onClose}
            aria-label="Close scanner"
            className="w-8 h-8 rounded-lg hover:bg-white/15 inline-flex items-center justify-center transition-colors shrink-0"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* Body */}
        {phase === 'scanning' ? (
          <div className="p-4 space-y-3 overflow-y-auto">
            {/* Scan Mode Switcher: QR/Barcode vs Bangla Number Plate */}
            <div className="grid grid-cols-2 gap-1 p-1 rounded-xl bg-slate-100 border border-slate-200">
              <button
                type="button"
                onClick={() => {
                  setScanMode('code');
                  setCameraError(null);
                }}
                className={`h-9 px-2.5 rounded-lg text-xs font-semibold inline-flex items-center justify-center gap-1.5 transition-all ${
                  scanMode === 'code'
                    ? 'bg-white text-[#075E54] shadow-xs'
                    : 'text-slate-600 hover:text-slate-900'
                }`}
              >
                <ScanBarcode className="w-3.5 h-3.5" />
                <span>QR / Barcode</span>
              </button>
              <button
                type="button"
                onClick={() => {
                  setScanMode('plate');
                  setCameraError(null);
                }}
                className={`h-9 px-2.5 rounded-lg text-xs font-semibold inline-flex items-center justify-center gap-1.5 transition-all ${
                  scanMode === 'plate'
                    ? 'bg-white text-[#075E54] shadow-xs'
                    : 'text-slate-600 hover:text-slate-900'
                }`}
              >
                <Truck className="w-3.5 h-3.5" />
                <span>Number Plate (বাংলা)</span>
              </button>
            </div>

            {mobileCameraPaused ? (
              <div className="rounded-xl border border-slate-200 bg-slate-50 px-3.5 py-3 flex items-center justify-between gap-3">
                <p className="text-xs text-slate-600 leading-snug">
                  টাইপ করার জন্য মোবাইল ক্যামেরা বন্ধ রাখা হয়েছে।
                </p>
                <button
                  type="button"
                  onClick={() => {
                    manualInputRef.current?.blur();
                    setCameraError(null);
                    setMobileCameraPaused(false);
                  }}
                  className="h-8 px-3 rounded-lg bg-[#075E54] hover:bg-[#064E46] text-white text-[11px] font-semibold inline-flex items-center gap-1.5 shrink-0 transition-colors"
                >
                  <Camera className="w-3.5 h-3.5" />
                  <span>ক্যামেরা চালু করুন</span>
                </button>
              </div>
            ) : null}

            {/* Live Full-Frame HD Video Viewfinder */}
            <div
              onClick={handleTapFocus}
              className={
                mobileCameraPaused
                  ? 'hidden'
                  : 'relative rounded-2xl overflow-hidden bg-slate-950 aspect-[4/3] w-full flex items-center justify-center cursor-crosshair select-none'
              }
            >
              <video
                ref={videoRef}
                playsInline
                muted
                autoPlay
                className="w-full h-full object-cover"
              />

              {/* Frozen captured snapshot so user does not need to keep holding phone steady */}
              {capturedPlatePreview && (
                <img
                  src={capturedPlatePreview}
                  alt="Captured plate"
                  className="absolute inset-0 w-full h-full object-cover z-[5]"
                />
              )}

              {/* Visual guide — relaxed open frame (angled/tilted plates work too!) */}
              {cameraReady && !capturedPlatePreview && (
                <div
                  className="pointer-events-none absolute inset-0 flex flex-col items-center justify-center gap-2"
                  aria-hidden="true"
                >
                  {scanMode === 'plate' ? (
                    <>
                      <div className="relative w-[82%] max-w-[320px] h-28 rounded-xl border border-dashed border-emerald-300/80">
                        <span className="absolute -top-0.5 -left-0.5 w-6 h-6 border-t-[3px] border-l-[3px] border-emerald-400 rounded-tl-xl" />
                        <span className="absolute -top-0.5 -right-0.5 w-6 h-6 border-t-[3px] border-r-[3px] border-emerald-400 rounded-tr-xl" />
                        <span className="absolute -bottom-0.5 -left-0.5 w-6 h-6 border-b-[3px] border-l-[3px] border-emerald-400 rounded-bl-xl" />
                        <span className="absolute -bottom-0.5 -right-0.5 w-6 h-6 border-b-[3px] border-r-[3px] border-emerald-400 rounded-br-xl" />
                      </div>
                      <span className="px-2.5 py-0.5 rounded-md bg-slate-950/65 text-emerald-100 text-[10px] font-medium backdrop-blur-xs">
                        যেভাবে খুশি ধরুন — বাঁকা হলেও পড়বে
                      </span>
                    </>
                  ) : (
                    <div className="relative w-52 h-40">
                      <span className="absolute top-0 left-0 w-7 h-7 border-t-[3px] border-l-[3px] border-emerald-400 rounded-tl-xl" />
                      <span className="absolute top-0 right-0 w-7 h-7 border-t-[3px] border-r-[3px] border-emerald-400 rounded-tr-xl" />
                      <span className="absolute bottom-0 left-0 w-7 h-7 border-b-[3px] border-l-[3px] border-emerald-400 rounded-bl-xl" />
                      <span className="absolute bottom-0 right-0 w-7 h-7 border-b-[3px] border-r-[3px] border-emerald-400 rounded-br-xl" />
                      <span className="absolute left-3 right-3 top-0 h-[2px] bg-emerald-400/90 shadow-[0_0_10px_rgba(52,211,153,0.9)] rounded-full scan-sweep-line" />
                    </div>
                  )}
                </div>
              )}

              {/* Busy overlay while AI reads Bangla plate */}
              {plateScanBusy && (
                <div className="absolute inset-0 bg-slate-950/55 backdrop-blur-[1px] flex flex-col items-center justify-center gap-2 text-white p-4 text-center z-10">
                  <Loader2 className="w-7 h-7 animate-spin text-emerald-400" />
                  <p className="text-xs font-semibold">
                    ছবি তোলা হয়ে গেছে — প্লেট পড়া হচ্ছে
                    {plateElapsedSec > 0 ? ` (${plateElapsedSec}s)` : '...'}
                  </p>
                  <p className="text-[11px] text-emerald-100/90">
                    এখন ফোন নামিয়ে রাখতে পারেন
                  </p>
                </div>
              )}

              {/* Tap-to-focus visual feedback ring */}
              {focusPulse && (
                <span
                  key={focusPulse.key}
                  style={{ left: focusPulse.x - 22, top: focusPulse.y - 22 }}
                  className="pointer-events-none absolute w-11 h-11 rounded-full border-2 border-emerald-300/90 animate-ping"
                  aria-hidden="true"
                />
              )}

              {/* Hardware Torch & Zoom controls when supported by device camera */}
              {cameraReady && (torchSupported || zoomRange) && (
                <div
                  className="absolute bottom-2.5 right-2.5 flex items-center gap-1.5"
                  onClick={(e) => e.stopPropagation()}
                >
                  {zoomRange && (
                    <button
                      type="button"
                      onClick={() => void handleCycleZoom()}
                      title="Zoom camera"
                      className="h-8 px-2.5 rounded-lg bg-slate-950/70 hover:bg-slate-950/90 text-white text-[11px] font-semibold tabular-nums backdrop-blur-xs inline-flex items-center gap-1 transition-colors"
                    >
                      <ZoomIn className="w-3.5 h-3.5" />
                      <span>{zoomLevel.toFixed(zoomLevel % 1 === 0 ? 0 : 1)}x</span>
                    </button>
                  )}
                  {torchSupported && (
                    <button
                      type="button"
                      onClick={() => void handleToggleTorch()}
                      title={torchOn ? 'Turn off flashlight' : 'Turn on flashlight'}
                      aria-label={torchOn ? 'Turn off flashlight' : 'Turn on flashlight'}
                      className={`h-8 w-8 rounded-lg backdrop-blur-xs inline-flex items-center justify-center transition-colors ${
                        torchOn
                          ? 'bg-amber-400 text-slate-950'
                          : 'bg-slate-950/70 hover:bg-slate-950/90 text-white'
                      }`}
                    >
                      {torchOn ? (
                        <FlashlightOff className="w-4 h-4" />
                      ) : (
                        <Flashlight className="w-4 h-4" />
                      )}
                    </button>
                  )}
                </div>
              )}

              {cameraReady && (
                <p className="pointer-events-none absolute bottom-2.5 left-2.5 px-2 py-1 rounded-md bg-slate-950/60 text-white/90 text-[10px] font-medium backdrop-blur-xs">
                  ফোকাস করতে স্ক্রিনে ট্যাপ করুন
                </p>
              )}

              {!cameraReady && !cameraError && (
                <div className="absolute inset-0 flex flex-col items-center justify-center gap-2 text-white/90 bg-slate-900/85 p-4 text-center">
                  <Loader2 className="w-6 h-6 animate-spin text-emerald-400" />
                  <p className="text-xs">হাই-স্পিড ক্যামেরা চালু হচ্ছে...</p>
                </div>
              )}
            </div>

            {cameraError && (
              <div className="p-3 rounded-xl bg-amber-50 border border-amber-200 text-xs text-amber-900 leading-relaxed">
                {cameraError}
              </div>
            )}

            {/* Shutter button for live Number Plate capture */}
            {scanMode === 'plate' && cameraReady && !mobileCameraPaused && (
              <button
                type="button"
                disabled={plateScanBusy || imageScanBusy}
                onClick={() => void handleCaptureLivePlate()}
                className="w-full h-11 px-4 rounded-xl bg-[#075E54] hover:bg-[#064E46] text-white text-sm font-semibold inline-flex items-center justify-center gap-2 shadow-sm transition-colors disabled:opacity-60"
              >
                {plateScanBusy ? (
                  <Loader2 className="w-4 h-4 animate-spin" />
                ) : (
                  <Camera className="w-4 h-4" />
                )}
                <span>
                  {plateScanBusy
                    ? 'প্লেট পড়া হচ্ছে...'
                    : 'নম্বর প্লেট স্ক্যান করুন'}
                </span>
              </button>
            )}

            {/* Upload/Photo Scan from Gallery */}
            <div className="flex flex-wrap items-center gap-2">
              <input
                ref={fileInputRef}
                type="file"
                accept="image/*"
                onChange={handleImageFileScan}
                className="hidden"
              />
              <button
                type="button"
                disabled={imageScanBusy || plateScanBusy}
                onClick={() => fileInputRef.current?.click()}
                className="flex-1 h-10 px-3 rounded-xl border border-slate-200 bg-slate-50 hover:bg-slate-100 text-slate-800 text-xs font-semibold inline-flex items-center justify-center gap-2 transition-colors disabled:opacity-60"
              >
                {imageScanBusy ? (
                  <Loader2 className="w-4 h-4 animate-spin text-[#075E54]" />
                ) : (
                  <ImageUp className="w-4 h-4 text-[#075E54]" />
                )}
                <span>
                  {scanMode === 'plate'
                    ? 'প্লেটের ছবি থেকে স্ক্যান করুন'
                    : 'ছবি থেকে স্ক্যান করুন'}
                </span>
              </button>
            </div>

            {/* Manual Code Entry Fallback */}
            <form
              onSubmit={(e) => {
                e.preventDefault();
                if (manualCode.trim()) {
                  void handleDetectedCode(manualCode.trim(), 'Manual', false);
                }
              }}
              className="pt-2 border-t border-slate-100 flex items-center gap-2"
            >
              <div className="relative flex-1 flex items-center">
                <input
                  ref={manualInputRef}
                  type="text"
                  inputMode={manualKeypadMode}
                  value={manualCode}
                  onFocus={() => {
                    if (isMobileDevice()) {
                      setCameraReady(false);
                      setCameraError(null);
                      setMobileCameraPaused(true);
                    }
                  }}
                  onChange={(e) => setManualCode(e.target.value)}
                  placeholder="অথবা কোড/পার্টস নম্বর লিখুন..."
                  className="w-full h-10 pl-3 pr-12 text-xs sm:text-sm bg-slate-50 border border-slate-200 rounded-xl focus:outline-none focus:border-[#075E54]"
                />
                <button
                  type="button"
                  onClick={() => {
                    const nextMode =
                      manualKeypadMode === 'numeric' ? 'text' : 'numeric';
                    setManualKeypadMode(nextMode);
                    setTimeout(() => manualInputRef.current?.focus(), 0);
                  }}
                  title={
                    manualKeypadMode === 'numeric'
                      ? 'Switch to ABC keyboard'
                      : 'Switch to 123 numeric pad'
                  }
                  className="absolute right-1.5 h-7 px-2 rounded-lg bg-white border border-slate-200 text-[10px] font-bold text-slate-600 hover:bg-slate-100 transition-colors"
                >
                  {manualKeypadMode === 'numeric' ? 'ABC' : '123'}
                </button>
              </div>
              <button
                type="submit"
                disabled={!manualCode.trim()}
                className="h-10 px-3.5 rounded-xl bg-[#075E54] hover:bg-[#064E46] text-white text-xs font-semibold disabled:opacity-50 transition-colors shrink-0"
              >
                Details দেখুন
              </button>
            </form>
          </div>
        ) : (
          <div className="p-4 space-y-3.5 overflow-y-auto">
            {/* Scanned Code Info + Actions */}
            <div className="flex items-center justify-between gap-2 p-3 rounded-xl bg-emerald-50 border border-emerald-200">
              <div className="min-w-0">
                <div className="flex items-center gap-2">
                  <span className="text-[11px] font-semibold uppercase tracking-wide text-emerald-800">
                    {isChassisBarcode(scannedCode)
                      ? 'Vehicle Chassis No'
                      : isVehicleRegCode(scannedCode)
                        ? 'Vehicle Plate No'
                        : 'Scanned Code'}
                  </span>
                  {scannedFormat && (
                    <span className="text-[10px] font-medium px-1.5 py-0.5 rounded bg-emerald-100 text-emerald-800">
                      {scannedFormat}
                    </span>
                  )}
                </div>
                {editingPlate ? (
                  <form
                    onSubmit={(e) => {
                      e.preventDefault();
                      const cleaned = plateDraft.trim().toUpperCase();
                      if (!cleaned) return;
                      setScannedCode(cleaned);
                      setEditingPlate(false);
                      setSuggestedPlates([]);
                      void lookupScannedCode(cleaned, scannedDescription || undefined);
                    }}
                    className="flex items-center gap-1.5 mt-1"
                  >
                    <input
                      type="text"
                      value={plateDraft}
                      onChange={(e) => setPlateDraft(e.target.value)}
                      autoFocus
                      className="flex-1 min-w-0 h-8 px-2.5 rounded-lg bg-white border border-emerald-300 text-xs font-mono font-bold text-slate-900 focus:outline-none focus:ring-2 focus:ring-emerald-500/40"
                      placeholder="e.g. CHATTA METRO-TA-81-4951"
                    />
                    <button
                      type="submit"
                      className="h-8 px-2.5 rounded-lg bg-[#075E54] text-white text-xs font-semibold shrink-0"
                    >
                      খুঁজুন
                    </button>
                  </form>
                ) : (
                  <p className="text-sm font-mono font-bold text-slate-900 break-all mt-0.5">
                    {scannedCode}
                  </p>
                )}
                {scannedDescription && (
                  <p className="text-xs font-medium text-emerald-900 mt-0.5">
                    {scannedDescription}
                  </p>
                )}
              </div>
              <div className="flex flex-nowrap items-center gap-1.5 shrink-0">
                <div className="flex flex-col gap-1">
                  <button
                    type="button"
                    onClick={handleCopyCode}
                    title="Copy Code"
                    className="h-7 px-2.5 rounded-lg bg-white border border-emerald-200 text-emerald-800 hover:bg-emerald-100 text-[11px] font-medium inline-flex items-center justify-center gap-1 whitespace-nowrap transition-colors"
                  >
                    {copiedCode ? (
                      <Check className="w-3 h-3" />
                    ) : (
                      <Copy className="w-3 h-3" />
                    )}
                    <span>{copiedCode ? 'Copied' : 'Copy'}</span>
                  </button>
                  {isVehicleRegCode(scannedCode) && !editingPlate && (
                    <button
                      type="button"
                      onClick={() => {
                        setPlateDraft(scannedCode);
                        setEditingPlate(true);
                      }}
                      title="Fix plate number"
                      className="h-7 px-2.5 rounded-lg bg-white border border-emerald-200 text-emerald-800 hover:bg-emerald-100 text-[11px] font-medium inline-flex items-center justify-center whitespace-nowrap transition-colors"
                    >
                      Edit
                    </button>
                  )}
                </div>
                <button
                  type="button"
                  onClick={handleRescan}
                  title="Scan Another"
                  className="h-8 px-2.5 rounded-lg bg-white border border-emerald-200 text-slate-700 hover:bg-slate-100 text-[11px] font-medium inline-flex items-center justify-center gap-1 whitespace-nowrap transition-colors"
                >
                  <RefreshCw className="w-3 h-3" />
                  <span>Rescan</span>
                </button>
              </div>
            </div>

            {/* Live Database Item Details Preview */}
            <div className="space-y-2">
              <div className="flex items-center justify-between gap-2">
                <div className="flex items-center gap-1.5 text-xs font-semibold text-slate-700">
                  <PackageSearch className="w-4 h-4 text-[#075E54]" />
                  <span>Database Details</span>
                </div>
                {lookupMatches.length > 0 && (
                  <a
                    href={buildWhatsAppShareUrl(
                      formatLookupBatchForWhatsApp(scannedCode, lookupMatches),
                    )}
                    target="_blank"
                    rel="noopener noreferrer"
                    title="Share all details on WhatsApp"
                    className="h-7 px-2.5 rounded-lg bg-[#25D366]/12 hover:bg-[#25D366]/20 border border-[#25D366]/35 text-[#075E54] text-[11px] font-semibold inline-flex items-center gap-1.5 transition-colors shrink-0"
                  >
                    <Share2 className="w-3.5 h-3.5" />
                    <span>
                      {lookupMatches.length > 1
                        ? 'WhatsApp Share All'
                        : 'WhatsApp Share'}
                    </span>
                  </a>
                )}
              </div>

              {lookupLoading ? (
                <div className="p-4 rounded-xl border border-slate-200 bg-slate-50 flex items-center justify-center gap-2 text-xs text-slate-600">
                  <Loader2 className="w-4 h-4 animate-spin text-[#075E54]" />
                  <span>ডাটাবেজ থেকে আইটেমের বিস্তারিত খোঁজা হচ্ছে...</span>
                </div>
              ) : lookupError ? (
                <div className="p-3 rounded-xl border border-amber-200 bg-amber-50 text-xs text-amber-800">
                  {lookupError}
                </div>
              ) : lookupMatches.length === 0 ? (
                <div className="space-y-2">
                  {suggestedPlates.length > 0 && (
                    <div className="p-3 rounded-xl border border-indigo-200 bg-indigo-50/70 space-y-2">
                      <p className="text-[11px] font-bold text-indigo-900">
                        ডাটাবেজে কাছাকাছি মিল পাওয়া গেছে (সঠিক নম্বরটিতে ক্লিক করুন):
                      </p>
                      <div className="space-y-1.5">
                        {suggestedPlates.map((sp) => (
                          <button
                            key={sp.regNo}
                            type="button"
                            onClick={() => {
                              setScannedCode(sp.regNo);
                              setSuggestedPlates([]);
                              void lookupScannedCode(
                                sp.regNo,
                                scannedDescription || undefined,
                              );
                            }}
                            className="w-full text-left px-3 py-2 rounded-lg bg-white hover:bg-indigo-100/60 border border-indigo-200 transition-colors flex items-center justify-between gap-2"
                          >
                            <div className="min-w-0">
                              <div className="text-xs font-mono font-bold text-indigo-950 truncate">
                                {sp.regNo}
                              </div>
                              {(sp.model || sp.customer) && (
                                <div className="text-[10px] text-slate-600 truncate">
                                  {[sp.model, sp.customer].filter(Boolean).join(' · ')}
                                </div>
                              )}
                            </div>
                            <span className="text-[10px] font-semibold px-2 py-0.5 rounded bg-indigo-100 text-indigo-800 shrink-0 tabular-nums">
                              {sp.jobCount} Job{sp.jobCount > 1 ? 's' : ''}
                            </span>
                          </button>
                        ))}
                      </div>
                    </div>
                  )}
                  <div className="p-3.5 rounded-xl border border-slate-200 bg-slate-50 text-xs text-slate-600 leading-relaxed flex flex-col sm:flex-row sm:items-center justify-between gap-2.5">
                    <span>
                      ডাটাবেজে সরাসরি এই কোডের তথ্য খুঁজে পাওয়া যায়নি। তবুও নিচের মেসেজটি দিয়ে চ্যাটবটে জিজ্ঞাসা করতে পারেন।
                    </span>
                    <button
                      type="button"
                      onClick={() =>
                        void lookupScannedCode(
                          scannedCode,
                          scannedDescription || undefined,
                          true,
                        )
                      }
                      className="h-8 px-3 rounded-lg bg-white border border-slate-300 hover:bg-slate-100 text-slate-800 text-[11px] font-semibold inline-flex items-center justify-center gap-1.5 shrink-0 transition-colors"
                    >
                      <RefreshCw className="w-3 h-3" />
                      <span>আবার খুঁজুন</span>
                    </button>
                  </div>
                </div>
              ) : (
                <SheetLookupCards
                  matches={lookupMatches}
                  variant="modal"
                  authUser={authUser}
                  sheetId={sheetId}
                  gid={gid}
                />
              )}
            </div>

            {/* Editable Message Input */}
            <div className="pt-2 border-t border-slate-100 space-y-2">
              <label
                htmlFor={`scan-msg-${uniqueId}`}
                className="block text-xs font-semibold text-slate-700"
              >
                চ্যাটে পাঠানোর মেসেজ (চাইলে পরিবর্তন করে যা খুশি লিখতে পারেন)
              </label>
              <textarea
                id={`scan-msg-${uniqueId}`}
                rows={2}
                value={customMessage}
                onChange={(e) => setCustomMessage(e.target.value)}
                onKeyDown={(e) => {
                  if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
                    e.preventDefault();
                    handleSendToChat();
                  }
                }}
                placeholder={DEFAULT_SCAN_MESSAGE}
                className="w-full px-3 py-2 text-sm bg-slate-50 border border-slate-200 rounded-xl focus:outline-none focus:border-[#075E54] resize-none"
              />
              <p className="text-[11px] text-slate-500">
                চ্যাটে যাবে:{' '}
                <span className="font-medium text-slate-700">
                  {customMessage
                    .trim()
                    .toLowerCase()
                    .includes(scannedCode.toLowerCase())
                    ? customMessage.trim() || DEFAULT_SCAN_MESSAGE
                    : `${scannedCode} — ${customMessage.trim() || DEFAULT_SCAN_MESSAGE}`}
                </span>
              </p>

              <div className="flex items-center gap-2 pt-1">
                <button
                  type="button"
                  onClick={handleRescan}
                  className="h-10 px-3.5 rounded-xl border border-slate-200 bg-white hover:bg-slate-50 text-slate-700 text-xs font-semibold inline-flex items-center gap-1.5 transition-colors"
                >
                  <RefreshCw className="w-3.5 h-3.5" />
                  <span>আবার স্ক্যান</span>
                </button>
                <button
                  type="button"
                  onClick={handleSendToChat}
                  className="flex-1 h-10 px-4 rounded-xl bg-[#075E54] hover:bg-[#064E46] text-white text-xs sm:text-sm font-semibold inline-flex items-center justify-center gap-2 transition-colors shadow-xs"
                >
                  <Send className="w-4 h-4" />
                  <span>Send to Chat</span>
                </button>
              </div>
            </div>
          </div>
        )}
      </div>
    </div>
  );
};
