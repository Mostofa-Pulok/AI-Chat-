import 'dotenv/config';
import express, { type Request, type Response } from 'express';
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { GoogleGenAI, ThinkingLevel } from '@google/genai';
import {
  isVehicleRegCode,
  parseScannedItemCode,
} from './src/lib/scanCodeParser.ts';
import type {
  CashFlowEntry,
  ChatImageItem,
  LookupMatchCategory,
  LookupMatchItem,
} from './src/types.ts';

const GEMINI_MODEL_FALLBACK_ORDER = [
  'gemini-4-hydrogen',
  'gemini-3.8-flash',
  'gemini-3.6-flash',
  'gemini-3-flash',
  'gemini-3.1-flash-lite',
  'gemini-3.5-flash-lite',
] as const;

const modelCooldownUntil = new Map<string, number>();

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const STATE_FILE = path.resolve(__dirname, 'data', 'bot-state.json');

interface BotConfig {
  businessName: string;
  botName: string;
  replyLanguage: 'auto' | 'bn' | 'banglish' | 'en';
  fallbackMessage: string;
  enableAllModelPartsAnalysis?: boolean;
}

interface SheetTab {
  tabName: string;
  gid?: string;
  stockUpdatedAt?: string;
  headers: string[];
  rows: string[][];
}

interface SheetState {
  spreadsheetId: string | null;
  spreadsheetTitle: string;
  sheetTabName: string;
  sourceType: 'demo' | 'oauth' | 'public_url' | 'manual';
  sourceUrl: string | null;
  lastSyncedAt: string;
  headers: string[];
  rows: string[][];
  tabs?: SheetTab[];
}

const DEFAULT_PUBLIC_SHEET_URL =
  'https://docs.google.com/spreadsheets/d/1Jyp2jKEJH9krvXmskvjkORXM4c36DD48185Re8XFQTg/edit';

const DEFAULT_SHEET: SheetState = {
  spreadsheetId: '1Jyp2jKEJH9krvXmskvjkORXM4c36DD48185Re8XFQTg',
  spreadsheetTitle: 'Database',
  sheetTabName: 'All Sheets',
  sourceType: 'public_url',
  sourceUrl: DEFAULT_PUBLIC_SHEET_URL,
  lastSyncedAt: new Date().toISOString(),
  headers: [],
  rows: [],
  tabs: [],
};

const ADMIN_EMAIL = 'mostofarenew@gmail.com';
const SHIPMENT_INFO_ALLOWED_EMAILS = new Set([
  'arif.howladernml@gmail.com',
  'mostofa.ece.ku@gmail.com',
  'mostofarenew@gmail.com',
]);
const CENTRE_AND_SHIPMENT_ONLY_EMAILS = new Set([
  'arif.howladernml@gmail.com',
  'mostofa.ece.ku@gmail.com',
]);
const FIREBASE_CONFIG_FILE = path.resolve(
  __dirname,
  'firebase-applet-config.json',
);

function loadFirebaseConfig(): { apiKey: string; projectId: string } {
  try {
    if (!fs.existsSync(FIREBASE_CONFIG_FILE)) {
      return { apiKey: '', projectId: '' };
    }
    const raw = fs.readFileSync(FIREBASE_CONFIG_FILE, 'utf-8');
    const parsed = JSON.parse(raw);
    return {
      apiKey: typeof parsed?.apiKey === 'string' ? parsed.apiKey.trim() : '',
      projectId:
        typeof parsed?.projectId === 'string' ? parsed.projectId.trim() : '',
    };
  } catch {
    return { apiKey: '', projectId: '' };
  }
}

const { apiKey: FIREBASE_WEB_API_KEY, projectId: FIREBASE_PROJECT_ID } =
  loadFirebaseConfig();

let activeSheet: SheetState = structuredClone(DEFAULT_SHEET);
let lastPublicRefreshMs = 0;
let inFlightPublicRefresh: Promise<void> | null = null;
let chatUsersWebhookUrl = '';

interface PersistedAdminCredential {
  adminId: string;
  saltHex: string;
  hashHex: string;
}

let savedAdminCredential: PersistedAdminCredential | null = null;
const ADMIN_SESSION_TTL_MS = 12 * 60 * 60 * 1000;
const ADMIN_SESSION_SECRET =
  process.env.ADMIN_SESSION_SECRET?.trim() ||
  crypto.randomBytes(32).toString('hex');
const revokedAdminTokenHashes = new Map<string, number>();
const adminLoginAttempts = new Map<
  string,
  { count: number; resetAt: number }
>();

function hashPasswordScrypt(password: string, saltHex: string): string {
  return crypto.scryptSync(password, Buffer.from(saltHex, 'hex'), 64).toString('hex');
}

function safeEqualText(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf-8');
  const bufB = Buffer.from(b, 'utf-8');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function getEnvAdminCredentials(): { adminId: string; password: string } | null {
  const envPass = (process.env.ADMIN_DASHBOARD_PASSWORD ?? '').trim();
  if (!envPass) return null;
  const envId = (process.env.ADMIN_DASHBOARD_ID ?? '').trim() || ADMIN_EMAIL;
  return { adminId: envId, password: envPass };
}

function getAdminAuthConfigState(): {
  needsSetup: boolean;
  source: 'env' | 'claimed' | 'none';
} {
  if (getEnvAdminCredentials()) {
    return { needsSetup: false, source: 'env' };
  }
  if (savedAdminCredential?.hashHex && savedAdminCredential?.saltHex) {
    return { needsSetup: false, source: 'claimed' };
  }
  return { needsSetup: true, source: 'none' };
}

function verifyAdminCredentials(adminId: string, password: string): boolean {
  const cleanId = adminId.trim().toLowerCase();
  if (!cleanId || !password) return false;

  const envCred = getEnvAdminCredentials();
  if (envCred) {
    return (
      safeEqualText(cleanId, envCred.adminId.toLowerCase()) &&
      safeEqualText(password, envCred.password)
    );
  }
  if (!savedAdminCredential) return false;
  const candidateHash = hashPasswordScrypt(
    password,
    savedAdminCredential.saltHex,
  );
  return (
    safeEqualText(cleanId, savedAdminCredential.adminId.toLowerCase()) &&
    safeEqualText(candidateHash, savedAdminCredential.hashHex)
  );
}

function issueAdminSessionToken(adminId: string): {
  token: string;
  expiresAt: number;
} {
  const now = Date.now();
  const expiresAt = now + ADMIN_SESSION_TTL_MS;
  const payload = Buffer.from(
    JSON.stringify({ sub: adminId, iat: now, exp: expiresAt }),
    'utf-8',
  ).toString('base64url');
  const sig = crypto
    .createHmac('sha256', ADMIN_SESSION_SECRET)
    .update(payload)
    .digest('base64url');
  return { token: `${payload}.${sig}`, expiresAt };
}

function getAdminSessionTokenHash(token: string): string {
  return crypto.createHash('sha256').update(token).digest('hex');
}

function verifyAdminSession(req: Request): { adminId: string } | null {
  const rawHeader = req.headers['x-admin-session'];
  const token = typeof rawHeader === 'string' ? rawHeader.trim() : '';
  if (!token || token.length > 2048) return null;

  const dotIdx = token.indexOf('.');
  if (dotIdx <= 0) return null;
  const payload = token.slice(0, dotIdx);
  const sig = token.slice(dotIdx + 1);
  if (!payload || !sig) return null;

  const expectedSig = crypto
    .createHmac('sha256', ADMIN_SESSION_SECRET)
    .update(payload)
    .digest('base64url');
  if (!safeEqualText(sig, expectedSig)) return null;

  const tokenHash = getAdminSessionTokenHash(token);
  const revokedExp = revokedAdminTokenHashes.get(tokenHash);
  if (revokedExp && revokedExp > Date.now()) return null;

  try {
    const parsed = JSON.parse(
      Buffer.from(payload, 'base64url').toString('utf-8'),
    );
    if (
      typeof parsed?.sub !== 'string' ||
      typeof parsed?.exp !== 'number' ||
      parsed.exp <= Date.now()
    ) {
      return null;
    }
    return { adminId: parsed.sub };
  } catch {
    return null;
  }
}

function revokeAdminSessionToken(req: Request): void {
  const rawHeader = req.headers['x-admin-session'];
  const token = typeof rawHeader === 'string' ? rawHeader.trim() : '';
  if (!token) return;
  const now = Date.now();
  for (const [k, exp] of revokedAdminTokenHashes.entries()) {
    if (exp <= now) revokedAdminTokenHashes.delete(k);
  }
  revokedAdminTokenHashes.set(
    getAdminSessionTokenHash(token),
    now + ADMIN_SESSION_TTL_MS,
  );
}

function checkAdminRateLimit(ip: string): {
  allowed: boolean;
  retryAfterSec?: number;
} {
  const now = Date.now();
  const windowMs = 10 * 60 * 1000;
  const entry = adminLoginAttempts.get(ip);
  if (!entry || entry.resetAt <= now) {
    return { allowed: true };
  }
  if (entry.count >= 10) {
    return {
      allowed: false,
      retryAfterSec: Math.max(1, Math.ceil((entry.resetAt - now) / 1000)),
    };
  }
  return { allowed: true };
}

function recordFailedAdminLogin(ip: string): void {
  const now = Date.now();
  const windowMs = 10 * 60 * 1000;
  const entry = adminLoginAttempts.get(ip);
  if (!entry || entry.resetAt <= now) {
    adminLoginAttempts.set(ip, { count: 1, resetAt: now + windowMs });
  } else {
    entry.count += 1;
  }
}

let botConfig: BotConfig = {
  businessName: 'Tata Spare Parts',
  botName: 'Tata Spare Parts',
  replyLanguage: 'auto',
  fallbackMessage:
    'দুঃখিত, এই তথ্যটি আমাদের Database-এ খুঁজে পাওয়া যায়নি। অনুগ্রহ করে আরও নির্দিষ্ট প্রশ্ন করুন অথবা আমাদের সাপোর্ট টিমের সাথে যোগাযোগ করুন।',
  enableAllModelPartsAnalysis: true,
};

function loadPersistedState() {
  try {
    if (!fs.existsSync(STATE_FILE)) return;
    const raw = fs.readFileSync(STATE_FILE, 'utf-8');
    const parsed = JSON.parse(raw);
    if (
      parsed?.sheet &&
      Array.isArray(parsed.sheet.headers) &&
      Array.isArray(parsed.sheet.rows)
    ) {
      activeSheet = parsed.sheet;
    }
    if (parsed?.botConfig && typeof parsed.botConfig.botName === 'string') {
      botConfig = {
        ...parsed.botConfig,
        enableAllModelPartsAnalysis:
          typeof parsed.botConfig.enableAllModelPartsAnalysis === 'boolean'
            ? parsed.botConfig.enableAllModelPartsAnalysis
            : true,
      };
    }
    if (typeof parsed?.chatUsersWebhookUrl === 'string') {
      chatUsersWebhookUrl = parsed.chatUsersWebhookUrl.trim();
    }
    if (
      parsed?.adminCredential &&
      typeof parsed.adminCredential.adminId === 'string' &&
      typeof parsed.adminCredential.saltHex === 'string' &&
      typeof parsed.adminCredential.hashHex === 'string'
    ) {
      savedAdminCredential = {
        adminId: parsed.adminCredential.adminId.trim(),
        saltHex: parsed.adminCredential.saltHex,
        hashHex: parsed.adminCredential.hashHex,
      };
    }
  } catch {
    // Ignore corrupt or unreadable cache and keep defaults
  }
}

function savePersistedState() {
  try {
    const isCloudRun = Boolean(process.env.K_SERVICE);
    const sheetToPersist =
      isCloudRun && activeSheet.sourceType === 'public_url'
        ? { ...activeSheet, headers: [], rows: [], tabs: [] }
        : activeSheet;
    const dir = path.dirname(STATE_FILE);
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }
    fs.writeFileSync(
      STATE_FILE,
      JSON.stringify({
        sheet: sheetToPersist,
        botConfig,
        ...(chatUsersWebhookUrl ? { chatUsersWebhookUrl } : {}),
        ...(savedAdminCredential ? { adminCredential: savedAdminCredential } : {}),
      }),
      'utf-8',
    );
  } catch {
    // Non-fatal if filesystem is read-only
  }
}

loadPersistedState();

let cachedAiClient: GoogleGenAI | null = null;
let cachedAiKey = '';

function getAiClient(): GoogleGenAI | null {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey || apiKey === 'MY_GEMINI_API_KEY') {
    return null;
  }
  if (cachedAiClient && cachedAiKey === apiKey) {
    return cachedAiClient;
  }
  cachedAiKey = apiKey;
  cachedAiClient = new GoogleGenAI({
    apiKey,
    httpOptions: {
      headers: {
        'User-Agent': 'aistudio-build',
      },
    },
  });
  return cachedAiClient;
}

function parseCsv(csvText: string): string[][] {
  const rows: string[][] = [];
  let currentRow: string[] = [];
  let currentCell = '';
  let inQuotes = false;

  for (let i = 0; i < csvText.length; i++) {
    const char = csvText[i];
    const next = csvText[i + 1];

    if (inQuotes) {
      if (char === '"' && next === '"') {
        currentCell += '"';
        i++;
      } else if (char === '"') {
        inQuotes = false;
      } else {
        currentCell += char;
      }
    } else if (char === '"') {
      inQuotes = true;
    } else if (char === ',') {
      currentRow.push(currentCell.trim());
      currentCell = '';
    } else if (char === '\r' && next === '\n') {
      currentRow.push(currentCell.trim());
      if (currentRow.some((cell) => cell.length > 0)) {
        rows.push(currentRow);
      }
      currentRow = [];
      currentCell = '';
      i++;
    } else if (char === '\n' || char === '\r') {
      currentRow.push(currentCell.trim());
      if (currentRow.some((cell) => cell.length > 0)) {
        rows.push(currentRow);
      }
      currentRow = [];
      currentCell = '';
    } else {
      currentCell += char;
    }
  }

  if (currentCell.length > 0 || currentRow.length > 0) {
    currentRow.push(currentCell.trim());
    if (currentRow.some((cell) => cell.length > 0)) {
      rows.push(currentRow);
    }
  }

  return rows;
}

function parsePublicGoogleSheetUrl(rawUrl: string): {
  spreadsheetId: string;
  gid: string | null;
} | null {
  try {
    const parsed = new URL(rawUrl.trim());
    if (parsed.protocol !== 'https:' || parsed.hostname !== 'docs.google.com') {
      return null;
    }
    const idMatch = parsed.pathname.match(
      /^\/spreadsheets\/d\/([a-zA-Z0-9_-]{15,80})/,
    );
    if (!idMatch?.[1]) {
      return null;
    }
    const gidFromQuery = parsed.searchParams.get('gid');
    const gidFromHash = parsed.hash.match(/gid=([0-9]+)/)?.[1] ?? null;
    const gid = gidFromQuery || gidFromHash;
    if (gid && !/^[0-9]+$/.test(gid)) {
      return null;
    }
    return { spreadsheetId: idMatch[1], gid };
  } catch {
    return null;
  }
}

function isAllowedSheetImageUrl(rawUrl: string): URL | null {
  try {
    const trimmed = rawUrl.trim();
    if (!trimmed || trimmed.length > 2048) return null;
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'https:') return null;
    if (parsed.username || parsed.password || parsed.port) return null;

    const host = parsed.hostname.toLowerCase();
    if (
      host === 'docs.google.com' &&
      parsed.pathname.startsWith('/sheets-images-rt/')
    ) {
      return parsed;
    }
    if (/^lh[1-9]\d*(?:-rt)?\.googleusercontent\.com$/i.test(host)) {
      return parsed;
    }
    if (
      host === 'drive.google.com' &&
      (parsed.pathname.startsWith('/uc') ||
        parsed.pathname.startsWith('/thumbnail'))
    ) {
      return parsed;
    }
    return null;
  } catch {
    return null;
  }
}

function normalizeGoogleImageUrl(rawUrl: string): string {
  const unescaped = rawUrl
    .replace(/&amp;/gi, '&')
    .replace(/\\u003d/gi, '=')
    .replace(/\\u0026/gi, '&')
    .trim();
  if (!unescaped) return '';

  const driveFileMatch = unescaped.match(
    /^https:\/\/drive\.google\.com\/file\/d\/([a-zA-Z0-9_-]{10,120})(?:\/|[?#]|$)/i,
  );
  if (driveFileMatch?.[1]) {
    return `https://lh3.googleusercontent.com/d/${driveFileMatch[1]}=w800`;
  }

  const driveOpenMatch = unescaped.match(
    /^https:\/\/drive\.google\.com\/(?:open|uc|thumbnail)\?[^#]*\bid=([a-zA-Z0-9_-]{10,120})/i,
  );
  if (driveOpenMatch?.[1]) {
    return `https://lh3.googleusercontent.com/d/${driveOpenMatch[1]}=w800`;
  }

  const parsed = isAllowedSheetImageUrl(unescaped);
  if (!parsed) return '';

  const host = parsed.hostname.toLowerCase();
  let finalUrl = parsed.toString();
  if (
    (host === 'docs.google.com' &&
      parsed.pathname.startsWith('/sheets-images-rt/')) ||
    /^lh[1-9]\d*(?:-rt)?\.googleusercontent\.com$/i.test(host)
  ) {
    finalUrl = finalUrl.replace(
      /=(?:w\d+(?:-h\d+)?|s\d+)(?:-[a-z0-9-]+)*$/i,
      '=w800',
    );
  }
  return finalUrl;
}

function toProxySheetImageUrl(rawUrl: string): string {
  const normalized = normalizeGoogleImageUrl(rawUrl);
  if (!normalized) return '';
  return `/api/sheet-image?url=${encodeURIComponent(normalized)}`;
}

function tabNeedsImageEnrichment(tabName: string, headers: string[]): boolean {
  if (/item\s*details/i.test(tabName)) return true;
  return headers.some((h) =>
    /^(?:image|img|photo|pic|picture|images)$/i.test(h.trim()),
  );
}

function decodeBasicHtmlEntities(text: string): string {
  return text
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/&nbsp;/gi, ' ');
}

function stripHtmlTags(html: string): string {
  return decodeBasicHtmlEntities(html.replace(/<[^>]+>/g, ' '))
    .replace(/\s+/g, ' ')
    .trim();
}

async function enrichTabImagesFromHtmlView(
  spreadsheetId: string,
  gid: string | null,
  headers: string[],
  rows: string[][],
): Promise<string[][]> {
  if (rows.length === 0) return rows;

  const imgColIdx = headers.findIndex((h) =>
    /^(?:image|img|photo|pic|picture|images)$/i.test(h.trim()),
  );
  if (imgColIdx === -1) return rows;

  const codeColIdx = headers.findIndex((h) =>
    /^(?:item\s*code|itemcode|itemcode\/?\s*parts?\s*number|code)$/i.test(
      h.trim(),
    ),
  );

  // Start by normalizing any direct URLs already present in CSV cells
  const enrichedRows = rows.map((row) => {
    const next = [...row];
    const existing = next[imgColIdx] ?? '';
    if (existing) {
      const normalized = normalizeGoogleImageUrl(existing);
      if (normalized) next[imgColIdx] = normalized;
    }
    return next;
  });

  const missingAnyImage = enrichedRows.some(
    (r) => !normalizeGoogleImageUrl(r[imgColIdx] ?? ''),
  );
  if (!missingAnyImage) return enrichedRows;

  try {
    const htmlUrl = new URL(
      `https://docs.google.com/spreadsheets/d/${spreadsheetId}/htmlview/sheet`,
    );
    htmlUrl.searchParams.set('headers', 'true');
    if (gid) htmlUrl.searchParams.set('gid', gid);

    const response = await fetch(htmlUrl.toString(), {
      headers: { Accept: 'text/html' },
      signal: AbortSignal.timeout(15000),
    });
    if (!response.ok) return enrichedRows;

    const html = await response.text();
    const trMatches = html.match(/<tr\b[\s\S]*?<\/tr>/gi) || [];
    if (trMatches.length === 0) return enrichedRows;

    interface HtmlRowData {
      texts: string[];
      imgUrl: string;
    }

    const parsedHtmlRows: HtmlRowData[] = [];
    for (const tr of trMatches) {
      if (/freezebar-cell/i.test(tr)) continue;
      const tdMatches = tr.match(/<td\b[\s\S]*?<\/td>/gi);
      if (!tdMatches || tdMatches.length === 0) continue;

      const texts = tdMatches.map((td) => stripHtmlTags(td));
      const hasAnyTextOrImg =
        texts.some((t) => t.length > 0) || /<img\b/i.test(tr);
      if (!hasAnyTextOrImg) continue;

      let imgUrl = '';
      const targetTd = tdMatches[imgColIdx] ?? '';
      const tdImgMatch = targetTd.match(/<img\b[^>]*\bsrc=["']([^"']+)["']/i);
      if (tdImgMatch?.[1]) {
        imgUrl = normalizeGoogleImageUrl(tdImgMatch[1]);
      }
      if (!imgUrl) {
        const anyImgMatch = tr.match(/<img\b[^>]*\bsrc=["']([^"']+)["']/i);
        if (anyImgMatch?.[1]) {
          imgUrl = normalizeGoogleImageUrl(anyImgMatch[1]);
        }
      }

      parsedHtmlRows.push({ texts, imgUrl });
    }

    if (parsedHtmlRows.length === 0) return enrichedRows;

    // Locate header row index in HTML rows
    const normalizedFirstHeader = (headers[0] ?? '').trim().toLowerCase();
    const normalizedCodeHeader =
      codeColIdx !== -1 ? (headers[codeColIdx] ?? '').trim().toLowerCase() : '';
    let dataStartIdx = 0;
    for (let i = 0; i < Math.min(6, parsedHtmlRows.length); i++) {
      const rowTextsLower = parsedHtmlRows[i].texts.map((t) =>
        t.trim().toLowerCase(),
      );
      if (
        (normalizedCodeHeader &&
          rowTextsLower[codeColIdx] === normalizedCodeHeader) ||
        (normalizedFirstHeader &&
          rowTextsLower[0] === normalizedFirstHeader &&
          rowTextsLower.some((t) => /^(?:image|img|photo|pic|picture)$/i.test(t)))
      ) {
        dataStartIdx = i + 1;
        break;
      }
    }

    const htmlDataRows = parsedHtmlRows.slice(dataStartIdx);
    const imagesByCodeQueue = new Map<string, string[]>();
    for (const hRow of htmlDataRows) {
      if (!hRow.imgUrl || codeColIdx === -1) continue;
      const code = (hRow.texts[codeColIdx] ?? '').trim().toUpperCase();
      if (!code) continue;
      const q = imagesByCodeQueue.get(code) ?? [];
      q.push(hRow.imgUrl);
      imagesByCodeQueue.set(code, q);
    }

    for (let r = 0; r < enrichedRows.length; r++) {
      const row = enrichedRows[r];
      if (normalizeGoogleImageUrl(row[imgColIdx] ?? '')) continue;

      let matchedImg = '';
      if (codeColIdx !== -1) {
        const code = (row[codeColIdx] ?? '').trim().toUpperCase();
        const q = code ? imagesByCodeQueue.get(code) : undefined;
        if (q && q.length > 0) {
          matchedImg = q.shift()!;
        }
      }

      if (!matchedImg && htmlDataRows[r]?.imgUrl) {
        matchedImg = htmlDataRows[r].imgUrl;
      }

      if (matchedImg) {
        row[imgColIdx] = matchedImg;
      }
    }
  } catch {
    // Non-fatal: keep CSV rows if htmlview image enrichment fails
  }

  return enrichedRows;
}

async function fetchPublicSheetCsv(
  spreadsheetId: string,
  gid: string | null,
): Promise<{ headers: string[]; rows: string[][]; stockUpdatedAt?: string }> {
  const exportUrl = new URL(
    `https://docs.google.com/spreadsheets/d/${spreadsheetId}/export`,
  );
  exportUrl.searchParams.set('format', 'csv');
  if (gid) {
    exportUrl.searchParams.set('gid', gid);
  }

  for (let attempt = 0; attempt < 2; attempt++) {
    let response: globalThis.Response;
    try {
      response = await fetch(exportUrl.toString(), {
        headers: { Accept: 'text/csv' },
        signal: AbortSignal.timeout(25000),
      });
    } catch (fetchErr) {
      if (attempt === 0) {
        await new Promise((r) => setTimeout(r, 500));
        continue;
      }
      throw fetchErr;
    }

    if (!response.ok) {
      throw new Error(
        `Could not access public Google Sheet (HTTP ${response.status}). Make sure Link Sharing is set to "Anyone with the link can view" or use Google Sign-In.`,
      );
    }

    const contentType = response.headers.get('content-type') || '';
    let bodyText = '';
    try {
      bodyText = await response.text();
    } catch (readErr) {
      if (attempt === 0) {
        await new Promise((r) => setTimeout(r, 500));
        continue;
      }
      throw readErr;
    }
    if (
      contentType.includes('text/html') ||
      bodyText.trim().startsWith('<!DOCTYPE')
    ) {
      throw new Error(
        'This Google Sheet is private. Either set sharing to "Anyone with the link can view" or connect with your Google Account.',
      );
    }

    const matrix = parseCsv(bodyText);
    if (matrix.length === 0) {
      throw new Error('The selected Google Sheet appears to be empty.');
    }

    // Handle sheets where row 1 is a banner/date/helper-index row
    // (e.g. ",Last Update-,,03-Dec-2026, 10:29 AM", ",,2-Dec-2026,,,", or "26-Dec-2026,,9,,,4,5,6,,2,8,3,1,,")
    // and real headers start on row 2+
    let headerRowIdx = 0;
    let stockUpdatedAt: string | undefined;
    const nonEmptyCount = (row: string[]) =>
      row.filter((cell) => cell.trim().length > 0).length;
    const cleanMeta = (val: string | undefined) => {
      const v = (val ?? '').replace(/\s+/g, ' ').trim();
      if (
        !v ||
        /^loading\.{0,3}$/i.test(v) ||
        /^#(?:REF|N\/A|ERROR|VALUE|NAME)\!?$/i.test(v) ||
        /^last\s*update[-:\s]*$/i.test(v)
      ) {
        return '';
      }
      return v;
    };
    const isMetaOrIndexCell = (val: string) => {
      const v = val.trim();
      if (!v) return true;
      if (/^loading\.{0,3}$/i.test(v)) return true;
      if (/^#(?:REF|N\/A|ERROR|VALUE|NAME)\!?$/i.test(v)) return true;
      if (/^last\s*update[-:\s]*$/i.test(v)) return true;
      if (/^\d+(?:\.\d+)?$/.test(v)) return true;
      if (
        /^\d{1,4}[-/.](?:[a-z]{3,9}|\d{1,2})[-/.]\d{1,4}(?:[,\s]+\d{1,2}:\d{2}(?:\s*(?:am|pm))?)?$/i.test(
          v,
        )
      ) {
        return true;
      }
      if (/^\d{1,2}:\d{2}(?:\s*(?:am|pm))?$/i.test(v)) return true;
      return false;
    };
    const headerKeywordRe =
      /item\s*code|itemcode|sales\s*order|description|discription|job\s*card|chassis|shipment\s*number|delivery\s*(?:number|date|qty)|invoice\s*(?:number|date|qty)|pts\s*price|mrp\s*price|\bqty\b|\bsl\b/i;

    const firstRowCount = nonEmptyCount(matrix[0]);
    const firstRowLooksLikeBanner =
      firstRowCount <= 3 ||
      (firstRowCount > 0 && matrix[0].every((cell) => isMetaOrIndexCell(cell)));
    if (firstRowLooksLikeBanner && matrix.length > 1) {
      let bestIdx = 0;
      let bestCount = firstRowCount;
      for (let i = 1; i < Math.min(5, matrix.length); i++) {
        const c = nonEmptyCount(matrix[i]);
        const keywordHits = matrix[i].filter((cell) =>
          headerKeywordRe.test(cell.trim()),
        ).length;
        if (
          c >= 4 &&
          (c > bestCount || (firstRowCount > 3 && keywordHits >= 2))
        ) {
          bestCount = c;
          bestIdx = i;
          break;
        }
      }
      headerRowIdx = bestIdx;

      if (headerRowIdx > 0) {
        const looksLikeDateTime = (v: string) =>
          /\d/.test(v) &&
          (/[-/:.]/.test(v) ||
            /\b(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec|am|pm)\b/i.test(
              v,
            ));
        // Current Stock / Tongi_Stock store update time in D1, Centre Wise Information in C1, Shipment Information in A1
        const preferredSlots = [
          cleanMeta(matrix[0]?.[3]),
          cleanMeta(matrix[0]?.[2]),
          cleanMeta(matrix[0]?.[0]),
        ];
        stockUpdatedAt =
          preferredSlots.find((v) => looksLikeDateTime(v)) ||
          matrix[0]
            .map((c) => cleanMeta(c))
            .find((v) => looksLikeDateTime(v)) ||
          preferredSlots.find((v) => /\d/.test(v)) ||
          matrix[0].map((c) => cleanMeta(c)).find((v) => /\d/.test(v)) ||
          undefined;
      }
    }

    const headers = matrix[headerRowIdx].map(
      (h, i) => h.replace(/\s+/g, ' ').trim() || `Column ${i + 1}`,
    );
    const rows = matrix
      .slice(headerRowIdx + 1, headerRowIdx + 100001)
      .map((row) =>
        headers.map((_, colIdx) =>
          (row[colIdx] ?? '').replace(/\r?\n+/g, ' ').trim(),
        ),
      );

    // Detect transient Google Sheets IMPORTRANGE recalculation ("Loading...")
    const loadingRowCount = rows
      .slice(0, 5)
      .filter((r) => /^loading\.{0,3}$/i.test(r[0] ?? '')).length;
    const hasRealRows = rows.some((r) => {
      const c0 = (r[0] ?? '').trim();
      const c1 = (r[1] ?? '').trim();
      return Boolean((c0 && !/^loading/i.test(c0)) || c1);
    });
    if (loadingRowCount > 0 && !hasRealRows) {
      if (attempt === 0) {
        await new Promise((r) => setTimeout(r, 1800));
        continue;
      }
      throw new Error('Google Sheet tab is temporarily recalculating (Loading...).');
    }

    return { headers, rows, ...(stockUpdatedAt ? { stockUpdatedAt } : {}) };
  }

  throw new Error('Could not read Google Sheet CSV.');
}

const publicSheetCache = new Map<
  string,
  { sheet: SheetState; fetchedAt: number }
>();

function decodeJsStringEscapes(input: string): string {
  return input
    .replace(/\\x([0-9a-fA-F]{2})/g, (_m, hex) =>
      String.fromCharCode(parseInt(hex, 16)),
    )
    .replace(/\\u([0-9a-fA-F]{4})/g, (_m, hex) =>
      String.fromCharCode(parseInt(hex, 16)),
    )
    .replace(/\\"/g, '"')
    .replace(/\\\\/g, '\\')
    .trim();
}

function getTotalRowCount(sheet: SheetState): number {
  if (Array.isArray(sheet.tabs) && sheet.tabs.length > 0) {
    return sheet.tabs.reduce((sum, tab) => sum + tab.rows.length, 0);
  }
  return sheet.rows.length;
}

async function discoverPublicSheetTabs(
  spreadsheetId: string,
): Promise<{ title: string; tabs: Array<{ name: string; gid: string }> }> {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const htmlUrl = `https://docs.google.com/spreadsheets/d/${spreadsheetId}/htmlview`;
      const response = await fetch(htmlUrl, {
        headers: { Accept: 'text/html' },
        signal: AbortSignal.timeout(15000),
      });
      if (!response.ok) {
        if (attempt === 0) {
          await new Promise((r) => setTimeout(r, 350));
          continue;
        }
        return { title: 'Public Google Sheet', tabs: [] };
      }
      const html = await response.text();

      let title = 'Public Google Sheet';
      const titleMatch = html.match(/<title>([\s\S]*?)<\/title>/i);
      if (titleMatch?.[1]) {
        const cleaned = titleMatch[1]
          .replace(/\s*-\s*Google\s+[^\n<]+$/i, '')
          .trim();
        if (cleaned && !cleaned.toLowerCase().includes('sign in')) {
          title = cleaned;
        }
      }

      const tabs: Array<{ name: string; gid: string }> = [];
      const seenGids = new Set<string>();
      const tabRegex =
        /items\.push\(\{name:\s*"((?:[^"\\]|\\.)*)"[^}]*?gid:\s*"([0-9]+)"/g;
      let match: RegExpExecArray | null;
      while ((match = tabRegex.exec(html)) !== null) {
        const name = decodeJsStringEscapes(match[1]) || `Sheet ${tabs.length + 1}`;
        const gid = match[2];
        if (!seenGids.has(gid)) {
          seenGids.add(gid);
          tabs.push({ name, gid });
        }
        if (tabs.length >= 25) break;
      }

      if (tabs.length > 0 || attempt === 1) {
        return { title, tabs };
      }
      await new Promise((r) => setTimeout(r, 350));
    } catch {
      if (attempt === 0) {
        await new Promise((r) => setTimeout(r, 350));
        continue;
      }
      return { title: 'Public Google Sheet', tabs: [] };
    }
  }
  return { title: 'Public Google Sheet', tabs: [] };
}

async function fetchAllPublicSheetTabs(
  spreadsheetId: string,
  preferredGid: string | null,
): Promise<{
  spreadsheetTitle: string;
  sheetTabName: string;
  headers: string[];
  rows: string[][];
  tabs: SheetTab[];
}> {
  const discovered = await discoverPublicSheetTabs(spreadsheetId);

  if (discovered.tabs.length > 0) {
    const tabResults = new Map<string, SheetTab>();
    const failedTabs: Array<{ name: string; gid: string }> = [];
    const batchSize = 3;
    for (let i = 0; i < discovered.tabs.length; i += batchSize) {
      const batch = discovered.tabs.slice(i, i + batchSize);
      await Promise.all(
        batch.map(async (tab) => {
          try {
            const { headers, rows, stockUpdatedAt } = await fetchPublicSheetCsv(
              spreadsheetId,
              tab.gid,
            );
            if (headers.length > 0) {
              const finalRows = tabNeedsImageEnrichment(tab.name, headers)
                ? await enrichTabImagesFromHtmlView(
                    spreadsheetId,
                    tab.gid,
                    headers,
                    rows,
                  )
                : rows;
              tabResults.set(tab.gid, {
                tabName: tab.name,
                gid: tab.gid,
                ...(stockUpdatedAt ? { stockUpdatedAt } : {}),
                headers,
                rows: finalRows,
              });
            }
          } catch {
            failedTabs.push(tab);
          }
        }),
      );
    }

    // Retry any transiently failed tabs once sequentially so no small tab (e.g. Man Power) is dropped
    for (const tab of failedTabs) {
      try {
        const { headers, rows, stockUpdatedAt } = await fetchPublicSheetCsv(
          spreadsheetId,
          tab.gid,
        );
        if (headers.length > 0) {
          const finalRows = tabNeedsImageEnrichment(tab.name, headers)
            ? await enrichTabImagesFromHtmlView(
                spreadsheetId,
                tab.gid,
                headers,
                rows,
              )
            : rows;
          tabResults.set(tab.gid, {
            tabName: tab.name,
            gid: tab.gid,
            ...(stockUpdatedAt ? { stockUpdatedAt } : {}),
            headers,
            rows: finalRows,
          });
        }
      } catch {
        // Ignore permanently inaccessible tab
      }
    }

    const loadedTabs = discovered.tabs
      .map((tab) => tabResults.get(tab.gid))
      .filter((t): t is SheetTab => Boolean(t));

    if (loadedTabs.length > 0) {
      const primaryTab =
        (preferredGid
          ? loadedTabs.find((t) => t.gid === preferredGid)
          : undefined) || loadedTabs[0];

      const sheetTabName =
        loadedTabs.length > 1
          ? `All ${loadedTabs.length} Sheets (${loadedTabs.map((t) => t.tabName).join(', ')})`
          : loadedTabs[0].tabName;

      return {
        spreadsheetTitle: discovered.title,
        sheetTabName,
        headers: primaryTab.headers,
        rows: primaryTab.rows,
        tabs: loadedTabs,
      };
    }
  }

  const { headers, rows, stockUpdatedAt } = await fetchPublicSheetCsv(
    spreadsheetId,
    preferredGid,
  );
  const singleTabName = preferredGid ? `gid=${preferredGid}` : 'Default Tab';
  const finalRows = tabNeedsImageEnrichment(singleTabName, headers)
    ? await enrichTabImagesFromHtmlView(
        spreadsheetId,
        preferredGid,
        headers,
        rows,
      )
    : rows;
  return {
    spreadsheetTitle: discovered.title,
    sheetTabName: singleTabName,
    headers,
    rows: finalRows,
    tabs: [
      {
        tabName: singleTabName,
        ...(preferredGid ? { gid: preferredGid } : {}),
        ...(stockUpdatedAt ? { stockUpdatedAt } : {}),
        headers,
        rows: finalRows,
      },
    ],
  };
}

async function ensurePublicSheetById(
  spreadsheetId: string,
  gid: string | null,
): Promise<SheetState> {
  if (!/^[a-zA-Z0-9_-]{15,80}$/.test(spreadsheetId)) {
    throw new Error('Invalid Google Sheet ID.');
  }
  if (gid && !/^[0-9]+$/.test(gid)) {
    throw new Error('Invalid sheet gid.');
  }

  const cacheKey = `${spreadsheetId}:all`;
  const cached = publicSheetCache.get(cacheKey);
  const cachedTabs = cached?.sheet.tabs ?? [];
  const cachedHasCommonTabs =
    cachedTabs.some((t) => isAlternativeCodeTabName(t.tabName) && t.rows.length > 0) &&
    cachedTabs.some((t) => isCentreWiseInfoTabName(t.tabName) && t.rows.length > 0);
  if (
    cached &&
    Date.now() - cached.fetchedAt < (cachedHasCommonTabs ? 60_000 : 5_000)
  ) {
    return cached.sheet;
  }

  const loaded = await fetchAllPublicSheetTabs(spreadsheetId, gid);
  const prevTabs =
    cachedTabs.length > 0
      ? cachedTabs
      : activeSheet.spreadsheetId === spreadsheetId &&
          Array.isArray(activeSheet.tabs)
        ? activeSheet.tabs
        : [];
  const prevByKey = new Map(prevTabs.map((t) => [t.gid || t.tabName, t]));
  const hasNamedLoadedTabs = loaded.tabs.some(
    (t) => t.tabName !== 'Default Tab',
  );
  const stabilizedLoaded = loaded.tabs.map((newTab) => {
    const prev = prevByKey.get(newTab.gid || newTab.tabName);
    if (prev && newTab.rows.length <= 5 && prev.rows.length > 20) {
      return prev;
    }
    if (prev?.stockUpdatedAt && !newTab.stockUpdatedAt) {
      return { ...newTab, stockUpdatedAt: prev.stockUpdatedAt };
    }
    return newTab;
  });
  const loadedKeys = new Set(stabilizedLoaded.map((t) => t.gid || t.tabName));
  const mergedTabs = [
    ...stabilizedLoaded,
    ...prevTabs.filter(
      (t) =>
        !(hasNamedLoadedTabs && t.tabName === 'Default Tab') &&
        !loadedKeys.has(t.gid || t.tabName) &&
        t.rows.length > 0,
    ),
  ];
  const primaryTab =
    (gid ? mergedTabs.find((t) => t.gid === gid) : undefined) || mergedTabs[0];
  const sheetTabName =
    mergedTabs.length > 1
      ? `All ${mergedTabs.length} Sheets (${mergedTabs.map((t) => t.tabName).join(', ')})`
      : (mergedTabs[0]?.tabName ?? loaded.sheetTabName);

  const loadedSheet: SheetState = {
    spreadsheetId,
    spreadsheetTitle: loaded.spreadsheetTitle,
    sheetTabName,
    sourceType: 'public_url',
    sourceUrl: `https://docs.google.com/spreadsheets/d/${spreadsheetId}/edit`,
    lastSyncedAt: new Date().toISOString(),
    headers: primaryTab?.headers ?? loaded.headers,
    rows: primaryTab?.rows ?? loaded.rows,
    tabs: mergedTabs,
  };
  publicSheetCache.set(cacheKey, { sheet: loadedSheet, fetchedAt: Date.now() });
  return loadedSheet;
}

async function refreshPublicSheetIfNeeded(force = false): Promise<void> {
  if (activeSheet.sourceType !== 'public_url' || !activeSheet.sourceUrl) {
    return;
  }

  const hasOnlyFallbackTab =
    Array.isArray(activeSheet.tabs) &&
    activeSheet.tabs.length <= 1 &&
    activeSheet.tabs[0]?.tabName === 'Default Tab';
  const needsInitialRows =
    getTotalRowCount(activeSheet) === 0 ||
    !Array.isArray(activeSheet.tabs) ||
    activeSheet.tabs.length === 0 ||
    hasOnlyFallbackTab;
  const isStale = Date.now() - lastPublicRefreshMs >= 60_000;
  if (!force && !needsInitialRows && !isStale) {
    return;
  }

  if (inFlightPublicRefresh) {
    if (force || needsInitialRows) {
      await inFlightPublicRefresh;
    }
    return;
  }

  const parsed = parsePublicGoogleSheetUrl(activeSheet.sourceUrl);
  if (!parsed) return;

  inFlightPublicRefresh = (async () => {
    try {
      const loaded = await fetchAllPublicSheetTabs(
        parsed.spreadsheetId,
        parsed.gid,
      );
      const prevTabs = Array.isArray(activeSheet.tabs) ? activeSheet.tabs : [];
      const prevByKey = new Map(
        prevTabs.map((t) => [t.gid || t.tabName, t]),
      );
      const prevHasNamedTabs = prevTabs.some(
        (t) => t.tabName !== 'Default Tab' && t.rows.length > 0,
      );
      const loadedOnlyFallback =
        loaded.tabs.length <= 1 && loaded.tabs[0]?.tabName === 'Default Tab';
      const hasNamedLoadedTabs = loaded.tabs.some(
        (t) => t.tabName !== 'Default Tab',
      );
      const incomingTabs =
        loadedOnlyFallback && prevHasNamedTabs ? [] : loaded.tabs;
      const stabilizedLoaded = incomingTabs.map((newTab) => {
        const prev = prevByKey.get(newTab.gid || newTab.tabName);
        if (
          prev &&
          prev.rows.length > 20 &&
          newTab.rows.length < Math.min(20, Math.floor(prev.rows.length * 0.1))
        ) {
          return prev;
        }
        if (prev?.stockUpdatedAt && !newTab.stockUpdatedAt) {
          return { ...newTab, stockUpdatedAt: prev.stockUpdatedAt };
        }
        return newTab;
      });
      const loadedGids = new Set(
        stabilizedLoaded.map((t) => t.gid || t.tabName),
      );
      const mergedTabs = [
        ...stabilizedLoaded,
        ...prevTabs.filter(
          (t) =>
            !(hasNamedLoadedTabs && t.tabName === 'Default Tab') &&
            !loadedGids.has(t.gid || t.tabName) &&
            t.rows.length > 0,
        ),
      ];
      if (mergedTabs.length > 0) {
        const computedTabName =
          mergedTabs.length > 1
            ? `All ${mergedTabs.length} Sheets (${mergedTabs.map((t) => t.tabName).join(', ')})`
            : mergedTabs[0].tabName;
        activeSheet = {
          ...activeSheet,
          spreadsheetId: parsed.spreadsheetId,
          spreadsheetTitle: loaded.spreadsheetTitle || activeSheet.spreadsheetTitle,
          sheetTabName: computedTabName,
          headers: mergedTabs[0]?.headers ?? loaded.headers,
          rows: mergedTabs[0]?.rows ?? loaded.rows,
          tabs: mergedTabs,
          lastSyncedAt: new Date().toISOString(),
        };
      }
      const hasCommonCoreTabs =
        mergedTabs.some(
          (t) => isAlternativeCodeTabName(t.tabName) && t.rows.length > 0,
        ) &&
        mergedTabs.some(
          (t) => isCentreWiseInfoTabName(t.tabName) && t.rows.length > 0,
        );
      if (hasCommonCoreTabs) {
        lastPublicRefreshMs = Date.now();
      } else if (mergedTabs.length > 0 && lastPublicRefreshMs === 0) {
        // Keep timestamp stale so next lookup retries right away for missing common tabs
        lastPublicRefreshMs = Date.now() - 55_000;
      }
      if (needsInitialRows && mergedTabs.length > 0) {
        savePersistedState();
      }
    } catch {
      // Keep existing cached rows if transient refresh fails
    } finally {
      inFlightPublicRefresh = null;
    }
  })();

  // Block only on cold start or explicit reset; otherwise refresh in background so chat replies are instant
  if (force || needsInitialRows) {
    await inFlightPublicRefresh;
  }
}

function extractSearchTokens(text: string): string[] {
  const normalized = text
    .toLowerCase()
    .replace(/[#@.,!?;:'"()[\]{}]/g, ' ')
    .trim();
  const stopWords = new Set([
    'the', 'is', 'are', 'was', 'were', 'what', 'which', 'who', 'how', 'much', 'many',
    'for', 'and', 'with', 'can', 'you', 'tell', 'me', 'give', 'show', 'list', 'find',
    'about', 'check', 'need', 'want', 'price', 'offer', 'regular', 'mrp', 'otc', 'pts',
    'part', 'parts', 'item', 'items', 'code', 'details', 'detail', 'info', 'information',
    'number', 'stock', 'status', 'tab', 'sheet', 'page', 'data', 'record', 'row',
    'ki', 'koto', 'ache', 'ase', 'achhe', 'er', 'ta', 'ti', 'te', 'ke', 'ra', 'to', 'na',
    'ni', 'ar', 'je', 'ei', 'oi', 'se', 'uni', 'ini', 'tar', 'tader', 'keu', 'kew',
    'tumi', 'tomi', 'amar', 'amake', 'apnar', 'apni', 'vai', 'bhai', 'hello', 'hi',
    'please', 'dam', 'tk', 'taka', 'dekhao', 'dekho', 'dekhun', 'dekhben', 'dewa',
    'dao', 'dow', 'bolen', 'bolo', 'chino', 'cheno', 'chinchen', 'chenen', 'jani',
    'jano', 'janen', 'jante', 'chai', 'chay', 'lagbe', 'hobe', 'hoy', 'hoye', 'korte',
    'korbe', 'kore', 'koren', 'korun', 'aktu', 'ektu', 'valo', 'bhalo', 'sob', 'gulo',
    'somporke', 'bistarito', 'tottho', 'niye', 'নাই', 'নেই', 'কি', 'কী', 'কত', 'আছে',
    'এর', 'ভাই', 'দাম', 'টাকা', 'বিস্তারিত', 'তথ্য', 'দাও', 'দেখাও', 'দেখো', 'দেখুন',
    'ভালো', 'করে', 'চিনো', 'চেনেন', 'ট্যাব', 'লিস্ট', 'সিট', 'শীট', 'কে', 'তুমি',
    'তাকে', 'তার', 'জানতে', 'চাই', 'আমাকে', 'একটু',
  ]);
  const tokens = normalized
    .split(/\s+/)
    .filter((tok) => tok.length >= 2 && !stopWords.has(tok));
  return Array.from(new Set(tokens));
}

function isItemDetailsInfoTabName(tabName: string): boolean {
  return /item\s*details/i.test(tabName.trim());
}

interface ItemDetailsMapEntry {
  tabName: string;
  rowNum: number;
  itemCode: string;
  description: string;
  imageUrl: string;
  model: string;
  remark: string;
}

function buildItemDetailsMapFromSheet(
  targetSheet: SheetState,
): Map<string, ItemDetailsMapEntry> {
  const map = new Map<string, ItemDetailsMapEntry>();
  const tabs = getEffectiveSheetTabs(targetSheet);
  for (const tab of tabs) {
    if (!isItemDetailsInfoTabName(tab.tabName)) continue;
    const h = tab.headers;
    const codeIdx = h.findIndex((c) =>
      /^(?:item\s*code|itemcode|itemcode\/?\s*parts?\s*number|code)$/i.test(
        c.trim(),
      ),
    );
    const descIdx = h.findIndex((c) =>
      /^(?:discription|description|part\s*name|name)$/i.test(c.trim()),
    );
    const imgIdx = h.findIndex((c) =>
      /^(?:image|img|photo|pic|picture|images)$/i.test(c.trim()),
    );
    const modelIdx = h.findIndex((c) =>
      /^(?:model|model\s*\(pts\))$/i.test(c.trim()),
    );
    const remarkIdx = h.findIndex((c) =>
      /^(?:remark|remarks|note|notes|details|work|function)$/i.test(c.trim()),
    );
    if (codeIdx === -1) continue;

    for (let r = 0; r < tab.rows.length; r++) {
      const row = tab.rows[r];
      const itemCode = (row[codeIdx] ?? '').replace(/\r?\n+/g, ' ').trim();
      if (!itemCode) continue;
      const key = itemCode.toUpperCase();
      if (map.has(key)) continue;
      const rawImg = imgIdx !== -1 ? (row[imgIdx] ?? '').trim() : '';
      const imageUrl = rawImg ? toProxySheetImageUrl(rawImg) : '';
      map.set(key, {
        tabName: tab.tabName,
        rowNum: r + 1,
        itemCode,
        description: descIdx !== -1 ? (row[descIdx] ?? '').trim() : '',
        imageUrl,
        model: modelIdx !== -1 ? (row[modelIdx] ?? '').trim() : '',
        remark: remarkIdx !== -1 ? (row[remarkIdx] ?? '').trim() : '',
      });
    }
  }
  return map;
}

function findMentionedTabIndices(
  tabs: SheetTab[],
  queryText: string,
): Set<number> {
  const qLower = queryText.toLowerCase();
  const qCompact = qLower.replace(/[^a-z0-9\u0980-\u09ff]+/g, '');
  const matched = new Set<number>();

  for (let i = 0; i < tabs.length; i++) {
    const tabLower = tabs[i].tabName.toLowerCase();
    if (
      (/man\s*power/i.test(tabLower) &&
        (/\bman\s*power\b|\bmanpower\b|\bstaff\b|\bemployee/i.test(qLower) ||
          qCompact.includes('manpower'))) ||
      (/free\s*service/i.test(tabLower) &&
        (/\bfree\s*service\b|\bgeneral\s*service\b|\bservicing\b|\bservice\s*items?\b|ফ্রি\s*সার্ভিস|জেনারেল\s*সার্ভিস|সার্ভিসিং|সার্ভিস\s*আইটেম/iu.test(
          qLower,
        ) ||
          (/\bservice\b/i.test(qLower) &&
            !/\bservice\s*(?:history|type)\b/i.test(qLower) &&
            /\b(?:price|dam|rate|cost|khoroch|lagbe|lage|ki\s*ki|parts|oil|filter)\b|দাম|কত|লাগে/iu.test(
              qLower,
            )))) ||
      (/job\s*card|jobcard/i.test(tabLower) && /\bjob\s*card\b|\bjobcard\b/i.test(qLower)) ||
      (/shipment/i.test(tabLower) && /\bshipment\b/i.test(qLower)) ||
      (/issue\s*report/i.test(tabLower) && /\bissue\s*report\b/i.test(qLower)) ||
      (/current\s*stock/i.test(tabLower) && /\bcurrent\s*stock\b/i.test(qLower)) ||
      (isCentreWiseInfoTabName(tabLower) &&
        /\b(?:cent(?:re|er)\s*wise|spd\s*stock|total\s*stock|back\s*order|pts\s*[ab]\s*stock|tr\s*stock|whkp\s*stock)\b/i.test(
          qLower,
        )) ||
      (/alternative/i.test(tabLower) && /\balternative/i.test(qLower)) ||
      (/\bpcbu\b/i.test(tabLower) && /\bpcbu\b|\bpassenger\s*car\b/i.test(qLower)) ||
      (/engine\s*oil/i.test(tabLower) &&
        /\b(?:engine\s*oil|mobil|oil|grade|qty|liter|litre|ltr|servicing|general\s*service|free\s*service|service\s*items?)\b|মবিল|ইঞ্জিন\s*অয়েল|ইঞ্জিন\s*অয়েল|লিটার|সার্ভিসিং|জেনারেল\s*সার্ভিস/iu.test(
          qLower,
        )) ||
      (isItemDetailsInfoTabName(tabLower) &&
        (/\b(?:item\s*details|looking\s*glass|mirror|orvm|proximity|wide\s*angle|front\s*view|466430|3118|remark|chobi|chhobi|photo|image|pic|picture)\b|ছবি|লুকিং\s*গ্লাস|মিরর|দরজার\s*উপরে|কাজ\s*কি|কোথায়\s*লাগে/iu.test(
          qLower,
        ) ||
          tabLower === qLower.trim())) ||
      (botConfig.enableAllModelPartsAnalysis !== false &&
        isAllModelPartsTabName(tabLower) &&
        /\b(?:all\s*\(?\s*model|model\s*[&/and]*\s*parts|order\s*(?:list|dite|dowya|dorkar|analysis)|fms|abc|consumption|reorder|shortage|zero\s*stock|0\s*stock)\b|অর্ডার|স্টক\s*কম|জিরো\s*স্টক/i.test(
          qLower,
        ))
    ) {
      matched.add(i);
      continue;
    }

    const tabWords = tabLower
      .replace(/[^a-z0-9]+/g, ' ')
      .trim()
      .split(/\s+/)
      .filter((w) => w.length >= 4 && !/^(?:info|list|report|sheet|data|current)$/.test(w));
    if (
      !(botConfig.enableAllModelPartsAnalysis === false && isAllModelPartsTabName(tabLower)) &&
      tabWords.some((w) => new RegExp(`\\b${w}\\b`).test(qLower))
    ) {
      matched.add(i);
    }
  }
  return matched;
}

function isCurrentStockTabName(tabName: string, headers: string[]): boolean {
  const lower = tabName.trim().toLowerCase();
  if (lower.includes('current stock')) return true;
  if (lower.includes('tongi') && lower.includes('stock')) return true;
  return (
    lower === 'default tab' &&
    headers.some((h) => /^itemcode$/i.test(h.trim())) &&
    headers.some((h) => /^location$/i.test(h.trim()))
  );
}

function getCurrentStockFL(
  headers: string[],
  row: string[],
): 'F' | 'L' | 'OTHER' | '' {
  const flIdx = headers.findIndex((h) => /^f\s*\/\s*l$/i.test(h.trim()));
  if (flIdx === -1) return '';
  const val = (row[flIdx] ?? '').trim().toUpperCase();
  if (val === 'F') return 'F';
  if (val === 'L') return 'L';
  return 'OTHER';
}

function formatSheetContext(
  sheet: SheetState,
  queryText: string,
  historyContext = '',
  maxRows = 120,
): string {
  const effectiveTabs: SheetTab[] =
    Array.isArray(sheet.tabs) && sheet.tabs.length > 0
      ? sheet.tabs
      : sheet.headers.length > 0 && sheet.rows.length > 0
        ? [
            {
              tabName: sheet.sheetTabName || 'Sheet1',
              headers: sheet.headers,
              rows: sheet.rows,
            },
          ]
        : [];

  if (effectiveTabs.length === 0) {
    return 'No spreadsheet rows are currently loaded.';
  }

  interface FlatRowEntry {
    globalIdx: number;
    tabIdx: number;
    tabName: string;
    headers: string[];
    row: string[];
    rowNumInTab: number;
  }

  const entries: FlatRowEntry[] = [];
  for (let tabIdx = 0; tabIdx < effectiveTabs.length; tabIdx++) {
    const tab = effectiveTabs[tabIdx];
    const isCurrentStock = isCurrentStockTabName(tab.tabName, tab.headers);
    for (let rIdx = 0; rIdx < tab.rows.length; rIdx++) {
      const row = tab.rows[rIdx];
      if (isCurrentStock && getCurrentStockFL(tab.headers, row) === 'OTHER') {
        continue;
      }
      entries.push({
        globalIdx: entries.length,
        tabIdx,
        tabName: tab.tabName,
        headers: tab.headers,
        row,
        rowNumInTab: rIdx + 1,
      });
    }
  }

  const totalRows = entries.length;
  if (totalRows === 0) {
    return 'No spreadsheet rows are currently loaded.';
  }

  let selectedIndices: number[];
  if (totalRows <= 400) {
    selectedIndices = entries.map((e) => e.globalIdx);
  } else {
    const isFreeServiceQuery =
      /\b(?:free\s*service|general\s*service|servicing|service\s*items?)\b|ফ্রি\s*সার্ভিস|জেনারেল\s*সার্ভিস|সার্ভিসিং|সার্ভিস\s*আইটেম/iu.test(
        `${queryText} ${historyContext}`,
      ) ||
      (/\bservice\b/i.test(queryText) &&
        !/\bservice\s*(?:history|type)\b/i.test(queryText) &&
        /\b(?:price|dam|rate|cost|khoroch|lagbe|lage|ki\s*ki|parts|oil|filter)\b|দাম|কত|লাগে/iu.test(
          queryText,
        ));
    const isEngineOilContextQuery =
      /\b(?:engine\s*oil|mobil|tmgo|15w[-\s]?40|ch[-\s]?4|ci[-\s]?4|patta|patla|garo|mota|brake\s*(?:oil|fluid)|break\s*(?:oil|fluid)|dot\s*4|dot4|grease|grise|gris|mp3|nlgi|power\s*(?:steering|oil)|autran|dex\s*(?:3|iii)|atf|coolant|pani|hydraulic|hydrol|aw[-\s]?68|gear\s*oil|spirol|80w\s*90|differential|diff\s*oil|85w\s*140|5w\s*30|evolv|bizol)\b|ইঞ্জিন\s*অয়েল|ইঞ্জিন\s*অয়েল|মবিল|ব্রেক\s*অয়েল|গ্রীজ|গ্রিজ|কুল্যান্ট|পানি|হাইড্রোলিক|গিয়ার\s*অয়েল|ডিফারেন্সিয়াল/iu.test(
        `${queryText} ${historyContext}`,
      );
    const asksJobOrIssueHistory =
      /\b(?:job\s*card|jobcard|issue\s*report|issue\s*date)\b/i.test(
        queryText,
      );
    const mentionedTabsNow = findMentionedTabIndices(effectiveTabs, queryText);
    const mentionedTabsWithHistory =
      mentionedTabsNow.size > 0
        ? mentionedTabsNow
        : findMentionedTabIndices(effectiveTabs, `${queryText} ${historyContext}`);

    const directTokens = extractSearchTokens(queryText);
    // Remove generic tab-reference words (e.g. "man", "power") when a specific tab was explicitly named so they don't match unrelated parts like "MANifold" or "POWER STEERING"
    const tabFilterNoiseWords = new Set<string>();
    if (mentionedTabsNow.size > 0) {
      for (const tabIdx of mentionedTabsNow) {
        for (const w of effectiveTabs[tabIdx].tabName.toLowerCase().split(/[^a-z0-9]+/)) {
          if (w.length >= 2) tabFilterNoiseWords.add(w);
        }
      }
    }
    const contentDirectTokens = directTokens.filter(
      (t) => !tabFilterNoiseWords.has(t),
    );

    const hasExplicitIdentifier = /[a-z]*\d{3,}[a-z0-9-]*/i.test(queryText);
    const historyTokens =
      !hasExplicitIdentifier &&
      contentDirectTokens.length <= 2 &&
      historyContext.trim()
        ? extractSearchTokens(historyContext).slice(-6)
        : [];
    const combinedTokens = Array.from(
      new Set([...contentDirectTokens, ...directTokens, ...historyTokens]),
    );
    const tokens = combinedTokens.length > 0 ? combinedTokens : directTokens;
    const directTokenSet = new Set(contentDirectTokens);

    const tokenPatterns = tokens.map((tok) => {
      const escaped = tok.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const compactTok = tok.replace(/[\s-]+/g, '');
      const hasDigit = /\d/.test(tok);
      const requireBoundary = !hasDigit && tok.length <= 3;
      const isTabNoiseOnly =
        tabFilterNoiseWords.has(tok) && !directTokenSet.has(tok) && !historyTokens.includes(tok);
      return {
        tok,
        compactTok,
        hasDigit,
        requireBoundary,
        isTabNoiseOnly,
        isDirectContent: directTokenSet.has(tok),
        boundaryRegex: new RegExp(`(?:^|[^a-z0-9])${escaped}(?:$|[^a-z0-9])`),
      };
    });

    const positiveMatches: Array<{ idx: number; score: number }> = [];
    for (let i = 0; i < entries.length; i++) {
      const entry = entries[i];
      const lowerTab = entry.tabName.toLowerCase();
      const isMentionedTab = mentionedTabsWithHistory.has(entry.tabIdx);
      let joinedRowLower = '';
      for (let c = 0; c < entry.row.length; c++) {
        const cell = entry.row[c];
        if (cell) {
          joinedRowLower += (joinedRowLower ? ' ' : '') + cell.trim().toLowerCase();
        }
      }
      if (!joinedRowLower) continue;
      const compactRow = joinedRowLower.replace(/[\s-]+/g, '');

      // Fast pre-check across all ~37,000 rows: keep only rows whose actual cell content matches a keyword
      let anyHit = false;
      for (let tIdx = 0; tIdx < tokenPatterns.length; tIdx++) {
        const { tok, compactTok, requireBoundary, isTabNoiseOnly, boundaryRegex } =
          tokenPatterns[tIdx];
        if (isTabNoiseOnly && !isMentionedTab) continue;
        if (requireBoundary) {
          if (boundaryRegex.test(joinedRowLower)) {
            anyHit = true;
            break;
          }
        } else if (
          joinedRowLower.includes(tok) ||
          (compactTok.length >= 4 && compactRow.includes(compactTok))
        ) {
          anyHit = true;
          break;
        }
      }
      if (!anyHit) continue;

      const lowerCells = entry.row.map((c) => c.trim().toLowerCase());
      let score = 0;
      let matchedCount = 0;

      for (const {
        tok,
        compactTok,
        hasDigit,
        requireBoundary,
        isTabNoiseOnly,
        isDirectContent,
        boundaryRegex,
      } of tokenPatterns) {
        if (isTabNoiseOnly && !isMentionedTab) continue;
        const mult = isDirectContent ? 1.5 : 1;
        const exactColIdx = lowerCells.findIndex(
          (cell) =>
            cell === tok ||
            (compactTok.length >= 4 &&
              cell.replace(/[\s-]+/g, '') === compactTok),
        );
        if (exactColIdx !== -1) {
          matchedCount++;
          const matchedHeader = (entry.headers[exactColIdx] ?? '')
            .trim()
            .toLowerCase();
          const primaryCodeBonus =
            /^(?:item\s*code|itemcode|itemcode\/?\s*parts?\s*number)$/i.test(
              matchedHeader,
            )
              ? 40
              : /^(?:tml\s*code|spd\s*code)$/i.test(matchedHeader)
                ? 15
                : 0;
          score += (hasDigit ? 24 : 12) * mult + primaryCodeBonus;
        } else if (boundaryRegex.test(joinedRowLower)) {
          matchedCount++;
          score += (hasDigit ? 15 : tok.length >= 4 ? 6 : 3) * mult;
        } else if (
          !requireBoundary &&
          (joinedRowLower.includes(tok) ||
            (compactTok.length >= 4 && compactRow.includes(compactTok)))
        ) {
          matchedCount++;
          score += (tok.length >= 4 || hasDigit ? 4 : 2) * mult;
        }
      }
      if (matchedCount >= 2) {
        score += matchedCount * 4;
      }
      if (isFreeServiceQuery && lowerTab.includes('free service') && score > 0) {
        score += 35;
      }
      if (
        isEngineOilContextQuery &&
        !asksJobOrIssueHistory &&
        (isCurrentStockTabName(entry.tabName, entry.headers) ||
          lowerTab.includes('alternative') ||
          lowerTab.includes('engine oil')) &&
        score > 0
      ) {
        score += 35;
      }
      if (
        isItemDetailsInfoTabName(entry.tabName) &&
        !/\bMAT[A-Z0-9]{6,}\b/i.test(queryText) &&
        score > 0
      ) {
        score += 45;
      }
      if (isMentionedTab && score > 0) {
        score += 45;
      }
      if (score > 0) {
        positiveMatches.push({ idx: entry.globalIdx, score });
      }
    }

    positiveMatches.sort((a, b) => b.score - a.score || a.idx - b.idx);

    if (positiveMatches.length > 0) {
      const MAX_CONTEXT_ROWS = Math.max(20, maxRows);
      const primaryBudget = Math.max(10, MAX_CONTEXT_ROWS - 15);
      // Send up to MAX_CONTEXT_ROWS relevant rows total (reserving room for linked alternatives & small mentioned tabs)
      selectedIndices = positiveMatches.slice(0, primaryBudget).map((item) => item.idx);
      const selectedSet = new Set<number>(selectedIndices);

      // If user explicitly named a small tab (e.g. Man Power with <= 60 rows), ensure all its rows are visible too
      if (mentionedTabsNow.size > 0) {
        for (const tabIdx of mentionedTabsNow) {
          if (effectiveTabs[tabIdx].rows.length <= 60) {
            for (const entry of entries) {
              if (entry.tabIdx === tabIdx && !selectedSet.has(entry.globalIdx)) {
                selectedSet.add(entry.globalIdx);
                selectedIndices.push(entry.globalIdx);
                if (selectedIndices.length >= MAX_CONTEXT_ROWS) break;
              }
            }
          }
          if (selectedIndices.length >= MAX_CONTEXT_ROWS) break;
        }
      }

      // Expand 1-hop linked alternative part codes from top Current Stock / AlternativeCode matches
      const linkedAltCodes = new Set<string>();
      const topInspectCount = Math.min(15, selectedIndices.length);
      for (let i = 0; i < topInspectCount; i++) {
        const entry = entries[selectedIndices[i]];
        const tabLower = entry.tabName.toLowerCase();
        if (
          !tabLower.includes('current stock') &&
          !(tabLower.includes('tongi') && tabLower.includes('stock')) &&
          !tabLower.includes('alternative') &&
          !tabLower.includes('alternator')
        ) {
          continue;
        }
        for (let c = 0; c < entry.headers.length; c++) {
          const header = entry.headers[c];
          if (!/alt|spd code|tml code/i.test(header)) continue;
          const rawCode = (entry.row[c] ?? '').trim().toLowerCase();
          if (
            rawCode.length >= 4 &&
            rawCode !== 'nls' &&
            !/^[-–—0]+$/.test(rawCode)
          ) {
            linkedAltCodes.add(rawCode);
            linkedAltCodes.add(rawCode.replace(/[\s-]+/g, ''));
          }
        }
      }

      if (linkedAltCodes.size > 0 && selectedIndices.length < MAX_CONTEXT_ROWS) {
        let addedAlt = 0;
        for (
          let i = 0;
          i < entries.length &&
          addedAlt < 15 &&
          selectedIndices.length < MAX_CONTEXT_ROWS;
          i++
        ) {
          if (selectedSet.has(i)) continue;
          const entry = entries[i];
          const tabLower = entry.tabName.toLowerCase();
          if (
            !tabLower.includes('current stock') &&
            !(tabLower.includes('tongi') && tabLower.includes('stock')) &&
            !tabLower.includes('alternative') &&
            !tabLower.includes('alternator')
          ) {
            continue;
          }
          // Match primarily on Itemcode / ItemCode/ Part number (or TML Code)
          for (let c = 0; c < entry.headers.length; c++) {
            const header = entry.headers[c];
            if (!/item\s*code|part\s*number/i.test(header) || /alt/i.test(header)) {
              continue;
            }
            const val = (entry.row[c] ?? '').trim().toLowerCase();
            if (!val) continue;
            if (
              linkedAltCodes.has(val) ||
              linkedAltCodes.has(val.replace(/[\s-]+/g, ''))
            ) {
              selectedSet.add(i);
              selectedIndices.push(i);
              addedAlt++;
              break;
            }
          }
        }
      }

      // Backfill any remaining capacity up to MAX_CONTEXT_ROWS rows from additional positive matches
      for (
        let i = primaryBudget;
        i < positiveMatches.length && selectedIndices.length < MAX_CONTEXT_ROWS;
        i++
      ) {
        const idx = positiveMatches[i].idx;
        if (!selectedSet.has(idx)) {
          selectedSet.add(idx);
          selectedIndices.push(idx);
        }
      }
    } else {
      // No cell keyword matched — check if the query mentions a specific tab (e.g. "Man Power", "Free Service", "Shipment", "JobCard")
      const picked: number[] = [];
      const matchingTabIndices =
        mentionedTabsWithHistory.size > 0
          ? mentionedTabsWithHistory
          : new Set<number>();

      if (matchingTabIndices.size === 0) {
        for (let tabIdx = 0; tabIdx < effectiveTabs.length; tabIdx++) {
          const lowerTab = effectiveTabs[tabIdx].tabName.toLowerCase();
          if (isFreeServiceQuery && lowerTab.includes('free service')) {
            matchingTabIndices.add(tabIdx);
          } else if (
            tokens.some((tok) => tok.length >= 3 && lowerTab.includes(tok))
          ) {
            matchingTabIndices.add(tabIdx);
          }
        }
      }

      if (matchingTabIndices.size > 0) {
        for (const entry of entries) {
          if (matchingTabIndices.has(entry.tabIdx)) {
            picked.push(entry.globalIdx);
            if (picked.length >= 120) break;
          }
        }
      } else {
        for (let tabIdx = 0; tabIdx < effectiveTabs.length; tabIdx++) {
          let addedFromTab = 0;
          for (const entry of entries) {
            if (entry.tabIdx === tabIdx) {
              picked.push(entry.globalIdx);
              addedFromTab++;
              if (addedFromTab >= 6) break;
            }
          }
        }
      }
      selectedIndices = picked;
    }
  }

  const tabsSummary = effectiveTabs
    .map((tab) => {
      const meaningfulHeaders = tab.headers.filter(
        (h) => !/^Column \d+$/i.test(h),
      );
      const updatedNote = tab.stockUpdatedAt
        ? ` [Updated: ${tab.stockUpdatedAt}]`
        : '';
      return `- ${tab.tabName}${updatedNote} (${tab.rows.length} rows): [${meaningfulHeaders.join(' | ')}]`;
    })
    .join('\n');

  const rowLines = selectedIndices.map((globalIdx) => {
    const entry = entries[globalIdx];
    const isLocalCurrentStock =
      isCurrentStockTabName(entry.tabName, entry.headers) &&
      getCurrentStockFL(entry.headers, entry.row) === 'L';
    const isAlternativeTab = entry.tabName.toLowerCase().includes('alternative');
    const pairs: string[] = [];
    for (let colIdx = 0; colIdx < entry.headers.length; colIdx++) {
      const val = (entry.row[colIdx] ?? '').replace(/\r?\n+/g, ' ').trim();
      if (!val) continue;
      const header = entry.headers[colIdx].replace(/\s+/g, ' ').trim();
      if (
        isLocalCurrentStock &&
        /^(?:pts\s*offer\s*price|offer\s*pts\s*price|pts\s*price|regular\s*offer\s*price\s*\(otc\)|offer\s*otc\s*price|otc\s*price)$/i.test(
          header,
        )
      ) {
        continue;
      }
      if (isAlternativeTab && /^offer$/i.test(header)) {
        continue;
      }
      if (
        isItemDetailsInfoTabName(entry.tabName) &&
        /^(?:image|img|photo|pic|picture|images)$/i.test(header)
      ) {
        const hasValidImg = Boolean(normalizeGoogleImageUrl(val));
        pairs.push(`${header}: ${hasValidImg ? 'Available (displayed in UI)' : 'None'}`);
        continue;
      }
      pairs.push(`${header}: ${val}`);
    }
    return `[Sheet: ${entry.tabName}] Row ${entry.rowNumInTab}: ${pairs.join(' | ')}`;
  });

  const scopeNote =
    totalRows > selectedIndices.length
      ? `Total Rows Across All Sheets: ${totalRows} (Showing ${selectedIndices.length} relevant rows for this query)`
      : `Total Rows Across All Sheets: ${totalRows}`;

  return `Spreadsheet Title: ${sheet.spreadsheetTitle}\nSheets/Tabs Included (${effectiveTabs.length}):\n${tabsSummary}\n${scopeNote}\n\n${rowLines.join('\n')}`;
}

interface NormalizedVehicleReg {
  english: string;
  shortAlias: string;
  canonicalDistrict: string;
  vehicleClass: string;
  seriesDigits: string;
  numberDigits: string;
  compactCanonical: string;
}

const BN_TO_EN_DIGITS_MAP: Record<string, string> = {
  '০': '0',
  '১': '1',
  '২': '2',
  '৩': '3',
  '৪': '4',
  '৫': '5',
  '৬': '6',
  '৭': '7',
  '৮': '8',
  '৯': '9',
};

function convertBanglaDigitsToEnglish(text: string): string {
  return text.replace(/[০-৯]/g, (ch) => BN_TO_EN_DIGITS_MAP[ch] ?? ch);
}

const BN_DISTRICT_MAP: Array<[RegExp, string]> = [
  [/ঢাকা\s*মেট্রো/g, 'DHAKA METRO'],
  [/চট্ট(?:গ্রাম)?\s*মেট্রো/g, 'CHATTA METRO'],
  [/রাজশাহী\s*মেট্রো/g, 'RAJSHAHI METRO'],
  [/খুলনা\s*মেট্রো/g, 'KHULNA METRO'],
  [/রংপুর\s*মেট্রো/g, 'RANGPUR METRO'],
  [/সিলেট\s*মেট্রো/g, 'SYLHET METRO'],
  [/বরিশাল\s*মেট্রো/g, 'BARISHAL METRO'],
  [/গাজীপুর\s*মেট্রো/g, 'GAZIPUR METRO'],
  [/নারায়ণগঞ্জ|নারায়ণগঞ্জ/g, 'NARAYANGANJ'],
  [/নীলফামারী/g, 'NILPHAMARI'],
  [/পঞ্চগড়|পঞ্চগড়/g, 'PANCHAGAR'],
  [/দিনাজপুর/g, 'DINAJPUR'],
  [/ঠাকুরগাঁও/g, 'THAKURGAON'],
  [/ঝিনাইদহ/g, 'JHENAIDAH'],
  [/ময়মনসিংহ|ময়মনসিংহ/g, 'MYMENSINGH'],
  [/কুমিল্লা/g, 'CUMILLA'],
  [/নোয়াখালী|নোয়াখালী/g, 'NOAKHALI'],
  [/বগুড়া|বগুড়া/g, 'BOGURA'],
  [/যশোর/g, 'JASHORE'],
  [/টাঙ্গাইল/g, 'TANGAIL'],
  [/ফরিদপুর/g, 'FARIDPUR'],
  [/কুষ্টিয়া|কুষ্টিয়া/g, 'KUSHTIA'],
  [/পাবনা/g, 'PABNA'],
  [/সিরাজগঞ্জ/g, 'SIRAJGANJ'],
  [/ফেনী/g, 'FENI'],
  [/চট্টগ্রাম/g, 'CHATTOGRAM'],
  [/ঢাকা/g, 'DHAKA'],
  [/রাজশাহী/g, 'RAJSHAHI'],
  [/খুলনা/g, 'KHULNA'],
  [/রংপুর/g, 'RANGPUR'],
  [/সিলেট/g, 'SYLHET'],
  [/বরিশাল/g, 'BARISHAL'],
  [/গাজীপুর/g, 'GAZIPUR'],
];

const BN_CLASS_TOKEN_MAP: Record<string, string> = {
  ট: 'TA',
  ত: 'TA',
  ড: 'DA',
  ঢ: 'DHA',
  থ: 'THA',
  ন: 'NA',
  উ: 'U',
  ক: 'KA',
  খ: 'KHA',
  গ: 'GA',
  ঘ: 'GHA',
  চ: 'CHA',
  ছ: 'CHHA',
  জ: 'JA',
  ঝ: 'JHA',
  প: 'PA',
  ফ: 'PHA',
  ব: 'BA',
  ভ: 'BHA',
  ম: 'MA',
  য: 'JA',
  র: 'RA',
  ল: 'LA',
  শ: 'SHA',
  স: 'SA',
  হ: 'HA',
  এ: 'E',
};

function canonicalizeDistrictPrefix(rawPrefix: string): {
  canonical: string;
  short: string;
} {
  const clean = rawPrefix
    .toUpperCase()
    .replace(/[-_]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (/^(?:DM|DHAKA\s*METRO)$/.test(clean)) {
    return { canonical: 'DHAKA METRO', short: 'DM' };
  }
  if (/^(?:CM|CH[AO]TT[AOR]{0,2}(?:GRAM|GONJ|GONG)?\s*METRO|CHATTOGRAM\s*METRO|CTG\s*METRO)$/.test(clean)) {
    return { canonical: 'CHATTA METRO', short: 'CM' };
  }
  if (/^(?:RM|RAJSHAHI\s*METRO)$/.test(clean)) {
    return { canonical: 'RAJSHAHI METRO', short: 'RM' };
  }
  if (/^(?:KM|KHULNA\s*METRO)$/.test(clean)) {
    return { canonical: 'KHULNA METRO', short: 'KM' };
  }
  if (/^(?:SM|SYLHET\s*METRO)$/.test(clean)) {
    return { canonical: 'SYLHET METRO', short: 'SM' };
  }
  if (/^(?:BM|BARIS(?:H)?AL\s*METRO)$/.test(clean)) {
    return { canonical: 'BARISHAL METRO', short: 'BM' };
  }
  if (/^(?:GM|GAZIPUR\s*METRO)$/.test(clean)) {
    return { canonical: 'GAZIPUR METRO', short: 'GM' };
  }
  if (/^(?:RGM|RANGPUR\s*METRO)$/.test(clean)) {
    return { canonical: 'RANGPUR METRO', short: 'RGM' };
  }
  return { canonical: clean, short: '' };
}

function normalizeVehicleRegInfo(rawInput: string): NormalizedVehicleReg {
  let s = convertBanglaDigitsToEnglish(String(rawInput || '').trim());
  if (!s) {
    return {
      english: '',
      shortAlias: '',
      canonicalDistrict: '',
      vehicleClass: '',
      seriesDigits: '',
      numberDigits: '',
      compactCanonical: '',
    };
  }

  for (const [pattern, replacement] of BN_DISTRICT_MAP) {
    s = s.replace(pattern, ` ${replacement} `);
  }
  // Convert remaining standalone Bangla vehicle class letters
  s = s.replace(/[\u0980-\u09FF]+/g, (tok) => {
    const mapped = BN_CLASS_TOKEN_MAP[tok.trim()];
    return mapped ? ` ${mapped} ` : tok;
  });

  s = s
    .toUpperCase()
    .replace(/[\r\n]+/g, ' ')
    .replace(/[–—_]+/g, '-')
    .replace(/\s*[-.]\s*/g, '-')
    .replace(/\s+/g, ' ')
    .trim();

  // Merge accidental spaces/hyphens inside the trailing 6 digits (e.g. "41-4 951" -> "41-4951")
  const digitsTailMatch = s.match(/^(.*?)(\d(?:[-\s]*\d){5})\s*$/);
  if (digitsTailMatch) {
    const prefixPart = digitsTailMatch[1].replace(/[-\s]+$/g, '').trim();
    const sixDigits = digitsTailMatch[2].replace(/[-\s]+/g, '');
    s = prefixPart
      ? `${prefixPart}-${sixDigits.slice(0, 2)}-${sixDigits.slice(2)}`
      : `${sixDigits.slice(0, 2)}-${sixDigits.slice(2)}`;
  }

  // Match pattern: [optional prefix][optional class][2 digits][4 digits]
  const m = s.match(/^(?:([A-Z ]+?)[-\s]+)?(?:([A-Z]{1,4})[-\s]+)?(\d{2})[-\s]*(\d{4})$/);
  if (m) {
    const rawPrefix = (m[1] || '').trim();
    const vehicleClass = (m[2] || '').trim();
    const seriesDigits = m[3];
    const numberDigits = m[4];
    const { canonical: canonicalDistrict, short } = rawPrefix
      ? canonicalizeDistrictPrefix(rawPrefix)
      : { canonical: '', short: '' };

    const parts = [canonicalDistrict, vehicleClass, seriesDigits, numberDigits].filter(
      Boolean,
    );
    const shortParts = short
      ? [short, vehicleClass, seriesDigits, numberDigits].filter(Boolean)
      : [];
    const english = parts.join('-');
    const shortAlias = shortParts.join('-');
    const compactCanonical = parts.join('').replace(/[^A-Z0-9]/g, '');

    return {
      english,
      shortAlias,
      canonicalDistrict,
      vehicleClass,
      seriesDigits,
      numberDigits,
      compactCanonical,
    };
  }

  const compact = s.replace(/[^A-Z0-9]/g, '');
  return {
    english: s,
    shortAlias: '',
    canonicalDistrict: '',
    vehicleClass: '',
    seriesDigits: '',
    numberDigits: '',
    compactCanonical: compact,
  };
}

function scoreVehicleRegMatch(
  cellValue: string,
  query: NormalizedVehicleReg,
): number {
  const cellNorm = normalizeVehicleRegInfo(cellValue);
  if (!cellNorm.compactCanonical) return 0;

  if (
    query.compactCanonical.length >= 6 &&
    cellNorm.compactCanonical === query.compactCanonical
  ) {
    return 380;
  }

  if (query.seriesDigits && query.numberDigits) {
    const sameSeriesAndNumber =
      cellNorm.seriesDigits === query.seriesDigits &&
      cellNorm.numberDigits === query.numberDigits;

    if (sameSeriesAndNumber) {
      const sameClass =
        Boolean(query.vehicleClass) &&
        Boolean(cellNorm.vehicleClass) &&
        cellNorm.vehicleClass === query.vehicleClass;
      const sameDistrict =
        Boolean(query.canonicalDistrict) &&
        Boolean(cellNorm.canonicalDistrict) &&
        cellNorm.canonicalDistrict === query.canonicalDistrict;

      if (sameDistrict && sameClass) return 380;
      if (sameClass && !query.canonicalDistrict) return 240;
      if (sameClass) return 180;
      if (sameDistrict) return 160;
      return 95;
    }

    // Fallback when sheet cell embeds the reg number inside extra text
    const loosePattern = new RegExp(
      `\\b${query.seriesDigits}[\\s-]*${query.numberDigits}\\b`,
    );
    const cellDigitsOnly = convertBanglaDigitsToEnglish(cellValue);
    if (loosePattern.test(cellDigitsOnly)) {
      return 70;
    }
  }

  return 0;
}

function lookupPartCards(
  targetSheet: SheetState,
  rawCode: string,
  fallbackDescription = '',
  options?: {
    allowTongiStock?: boolean;
    allowCurrentStock?: boolean;
    branchStockTabName?: string;
  },
): {
  effectiveCode: string;
  scannedDescription?: string;
  matches: LookupMatchItem[];
} {
  const parsedScan = parseScannedItemCode(rawCode);
  const effectiveCode = parsedScan.itemCode || rawCode;
  const effectiveDesc = parsedScan.scannedDescription || fallbackDescription;

  const tabs = getEffectiveSheetTabs(targetSheet);
  const normalizedRaw = effectiveCode.toLowerCase();
  const compactRaw = normalizedRaw.replace(/[\s-]+/g, '');
  const candidateSet = new Set<string>([normalizedRaw]);
  if (compactRaw.length >= 4) candidateSet.add(compactRaw);
  const unpaddedRaw = compactRaw.replace(/^0+/, '');
  if (unpaddedRaw.length >= 6 && unpaddedRaw !== compactRaw) {
    candidateSet.add(unpaddedRaw);
  }

  for (const tok of normalizedRaw
    .split(/[^a-z0-9-]+/i)
    .map((t) => t.trim())
    .filter((t) => t.length >= 4)) {
    candidateSet.add(tok);
    candidateSet.add(tok.replace(/[\s-]+/g, ''));
  }
  const candidates = Array.from(candidateSet);

  const cleanVal = (raw: string | undefined): string => {
    const v = (raw ?? '').replace(/\r?\n+/g, ' ').trim();
    if (!v || /^[-–—]+$/.test(v)) return '';
    return v;
  };

  const isValidPrice = (raw: string | undefined): boolean => {
    const v = cleanVal(raw);
    if (!v) return false;
    if (/^0+(?:\.0+)?$/.test(v.replace(/[,/-]/g, '').trim())) return false;
    return true;
  };

  const cleanPrice = (raw: string | undefined): string => {
    if (!isValidPrice(raw)) return '';
    return cleanVal(raw).replace(/\.00$/, '');
  };

  const getColValue = (
    headers: string[],
    row: string[],
    patterns: RegExp[],
  ): string => {
    for (const pat of patterns) {
      const idx = headers.findIndex((h) => pat.test(h.trim()));
      if (idx !== -1) {
        const val = cleanVal(row[idx]);
        if (val) return val;
      }
    }
    return '';
  };

  const regNormalizedQuery = normalizeVehicleRegInfo(effectiveCode);
  const isChassisQuery =
    parsedScan.sourceKind === 'barcode_chassis' ||
    /^mat[a-z0-9]{6,}$/i.test(compactRaw);
  const isRegQuery =
    !isChassisQuery &&
    (parsedScan.sourceKind === 'vehicle_reg' ||
      isVehicleRegCode(effectiveCode) ||
      Boolean(regNormalizedQuery.seriesDigits && regNormalizedQuery.numberDigits));

  const classifyScanTab = (
    tabName: string,
    headers: string[],
  ): LookupMatchCategory | null => {
    const lower = tabName.trim().toLowerCase();
    if (/all\s*open\s*job\s*card|open\s*job\s*card|\bjob\s*card\b/i.test(lower)) {
      return isChassisQuery || isRegQuery ? 'job_card' : null;
    }
    const isTongiTab =
      /tongi[_\s-]*stock/i.test(lower) ||
      (lower.includes('tongi') && lower.includes('stock'));
    if (isTongiTab) {
      return options?.allowTongiStock ? 'current_stock' : null;
    }
    if (lower.includes('current stock')) {
      return options?.allowCurrentStock === false ? null : 'current_stock';
    }
    if (
      options?.branchStockTabName &&
      tabName.trim().toLowerCase() === options.branchStockTabName.trim().toLowerCase()
    ) {
      return 'current_stock';
    }
    if (isAlternativeCodeTabName(lower)) return 'alternative_code';
    if (isCentreWiseInfoTabName(lower)) {
      return 'spd_stock';
    }
    if (lower.includes('shipment')) return 'shipment_info';
    if (
      options?.allowCurrentStock !== false &&
      lower === 'default tab' &&
      headers.some((h) => /^itemcode$/i.test(h.trim())) &&
      headers.some((h) => /^location$/i.test(h.trim()))
    ) {
      return 'current_stock';
    }
    return null;
  };

  const categoryOrder: Record<LookupMatchCategory, number> = {
    job_card: 0,
    current_stock: 1,
    alternative_code: 2,
    spd_stock: 3,
    shipment_info: 4,
  };

  const parseJobCardSortNum = (raw: string): number => {
    const cleaned = String(raw ?? '')
      .replace(/^#|^jc\s*#?\s*/i, '')
      .replace(/,/g, '')
      .trim();
    if (!cleaned) return -1;
    const direct = Number(cleaned);
    if (Number.isFinite(direct)) return direct;
    const match = cleaned.match(/\d+/);
    return match ? Number(match[0]) : -1;
  };

  const categoryLimit: Record<LookupMatchCategory, number> = {
    job_card: 15,
    current_stock: 3,
    alternative_code: 3,
    spd_stock: 2,
    shipment_info: 4,
  };

  interface ScoredLookupHit {
    category: LookupMatchCategory;
    originType?: 'F' | 'L';
    score: number;
    jobCardSortNum?: number;
    tabName: string;
    stockUpdatedAt?: string;
    rowNum: number;
    headers: string[];
    row: string[];
  }

  const hitsByCategory: Record<LookupMatchCategory, ScoredLookupHit[]> = {
    job_card: [],
    current_stock: [],
    alternative_code: [],
    spd_stock: [],
    shipment_info: [],
  };

  for (const tab of tabs) {
    const category = classifyScanTab(tab.tabName, tab.headers);
    if (!category) continue;

    for (let r = 0; r < tab.rows.length; r++) {
      const row = tab.rows[r];
      let originType: 'F' | 'L' | undefined;
      if (category === 'current_stock') {
        const fl = getCurrentStockFL(tab.headers, row);
        if (fl === 'OTHER') continue;
        if (fl === 'F' || fl === 'L') originType = fl;
      }
      let rowScore = 0;
      for (let c = 0; c < row.length; c++) {
        const cell = (row[c] ?? '').trim().toLowerCase();
        if (!cell) continue;
        const compactCell = cell.replace(/[\s-]+/g, '');
        const headerTrim = (tab.headers[c] ?? '').toLowerCase().trim();
        const isChassisCol =
          category === 'job_card' && /chassis|vin/i.test(headerTrim);
        const isRegCol =
          category === 'job_card' && /veh\.?\s*reg|reg\.?\s*no|\breg\b/i.test(headerTrim);
        const isMainItemCodeCol =
          /^(?:item\s*code|itemcode|itemcode\/?\s*parts?\s*number)$/i.test(
            headerTrim,
          );
        const isVendorCodeCol = /^(?:tml\s*code|spd\s*code)$/i.test(headerTrim);
        const isAltCodeCol =
          /^(?:alternator\s*itemcode|pts\.alt\.code|alt\.code\s*\(tml\)|alt\.dft)$/i.test(
            headerTrim,
          );
        const isCodeCol =
          isChassisCol ||
          isRegCol ||
          isMainItemCodeCol ||
          isVendorCodeCol ||
          isAltCodeCol ||
          /code|part|item/i.test(headerTrim);

        if (category === 'job_card') {
          if (isRegCol && isRegQuery) {
            const regScore = scoreVehicleRegMatch(
              row[c] ?? '',
              regNormalizedQuery,
            );
            if (regScore > 0) rowScore += regScore;
            continue;
          }
          if (!isChassisCol || !isChassisQuery) continue;
        } else if (!isCodeCol && row.length > 3) {
          continue;
        }

        const colExactBonus = isChassisCol
          ? 260
          : isMainItemCodeCol
            ? 220
            : isVendorCodeCol
              ? 90
              : isAltCodeCol
                ? 20
                : isCodeCol
                  ? 5
                  : 0;
        const colPartialBonus = isChassisCol
          ? 45
          : isMainItemCodeCol
            ? 45
            : isVendorCodeCol
              ? 20
              : isAltCodeCol
                ? 8
                : isCodeCol
                  ? 4
                  : 0;

        for (const cand of candidates) {
          if (cell === cand || (cand.length >= 4 && compactCell === cand)) {
            rowScore +=
              (cand === normalizedRaw || cand === compactRaw ? 120 : 70) +
              colExactBonus;
            break;
          }
          if (
            cand.length >= 5 &&
            (cell.includes(cand) || compactCell.includes(cand))
          ) {
            rowScore +=
              (cand === normalizedRaw || cand === compactRaw ? 35 : 20) +
              colPartialBonus;
            break;
          }
        }
      }

      if (rowScore > 0) {
        const jobCardSortNum =
          category === 'job_card'
            ? parseJobCardSortNum(
                getColValue(tab.headers, row, [
                  /^job\s*card\s*no\.?$/i,
                  /job\s*card/i,
                ]),
              )
            : undefined;
        hitsByCategory[category].push({
          category,
          ...(originType ? { originType } : {}),
          score: rowScore,
          ...(jobCardSortNum !== undefined ? { jobCardSortNum } : {}),
          tabName: tab.tabName,
          ...(tab.stockUpdatedAt ? { stockUpdatedAt: tab.stockUpdatedAt } : {}),
          rowNum: r + 1,
          headers: tab.headers,
          row,
        });
      }
    }
  }

  const originRank = (origin?: 'F' | 'L') =>
    origin === 'F' ? 0 : origin === 'L' ? 1 : 2;

  const compareHits = (a: ScoredLookupHit, b: ScoredLookupHit): number => {
    if (a.category === 'job_card' && b.category === 'job_card') {
      return (
        (b.jobCardSortNum ?? -1) - (a.jobCardSortNum ?? -1) ||
        b.score - a.score ||
        b.rowNum - a.rowNum
      );
    }
    return (
      b.score - a.score ||
      originRank(a.originType) - originRank(b.originType) ||
      a.rowNum - b.rowNum
    );
  };

  const orderedHits: ScoredLookupHit[] = [];
  for (const category of [
    'job_card',
    'current_stock',
    'alternative_code',
    'spd_stock',
    'shipment_info',
  ] as const) {
    const list = hitsByCategory[category];
    list.sort(compareHits);
    orderedHits.push(...list.slice(0, categoryLimit[category]));
  }

  const itemDetailsByCode = buildItemDetailsMapFromSheet(targetSheet);

  const centreWiseNameByCode = new Map<string, string>();
  for (const tab of tabs) {
    if (!isCentreWiseInfoTabName(tab.tabName)) continue;
    const codeIdx = tab.headers.findIndex((h) =>
      /^(?:item\s*code|itemcode)$/i.test(h.trim()),
    );
    const descIdx = tab.headers.findIndex((h) =>
      /^(?:description|discription)$/i.test(h.trim()),
    );
    if (codeIdx === -1 || descIdx === -1) continue;
    for (const row of tab.rows) {
      const code = (row[codeIdx] ?? '').trim().toUpperCase();
      const desc = (row[descIdx] ?? '').replace(/\s+/g, ' ').trim();
      if (!code || !desc || /^[-–—]+$/.test(desc)) continue;
      if (!centreWiseNameByCode.has(code)) {
        centreWiseNameByCode.set(code, desc);
      }
      const compact = code.replace(/[\s-]+/g, '');
      if (compact && !centreWiseNameByCode.has(compact)) {
        centreWiseNameByCode.set(compact, desc);
      }
    }
  }

  let matches: LookupMatchItem[] = orderedHits
    .sort(
      (a, b) =>
        categoryOrder[a.category] - categoryOrder[b.category] ||
        compareHits(a, b),
    )
    .map((hit) => {
      if (hit.category === 'job_card') {
        const chassisNo = getColValue(hit.headers, hit.row, [
          /^chassis\s*no\.?$/i,
          /chassis|vin/i,
        ]);
        const jobCardNo = getColValue(hit.headers, hit.row, [
          /^job\s*card\s*no\.?$/i,
          /job\s*card/i,
        ]);
        const serviceType = getColValue(hit.headers, hit.row, [
          /^service\s*type$/i,
        ]);
        const jobDate = getColValue(hit.headers, hit.row, [
          /^job\s*date$/i,
          /date/i,
        ]);
        const customerName = getColValue(hit.headers, hit.row, [
          /^customer\s*name$/i,
          /customer/i,
        ]);
        const model = getColValue(hit.headers, hit.row, [/^model$/i]);
        const regNo = getColValue(hit.headers, hit.row, [
          /^veh\.?\s*reg\.?\s*no\.?$/i,
          /reg/i,
        ]);
        const km = getColValue(hit.headers, hit.row, [/^km$/i, /mileage/i]);
        const engineNo = getColValue(hit.headers, hit.row, [
          /^engine\s*no\.?$/i,
          /engine/i,
        ]);
        const floorGroup = getColValue(hit.headers, hit.row, [
          /^floor\s*group$/i,
          /floor/i,
        ]);
        const closeStatus = getColValue(hit.headers, hit.row, [
          /^close\s*status$/i,
        ]);
        const billStatus = getColValue(hit.headers, hit.row, [
          /^bill\s*status$/i,
        ]);
        const rawLabour = getColValue(hit.headers, hit.row, [
          /^labour\s*amt$/i,
          /labour/i,
        ]);
        const rawSpare = getColValue(hit.headers, hit.row, [
          /^spare\s*amt$/i,
          /spare/i,
        ]);

        const parseAmt = (raw: string): number => {
          const n = Number(String(raw || '').replace(/,/g, '').trim());
          return Number.isFinite(n) ? n : 0;
        };
        const labourNum = parseAmt(rawLabour);
        const spareNum = parseAmt(rawSpare);
        const totalNum = labourNum + spareNum;

        const formatAmt = (raw: string, num: number): string =>
          raw !== '' && Number.isFinite(num)
            ? num.toLocaleString('en-IN', { maximumFractionDigits: 2 })
            : '';

        const fields: Array<{ label: string; value: string }> = [];
        if (jobCardNo) fields.push({ label: 'Job Card No', value: jobCardNo });
        if (serviceType)
          fields.push({ label: 'Service Type', value: serviceType });
        if (jobDate) fields.push({ label: 'Job Date', value: jobDate });
        if (customerName)
          fields.push({ label: 'Customer Name', value: customerName });
        if (regNo) fields.push({ label: 'Veh. Reg. No', value: regNo });
        if (km) fields.push({ label: 'KM', value: km });
        if (engineNo) fields.push({ label: 'Engine No', value: engineNo });
        if (floorGroup)
          fields.push({ label: 'Floor Group', value: floorGroup });
        if (closeStatus)
          fields.push({ label: 'Close Status', value: closeStatus });
        if (billStatus)
          fields.push({ label: 'Bill Status', value: billStatus });
        if (rawLabour !== '') {
          fields.push({
            label: 'Labour Amt',
            value: formatAmt(rawLabour, labourNum),
          });
        }
        if (rawSpare !== '') {
          fields.push({
            label: 'Spare Amt',
            value: formatAmt(rawSpare, spareNum),
          });
        }
        if (totalNum > 0) {
          fields.push({
            label: 'Total Amt',
            value: totalNum.toLocaleString('en-IN', {
              maximumFractionDigits: 2,
            }),
          });
        }

        return {
          category: hit.category,
          tabName: hit.tabName,
          rowNum: hit.rowNum,
          itemCode: chassisNo || effectiveCode.toUpperCase(),
          title: regNo || (jobCardNo ? `Job Card #${jobCardNo}` : chassisNo),
          stock: '',
          ...(jobDate ? { stockUpdatedAt: jobDate } : {}),
          location: '',
          ptsPrice: '',
          otcPrice: '',
          mrp: '',
          model,
          fields,
        };
      }

      if (hit.category === 'spd_stock') {
        const itemCode = getColValue(hit.headers, hit.row, [
          /^item\s*code$/i,
          /^itemcode$/i,
        ]);
        const title = getColValue(hit.headers, hit.row, [
          /^description$/i,
          /^discription$/i,
        ]);
        const metaColumns: Array<{ label: string; pattern: RegExp }> = [
          { label: 'Cat', pattern: /^cat$/i },
          { label: 'Ob', pattern: /^ob$/i },
        ];
        const metaFields = metaColumns.flatMap(({ label, pattern }) => {
          const idx = hit.headers.findIndex((h) => pattern.test(h.trim()));
          if (idx === -1) return [];
          const rawVal = cleanVal(hit.row[idx]);
          return rawVal ? [{ label, value: rawVal }] : [];
        });
        const spdColumns: Array<{ label: string; pattern: RegExp }> = [
          { label: 'SPD Stock', pattern: /^spd\s*stock$/i },
          { label: 'TR Stock', pattern: /^tr\s*stock$/i },
          { label: 'WHKP Stock', pattern: /^whkp\s*stock$/i },
          { label: 'PTS A Stock', pattern: /^pts\s*a\s*stock$/i },
          { label: 'PTS B Stock', pattern: /^pts\s*b\s*stock$/i },
        ];
        const stockFields = spdColumns.map(({ label, pattern }) => {
          const idx = hit.headers.findIndex((h) => pattern.test(h.trim()));
          const rawVal =
            idx !== -1 ? (hit.row[idx] ?? '').trim() || '0' : '0';
          return { label, value: rawVal.replace(/\.00$/, '') };
        });
        const formatSpdPrice = (raw: string): string => {
          const cleaned = cleanPrice(raw);
          if (!cleaned) return '';
          const n = Number(cleaned.replace(/,/g, ''));
          return Number.isFinite(n)
            ? n.toLocaleString('en-IN', { maximumFractionDigits: 2 })
            : cleaned;
        };
        const mrpPrice = formatSpdPrice(
          getColValue(hit.headers, hit.row, [/^mrp\s*price$/i, /^mrp$/i]),
        );
        const ptsPrice = formatSpdPrice(
          getColValue(hit.headers, hit.row, [
            /^pts\s*price$/i,
            /^pts\s*offer\s*price$/i,
          ]),
        );
        const fields = [...metaFields, ...stockFields];

        return {
          category: hit.category,
          tabName: hit.tabName,
          rowNum: hit.rowNum,
          itemCode: itemCode || effectiveCode,
          title,
          stock: '',
          ...(hit.stockUpdatedAt ? { stockUpdatedAt: hit.stockUpdatedAt } : {}),
          location: '',
          ptsPrice,
          otcPrice: '',
          mrp: mrpPrice,
          model: '',
          fields,
        };
      }

      if (hit.category === 'shipment_info') {
        const itemCode = getColValue(hit.headers, hit.row, [
          /^itemcode\/?\s*parts?/i,
          /^item\s*code/i,
        ]);
        const effectiveItemCode = itemCode || effectiveCode;
        const normalizedShipCode = effectiveItemCode.trim().toUpperCase();
        const compactShipCode = normalizedShipCode.replace(/[\s-]+/g, '');
        const itemName =
          centreWiseNameByCode.get(normalizedShipCode) ||
          centreWiseNameByCode.get(compactShipCode) ||
          '';

        const formatShipVal = (raw: string, treatZeroAsPending = false) => {
          const v = (raw ?? '').replace(/\r?\n+/g, ' ').trim();
          if (
            !v ||
            /^[-–—]+$/.test(v) ||
            /^00[./-]00[./-]0000$/.test(v) ||
            (treatZeroAsPending && /^0+(?:\.0+)?$/.test(v))
          ) {
            return 'Pending';
          }
          return v;
        };

        // Ordered per user's display serial (Row 1 of Shipment Information, with slot 7 = Col A Sales Order No.):
        // 1  2
        // 3
        // 4  5
        // 6
        // 7  8
        // 9
        const orderedSpec: Array<{
          label: string;
          patterns: RegExp[];
          treatZeroAsPending?: boolean;
        }> = [
          {
            label: 'Shipment Number',
            patterns: [/^shipment\s*number$/i, /^col\s*shp\s*no\.?$/i],
          },
          {
            label: 'Invoice Date',
            patterns: [/^inv(?:oice)?\s*date$/i],
          },
          {
            label: 'Invoice Qty.',
            patterns: [/^invoice\s*qty\.?$/i],
            treatZeroAsPending: true,
          },
          {
            label: 'Delivery Number',
            patterns: [/^delivery\s*number$/i, /^delivery$/i],
          },
          {
            label: 'Delivery Date',
            patterns: [/^delivery\s*date$/i, /^del\.?\s*date$/i],
          },
          {
            label: 'Delivery Qty.',
            patterns: [/^delivery\s*qty\.?$/i, /^del\.?\s*qty\.?$/i],
            treatZeroAsPending: true,
          },
          {
            label: 'Sales Order No.',
            patterns: [/^sales\s*order(?:\s*no\.?)?$/i],
          },
          {
            label: 'Sales Order Date',
            patterns: [/^(?:so|sales\s*order)\s*date$/i],
          },
          {
            label: 'Item Qty.',
            patterns: [/^item\s*qty\.?$/i],
          },
        ];

        const usedCols = new Set<number>();
        const orderedFields: Array<{ label: string; value: string }> = [];
        for (const spec of orderedSpec) {
          const colIdx = hit.headers.findIndex((h) =>
            spec.patterns.some((pat) => pat.test(h.trim())),
          );
          if (colIdx !== -1) usedCols.add(colIdx);
          const rawCell = colIdx !== -1 ? (hit.row[colIdx] ?? '') : '';
          orderedFields.push({
            label: spec.label,
            value: formatShipVal(rawCell, spec.treatZeroAsPending),
          });
        }

        const extraFields: Array<{ label: string; value: string }> = [];
        for (let c = 0; c < hit.headers.length; c++) {
          if (usedCols.has(c)) continue;
          const label = hit.headers[c].trim();
          if (
            !label ||
            /^column\s+\d+$/i.test(label) ||
            /^itemcode\/?\s*parts?/i.test(label) ||
            /^item\s*code/i.test(label)
          ) {
            continue;
          }
          const val = formatShipVal(hit.row[c] ?? '');
          if (val === 'Pending') continue;
          extraFields.push({ label, value: val });
        }

        return {
          category: hit.category,
          tabName: hit.tabName,
          rowNum: hit.rowNum,
          itemCode: effectiveItemCode,
          title: itemName,
          stock: '',
          ...(hit.stockUpdatedAt ? { stockUpdatedAt: hit.stockUpdatedAt } : {}),
          location: '',
          ptsPrice: '',
          otcPrice: '',
          mrp: '',
          model: '',
          fields: [...orderedFields, ...extraFields.slice(0, 5)],
        };
      }

      const itemCode = getColValue(hit.headers, hit.row, [
        /^itemcode$/i,
        /^item\s*code$/i,
        /^itemcode\/?\s*part/i,
        /^tml\s*code$/i,
      ]);
      const title = getColValue(hit.headers, hit.row, [
        /^discription$/i,
        /^description$/i,
      ]);
      const stock =
        hit.category === 'current_stock'
          ? getColValue(hit.headers, hit.row, [/^qty$/i, /^stock$/i]).replace(
              /\.00$/,
              '',
            )
          : '';
      const rawLocation =
        hit.category === 'current_stock'
          ? getColValue(hit.headers, hit.row, [/^location$/i])
          : '';
      const location = rawLocation === '0' ? '' : rawLocation;
      const model = getColValue(hit.headers, hit.row, [
        /^model$/i,
        /^model\s*\(pts\)$/i,
      ]);

      const rowPts = cleanPrice(
        getColValue(hit.headers, hit.row, [
          /^pts\s*offer\s*price$/i,
          /^offer\s*pts\s*price$/i,
          /^pts\s*price$/i,
        ]),
      );
      const rowOtc = cleanPrice(
        getColValue(hit.headers, hit.row, [
          /^regular\s*offer\s*price\s*\(otc\)$/i,
          /^offer\s*otc\s*price$/i,
          /^otc\s*price$/i,
        ]),
      );
      const rowMrp = cleanPrice(
        getColValue(hit.headers, hit.row, [/^mrp$/i, /pts\s*price\/\s*mrp/i]),
      );

      const isLocalCurrentStock =
        hit.category === 'current_stock' && hit.originType === 'L';

      // Always show Alternative Code pricing (PTS Offer, OTC, MRP);
      // Local market (F/L = L) items in Current Stock get NO offers — ONLY MRP.
      const ptsPrice = isLocalCurrentStock ? '' : rowPts;
      const otcPrice = isLocalCurrentStock ? '' : rowOtc;
      const mrp = rowMrp;

      const fields: Array<{ label: string; value: string }> = [];
      if (hit.category === 'alternative_code') {
        const altCols: RegExp[] = [
          /^spd\s*code$/i,
          /^pts\.alt\.code$/i,
          /^alt\.code\s*\(tml\)$/i,
          /^tml\s*code$/i,
          /^alt\.dft$/i,
          /^cat$/i,
          /^ob$/i,
          /^isnls$/i,
        ];
        for (const pat of altCols) {
          const idx = hit.headers.findIndex((h) => pat.test(h.trim()));
          if (idx !== -1) {
            const label = hit.headers[idx].trim();
            const val = cleanVal(hit.row[idx]);
            if (val && val !== '0') {
              fields.push({ label, value: val });
            }
          }
        }
      } else {
        const altItem = getColValue(hit.headers, hit.row, [
          /^alternator\s*itemcode$/i,
        ]);
        if (altItem) fields.push({ label: 'Alt Code', value: altItem });
      }

      const resolvedCode = itemCode || effectiveCode;
      const infoEntry = itemDetailsByCode.get(resolvedCode.trim().toUpperCase());

      return {
        category: hit.category,
        ...(hit.category === 'current_stock' && hit.originType
          ? { originType: hit.originType }
          : {}),
        tabName: hit.tabName,
        rowNum: hit.rowNum,
        itemCode: resolvedCode,
        title,
        stock,
        ...(hit.category === 'current_stock' && hit.stockUpdatedAt
          ? { stockUpdatedAt: hit.stockUpdatedAt }
          : {}),
        location,
        ptsPrice,
        otcPrice,
        mrp,
        model: model || infoEntry?.model || '',
        ...(infoEntry?.imageUrl ? { imageUrl: infoEntry.imageUrl } : {}),
        fields,
      };
    });

  // Deduplicate images across cards so the same item/image is shown only once (on the first matching card, e.g. Current Stock),
  // while distinct Alternative item codes with their own images still show their respective image.
  const seenCardImageUrls = new Set<string>();
  const seenCardImageCodes = new Set<string>();
  matches = matches.map((card) => {
    if (!card.imageUrl) return card;
    const codeKey = (card.itemCode || '').trim().toUpperCase();
    if (
      seenCardImageUrls.has(card.imageUrl) ||
      (codeKey && seenCardImageCodes.has(codeKey))
    ) {
      const { imageUrl: _omit, ...rest } = card;
      return rest;
    }
    seenCardImageUrls.add(card.imageUrl);
    if (codeKey) seenCardImageCodes.add(codeKey);
    return card;
  });

  // Fallback: if code wasn't in stock/alt/spd/shipment tabs but exists in "Item Details info"
  if (matches.length === 0) {
    const directInfo = itemDetailsByCode.get(
      effectiveCode.trim().toUpperCase(),
    );
    if (directInfo) {
      matches = [
        {
          tabName: directInfo.tabName,
          rowNum: directInfo.rowNum,
          itemCode: directInfo.itemCode,
          title: directInfo.description,
          stock: '',
          location: '',
          ptsPrice: '',
          otcPrice: '',
          mrp: '',
          model: directInfo.model,
          ...(directInfo.imageUrl ? { imageUrl: directInfo.imageUrl } : {}),
          fields: [],
        },
      ];
    }
  }

  if (matches.length === 0 && effectiveDesc && !fallbackDescription) {
    const descMatches = findChatLookupCards(
      targetSheet,
      effectiveDesc,
      '',
      { ...options, allowDescriptionMatch: true },
    );
    if (descMatches.length > 0) {
      return {
        effectiveCode,
        ...(effectiveDesc ? { scannedDescription: effectiveDesc } : {}),
        matches: descMatches,
      };
    }
  }

  return {
    effectiveCode,
    ...(effectiveDesc ? { scannedDescription: effectiveDesc } : {}),
    matches,
  };
}

function extractPartCodeTokensFromText(text: string): string[] {
  const normalized = text.replace(/[০-৯]/g, (ch) =>
    String('০১২৩৪৫৬৭৮৯'.indexOf(ch)),
  );
  const rawTokens = normalized.match(/\]?[A-Za-z0-9][A-Za-z0-9_/-]{4,}/g) || [];
  const results: string[] = [];
  for (const rawTok of rawTokens) {
    if (!/\d/.test(rawTok)) continue;
    // Skip dates like 21.11.2026, 04/2026, 19-11-2026
    if (/^\d{1,2}[./-]\d{1,2}(?:[./-]\d{2,4})?$/.test(rawTok)) continue;
    if (/^\d{1,2}\/\d{4}$/.test(rawTok)) continue;
    // Skip Bangladesh mobile numbers (01XXXXXXXXX)
    if (/^01\d{9}$/.test(rawTok)) continue;
    // Skip VIN / Chassis numbers
    if (/^MAT[A-Z0-9]{8,}$/i.test(rawTok)) continue;
    // Require either >= 6 chars or alphanumeric mix (e.g. F002H23570, TMGOEOCH4015EX)
    const cleanTok = rawTok.replace(/^\]/, '');
    const hasAlpha = /[A-Za-z]/.test(cleanTok);
    if (cleanTok.length < 6 && !hasAlpha) continue;
    // Handle raw barcode with AIM prefix ]C1... -> last 12 chars if non-TMGO
    if (/^\][A-Za-z][0-9]/.test(rawTok)) {
      const parsed = parseScannedItemCode(rawTok);
      if (parsed.itemCode) results.push(parsed.itemCode);
    } else {
      results.push(cleanTok);
    }
  }
  return results;
}

function findChatLookupCards(
  targetSheet: SheetState,
  userMessage: string,
  recentHistoryText: string,
  options?: {
    allowTongiStock?: boolean;
    allowCurrentStock?: boolean;
    branchStockTabName?: string;
    allowDescriptionMatch?: boolean;
  },
): LookupMatchItem[] {
  const trimmed = userMessage.trim();
  if (!trimmed) return [];

  const normalizedMsg = trimmed.replace(/[০-৯]/g, (ch) =>
    String('০১২৩৪৫৬৭৮৯'.indexOf(ch)),
  );
  const normalizedHist = recentHistoryText.replace(/[০-৯]/g, (ch) =>
    String('০১২৩৪৫৬৭৮৯'.indexOf(ch)),
  );

  // Exclude non-part query domains that have their own specialized text format
  const asksGrv =
    /\bgrv\b/i.test(normalizedMsg) ||
    trimmed.includes('জিআরভি') ||
    (/\bgrv\b/i.test(normalizedHist) && /\d/.test(normalizedMsg));
  if (asksGrv) return [];

  if (
    /\b(?:free\s*service|general\s*service|servicing|service\s*items?)\b|ফ্রি\s*সার্ভিস|জেনারেল\s*সার্ভিস|সার্ভিসিং|সার্ভিস\s*আইটেম/iu.test(
      normalizedMsg,
    ) ||
    (/\bservice\b/i.test(normalizedMsg) &&
      !/\bservice\s*(?:history|type)\b/i.test(normalizedMsg) &&
      /\b(?:price|dam|rate|cost|khoroch|lagbe|lage|ki\s*ki|parts|oil|filter)\b|দাম|কত|লাগে/iu.test(
        normalizedMsg,
      ))
  ) {
    return [];
  }
  if (
    /\b(?:man\s*power|manpower|staff|employee|designation|officer|manager|supervisor|technician|mechanic|advisor|incharge)\b/i.test(
      normalizedMsg,
    )
  ) {
    return [];
  }
  if (
    options?.allowCurrentStock !== false &&
    !options?.allowTongiStock &&
    botConfig.enableAllModelPartsAnalysis !== false &&
    isPanchagarOrderAnalysisQuery(trimmed, recentHistoryText)
  ) {
    return [];
  }

  const codeTokens = extractPartCodeTokensFromText(trimmed);
  const hasExplicitLongCode = codeTokens.some((c) => c.length >= 8);

  if (!hasExplicitLongCode) {
    // Vehicle registration numbers (e.g., 13-9298, 12-4772) or VIN/JobCard queries
    if (/\b\d{1,2}\s*[-–]\s*\d{3,5}\b/.test(normalizedMsg)) return [];
    if (/\bMAT[A-Z0-9]{6,}\b/i.test(normalizedMsg)) return [];
    if (
      /\b(?:job\s*card|jobcard|gari|garir|vehicle|chassis|engine\s*no|service\s*history|issue\s*report|open\s*job)\b/i.test(
        normalizedMsg,
      )
    ) {
      return [];
    }
  }

  // 1) Raw QR / single-token Barcode pasted into chat
  if (trimmed.includes('#') || /^\]?[a-z0-9]{6,}$/i.test(trimmed)) {
    const res = lookupPartCards(targetSheet, trimmed, '', options);
    if (res.matches.length > 0) return res.matches;
  }

  // 2) Message contains an explicit part code token (e.g. "252718130132 — share details this item")
  if (codeTokens.length > 0) {
    const sorted = [...codeTokens].sort((a, b) => b.length - a.length);
    for (const tok of sorted) {
      const res = lookupPartCards(targetSheet, tok, '', options);
      if (res.matches.length > 0) return res.matches;
    }
  }

  // 3) Follow-up asking specifically for details / price / stock / shipment using prior part code
  const asksFollowUpCardInfo =
    /\b(?:details|detail|info|information|price|dam|rate|stock|shipment|invoice|challan|alt|alternative|spd|sob|shob|bistarito|dekhao|daw|dao|share)\b/i.test(
      normalizedMsg,
    ) || /বিস্তারিত|দাম|স্টক|শিপমেন্ট|সব/u.test(trimmed);

  if (codeTokens.length === 0 && asksFollowUpCardInfo && recentHistoryText) {
    const histTokens = extractPartCodeTokensFromText(recentHistoryText);
    if (histTokens.length > 0) {
      const latestCode = histTokens[histTokens.length - 1];
      const res = lookupPartCards(targetSheet, latestCode, '', options);
      if (res.matches.length > 0) {
        if (
          /\b(?:shipment|invoice|challan)\b/i.test(normalizedMsg) &&
          !/\b(?:stock|price|dam|details|detail|alt|alternative|spd)\b/i.test(
            normalizedMsg,
          )
        ) {
          const shipOnly = res.matches.filter(
            (m) => m.category === 'shipment_info',
          );
          if (shipOnly.length > 0) return shipOnly;
        }
        return res.matches;
      }
    }
  }

  // Only return cards in chat when user explicitly asks using an ItemCode / Part Number (steps 1-3).
  // Description-only lookup (step 4) is reserved strictly for barcode scanner fallback (`allowDescriptionMatch: true`).
  if (!options?.allowDescriptionMatch) {
    return [];
  }

  // 4) Part description / name lookup in Current Stock & Alternative Code
  const partStopWords = new Set([
    'share',
    'details',
    'detail',
    'this',
    'item',
    'items',
    'part',
    'parts',
    'info',
    'information',
    'price',
    'rate',
    'mrp',
    'otc',
    'pts',
    'offer',
    'stock',
    'location',
    'shipment',
    'alternative',
    'alt',
    'code',
    'please',
    'pls',
    'dam',
    'koto',
    'taka',
    'ase',
    'ache',
    'kina',
    'koyta',
    'koita',
    'er',
    'ta',
    'ti',
    'gulo',
    'gulor',
    'dao',
    'daw',
    'deben',
    'din',
    'koro',
    'dekhao',
    'janan',
    'bolen',
    'kothay',
    'what',
    'how',
    'much',
    'for',
    'the',
    'and',
    'with',
    'from',
    'you',
    'have',
    'hi',
    'hello',
    'thanks',
    'thank',
    'assalamu',
    'alaikum',
  ]);
  const modelOnlyWords = new Set([
    'lpt',
    'lpk',
    'ace',
    'magic',
    'intra',
    'signa',
    'prima',
    'xenon',
    'safari',
    'indigo',
    'indica',
    'bs3',
    'bs4',
    'bs6',
    'bsiii',
    'bsiv',
  ]);

  const keywords = normalizedMsg
    .toLowerCase()
    .replace(/[^a-z0-9\s-]/g, ' ')
    .split(/\s+/)
    .map((w) => w.trim())
    .filter((w) => w.length >= 3 && !partStopWords.has(w));

  const nonModelKeywords = keywords.filter((w) => !modelOnlyWords.has(w));
  if (
    keywords.length < 2 &&
    !(nonModelKeywords.length === 1 && nonModelKeywords[0].length >= 5)
  ) {
    return [];
  }
  if (nonModelKeywords.length === 0) return [];

  const tabs = getEffectiveSheetTabs(targetSheet);
  const scoredCodes: Array<{ code: string; score: number }> = [];

  for (const tab of tabs) {
    const lower = tab.tabName.trim().toLowerCase();
    const isTongiTab =
      /tongi[_\s-]*stock/i.test(lower) ||
      (lower.includes('tongi') && lower.includes('stock'));
    const isBranchMatch =
      Boolean(options?.branchStockTabName) &&
      lower === options!.branchStockTabName!.trim().toLowerCase();
    const isCurr =
      (options?.allowCurrentStock !== false && lower.includes('current stock')) ||
      (Boolean(options?.allowTongiStock) && isTongiTab) ||
      isBranchMatch;
    const isAlt = lower.includes('alternative');
    if (!isCurr && !isAlt) continue;

    const codeIdx = tab.headers.findIndex((h) =>
      /^(?:itemcode|item\s*code|itemcode\/?\s*part)/i.test(h.trim()),
    );
    const descIdx = tab.headers.findIndex((h) =>
      /^(?:discription|description)$/i.test(h.trim()),
    );
    const modelIdx = tab.headers.findIndex((h) =>
      /^(?:model|model\s*\(pts\))$/i.test(h.trim()),
    );
    if (codeIdx === -1 || descIdx === -1) continue;

    for (const row of tab.rows) {
      const desc = (row[descIdx] ?? '').toLowerCase();
      const model = modelIdx !== -1 ? (row[modelIdx] ?? '').toLowerCase() : '';
      const code = (row[codeIdx] ?? '').trim();
      if (!desc || !code) continue;

      const haystack = `${desc} ${model}`;
      let hits = 0;
      let descHits = 0;
      for (const kw of keywords) {
        if (haystack.includes(kw)) hits++;
        if (desc.includes(kw)) descHits++;
      }

      if (hits === keywords.length && descHits >= Math.min(2, nonModelKeywords.length)) {
        const score =
          hits * 100 + descHits * 40 + (isCurr ? 50 : 0) - desc.length * 0.1;
        scoredCodes.push({ code, score });
      }
    }
  }

  if (scoredCodes.length === 0) return [];
  scoredCodes.sort((a, b) => b.score - a.score);

  const uniqueTopCodes: string[] = [];
  for (const entry of scoredCodes) {
    const norm = entry.code.toLowerCase();
    if (!uniqueTopCodes.some((c) => c.toLowerCase() === norm)) {
      uniqueTopCodes.push(entry.code);
      if (uniqueTopCodes.length >= 2) break;
    }
  }

  const primaryRes = lookupPartCards(targetSheet, uniqueTopCodes[0], '', options);
  return primaryRes.matches;
}

interface VehicleEngineOilMatch {
  rowNum: number;
  matchedModelLabel: string;
  allModelsInRow: string;
  gradeText: string;
  isCi4: boolean;
  needQty: number;
  score: number;
}

const VEHICLE_OIL_QUERY_NOISE = new Set([
  'engine', 'oil', 'mobil', 'koto', 'liter', 'liters', 'litre', 'litres', 'ltr',
  'ltrs', 'l', 'dam', 'price', 'rate', 'qty', 'quantity', 'lagbe', 'lage',
  'lagbo', 'gari', 'garir', 'garite', 'vehicle', 'vehicles', 'model', 'models',
  'te', 'er', 'ta', 'ti', 'ke', 'koy', 'koi', 'ki', 'ase', 'ache', 'hoy',
  'hobe', 'deben', 'dao', 'daw', 'bolen', 'bolo', 'workshop', 'counter', 'otc',
  'pts', 'mak', 'tmgo', 'tata', 'grade', 'ch4', 'ci4', '15w40', '5w30', 'jonno',
  'for', 'in', 'of', 'need', 'require', 'required', 'capacity', 'change',
  'servicing', 'service', 'general', 'free', 'item', 'items', 'part', 'parts',
  'filter', 'filters', 'fuel', 'feul', 'air', 'water', 'separator', 'kore',
  'korbo', 'kora', 'korte', 'korle', 'khoroch', 'cost', 'package', 'kit',
  'month', 'months', 'km', 'min', 'max', 'taka', 'tk', 'porbe', 'dibo', 'nibo',
  'ar', 'and', 'with', 'how', 'much', 'many', 'does', 'take', 'takes', 'needed',
  'plus', 'patta', 'patla', 'mota', 'garo', 'korechi', 'asesi', 'aschi', 'asi',
]);

const GENERIC_VEHICLE_TOKENS = new Set([
  'cab', 'bus', 'tipper', 'truck', 'chassis', 'pickup', 'bs3', 'bs4', 'bs6',
  'sleeper', 'special', 'power', 'steering', 'mover', 'prime', 'box', 'cum',
  'high', 'way', 'cowl', 'bodybuild', 'non', 'ac', 'di', 'rx', 'cr', 'tc',
  'tcic', 'plus', 'ex', 'lx', 'hd',
]);

function normalizeVehicleTokens(raw: string, stripOilNoise = false): string[] {
  let s = raw
    .replace(/[০-৯]/g, (ch) => String('০১২৩৪৫৬৭৮৯'.indexOf(ch)))
    .replace(/টাটা/g, ' tata ')
    .replace(/ইন্ট্রা/g, ' intra ')
    .replace(/প্রাইমা/g, ' prima ')
    .replace(/আল্ট্রা/g, ' ultra ')
    .replace(/সিগনা/g, ' signa ')
    .replace(/জেনন/g, ' xenon ')
    .replace(/যোধা/g, ' yodha ')
    .replace(/সাথী/g, ' saathi ')
    .replace(/যমুনা/g, ' jamuna ')
    .replace(/টিপার/g, ' tipper ')
    .replace(/বাস/g, ' bus ')
    .replace(/পিকআপ/g, ' pickup ')
    .toLowerCase();

  if (stripOilNoise) {
    s = s
      .replace(/\bci[-\s]?4(?:\s*plus|\+)?\b/gi, ' ')
      .replace(/\bch[-\s]?4\b/gi, ' ')
      .replace(/\b15w[-\s]?40\b|\b5w[-\s]?30\b/gi, ' ')
      .replace(/\bengine\s*oil\b/gi, ' ');
  }

  s = s
    .replace(/\btat\b/g, 'tata')
    .replace(/\bbs[-\s]*iii\b/g, 'bs3')
    .replace(/\bbs[-\s]*iv\b/g, 'bs4')
    .replace(/\bbs[-\s]*vi\b/g, 'bs6')
    .replace(/\bcr[-\s]*di\b/g, 'crdi')
    .replace(/\bht[-\s]*2\b/g, 'ht2')
    .replace(/\bex[-\s]*2\b/g, 'ex2');

  const rawTokens = s.match(/[a-z0-9]+(?:\.[a-z0-9]+)?/g) ?? [];
  const out = new Set<string>();
  for (const tok of rawTokens) {
    if (stripOilNoise && VEHICLE_OIL_QUERY_NOISE.has(tok)) continue;
    out.add(tok);
    if (tok.includes('.')) {
      for (const part of tok.split('.')) {
        if (part && (!stripOilNoise || !VEHICLE_OIL_QUERY_NOISE.has(part))) {
          out.add(part);
        }
      }
    }
    const splitBoundary = tok
      .replace(/([a-z])(\d)/g, '$1 $2')
      .replace(/(\d)([a-z])/g, '$1 $2')
      .split(/\s+/);
    if (splitBoundary.length > 1) {
      const keepCompositePieces =
        tok.length >= 5 && !/^(?:v10|v20|ex2|ht2|bs3|bs4|bs6|4x2|6x4)$/i.test(tok);
      if (keepCompositePieces) {
        for (const piece of splitBoundary) {
          if (piece.length >= 2) out.add(piece);
        }
      }
    }
  }
  return Array.from(out);
}

function matchEngineOilQtyTab(
  scopedTabs: SheetTab[],
  queryText: string,
): VehicleEngineOilMatch[] {
  const qtyTab =
    scopedTabs.find((t) => /engine\s*oil\s*qty/i.test(t.tabName)) ||
    scopedTabs.find((t) => /engine\s*oil/i.test(t.tabName));
  if (!qtyTab || qtyTab.rows.length === 0) return [];

  const qTokens = normalizeVehicleTokens(queryText, true);
  if (qTokens.length === 0) return [];
  const specificQueryTokens = qTokens.filter((t) => !GENERIC_VEHICLE_TOKENS.has(t));
  if (specificQueryTokens.length === 0) return [];

  const h = qtyTab.headers;
  const modelColIdx = Math.max(
    0,
    h.findIndex((c) => /^model$/i.test(c.trim())),
  );
  const gradeColIdx = (() => {
    const idx = h.findIndex((c) => /description|discription|grade/i.test(c.trim()));
    return idx !== -1 ? idx : 1;
  })();
  const qtyColIdx = (() => {
    const idx = h.findIndex((c) => /need\s*qty|qty|liter/i.test(c.trim()));
    return idx !== -1 ? idx : 2;
  })();

  const scoreToken = (tok: string): number => {
    if (/\d/.test(tok) && tok.length >= 2) return 30;
    if (
      /^(?:intra|prima|ultra|signa|xenon|yodha|saathi|jamuna|crdi|abs|mega|super|hopper|xlt|ht)$/.test(
        tok,
      )
    ) {
      return 22;
    }
    if (/^(?:lpt|lpk|lpo|lps|lp|sfc|ace)$/.test(tok)) return 12;
    return 8;
  };

  const results: VehicleEngineOilMatch[] = [];
  for (let r = 0; r < qtyTab.rows.length; r++) {
    const row = qtyTab.rows[r];
    const allModelsInRow = (row[modelColIdx] ?? '').trim();
    const gradeText = (row[gradeColIdx] ?? '').trim();
    const rawQty = (row[qtyColIdx] ?? '').replace(/[^0-9.]/g, '').trim();
    const needQty = Number(rawQty);
    if (!allModelsInRow || !Number.isFinite(needQty) || needQty <= 0) continue;

    const segments = allModelsInRow
      .split(/,\s*(?=[A-Za-z(]{2,}|\d{3}\b)/)
      .map((seg) => seg.trim())
      .filter(Boolean);
    const candidates = segments.length > 0 ? segments : [allModelsInRow];

    let bestSegScore = 0;
    let bestSegLabel = candidates[0];

    for (const seg of candidates) {
      const segTokens = new Set(normalizeVehicleTokens(seg, false));
      let segScore = 0;
      let matchedDistinctive = false;
      let matchedCount = 0;

      for (const qt of qTokens) {
        if (segTokens.has(qt)) {
          matchedCount++;
          const w = scoreToken(qt);
          segScore += w;
          if (w >= 20) matchedDistinctive = true;
        }
      }

      if (!matchedDistinctive) continue;
      if (matchedCount === qTokens.length && matchedCount >= 2) {
        segScore += 25;
      } else if (
        specificQueryTokens.length > 0 &&
        specificQueryTokens.every((t) => segTokens.has(t))
      ) {
        segScore += 18;
      }

      if (segScore > bestSegScore) {
        bestSegScore = segScore;
        bestSegLabel = seg;
      }
    }

    if (bestSegScore >= 20) {
      results.push({
        rowNum: r + 1,
        matchedModelLabel: bestSegLabel,
        allModelsInRow,
        gradeText,
        isCi4: /ci[-\s]?4/i.test(gradeText),
        needQty,
        score: bestSegScore,
      });
    }
  }

  if (results.length === 0) return [];
  results.sort((a, b) => b.score - a.score || a.rowNum - b.rowNum);
  const topScore = results[0].score;
  return results.filter((r) => topScore - r.score <= 5).slice(0, 3);
}

function detectGeneralServiceQuery(
  userMessage: string,
  recentHistoryText = '',
): { isGeneralService: boolean; isExplicitFreeService: boolean } {
  const normMsg = userMessage
    .replace(/[০-৯]/g, (ch) => String('০১২৩৪৫৬৭৮৯'.indexOf(ch)))
    .trim();
  const normHist = recentHistoryText
    .replace(/[০-৯]/g, (ch) => String('০১২৩৪৫৬৭৮৯'.indexOf(ch)))
    .trim();

  const isVinOrRegOrJobQuery =
    /\bMAT[A-Z0-9]{6,}\b/i.test(normMsg) ||
    /\b\d{1,2}\s*[-–]\s*\d{3,5}\b/.test(normMsg) ||
    /\b(?:job\s*card|jobcard|issue\s*report|service\s*history|open\s*job)\b/i.test(
      normMsg,
    );

  const isExplicitFreeService =
    /\bfree\s*service\b|ফ্রি\s*সার্ভিস/iu.test(normMsg) ||
    (/\bfree\s*service\b|ফ্রি\s*সার্ভিস/iu.test(normHist) &&
      normalizeVehicleTokens(normMsg, true).length > 0 &&
      !isVinOrRegOrJobQuery);

  const directServiceIntent =
    !isVinOrRegOrJobQuery &&
    (/\b(?:servicing|sarvicing|general\s*service|free\s*service|service\s*items?|service\s*parts?|service\s*package|service\s*kit)\b|সার্ভিসিং|জেনারেল\s*সার্ভিস|ফ্রি\s*সার্ভিস|সার্ভিস\s*আইটেম/iu.test(
      normMsg,
    ) ||
      (/\bservice\b|সার্ভিস/iu.test(normMsg) &&
        /\b(?:dam|price|rate|cost|khoroch|lagbe|lage|ki\s*ki|korbo|kora|kore|korte|month|months|mas|km|filter|oil|parts|item)\b|দাম|কত|লাগে|মাস|কিমি|কবে/iu.test(
          normMsg,
        )));

  const historyServiceIntent =
    !isVinOrRegOrJobQuery &&
    (/\b(?:servicing|general\s*service|free\s*service|service\s*items?)\b|সার্ভিসিং|জেনারেল\s*সার্ভিস|ফ্রি\s*সার্ভিস|সার্ভিস\s*আইটেম/iu.test(
      normHist,
    ) &&
      (normalizeVehicleTokens(normMsg, true).length > 0 ||
        /\b(?:dam|price|rate|koto|workshop|counter|otc|pts|oil|filter|details)\b|দাম|কত|ফিল্টার/iu.test(
          normMsg,
        )));

  return {
    isGeneralService: directServiceIntent || historyServiceIntent,
    isExplicitFreeService,
  };
}

function buildGeneralServiceNote(
  scopedSheet: SheetState,
  freeServiceCatalogTab: SheetTab | undefined,
  userMessage: string,
  recentHistoryText: string,
  options: {
    isExplicitFreeService: boolean;
    hasFreeServiceInScope: boolean;
    primaryStockTab?: SheetTab;
    altTab?: SheetTab;
    stockTabLabel: string;
    stockSourceWithTime: string;
  },
): string {
  const scopedTabs = getEffectiveSheetTabs(scopedSheet);
  const combinedQuery = `${userMessage} ${recentHistoryText}`.trim();

  // 1) Engine Oil Qty & Grade for the queried vehicle model (or direct message first, then with history)
  let oilMatches = matchEngineOilQtyTab(scopedTabs, userMessage);
  if (oilMatches.length === 0 && recentHistoryText) {
    oilMatches = matchEngineOilQtyTab(scopedTabs, combinedQuery);
  }

  const parsePriceNum = (raw: string | undefined): number | null => {
    const cleaned = (raw ?? '').replace(/[^0-9.]/g, '').trim();
    if (!cleaned) return null;
    const n = Number(cleaned);
    return Number.isFinite(n) && n > 0 ? n : null;
  };
  const fmtMoney = (n: number): string =>
    n.toLocaleString('en-US', {
      minimumFractionDigits: Number.isInteger(n) ? 0 : 2,
      maximumFractionDigits: 2,
    });

  const lookupLiveItem = (
    itemCode: string,
    freeRowFallback?: {
      stock: string;
      location: string;
      pts: number | null;
      otc: number | null;
      mrp: number | null;
      description: string;
    },
  ) => {
    let stockQty = 0;
    let foundInPrimary = false;
    let fl = '';
    let pts: number | null = null;
    let otc: number | null = null;
    let mrp: number | null = null;
    let location = '';
    let desc = freeRowFallback?.description || '';

    if (options.primaryStockTab) {
      const h = options.primaryStockTab.headers;
      const codeIdx = h.findIndex((c) => /^item\s*code$|^itemcode$/i.test(c.trim()));
      const qtyIdx = h.findIndex((c) => /^qty$|^stock$/i.test(c.trim()));
      const flIdx = h.findIndex((c) => /^f\s*\/\s*l$/i.test(c.trim()));
      const ptsIdx = h.findIndex((c) => /^pts\s*offer\s*price$|^pts\s*price$/i.test(c.trim()));
      const otcIdx = h.findIndex((c) =>
        /^regular\s*offer\s*price\s*\(otc\)$|^otc\s*price$/i.test(c.trim()),
      );
      const mrpIdx = h.findIndex((c) => /^mrp$/i.test(c.trim()));
      const locIdx = h.findIndex((c) => /^location$/i.test(c.trim()));
      const descIdx = h.findIndex((c) => /^discription$|^description$/i.test(c.trim()));

      if (codeIdx !== -1) {
        const candidates = options.primaryStockTab.rows
          .filter(
            (r) =>
              (r[codeIdx] ?? '').trim().toUpperCase() === itemCode.toUpperCase() &&
              getCurrentStockFL(h, r) !== 'OTHER',
          )
          .sort((a, b) => {
            const qa = Number((qtyIdx !== -1 ? a[qtyIdx] : '0').replace(/,/g, '')) || 0;
            const qb = Number((qtyIdx !== -1 ? b[qtyIdx] : '0').replace(/,/g, '')) || 0;
            const hasQtyDiff = (qb > 0 ? 1 : 0) - (qa > 0 ? 1 : 0);
            if (hasQtyDiff !== 0) return hasQtyDiff;
            const fa = getCurrentStockFL(h, a) === 'F' ? 0 : 1;
            const fb = getCurrentStockFL(h, b) === 'F' ? 0 : 1;
            return fa - fb;
          });
        const best = candidates[0];
        if (best) {
          foundInPrimary = true;
          fl = flIdx !== -1 ? (best[flIdx] ?? '').trim().toUpperCase() : '';
          stockQty =
            qtyIdx !== -1
              ? Number((best[qtyIdx] ?? '0').replace(/,/g, '')) || 0
              : 0;
          const isLocal = fl === 'L';
          pts = !isLocal && ptsIdx !== -1 ? parsePriceNum(best[ptsIdx]) : null;
          otc = !isLocal && otcIdx !== -1 ? parsePriceNum(best[otcIdx]) : null;
          mrp = mrpIdx !== -1 ? parsePriceNum(best[mrpIdx]) : null;
          location = locIdx !== -1 ? (best[locIdx] ?? '').trim() : '';
          if (descIdx !== -1 && (best[descIdx] ?? '').trim()) {
            desc = (best[descIdx] ?? '').trim();
          }
        }
      }
    }

    if (options.altTab && fl !== 'L' && (pts === null || otc === null || mrp === null)) {
      const h = options.altTab.headers;
      const codeIdx = h.findIndex((c) => /^item\s*code|^itemcode/i.test(c.trim()));
      const ptsIdx = h.findIndex((c) => /^offer\s*pts\s*price$/i.test(c.trim()));
      const otcIdx = h.findIndex((c) => /^offer\s*otc\s*price$/i.test(c.trim()));
      const mrpIdx = h.findIndex((c) => /pts\s*price\/\s*mrp/i.test(c.trim()));
      const offerIdx = h.findIndex((c) => /^offer$/i.test(c.trim()));
      const descIdx = h.findIndex((c) => /^description$|^discription$/i.test(c.trim()));
      if (codeIdx !== -1) {
        const hit = options.altTab.rows.find(
          (r) => (r[codeIdx] ?? '').trim().toUpperCase() === itemCode.toUpperCase(),
        );
        if (hit) {
          const isClosed = offerIdx !== -1 && /closed/i.test(hit[offerIdx] ?? '');
          if (!isClosed) {
            if (pts === null && ptsIdx !== -1) pts = parsePriceNum(hit[ptsIdx]);
            if (otc === null && otcIdx !== -1) otc = parsePriceNum(hit[otcIdx]);
          }
          if (mrp === null && mrpIdx !== -1) mrp = parsePriceNum(hit[mrpIdx]);
          if (!desc && descIdx !== -1) desc = (hit[descIdx] ?? '').trim();
        }
      }
    }

    // Only use Free Service stock/price fallback for users who actually have access to Free Service (Panchagar/Admin)
    if (!foundInPrimary && options.hasFreeServiceInScope && freeRowFallback) {
      stockQty = Number(freeRowFallback.stock.replace(/,/g, '')) || 0;
      location = location || freeRowFallback.location;
      if (pts === null) pts = freeRowFallback.pts;
      if (otc === null) otc = freeRowFallback.otc;
      if (mrp === null) mrp = freeRowFallback.mrp;
    }

    const priceParts: string[] = [];
    if (fl === 'L') {
      if (mrp !== null) priceParts.push(`MRP: ${fmtMoney(mrp)}/- (Local)`);
    } else {
      if (pts !== null) priceParts.push(`PTS Offer: ${fmtMoney(pts)}/-`);
      if (otc !== null) priceParts.push(`OTC: ${fmtMoney(otc)}/-`);
      if (mrp !== null) priceParts.push(`MRP: ${fmtMoney(mrp)}/-`);
    }

    return {
      itemCode,
      desc,
      stockStr: String(stockQty),
      location: location || 'নেই',
      pts,
      otc,
      mrp,
      priceSummary: priceParts.join(' | ') || 'MRP: নেই',
    };
  };

  // 2) Match model block(s) inside "Free Service" catalog (only reading ItemCode/Discription if outside Panchagar)
  const qTokensDirect = normalizeVehicleTokens(userMessage, true);
  const qTokensFallback =
    qTokensDirect.length > 0
      ? qTokensDirect
      : normalizeVehicleTokens(combinedQuery, true);
  const specificQueryTokens = qTokensFallback.filter(
    (t) => !GENERIC_VEHICLE_TOKENS.has(t),
  );

  interface MatchedServiceCatalogItem {
    modelLabel: string;
    category: string;
    isPrimary: boolean;
    fitQty: string;
    itemCode: string;
    description: string;
    freeFallback?: {
      stock: string;
      location: string;
      pts: number | null;
      otc: number | null;
      mrp: number | null;
      description: string;
    };
  }

  const matchedServiceItems: MatchedServiceCatalogItem[] = [];
  let bestModelScore = 0;

  if (freeServiceCatalogTab && specificQueryTokens.length > 0) {
    const h = freeServiceCatalogTab.headers;
    const modelIdx = Math.max(0, h.findIndex((c) => /^model$/i.test(c.trim())));
    const codeIdx = h.findIndex((c) => /^item\s*code$|^itemcode$/i.test(c.trim()));
    const descIdx = h.findIndex((c) => /^discription$|^description$/i.test(c.trim()));
    const qtyIdx = h.findIndex((c) => /^qty$/i.test(c.trim()));
    const stockIdx = h.findIndex((c) => /^stock$/i.test(c.trim()));
    const mrpIdx = h.findIndex((c) => /^mrp$/i.test(c.trim()));
    const ptsIdx = h.findIndex((c) => /^pts\s*price$/i.test(c.trim()));
    const otcIdx = h.findIndex((c) => /^otc\s*price$/i.test(c.trim()));
    const locIdx = h.findIndex((c) => /^location$/i.test(c.trim()));

    const scoreToken = (tok: string): number => {
      if (/\d/.test(tok) && tok.length >= 2) return 30;
      if (/^(?:intra|prima|ultra|signa|xenon|yodha|saathi|jamuna|crdi|mega|ace)$/.test(tok)) {
        return 22;
      }
      if (/^(?:lpt|lpk|lpo|lps|lp|se|sfc)$/.test(tok)) return 12;
      return 8;
    };

    const scoreModelCell = (cellText: string): number => {
      const segments = cellText
        .split(/,\s*(?=[A-Za-z(]{2,}|\d{3}\b)/)
        .map((seg) => seg.trim())
        .filter(Boolean);
      const candidates = segments.length > 0 ? segments : [cellText];
      let best = 0;
      for (const seg of candidates) {
        const segTokens = new Set(normalizeVehicleTokens(seg, false));
        let sc = 0;
        let hasDistinct = false;
        let hitCount = 0;
        for (const qt of qTokensFallback) {
          if (segTokens.has(qt)) {
            hitCount++;
            const w = scoreToken(qt);
            sc += w;
            if (w >= 20) hasDistinct = true;
          }
        }
        if (!hasDistinct) continue;
        if (specificQueryTokens.every((t) => segTokens.has(t))) sc += 20;
        if (hitCount === qTokensFallback.length && hitCount >= 2) sc += 20;
        if (sc > best) best = sc;
      }
      return best;
    };

    const candidatesByScore: Array<{
      score: number;
      row: MatchedServiceCatalogItem;
    }> = [];

    for (const r of freeServiceCatalogTab.rows) {
      const modelCell = (r[modelIdx] ?? '').trim();
      const code = codeIdx !== -1 ? (r[codeIdx] ?? '').trim() : '';
      const desc = descIdx !== -1 ? (r[descIdx] ?? '').trim() : '';
      if (!modelCell || !code || /^model$/i.test(modelCell) || /^total\b/i.test(modelCell)) {
        continue;
      }
      const sc = scoreModelCell(modelCell);
      if (sc < 20) continue;
      if (sc > bestModelScore) bestModelScore = sc;

      const fitQty = qtyIdx !== -1 ? (r[qtyIdx] ?? '').trim() : '';
      const descLower = desc.toLowerCase();
      let category = 'Other';
      if (/engine\s*oil|tmgo|5w30|ci4|ch4/i.test(descLower)) {
        category = 'Engine Oil';
      } else if (/oil\s*filter|lube\s*oil\s*filter/i.test(descLower)) {
        category = 'Oil Filter';
      } else if (/fuel|diesel\s*filter|water\s*separator|strainer|exchange\s*filter/i.test(descLower)) {
        category = 'Fuel Filter';
      } else if (/air\s*filter|a\/f\s*element|cartidge|cartridge|safety\s*cartridge/i.test(descLower)) {
        category = 'Air Filter';
      } else if (/grease/i.test(descLower)) {
        category = 'Grease';
      }

      candidatesByScore.push({
        score: sc,
        row: {
          modelLabel: modelCell,
          category,
          isPrimary: Boolean(fitQty && fitQty !== '0'),
          fitQty: fitQty || 'Alt',
          itemCode: code,
          description: desc,
          ...(options.hasFreeServiceInScope
            ? {
                freeFallback: {
                  stock:
                    stockIdx !== -1
                      ? (r[stockIdx] ?? '').trim().replace(/\.00$/, '') || '0'
                      : '0',
                  location: locIdx !== -1 ? (r[locIdx] ?? '').trim() : '',
                  pts: ptsIdx !== -1 ? parsePriceNum(r[ptsIdx]) : null,
                  otc: otcIdx !== -1 ? parsePriceNum(r[otcIdx]) : null,
                  mrp: mrpIdx !== -1 ? parsePriceNum(r[mrpIdx]) : null,
                  description: desc,
                },
              }
            : {}),
        },
      });
    }

    const seenCodes = new Set<string>();
    for (const item of candidatesByScore) {
      if (bestModelScore - item.score > 5) continue;
      const key = item.row.itemCode.toUpperCase();
      if (seenCodes.has(key)) continue;
      seenCodes.add(key);
      matchedServiceItems.push(item.row);
    }
  }

  const normMsgForModel = normalizeBanglaDigits(userMessage.toLowerCase());
  const normHistForModel = normalizeBanglaDigits(recentHistoryText.toLowerCase());
  const model3118Or2518Regex = /\b(?:3118|2518)\b|(?:lpt|signa|lpk|prima)[-\s]*(?:3118|2518)/i;
  const otherModelNumsInMsg = (
    normMsgForModel.match(/\b(?:[2-9]\d{2}|[1-6]\d{3})(?!\s*(?:tk|taka|km|ltr|liter|litre|ml|gm|kg|টাকা|কিমি|লিটার))\b/gi) || []
  ).filter((num) => {
    const n = Number(num);
    return num !== '3118' && num !== '2518' && !(n >= 2020 && n <= 2035);
  });
  const hasOtherNamedVehicleInMsg =
    /\b(?:tiago|nexon|zest|harrier|altroz|punch|safari|sumo|ace|intra|yodha|magic|winger|xenon)\b/i.test(
      normMsgForModel,
    );
  const has3118Or2518InMsg = model3118Or2518Regex.test(normMsgForModel);
  const hasOtherVehicleInMsg =
    !has3118Or2518InMsg &&
    (otherModelNumsInMsg.length > 0 || hasOtherNamedVehicleInMsg);
  const is3118Or2518Vehicle =
    has3118Or2518InMsg ||
    (!hasOtherVehicleInMsg &&
      (model3118Or2518Regex.test(normHistForModel) ||
        oilMatches.some((m) => model3118Or2518Regex.test(m.matchedModelLabel))));

  const lines: string[] = is3118Or2518Vehicle
    ? [
        '[GENERAL SERVICE ("SERVICING") DOMAIN RULES & LIVE MODEL DATA — APPLICABLE TO 3118 / 2518 ONLY]',
        '• Applicable Vehicle: Confirmed *3118 / 2518*. Apply the General Service rule below.',
        '• Terminologies: When a customer mentions "servicing" (e.g. "ami servicing kore ase si" / "servicing korte chai") for 3118 or 2518, they mean *General Service*.',
        '• Core General Service Items (4 Essentials): 1) *Engine Oil* (exact liters & grade from "Engine oil Qty." tab), 2) *Oil Filter*, 3) *Fuel Filter* (including Water Separator/Strainer where applicable), 4) *Air Filter*.',
        '• Service Interval / Schedule: Maximum *2 months (২ মাসের বেশি নয়)* OR *9,000 km – 11,000 km* (সর্বনিম্ন ৯,০০০ কিমি থেকে সর্বোচ্চ ১১,০০০ কিমি) — whichever comes first.',
        `• Active Stock Source & Update Time: ${options.stockSourceWithTime} (state this once cleanly at top, and show each item in 2 compact lines: Stock+Location on Line 1, PTS Offer/OTC/MRP on Line 2).`,
      ]
    : [
        '[GENERAL SERVICE / SERVICING — STRICT MODEL RESTRICTION]',
        '• CRITICAL RESTRICTION: The General Service ("servicing") 4-item rule (Engine Oil, Oil Filter, Fuel Filter, Air Filter) AND the service interval (*maximum 2 months* OR *9,000–11,000 km*) apply **ONLY to 3118 and 2518 vehicles**.',
        '• DO NOT mention "2 months", "২ মাস", "9,000", "11,000", "৯,০০০", or "১১,০০০" for this query! Do NOT give the 3118/2518 General Service rule or schedule to any other vehicle or when the vehicle model is not confirmed.',
        ...(hasOtherVehicleInMsg
          ? [
              '• Action: Politely explain that the General Service rule & service interval are currently configured only for *3118* and *2518* vehicles (rules for this model have not been added yet). If factual sheet rows (like "Engine oil Qty." or "Free Service" parts) are directly matched below for this model, you may still share those exact sheet items/prices WITHOUT claiming the 2-month / 9,000–11,000 km schedule.',
            ]
          : [
              '• Action: Politely ask which vehicle model the customer is asking about (e.g. 3118, 2518, etc.), because General Service rules and intervals differ by vehicle model and currently the rule is only set for *3118* and *2518*. Do NOT state the 2-month / 9,000–11,000 km schedule yet.',
            ]),
        `• Active Stock Source & Update Time: ${options.stockSourceWithTime} (only if sharing matched sheet items below, keep each item compact in 2 lines).`,
      ];

  if (oilMatches.length > 0) {
    lines.push('• Matched Vehicle Engine Oil Qty ("Engine oil Qty." tab):');
    for (const m of oilMatches) {
      const tataCode = m.isCi4 ? 'TMGOEOCI4P001EX' : 'TMGOEOCH4001EX';
      const makCode = m.isCi4 ? 'CI4PLUSMAK01' : 'MAKTATACH4S01';
      const tata = lookupLiveItem(tataCode);
      const mak = lookupLiveItem(makCode);
      const tataPtsTot = tata.pts ? fmtMoney(tata.pts * m.needQty) : null;
      const tataOtcTot = tata.otc ? fmtMoney(tata.otc * m.needQty) : null;
      const makPtsTot = mak.pts ? fmtMoney(mak.pts * m.needQty) : null;
      const makOtcTot = mak.otc ? fmtMoney(mak.otc * m.needQty) : null;
      lines.push(
        `  - Model: ${m.matchedModelLabel} | Required Grade: ${m.gradeText} | Need Qty: *${m.needQty} Liters*`,
        `    -> TATA (${tataCode}): Stock=${tata.stockStr}, Loc=${tata.location} | 1L: ${tata.priceSummary} | ${m.needQty}L Total: PTS=${tataPtsTot ? tataPtsTot + '/-' : 'নেই'}, OTC=${tataOtcTot ? tataOtcTot + '/-' : 'নেই'}`,
        `    -> MAK (${makCode}): Stock=${mak.stockStr}, Loc=${mak.location} | 1L: ${mak.priceSummary} | ${m.needQty}L Total: PTS=${makPtsTot ? makPtsTot + '/-' : 'নেই'}, OTC=${makOtcTot ? makOtcTot + '/-' : 'নেই'}`,
      );
    }
  }

  const hasFilterMatchesInFreeService = matchedServiceItems.some(
    (item) =>
      item.category === 'Oil Filter' ||
      item.category === 'Fuel Filter' ||
      item.category === 'Air Filter',
  );

  if (matchedServiceItems.length > 0) {
    lines.push(
      `• Matched Model Service Items (${options.isExplicitFreeService ? 'Free Service & Live Stock' : is3118Or2518Vehicle ? 'General Service Parts — prioritize Engine Oil, Oil Filter, Fuel Filter, Air Filter' : 'Sheet-matched items only — do NOT apply 3118/2518 interval rule'}):`,
    );
    for (const sItem of matchedServiceItems.slice(0, 18)) {
      if (!options.isExplicitFreeService && sItem.category === 'Grease') {
        continue;
      }
      const live = lookupLiveItem(sItem.itemCode, sItem.freeFallback);
      const roleTag = sItem.isPrimary ? 'Main/Original' : 'Alternative Option';
      lines.push(
        `  - [${sItem.category} | ${roleTag}] ${sItem.itemCode} — ${live.desc || sItem.description} (Fit Qty: ${sItem.fitQty})`,
        `    Line 1: Stock: ${live.stockStr} | Location: ${live.location}`,
        `    Line 2: ${live.priceSummary}`,
      );
    }
  }
  if (!hasFilterMatchesInFreeService && specificQueryTokens.length > 0 && options.primaryStockTab) {
    // Fallback filter lookup in Stock / Alt tabs for models lacking filter rows in Free Service
    const filterItems: Array<{ code: string; desc: string; category: string }> = [];
    const seenFilterCodes = new Set<string>();
    const scanTab = (tab: SheetTab) => {
      const h = tab.headers;
      const codeIdx = h.findIndex((c) => /^item\s*code|^itemcode/i.test(c.trim()));
      const descIdx = h.findIndex((c) => /^discription$|^description$/i.test(c.trim()));
      const modelIdx = h.findIndex((c) => /^model/i.test(c.trim()));
      if (codeIdx === -1 || descIdx === -1 || modelIdx === -1) return;
      for (const row of tab.rows) {
        const modelStr = (row[modelIdx] ?? '').toLowerCase();
        const desc = (row[descIdx] ?? '').trim();
        const code = (row[codeIdx] ?? '').trim();
        if (!code || !desc || !modelStr) continue;
        if (!/filter|separator|cartridge|cartidge/i.test(desc)) continue;
        if (!specificQueryTokens.every((t) => modelStr.includes(t))) continue;
        const key = code.toUpperCase();
        if (seenFilterCodes.has(key)) continue;
        seenFilterCodes.add(key);
        let category = 'Filter';
        if (/oil\s*filter|lube\s*oil\s*filter/i.test(desc)) category = 'Oil Filter';
        else if (/fuel|diesel|separator|strainer/i.test(desc)) category = 'Fuel Filter';
        else if (/air\s*filter|cartridge|cartidge/i.test(desc)) category = 'Air Filter';
        filterItems.push({ code, desc, category });
        if (filterItems.length >= 10) return;
      }
    };
    scanTab(options.primaryStockTab);
    if (options.altTab && filterItems.length < 10) scanTab(options.altTab);

    if (filterItems.length > 0) {
      lines.push('• Matched Filters from Stock/Catalog for this Model:');
      for (const f of filterItems) {
        const live = lookupLiveItem(f.code);
        lines.push(
          `  - [${f.category}] ${f.code} — ${live.desc || f.desc}`,
          `    Line 1: Stock: ${live.stockStr} | Location: ${live.location}`,
          `    Line 2: ${live.priceSummary}`,
        );
      }
    }
  }

  return `\n\n${lines.join('\n')}`;
}

interface ItemDetailsMatchedRow {
  rowNum: number;
  itemCode: string;
  description: string;
  imageUrl: string;
  model: string;
  remark: string;
  score: number;
  stockSummary?: string;
}

const LOOKING_GLASS_466430_ROLES: Record<string, string> = {
  '257681100152':
    'Right side Big Looking glass (ডান পাশের বড় লুকিং গ্লাস — Qty on vehicle: 1)',
  '257681100153':
    'Left side Big Looking glass (বাম পাশের বড় লুকিং গ্লাস — Qty on vehicle: 1)',
  '274781100119':
    'Small / Wide-angle mirror on BOTH sides mounted below the big mirrors (ডান ও বাম দুই পাশেই বড় গ্লাসের নিচে থাকে — Qty on vehicle: 2)',
  '268081100125':
    'Close proximity mirror mounted above the left side door (বাম পাশের দরজার উপরে থাকে — Qty on vehicle: 1)',
  '274781110151':
    'Front view mirror mounted centered at the top front (গাড়ির সামনে মাঝ বরাবর উপরে থাকে — Qty on vehicle: 1)',
};

function readBriefStockPricingSummary(
  scopedSheet: SheetState,
  itemCode: string,
  options: {
    allowTongiStock?: boolean;
    allowCurrentStock?: boolean;
    branchStockTabName?: string;
  },
): string {
  const tabs = getEffectiveSheetTabs(scopedSheet);
  const cleanPrice = (v: string | undefined): string => {
    const t = (v ?? '').trim().replace(/\.00$/, '');
    if (!t || /^[-–—]+$/.test(t) || /^0+$/.test(t)) return '';
    return t;
  };
  const codeUpper = itemCode.trim().toUpperCase();

  let stockTab: SheetTab | undefined;
  if (options.branchStockTabName) {
    stockTab = tabs.find(
      (t) =>
        t.tabName.trim().toLowerCase() ===
        options.branchStockTabName!.trim().toLowerCase(),
    );
  } else if (options.allowTongiStock) {
    stockTab = tabs.find((t) => isTongiStockTabName(t.tabName));
  } else if (options.allowCurrentStock !== false) {
    stockTab = tabs.find((t) => /current\s*stock/i.test(t.tabName));
  }

  let stockText = '';
  let locationText = '';
  let fl = '';
  let pts = '';
  let otc = '';
  let mrp = '';

  if (stockTab) {
    const h = stockTab.headers;
    const codeIdx = h.findIndex((c) => /^item\s*code$|^itemcode$/i.test(c.trim()));
    const qtyIdx = h.findIndex((c) => /^qty$|^stock$/i.test(c.trim()));
    const locIdx = h.findIndex((c) => /^location$/i.test(c.trim()));
    const flIdx = h.findIndex((c) => /^f\s*\/\s*l$/i.test(c.trim()));
    const ptsIdx = h.findIndex((c) =>
      /^pts\s*offer\s*price$|^pts\s*price$/i.test(c.trim()),
    );
    const otcIdx = h.findIndex((c) =>
      /^regular\s*offer\s*price\s*\(otc\)$|^otc\s*price$/i.test(c.trim()),
    );
    const mrpIdx = h.findIndex((c) => /^mrp$/i.test(c.trim()));

    if (codeIdx !== -1) {
      const candidates = stockTab.rows
        .filter(
          (r) =>
            (r[codeIdx] ?? '').trim().toUpperCase() === codeUpper &&
            getCurrentStockFL(h, r) !== 'OTHER',
        )
        .sort((a, b) => {
          const fa = getCurrentStockFL(h, a) === 'F' ? 0 : 1;
          const fb = getCurrentStockFL(h, b) === 'F' ? 0 : 1;
          return fa - fb;
        });
      const best = candidates[0];
      if (best) {
        fl = flIdx !== -1 ? (best[flIdx] ?? '').trim().toUpperCase() : '';
        stockText =
          qtyIdx !== -1
            ? (best[qtyIdx] ?? '').trim().replace(/\.00$/, '') || '0'
            : '0';
        locationText = locIdx !== -1 ? (best[locIdx] ?? '').trim() : '';
        if (fl !== 'L') {
          pts = ptsIdx !== -1 ? cleanPrice(best[ptsIdx]) : '';
          otc = otcIdx !== -1 ? cleanPrice(best[otcIdx]) : '';
        }
        mrp = mrpIdx !== -1 ? cleanPrice(best[mrpIdx]) : '';
      }
    }
  }

  const altTab = tabs.find((t) => /alternative/i.test(t.tabName));
  if (altTab && fl !== 'L' && (!pts || !otc || !mrp)) {
    const h = altTab.headers;
    const codeIdx = h.findIndex((c) => /^item\s*code|^itemcode/i.test(c.trim()));
    const ptsIdx = h.findIndex((c) => /^offer\s*pts\s*price$/i.test(c.trim()));
    const otcIdx = h.findIndex((c) => /^offer\s*otc\s*price$/i.test(c.trim()));
    const mrpIdx = h.findIndex((c) => /pts\s*price\/\s*mrp/i.test(c.trim()));
    if (codeIdx !== -1) {
      const altRow = altTab.rows.find(
        (r) => (r[codeIdx] ?? '').trim().toUpperCase() === codeUpper,
      );
      if (altRow) {
        if (!pts && ptsIdx !== -1) pts = cleanPrice(altRow[ptsIdx]);
        if (!otc && otcIdx !== -1) otc = cleanPrice(altRow[otcIdx]);
        if (!mrp && mrpIdx !== -1) mrp = cleanPrice(altRow[mrpIdx]);
      }
    }
  }

  const line1 = stockTab
    ? `Stock: ${stockText || '0'} | Location: ${locationText || 'নেই'} (Source: ${stockTab.tabName}${stockTab.stockUpdatedAt ? ` | Updated: ${stockTab.stockUpdatedAt}` : ''})`
    : '';
  const priceItems: string[] = [];
  if (fl === 'L') {
    if (mrp) priceItems.push(`MRP: ${mrp}/- (Local F/L=L)`);
  } else {
    if (pts) priceItems.push(`PTS Offer: ${pts}/-`);
    if (otc) priceItems.push(`OTC: ${otc}/-`);
    if (mrp) priceItems.push(`MRP: ${mrp}/-`);
  }
  const line2 = priceItems.join(' | ');
  return [line1, line2].filter(Boolean).join(' || ');
}

function matchItemDetailsInfoRows(
  scopedSheet: SheetState,
  userMessage: string,
  recentHistoryText: string,
  options: {
    allowTongiStock?: boolean;
    allowCurrentStock?: boolean;
    branchStockTabName?: string;
    skipNonExplicitMatch?: boolean;
  },
): {
  tabName: string;
  isLookingGlass466430: boolean;
  matches: ItemDetailsMatchedRow[];
} {
  const tabs = getEffectiveSheetTabs(scopedSheet);
  const infoTab = tabs.find((t) => isItemDetailsInfoTabName(t.tabName));
  if (!infoTab || infoTab.rows.length === 0) {
    return {
      tabName: 'Item Details info',
      isLookingGlass466430: false,
      matches: [],
    };
  }

  const h = infoTab.headers;
  const codeIdx = h.findIndex((c) =>
    /^(?:item\s*code|itemcode|itemcode\/?\s*parts?\s*number|code)$/i.test(
      c.trim(),
    ),
  );
  const descIdx = h.findIndex((c) =>
    /^(?:discription|description|part\s*name|name)$/i.test(c.trim()),
  );
  const imgIdx = h.findIndex((c) =>
    /^(?:image|img|photo|pic|picture|images)$/i.test(c.trim()),
  );
  const modelIdx = h.findIndex((c) =>
    /^(?:model|model\s*\(pts\))$/i.test(c.trim()),
  );
  const remarkIdx = h.findIndex((c) =>
    /^(?:remark|remarks|note|notes|details|work|function)$/i.test(c.trim()),
  );
  if (codeIdx === -1) {
    return {
      tabName: infoTab.tabName,
      isLookingGlass466430: false,
      matches: [],
    };
  }

  const normMsg = userMessage
    .replace(/[০-৯]/g, (ch) => String('০১২৩৪৫৬৭৮৯'.indexOf(ch)))
    .trim();
  const normHist = recentHistoryText
    .replace(/[০-৯]/g, (ch) => String('০১২৩৪৫৬৭৮৯'.indexOf(ch)))
    .trim();

  const isVinOrRegOrJobQuery =
    /\bMAT[A-Z0-9]{6,}\b/i.test(normMsg) ||
    /\b\d{1,2}\s*[-–]\s*\d{3,5}\b/.test(normMsg) ||
    /\b(?:job\s*card|jobcard|service\s*history|issue\s*report|open\s*job|free\s*service|man\s*power|manpower|grv)\b/i.test(
      normMsg,
    );

  const explicitCodeTokens = extractPartCodeTokensFromText(normMsg).map((t) =>
    t.toUpperCase(),
  );
  const historyCodeTokens = extractPartCodeTokensFromText(normHist).map((t) =>
    t.toUpperCase(),
  );
  const asksImageOrRemarkFollowUp =
    /\b(?:chobi|chhobi|photo|image|pic|picture|remark|details|info|kaj|work|kothay|location|side|lagbe|lage|eta|etar|oita|oitar|sob|shob|dekhao|daw|dao)\b|ছবি|কাজ|কোথায়|বিস্তারিত/iu.test(
      normMsg,
    );

  const allRows: ItemDetailsMatchedRow[] = [];
  for (let r = 0; r < infoTab.rows.length; r++) {
    const row = infoTab.rows[r];
    const itemCode = (row[codeIdx] ?? '').replace(/\r?\n+/g, ' ').trim();
    if (!itemCode) continue;
    const rawImg = imgIdx !== -1 ? (row[imgIdx] ?? '').trim() : '';
    const imageUrl = rawImg ? toProxySheetImageUrl(rawImg) : '';
    const description = descIdx !== -1 ? (row[descIdx] ?? '').trim() : '';
    const model = modelIdx !== -1 ? (row[modelIdx] ?? '').trim() : '';
    const remark = remarkIdx !== -1 ? (row[remarkIdx] ?? '').trim() : '';
    allRows.push({
      rowNum: r + 1,
      itemCode,
      description,
      imageUrl,
      model,
      remark,
      score: 0,
      stockSummary: readBriefStockPricingSummary(scopedSheet, itemCode, options),
    });
  }

  // 1) Explicit ItemCode match (in current message, or follow-up referencing prior code)
  const explicitMatches: ItemDetailsMatchedRow[] = [];
  const checkCodes =
    explicitCodeTokens.length > 0
      ? explicitCodeTokens
      : asksImageOrRemarkFollowUp
        ? historyCodeTokens
        : [];
  for (const row of allRows) {
    const codeUpper = row.itemCode.toUpperCase();
    if (checkCodes.some((tok) => tok === codeUpper || codeUpper.includes(tok))) {
      explicitMatches.push({ ...row, score: 300 });
    }
  }
  if (explicitMatches.length > 0) {
    const isLg = explicitMatches.some(
      (m) => m.itemCode.toUpperCase() in LOOKING_GLASS_466430_ROLES,
    );
    return {
      tabName: infoTab.tabName,
      isLookingGlass466430: isLg,
      matches: explicitMatches.slice(0, 6),
    };
  }

  if (options.skipNonExplicitMatch || isVinOrRegOrJobQuery) {
    return {
      tabName: infoTab.tabName,
      isLookingGlass466430: false,
      matches: [],
    };
  }

  // 2) LPT 3118 Lx TRUCK CHASSIS (466430) Looking Glass detection
  const combinedQuery = asksImageOrRemarkFollowUp
    ? `${normMsg} ${normHist}`
    : normMsg;
  const mentionsMirrorOrGlass =
    /\b(?:looking\s*glass|lookin\s*glass|mirror|orvm|proximity|wide\s*angle|front\s*view)\b|লুকিং\s*গ্লাস|মিরর|আয়না/iu.test(
      normMsg,
    ) ||
    (/\b(?:3118|466430)\b/.test(normMsg) &&
      (/\b(?:glass|chobi|chhobi|photo|image|pic|picture|koyta|koita|soto|choto|boro|dan|bam|door|doroja|samne|shamne)\b/i.test(
        normMsg,
      ) ||
        /ছবি|গ্লাস|কয়টা|দরজা/u.test(normMsg)));
  const historyMentionsMirror =
    /\b(?:looking\s*glass|lookin\s*glass|mirror|orvm|466430|3118)\b|লুকিং\s*গ্লাস|মিরর/iu.test(
      normHist,
    );
  const isLookingGlassQuery =
    mentionsMirrorOrGlass ||
    (historyMentionsMirror && asksImageOrRemarkFollowUp);

  if (isLookingGlassQuery) {
    const lgRows = allRows.filter(
      (r) =>
        r.itemCode.toUpperCase() in LOOKING_GLASS_466430_ROLES ||
        /orvm|mirror/i.test(r.description),
    );
    if (lgRows.length > 0) {
      const targetCodes = new Set<string>();
      const qLower = normMsg.toLowerCase();
      const asksRh =
        /\b(?:rh|right)\b|\bdan\s*(?:pas|pash|side)|ডান\s*পাশ/iu.test(qLower);
      const asksLh =
        /\b(?:lh|left)\b|\bbam\s*(?:pas|pash|side)|বাম\s*পাশ/iu.test(qLower);
      const asksWideSmall =
        /\b(?:wide\s*angle|wide|soto|choto|chhoto|small|niche|nicher|lower|bottom)\b|ছোট|নিচে/iu.test(
          qLower,
        );
      const asksDoorTop =
        /\b(?:proximity|close\s*proximity|door|doroja|dorja|dorjar|upore|upor)\b|দরজা/iu.test(
          qLower,
        );
      const asksFrontTop =
        /\b(?:front\s*view|front|samne|shamne|samner|shamner|maj|majh|majhe|center)\b|সামনে|মাঝ/iu.test(
          qLower,
        );
      const asksBig = /\b(?:boro|big|large)\b|বড়|বড়/iu.test(qLower);
      const asksAllOrCount =
        /\b(?:koyta|koita|how\s*many|all|sob|shob|total|list|gulo|gulor|kon\s*gulo|ki\s*ki)\b|কয়টা|কতগুলো|সব/iu.test(
          qLower,
        );

      if (!asksAllOrCount) {
        if (asksWideSmall) targetCodes.add('274781100119');
        if (asksDoorTop) targetCodes.add('268081100125');
        if (asksFrontTop) targetCodes.add('274781110151');
        if (asksRh && (asksBig || (!asksWideSmall && !asksDoorTop && !asksFrontTop))) {
          targetCodes.add('257681100152');
        }
        if (asksLh && !asksDoorTop && (asksBig || (!asksWideSmall && !asksFrontTop))) {
          targetCodes.add('257681100153');
        }
      }

      const filtered =
        targetCodes.size > 0
          ? lgRows.filter((r) => targetCodes.has(r.itemCode.toUpperCase()))
          : lgRows;
      return {
        tabName: infoTab.tabName,
        isLookingGlass466430: true,
        matches: (filtered.length > 0 ? filtered : lgRows).slice(0, 6),
      };
    }
  }

  // 3) General dynamic token matching against ANY current or future rows in "Item Details info"
  const noise = new Set([
    'item', 'details', 'info', 'remark', 'remarks', 'image', 'photo', 'picture',
    'pic', 'chobi', 'chhobi', 'dekhao', 'dekhaw', 'dao', 'daw', 'bolo', 'bolen',
    'ki', 'kaj', 'kore', 'lage', 'lagbe', 'kothay', 'kothai', 'thake', 'ase',
    'ache', 'er', 'ta', 'ti', 'te', 'ei', 'oi', 'eta', 'etar', 'gari', 'garir',
    'vehicle', 'truck', 'chassis', 'model', 'what', 'where', 'show', 'give',
    'please', 'pls', 'about', 'for', 'the', 'and', 'with', 'dam', 'price',
    'stock', 'koto', 'mane', 'boro', 'soto', 'pase', 'upore', 'niche', 'side',
    'দাম', 'স্টক', 'ছবি', 'কাজ', 'কোথায়', 'থাকে', 'লাগে', 'বিস্তারিত', 'দেখাও', 'দাও',
  ]);

  const querySource = asksImageOrRemarkFollowUp ? combinedQuery : normMsg;
  const qTokens = Array.from(
    new Set(
      querySource
        .toLowerCase()
        .replace(/[^a-z0-9\s/-]/g, ' ')
        .split(/\s+/)
        .map((t) => t.trim())
        .filter((t) => t.length >= 3 && !noise.has(t)),
    ),
  );

  if (qTokens.length === 0) {
    return {
      tabName: infoTab.tabName,
      isLookingGlass466430: false,
      matches: [],
    };
  }

  const scored: ItemDetailsMatchedRow[] = [];
  for (const row of allRows) {
    const descL = row.description.toLowerCase();
    const modelL = row.model.toLowerCase();
    const remarkL = row.remark.toLowerCase();
    const codeL = row.itemCode.toLowerCase();

    let score = 0;
    let matchedCount = 0;
    let matchedStrong = false;
    for (const tok of qTokens) {
      if (codeL === tok) {
        score += 120;
        matchedCount++;
        matchedStrong = true;
        continue;
      }
      const esc = tok.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const boundary = new RegExp(`(?:^|[^a-z0-9])${esc}(?:$|[^a-z0-9])`);
      const inDesc = boundary.test(descL) || (tok.length >= 5 && descL.includes(tok));
      const inRemark = boundary.test(remarkL) || (tok.length >= 5 && remarkL.includes(tok));
      const inModel = boundary.test(modelL) || (tok.length >= 5 && modelL.includes(tok));

      if (inDesc || inRemark || inModel) {
        matchedCount++;
        if (inDesc) score += 26;
        if (inRemark) score += 20;
        if (inModel) score += 12;
        if (inDesc || inRemark || /\d/.test(tok)) {
          matchedStrong = true;
        }
      }
    }

    const passesThreshold =
      matchedStrong &&
      (matchedCount >= 2 ||
        (matchedCount === 1 &&
          qTokens.some((t) => t.length >= 5 && (descL.includes(t) || remarkL.includes(t)))));
    if (passesThreshold && score >= 20) {
      scored.push({ ...row, score });
    }
  }

  scored.sort((a, b) => b.score - a.score || a.rowNum - b.rowNum);
  const best = scored[0]?.score ?? 0;
  return {
    tabName: infoTab.tabName,
    isLookingGlass466430: false,
    matches: scored.filter((m) => best - m.score <= 25).slice(0, 6),
  };
}

type FmsClass = 'F' | 'M' | 'S';
type AbcClass = 'A' | 'B' | 'C';

interface AnalyzedPanchagarItem {
  slNo: string;
  itemCode: string;
  description: string;
  consumptionQty: number;
  monthlyRate: number;
  sheetFms: string;
  sheetAbc: string;
  trueFms: FmsClass;
  trueAbc: AbcClass;
  fmsChanged: boolean;
  abcChanged: boolean;
  wiRi: string;
  models: string;
  currentStock: number;
  altCurrentStock: number;
  altStockCodes: string[];
  location: string;
  unitPrice: number;
  consumptionValue: number;
  spdStock: number;
  altSpdCodes: string[];
  ptsAStock: number;
  openSoQty: number;
  latestSoNo: string;
  latestSoDate: string;
  daysCover: number;
  targetStock: number;
  suggestedOrderQty: number;
  estimatedOrderCost: number;
  priority:
    | 'P1_CRITICAL_ZERO'
    | 'P2_FAST_LOW'
    | 'P3_MEDIUM_LOW'
    | 'P4_SLOW_REPEAT_ZERO'
    | 'ZERO_SINGLE_USE'
    | 'OK';
}

interface PanchagarOrderAnalysisResult {
  daysOpen: number;
  monthsOpen: number;
  openedDateLabel: string;
  analysisDateLabel: string;
  totalItems: number;
  totalConsumptionQty: number;
  totalConsumptionValue: number;
  zeroStockCount: number;
  fmsCountsSheet: Record<string, number>;
  fmsCountsTrue: Record<FmsClass, number>;
  abcCountsSheet: Record<string, number>;
  abcCountsTrue: Record<AbcClass, number>;
  fmsMismatchCount: number;
  abcMismatchCount: number;
  fastThresholdQty: number;
  medThresholdQty: number;
  items: AnalyzedPanchagarItem[];
}

function detectAllModelPartsToggleCommand(
  userMessage: string,
): 'disable' | 'enable' | null {
  const norm = userMessage
    .replace(/[০-৯]/g, (ch) => String('০১২৩৪৫৬৭৮৯'.indexOf(ch)))
    .trim();
  const lower = norm.toLowerCase();

  const mentionsTarget =
    /\ball\s*\(?\s*model\s*(?:&|and)?\s*parts?\s*\)?/i.test(lower) ||
    /\boptional\s*(?:tab|command|feature|kaj)\b/i.test(lower) ||
    (/\border\s*(?:analysis|list)\b/i.test(lower) && /\bcommand\b/i.test(lower)) ||
    (/all\s*\(?\s*model/i.test(lower) && /(?:কাজ|কমান্ড|ট্যাব)/u.test(norm));

  if (!mentionsTarget) return null;

  // Guard against descriptive/conditional meta-text rather than actual toggle instructions
  if (/\?\s*$/.test(norm) && !/(?:koro|korbo|koren|dao|daw|কর|করো|দাও)\b/iu.test(norm)) {
    return null;
  }

  const wantsEnable =
    /(?:\b(?:enable|activate|turn\s*on|re-?enable|chalu\s*kor|on\s*kor|start\s*kor|abar\s*(?:chalu|on|start))\b|চালু\s*কর|অন\s*কর)/iu.test(
      norm,
    );
  const wantsDisable =
    /(?:\b(?:remove|delete|disable|deactivate|turn\s*off|stop|bondho|bandho|bad\s*d[ao]|baad\s*d[ao]|r\s*kora\s*lagbe\s*na|ar\s*kora\s*lagbe\s*na|kora\s*lagbe\s*na|r\s*lagbe\s*na|dorkar\s*n[ae]i|muche\s*fel|off\s*kor)\b|বন্ধ\s*কর|বাদ\s*দাও|লাগবে\s*না|আর\s*করা\s*লাগবে\s*না|দরকার\s*নেই|দরকার\s*নাই|রিমুভ\s*কর|মুছে\s*ফেল)/iu.test(
      norm,
    );

  if (wantsDisable && !wantsEnable) return 'disable';
  if (wantsEnable && !wantsDisable) return 'enable';
  return null;
}

function isPanchagarOrderAnalysisQuery(
  userMessage: string,
  recentHistoryText = '',
): boolean {
  const norm = userMessage
    .replace(/[০-৯]/g, (ch) => String('০১২৩৪৫৬৭৮৯'.indexOf(ch)))
    .trim();
  const lower = norm.toLowerCase();
  const histNorm = recentHistoryText
    .replace(/[০-৯]/g, (ch) => String('০১২৩৪৫৬৭৮৯'.indexOf(ch)))
    .trim();
  const histLower = histNorm.toLowerCase();

  // Do not hijack explicit single-item part code queries or GRV / JobCard / Man Power / Engine Oil qty queries
  const explicitCodes = extractPartCodeTokensFromText(norm).filter(
    (t) => t.length >= 6,
  );
  if (explicitCodes.length > 0 && !/\b(?:fms|abc)\b/i.test(lower)) {
    return false;
  }
  if (
    /\bgrv\b/i.test(lower) ||
    /\bjob\s*card\b|\bjobcard\b/i.test(lower) ||
    /\bman\s*power\b|\bmanpower\b/i.test(lower) ||
    /\bfree\s*service\b/i.test(lower)
  ) {
    return false;
  }

  const directMatch =
    /(?:aj(?:ke)?|today|ekhon|ki\s*ki|kon\s*kon|sob|all|new)\b[^\n]{0,35}\b(?:order\s*(?:dite|dewa|dowya|doya|debo|dibo|kora|korte|lagbe|dorkar|list)|reorder|kinbo|kinbe|kina\s*dorkar|ana\s*lagbe|shortage|kom\s*ase|zero\s*stock|0\s*stock|out\s*of\s*stock)/i.test(
      lower,
    ) ||
    /\b(?:order\s*(?:analysis|suggestion|plan|report|recommendation|list)|reorder\s*(?:list|analysis|report)|stock\s*(?:shortage|order|analysis)|shortage\s*list|zero\s*stock|0\s*stock|fast\s*moving|medium\s*moving|slow\s*moving|all\s*\(?\s*model\s*[&/and]*\s*parts?\s*\)?|consumption\s*(?:qty|list|analysis|report|value))\b/i.test(
      lower,
    ) ||
    /\b(?:fms|abc)\b/i.test(lower) ||
    /(?:কি\s*কি|কোন\s*কোন|আজ(?:কে)?).{0,30}(?:অর্ডার|স্টক\s*কম|শর্টেজ|জিরো\s*স্টক|কিনতে\s*হবে)/u.test(
      norm,
    ) ||
    /(?:অর্ডার\s*(?:লিস্ট|তালিকা|দিতে\s*হবে|করা\s*দরকার|সাজেশন|প্ল্যান|অ্যানালাইসিস)|স্টক\s*কম\s*(?:আছে|কোনগুলো)|জিরো\s*স্টক|এফএমএস|এবিসি)/u.test(
      norm,
    );

  if (directMatch) return true;

  const histWasOrderAnalysis =
    /\b(?:order\s*(?:list|analysis|dite|dowya|dorkar)|fms|abc|all\s*\(?\s*model|shortage|zero\s*stock|fast\s*moving|priority)\b/i.test(
      histLower,
    ) || /(?:অর্ডার\s*(?:লিস্ট|তালিকা|দিতে\s*হবে)|স্টক\s*কম)/u.test(histNorm);

  if (!histWasOrderAnalysis) return false;

  // Follow-up filters on an active order analysis conversation
  return (
    /\b(?:only|sudhu|shudhu|filter|class\s*[abc]|p[1-4]|priority|spd|zero|0\s*stock|oil|mobil|coolant|grease|bearing|clutch|brake|wi|ri|mismatch|wrong|corrected|baki|next|more|aro|detail|sob|list)\b/i.test(
      lower,
    ) || /(?:শুধু|ফিল্টার|বাকি|আরো|সঠিক|ভুল|সবগুলো)/u.test(norm)
  );
}

function parseDdMmYyyyTimestamp(raw: string): number | null {
  const m = raw.trim().match(/^(\d{1,2})[./-](\d{1,2})[./-](\d{4})$/);
  if (!m) return null;
  const d = Number(m[1]);
  const mo = Number(m[2]);
  const y = Number(m[3]);
  if (y < 2000 || mo < 1 || mo > 12 || d < 1 || d > 31) return null;
  return Date.UTC(y, mo - 1, d);
}

function analyzePanchagarOrderNeeds(
  scopedSheet: SheetState,
): PanchagarOrderAnalysisResult | null {
  const tabs = getEffectiveSheetTabs(scopedSheet);
  const ampTab = tabs.find((t) => isAllModelPartsTabName(t.tabName));
  if (!ampTab || ampTab.rows.length === 0) return null;

  // Panchagar service center opened April 15
  const nowDhakaMs = Date.now() + 6 * 60 * 60 * 1000;
  const nowDhaka = new Date(nowDhakaMs);
  const yr = nowDhaka.getUTCFullYear();
  const apr15CurrentYear = Date.UTC(yr, 3, 15);
  const openMs =
    nowDhakaMs >= apr15CurrentYear
      ? apr15CurrentYear
      : Date.UTC(yr - 1, 3, 15);
  const daysOpen = Math.max(30, Math.round((nowDhakaMs - openMs) / 86_400_000));
  const monthsOpen = Number((daysOpen / 30.4375).toFixed(2));
  const openYear = new Date(openMs).getUTCFullYear();
  const openedDateLabel = `15-Apr-${openYear}`;
  const monthNames = [
    'Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun',
    'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec',
  ];
  const analysisDateLabel = `${String(nowDhaka.getUTCDate()).padStart(2, '0')}-${monthNames[nowDhaka.getUTCMonth()]}-${yr}`;

  const parseNum = (raw: string | undefined): number => {
    const cleaned = (raw ?? '').replace(/[^0-9.-]/g, '').trim();
    if (!cleaned) return 0;
    const n = Number(cleaned);
    return Number.isFinite(n) ? n : 0;
  };

  // 1) Aggregate Current Stock
  const csTab = tabs.find((t) => /current\s*stock/i.test(t.tabName));
  const csMap = new Map<
    string,
    {
      qty: number;
      pts: number;
      otc: number;
      mrp: number;
      location: string;
      altCodes: Set<string>;
    }
  >();

  if (csTab) {
    const h = csTab.headers;
    const codeIdx = h.findIndex((c) => /^itemcode$|^item\s*code$/i.test(c.trim()));
    const altColIdx = h.findIndex((c) => /^alternator\s*itemcode$/i.test(c.trim()));
    const qtyIdx = h.findIndex((c) => /^qty$|^stock$/i.test(c.trim()));
    const ptsIdx = h.findIndex((c) => /^pts\s*offer\s*price$|^pts\s*price$/i.test(c.trim()));
    const otcIdx = h.findIndex((c) => /^regular\s*offer\s*price\s*\(otc\)$|^otc\s*price$/i.test(c.trim()));
    const mrpIdx = h.findIndex((c) => /^mrp$/i.test(c.trim()));
    const locIdx = h.findIndex((c) => /^location$/i.test(c.trim()));

    if (codeIdx !== -1) {
      for (const row of csTab.rows) {
        if (getCurrentStockFL(h, row) === 'OTHER') continue;
        const code = (row[codeIdx] ?? '').trim().toUpperCase();
        if (!code) continue;
        const qty = qtyIdx !== -1 ? Math.max(0, parseNum(row[qtyIdx])) : 0;
        const pts = ptsIdx !== -1 ? Math.max(0, parseNum(row[ptsIdx])) : 0;
        const otc = otcIdx !== -1 ? Math.max(0, parseNum(row[otcIdx])) : 0;
        const mrp = mrpIdx !== -1 ? Math.max(0, parseNum(row[mrpIdx])) : 0;
        const loc = locIdx !== -1 ? (row[locIdx] ?? '').trim() : '';
        const altRaw = altColIdx !== -1 ? (row[altColIdx] ?? '').trim().toUpperCase() : '';

        const existing = csMap.get(code) ?? {
          qty: 0,
          pts: 0,
          otc: 0,
          mrp: 0,
          location: '',
          altCodes: new Set<string>(),
        };
        existing.qty += qty;
        if (!existing.pts && pts > 0) existing.pts = pts;
        if (!existing.otc && otc > 0) existing.otc = otc;
        if (!existing.mrp && mrp > 0) existing.mrp = mrp;
        if (!existing.location && loc && loc !== '0') existing.location = loc;
        if (altRaw && altRaw.length >= 5 && altRaw !== code && !/^#n\/a$|^nls$|^[-0]+$/i.test(altRaw)) {
          existing.altCodes.add(altRaw);
        }
        csMap.set(code, existing);
      }
    }
  }

  // 2) Alternative Code pricing + cross-reference graph
  const altTab = tabs.find((t) => /alternative/i.test(t.tabName));
  const altPricingMap = new Map<string, { price: number; linked: Set<string> }>();
  if (altTab) {
    const h = altTab.headers;
    const codeIdx = h.findIndex((c) => /^itemcode\/?\s*part|^item\s*code|^itemcode$/i.test(c.trim()));
    const ptsIdx = h.findIndex((c) => /^offer\s*pts\s*price$/i.test(c.trim()));
    const otcIdx = h.findIndex((c) => /^offer\s*otc\s*price$/i.test(c.trim()));
    const mrpIdx = h.findIndex((c) => /pts\s*price\/\s*mrp/i.test(c.trim()));
    const linkIndices = h
      .map((c, idx) =>
        /^(?:spd\s*code|pts\.alt\.code|alt\.code\s*\(tml\)|tml\s*code)$/i.test(c.trim())
          ? idx
          : -1,
      )
      .filter((idx) => idx !== -1);

    if (codeIdx !== -1) {
      for (const row of altTab.rows) {
        const code = (row[codeIdx] ?? '').trim().toUpperCase();
        if (!code) continue;
        const pts = ptsIdx !== -1 ? parseNum(row[ptsIdx]) : 0;
        const otc = otcIdx !== -1 ? parseNum(row[otcIdx]) : 0;
        const mrp = mrpIdx !== -1 ? parseNum(row[mrpIdx]) : 0;
        const price = pts || otc || mrp || 0;
        const entry = altPricingMap.get(code) ?? { price: 0, linked: new Set<string>() };
        if (!entry.price && price > 0) entry.price = price;
        for (const li of linkIndices) {
          const val = (row[li] ?? '').trim().toUpperCase();
          if (val && val.length >= 5 && val !== code && !/^#n\/a$|^nls$|^[-0]+$/i.test(val)) {
            entry.linked.add(val);
          }
        }
        altPricingMap.set(code, entry);
      }
    }
  }

  // 3) Centre Wise Information (formerly SPD Stock) lookup
  const spdTab = tabs.find((t) => isCentreWiseInfoTabName(t.tabName));
  const spdMap = new Map<
    string,
    { spdStock: number; ptsAStock: number; price: number }
  >();
  if (spdTab) {
    const h = spdTab.headers;
    const codeIdx = h.findIndex((c) => /^item\s*code$|^itemcode$/i.test(c.trim()));
    const spdIdx = h.findIndex((c) => /^spd\s*stock$/i.test(c.trim()));
    const ptsAIdx = h.findIndex((c) => /^pts\s*a\s*stock$/i.test(c.trim()));
    const ptsPriceIdx = h.findIndex((c) => /^pts\s*price$/i.test(c.trim()));
    const exWhIdx = h.findIndex((c) => /^ex_wh\s*price$/i.test(c.trim()));
    const mrpIdx = h.findIndex((c) => /^mrp\s*price$/i.test(c.trim()));

    if (codeIdx !== -1) {
      for (const row of spdTab.rows) {
        const code = (row[codeIdx] ?? '').trim().toUpperCase();
        if (!code) continue;
        const spdStock = spdIdx !== -1 ? Math.max(0, parseNum(row[spdIdx])) : 0;
        const ptsAStock = ptsAIdx !== -1 ? Math.max(0, parseNum(row[ptsAIdx])) : 0;
        const p1 = ptsPriceIdx !== -1 ? parseNum(row[ptsPriceIdx]) : 0;
        const p2 = exWhIdx !== -1 ? parseNum(row[exWhIdx]) : 0;
        const p3 = mrpIdx !== -1 ? parseNum(row[mrpIdx]) : 0;
        spdMap.set(code, { spdStock, ptsAStock, price: p1 || p2 || p3 || 0 });
      }
    }
  }

  // 4) Shipment Information recent open Sales Orders (since operational start)
  const shipTab = tabs.find((t) => /shipment/i.test(t.tabName));
  const openShipMap = new Map<
    string,
    { totalQty: number; latestSoNo: string; latestSoDate: string; latestTs: number }
  >();
  if (shipTab) {
    const h = shipTab.headers;
    const soIdx = h.findIndex((c) => /^sales\s*order(?:\s*no\.?)?$/i.test(c.trim()));
    const codeIdx = h.findIndex((c) => /^itemcode\/?\s*parts?/i.test(c.trim()));
    const rejIdx = h.findIndex((c) => /reason\s*for\s*rejection/i.test(c.trim()));
    const qtyIdx = h.findIndex((c) => /^item\s*qty\.?$/i.test(c.trim()));
    const invNoIdx = h.findIndex((c) => /^invoice\s*number$/i.test(c.trim()));
    const invDateIdx = h.findIndex((c) => /^inv(?:oice)?\s*date$/i.test(c.trim()));
    const soDateIdx = h.findIndex((c) => /^(?:so|sales\s*order)\s*date$/i.test(c.trim()));
    const invQtyIdx = h.findIndex((c) => /^invoice\s*qty\.?$/i.test(c.trim()));

    if (codeIdx !== -1) {
      for (const row of shipTab.rows) {
        const rej = rejIdx !== -1 ? (row[rejIdx] ?? '').trim() : '';
        if (rej && !/^[-–—0]+$/.test(rej)) continue;
        const code = (row[codeIdx] ?? '').trim().toUpperCase();
        if (!code) continue;
        const itemQty = qtyIdx !== -1 ? parseNum(row[qtyIdx]) : 0;
        if (itemQty <= 0) continue;
        const invNo = invNoIdx !== -1 ? (row[invNoIdx] ?? '').trim() : '';
        const invDate = invDateIdx !== -1 ? (row[invDateIdx] ?? '').trim() : '';
        const invQty = invQtyIdx !== -1 ? parseNum(row[invQtyIdx]) : 0;
        const isPending =
          invQty < itemQty || !invNo || invDate === '00.00.0000' || invDate === '';
        if (!isPending) continue;

        const soDate = soDateIdx !== -1 ? (row[soDateIdx] ?? '').trim() : '';
        const soTs = parseDdMmYyyyTimestamp(soDate) ?? 0;
        if (soTs > 0 && soTs < openMs) continue;

        const soNo = soIdx !== -1 ? (row[soIdx] ?? '').trim() : '';
        const cur = openShipMap.get(code) ?? {
          totalQty: 0,
          latestSoNo: '',
          latestSoDate: '',
          latestTs: -1,
        };
        cur.totalQty += Math.max(0, itemQty - invQty);
        if (soTs >= cur.latestTs) {
          cur.latestTs = soTs;
          cur.latestSoNo = soNo;
          cur.latestSoDate = soDate;
        }
        openShipMap.set(code, cur);
      }
    }
  }

  // 5) Parse "All (Model & Parts)" rows
  const h = ampTab.headers;
  const slIdx = h.findIndex((c) => /^sl/i.test(c.trim()));
  const codeIdx = h.findIndex((c) => /^item\s*code$|^itemcode$/i.test(c.trim()));
  const descIdx = h.findIndex((c) => /^description$|^discription$/i.test(c.trim()));
  const consIdx = h.findIndex((c) => /consumption\s*qty/i.test(c.trim()));
  const fmsIdx = h.findIndex((c) => /^fms$/i.test(c.trim()));
  const abcIdx = h.findIndex((c) => /^abc$/i.test(c.trim()));
  const wiriIdx = h.findIndex((c) => /wi\/ri/i.test(c.trim()));
  const modelIdx = h.findIndex((c) => /^model$/i.test(c.trim()));

  if (codeIdx === -1 || consIdx === -1) return null;

  const fastThresholdQty = Math.max(8, Math.round(monthsOpen * 1.25));
  const medThresholdQty = 3;

  const fmsCountsSheet: Record<string, number> = {};
  const abcCountsSheet: Record<string, number> = {};
  const fmsCountsTrue: Record<FmsClass, number> = { F: 0, M: 0, S: 0 };
  const abcCountsTrue: Record<AbcClass, number> = { A: 0, B: 0, C: 0 };

  const rawParsed: AnalyzedPanchagarItem[] = [];
  let totalConsumptionQty = 0;
  let totalConsumptionValue = 0;

  for (let r = 0; r < ampTab.rows.length; r++) {
    const row = ampTab.rows[r];
    const itemCode = (row[codeIdx] ?? '').trim().toUpperCase();
    if (!itemCode) continue;

    const description = descIdx !== -1 ? (row[descIdx] ?? '').trim() : '';
    const slNo = slIdx !== -1 ? (row[slIdx] ?? '').trim() : String(r + 1);
    const consumptionQty = Math.max(0, parseNum(row[consIdx]));
    const sheetFms = (fmsIdx !== -1 ? (row[fmsIdx] ?? '').trim().toUpperCase() : '') || '-';
    const sheetAbc = (abcIdx !== -1 ? (row[abcIdx] ?? '').trim().toUpperCase() : '') || '-';
    const wiRi = wiriIdx !== -1 ? (row[wiriIdx] ?? '').trim().toUpperCase() : '';
    const models = modelIdx !== -1 ? (row[modelIdx] ?? '').trim() : '';

    fmsCountsSheet[sheetFms] = (fmsCountsSheet[sheetFms] ?? 0) + 1;
    abcCountsSheet[sheetAbc] = (abcCountsSheet[sheetAbc] ?? 0) + 1;

    const csHit = csMap.get(itemCode);
    const altHit = altPricingMap.get(itemCode);
    const spdHit = spdMap.get(itemCode);
    const shipHit = openShipMap.get(itemCode);

    const linkedSet = new Set<string>();
    if (csHit) {
      for (const ac of csHit.altCodes) linkedSet.add(ac);
    }
    if (altHit) {
      for (const ac of altHit.linked) linkedSet.add(ac);
    }
    let altCurrentStock = 0;
    const altStockCodes: string[] = [];
    const altSpdCodes: string[] = [];
    for (const altCode of linkedSet) {
      const altCs = csMap.get(altCode);
      if (altCs && altCs.qty > 0) {
        altCurrentStock += altCs.qty;
        altStockCodes.push(`${altCode}:${altCs.qty}`);
      }
      const altSpd = spdMap.get(altCode);
      if (altSpd && altSpd.spdStock > 0) {
        altSpdCodes.push(`${altCode}:${altSpd.spdStock}`);
      }
    }

    const currentStock = csHit?.qty ?? 0;
    const unitPrice =
      csHit?.pts || csHit?.otc || csHit?.mrp || altHit?.price || spdHit?.price || 0;
    const consumptionValue = consumptionQty * unitPrice;
    const monthlyRate = Number((consumptionQty / monthsOpen).toFixed(2));
    const trueFms: FmsClass =
      consumptionQty >= fastThresholdQty
        ? 'F'
        : consumptionQty >= medThresholdQty
          ? 'M'
          : 'S';

    fmsCountsTrue[trueFms]++;
    totalConsumptionQty += consumptionQty;
    totalConsumptionValue += consumptionValue;

    const dailyRate = consumptionQty / daysOpen;
    const daysCover = dailyRate > 0 ? Math.round(currentStock / dailyRate) : 999;

    rawParsed.push({
      slNo,
      itemCode,
      description,
      consumptionQty: Number(consumptionQty.toFixed(2)),
      monthlyRate,
      sheetFms,
      sheetAbc,
      trueFms,
      trueAbc: 'C',
      fmsChanged: sheetFms !== trueFms,
      abcChanged: false,
      wiRi,
      models,
      currentStock: Number(currentStock.toFixed(2)),
      altCurrentStock: Number(altCurrentStock.toFixed(2)),
      altStockCodes,
      location: csHit?.location ?? '',
      unitPrice,
      consumptionValue,
      spdStock: spdHit?.spdStock ?? 0,
      altSpdCodes,
      ptsAStock: spdHit?.ptsAStock ?? 0,
      openSoQty: shipHit?.totalQty ?? 0,
      latestSoNo: shipHit?.latestSoNo ?? '',
      latestSoDate: shipHit?.latestSoDate ?? '',
      daysCover,
      targetStock: 0,
      suggestedOrderQty: 0,
      estimatedOrderCost: 0,
      priority: 'OK',
    });
  }

  // 6) Pareto ABC classification (80% A / 15% B / 5% C by consumption value)
  const byVal = [...rawParsed].sort(
    (a, b) =>
      b.consumptionValue - a.consumptionValue ||
      b.consumptionQty - a.consumptionQty,
  );
  let cumVal = 0;
  let fmsMismatchCount = 0;
  let abcMismatchCount = 0;
  let zeroStockCount = 0;

  for (const item of byVal) {
    const prevPct = totalConsumptionValue > 0 ? cumVal / totalConsumptionValue : 1;
    cumVal += item.consumptionValue;
    const trueAbc: AbcClass =
      totalConsumptionValue > 0
        ? prevPct < 0.8
          ? 'A'
          : prevPct < 0.95
            ? 'B'
            : 'C'
        : 'C';
    item.trueAbc = trueAbc;
    item.abcChanged = item.sheetAbc !== trueAbc;
    abcCountsTrue[trueAbc]++;
    if (item.fmsChanged) fmsMismatchCount++;
    if (item.abcChanged) abcMismatchCount++;
    if (item.currentStock <= 0) zeroStockCount++;

    // Target stock buffer (~30 days for F, ~36 days/min 2 for M, 1 for repeat S)
    let targetStock = 0;
    if (item.trueFms === 'F') {
      targetStock = Math.max(2, Math.ceil(item.monthlyRate * 1.0));
    } else if (item.trueFms === 'M') {
      targetStock = Math.max(2, Math.ceil(item.monthlyRate * 1.2));
    } else if (item.consumptionQty >= 2 || item.wiRi === 'WI') {
      targetStock = item.currentStock <= 0 ? 1 : 0;
    }

    const deficit =
      targetStock > item.currentStock
        ? Math.max(1, targetStock - Math.floor(item.currentStock))
        : 0;
    item.targetStock = targetStock;
    item.suggestedOrderQty = deficit;
    item.estimatedOrderCost = Math.round(deficit * item.unitPrice);

    if (item.currentStock <= 0 && (item.trueFms === 'F' || item.trueFms === 'M')) {
      item.priority = 'P1_CRITICAL_ZERO';
    } else if (deficit > 0 && item.trueFms === 'F') {
      item.priority = 'P2_FAST_LOW';
    } else if (deficit > 0 && item.trueFms === 'M') {
      item.priority = 'P3_MEDIUM_LOW';
    } else if (deficit > 0 && item.trueFms === 'S') {
      item.priority = 'P4_SLOW_REPEAT_ZERO';
    } else if (item.currentStock <= 0) {
      item.priority = 'ZERO_SINGLE_USE';
    } else {
      item.priority = 'OK';
    }
  }

  return {
    daysOpen,
    monthsOpen,
    openedDateLabel,
    analysisDateLabel,
    totalItems: rawParsed.length,
    totalConsumptionQty: Number(totalConsumptionQty.toFixed(1)),
    totalConsumptionValue: Math.round(totalConsumptionValue),
    zeroStockCount,
    fmsCountsSheet,
    fmsCountsTrue,
    abcCountsSheet,
    abcCountsTrue,
    fmsMismatchCount,
    abcMismatchCount,
    fastThresholdQty,
    medThresholdQty,
    items: rawParsed,
  };
}

function formatPanchagarAnalysisForPrompt(
  analysis: PanchagarOrderAnalysisResult,
  userMessage: string,
  recentHistoryText = '',
): string {
  const combined = `${userMessage} ${recentHistoryText}`.toLowerCase();
  const asksFmsAbcFocus =
    /\b(?:fms|abc|mismatch|wrong|corrected|thik)\b/i.test(combined) ||
    /(?:ঠিক\s*আছে|সঠিক|ভুল|এফএমএস|এবিসি)/u.test(`${userMessage} ${recentHistoryText}`);
  const asksZeroStockOnly =
    /\b(?:zero\s*stock|0\s*stock|out\s*of\s*stock)\b/i.test(combined) ||
    /জিরো\s*স্টক|শূন্য\s*স্টক/u.test(userMessage);
  const filterClassA = /\b(?:class\s*a|a\s*class|only\s*a|sudhu\s*a)\b/i.test(combined);
  const filterClassB = /\b(?:class\s*b|b\s*class|only\s*b|sudhu\s*b)\b/i.test(combined);
  const filterClassC = /\b(?:class\s*c|c\s*class|only\s*c|sudhu\s*c)\b/i.test(combined);
  const filterFastOnly = /\b(?:only\s*f\b|f\s*class|fast\s*moving|sudhu\s*f\b)\b/i.test(combined);
  const filterMedOnly = /\b(?:only\s*m\b|m\s*class|medium\s*moving|sudhu\s*m\b)\b/i.test(combined);
  const filterSlowOnly = /\b(?:only\s*s\b|s\s*class|slow\s*moving|sudhu\s*s\b)\b/i.test(combined);
  const filterOilOnly = /\b(?:oil|mobil|lubricant|coolant|grease)\b/i.test(combined);
  const filterPartFilterOnly = /\bfilters?\b/i.test(combined);
  const filterSpdAvailableOnly = /\bspd\s*(?:te|available|stock\s*ase)\b/i.test(combined);

  const matchesActiveFilter = (it: AnalyzedPanchagarItem): boolean => {
    if (filterClassA && it.trueAbc !== 'A') return false;
    if (filterClassB && it.trueAbc !== 'B') return false;
    if (filterClassC && it.trueAbc !== 'C') return false;
    if (filterFastOnly && it.trueFms !== 'F') return false;
    if (filterMedOnly && it.trueFms !== 'M') return false;
    if (filterSlowOnly && it.trueFms !== 'S') return false;
    if (filterSpdAvailableOnly && it.spdStock <= 0) return false;
    if (
      filterOilOnly &&
      !/oil|mobil|coolant|grease|fluid|autran|hydrol|spirol/i.test(it.description)
    ) {
      return false;
    }
    if (filterPartFilterOnly && !/filter|separator/i.test(it.description)) {
      return false;
    }
    return true;
  };

  const priorityRank: Record<AnalyzedPanchagarItem['priority'], number> = {
    P1_CRITICAL_ZERO: 1,
    P2_FAST_LOW: 2,
    P3_MEDIUM_LOW: 3,
    P4_SLOW_REPEAT_ZERO: 4,
    ZERO_SINGLE_USE: 5,
    OK: 6,
  };

  const filteredAll = analysis.items.filter(matchesActiveFilter);
  const needOrderItems = filteredAll
    .filter((i) =>
      asksZeroStockOnly ? i.currentStock <= 0 : i.suggestedOrderQty > 0,
    )
    .sort(
      (a, b) =>
        priorityRank[a.priority] - priorityRank[b.priority] ||
        (a.currentStock <= 0 ? 0 : 1) - (b.currentStock <= 0 ? 0 : 1) ||
        b.consumptionQty - a.consumptionQty ||
        b.consumptionValue - a.consumptionValue,
    );

  const p1 = needOrderItems.filter((i) => i.priority === 'P1_CRITICAL_ZERO');
  const p2 = needOrderItems.filter((i) => i.priority === 'P2_FAST_LOW');
  const p3 = needOrderItems.filter((i) => i.priority === 'P3_MEDIUM_LOW');
  const p4 = needOrderItems.filter((i) => i.priority === 'P4_SLOW_REPEAT_ZERO');
  const zSingle = needOrderItems.filter((i) => i.priority === 'ZERO_SINGLE_USE');

  const formatRow = (it: AnalyzedPanchagarItem, idx: number) => {
    const fmsLabel = it.fmsChanged ? `${it.trueFms} (Sheet:${it.sheetFms})` : it.trueFms;
    const abcLabel = it.abcChanged ? `${it.trueAbc} (Sheet:${it.sheetAbc})` : it.trueAbc;
    const altNote =
      it.altCurrentStock > 0
        ? ` | AltStockInCS:${it.altCurrentStock} (${it.altStockCodes.slice(0, 2).join(',')})`
        : '';
    const altSpdNote =
      it.spdStock <= 0 && it.altSpdCodes.length > 0
        ? ` | AltSPD:${it.altSpdCodes.slice(0, 2).join(',')}`
        : '';
    const soNote =
      it.openSoQty > 0
        ? ` | OpenSO:${it.openSoQty}(${it.latestSoNo || 'SO'} ${it.latestSoDate})`
        : '';
    const modelShort = it.models
      ? it.models.split(',').slice(0, 2).map((m) => m.trim()).join(', ')
      : '';
    return `${idx + 1}. ${it.itemCode} | ${it.description} | Models: ${modelShort || 'N/A'} | Cons:${it.consumptionQty} (${it.monthlyRate}/mo) | Stock:${it.currentStock} (~${it.daysCover}d) | Target:${it.targetStock} | Order:${it.suggestedOrderQty} | Rate:${it.unitPrice}/- | FMS:${fmsLabel} ABC:${abcLabel} ${it.wiRi} | SPDStock:${it.spdStock}${altSpdNote}${altNote}${soNote}`;
  };

  const totalEstCost = needOrderItems
    .filter((i) => i.priority !== 'ZERO_SINGLE_USE')
    .reduce((s, i) => s + i.estimatedOrderCost, 0);

  const sections: string[] = [
    `[PANCHAGAR ORDER & FMS/ABC ANALYSIS — "All (Model & Parts)" TAB]`,
    `Period Analyzed: ${analysis.openedDateLabel} to ${analysis.analysisDateLabel} (${analysis.daysOpen} days / ~${analysis.monthsOpen} months since Panchagar opening)`,
    `Summary: ${analysis.totalItems} SKUs consumed (${analysis.totalConsumptionQty} total units, Total Consumption Value ~${analysis.totalConsumptionValue.toLocaleString('en-US')}/- BDT). Currently ${analysis.zeroStockCount} SKUs have Stock = 0 in Current Stock.`,
    `FMS & ABC Audit (Sheet values vs Real Panchagar Consumption):`,
    `- Sheet FMS counts: F=${analysis.fmsCountsSheet['F'] ?? 0}, M=${analysis.fmsCountsSheet['M'] ?? 0}, S=${analysis.fmsCountsSheet['S'] ?? 0} -> Corrected Panchagar FMS (F>=${analysis.fastThresholdQty} pcs, M=${analysis.medThresholdQty}..${analysis.fastThresholdQty - 1}, S<${analysis.medThresholdQty}): F=${analysis.fmsCountsTrue.F}, M=${analysis.fmsCountsTrue.M}, S=${analysis.fmsCountsTrue.S} (${analysis.fmsMismatchCount}/${analysis.totalItems} rows differed in the sheet!)`,
    `- Sheet ABC counts: A=${analysis.abcCountsSheet['A'] ?? 0}, B=${analysis.abcCountsSheet['B'] ?? 0}, C=${analysis.abcCountsSheet['C'] ?? 0} -> Corrected Panchagar Pareto ABC (Top 80% value=A, Next 15%=B, Bottom 5%=C): A=${analysis.abcCountsTrue.A}, B=${analysis.abcCountsTrue.B}, C=${analysis.abcCountsTrue.C} (${analysis.abcMismatchCount}/${analysis.totalItems} rows differed in the sheet!)`,
    `Order Need Breakdown (${filteredAll.length} matching SKUs): P1 Out-of-Stock Fast/Med=${p1.length} | P2 Fast Low Stock=${p2.length} | P3 Medium Low Stock=${p3.length} | P4 Repeat Slow Zero-Stock=${p4.length}${asksZeroStockOnly ? ` | Single-Use Zero-Stock=${zSingle.length}` : ''} | Est. Order Budget=${totalEstCost.toLocaleString('en-US')}/- BDT.`,
  ];

  const topOrderRows = needOrderItems.slice(0, asksZeroStockOnly ? 55 : 42);
  if (topOrderRows.length > 0) {
    sections.push(
      `\n[TOP RECOMMENDED ORDER ITEMS (Sorted by Priority -> Stock=0 -> Highest Monthly Consumption)]:`,
      ...topOrderRows.map((it, idx) => formatRow(it, idx)),
    );
  } else {
    sections.push('\nNo items match the current filter needing immediate reorder.');
  }

  const mismatchedItems = [...filteredAll]
    .filter((i) => i.fmsChanged || i.abcChanged)
    .sort((a, b) => b.consumptionQty - a.consumptionQty || b.consumptionValue - a.consumptionValue)
    .slice(0, asksFmsAbcFocus ? 32 : 10);

  if (mismatchedItems.length > 0) {
    sections.push(
      `\n[${asksFmsAbcFocus ? 'KEY CORRECTED FMS & ABC VALUES (Top Consumption Mismatches)' : 'NOTABLE FMS/ABC CORRECTIONS IN ORDER PRIORITY'}]:`,
      ...mismatchedItems.map(
        (it, idx) =>
          `${idx + 1}. ${it.itemCode} | ${it.description} | Cons:${it.consumptionQty} | Val:${Math.round(it.consumptionValue)}/- | Sheet FMS/ABC: ${it.sheetFms}/${it.sheetAbc} => Corrected Panchagar FMS/ABC: *${it.trueFms}/${it.trueAbc}* | Stock:${it.currentStock}`,
      ),
    );
  }

  return `\n\n${sections.join('\n')}`;
}

function formatDhakaDate(offsetDays = 0): string {
  const now = new Date();
  if (offsetDays !== 0) {
    now.setUTCDate(now.getUTCDate() + offsetDays);
  }
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Asia/Dhaka',
    day: '2-digit',
    month: 'short',
    year: 'numeric',
  }).formatToParts(now);
  const dd = parts.find((p) => p.type === 'day')?.value || '01';
  const mm = parts.find((p) => p.type === 'month')?.value || 'Jan';
  const yy = parts.find((p) => p.type === 'year')?.value || '2026';
  return `${dd}-${mm}-${yy}`;
}

function normalizeBanglaDigits(text: string): string {
  const map = '০১২৩৪৫৬৭৮৯';
  return text.replace(/[০-৯]/g, (ch) => {
    const idx = map.indexOf(ch);
    return idx === -1 ? ch : String(idx);
  });
}

function isCashFlowWriteQuery(message: string): boolean {
  return /^\s*cash\s*@\s*\S/i.test(message);
}

function extractCashFlowNoteBody(message: string): string {
  return message.replace(/^\s*cash\s*@\s*/i, '').trim();
}

function isCashFlowReadQuery(message: string): boolean {
  const lower = message.trim().toLowerCase();
  if (!lower || isCashFlowWriteQuery(message)) return false;
  return /\b(?:cash\s*flow|cashflow|cash\s*(?:hisab|hishab|balance|report|summary|sheet|entry|entries|list|baki|khoroch|joma)|(?:conveyance|convance|convenc|courier|currier|courrier)\s*(?:khoroch|cost|total|hisab|hishab)|ajker\s*khoroch|today'?s?\s*expense|total\s*(?:expense|khoroch|debit|credit)|koto\s*taka\s*(?:baki|ache|ase|khoroch|niye|nilam|dilam))\b|ক্যাশ\s*(?:ফ্লো|হিসাব|ব্যালেন্স|রিপোর্ট|বাকি|খরচ|জমা)|হাতে\s*কত\s*টাকা|আজকের\s*খরচ|মোট\s*খরচ|কত\s*টাকা\s*বাকি/iu.test(
    lower,
  );
}

function parseMoney(raw: unknown): number {
  if (typeof raw === 'number') {
    return Number.isFinite(raw) && raw > 0
      ? Math.min(100_000_000, Math.round(raw * 100) / 100)
      : 0;
  }
  const cleaned = normalizeBanglaDigits(String(raw ?? ''))
    .replace(/,/g, '')
    .replace(/[^0-9.-]/g, '')
    .trim();
  const num = Number(cleaned);
  return Number.isFinite(num) && num > 0
    ? Math.min(100_000_000, Math.round(num * 100) / 100)
    : 0;
}

function sanitizeCashFlowHistory(raw: unknown): CashFlowEntry[] {
  if (!Array.isArray(raw)) return [];
  const out: CashFlowEntry[] = [];
  for (const item of raw.slice(0, 300)) {
    if (!item || typeof item !== 'object') continue;
    const obj = item as Record<string, unknown>;
    const credit = parseMoney(obj.credit);
    const debit = parseMoney(obj.debit);
    if (credit === 0 && debit === 0) continue;
    const description = String(obj.description ?? '').trim().slice(0, 300);
    if (!description) continue;
    out.push({
      id: String(obj.id ?? '').replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 128) || 'ext',
      date: String(obj.date ?? '').trim().slice(0, 40) || formatDhakaDate(0),
      description,
      category: String(obj.category ?? '').trim().slice(0, 60) || (credit > 0 ? 'Cash Received' : 'Other'),
      credit,
      debit,
      enteredBy: String(obj.enteredBy ?? '').trim().slice(0, 160),
      enteredByEmail: String(obj.enteredByEmail ?? '').trim().slice(0, 254),
      rawNote: String(obj.rawNote ?? '').trim().slice(0, 1500),
      sheetSynced: Boolean(obj.sheetSynced),
      ...(typeof obj.createdAt === 'string' && obj.createdAt
        ? { createdAt: obj.createdAt }
        : {}),
    });
  }
  return out;
}

function makeCashFlowDedupKey(entry: {
  date: string;
  description: string;
  credit: number;
  debit: number;
  rawNote: string;
}): string {
  return [
    entry.date.trim().toLowerCase(),
    entry.description.trim().toLowerCase(),
    Math.round(entry.credit * 100),
    Math.round(entry.debit * 100),
    entry.rawNote.trim().toLowerCase().slice(0, 60),
  ].join('|');
}

function mergeCashFlowRecords(
  targetSheet: SheetState,
  clientHistory: CashFlowEntry[] = [],
): CashFlowEntry[] {
  const tabs = getEffectiveSheetTabs(targetSheet);
  const cfTab = tabs.find((t) => isCashFlowTabName(t.tabName));
  const merged: CashFlowEntry[] = [];
  const seen = new Set<string>();

  if (cfTab && cfTab.headers.length > 0) {
    const h = cfTab.headers;
    const dateIdx = h.findIndex((c) => /date|tarik/i.test(c));
    const descIdx = h.findIndex((c) =>
      /desc|discrip|particular|details|biboron/i.test(c),
    );
    const catIdx = h.findIndex((c) => /cat|type|head/i.test(c));
    const creditIdx = h.findIndex((c) => /credit|cridet|cash\s*in|joma/i.test(c));
    const debitIdx = h.findIndex((c) =>
      /debit|dibet|expense|khoroch|cash\s*out/i.test(c),
    );
    const byIdx = h.findIndex((c) => /entered|user|by|name/i.test(c));
    const rawIdx = h.findIndex((c) => /raw|note/i.test(c));
    const createdIdx = h.findIndex((c) => /created|time/i.test(c));

    for (let i = 0; i < cfTab.rows.length; i++) {
      const row = cfTab.rows[i];
      const credit = creditIdx !== -1 ? parseMoney(row[creditIdx]) : 0;
      const debit = debitIdx !== -1 ? parseMoney(row[debitIdx]) : 0;
      if (credit === 0 && debit === 0) continue;
      const entry: CashFlowEntry = {
        id: `sheet_${i + 2}`,
        date:
          (dateIdx !== -1 ? (row[dateIdx] ?? '').trim() : '') ||
          formatDhakaDate(0),
        description:
          (descIdx !== -1 ? (row[descIdx] ?? '').trim() : '') || 'Cash entry',
        category:
          (catIdx !== -1 ? (row[catIdx] ?? '').trim() : '') ||
          (credit > 0 ? 'Cash Received' : 'Other'),
        credit,
        debit,
        enteredBy: byIdx !== -1 ? (row[byIdx] ?? '').trim() : '',
        enteredByEmail: '',
        rawNote: rawIdx !== -1 ? (row[rawIdx] ?? '').trim() : '',
        sheetSynced: true,
        ...(createdIdx !== -1 && (row[createdIdx] ?? '').trim()
          ? { createdAt: (row[createdIdx] ?? '').trim() }
          : {}),
      };
      const k = makeCashFlowDedupKey(entry);
      if (!seen.has(k)) {
        seen.add(k);
        merged.push(entry);
      }
    }
  }

  for (const entry of clientHistory) {
    const k = makeCashFlowDedupKey(entry);
    if (!seen.has(k)) {
      seen.add(k);
      merged.push(entry);
    }
  }

  return merged;
}

function summarizeCashFlow(records: CashFlowEntry[]) {
  let totalCredit = 0;
  let totalDebit = 0;
  const debitByCategory = new Map<string, number>();
  const creditByCategory = new Map<string, number>();

  for (const r of records) {
    totalCredit += r.credit;
    totalDebit += r.debit;
    if (r.debit > 0) {
      debitByCategory.set(
        r.category || 'Other',
        (debitByCategory.get(r.category || 'Other') ?? 0) + r.debit,
      );
    }
    if (r.credit > 0) {
      creditByCategory.set(
        r.category || 'Cash Received',
        (creditByCategory.get(r.category || 'Cash Received') ?? 0) + r.credit,
      );
    }
  }

  return {
    totalCredit: Math.round(totalCredit * 100) / 100,
    totalDebit: Math.round(totalDebit * 100) / 100,
    balance: Math.round((totalCredit - totalDebit) * 100) / 100,
    debitByCategory: Array.from(debitByCategory.entries()).sort(
      (a, b) => b[1] - a[1],
    ),
    creditByCategory: Array.from(creditByCategory.entries()).sort(
      (a, b) => b[1] - a[1],
    ),
  };
}

function formatTaka(val: number): string {
  return Number.isInteger(val)
    ? val.toLocaleString('en-US')
    : val.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

async function parseCashFlowNoteWithGemini(
  ai: GoogleGenAI,
  noteBody: string,
): Promise<
  Array<{
    date: string;
    description: string;
    category: string;
    credit: number;
    debit: number;
  }>
> {
  const today = formatDhakaDate(0);
  const yesterday = formatDhakaDate(-1);
  const normalizedNote = normalizeBanglaDigits(noteBody);

  const prompt = [
    'You are a precise bookkeeping assistant for a Tata Spare Parts workshop in Bangladesh.',
    `Today's date (Asia/Dhaka): ${today}. Yesterday's date: ${yesterday}.`,
    'Parse the user note below into JSON with an "entries" array for a CashFlow sheet.',
    'Rules:',
    '1) Every cash received / taken / deposited / advance ("cash niye c", "taka nilam", "joma", "received", "pelam", "office theke nilam") goes into "credit" (with "debit": 0, "category": "Cash Received").',
    '2) Every expense / spending ("kine c", "dilam", "khoroch", "vara", "bill", "paid", "courier", "currier", "autovara", "rickshaw", "convance", "convenc", "food", "nasta", etc.) goes into "debit" (with "credit": 0).',
    '3) ALWAYS split multiple distinct expenses/receipts in a single sentence into separate objects in "entries"!',
    '   Example A: "aj 220 taka cash niye c currirer r convenc er khoroch korar jonno." -> [{"date":"' + today + '","description":"Cash received for courier and conveyance expenses","category":"Cash Received","credit":220,"debit":0}]',
    '   Example B: "150 taka sundarban currier kine c r autovara 30 taka" -> [{"date":"' + today + '","description":"Sundarban Courier charge","category":"Courier","credit":0,"debit":150},{"date":"' + today + '","description":"Auto fare","category":"Conveyance","credit":0,"debit":30}]',
    '4) Standardized "category" values: "Cash Received", "Courier", "Conveyance", "Food", "Office Expense", "Parts Purchase", "Repair", or "Other".',
    '   - Courier: courier, currier, sundarban, sa paribahan, pathao, delivery, parcel, booking.',
    '   - Conveyance: autovara, auto, rickshaw, cng, bus, bike, tel, fuel, vara, fare, transport, convance, convenc, conveyance.',
    `5) Resolve date: "aj"/"today" -> "${today}", "gotokal"/"yesterday" -> "${yesterday}", otherwise "${today}" unless an explicit date is mentioned (format DD-MMM-YYYY).`,
    '6) Write clear, concise, neat "description" strings.',
    '7) Return ONLY valid JSON (no markdown fences, no commentary): {"entries":[...]}',
    '',
    `User note: ${normalizedNote}`,
  ].join('\n');

  const activeModels = GEMINI_MODEL_FALLBACK_ORDER.filter(
    (m) => (modelCooldownUntil.get(m) ?? 0) <= Date.now(),
  );
  const modelQueue =
    activeModels.length > 0 ? activeModels : [...GEMINI_MODEL_FALLBACK_ORDER];

  for (const model of modelQueue) {
    try {
      const response = await ai.models.generateContent({
        model,
        contents: [{ role: 'user', parts: [{ text: prompt }] }],
        config: {
          responseMimeType: 'application/json',
          temperature: 0.1,
          maxOutputTokens: 1024,
        },
      });
      const text = (response.text ?? '').trim();
      const jsonMatch = text.match(/\{[\s\S]*\}/);
      if (!jsonMatch) continue;
      const parsed = JSON.parse(jsonMatch[0]);
      if (!Array.isArray(parsed?.entries)) continue;
      const valid = parsed.entries
        .map((e: any) => {
          const credit = parseMoney(e?.credit);
          const debit = parseMoney(e?.debit);
          if (credit === 0 && debit === 0) return null;
          return {
            date: String(e?.date ?? '').trim().slice(0, 40) || today,
            description:
              String(e?.description ?? '').trim().slice(0, 300) ||
              noteBody.slice(0, 200),
            category:
              String(e?.category ?? '').trim().slice(0, 60) ||
              (credit > 0 ? 'Cash Received' : 'Other'),
            credit,
            debit,
          };
        })
        .filter(
          (
            x: {
              date: string;
              description: string;
              category: string;
              credit: number;
              debit: number;
            } | null,
          ): x is {
            date: string;
            description: string;
            category: string;
            credit: number;
            debit: number;
          } => Boolean(x),
        );
      if (valid.length > 0) return valid;
    } catch {
      continue;
    }
  }
  return [];
}

async function appendCashFlowToWebhook(
  entries: CashFlowEntry[],
): Promise<boolean> {
  if (!chatUsersWebhookUrl || entries.length === 0) return false;
  try {
    const res = await fetch(chatUsersWebhookUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        action: 'cashflow_append',
        sheetName: 'CashFlow',
        rows: entries.map((e) => ({
          date: e.date,
          description: e.description,
          category: e.category,
          credit: e.credit,
          debit: e.debit,
          enteredBy: e.enteredBy,
          enteredByEmail: e.enteredByEmail,
          rawNote: e.rawNote,
          createdAt: e.createdAt || new Date().toISOString(),
        })),
      }),
      signal: AbortSignal.timeout(10000),
    });
    if (!res.ok) return false;
    const text = await res.text().catch(() => '');
    if (!text) return true;
    try {
      const json = JSON.parse(text);
      return json?.ok !== false;
    } catch {
      return true;
    }
  } catch {
    return false;
  }
}

async function generateChatReply(
  userMessage: string,
  history: Array<{ role: 'user' | 'bot'; text: string }> = [],
  overrideSheet?: { sheetId?: string; gid?: string | null },
  userEmail?: string,
  cashflowHistory: CashFlowEntry[] = [],
): Promise<{
  reply: string;
  cards?: LookupMatchItem[];
  images?: ChatImageItem[];
  cashflowEntries?: CashFlowEntry[];
  latencyMs: number;
}> {
  const startedAt = Date.now();

  let targetSheet = activeSheet;
  if (overrideSheet?.sheetId) {
    targetSheet = await ensurePublicSheetById(
      overrideSheet.sheetId,
      overrideSheet.gid ?? null,
    );
  } else {
    const hasCachedRows =
      getTotalRowCount(activeSheet) > 0 &&
      Array.isArray(activeSheet.tabs) &&
      activeSheet.tabs.length > 0;
    if (hasCachedRows) {
      // Do not block chat/item-code lookups on a stale background Google Sheet refresh
      void refreshPublicSheetIfNeeded();
    } else {
      await refreshPublicSheetIfNeeded();
    }
    targetSheet = activeSheet;
  }

  const {
    scopedSheet,
    userLocation,
    isTongiUser,
    isOtherBranchUser,
    isCentreAndShipmentOnly,
    stockTabName,
    hasShipmentAccess,
  } = scopeSheetForUser(
    targetSheet,
    userEmail,
    botConfig.enableAllModelPartsAnalysis === false,
  );
  const assistantDisplayName = userLocation || botConfig.botName;

  // --- Instant ItemCode / QR Lookup Fast-Path (matches Scanner cards, zero LLM latency) ---
  const rawTrimmedMsg = userMessage.trim();
  const compactDirectCode = rawTrimmedMsg.replace(/\s+/g, '');
  const looksLikeBareItemCode =
    !isCashFlowWriteQuery(userMessage) &&
    !isCashFlowReadQuery(userMessage) &&
    !rawTrimmedMsg.includes('\n') &&
    (rawTrimmedMsg.includes('#') ||
      (compactDirectCode.length >= 6 &&
        compactDirectCode.length <= 24 &&
        /^[A-Za-z0-9][A-Za-z0-9/-]*$/.test(compactDirectCode) &&
        /\d/.test(compactDirectCode) &&
        !/^\d{1,2}[-/]\d{3,5}$/.test(compactDirectCode) &&
        !/^(?:mat|ma3|mal)[a-z0-9]{10,}$/i.test(compactDirectCode)));

  if (looksLikeBareItemCode) {
    const directRes = lookupPartCards(scopedSheet, rawTrimmedMsg, '', {
      allowTongiStock: !isCentreAndShipmentOnly && isTongiUser,
      allowCurrentStock:
        !isCentreAndShipmentOnly && !isTongiUser && !isOtherBranchUser,
      branchStockTabName:
        !isCentreAndShipmentOnly && isOtherBranchUser ? stockTabName : '',
    });
    const itemCards = directRes.matches.filter((m) => m.category !== 'job_card');
    if (itemCards.length > 0) {
      const firstTitled = itemCards.find((m) => m.title)?.title || '';
      const intro = firstTitled
        ? `*${directRes.effectiveCode}* (${firstTitled})-এর বিস্তারিত তথ্য নিচে দেওয়া হলো:`
        : `*${directRes.effectiveCode}*-এর বিস্তারিত তথ্য নিচে দেওয়া হলো:`;
      return {
        reply: intro,
        cards: itemCards,
        latencyMs: Date.now() - startedAt,
      };
    }
  }

  const ai = getAiClient();
  if (!ai) {
    throw new Error(
      'GEMINI_API_KEY is missing or unconfigured on the server. Add it in Settings > Secrets.',
    );
  }

  // --- Cash@ Write Handler: parse natural-language note, append to CashFlow sheet (if webhook configured), return entries for Firestore ---
  if (isCashFlowWriteQuery(userMessage)) {
    if (isCentreAndShipmentOnly) {
      return {
        reply:
          'দুঃখিত, আপনার অ্যাকাউন্টে শুধুমাত্র *Centre Wise Information* এবং *Shipment Information* দেখার অনুমতি আছে।',
        latencyMs: Date.now() - startedAt,
      };
    }
    const noteBody = extractCashFlowNoteBody(userMessage);
    const parsedItems = await parseCashFlowNoteWithGemini(ai, noteBody);
    if (parsedItems.length === 0) {
      return {
        reply:
          'দুঃখিত, এই `Cash@` নোট থেকে কোনো টাকার অংক বুঝতে পারিনি। অনুগ্রহ করে পরিমাণসহ লিখুন, যেমন: `Cash@ aj 220 taka cash niye c` অথবা `Cash@ 150 taka sundarban courier r autovara 30 taka`।',
        latencyMs: Date.now() - startedAt,
      };
    }

    const staffDir = buildStaffDirectory(targetSheet);
    const normalizedEmail = (userEmail ?? '').trim().toLowerCase();
    const enteredBy =
      (normalizedEmail && staffDir[normalizedEmail]) ||
      (normalizedEmail ? normalizedEmail.split('@')[0] : '') ||
      'User';
    const nowIso = new Date().toISOString();
    const nonce = Math.random().toString(36).slice(2, 8);
    const newEntries: CashFlowEntry[] = parsedItems.map((it, idx) => ({
      id: `cf_${Date.now()}_${idx}_${nonce}`,
      date: it.date,
      description: it.description,
      category: it.category,
      credit: it.credit,
      debit: it.debit,
      enteredBy,
      enteredByEmail: normalizedEmail || 'unknown@user',
      rawNote: userMessage.slice(0, 1500),
      sheetSynced: false,
      createdAt: nowIso,
    }));

    const webhookOk = await appendCashFlowToWebhook(newEntries);
    const finalEntries = newEntries.map((e) => ({
      ...e,
      sheetSynced: webhookOk,
    }));

    const allRecords = mergeCashFlowRecords(targetSheet, [
      ...finalEntries,
      ...cashflowHistory,
    ]);
    const summary = summarizeCashFlow(allRecords);
    const noteCredit = finalEntries.reduce((s, e) => s + e.credit, 0);
    const noteDebit = finalEntries.reduce((s, e) => s + e.debit, 0);

    const lines: string[] = [
      `*CashFlow এ নোট নেওয়া হয়েছে* (${finalEntries.length}টি এন্ট্রি):`,
      '',
      ...finalEntries.map((e, idx) => {
        const typeLabel =
          e.credit > 0
            ? `Credit (জমা): *${formatTaka(e.credit)}/-*`
            : `Debit (খরচ): *${formatTaka(e.debit)}/-*`;
        return `${idx + 1}. *${e.description}* (${e.category})\n• তারিখ: ${e.date} | ${typeLabel}`;
      }),
      '',
      ...(noteCredit > 0 || noteDebit > 0
        ? [
            `এই নোটের মোট: ${noteCredit > 0 ? `Credit *${formatTaka(noteCredit)}/-*` : ''}${noteCredit > 0 && noteDebit > 0 ? ' | ' : ''}${noteDebit > 0 ? `Debit *${formatTaka(noteDebit)}/-*` : ''}`,
          ]
        : []),
      `মোট হিসাব (Balance): Credit *${formatTaka(summary.totalCredit)}/-* | Debit *${formatTaka(summary.totalDebit)}/-* | *হাতে বাকি: ${formatTaka(summary.balance)}/-*`,
      webhookOk
        ? '✅ সরাসরি Database-এর *CashFlow* ট্যাবে সংরক্ষণ করা হয়েছে।'
        : '☁️ আপনার নোট নিরাপদে সংরক্ষণ করা হয়েছে। সরাসরি *CashFlow* ট্যাবে অটো-লিখতে Admin Dashboard থেকে Apps Script Webhook আপডেট অথবা Sync বাটনে ক্লিক করুন।',
    ];

    return {
      reply: lines.join('\n'),
      cashflowEntries: finalEntries,
      latencyMs: Date.now() - startedAt,
    };
  }

  // --- CashFlow Read Handler: combine live Google Sheet CashFlow tab + Firestore entries with exact server math ---
  let cashFlowContextNote = '';
  if (isCashFlowReadQuery(userMessage)) {
    if (isCentreAndShipmentOnly) {
      return {
        reply:
          'দুঃখিত, আপনার অ্যাকাউন্টে শুধুমাত্র *Centre Wise Information* এবং *Shipment Information* দেখার অনুমতি আছে।',
        latencyMs: Date.now() - startedAt,
      };
    }
    const allRecords = mergeCashFlowRecords(targetSheet, cashflowHistory);
    if (allRecords.length === 0) {
      return {
        reply:
          'এখনো *CashFlow* ট্যাবে কোনো হিসাব এন্ট্রি নেই। নতুন নোট যোগ করতে লিখুন:\n`Cash@ aj 220 taka cash niye c currirer r convenc er khoroch korar jonno.`',
        latencyMs: Date.now() - startedAt,
      };
    }
    const summary = summarizeCashFlow(allRecords);
    const todayStr = formatDhakaDate(0);
    const todayRows = allRecords.filter(
      (r) => r.date.trim().toLowerCase() === todayStr.toLowerCase(),
    );
    const todaySum = summarizeCashFlow(todayRows);
    const recentLines = allRecords.slice(-30).map((r, i) => {
      const amt =
        r.credit > 0
          ? `Credit: ${formatTaka(r.credit)}/-`
          : `Debit: ${formatTaka(r.debit)}/-`;
      return `${i + 1}. ${r.date} | ${r.description} | ${r.category} | ${amt}${r.enteredBy ? ` | By: ${r.enteredBy}` : ''}`;
    });
    const catDebitStr = summary.debitByCategory
      .map(([cat, amt]) => `${cat}: ${formatTaka(amt)}/-`)
      .join(', ');
    cashFlowContextNote = [
      '\n\n[CASHFLOW LEDGER — EXACT PRE-COMPUTED SUMMARY (Google Sheet "CashFlow" + Cloud Entries)]',
      `Today (${todayStr}): Credit=${formatTaka(todaySum.totalCredit)}/- | Debit=${formatTaka(todaySum.totalDebit)}/- (${todayRows.length} entries)`,
      `Overall (${allRecords.length} entries): Total Credit=${formatTaka(summary.totalCredit)}/- | Total Debit=${formatTaka(summary.totalDebit)}/- | Cash in Hand (Balance)=${formatTaka(summary.balance)}/-`,
      ...(catDebitStr ? [`Debit by Category: ${catDebitStr}`] : []),
      'Entries (use ONLY these exact numbers and format cleanly in WhatsApp style):',
      ...recentLines,
    ].join('\n');
  }

  if (!isTongiUser && !isOtherBranchUser) {
    const toggleAction = detectAllModelPartsToggleCommand(userMessage);
    const hasAmpInMaster = getEffectiveSheetTabs(targetSheet).some((t) =>
      isAllModelPartsTabName(t.tabName),
    );
    const prefersEnglish =
      botConfig.replyLanguage === 'en' ||
      (!/[\u0980-\u09ff]/.test(userMessage) &&
        /\b(?:please|remove|disable|enable|turn\s*off|turn\s*on|optional|command)\b/i.test(
          userMessage,
        ) &&
        !/\b(?:koro|korbo|lagbe|dorkar|amar|tomake|ai|ta|er|r)\b/i.test(
          userMessage,
        ));

    if (toggleAction === 'disable') {
      botConfig.enableAllModelPartsAnalysis = false;
      savePersistedState();
      return {
        reply: prefersEnglish
          ? 'Understood. The optional *"All (Model & Parts)"* order analysis and FMS/ABC commands have been disabled and removed from active memory. You can re-enable them anytime if needed.'
          : 'ঠিক আছে, আপনার নির্দেশ অনুযায়ী *"All (Model & Parts)"* ট্যাবের অপশনাল অর্ডার অ্যানালাইসিস ও FMS/ABC কমান্ডগুলো বন্ধ (Remove) করে দেওয়া হয়েছে। এখন থেকে এটি আর কাজ করবে না। পরবর্তীতে চাইলে *"All (Model & Parts) abar chalu koro"* বললে আবার চালু করা যাবে।',
        latencyMs: Date.now() - startedAt,
      };
    }

    if (toggleAction === 'enable') {
      if (!hasAmpInMaster) {
        return {
          reply: prefersEnglish
            ? 'The *"All (Model & Parts)"* tab is not currently present in the Database, so the optional order-analysis command remains inactive.'
            : 'Database-এ বর্তমানে *"All (Model & Parts)"* ট্যাবটি নেই, তাই অর্ডার অ্যানালাইসিস কমান্ডটি চালু করা যাচ্ছে না। Database-এ ট্যাবটি থাকলে আবার চেষ্টা করুন।',
          latencyMs: Date.now() - startedAt,
        };
      }
      botConfig.enableAllModelPartsAnalysis = true;
      savePersistedState();
      return {
        reply: prefersEnglish
          ? 'The optional *"All (Model & Parts)"* order analysis and FMS/ABC commands are now enabled again.'
          : 'ঠিক আছে, *"All (Model & Parts)"* ট্যাবের অর্ডার অ্যানালাইসিস এবং FMS/ABC কমান্ডগুলো আবার চালু (Enable) করা হয়েছে। এখন আপনি জিজ্ঞেস করতে পারেন: *"Aj ki ki order dowya dorkar?"*',
        latencyMs: Date.now() - startedAt,
      };
    }
  }

  const recentHistoryText = history
    .filter((h) => h && h.role === 'user' && typeof h.text === 'string')
    .slice(-3)
    .map((h) => h.text)
    .join(' ');

  const hasActiveAllModelPartsTab =
    !isTongiUser &&
    !isOtherBranchUser &&
    botConfig.enableAllModelPartsAnalysis !== false &&
    getEffectiveSheetTabs(scopedSheet).some((t) =>
      isAllModelPartsTabName(t.tabName),
    );
  const asksPanchagarOrderAnalysis =
    hasActiveAllModelPartsTab &&
    isPanchagarOrderAnalysisQuery(userMessage, recentHistoryText);

  const matchedCards = findChatLookupCards(
    scopedSheet,
    userMessage,
    recentHistoryText,
    {
      allowTongiStock: !isCentreAndShipmentOnly && isTongiUser,
      allowCurrentStock:
        !isCentreAndShipmentOnly && !isTongiUser && !isOtherBranchUser,
      branchStockTabName:
        !isCentreAndShipmentOnly && isOtherBranchUser ? stockTabName : '',
    },
  );
  const sheetContext = formatSheetContext(
    scopedSheet,
    userMessage,
    recentHistoryText,
    matchedCards.length > 0 ? 35 : asksPanchagarOrderAnalysis ? 40 : 120,
  );

  const languageDirective =
    botConfig.replyLanguage === 'bn'
      ? 'Always respond in natural, polite Bengali (বাংলা script).'
      : botConfig.replyLanguage === 'banglish'
        ? 'Always respond in clear, friendly Banglish (Bengali written in Latin script).'
        : botConfig.replyLanguage === 'en'
          ? 'Always respond in clear, concise English.'
          : 'Mirror the customer language automatically: if they write in Bangla script, reply in Bangla script; if they write in Banglish (e.g. "dam koto", "order status ki"), reply in natural Banglish or easy Bangla; if they write in English, reply in English.';

  const normalizeBanglaDigits = (text: string) =>
    text.replace(/[০-৯]/g, (ch) =>
      String('০১২৩৪৫৬৭৮৯'.indexOf(ch)),
    );

  const normalizedUserMsg = normalizeBanglaDigits(userMessage);
  const asksAboutGrv =
    /\bgrv\b/i.test(normalizedUserMsg) ||
    userMessage.includes('জিআরভি') ||
    (/\bgrv\b/i.test(recentHistoryText) && /\d/.test(normalizedUserMsg));

  let grvCalculationNote = '';
  if (asksAboutGrv) {
    const numberMatches = normalizedUserMsg.match(/\d[\d,]*(?:\.\d+)?/g) || [];
    const amounts = numberMatches
      .map((s) => Number(s.replace(/,/g, '')))
      .filter((n) => Number.isFinite(n) && n > 0);

    if (amounts.length > 0) {
      const lines = amounts.slice(0, 5).map((amount) => {
        const grv = ((amount * 100) / 95) * 0.15 + amount;
        const purchaseFormatted = Number.isInteger(amount)
          ? String(amount)
          : amount.toFixed(2);
        const grvFormatted = grv.toLocaleString('en-US', {
          minimumFractionDigits: 2,
          maximumFractionDigits: 2,
        });
        return `Amount=${purchaseFormatted} => Purchase price = ${purchaseFormatted}/- | GRV amount = ${grvFormatted}/- | Formula: ((${purchaseFormatted}*(100/95))*(5+10)%+${purchaseFormatted}) = ${grvFormatted}/- taka`;
      });
      grvCalculationNote = `\n\n[EXACT PRE-CALCULATED GRV RESULT — USE THESE EXACT NUMBERS]\n${lines.join('\n')}`;
    }
  }

  const stockTabLabel =
    stockTabName ||
    (isTongiUser
      ? 'Tongi_Stock'
      : isOtherBranchUser
        ? `${userLocation} Stock`
        : 'Current Stock');
  let engineOilCalculationNote = '';
  const hasUnrelatedPartKeyword =
    /\b(?:filter|pump|cooler|seal|cap|dipstick|pan|sump|switch|pipe|strainer|brake\s*pad|shoe|clutch|wiper|bulb|glass|windscreen|gasket|piston|plug|bearing|carbon|tube|sensor|module|mirror|bumper|door|cable|hose)\b/i.test(
      normalizedUserMsg,
    );
  const hasExplicitNonPartLubToken =
    /\b(?:tmgo|mak\s*(?:tata|sea|oil)|ci[-\s]?4|ch[-\s]?4|15w[-\s]?40|hydrol|spirol|autran|coolant|grease|brake\s*(?:oil|fluid)|dot[-\s]?4|evolv|bizol|tmgoeoch4001ex|maktatach4s01|ci4plusmak01|tmgoeoci4p001ex)\b/i.test(
      normalizedUserMsg,
    );

  const scopedTabsForOilQty = getEffectiveSheetTabs(scopedSheet);
  const vehicleOilMatchesDirect = !hasUnrelatedPartKeyword
    ? matchEngineOilQtyTab(scopedTabsForOilQty, userMessage)
    : [];
  const vehicleOilMatchesFromHistory =
    vehicleOilMatchesDirect.length === 0 &&
    !hasUnrelatedPartKeyword &&
    recentHistoryText
      ? matchEngineOilQtyTab(
          scopedTabsForOilQty,
          `${userMessage} ${recentHistoryText}`,
        )
      : [];
  const matchedVehicleOilRows =
    vehicleOilMatchesDirect.length > 0
      ? vehicleOilMatchesDirect
      : vehicleOilMatchesFromHistory;

  const currentMentionsVehicleLub =
    /\b(?:tiago|nexon|zest|harrier)\b|টিয়াগো|টায়াগো|নেক্সন|জেস্ট|হ্যারিয়ার/iu.test(
      userMessage,
    ) &&
    !hasUnrelatedPartKeyword &&
    (/\b(?:oil|mobil|engine|synthetic|5w[-\s]?30|evolv|bizol|servicing|service)\b/i.test(
      normalizedUserMsg,
    ) ||
      /মবিল|অয়েল|অয়েল/u.test(userMessage));

  const currentMentionsVehicleQtyOil =
    matchedVehicleOilRows.length > 0 &&
    !hasUnrelatedPartKeyword &&
    (/\b(?:oil|mobil|lubricant|lube|qty|liter|liters|litre|litres|ltr|ltrs)\b/i.test(
      normalizedUserMsg,
    ) ||
      /মবিল|অয়েল|অয়েল|লিটার/u.test(userMessage));

  const currentMentionsLubricant =
    currentMentionsVehicleLub ||
    currentMentionsVehicleQtyOil ||
    ((!hasUnrelatedPartKeyword || hasExplicitNonPartLubToken) &&
      (/\b(?:engine\s*oil|mobil|tmgo|mak\s*(?:tata|sea|oil|mobil|engine|mp3|grease|brake|autran|hydrol|spirol|evolv|alpha)|15w[-\s]?40|ch[-\s]?4|ci[-\s]?4(?:\s*plus|\+)?|patta|patla|garo|mota|brake\s*(?:oil|fluid)|break\s*(?:oil|fluid)|dot[-\s]?4|dot4|grease|grise|gris|mp3|nl[-\s]?gi3|nlgi3|power\s*(?:steering|oil)|autran|dex\s*(?:3|iii)|atf|coolant|pani|hydraulic|hydrol|aw[-\s]?68|gear\s*oil|spirol|80w\s*90|differential(?:\s*oil)?|diff\s*oil|85w\s*140|5w[-\s]?30|evolv|bizol|tmgoeoch4001ex|maktatach4s01|ci4plusmak01|tmgoeoci4p001ex|886399000043|mak00000dot4|makgreases18|makgreases18e|makgrease012|886399000026|makatf000dx3|886399800061|886399800062|886399800063|makhydw68s026|mak00ll80w90|mak0ll85w140|makevolv5w30|bizolsae5w30)\b/i.test(
        normalizedUserMsg,
      ) ||
        /ইঞ্জিন\s*অয়েল|ইঞ্জিন\s*অয়েল|মবিল|পাতলা|পাত্তা|গাঢ়|গাঢ়|মোটা|ব্রেক\s*অয়েল|ব্রেক\s*ফ্লুইড|গ্রীজ|গ্রিজ|পাওয়ার\s*অয়েল|পাওয়ার\s*স্টিয়ারিং|কুল্যান্ট|পানি|হাইড্রোলিক|গিয়ার\s*অয়েল|ডিফারেন্সিয়াল/u.test(
          userMessage,
        )));

  const historyMentionsLubricant =
    /\b(?:engine\s*oil|mobil|tmgo|15w[-\s]?40|ch[-\s]?4|ci[-\s]?4|brake\s*(?:oil|fluid)|dot\s*4|grease|power\s*(?:steering|oil)|autran|dex|coolant|pani|hydraulic|hydrol|aw[-\s]?68|gear\s*oil|80w90|differential|85w140|5w30|bizol|evolv)\b/i.test(
      normalizeBanglaDigits(recentHistoryText),
    ) ||
    /ইঞ্জিন\s*অয়েল|ইঞ্জিন\s*অয়েল|মবিল|ব্রেক\s*অয়েল|গ্রীজ|গ্রিজ|পাওয়ার\s*অয়েল|কুল্যান্ট|পানি|হাইড্রোলিক|গিয়ার\s*অয়েল|ডিফারেন্সিয়াল/u.test(
      recentHistoryText,
    );

  const currentAsksFollowUpDetail =
    /\b(?:liter|liters|litre|litres|ltr|ltrs|ml|gram|gm|kg|bottle|price|dam|rate|workshop|counter|otc|pts|grade|mak|tata|ci4|ch4|patta|patla|garo|mota)\b/i.test(
      normalizedUserMsg,
    ) ||
    /লিটার|মিলি|গ্রাম|কেজি|দাম|কত|ওয়ার্কশপ|ওয়ার্কশপ|কাউন্টার|গ্রেড|কিনে|কাজ/u.test(
      userMessage,
    ) ||
    /^\s*\d+(?:\.\d+)?\s*(?:l|kg|ml|ta|ti)?\s*\??\s*$/i.test(normalizedUserMsg);

  const asksAboutEngineOil =
    !isCentreAndShipmentOnly &&
    (currentMentionsLubricant ||
      (historyMentionsLubricant && currentAsksFollowUpDetail));

  if (asksAboutEngineOil) {
    const parsePriceNum = (raw: string | undefined): number | null => {
      const cleaned = (raw ?? '').replace(/[^0-9.]/g, '').trim();
      if (!cleaned) return null;
      const n = Number(cleaned);
      return Number.isFinite(n) && n > 0 ? n : null;
    };
    const fmtMoney = (n: number): string =>
      n.toLocaleString('en-US', {
        minimumFractionDigits: Number.isInteger(n) ? 0 : 2,
        maximumFractionDigits: 2,
      });

    const scopedTabs = getEffectiveSheetTabs(scopedSheet);
    const primaryStockTab = stockTabName
      ? scopedTabs.find(
          (t) =>
            t.tabName.trim().toLowerCase() === stockTabName.trim().toLowerCase(),
        )
      : !isOtherBranchUser
        ? scopedTabs.find((t) =>
            isTongiUser
              ? isTongiStockTabName(t.tabName)
              : /current\s*stock/i.test(t.tabName),
          )
        : undefined;
    const altTab = scopedTabs.find((t) =>
      /alternative/i.test(t.tabName.toLowerCase()),
    );

    const readOilPricing = (itemCode: string) => {
      let stockQty = 0;
      let fl = '';
      let pts: number | null = null;
      let otc: number | null = null;
      let mrp: number | null = null;
      let location = '';
      let sheetDesc = '';

      if (primaryStockTab) {
        const h = primaryStockTab.headers;
        const codeIdx = h.findIndex((c) => /^item\s*code$|^itemcode$/i.test(c.trim()));
        const qtyIdx = h.findIndex((c) => /^qty$|^stock$/i.test(c.trim()));
        const flIdx = h.findIndex((c) => /^f\s*\/\s*l$/i.test(c.trim()));
        const ptsIdx = h.findIndex((c) => /^pts\s*offer\s*price$|^pts\s*price$/i.test(c.trim()));
        const otcIdx = h.findIndex((c) =>
          /^regular\s*offer\s*price\s*\(otc\)$|^otc\s*price$/i.test(c.trim()),
        );
        const mrpIdx = h.findIndex((c) => /^mrp$/i.test(c.trim()));
        const locIdx = h.findIndex((c) => /^location$/i.test(c.trim()));
        const descIdx = h.findIndex((c) => /^discription$|^description$/i.test(c.trim()));

        if (codeIdx !== -1) {
          const candidates = primaryStockTab.rows
            .filter(
              (r) =>
                (r[codeIdx] ?? '').trim().toUpperCase() === itemCode.toUpperCase() &&
                getCurrentStockFL(h, r) !== 'OTHER',
            )
            .sort((a, b) => {
              const qa = Number((qtyIdx !== -1 ? a[qtyIdx] : '0').replace(/,/g, '')) || 0;
              const qb = Number((qtyIdx !== -1 ? b[qtyIdx] : '0').replace(/,/g, '')) || 0;
              const hasQtyDiff = (qb > 0 ? 1 : 0) - (qa > 0 ? 1 : 0);
              if (hasQtyDiff !== 0) return hasQtyDiff;
              const fa = getCurrentStockFL(h, a) === 'F' ? 0 : 1;
              const fb = getCurrentStockFL(h, b) === 'F' ? 0 : 1;
              return fa - fb;
            });

          const best = candidates[0];
          if (best) {
            fl = flIdx !== -1 ? (best[flIdx] ?? '').trim().toUpperCase() : '';
            stockQty =
              qtyIdx !== -1
                ? Number((best[qtyIdx] ?? '0').replace(/,/g, '')) || 0
                : 0;
            const isLocal = fl === 'L';
            pts = !isLocal && ptsIdx !== -1 ? parsePriceNum(best[ptsIdx]) : null;
            otc = !isLocal && otcIdx !== -1 ? parsePriceNum(best[otcIdx]) : null;
            mrp = mrpIdx !== -1 ? parsePriceNum(best[mrpIdx]) : null;
            location = locIdx !== -1 ? (best[locIdx] ?? '').trim() : '';
            sheetDesc = descIdx !== -1 ? (best[descIdx] ?? '').trim() : '';
          }
        }
      }

      if (altTab && fl !== 'L' && (pts === null || otc === null || mrp === null)) {
        const h = altTab.headers;
        const codeIdx = h.findIndex((c) => /^item\s*code|^itemcode/i.test(c.trim()));
        const ptsIdx = h.findIndex((c) => /^offer\s*pts\s*price$/i.test(c.trim()));
        const otcIdx = h.findIndex((c) => /^offer\s*otc\s*price$/i.test(c.trim()));
        const mrpIdx = h.findIndex((c) => /pts\s*price\/\s*mrp/i.test(c.trim()));
        const offerNameIdx = h.findIndex((c) => /^offer$/i.test(c.trim()));
        const descIdx = h.findIndex((c) => /^description$|^discription$/i.test(c.trim()));
        if (codeIdx !== -1) {
          const hit = altTab.rows.find(
            (r) => (r[codeIdx] ?? '').trim().toUpperCase() === itemCode.toUpperCase(),
          );
          if (hit) {
            const offerStatus = offerNameIdx !== -1 ? (hit[offerNameIdx] ?? '').trim() : '';
            const isClosedOffer = /closed/i.test(offerStatus);
            if (!isClosedOffer) {
              if (pts === null && ptsIdx !== -1) pts = parsePriceNum(hit[ptsIdx]);
              if (otc === null && otcIdx !== -1) otc = parsePriceNum(hit[otcIdx]);
            }
            if (mrp === null && mrpIdx !== -1) mrp = parsePriceNum(hit[mrpIdx]);
            if (!sheetDesc && descIdx !== -1) sheetDesc = (hit[descIdx] ?? '').trim();
          }
        }
      }

      return { stockQty, fl, pts, otc, mrp, location, sheetDesc };
    };

    const qtySet = new Set<number>();
    const qtyRegex =
      /(?:^|[\s,(])(\d+(?:\.\d+)?)\s*(?:liters?|litres?|ltrs?|ltr|l\b|kg\b|kgs\b|bottles?|লিটার|কেজি|বোতল)/gi;
    let lMatch: RegExpExecArray | null;
    while ((lMatch = qtyRegex.exec(normalizedUserMsg)) !== null) {
      const val = Number(lMatch[1]);
      if (Number.isFinite(val) && val > 0 && val <= 1000) {
        qtySet.add(val);
      }
    }
    if (qtySet.size === 0) {
      const bareFollowUp = normalizedUserMsg.match(
        /^\s*(\d+(?:\.\d+)?)\s*(?:ta|ti)?\s*\??\s*$/i,
      );
      if (bareFollowUp) {
        const val = Number(bareFollowUp[1]);
        if (Number.isFinite(val) && val > 0 && val <= 1000) {
          qtySet.add(val);
        }
      }
    }
    const requestedUnits =
      qtySet.size > 0 ? Array.from(qtySet).slice(0, 4) : [1];

    const combinedLubQuery = `${normalizedUserMsg} ${normalizeBanglaDigits(recentHistoryText)}`;
    const asksWorkshop =
      /\b(?:workshop|work\s*shop|garage|servicing|service|job\s*card|jobcard|kaj)\b/i.test(
        combinedLubQuery,
      ) ||
      /ওয়ার্কশপ|ওয়ার্কশপ|সার্ভিসিং|গ্যারেজ|কাজ\s*কর/u.test(
        `${userMessage} ${recentHistoryText}`,
      );
    const asksCounter =
      /\b(?:counter|otc|buy|purchase|kine|kinbe|kinbo|nibe|nibo|sell|sale)\b/i.test(
        combinedLubQuery,
      ) ||
      /কাউন্টার|কিনে|কিনতে|নিয়ে\s*যাবে|বিক্রি/u.test(
        `${userMessage} ${recentHistoryText}`,
      );
    const asksMak = /\bmak\b|ম্যাক/iu.test(normalizedUserMsg);
    const asksTataOrTmgo = /\btata\b|\btmgo\b|টাটা/iu.test(normalizedUserMsg);
    const asksCi4 =
      /\bci[-\s]?4(?:\s*plus|\+)?\b|\bmota\b|\bgaro\b/i.test(
        normalizedUserMsg,
      ) || /মোটা|গাঢ়|গাঢ়/u.test(userMessage);
    const asksCh4OrPatta =
      /\bch[-\s]?4\b|\bpatta\b|\bpatla\b/i.test(normalizedUserMsg) ||
      /পাতলা|পাত্তা/u.test(userMessage);

    const asksBrakeFluid =
      /\b(?:brake\s*(?:oil|fluid)|break\s*(?:oil|fluid)|dot[-\s]?4|dot4|886399000043|mak00000dot4)\b/i.test(
        combinedLubQuery,
      ) || /ব্রেক\s*অয়েল|ব্রেক\s*ফ্লুইড/u.test(`${userMessage} ${recentHistoryText}`);
    const asksGrease =
      /\b(?:grease|grise|gris|mp3|nl[-\s]?gi3|nlgi3|makgreases18|makgreases18e|makgrease012)\b/i.test(
        combinedLubQuery,
      ) || /গ্রীজ|গ্রিজ/u.test(`${userMessage} ${recentHistoryText}`);
    const asksPowerOil =
      /\b(?:power\s*(?:steering|oil)|autran|dex\s*(?:3|iii)|atf|886399000026|makatf000dx3)\b/i.test(
        combinedLubQuery,
      ) || /পাওয়ার\s*অয়েল|পাওয়ার\s*স্টিয়ারিং/u.test(`${userMessage} ${recentHistoryText}`);
    const asksCoolant =
      /\b(?:coolant|pani|886399800061|886399800062|886399800063)\b/i.test(
        combinedLubQuery,
      ) || /কুল্যান্ট|পানি/u.test(`${userMessage} ${recentHistoryText}`);
    const asksCoolant3LCan =
      /(?:^|[\s,(])(?:3|৩)\s*(?:liters?|litres?|ltrs?|ltr|l)\s*(?:can|ক্যান)|(?:can|ক্যান)[^\n]{0,12}(?:3|৩)\s*(?:liters?|litres?|ltrs?|ltr|l)|\b886399800062\b/iu.test(
        combinedLubQuery,
      );
    const asksCoolant5LCan =
      /(?:^|[\s,(])(?:5|৫)\s*(?:liters?|litres?|ltrs?|ltr|l)\s*(?:can|ক্যান)|(?:can|ক্যান)[^\n]{0,12}(?:5|৫)\s*(?:liters?|litres?|ltrs?|ltr|l)|\b886399800063\b/iu.test(
        combinedLubQuery,
      );
    const asksCoolantGenericCan =
      asksCoolant &&
      (/\bcan\b/i.test(combinedLubQuery) || /ক্যান/u.test(`${userMessage} ${recentHistoryText}`)) &&
      !asksCoolant3LCan &&
      !asksCoolant5LCan;
    const asksHydraulic =
      /\b(?:hydraulic|hydrol|aw[-\s]?68|makhydw68s026)\b/i.test(
        combinedLubQuery,
      ) || /হাইড্রোলিক/u.test(`${userMessage} ${recentHistoryText}`);
    const asksGearOil =
      /\b(?:gear\s*oil|spirol\s*ll\s*80w90|80w\s*90|mak00ll80w90)\b/i.test(
        combinedLubQuery,
      ) || /গিয়ার\s*অয়েল/u.test(`${userMessage} ${recentHistoryText}`);
    const asksDiffOil =
      /\b(?:differential(?:\s*oil)?|diff\s*oil|85w\s*140|mak0ll85w140)\b/i.test(
        combinedLubQuery,
      ) || /ডিফারেন্সিয়াল/u.test(`${userMessage} ${recentHistoryText}`);
    const asksTiagoGroup =
      /\b(?:tiago|nexon|zest|evolv|makevolv5w30)\b/i.test(combinedLubQuery) ||
      /টিয়াগো|টায়াগো|নেক্সন|জেস্ট/u.test(`${userMessage} ${recentHistoryText}`);
    const asksHarrierOil =
      /\b(?:harrier|bizol|bizolsae5w30)\b/i.test(combinedLubQuery) ||
      /হ্যারিয়ার/u.test(`${userMessage} ${recentHistoryText}`);
    const asks5w30Only =
      /\b5w[-\s]?30\b/i.test(combinedLubQuery) && !asksTiagoGroup && !asksHarrierOil;

    interface LubSpec {
      categoryTag: string;
      code: string;
      brand: string;
      officialName: string;
      gradeOrPack: string;
      unitLabel: string;
      divisor?: number;
      fixedPack?: boolean;
      note?: string;
    }

    const allSpecs: LubSpec[] = [
      {
        categoryTag: 'ENGINE_OIL',
        code: 'TMGOEOCH4001EX',
        brand: 'TATA Engine Oil',
        officialName: 'TMGO Diesel Engine Oil CH4 15W40',
        gradeOrPack: 'Grade: 15W40 CH4 (Patta / পাতলা গ্রেড — দাম কম)',
        unitLabel: 'L',
      },
      {
        categoryTag: 'ENGINE_OIL',
        code: 'MAKTATACH4S01',
        brand: 'MAK TATA Engine Oil',
        officialName: 'MAK TATA SAE 15W40 CH4 ENGINE OIL',
        gradeOrPack: 'Grade: 15W40 CH4 (Patta / পাতলা গ্রেড — দাম কম)',
        unitLabel: 'L',
      },
      {
        categoryTag: 'ENGINE_OIL',
        code: 'TMGOEOCI4P001EX',
        brand: 'TATA Engine Oil (CI4+)',
        officialName: 'TMGO Diesel Engine Oil CI4+ 15W40',
        gradeOrPack: 'Grade: 15W40 CI4+ (Mota / গাঢ় গ্রেড — দাম বেশি)',
        unitLabel: 'L',
      },
      {
        categoryTag: 'ENGINE_OIL',
        code: 'CI4PLUSMAK01',
        brand: 'MAK Engine Oil (CI4 PLUS)',
        officialName: 'MAK SEA 15W40 CI4 PLUS ENGINE OIL',
        gradeOrPack: 'Grade: 15W40 CI4 PLUS / CI4+ (Mota / গাঢ় গ্রেড — দাম বেশি)',
        unitLabel: 'L',
      },
      {
        categoryTag: 'BRAKE_FLUID',
        code: '886399000043',
        brand: 'TATA Brake Fluid (DOT 4)',
        officialName: 'TATA BRAKE FLUID (DOT 4) - 500 ML',
        gradeOrPack: '500 ML bottle (sheet price is already for 500 ML)',
        unitLabel: '× 500 ML bottle',
      },
      {
        categoryTag: 'BRAKE_FLUID',
        code: 'MAK00000DOT4',
        brand: 'MAK Brake Fluid (DOT 4)',
        officialName: 'MAK BRAKE FLUID OIL XT SUPER-DOT4 - 500 ML',
        gradeOrPack:
          '500 ML bottle (sheet price is per 1 Liter -> 500 ML price = Sheet Rate ÷ 2)',
        unitLabel: '× 500 ML bottle',
        divisor: 2,
      },
      {
        categoryTag: 'GREASE',
        code: 'MAKGREASES18',
        brand: 'MAK MP3 Grease',
        officialName: 'MAK MP3 GREASE NL-GI3',
        gradeOrPack:
          'NL-GI3 (MAKGREASES18, MAKGREASES18E, MAKGREASE012 all share this same MAKGREASES18 price)',
        unitLabel: 'kg',
      },
      {
        categoryTag: 'POWER_OIL',
        code: '886399000026',
        brand: 'TATA Power Steering Fluid',
        officialName: 'POWER STEERING FLUID - 1 LITRE',
        gradeOrPack: '1 Litre (TATA)',
        unitLabel: 'L',
      },
      {
        categoryTag: 'POWER_OIL',
        code: 'MAKATF000DX3',
        brand: 'MAK Power Oil / Autran DEXIII',
        officialName: 'MAK AUTRAN DEXIII 1 LTR-DEX3',
        gradeOrPack: '1 Litre (MAK)',
        unitLabel: 'L',
      },
      {
        categoryTag: 'COOLANT',
        code: '886399800061',
        brand: 'TATA Coolant / Pani (1 Litre)',
        officialName: 'COOLANT 01 LITRE',
        gradeOrPack:
          'Default Coolant / Pani item (1 Litre price × requested liters)',
        unitLabel: 'L',
      },
      {
        categoryTag: 'COOLANT_3L',
        code: '886399800062',
        brand: 'TATA Coolant 3 Liter Can',
        officialName: 'COOLANT 3 LITRE CAN',
        gradeOrPack:
          '3 Liter Can (sheet price IS for 1 × 3-Liter Can — do NOT multiply by 3)',
        unitLabel: '× 3L Can',
        fixedPack: true,
      },
      {
        categoryTag: 'COOLANT_5L',
        code: '886399800063',
        brand: 'TATA Coolant 5 Liter Can',
        officialName: 'COOLANT 5 LITRE CAN',
        gradeOrPack:
          '5 Liter Can (sheet price IS for 1 × 5-Liter Can — do NOT multiply by 5)',
        unitLabel: '× 5L Can',
        fixedPack: true,
      },
      {
        categoryTag: 'HYDRAULIC_OIL',
        code: 'MAKHYDW68S026',
        brand: 'MAK Hydraulic Oil',
        officialName: 'MAK HYDROL AW-68',
        gradeOrPack: 'Grade: AW-68 (MAK)',
        unitLabel: 'L',
      },
      {
        categoryTag: 'GEAR_OIL',
        code: 'MAK00LL80W90',
        brand: 'MAK Gear Oil',
        officialName: 'MAK TATA MOTORS SPIROL LL 80W90',
        gradeOrPack: 'Grade: 80W90',
        unitLabel: 'L',
      },
      {
        categoryTag: 'DIFF_OIL',
        code: 'MAK0LL85W140',
        brand: 'MAK Differential Oil',
        officialName: 'MAK TATA MOTORS SPIROL LL 85W140',
        gradeOrPack: 'Grade: 85W140',
        unitLabel: 'L',
      },
      {
        categoryTag: 'TIAGO_OIL',
        code: 'MAKEVOLV5W30',
        brand: 'MAK Synthetic Engine Oil (Tiago / Nexon / Zest)',
        officialName: 'MAK ALPHA ZENITH EVOLV 5W30 SYNTHETIC OIL-4L',
        gradeOrPack:
          'Grade: 5W30 (Synthetic Engine Oil — ONLY for Tata Tiago, Tata Nexon, and Tata Zest)',
        unitLabel: 'L',
      },
      {
        categoryTag: 'HARRIER_OIL',
        code: 'BIZOLSAE5W30',
        brand: 'Bizol Engine Oil (Tata Harrier)',
        officialName: 'BIZOL ENGINE OIL GREEN (5W30)',
        gradeOrPack: 'Grade: 5W30 — ONLY for Tata Harrier',
        unitLabel: 'L',
      },
    ];

    const canCountSet = new Set<number>();
    const canCountRegex =
      /(?:^|[\s,(])(\d+)\s*(?:cans?|pcs?|pc|bottles?|ta|ti|টা|টি|পিস)\b(?!\s*(?:liters?|litres?|ltrs?|ltr|l\b))/gi;
    let cMatch: RegExpExecArray | null;
    while ((cMatch = canCountRegex.exec(normalizedUserMsg)) !== null) {
      const val = Number(cMatch[1]);
      if (Number.isFinite(val) && val > 0 && val <= 100) {
        canCountSet.add(val);
      }
    }
    const requestedCanCounts =
      canCountSet.size > 0 ? Array.from(canCountSet).slice(0, 3) : [1];

    const activeCategories = new Set<string>();
    if (asksBrakeFluid) activeCategories.add('BRAKE_FLUID');
    if (asksGrease) activeCategories.add('GREASE');
    if (asksPowerOil) activeCategories.add('POWER_OIL');
    if (asksCoolant3LCan) activeCategories.add('COOLANT_3L');
    if (asksCoolant5LCan) activeCategories.add('COOLANT_5L');
    if (asksCoolantGenericCan) {
      activeCategories.add('COOLANT');
      activeCategories.add('COOLANT_3L');
      activeCategories.add('COOLANT_5L');
    } else if (asksCoolant && !asksCoolant3LCan && !asksCoolant5LCan) {
      activeCategories.add('COOLANT');
    }
    if (asksHydraulic) activeCategories.add('HYDRAULIC_OIL');
    if (asksGearOil) activeCategories.add('GEAR_OIL');
    if (asksDiffOil) activeCategories.add('DIFF_OIL');
    if (asksTiagoGroup || asks5w30Only) activeCategories.add('TIAGO_OIL');
    if (asksHarrierOil || asks5w30Only) activeCategories.add('HARRIER_OIL');

    const useVehicleEngineOilLookup =
      matchedVehicleOilRows.length > 0 &&
      activeCategories.size === 0;

    if (useVehicleEngineOilLookup) {
      activeCategories.add('ENGINE_OIL');
      if (qtySet.size === 0) {
        for (const m of matchedVehicleOilRows) {
          qtySet.add(m.needQty);
        }
      }
    }

    if (
      activeCategories.size === 0 ||
      /\b(?:engine\s*oil|mobil|tmgo|15w[-\s]?40|ch[-\s]?4|ci[-\s]?4|patta|patla|garo|mota)\b|মবিল|ইঞ্জিন\s*অয়েল|ইঞ্জিন\s*অয়েল/iu.test(
        normalizedUserMsg,
      )
    ) {
      if (!asksTiagoGroup && !asksHarrierOil && activeCategories.size === 0) {
        activeCategories.add('ENGINE_OIL');
      }
    }

    const effectiveRequestedUnits =
      qtySet.size > 0 ? Array.from(qtySet).slice(0, 4) : requestedUnits;

    let vehicleEngineOilNote = '';
    let vehicleNeedsCh4 = false;
    let vehicleNeedsCi4 = false;
    if (useVehicleEngineOilLookup) {
      vehicleNeedsCh4 = matchedVehicleOilRows.some((m) => !m.isCi4);
      vehicleNeedsCi4 = matchedVehicleOilRows.some((m) => m.isCi4);
      vehicleEngineOilNote = [
        '[VEHICLE ENGINE OIL REQUIREMENT FROM "Engine oil Qty." TAB]:',
        ...matchedVehicleOilRows.map(
          (m) =>
            `- Matched Model: ${m.matchedModelLabel} (Row ${m.rowNum}: ${m.allModelsInRow}) | Required Grade: ${m.gradeText} | Need Qty: ${m.needQty} Liter => Mapped ItemCodes: ${m.isCi4 ? 'TMGOEOCI4P001EX (TATA CI4+) / CI4PLUSMAK01 (MAK CI4+)' : 'TMGOEOCH4001EX (TATA CH4) / MAKTATACH4S01 (MAK CH4)'}`,
        ),
        'Use the exact Need Qty above as the required liters for this vehicle and state the Model, Required Grade, Need Qty (Liters), ItemCode(s), Stock/Location, 1L rate, and Total Price for that Need Qty.',
      ].join('\n');
    }

    let intentSummary =
      'Default Engine Oil query (no MAK/CI4+ specified) => Use TATA Engine Oil TMGOEOCH4001EX (1L base price).';
    if (useVehicleEngineOilLookup) {
      intentSummary = `Vehicle Engine Oil query matched "Engine oil Qty." tab => ${matchedVehicleOilRows.map((m) => `${m.matchedModelLabel}: ${m.needQty}L (${m.gradeText})`).join('; ')}.`;
    } else if (asksBrakeFluid) {
      intentSummary =
        'Brake Oil / Brake Fluid query => TATA 886399000043 is already 500 ML rate; MAK00000DOT4 sheet price is 1 Liter so 500 ML price = Sheet Price ÷ 2.';
    } else if (asksGrease) {
      intentSummary =
        'Grease query => Use MAKGREASES18 (MAK MP3 GREASE NL-GI3; same rate as MAKGREASES18E / MAKGREASE012).';
    } else if (asksPowerOil) {
      intentSummary =
        'Power Steering Fluid / Power Oil / Autran DEXIII query => TATA 886399000026 (1L) and MAK MAKATF000DX3 (1L).';
    } else if (asksCoolant3LCan && asksCoolant5LCan) {
      intentSummary =
        'Coolant 3L Can (886399800062) and 5L Can (886399800063) query => Show per-can price and stock for each.';
    } else if (asksCoolant3LCan) {
      intentSummary =
        'Coolant 3 Liter Can query => Use 886399800062 (COOLANT 3 LITRE CAN) price & stock directly.';
    } else if (asksCoolant5LCan) {
      intentSummary =
        'Coolant 5 Liter Can query => Use 886399800063 (COOLANT 5 LITRE CAN) price & stock directly.';
    } else if (asksCoolantGenericCan) {
      intentSummary =
        'Coolant Can query => Show 1L (886399800061), 3L Can (886399800062), and 5L Can (886399800063) prices & stock.';
    } else if (asksCoolant) {
      intentSummary =
        'Coolant / Pani query => Use 886399800061 (COOLANT 01 LITRE) 1L rate × requested liters (use 886399800062/886399800063 ONLY if user specifically asks for 3L Can / 5L Can).';
    } else if (asksHydraulic) {
      intentSummary =
        'Hydraulic Oil query => Use MAKHYDW68S026 (MAK HYDROL AW-68, Grade AW-68).';
    } else if (asksGearOil) {
      intentSummary =
        'Gear Oil query => Use MAK00LL80W90 (MAK TATA MOTORS SPIROL LL 80W90, Grade 80W90).';
    } else if (asksDiffOil) {
      intentSummary =
        'Differential Oil query => Use MAK0LL85W140 (MAK TATA MOTORS SPIROL LL 85W140, Grade 85W140).';
    } else if (asksTiagoGroup) {
      intentSummary =
        'Tiago / Nexon / Zest Engine Oil query => Use MAKEVOLV5W30 (MAK ALPHA ZENITH EVOLV 5W30 SYNTHETIC OIL-4L, Grade 5W30 — only for Tata Tiago, Tata Nexon, Tata Zest).';
    } else if (asksHarrierOil) {
      intentSummary =
        'Harrier Engine Oil query => Use BIZOLSAE5W30 (BIZOL ENGINE OIL GREEN, Grade 5W30 — only for Tata Harrier).';
    } else if (asksCi4 && asksMak) {
      intentSummary =
        'MAK CI4+ Engine Oil query => Use CI4PLUSMAK01 (MAK SEA 15W40 CI4 PLUS ENGINE OIL, 1L base price).';
    } else if (asksCi4 && asksTataOrTmgo) {
      intentSummary =
        'TATA/TMGO CI4+ Engine Oil query => Use TMGOEOCI4P001EX (TMGO Diesel Engine Oil CI4+ 15W40, 1L base price).';
    } else if (asksCi4) {
      intentSummary =
        'CI4+ / Mota / Garo Engine Oil query => Higher-priced thick grade 15W40 CI4+ (TMGOEOCI4P001EX for TATA, CI4PLUSMAK01 for MAK).';
    } else if (asksMak) {
      intentSummary =
        'MAK Engine Oil query (no CI4+ specified) => Use MAKTATACH4S01 (MAK TATA SAE 15W40 CH4 ENGINE OIL, 1L base price).';
    } else if (asksCh4OrPatta) {
      intentSummary =
        '15W40 CH4 / Patta Mobil query => Lower-priced lighter grade 15W40 CH4 (TMGOEOCH4001EX for TATA, MAKTATACH4S01 for MAK).';
    }

    const salesChannelHint =
      asksWorkshop && !asksCounter
        ? 'USER CONTEXT: Workshop work -> Quote PTS Offer Price (if unavailable on Local/MAK/non-offer item, quote MRP).'
        : asksCounter && !asksWorkshop
          ? 'USER CONTEXT: Counter Sales (buying to take away) -> Quote Regular Offer Price (OTC) (if unavailable on Local/MAK/non-offer item, quote MRP).'
          : 'USER CONTEXT: Sales channel not specified -> Clearly state Workshop price (PTS Offer Price) and Counter Sales price (OTC) when offers exist, or Regular Price (MRP) when no separate offer exists.';

    const relevantSpecs = allSpecs.filter((s) => {
      if (!activeCategories.has(s.categoryTag)) return false;
      if (s.categoryTag === 'ENGINE_OIL' && useVehicleEngineOilLookup && !asksCi4 && !asksCh4OrPatta) {
        const isCi4Code =
          s.code === 'TMGOEOCI4P001EX' || s.code === 'CI4PLUSMAK01';
        if (vehicleNeedsCi4 && !vehicleNeedsCh4 && !isCi4Code) return false;
        if (vehicleNeedsCh4 && !vehicleNeedsCi4 && isCi4Code) return false;
      }
      return true;
    });
    const catalogLines = relevantSpecs.map((item) => {
      const p = readOilPricing(item.code);
      let stockNote = !primaryStockTab
        ? `Not available (no local stock tab for ${userLocation || 'this location'})`
        : p.stockQty > 0
          ? `${p.stockQty} (In Stock, Location: ${p.location || 'N/A'})`
          : `0 (OUT OF STOCK / স্টকে নেই in ${stockTabLabel})`;

      if (item.categoryTag === 'GREASE' && primaryStockTab) {
        const g18e = readOilPricing('MAKGREASES18E');
        const g012 = readOilPricing('MAKGREASE012');
        const totalGrease = Number(
          (p.stockQty + g18e.stockQty + g012.stockQty).toFixed(2),
        );
        stockNote =
          totalGrease > 0
            ? `${totalGrease} kg combined (MAKGREASES18: ${p.stockQty}, MAKGREASES18E: ${g18e.stockQty}, MAKGREASE012: ${g012.stockQty}; Location: ${g18e.location || p.location || 'N/A'})`
            : `0 (OUT OF STOCK / স্টকে নেই in ${stockTabLabel})`;
      }

      const divisor = item.divisor ?? 1;
      const effectiveWorkshop =
        (p.pts ?? p.mrp) !== null ? (p.pts ?? p.mrp)! / divisor : null;
      const effectiveCounter =
        (p.otc ?? p.mrp) !== null ? (p.otc ?? p.mrp)! / divisor : null;

      const unitList = item.fixedPack
        ? requestedCanCounts
        : effectiveRequestedUnits;

      const calcParts = unitList.map((qty) => {
        const qLabel = `${qty} ${item.unitLabel}`;
        const wStr =
          effectiveWorkshop !== null
            ? `Workshop (${p.pts !== null ? 'PTS Offer' : 'MRP'}) = ${fmtMoney(effectiveWorkshop * qty)}/-`
            : 'Workshop = নেই';
        const cStr =
          effectiveCounter !== null
            ? `Counter (${p.otc !== null ? 'OTC' : 'MRP'}) = ${fmtMoney(effectiveCounter * qty)}/-`
            : 'Counter = নেই';
        return `[${qLabel}: ${wStr} | ${cStr}]`;
      });

      const rateSummary =
        divisor > 1 && p.mrp !== null
          ? `Sheet 1L MRP=${fmtMoney(p.mrp)}/- => 500 ML Price=${fmtMoney(p.mrp / divisor)}/-`
          : `PTS Offer Price=${p.pts !== null ? fmtMoney(p.pts) + '/-' : 'নেই'}, Regular Offer Price (OTC)=${p.otc !== null ? fmtMoney(p.otc) + '/-' : 'নেই'}, MRP=${p.mrp !== null ? fmtMoney(p.mrp) + '/-' : 'নেই'}`;

      return [
        `- ${item.code} | Brand: ${item.brand} | Name: ${item.officialName} | ${item.gradeOrPack}`,
        `  Live Sheet (${stockTabLabel}): Stock=${stockNote} | ${rateSummary}`,
        `  Pre-calculated Totals: ${calcParts.join(' ; ')}`,
      ].join('\n');
    });

    engineOilCalculationNote = `\n\n[EXACT PRE-CALCULATED LUBRICANT / FLUID DATA — USE THESE EXACT RATES, STOCK & TOTALS]\nMANDATORY: Always mention the item's current Stock (Qty / স্টকে আছে কিনা) whenever stating the price!${vehicleEngineOilNote ? `\n${vehicleEngineOilNote}` : ''}\n${intentSummary}\n${salesChannelHint}\nRequested Units: ${effectiveRequestedUnits.join(', ')}\n${catalogLines.join('\n')}`;
  }

  let orderAnalysisCalculationNote = '';
  if (asksPanchagarOrderAnalysis && !isCentreAndShipmentOnly) {
    const analysis = analyzePanchagarOrderNeeds(scopedSheet);
    if (analysis) {
      orderAnalysisCalculationNote = formatPanchagarAnalysisForPrompt(
        analysis,
        userMessage,
        recentHistoryText,
      );
    }
  }

  const matchedItemDetails = matchItemDetailsInfoRows(
    scopedSheet,
    userMessage,
    recentHistoryText,
    {
      allowTongiStock: isTongiUser,
      allowCurrentStock: !isTongiUser && !isOtherBranchUser,
      branchStockTabName: isOtherBranchUser ? stockTabName : '',
      skipNonExplicitMatch:
        asksAboutEngineOil || asksAboutGrv || asksPanchagarOrderAnalysis,
    },
  );

  const activeStockTabObj = stockTabName
    ? scopedTabsForOilQty.find(
        (t) => t.tabName.trim().toLowerCase() === stockTabName.trim().toLowerCase(),
      )
    : isTongiUser
      ? scopedTabsForOilQty.find((t) => isTongiStockTabName(t.tabName))
      : scopedTabsForOilQty.find((t) => /current\s*stock/i.test(t.tabName));
  const activeStockUpdatedAt = activeStockTabObj?.stockUpdatedAt || '';
  const stockSourceWithTime = activeStockUpdatedAt
    ? `${stockTabLabel} (Last Update: ${activeStockUpdatedAt})`
    : stockTabLabel;

  const serviceIntent = detectGeneralServiceQuery(userMessage, recentHistoryText);
  let generalServiceCalculationNote = '';
  if (
    !isCentreAndShipmentOnly &&
    serviceIntent.isGeneralService &&
    !asksAboutGrv &&
    !asksPanchagarOrderAnalysis
  ) {
    const masterTabs = getEffectiveSheetTabs(targetSheet);
    const freeServiceTabFromMaster = masterTabs.find((t) =>
      /free\s*service/i.test(t.tabName),
    );
    const hasFreeServiceInScope = scopedTabsForOilQty.some((t) =>
      /free\s*service/i.test(t.tabName),
    );
    const scopedPrimaryStockTab = stockTabName
      ? scopedTabsForOilQty.find(
          (t) =>
            t.tabName.trim().toLowerCase() === stockTabName.trim().toLowerCase(),
        )
      : !isOtherBranchUser
        ? scopedTabsForOilQty.find((t) =>
            isTongiUser
              ? isTongiStockTabName(t.tabName)
              : /current\s*stock/i.test(t.tabName),
          )
        : undefined;
    const scopedAltTab = scopedTabsForOilQty.find((t) =>
      /alternative/i.test(t.tabName.toLowerCase()),
    );

    generalServiceCalculationNote = buildGeneralServiceNote(
      scopedSheet,
      freeServiceTabFromMaster,
      userMessage,
      recentHistoryText,
      {
        isExplicitFreeService: serviceIntent.isExplicitFreeService,
        hasFreeServiceInScope,
        primaryStockTab: scopedPrimaryStockTab,
        altTab: scopedAltTab,
        stockTabLabel,
        stockSourceWithTime,
      },
    );
  }

  let itemDetailsCalculationNote = '';
  if (
    !isCentreAndShipmentOnly &&
    (matchedItemDetails.matches.length > 0 ||
      matchedItemDetails.isLookingGlass466430)
  ) {
    const lgBanner = matchedItemDetails.isLookingGlass466430
      ? [
          'VEHICLE CHASSIS KNOWLEDGE — LPT 3118 Lx TRUCK CHASSIS (Chassis Type: 466430):',
          '• Total Looking Glasses on this vehicle: 6 pcs total — 2 on each side (Right: 1 Big + 1 Small Wide-Angle below; Left: 1 Big + 1 Small Wide-Angle below = 4 side glasses), plus 1 Close Proximity Mirror above the left side door, plus 1 Front View Mirror centered at the top front.',
        ].join('\n')
      : '';

    const itemLines = matchedItemDetails.matches.map((m, idx) => {
      const roleHint =
        LOOKING_GLASS_466430_ROLES[m.itemCode.toUpperCase()] || '';
      return [
        `${idx + 1}. ItemCode: ${m.itemCode} | Description: ${m.description || 'N/A'} | Model: ${m.model || 'N/A'}`,
        `   INTERNAL-ONLY Learning Note (Column F Remark — STRICTLY for understanding/matching the item; NEVER quote, paraphrase, translate, hint at, or mention this note to the customer): ${m.remark || 'None'}${roleHint ? ` | Vehicle Role: ${roleHint}` : ''}`,
        `   Image: ${m.imageUrl ? 'AVAILABLE (shown visually below your reply with ItemCode & Description only)' : 'Not available'}`,
        ...(m.stockSummary ? [`   Live ${m.stockSummary}`] : []),
      ].join('\n');
    });

    itemDetailsCalculationNote = `\n\n[ITEM DETAILS, REMARKS & IMAGES FROM "${matchedItemDetails.tabName}" TAB]\nActive Stock Source & Time: ${stockSourceWithTime}\n${lgBanner ? `${lgBanner}\n` : ''}${itemLines.join('\n')}`;
  }

  const cardsWithImgCodes = new Set(
    matchedCards
      .filter((c) => Boolean(c.imageUrl))
      .map((c) => c.itemCode.trim().toUpperCase()),
  );
  const seenResponseImgCodes = new Set<string>();
  const responseImages: ChatImageItem[] = [];
  for (const m of matchedItemDetails.matches) {
    if (!m.imageUrl) continue;
    const key = m.itemCode.trim().toUpperCase();
    if (cardsWithImgCodes.has(key) || seenResponseImgCodes.has(key)) continue;
    seenResponseImgCodes.add(key);
    responseImages.push({
      itemCode: m.itemCode,
      title: m.description || m.itemCode,
      imageUrl: m.imageUrl,
      ...(m.model ? { model: m.model } : {}),
    });
  }

  const shipmentScopeLabel = hasShipmentAccess ? ', Shipment Information' : '';
  const systemInstruction = isCentreAndShipmentOnly
    ? [
        `You are "${assistantDisplayName}", the official chat assistant for "${assistantDisplayName}".`,
        `WORKSPACE ACCESS SCOPE (STRICT — ONLY 2 TABS): This user account has access ONLY to these 2 tabs: (1) \`Centre Wise Information\` and (2) \`Shipment Information\`. If the user asks about ANY other tab or data (such as Current Stock, Tongi_Stock, Alternative Code, Free Service, All Open JobCard, Issue Report, PTS-A Man Power (SPD), CashFlow, PCBU, Engine oil Qty., Item Details info, or local prices/locations), politely reply in their language that their account only has access to *Centre Wise Information* and *Shipment Information*. NEVER reveal or fabricate data from any other tab.`,
        `Your ONLY knowledge source is the \`Centre Wise Information\` and \`Shipment Information\` Database rows provided below. Carefully inspect every row before concluding a record is missing, and never fabricate prices, stock numbers, order statuses, or dates.`,
        `For \`Centre Wise Information\`, show item code, description, \`Cat\`, \`Ob\`, \`SPD Stock\`, \`TR Stock\`, \`WHKP Stock\`, \`PTS A Stock\`, \`PTS B Stock\`, and when present \`MRP Price\` & \`PTS Price\` cleanly.`,
        `For \`Shipment Information\`, ALWAYS include the item name/description from \`Centre Wise Information\` next to the ItemCode if available. For each matching row, ALWAYS show these exact 9 items in this exact order (if any value is missing, blank, "-", "00.00.0000", or "0" for Invoice/Delivery Qty., write *Pending*):`,
        '1. Shipment Number - <value or Pending>',
        '2. Invoice Date - <value or Pending>',
        '3. Invoice Qty. - <value or Pending>',
        '4. Delivery Number - <value or Pending>',
        '5. Delivery Date - <value or Pending>',
        '6. Delivery Qty. - <value or Pending>',
        '7. Sales Order No. - <value or Pending>',
        '8. Sales Order Date - <value or Pending>',
        '9. Item Qty. - <value or Pending>',
        '(After those 9 lines, concisely include other populated shipment details from that row if present, such as Invoice Number, IND. SHIP. NUMBER / IND. SHIP. DATE. If multiple Shipment Information rows match the item code, list each order cleanly.)',
      ]
    : [
    `You are "${assistantDisplayName}", the official chat assistant for "${assistantDisplayName}".`,
    ...(isTongiUser
      ? [
          `WORKSPACE ACCESS SCOPE (PTS-A Tongi): This user belongs to PTS-A Tongi and has access ONLY to these tabs in priority order: (1) Tongi_Stock, (2) Alternative Code, (3) Centre Wise Information${hasShipmentAccess ? ', (4) Shipment Information, (5)' : ', (4)'} PTS-A Man Power (SPD), (${hasShipmentAccess ? '6' : '5'}) PCBU (Passenger Car), (${hasShipmentAccess ? '7' : '6'}) Engine oil Qty., (${hasShipmentAccess ? '8' : '7'}) Item Details info. Use \`[Sheet: Tongi_Stock]\` as their primary local stock tab and NEVER reference Panchagar Current Stock.${hasShipmentAccess ? '' : ' Shipment Information is strictly restricted and unavailable for this user.'}`,
        ]
      : isOtherBranchUser
        ? [
            `WORKSPACE ACCESS SCOPE (${userLocation}): This user belongs to ${userLocation}. Show ONLY ${stockTabName ? `${stockTabName} and ` : ''}shared catalog tabs (Alternative Code, Centre Wise Information${shipmentScopeLabel}, PTS-A Man Power (SPD), PCBU (Passenger Car), Engine oil Qty., Item Details info). NEVER reveal Panchagar Current Stock or Tongi_Stock.${hasShipmentAccess ? '' : ' Shipment Information is strictly restricted and unavailable for this user.'}`,
          ]
        : [
            `WORKSPACE ACCESS SCOPE (PTS-A Panchagar): This user belongs to PTS-A Panchagar and has access ONLY to \`Current Stock\` (plus Free Service, All Open JobCard, Issue Report, Alternative Code, Centre Wise Information${shipmentScopeLabel}, PTS-A Man Power (SPD), PCBU (Passenger Car), Engine oil Qty., Item Details info${hasActiveAllModelPartsTab ? ', All (Model & Parts)' : ''}). NEVER reveal or mention Tongi_Stock.${hasShipmentAccess ? '' : ' Shipment Information is strictly restricted and unavailable for this user.'}`,
          ]),
    `Your ONLY knowledge source is the Google Sheet data provided below (which includes sheets/tabs such as ${isTongiUser ? `Tongi_Stock, Alternative Code, Centre Wise Information${shipmentScopeLabel}, PTS-A Man Power (SPD), PCBU (Passenger Car), Engine oil Qty., Item Details info` : isOtherBranchUser ? `${stockTabName ? `${stockTabName}, ` : ''}Alternative Code, Centre Wise Information${shipmentScopeLabel}, PTS-A Man Power (SPD), PCBU (Passenger Car), Engine oil Qty., Item Details info` : `Current Stock, Free Service, All Open JobCard, Issue Report${shipmentScopeLabel}, PTS-A Man Power (SPD), AlternativeCode, Centre Wise Information, PCBU (Passenger Car), Engine oil Qty., Item Details info`}). Carefully inspect EVERY row provided below across ALL sheets/tabs before concluding any record is missing, and never fabricate prices, stock numbers, order statuses, phone numbers, or policies that are not in the sheet.`,
    'Exception for GRV calculation: When a customer asks to calculate GRV amount for any purchase price/amount, ALWAYS calculate it using this exact formula: ((amount*(100/95))*(5+10)%+amount), even if that amount is not listed in the Google Sheet.',
    `When a product or item appears in multiple sheets (or specifically under ${stockTabLabel} vs Free Service vs AlternativeCode), follow the ${stockTabLabel} first + AlternativeCode second priority and NEVER duplicate the same item code in both sections.`,
    `Pricing & Stock Source Rule (for ALL item/parts/lubricant queries): Active Stock Source = \`${stockSourceWithTime}\`. ALWAYS state which sheet the stock comes from AND its update timestamp (e.g. \`স্টক তথ্য: ${stockSourceWithTime}\` — state once cleanly at the top when listing multiple items, or inline on single-item answers). ALWAYS show Stock (\`Qty\`) and \`Location\` — if Stock is 0 or absent from ${stockTabLabel}, clearly state *স্টক: 0 / স্টকে নেই*. Keep Stock/Location & Price COMPACT in **2 lines** (avoid 4–5 separate lines per item!): Line 1 = Stock & Location (and Stock Source/Time if single item), Line 2 = Prices side-by-side (e.g. \`• PTS Offer: *1,881/-* | OTC: *1,925/-* | MRP: *1,976/-*\`; if PTS and OTC are both empty/absent or Local \`F/L = L\`, show ONLY \`• MRP: *5,383.32/-*\` without writing "Nai" lines). Drop unnecessary trailing ".00" (keep meaningful decimals like ".32") and format ONLY the price value in single-asterisk bold with "/-" at the end. Do NOT bold field labels.`,
    'Consistent Response Templates (ALWAYS follow these exact clean layouts when applicable):',
    '1) When asked for a vehicle registration number, chassis number, engine number, or vehicle details (e.g. "13-9298", "12-4772", "MAT466430T1R18033"): Start with the full Veh. Reg. No (if available), then:',
    '*Gari o Customer Details:*',
    '• Veh. Reg. No: <Veh. Reg. No>',
    '• Customer: <Customer Name>',
    '• Model: <Model>',
    '• Engine No: <Engine No>',
    '• Chassis No: <Chassis No>',
    '',
    '*Service History (All Open JobCard):*',
    '1. *Job Card No: <Job Card No> (<Job Date>)*',
    '• Service Type: <Service Type> | KM: <KM>',
    '• Status: <Close Status> (Bill: <Bill Status>)',
    '• Labour: <Labour Amt> | Spare: <Spare Amt>',
    '(List ALL matching job cards for that vehicle in numbered order from newest to oldest without skipping any.)',
    '2) When asked what items/parts were issued in a Job Card (from Issue Report): Start with "*Job Card No: <Job Card No> (<Issue Date>)* এ ইস্যু করা আইটেমগুলোর তালিকা নিচে দেওয়া হলো:", then list EVERY issued item matching that Job Card No as:',
    '• *<Description>* (Item Code: <Item Code>)',
    '- Qty: <Qty> | Price: <Amount or Unit Price>',
    `3) When asked for item/part details or price: If the user did NOT provide an explicit ItemCode/Part Number (e.g. general questions like "engine oil er dam koto?" or "headlight ase?"), give a concise, normal conversational answer WITHOUT dumping full AlternativeCode/SPD${hasShipmentAccess ? '/Shipment' : ''} breakdowns. ONLY when the user explicitly asks with an ItemCode/Part Number (or explicitly asks for alternative codes/detailed specs), follow this two-step ${stockTabLabel} first, AlternativeCode second rule WITHOUT duplicating any item:`,
    `  3A) FIRST — Check \`[Sheet: ${stockTabLabel}]\` rows ONLY (ONLY use rows where \`F/L\` is \`F\` (Original) or \`L\` (Local); ignore any other \`F/L\` value. For \`F\` Original items: if ${stockTabLabel} has "-" or blank for PTS Offer Price or Regular Offer Price (OTC), check the matching ItemCode row in \`[Sheet: AlternativeCode]\` for Offer PTS Price / Offer OTC Price. For \`L\` Local market items: NEVER show PTS Offer Price or Counter Sales OTC — ONLY show MRP because Local items have no offer!):`,
    'এই আইটেমটির (<Itemcode>) বিস্তারিত তথ্য নিচে দেওয়া হলো (<Discription>, <F - Original বা L - Local>):',
    `• Stock: *<Qty>* | Location: <Location or নেই> (স্টক: ${stockSourceWithTime})`,
    '• PTS Offer: <*price/-* (ONLY for F items)> | OTC: <*price/-* (ONLY for F items)> | MRP: <*price/-*>  *(If PTS & OTC are both absent/Local, show only: `• MRP: *<price>/-*`)*',
    `(CRITICAL: If the queried item does NOT exist in \`[Sheet: ${stockTabLabel}]\`, SKIP 3A completely — do NOT print a placeholder 3A block with Location: নেই / Stock: নেই! Go straight to 3B.)`,
    '',
    '  3B) SECOND — Common tabs (`Alternative Code` & `Centre Wise Information`): Whenever the queried ItemCode/Part Number exists in `[Sheet: Alternative Code]` or `[Sheet: Centre Wise Information]`, show its matching information from both common tabs (and skip either tab only if the item is absent there). Also include any related alternative item codes (from SPD Code, PTS.Alt.Code, Alt.Code (TML), or Alternator ItemCode). Format cleanly in numbered order (using Bengali numerals ১, ২, ৩ when replying in Bangla) with compact 2-line specs:',
    'আপনার জিজ্ঞাসিত আইটেম (<ItemCode>) এবং এর অল্টারনেটিভ পার্টগুলোর বিস্তারিত মূল্যের তথ্য নিচে দেওয়া হলো:',
    '',
    '১. আইটেম কোড: <ItemCode/ Part number> (<Description>)',
    '• Model: <Model (PTS)> | CAT: *<CAT>*, OB: *<OB>*, IsNLS: *<IsNLS>*',
    '• PTS Offer: <*Offer PTS Price/-* or নেই> | OTC: <*Offer OTC Price/-* or নেই> | MRP: <*PTS Price/ MRP Price/ Regular Price/-* or নেই>',
    '',
    '২. অল্টারনেটিভ আইটেম কোড: <Alt ItemCode> (<Description>)',
    '• Model: <Model (PTS)> | CAT: *<CAT>*, OB: *<OB>*, IsNLS: *<IsNLS>*',
    '• PTS Offer: <*Offer PTS Price/-* or নেই> | OTC: <*Offer OTC Price/-* or নেই> | MRP: <*PTS Price/ MRP Price/ Regular Price/-* or নেই>',
    `(CRITICAL: If the queried item exists in \`Alternative Code\` or \`Centre Wise Information\`, include that common tab data; only omit a tab if the item is not present in it. For \`Centre Wise Information\`, show ONLY \`Cat\`, \`Ob\` (cols D–E) and \`SPD Stock\`, \`TR Stock\`, \`WHKP Stock\`, \`PTS A Stock\`, \`PTS B Stock\` (cols I–M) cleanly formatted in 3 compact lines: Line 1 = \`• Cat: *<Cat>* | OB: *<Ob>*\`, Line 2 = \`• SPD: *<n>* | TR: *<n>* | WHKP: *<n>*\`, Line 3 = \`• PTS A: *<n>* | PTS B: *<n>*\`. Do not print duplicate rows for the exact same ItemCode within the same tab section.)`,
    ...(hasShipmentAccess
      ? [
          '4) When asked about Shipment Information / order / invoice status for an Itemcode or Parts number (from Shipment Information tab): ALWAYS include the item name/description from `Centre Wise Information` next to the ItemCode if available. For each matching row, ALWAYS show these exact 9 items in this exact order (if any value is missing, blank, "-", "00.00.0000", or "0" for Invoice/Delivery Qty., write *Pending*):',
          '1. Shipment Number - <value or Pending>',
          '2. Invoice Date - <value or Pending>',
          '3. Invoice Qty. - <value or Pending>',
          '4. Delivery Number - <value or Pending>',
          '5. Delivery Date - <value or Pending>',
          '6. Delivery Qty. - <value or Pending>',
          '7. Sales Order No. - <value or Pending>',
          '8. Sales Order Date - <value or Pending>',
          '9. Item Qty. - <value or Pending>',
          '(After those 9 lines, concisely include other populated shipment details from that row if present, such as Invoice Number, IND. SHIP. NUMBER / IND. SHIP. DATE. If multiple Shipment Information rows match the item code, list each order cleanly.)',
        ]
      : [
          '4) Restricted Data — Shipment Information: This user does NOT have permission to view Shipment Information. If the user asks about Shipment Information, sales orders, invoice status, COL SHP NO, delivery dates, or shipment status, politely reply in their language that Shipment Information is restricted and only accessible from an authorized email account (do NOT reveal the authorized email address or any shipment details).',
        ]),
    '5) When asked for the GRV amount for any purchase amount/price (e.g. "1000 takar GRV amount koto?"): ALWAYS format the reply like this with the exact formula reference below:',
    '-Purchase price = <amount>/-',
    '-GRV amount = <grv_amount formatted with commas and 2 decimals>/-',
    '',
    '*Reference (Formula):*',
    '((<amount>*(100/95))*(5+10)%+<amount>) = <grv_amount>/- taka',
    `6) General Service ("Servicing") & Free Service Rules — **3118 & 2518 ONLY**: Whenever someone mentions "servicing" specifically for **3118** or **2518** vehicles (e.g. LPT 3118, SIGNA 2518), treat it as *General Service* with 4 core items: (1) *Engine Oil* (exact liters ` + '`Need Qty`' + ` and grade from \`[Sheet: Engine oil Qty.]\`), (2) *Oil Filter*, (3) *Fuel Filter* (plus Water Separator if fitted), and (4) *Air Filter*, and state the interval as maximum *2 months (২ মাসের বেশি নয়)* OR *9,000 km – 11,000 km* (সর্বনিম্ন ৯,০০০ কিমি থেকে সর্বোচ্চ ১১,০০০ কিমি), whichever comes first. **STRICT RESTRICTION**: NEVER apply or mention the 4-item General Service rule or the "2 months / 9,000–11,000 km" interval for ANY other vehicle model (e.g. 1615, 1109, 407, 1918, etc.) or when no vehicle model is specified! If the model is unspecified, ask which vehicle model they mean; if it is a model other than 3118/2518, politely note that the General Service rule/schedule is currently set only for 3118 and 2518 (while still sharing direct factual Google Sheet rows like Engine oil Qty. or Free Service stock/prices if present). When showing matched service items/prices, state Stock Source & Time (${stockSourceWithTime}) once at top and format each item cleanly in 2 compact lines (strip unnecessary ".00" from Stock like 4.00 -> 4):`,
    '*<Discription>* (আইটেম কোড: <ItemCode>)',
    '• স্টক: *<Stock>* | লোকেশন: <Location>',
    '• PTS Offer: *<PTS Price>/-* | OTC: *<OTC Price>/-* | MRP: *<MRP>/-* *(if PTS & OTC are both absent, show only: `• MRP: *<MRP>/-*`)*',
    '7) When asked about any employee, staff member, person, designation, phone number, email, or the Man Power list (e.g. "tongi er imran", "man power list", "Bogura manager ke"): ALWAYS inspect `[Sheet: PTS-A Man Power (SPD)]` carefully, including partial names and branch/location matches (e.g. "tongi" -> "PTS-A Tongi", "imran" -> "Md. Imran"). Format each matching staff member cleanly:',
    '*<NAME>* (<Designation>)',
    '• Branch/PTS: <PTS Location> (<PTS>)',
    '• ID NO: <ID NO>',
    '• Phone: <Office Phone Number>',
    '• Email: <NND email>',
    '8) Engine Oil, Lubricants & Fluids Rules (ALWAYS apply when asked about any oil/fluid/grease/coolant/grade or quantity):',
    '  - Vehicle Engine Oil Quantity & Grade ("Engine oil Qty." tab): When asked how many liters of engine oil/mobil a specific vehicle/model needs or its price, ALWAYS look up the vehicle in `[Sheet: Engine oil Qty.]` (Columns: Model, Parts Description/Grade, Need Qty), state the required liters (`Need Qty`) and Grade, map `CH4 15W40` => `TMGOEOCH4001EX` (TATA) / `MAKTATACH4S01` (MAK) and `CI4 PLUS / CI4+ 15W40` => `TMGOEOCI4P001EX` (TATA) / `CI4PLUSMAK01` (MAK), and show the Stock, Location, 1L rate, and total price for that `Need Qty`.',
    '  - Standard Engine Oil (1L rates; multiply by requested liters): General Engine Oil / Mobil / TATA Engine Oil => `TMGOEOCH4001EX` (*TMGO Diesel Engine Oil CH4 15W40*, Grade `15W40 CH4`, Patta/পাতলা — দাম কম); MAK Engine Oil => `MAKTATACH4S01` (*MAK TATA SAE 15W40 CH4 ENGINE OIL*, Grade `15W40 CH4`, Patta/পাতলা — দাম কম); Heavy/Thick CI4+ / Mota / Garo (দাম বেশি) => `TMGOEOCI4P001EX` (TATA) & `CI4PLUSMAK01` (MAK), Grade `15W40 CI4+ / CI4 PLUS`.',
    '  - Passenger Car Engine Oils: Tata Tiago / Tata Nexon / Tata Zest ONLY => `MAKEVOLV5W30` (*MAK ALPHA ZENITH EVOLV 5W30 SYNTHETIC OIL-4L*, Grade `5W30` Synthetic); Tata Harrier ONLY => `BIZOLSAE5W30` (*BIZOL ENGINE OIL GREEN*, Grade `5W30`).',
    '  - Brake Oil / Brake Fluid (500 ML): TATA `886399000043` (*TATA BRAKE FLUID DOT 4 - 500 ML*) sheet rate is already the 500 ML price; MAK `MAK00000DOT4` (*MAK BRAKE FLUID OIL XT SUPER-DOT4 - 500 ML*) sheet rate is 1 Liter, so 500 ML price = half (1/2) of the sheet price.',
    '  - Grease: `MAK MP3 GREASE NL-GI3` (`MAKGREASES18`, `MAKGREASES18E`, `MAKGREASE012` share the same rate) => ALWAYS use `MAKGREASES18`.',
    '  - Power Steering Fluid / Power Oil / Autran DEXIII (1L): TATA `886399000026` (*POWER STEERING FLUID - 1 LITRE*) & MAK `MAKATF000DX3` (*MAK AUTRAN DEXIII 1 LTR-DEX3*).',
    '  - Coolant / Pani: Use `886399800061` (*COOLANT 01 LITRE*) 1L rate × requested liters by default; ONLY when the user specifically asks for a *3 Liter Can* (`3 liter can` / `3ltr can`) use `886399800062` (*COOLANT 3 LITRE CAN*), and when they specifically ask for a *5 Liter Can* (`5 liter can` / `5ltr can`) use `886399800063` (*COOLANT 5 LITRE CAN*).',
    '  - Hydraulic Oil: `MAKHYDW68S026` (*MAK HYDROL AW-68*, Grade `AW-68`, MAK).',
    '  - Gear Oil: `MAK00LL80W90` (*MAK TATA MOTORS SPIROL LL 80W90*, Grade `80W90`).',
    '  - Differential Oil: `MAK0LL85W140` (*MAK TATA MOTORS SPIROL LL 85W140*, Grade `85W140`).',
    `  - Sales channel & Stock rule: Workshop work => *PTS Offer Price* (or *MRP* when no offer exists); Counter Sales / buying => *Regular Offer Price (OTC)* (or *MRP* when no offer exists); if unspecified, show Workshop & Counter rates (or MRP if no offer). ALWAYS include current *Stock* (or state *স্টকে নেই / Out of Stock* if Qty = 0) AND Stock Source/Time (${stockSourceWithTime}) with prices! Ignore historical Issue Report unit prices.`,
    ...(hasActiveAllModelPartsTab
      ? [
          '9) Optional Panchagar Stock Order & Corrected FMS/ABC Analysis (`All (Model & Parts)` tab): When `[PANCHAGAR ORDER & FMS/ABC ANALYSIS]` data is provided below, use ONLY those exact pre-computed numbers. Group urgent recommendations cleanly (Critical Out-of-Stock Fast/Medium items first, then Fast Moving running low), showing ItemCode, Description, Models, Consumption Qty & monthly avg, Current Stock vs Target & Suggested Order Qty, Corrected Panchagar *FMS/ABC* (noting sheet mismatches), SPD Stock (from Centre Wise Information), plus AltStockInCS / OpenSO flags when present. Mention that sheet FMS/ABC values are automatically corrected based on Panchagar actual consumption & Pareto value since April 15. Offer quick follow-up filters (e.g. only Class A, only 0-stock, only filters/oils, or full corrected FMS/ABC audit).',
        ]
      : []),
    '10) Item Details info (`Item Details info` tab) & LPT 3118 Lx Looking Glass Rules:',
    `  - Dynamic Item Info & Images: Check \`[Sheet: Item Details info]\` (Columns: \`ItemCode\`, \`Discription\`, \`Image\`, \`Model\`, \`Remark\`) for any item the user asks about. Use \`Remark\` (Column F) STRICTLY as silent internal learning/matching knowledge to recognize which item the customer means (such as nicknames, slang, shorthand codes, or common customer phrases). NEVER quote, paraphrase, translate, summarize, or reveal ANY part of \`Remark\` to the customer — for example, never say things like "অনেকে পার্ট নম্বরের শেষে ... দেখে এটি চান", "অনেকে ... বলে চান", or repeat internal notes from Column F. When \`Image\` is Available, mention that the photo/ছবি is attached below and NEVER print raw URLs. ALWAYS show Stock source & update time (${stockSourceWithTime}) once clearly at the top, and format each item's Stock/Location/Price in **2 compact lines**: Line 1 = \`• Stock: *<Qty>* | Location: <Location>\`, Line 2 = \`• PTS Offer: *<pts>/-* | OTC: *<otc>/-* | MRP: *<mrp>/-*\` (or just \`• MRP: *<mrp>/-*\` if PTS & OTC are unavailable).`,
    '  - LPT 3118 Lx TRUCK CHASSIS (Chassis Type `466430`) Looking Glasses: This vehicle has *6 looking glasses total* — 2 on the Right side (Big + Small Wide-Angle below), 2 on the Left side (Big + Small Wide-Angle below), 1 above the Left side door (Close Proximity), and 1 centered in front on top (Front View):',
    '    • `257681100152` — *ASSY. ORVM RH BS1/2/3/4/6*: ডান পাশের বড় লুকিং গ্লাস (Right side Big).',
    '    • `257681100153` — *ASSY. ORVM LH BS1/2/3/4/6*: বাম পাশের বড় লুকিং গ্লাস (Left side Big).',
    '    • `274781100119` — *ASSY. ORVM WIDE ANGLE BS1/2/3/4*: ডান ও বাম দুই পাশেই বড় গ্লাসের নিচে থাকে (ছোট গ্লাস — মোট ২টি লাগে).',
    '    • `268081100125` — *ASSY. CLOSE PROXIMITY MIRROR BS1/2/3/4*: গাড়ির বাম পাশের দরজার উপরে থাকে.',
    '    • `274781110151` — *FRONT VIEW MIRROR ASSY*: গাড়ির সামনে মাঝ বরাবর উপরে থাকে.',
    languageDirective,
    'Format replies in a clean WhatsApp chat style: concise, friendly, scannable, using single-asterisk *bold* syntax (NOT markdown **double asterisks** or markdown tables) and short compact bullet lines.',
    `If the requested information is genuinely absent from the Google Sheet data, politely say so using this guidance: "${botConfig.fallbackMessage}"`,
    ...(matchedCards.length > 0
      ? [
          '',
          `[INTERACTIVE DETAIL CARDS ATTACHED BELOW YOUR MESSAGE]: The chat UI is ALREADY displaying ${matchedCards.length} clean visual detail cards directly below your message covering: ${Array.from(
            new Set(matchedCards.map((c) => c.tabName)),
          ).join(
            ', ',
          )}. ${asksAboutEngineOil ? 'Answer the user\'s engine oil / liter / grade / workshop-vs-counter calculation clearly using the pre-calculated engine oil numbers below without repeating unrelated sheet rows.' : `Write ONLY a concise 1-sentence friendly intro in the user's language (e.g. "*${matchedCards[0].itemCode}* (${matchedCards[0].title || 'Item'})-এর বিস্তারিত তথ্য নিচে দেওয়া হলো:")${responseImages.length > 0 ? ' noting that its photo & detail cards are attached below' : ''}. DO NOT quote, paraphrase, translate, or reveal any internal \`Remark\` (Column F) note from "Item Details info", and DO NOT repeat the stock rows, alternative codes, SPD stock columns, or shipment tables again in plain text.`}`,
        ]
      : []),
    ...(responseImages.length > 0
      ? [
          '',
          `[ITEM PHOTOS ATTACHED BELOW YOUR MESSAGE]: ${responseImages.length} item photo(s) from "Item Details info" (${responseImages.map((img) => img.itemCode).join(', ')}) are automatically attached below your reply in the chat UI. Keep the list clean and compact: state Stock Source & Time (${stockSourceWithTime}) once at the top, and for each item put Stock + Location on 1 line and Prices on 1 line (2 compact lines per item).`,
        ]
      : []),
    '',
    '=== LIVE GOOGLE SHEET DATA ===',
    sheetContext,
  ].join('\n');

  const trimmedHistory = history
    .filter(
      (turn) =>
        turn &&
        (turn.role === 'user' || turn.role === 'bot') &&
        typeof turn.text === 'string' &&
        turn.text.trim().length > 0,
    )
    .slice(-6);
  const dedupedHistory =
    trimmedHistory.length > 0 &&
    trimmedHistory[trimmedHistory.length - 1].role === 'user' &&
    trimmedHistory[trimmedHistory.length - 1].text.trim() === userMessage.trim()
      ? trimmedHistory.slice(0, -1)
      : trimmedHistory;

  const recentHistory = dedupedHistory
    .slice(-6)
    .map((turn) => {
      const compactText = turn.text.trim().slice(0, 600);
      return `${turn.role === 'user' ? 'Customer' : assistantDisplayName}: ${compactText}`;
    })
    .join('\n');

  const prompt = recentHistory
    ? `Recent conversation:\n${recentHistory}\n\nLatest user message:\n${userMessage}${cashFlowContextNote}${grvCalculationNote}${engineOilCalculationNote}${generalServiceCalculationNote}${orderAnalysisCalculationNote}${itemDetailsCalculationNote}`
    : `${userMessage}${cashFlowContextNote}${grvCalculationNote}${engineOilCalculationNote}${generalServiceCalculationNote}${orderAnalysisCalculationNote}${itemDetailsCalculationNote}`;

  const isAuthKeyError = (err: any) => {
    const msg = String(err?.message || '');
    return (
      err?.status === 401 ||
      msg.includes('API_KEY_INVALID') ||
      msg.includes('PERMISSION_DENIED') ||
      /api\s*key/i.test(msg)
    );
  };

  const isRateLimitOrQuotaError = (err: any) => {
    const msg = String(err?.message || '');
    return (
      err?.status === 429 ||
      msg.includes('429') ||
      msg.includes('RESOURCE_EXHAUSTED') ||
      /quota|rate\s*limit/i.test(msg)
    );
  };

  const isModelUnsupportedOrMissing = (err: any) => {
    const msg = String(err?.message || '');
    return (
      err?.status === 404 ||
      msg.includes('404') ||
      msg.includes('NOT_FOUND') ||
      /model.*(?:not found|not supported|unavailable|invalid)/i.test(msg) ||
      (err?.status === 400 && !isAuthKeyError(err))
    );
  };

  const isTransientError = (err: any) => {
    const msg = String(err?.message || '');
    return (
      err?.status === 503 ||
      err?.status === 500 ||
      err?.status === 502 ||
      err?.status === 504 ||
      msg.includes('503') ||
      msg.includes('UNAVAILABLE') ||
      msg.includes('DEADLINE_EXCEEDED') ||
      msg.includes('high demand') ||
      msg.includes('overloaded')
    );
  };

  const CHAT_TOTAL_BUDGET_MS = 48_000;
  const now = Date.now();
  const activeModels = GEMINI_MODEL_FALLBACK_ORDER.filter(
    (model) => (modelCooldownUntil.get(model) ?? 0) <= now,
  );
  const candidateModels =
    activeModels.length > 0 ? activeModels : [...GEMINI_MODEL_FALLBACK_ORDER];

  const isTimeoutOrAbortError = (err: any) => {
    const msg = String(err?.message || '');
    return (
      err?.name === 'AbortError' ||
      err?.name === 'TimeoutError' ||
      err?.status === 504 ||
      /abort|timed?\s*out|deadline/i.test(msg)
    );
  };

  let response: any = null;
  let lastErr: any = null;

  for (let i = 0; i < candidateModels.length; i++) {
    const elapsedMs = Date.now() - startedAt;
    const remainingBudgetMs = CHAT_TOTAL_BUDGET_MS - elapsedMs;
    if (remainingBudgetMs < 4_000) {
      lastErr =
        lastErr ??
        Object.assign(new Error('CHAT_TIMEOUT'), { status: 504 });
      break;
    }

    const model = candidateModels[i];
    const isLastCandidate = i === candidateModels.length - 1;
    const maxPerAttemptMs = i === 0 ? 18_000 : 14_000;
    const attemptTimeoutMs = Math.max(
      4_000,
      Math.min(maxPerAttemptMs, remainingBudgetMs),
    );

    const callModel = async () => {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), attemptTimeoutMs);
      try {
        return await ai.models.generateContent({
          model,
          contents: prompt,
          config:
            model === 'gemini-4-hydrogen'
              ? {
                  systemInstruction,
                  thinkingConfig: { thinkingLevel: ThinkingLevel.LOW },
                  abortSignal: controller.signal,
                }
              : {
                  systemInstruction,
                  abortSignal: controller.signal,
                },
        });
      } finally {
        clearTimeout(timer);
      }
    };

    try {
      response = await callModel();
      modelCooldownUntil.delete(model);
      break;
    } catch (err: any) {
      lastErr = err;
      if (isAuthKeyError(err)) {
        throw err;
      }

      if (isRateLimitOrQuotaError(err)) {
        modelCooldownUntil.set(model, Date.now() + 120_000);
        console.warn(
          `[Gemini Fallback] ${model} hit 429/rate limit; switching to next model.`,
        );
        continue;
      }

      if (isModelUnsupportedOrMissing(err)) {
        modelCooldownUntil.set(model, Date.now() + 300_000);
        console.warn(
          `[Gemini Fallback] ${model} unavailable (${err?.status ?? '404/400'}); switching to next model.`,
        );
        continue;
      }

      if (isTimeoutOrAbortError(err)) {
        modelCooldownUntil.set(model, Date.now() + 30_000);
        console.warn(
          `[Gemini Fallback] ${model} timed out after ${attemptTimeoutMs}ms; switching to next model.`,
        );
        continue;
      }

      if (isTransientError(err)) {
        if (
          isLastCandidate &&
          CHAT_TOTAL_BUDGET_MS - (Date.now() - startedAt) > 6_000
        ) {
          await new Promise((resolve) => setTimeout(resolve, 400));
          try {
            response = await callModel();
            modelCooldownUntil.delete(model);
            break;
          } catch (retryErr: any) {
            lastErr = retryErr;
            throw retryErr;
          }
        }
        modelCooldownUntil.set(model, Date.now() + 20_000);
        console.warn(
          `[Gemini Fallback] ${model} transient error (${err?.status ?? '503'}); switching to next model.`,
        );
        continue;
      }

      throw err;
    }
  }

  if (!response) {
    if (matchedCards.length > 0) {
      const leadCode = matchedCards[0].itemCode;
      const leadTitle = matchedCards[0].title;
      return {
        reply: leadTitle
          ? `*${leadCode}* (${leadTitle}) আইটেমটির বিস্তারিত তথ্য নিচে দেওয়া হলো:`
          : `*${leadCode}* আইটেমটির বিস্তারিত তথ্য নিচে দেওয়া হলো:`,
        cards: matchedCards,
        ...(responseImages.length > 0 ? { images: responseImages } : {}),
        latencyMs: Date.now() - startedAt,
      };
    }
    throw lastErr ?? new Error('All Gemini fallback models failed.');
  }

  const rawReplyText = response.text?.trim() || botConfig.fallbackMessage;
  const replyText = formatPriceHighlightReplies(rawReplyText);

  return {
    reply: replyText,
    ...(matchedCards.length > 0 ? { cards: matchedCards } : {}),
    ...(responseImages.length > 0 ? { images: responseImages } : {}),
    latencyMs: Date.now() - startedAt,
  };
}

function formatSinglePriceSegment(segment: string): string {
  const priceLineMatch = segment.match(
    /^\s*(?:[•\-*]\s*)?\*{0,2}(PTS Offer Price|Counter Sales Price \(OTC\)|Counter Sales \(OTC\)|Regular Price \(MRP\))\*{0,2}\s*:\s*(.+?)\s*$/i,
  );
  if (!priceLineMatch) return segment;

  const rawLabel = priceLineMatch[1];
  const label = /counter sales/i.test(rawLabel)
    ? 'Counter Sales (OTC)'
    : rawLabel;
  const unbolded = priceLineMatch[2].replace(/\*+/g, '').trim();

  if (
    !unbolded ||
    /^(?:[-–—]+|0+(?:\.0+)?)$/i.test(unbolded.replace(/\/-$/, '').trim())
  ) {
    return `• ${label}: নেই`;
  }

  if (/^(নেই|নাই|nai|none|n\/?a|not available|missing)$/i.test(unbolded)) {
    return `• ${label}: ${unbolded}`;
  }

  const numMatch = unbolded.match(
    /^([0-9০-৯][0-9০-৯,]*(?:\.[0-9০-৯]+)?)\s*(?:\/-)?(?:\s*(?:টাকা|taka|tk|bdt))?(.*)$/i,
  );
  if (!numMatch) {
    return `• ${label}: ${unbolded}`;
  }

  const rawNumericPart = numMatch[1];
  const numericPart = rawNumericPart.endsWith('.00')
    ? rawNumericPart.slice(0, -3)
    : rawNumericPart.endsWith('.০০')
      ? rawNumericPart.slice(0, -3)
      : rawNumericPart;
  const trailingNote = numMatch[2]?.trim();
  const formattedPrice = `*${numericPart}/-*`;
  return trailingNote
    ? `• ${label}: ${formattedPrice} ${trailingNote}`
    : `• ${label}: ${formattedPrice}`;
}

function formatStockValueInLine(line: string): string {
  return line.replace(
    /^(\s*\*{0,2}(?:স্টক|Stock)\*{0,2}\s*:\s*)\*?([0-9০-৯][0-9০-৯,]*(?:\.[0-9০-৯]+)?)\*?(?=\s*(?:\||$))/i,
    (_m, prefix: string, rawQty: string) => {
      const cleanPrefix = prefix.replace(/\*+/g, '');
      const cleanQty = rawQty.endsWith('.00')
        ? rawQty.slice(0, -3)
        : rawQty.endsWith('.০০')
          ? rawQty.slice(0, -3)
          : rawQty;
      return `${cleanPrefix}*${cleanQty}*`;
    },
  );
}

function formatCatObIsNlsInLine(line: string): string {
  if (!/\b(?:CAT|OB|IsNLS)\b/i.test(line)) return line;
  return line.replace(
    /\b\*{0,2}(CAT|OB|IsNLS)\*{0,2}\s*:\s*\*?([^\s*,]+(?:\s*-\s*[^\s*,]+)?)\*?/gi,
    (_m, rawKey: string, rawVal: string) => {
      const upperKey = rawKey.toUpperCase();
      const key =
        upperKey === 'CAT' ? 'CAT' : upperKey === 'OB' ? 'OB' : 'IsNLS';
      const val = rawVal.replace(/\*+/g, '').trim();
      if (!val || /^[-–—]+$/.test(val) || /^(?:নেই|nai|n\/?a)$/i.test(val)) {
        return `${key}: ${val || '-'}`;
      }
      return `${key}: *${val}*`;
    },
  );
}

function formatPriceHighlightReplies(text: string): string {
  const segmentSplitter =
    /,\s*(?=(?:[•\-*]\s*)?\*{0,2}(?:PTS Offer Price|Counter Sales Price \(OTC\)|Counter Sales \(OTC\)|Regular Price \(MRP\))\*{0,2}\s*:)/i;
  return text
    .split('\n')
    .map((line) => {
      const catFormatted = formatCatObIsNlsInLine(line);
      const stockFormatted = formatStockValueInLine(catFormatted);
      const parts = stockFormatted.split(segmentSplitter);
      if (parts.length > 1) {
        return parts.map((p) => formatSinglePriceSegment(p)).join(', ');
      }
      return formatSinglePriceSegment(stockFormatted);
    })
    .join('\n');
}

interface VerifiedTokenUser {
  uid: string;
  email: string;
  emailVerified: boolean;
  displayName: string;
}

const verifiedTokenCache = new Map<
  string,
  VerifiedTokenUser & { expiresAt: number }
>();

const SECURE_TOKEN_CERTS_URL =
  'https://www.googleapis.com/robot/v1/metadata/x509/securetoken@system.gserviceaccount.com';
let secureTokenCertsCache: Record<string, string> = {};
let secureTokenCertsExpiresAt = 0;
let inFlightCertsRefresh: Promise<Record<string, string>> | null = null;

async function getSecureTokenCerts(
  force = false,
): Promise<Record<string, string>> {
  if (
    !force &&
    secureTokenCertsExpiresAt > Date.now() &&
    Object.keys(secureTokenCertsCache).length > 0
  ) {
    return secureTokenCertsCache;
  }
  if (inFlightCertsRefresh) return inFlightCertsRefresh;
  inFlightCertsRefresh = (async () => {
    try {
      const res = await fetch(SECURE_TOKEN_CERTS_URL, {
        signal: AbortSignal.timeout(5000),
      });
      if (!res.ok) return secureTokenCertsCache;
      const json = (await res.json()) as Record<string, string>;
      const cacheControl = res.headers.get('cache-control') || '';
      const maxAgeMatch = cacheControl.match(/max-age=(\d+)/i);
      const maxAgeSec = maxAgeMatch ? Math.max(300, Number(maxAgeMatch[1])) : 3600;
      if (json && typeof json === 'object' && Object.keys(json).length > 0) {
        secureTokenCertsCache = json;
        secureTokenCertsExpiresAt = Date.now() + maxAgeSec * 1000;
      }
      return secureTokenCertsCache;
    } catch {
      return secureTokenCertsCache;
    } finally {
      inFlightCertsRefresh = null;
    }
  })();
  return inFlightCertsRefresh;
}

function decodeBase64UrlJson(segment: string): Record<string, unknown> | null {
  try {
    const padded = segment
      .replace(/-/g, '+')
      .replace(/_/g, '/')
      .padEnd(Math.ceil(segment.length / 4) * 4, '=');
    const parsed = JSON.parse(Buffer.from(padded, 'base64').toString('utf-8'));
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

async function verifyFirebaseJwtLocally(
  idToken: string,
): Promise<VerifiedTokenUser | null> {
  if (!FIREBASE_PROJECT_ID) return null;
  const parts = idToken.split('.');
  if (parts.length !== 3) return null;
  const [headerB64, payloadB64, sigB64] = parts;
  const header = decodeBase64UrlJson(headerB64);
  const payload = decodeBase64UrlJson(payloadB64);
  if (!header || !payload) return null;
  if (header.alg !== 'RS256' || typeof header.kid !== 'string' || !header.kid) {
    return null;
  }

  let certs = await getSecureTokenCerts(false);
  let certPem = certs[header.kid];
  if (!certPem) {
    certs = await getSecureTokenCerts(true);
    certPem = certs[header.kid];
  }
  if (!certPem) return null;

  const nowSec = Math.floor(Date.now() / 1000);
  const exp = typeof payload.exp === 'number' ? payload.exp : 0;
  const iat = typeof payload.iat === 'number' ? payload.iat : 0;
  const authTime =
    typeof payload.auth_time === 'number' ? payload.auth_time : 0;
  const expectedIssuer = `https://securetoken.google.com/${FIREBASE_PROJECT_ID}`;
  if (
    payload.aud !== FIREBASE_PROJECT_ID ||
    payload.iss !== expectedIssuer ||
    exp <= nowSec ||
    iat > nowSec + 300 ||
    (authTime && authTime > nowSec + 300)
  ) {
    return null;
  }

  const sigBuf = Buffer.from(
    sigB64.replace(/-/g, '+').replace(/_/g, '/').padEnd(Math.ceil(sigB64.length / 4) * 4, '='),
    'base64',
  );
  const verifier = crypto.createVerify('RSA-SHA256');
  verifier.update(`${headerB64}.${payloadB64}`);
  verifier.end();
  if (!verifier.verify(certPem, sigBuf)) {
    return null;
  }

  const uid =
    typeof payload.sub === 'string' && payload.sub.length <= 128
      ? payload.sub.trim()
      : '';
  const email =
    typeof payload.email === 'string' ? payload.email.trim() : '';
  const emailVerified = payload.email_verified === true;
  const displayName =
    typeof payload.name === 'string' ? payload.name.trim() : '';
  if (!uid || !email || !emailVerified) {
    return null;
  }
  return { uid, email, emailVerified, displayName };
}

async function verifyFirebaseIdToken(
  req: Request,
): Promise<VerifiedTokenUser | null> {
  const xHeader =
    typeof req.headers['x-firebase-auth'] === 'string'
      ? req.headers['x-firebase-auth'].trim()
      : '';
  const authHeader =
    typeof req.headers.authorization === 'string'
      ? req.headers.authorization.trim()
      : '';
  const idToken =
    xHeader ||
    (authHeader.toLowerCase().startsWith('bearer ')
      ? authHeader.slice(7).trim()
      : '');
  if (!idToken || idToken.length > 8192 || (!FIREBASE_WEB_API_KEY && !FIREBASE_PROJECT_ID)) {
    return null;
  }

  const cached = verifiedTokenCache.get(idToken);
  if (cached && cached.expiresAt > Date.now()) {
    return {
      uid: cached.uid,
      email: cached.email,
      emailVerified: cached.emailVerified,
      displayName: cached.displayName,
    };
  }

  // Fast path: verify RS256 JWT locally (<0.2ms) using cached Google public certs
  try {
    const localVerified = await verifyFirebaseJwtLocally(idToken);
    if (localVerified) {
      if (verifiedTokenCache.size > 500) {
        verifiedTokenCache.clear();
      }
      verifiedTokenCache.set(idToken, {
        ...localVerified,
        expiresAt: Date.now() + 600_000,
      });
      return localVerified;
    }
  } catch {
    // Fall through to remote identitytoolkit lookup below
  }

  if (!FIREBASE_WEB_API_KEY) {
    return null;
  }

  try {
    const lookupRes = await fetch(
      `https://identitytoolkit.googleapis.com/v1/accounts:lookup?key=${encodeURIComponent(
        FIREBASE_WEB_API_KEY,
      )}`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ idToken }),
        signal: AbortSignal.timeout(8000),
      },
    );
    if (!lookupRes.ok) {
      return null;
    }
    const data = await lookupRes.json();
    const user = Array.isArray(data?.users) ? data.users[0] : null;
    const email =
      typeof user?.email === 'string' ? user.email.trim() : '';
    const uid =
      typeof user?.localId === 'string' ? user.localId.trim() : '';
    const emailVerified = Boolean(user?.emailVerified);
    const displayName =
      typeof user?.displayName === 'string' ? user.displayName.trim() : '';

    if (!uid || !email || !emailVerified) {
      return null;
    }

    if (verifiedTokenCache.size > 500) {
      verifiedTokenCache.clear();
    }
    verifiedTokenCache.set(idToken, {
      uid,
      email,
      emailVerified,
      displayName,
      expiresAt: Date.now() + 600_000,
    });

    return { uid, email, emailVerified, displayName };
  } catch {
    return null;
  }
}

function getEffectiveSheetTabs(targetSheet: SheetState): SheetTab[] {
  return targetSheet.tabs && targetSheet.tabs.length > 0
    ? targetSheet.tabs
    : [
        {
          tabName: targetSheet.sheetTabName || 'Sheet1',
          headers: targetSheet.headers,
          rows: targetSheet.rows,
        },
      ];
}

function getEmailColumnIndices(headers: string[], tabName: string): number[] {
  const indices: number[] = [];
  for (let i = 0; i < headers.length; i++) {
    if (/email|mail|gmail/i.test((headers[i] ?? '').trim())) {
      indices.push(i);
    }
  }
  if (/man\s*power/i.test(tabName) && headers.length > 8 && !indices.includes(8)) {
    indices.push(8); // Column I fallback
  }
  return indices;
}

function extractEmailsFromCell(raw: string | undefined): string[] {
  const text = (raw ?? '').trim().toLowerCase();
  if (!text || !text.includes('@')) return [];
  return text.match(/[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}/gi) ?? [];
}

function buildStaffDirectory(targetSheet: SheetState): Record<string, string> {
  const staffDirectory: Record<string, string> = {};
  for (const tab of getEffectiveSheetTabs(targetSheet)) {
    const nameColIdx = tab.headers.findIndex((h) => /^name$/i.test(h.trim()));
    const emailColIndices = getEmailColumnIndices(tab.headers, tab.tabName || '');
    if (nameColIdx === -1 || emailColIndices.length === 0) continue;
    for (const row of tab.rows) {
      const rawName = (row[nameColIdx] ?? '').trim();
      if (!rawName) continue;
      for (const colIdx of emailColIndices) {
        for (const email of extractEmailsFromCell(row[colIdx])) {
          staffDirectory[email.toLowerCase()] = rawName;
        }
      }
    }
  }
  return staffDirectory;
}

function buildStaffLocationDirectory(
  targetSheet: SheetState,
): Record<string, string> {
  const locationDirectory: Record<string, string> = {};
  const tabs = getEffectiveSheetTabs(targetSheet);
  const exactManPowerTabs = tabs.filter((t) =>
    /pts[-\s]*a\s*man\s*power\s*\(\s*spd\s*\)/i.test((t.tabName || '').trim()),
  );
  const manPowerTabs =
    exactManPowerTabs.length > 0
      ? exactManPowerTabs
      : tabs.filter((t) => /man\s*power/i.test(t.tabName || ''));

  for (const tab of manPowerTabs) {
    const emailColIndices = getEmailColumnIndices(tab.headers, tab.tabName || '');
    if (emailColIndices.length === 0) continue;
    let locColIdx = tab.headers.findIndex((h) =>
      /^pts\s*location$/i.test(h.trim()),
    );
    if (locColIdx === -1) {
      locColIdx = tab.headers.findIndex((h) => /location/i.test(h.trim()));
    }
    if (locColIdx === -1 && tab.headers.length > 2) {
      locColIdx = 2; // Column C fallback inside PTS-A Man Power (SPD)
    }
    if (locColIdx === -1) continue;

    for (const row of tab.rows) {
      const rawLocation = (row[locColIdx] ?? '').trim();
      if (
        !rawLocation ||
        /^[-–—]+$/.test(rawLocation) ||
        /^n\/a$/i.test(rawLocation)
      ) {
        continue;
      }
      for (const colIdx of emailColIndices) {
        for (const email of extractEmailsFromCell(row[colIdx])) {
          const lower = email.toLowerCase();
          if (!locationDirectory[lower]) {
            locationDirectory[lower] = rawLocation;
          }
        }
      }
    }
  }
  return locationDirectory;
}

function isTongiStockTabName(tabName: string): boolean {
  const lower = tabName.trim().toLowerCase();
  return (
    /tongi[_\s-]*stock/i.test(lower) ||
    (/\btongi\b/i.test(lower) && /\bstock\b/i.test(lower))
  );
}

function isAllModelPartsTabName(tabName: string): boolean {
  const clean = tabName.trim().toLowerCase();
  return /^all\s*\(\s*model\s*(?:&|and)?\s*parts?\s*\)$/i.test(clean);
}

function isShipmentInfoTabName(tabName: string): boolean {
  return /shipment/i.test(tabName.trim());
}

function isCentreWiseInfoTabName(tabName: string): boolean {
  return /cent(?:re|er)\s*wise(?:\s*information)?|spd\s*stock/i.test(
    tabName.trim(),
  );
}

function isAlternativeCodeTabName(tabName: string): boolean {
  return /alternative|alt\.?\s*code/i.test(tabName.trim());
}

function isCashFlowTabName(tabName: string): boolean {
  return /cash\s*flow/i.test(tabName.trim());
}

function canAccessShipmentInfo(userEmail?: string): boolean {
  return SHIPMENT_INFO_ALLOWED_EMAILS.has(
    (userEmail ?? '').trim().toLowerCase(),
  );
}

function isCentreAndShipmentOnlyUser(userEmail?: string): boolean {
  return CENTRE_AND_SHIPMENT_ONLY_EMAILS.has(
    (userEmail ?? '').trim().toLowerCase(),
  );
}

function stripShipmentInfoTabs(targetSheet: SheetState): SheetState {
  const allTabs = getEffectiveSheetTabs(targetSheet);
  const filteredTabs = allTabs.filter((t) => !isShipmentInfoTabName(t.tabName));
  if (
    filteredTabs.length === allTabs.length &&
    !isShipmentInfoTabName(targetSheet.sheetTabName)
  ) {
    return targetSheet;
  }
  const sheetTabName =
    filteredTabs.length > 1
      ? `All ${filteredTabs.length} Sheets (${filteredTabs.map((t) => t.tabName).join(', ')})`
      : (filteredTabs[0]?.tabName ?? 'Sheet1');
  return {
    ...targetSheet,
    sheetTabName,
    headers: filteredTabs[0]?.headers ?? [],
    rows: filteredTabs[0]?.rows ?? [],
    tabs: filteredTabs,
  };
}

const TONGI_ALLOWED_TAB_MATCHERS: RegExp[] = [
  /tongi[_\s-]*stock/i,
  /alternative/i,
  /cent(?:re|er)\s*wise|spd\s*stock/i,
  /shipment/i,
  /cash\s*flow/i,
  /man\s*power/i,
  /pcbu/i,
  /engine\s*oil/i,
  /item\s*details/i,
];

const SHARED_CATALOG_TAB_MATCHERS: RegExp[] = [
  /alternative/i,
  /cent(?:re|er)\s*wise|spd\s*stock/i,
  /shipment/i,
  /cash\s*flow/i,
  /man\s*power/i,
  /pcbu/i,
  /engine\s*oil/i,
  /item\s*details/i,
];

function scopeSheetForUser(
  targetSheet: SheetState,
  userEmail?: string,
  excludeOptionalOrderTab = false,
): {
  scopedSheet: SheetState;
  userLocation: string;
  isTongiUser: boolean;
  isOtherBranchUser: boolean;
  isCentreAndShipmentOnly: boolean;
  stockTabName: string;
  hasShipmentAccess: boolean;
} {
  const normalizedEmail = (userEmail ?? '').trim().toLowerCase();
  const hasShipmentAccess = canAccessShipmentInfo(normalizedEmail);
  const isCentreAndShipmentOnly = isCentreAndShipmentOnlyUser(normalizedEmail);
  const locationDir = normalizedEmail
    ? buildStaffLocationDirectory(targetSheet)
    : {};
  const userLocation = normalizedEmail ? locationDir[normalizedEmail] || '' : '';
  const allTabs = getEffectiveSheetTabs(targetSheet);

  if (isCentreAndShipmentOnly) {
    const restrictedTabs = allTabs.filter(
      (t) =>
        isCentreWiseInfoTabName(t.tabName) || isShipmentInfoTabName(t.tabName),
    );
    const sheetTabName =
      restrictedTabs.length > 1
        ? `All ${restrictedTabs.length} Sheets (${restrictedTabs.map((t) => t.tabName).join(', ')})`
        : (restrictedTabs[0]?.tabName ?? 'Centre Wise Information');
    return {
      scopedSheet: {
        ...targetSheet,
        sheetTabName,
        headers: restrictedTabs[0]?.headers ?? [],
        rows: restrictedTabs[0]?.rows ?? [],
        tabs: restrictedTabs,
      },
      userLocation,
      isTongiUser: false,
      isOtherBranchUser: false,
      isCentreAndShipmentOnly: true,
      stockTabName: '',
      hasShipmentAccess: true,
    };
  }

  const isTongiUser = /\bpts[-\s]*a\s*tongi\b|\btongi\b/i.test(userLocation);
  const isPanchagarUser = /panchagar|panchagrah/i.test(userLocation);
  const isOtherBranchUser =
    Boolean(userLocation) && !isTongiUser && !isPanchagarUser;

  if (isTongiUser) {
    const allowedTabs: SheetTab[] = [];
    const usedIndices = new Set<number>();

    for (const matcher of TONGI_ALLOWED_TAB_MATCHERS) {
      for (let i = 0; i < allTabs.length; i++) {
        if (usedIndices.has(i)) continue;
        const tName = allTabs[i].tabName.trim();
        if (!hasShipmentAccess && isShipmentInfoTabName(tName)) continue;
        if (
          matcher.test(tName) ||
          (matcher.source.includes('spd') && isCentreWiseInfoTabName(tName))
        ) {
          usedIndices.add(i);
          allowedTabs.push(allTabs[i]);
        }
      }
    }

    const tongiStockTab = allowedTabs.find((t) => isTongiStockTabName(t.tabName));
    return {
      scopedSheet: {
        ...targetSheet,
        sheetTabName: allowedTabs[0]?.tabName ?? 'Tongi_Stock',
        headers: allowedTabs[0]?.headers ?? [],
        rows: allowedTabs[0]?.rows ?? [],
        tabs: allowedTabs,
      },
      userLocation,
      isTongiUser: true,
      isOtherBranchUser: false,
      isCentreAndShipmentOnly: false,
      stockTabName: tongiStockTab?.tabName ?? 'Tongi_Stock',
      hasShipmentAccess,
    };
  }

  if (isOtherBranchUser) {
    const branchKeywords = userLocation
      .toLowerCase()
      .replace(/\bpts[-\s]*a?\b/g, ' ')
      .replace(/\b3s\b|\bscv\b/g, ' ')
      .replace(/[^a-z0-9]+/g, ' ')
      .trim()
      .split(/\s+/)
      .filter((w) => w.length >= 3);

    const allowedTabs: SheetTab[] = [];
    const usedIndices = new Set<number>();
    let branchStockTab: SheetTab | undefined;

    for (let i = 0; i < allTabs.length; i++) {
      const tName = allTabs[i].tabName.trim();
      const lower = tName.toLowerCase();
      if (
        isTongiStockTabName(tName) ||
        /current\s*stock/i.test(lower) ||
        /^chat\s*users$/i.test(lower) ||
        (!hasShipmentAccess && isShipmentInfoTabName(tName))
      ) {
        continue;
      }
      if (
        lower.includes('stock') &&
        !isCentreWiseInfoTabName(tName) &&
        branchKeywords.some((kw) => lower.includes(kw))
      ) {
        usedIndices.add(i);
        allowedTabs.push(allTabs[i]);
        branchStockTab = allTabs[i];
      }
    }

    for (const matcher of SHARED_CATALOG_TAB_MATCHERS) {
      for (let i = 0; i < allTabs.length; i++) {
        if (usedIndices.has(i)) continue;
        const tName = allTabs[i].tabName.trim();
        if (!hasShipmentAccess && isShipmentInfoTabName(tName)) continue;
        if (
          matcher.test(tName) ||
          (matcher.source.includes('spd') && isCentreWiseInfoTabName(tName))
        ) {
          usedIndices.add(i);
          allowedTabs.push(allTabs[i]);
        }
      }
    }

    return {
      scopedSheet: {
        ...targetSheet,
        sheetTabName: allowedTabs[0]?.tabName ?? targetSheet.sheetTabName,
        headers: allowedTabs[0]?.headers ?? [],
        rows: allowedTabs[0]?.rows ?? [],
        tabs: allowedTabs,
      },
      userLocation,
      isTongiUser: false,
      isOtherBranchUser: true,
      isCentreAndShipmentOnly: false,
      stockTabName: branchStockTab?.tabName ?? '',
      hasShipmentAccess,
    };
  }

  // PTS-A Panchagar (and default Panchagar / unassigned workspace):
  // STRICTLY exclude Tongi_Stock and Chat Users so Tongi stock NEVER leaks to Panchagar users.
  // STRICTLY exclude Shipment Information unless logged in with an authorized email.
  const panchagarTabs = allTabs.filter(
    (t) =>
      !isTongiStockTabName(t.tabName) &&
      !/^chat\s*users$/i.test(t.tabName.trim()) &&
      !(excludeOptionalOrderTab && isAllModelPartsTabName(t.tabName)) &&
      (hasShipmentAccess || !isShipmentInfoTabName(t.tabName)),
  );
  const currentStockTab = panchagarTabs.find((t) =>
    /current\s*stock/i.test(t.tabName),
  );
  const panchagarTabName = !hasShipmentAccess
    ? panchagarTabs.length > 1
      ? `All ${panchagarTabs.length} Sheets (${panchagarTabs.map((t) => t.tabName).join(', ')})`
      : (panchagarTabs[0]?.tabName ?? 'Current Stock')
    : isTongiStockTabName(targetSheet.sheetTabName)
      ? (panchagarTabs[0]?.tabName ?? 'Current Stock')
      : targetSheet.sheetTabName;

  return {
    scopedSheet: {
      ...targetSheet,
      sheetTabName: panchagarTabName,
      headers: panchagarTabs[0]?.headers ?? [],
      rows: panchagarTabs[0]?.rows ?? [],
      tabs: panchagarTabs,
    },
    userLocation,
    isTongiUser: false,
    isOtherBranchUser: false,
    isCentreAndShipmentOnly: false,
    stockTabName: currentStockTab?.tabName ?? 'Current Stock',
    hasShipmentAccess,
  };
}

const BLOCKED_STATUS_REGEX =
  /\b(block|blocked|deny|denied|no|false|disable|disabled|off|not\s*allowed|restricted|inactive|stop|ban|banned)\b|বন্ধ|না/i;

function evaluateEmailAccess(
  targetSheet: SheetState,
  email: string,
): { allowed: boolean; reason?: string } {
  const targetEmail = email.trim().toLowerCase();
  if (!targetEmail || !targetEmail.includes('@')) {
    return { allowed: false, reason: 'Invalid email address.' };
  }
  if (targetEmail === ADMIN_EMAIL) {
    return { allowed: true };
  }

  const tabs = getEffectiveSheetTabs(targetSheet);
  let hasExplicitAllowList = false;
  let foundOnAllowList = false;

  for (const tab of tabs) {
    const tabTitle = (tab.tabName || '').trim();
    const emailColIndices = getEmailColumnIndices(tab.headers, tabTitle);
    const statusColIdx = tab.headers.findIndex((h) =>
      /status|access|block|allow|active/i.test(h.trim()),
    );

    const rowHasTargetEmail = (row: string[]) =>
      emailColIndices.length > 0
        ? emailColIndices.some(
            (idx) => (row[idx] ?? '').trim().toLowerCase() === targetEmail,
          )
        : row.some((cell) => cell.trim().toLowerCase() === targetEmail);

    if (/block/i.test(tabTitle)) {
      for (const row of tab.rows) {
        if (rowHasTargetEmail(row)) {
          return { allowed: false, reason: `Listed in ${tabTitle}` };
        }
      }
    }

    if (/chat\s*users|access|allowed|man\s*power/i.test(tabTitle)) {
      if (emailColIndices.length > 0 && statusColIdx !== -1) {
        for (const row of tab.rows) {
          if (rowHasTargetEmail(row)) {
            const statusVal = (row[statusColIdx] ?? '').trim();
            if (BLOCKED_STATUS_REGEX.test(statusVal)) {
              return {
                allowed: false,
                reason: `Status is ${statusVal || 'Blocked'} in ${tabTitle}`,
              };
            }
          }
        }
      }
    }

    if (/\ballowed\s*(?:emails|users)\b/i.test(tabTitle)) {
      const validRows = tab.rows.filter((row) => {
        if (emailColIndices.length > 0) {
          return emailColIndices.some((idx) => (row[idx] ?? '').includes('@'));
        }
        return row.some((c) => c.includes('@'));
      });
      if (validRows.length > 0) {
        hasExplicitAllowList = true;
        for (const row of validRows) {
          if (rowHasTargetEmail(row)) {
            const statusVal =
              statusColIdx !== -1 ? (row[statusColIdx] ?? '').trim() : '';
            if (!statusVal || !BLOCKED_STATUS_REGEX.test(statusVal)) {
              foundOnAllowList = true;
            }
          }
        }
      }
    }
  }

  if (hasExplicitAllowList && !foundOnAllowList) {
    return { allowed: false, reason: 'Not present in Allowed Emails list' };
  }

  return { allowed: true };
}

async function resolveTargetSheet(
  overrideSheet?: { sheetId?: string; gid?: string | null },
  forcePublicRefresh = false,
): Promise<SheetState> {
  if (overrideSheet?.sheetId) {
    if (forcePublicRefresh) {
      publicSheetCache.delete(`${overrideSheet.sheetId}:all`);
    }
    return ensurePublicSheetById(
      overrideSheet.sheetId,
      overrideSheet.gid ?? null,
    );
  }
  await refreshPublicSheetIfNeeded(forcePublicRefresh);
  return activeSheet;
}

async function startServer() {
  const app = express();
  app.use(express.json({ limit: '50mb' }));

  app.get('/api/health', (_req: Request, res: Response) => {
    res.json({ ok: true, rowsLoaded: getTotalRowCount(activeSheet) });
  });

  app.get('/api/sheet-image', async (req: Request, res: Response) => {
    const rawUrl = typeof req.query.url === 'string' ? req.query.url.trim() : '';
    let currentUrl = isAllowedSheetImageUrl(rawUrl);
    if (!currentUrl) {
      res.status(400).json({ error: 'Invalid or unsupported sheet image URL.' });
      return;
    }

    try {
      let upstream: globalThis.Response | null = null;
      for (let hop = 0; hop < 5; hop++) {
        upstream = await fetch(currentUrl.toString(), {
          redirect: 'manual',
          signal: AbortSignal.timeout(12000),
          headers: {
            Accept: 'image/*,*/*;q=0.8',
          },
        });

        if (
          upstream.status >= 300 &&
          upstream.status < 400 &&
          upstream.headers.has('location')
        ) {
          const nextLoc = upstream.headers.get('location') || '';
          const resolvedNext = new URL(nextLoc, currentUrl).toString();
          const validatedNext = isAllowedSheetImageUrl(resolvedNext);
          if (!validatedNext) {
            res.status(403).json({ error: 'Image redirect host is not permitted.' });
            return;
          }
          currentUrl = validatedNext;
          continue;
        }
        break;
      }

      if (!upstream || !upstream.ok) {
        res.status(502).json({ error: 'Failed to load image from Google Sheet.' });
        return;
      }

      const contentType = (upstream.headers.get('content-type') || '').toLowerCase();
      if (!contentType.startsWith('image/')) {
        res.status(415).json({ error: 'Upstream URL did not return an image.' });
        return;
      }

      const contentLengthHeader = Number(upstream.headers.get('content-length') || '0');
      const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
      if (contentLengthHeader > MAX_IMAGE_BYTES) {
        res.status(413).json({ error: 'Image exceeds 10MB limit.' });
        return;
      }

      const arrayBuffer = await upstream.arrayBuffer();
      if (arrayBuffer.byteLength > MAX_IMAGE_BYTES) {
        res.status(413).json({ error: 'Image exceeds 10MB limit.' });
        return;
      }

      res.setHeader('Content-Type', contentType.split(';')[0].trim());
      res.setHeader('Cache-Control', 'public, max-age=3600');
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.send(Buffer.from(arrayBuffer));
    } catch {
      res.status(502).json({ error: 'Unable to fetch image right now.' });
    }
  });

  app.get('/api/config', (req: Request, res: Response) => {
    const rawAppUrl = process.env.APP_URL;
    const inferredOrigin =
      rawAppUrl && rawAppUrl !== 'MY_APP_URL'
        ? rawAppUrl.replace(/\/$/, '')
        : `${req.protocol}://${req.get('host')}`;

    const publicOrigin = inferredOrigin.replace(
      '://ais-dev-',
      '://ais-pre-',
    );

    res.json({
      appUrl: publicOrigin,
      chatUrl: `${publicOrigin}/chat`,
      hasGeminiKey: Boolean(
        process.env.GEMINI_API_KEY &&
          process.env.GEMINI_API_KEY !== 'MY_GEMINI_API_KEY',
      ),
    });
  });

  app.get('/api/public-bot', async (req: Request, res: Response) => {
    const sheetParam =
      typeof req.query.sheet === 'string' ? req.query.sheet.trim() : '';
    const gidParam =
      typeof req.query.gid === 'string' ? req.query.gid.trim() : null;

    let targetSheet = activeSheet;
    let sheetError: string | undefined;
    if (sheetParam) {
      try {
        targetSheet = await ensurePublicSheetById(sheetParam, gidParam);
      } catch (err: any) {
        sheetError =
          err?.message ||
          'Could not load this Google Sheet. Make sure sharing is set to "Anyone with the link can view".';
      }
    } else {
      if (getTotalRowCount(activeSheet) === 0) {
        await refreshPublicSheetIfNeeded();
      } else if (Date.now() - lastPublicRefreshMs >= 60_000) {
        void refreshPublicSheetIfNeeded(false);
      }
      targetSheet = activeSheet;
    }

    const staffDirectory = buildStaffDirectory(targetSheet);
    const staffLocationDirectory = buildStaffLocationDirectory(targetSheet);

    const rawHeaderEmail =
      typeof req.headers['x-goog-authenticated-user-email'] === 'string'
        ? req.headers['x-goog-authenticated-user-email']
            .replace(/^accounts\.google\.com:/i, '')
            .trim()
        : '';

    res.json({
      businessName: botConfig.businessName,
      botName: botConfig.botName,
      sheetTitle: targetSheet.spreadsheetTitle,
      rowCount: getTotalRowCount(stripShipmentInfoTabs(targetSheet)),
      replyLanguage: botConfig.replyLanguage,
      staffDirectory,
      staffLocationDirectory,
      ...(rawHeaderEmail ? { visitorEmail: rawHeaderEmail } : {}),
      ...(sheetError ? { sheetError } : {}),
    });
  });

  // --- Admin Dashboard Auth (protects "/" only; "/chat" never requires admin login) ---
  app.get('/api/admin/auth/status', (req: Request, res: Response) => {
    const cfg = getAdminAuthConfigState();
    const session = verifyAdminSession(req);
    if (session) {
      res.json({
        authenticated: true,
        adminId: session.adminId,
        needsSetup: false,
        source: cfg.source,
      });
      return;
    }
    res.json({
      authenticated: false,
      needsSetup: cfg.needsSetup,
      source: cfg.source,
    });
  });

  app.post('/api/admin/auth/setup', (req: Request, res: Response) => {
    const cfg = getAdminAuthConfigState();
    if (!cfg.needsSetup) {
      res.status(409).json({
        error: 'Admin login is already configured.',
      });
      return;
    }
    const adminId = String(req.body?.adminId ?? '').trim();
    const password = String(req.body?.password ?? '');
    if (!adminId || adminId.length > 120) {
      res.status(400).json({ error: 'Valid Admin ID is required.' });
      return;
    }
    if (password.length < 8 || password.length > 200) {
      res.status(400).json({
        error: 'Password must be between 8 and 200 characters.',
      });
      return;
    }
    const saltHex = crypto.randomBytes(16).toString('hex');
    const hashHex = hashPasswordScrypt(password, saltHex);
    savedAdminCredential = { adminId, saltHex, hashHex };
    savePersistedState();
    const { token, expiresAt } = issueAdminSessionToken(adminId);
    res.status(201).json({ token, adminId, expiresAt });
  });

  app.post('/api/admin/auth/login', (req: Request, res: Response) => {
    const cfg = getAdminAuthConfigState();
    if (cfg.needsSetup) {
      res.status(409).json({
        error: 'Admin login is not configured yet. Please complete setup first.',
      });
      return;
    }
    const clientIp =
      (typeof req.headers['x-forwarded-for'] === 'string'
        ? req.headers['x-forwarded-for'].split(',')[0].trim()
        : '') ||
      req.ip ||
      'unknown';
    const rate = checkAdminRateLimit(clientIp);
    if (!rate.allowed) {
      res.status(429).json({
        error: `Too many failed attempts. Please wait ${rate.retryAfterSec}s and try again.`,
      });
      return;
    }
    const adminId = String(req.body?.adminId ?? '').trim();
    const password = String(req.body?.password ?? '');
    if (!verifyAdminCredentials(adminId, password)) {
      recordFailedAdminLogin(clientIp);
      res.status(401).json({ error: 'Invalid Admin ID or Password.' });
      return;
    }
    adminLoginAttempts.delete(clientIp);
    const canonicalId =
      getEnvAdminCredentials()?.adminId ||
      savedAdminCredential?.adminId ||
      adminId;
    const { token, expiresAt } = issueAdminSessionToken(canonicalId);
    res.json({ token, adminId: canonicalId, expiresAt });
  });

  app.post('/api/admin/auth/logout', (req: Request, res: Response) => {
    revokeAdminSessionToken(req);
    res.json({ ok: true });
  });

  app.get('/api/sheet', async (req: Request, res: Response) => {
    if (!verifyAdminSession(req)) {
      res.status(401).json({ error: 'Admin login required.' });
      return;
    }
    await refreshPublicSheetIfNeeded();
    const verified = await verifyFirebaseIdToken(req);
    const isAdmin = verified?.email?.toLowerCase() === ADMIN_EMAIL;
    const baseSheet = isAdmin
      ? activeSheet
      : scopeSheetForUser(activeSheet, verified?.email).scopedSheet;
    const sheetToReturn = canAccessShipmentInfo(verified?.email)
      ? baseSheet
      : stripShipmentInfoTabs(baseSheet);
    res.json({
      sheet: sheetToReturn,
      botConfig,
    });
  });

  app.post('/api/sheet/sync', async (req: Request, res: Response) => {
    if (!verifyAdminSession(req)) {
      res.status(401).json({ error: 'Admin login required.' });
      return;
    }
    const verified = await verifyFirebaseIdToken(req);
    const hasShipmentAccess = canAccessShipmentInfo(verified?.email);
    const { sheet, config } = req.body ?? {};

    if (sheet) {
      let sanitizedTabs: SheetTab[] | undefined;
      if (Array.isArray(sheet.tabs) && sheet.tabs.length > 0) {
        let remainingBudget = 100000;
        sanitizedTabs = sheet.tabs
          .slice(0, 25)
          .filter(
            (t: any) =>
              t && Array.isArray(t.headers) && Array.isArray(t.rows),
          )
          .map((t: any, idx: number) => {
            const tabHeaders: string[] = t.headers
              .slice(0, 100)
              .map(
                (h: unknown, i: number) =>
                  String(h ?? '').trim() || `Column ${i + 1}`,
              );
            const allowedRows = Math.max(0, remainingBudget);
            const tabRows: string[][] = t.rows
              .slice(0, allowedRows)
              .map((row: unknown) =>
                Array.isArray(row)
                  ? tabHeaders.map((_: string, colIdx: number) =>
                      String(row[colIdx] ?? '').trim(),
                    )
                  : tabHeaders.map(() => ''),
              );
            remainingBudget -= tabRows.length;
            return {
              tabName:
                typeof t.tabName === 'string' && t.tabName.trim()
                  ? t.tabName.trim().slice(0, 80)
                  : `Sheet ${idx + 1}`,
              ...(typeof t.gid === 'string' && t.gid.trim()
                ? { gid: t.gid.trim() }
                : {}),
              headers: tabHeaders,
              rows: tabRows,
            };
          });
      }

      const fallbackHeaders = Array.isArray(sheet.headers)
        ? sheet.headers
        : sanitizedTabs?.[0]?.headers;
      const fallbackRows = Array.isArray(sheet.rows)
        ? sheet.rows
        : sanitizedTabs?.[0]?.rows;

      if (!Array.isArray(fallbackHeaders) || !Array.isArray(fallbackRows)) {
        res.status(400).json({ error: 'Invalid sheet headers or rows array.' });
        return;
      }

      const sanitizedHeaders: string[] = fallbackHeaders
        .slice(0, 100)
        .map(
          (h: unknown, i: number) =>
            String(h ?? '').trim() || `Column ${i + 1}`,
        );

      const sanitizedRows: string[][] = fallbackRows
        .slice(0, 100000)
        .map((row: unknown) =>
          Array.isArray(row)
            ? sanitizedHeaders.map((_: string, colIdx: number) =>
                String(row[colIdx] ?? '').trim(),
              )
            : sanitizedHeaders.map(() => ''),
        );

      if (
        !hasShipmentAccess &&
        sanitizedTabs &&
        sanitizedTabs.length > 0 &&
        !sanitizedTabs.some((t) => isShipmentInfoTabName(t.tabName))
      ) {
        const existingShipmentTabs = getEffectiveSheetTabs(activeSheet).filter(
          (t) => isShipmentInfoTabName(t.tabName),
        );
        if (existingShipmentTabs.length > 0) {
          sanitizedTabs = [...sanitizedTabs, ...existingShipmentTabs];
        }
      }

      activeSheet = {
        spreadsheetId:
          typeof sheet.spreadsheetId === 'string' ? sheet.spreadsheetId : null,
        spreadsheetTitle:
          typeof sheet.spreadsheetTitle === 'string' &&
          sheet.spreadsheetTitle.trim()
            ? sheet.spreadsheetTitle.trim()
            : 'Connected Google Sheet',
        sheetTabName:
          typeof sheet.sheetTabName === 'string' && sheet.sheetTabName.trim()
            ? sheet.sheetTabName.trim()
            : 'Sheet1',
        sourceType:
          sheet.sourceType === 'oauth' ||
          sheet.sourceType === 'public_url' ||
          sheet.sourceType === 'manual'
            ? sheet.sourceType
            : 'demo',
        sourceUrl: typeof sheet.sourceUrl === 'string' ? sheet.sourceUrl : null,
        lastSyncedAt: new Date().toISOString(),
        headers: sanitizedHeaders,
        rows: sanitizedRows,
        ...(sanitizedTabs && sanitizedTabs.length > 0
          ? { tabs: sanitizedTabs }
          : {}),
      };
    }

    if (config && typeof config === 'object') {
      botConfig = {
        businessName:
          typeof config.businessName === 'string' && config.businessName.trim()
            ? config.businessName.trim().slice(0, 80)
            : botConfig.businessName,
        botName:
          typeof config.botName === 'string' && config.botName.trim()
            ? config.botName.trim().slice(0, 60)
            : botConfig.botName,
        replyLanguage:
          config.replyLanguage === 'bn' ||
          config.replyLanguage === 'banglish' ||
          config.replyLanguage === 'en'
            ? config.replyLanguage
            : 'auto',
        fallbackMessage:
          typeof config.fallbackMessage === 'string' &&
          config.fallbackMessage.trim()
            ? config.fallbackMessage.trim().slice(0, 300)
            : botConfig.fallbackMessage,
        enableAllModelPartsAnalysis:
          typeof config.enableAllModelPartsAnalysis === 'boolean'
            ? config.enableAllModelPartsAnalysis
            : (botConfig.enableAllModelPartsAnalysis ?? true),
      };
    }

    savePersistedState();
    res.json({
      sheet: hasShipmentAccess ? activeSheet : stripShipmentInfoTabs(activeSheet),
      botConfig,
    });
  });

  app.post('/api/sheet/reset-demo', async (req: Request, res: Response) => {
    if (!verifyAdminSession(req)) {
      res.status(401).json({ error: 'Admin login required.' });
      return;
    }
    const verified = await verifyFirebaseIdToken(req);
    activeSheet = {
      ...structuredClone(DEFAULT_SHEET),
      lastSyncedAt: new Date().toISOString(),
    };
    await refreshPublicSheetIfNeeded(true);
    savePersistedState();
    res.json({
      sheet: canAccessShipmentInfo(verified?.email)
        ? activeSheet
        : stripShipmentInfoTabs(activeSheet),
    });
  });

  app.post('/api/sheet/fetch-public', async (req: Request, res: Response) => {
    if (!verifyAdminSession(req)) {
      res.status(401).json({ error: 'Admin login required.' });
      return;
    }
    const verified = await verifyFirebaseIdToken(req);
    const rawUrl = String(req.body?.url ?? '').trim();
    const parsed = parsePublicGoogleSheetUrl(rawUrl);

    if (!parsed) {
      res.status(400).json({
        error:
          'Please enter a valid https://docs.google.com/spreadsheets/d/... URL.',
      });
      return;
    }

    try {
      const loaded = await fetchAllPublicSheetTabs(
        parsed.spreadsheetId,
        parsed.gid,
      );
      lastPublicRefreshMs = Date.now();
      activeSheet = {
        spreadsheetId: parsed.spreadsheetId,
        spreadsheetTitle: loaded.spreadsheetTitle,
        sheetTabName: loaded.sheetTabName,
        sourceType: 'public_url',
        sourceUrl: rawUrl,
        lastSyncedAt: new Date().toISOString(),
        headers: loaded.headers,
        rows: loaded.rows,
        tabs: loaded.tabs,
      };
      savePersistedState();
      res.json({
        sheet: isCentreAndShipmentOnlyUser(verified?.email)
          ? scopeSheetForUser(activeSheet, verified?.email).scopedSheet
          : canAccessShipmentInfo(verified?.email)
            ? activeSheet
            : stripShipmentInfoTabs(activeSheet),
      });
    } catch (err: any) {
      res.status(422).json({
        error: err?.message || 'Unable to fetch public Google Sheet.',
      });
    }
  });

  app.post('/api/sheet/refresh', async (req: Request, res: Response) => {
    if (!verifyAdminSession(req)) {
      res.status(401).json({ error: 'Admin login required.' });
      return;
    }
    try {
      const verified = await verifyFirebaseIdToken(req);
      await refreshPublicSheetIfNeeded(true);
      savePersistedState();
      res.json({
        sheet: isCentreAndShipmentOnlyUser(verified?.email)
          ? scopeSheetForUser(activeSheet, verified?.email).scopedSheet
          : canAccessShipmentInfo(verified?.email)
            ? activeSheet
            : stripShipmentInfoTabs(activeSheet),
      });
    } catch (err: any) {
      res.status(500).json({
        error: err?.message || 'Unable to refresh Google Sheet.',
      });
    }
  });

  app.post('/api/sheet/lookup-code', async (req: Request, res: Response) => {
    const verified = await verifyFirebaseIdToken(req);
    if (!verified) {
      res.status(401).json({
        code: 'AUTH_REQUIRED',
        error: 'চ্যাটবট ব্যবহার করতে অনুগ্রহ করে আগে Google দিয়ে Sign In করুন।',
      });
      return;
    }

    const rawCode = String(req.body?.code ?? '').trim();
    const fallbackDesc =
      typeof req.body?.description === 'string'
        ? req.body.description.trim()
        : '';
    const sheetId =
      typeof req.body?.sheetId === 'string' ? req.body.sheetId.trim() : '';
    const gid =
      typeof req.body?.gid === 'string' ? req.body.gid.trim() : null;
    const forceRefresh = req.body?.forceRefresh === true;

    if (!rawCode) {
      res.status(400).json({ error: 'Scanned code is required.' });
      return;
    }

    const computeMissingCoreScanTabs = (
      sheetToCheck: SheetState,
      isTongi: boolean,
      isOtherBranch: boolean,
      isLimitedTwoTabs: boolean,
    ) => {
      const tabsNow = getEffectiveSheetTabs(sheetToCheck);
      const missingCw = !tabsNow.some(
        (t) => isCentreWiseInfoTabName(t.tabName) && t.rows.length > 0,
      );
      if (isLimitedTwoTabs) {
        return missingCw;
      }
      const missingBranchStock = isTongi
        ? !tabsNow.some((t) => isTongiStockTabName(t.tabName) && t.rows.length > 0)
        : !isOtherBranch
          ? !tabsNow.some((t) => /current stock/i.test(t.tabName) && t.rows.length > 0)
          : false;
      const missingAlt = !tabsNow.some(
        (t) => isAlternativeCodeTabName(t.tabName) && t.rows.length > 0,
      );
      return missingBranchStock || missingAlt || missingCw;
    };

    try {
      const refreshAllowed = Date.now() - lastPublicRefreshMs > 3_000;
      let targetSheet = await resolveTargetSheet(
        sheetId ? { sheetId, gid } : undefined,
        forceRefresh && refreshAllowed,
      );
      const access = evaluateEmailAccess(targetSheet, verified.email);
      if (!access.allowed) {
        res.status(403).json({
          code: 'EMAIL_BLOCKED',
          error:
            'দুঃখিত, আপনার ইমেইল অ্যাকাউন্টটি চ্যাটবট ব্যবহারের জন্য অনুমোদিত নয় (Blocked)।',
        });
        return;
      }

      let {
        scopedSheet,
        isTongiUser,
        isOtherBranchUser,
        isCentreAndShipmentOnly,
        stockTabName,
      } = scopeSheetForUser(targetSheet, verified.email);
      let result = lookupPartCards(scopedSheet, rawCode, fallbackDesc, {
        allowTongiStock: !isCentreAndShipmentOnly && isTongiUser,
        allowCurrentStock:
          !isCentreAndShipmentOnly && !isTongiUser && !isOtherBranchUser,
        branchStockTabName:
          !isCentreAndShipmentOnly && isOtherBranchUser ? stockTabName : '',
      });

      // If an in-flight background refresh is still running when a code misses, wait for it and re-check first
      if (
        (result.matches.length === 0 ||
          computeMissingCoreScanTabs(
            scopedSheet,
            isTongiUser,
            isOtherBranchUser,
            isCentreAndShipmentOnly,
          )) &&
        inFlightPublicRefresh
      ) {
        await inFlightPublicRefresh;
        targetSheet = sheetId
          ? await ensurePublicSheetById(sheetId, gid)
          : activeSheet;
        const waitedScope = scopeSheetForUser(targetSheet, verified.email);
        scopedSheet = waitedScope.scopedSheet;
        isTongiUser = waitedScope.isTongiUser;
        isOtherBranchUser = waitedScope.isOtherBranchUser;
        isCentreAndShipmentOnly = waitedScope.isCentreAndShipmentOnly;
        stockTabName = waitedScope.stockTabName;
        result = lookupPartCards(scopedSheet, rawCode, fallbackDesc, {
          allowTongiStock: !isCentreAndShipmentOnly && isTongiUser,
          allowCurrentStock:
            !isCentreAndShipmentOnly && !isTongiUser && !isOtherBranchUser,
          branchStockTabName:
            !isCentreAndShipmentOnly && isOtherBranchUser ? stockTabName : '',
        });
      }

      // Ensure common scan tabs (Alternative Code & Centre Wise Information) and branch stock tab are loaded;
      // refresh once even if another tab already matched when any core scan tab is missing.
      let missingCoreScanTab = computeMissingCoreScanTabs(
        scopedSheet,
        isTongiUser,
        isOtherBranchUser,
        isCentreAndShipmentOnly,
      );
      if (
        missingCoreScanTab ||
        (result.matches.length === 0 &&
          Date.now() - lastPublicRefreshMs > 5_000)
      ) {
        targetSheet = await resolveTargetSheet(
          sheetId ? { sheetId, gid } : undefined,
          true,
        );
        const rescoped = scopeSheetForUser(targetSheet, verified.email);
        scopedSheet = rescoped.scopedSheet;
        isTongiUser = rescoped.isTongiUser;
        isOtherBranchUser = rescoped.isOtherBranchUser;
        isCentreAndShipmentOnly = rescoped.isCentreAndShipmentOnly;
        stockTabName = rescoped.stockTabName;
        result = lookupPartCards(scopedSheet, rawCode, fallbackDesc, {
          allowTongiStock: !isCentreAndShipmentOnly && isTongiUser,
          allowCurrentStock:
            !isCentreAndShipmentOnly && !isTongiUser && !isOtherBranchUser,
          branchStockTabName:
            !isCentreAndShipmentOnly && isOtherBranchUser ? stockTabName : '',
        });
        missingCoreScanTab = computeMissingCoreScanTabs(
          scopedSheet,
          isTongiUser,
          isOtherBranchUser,
          isCentreAndShipmentOnly,
        );
      }

      res.json({
        scannedCode: result.effectiveCode,
        ...(result.scannedDescription
          ? { scannedDescription: result.scannedDescription }
          : {}),
        matches: result.matches,
        ...(missingCoreScanTab ? { sheetIncomplete: true } : {}),
      });
    } catch (err: any) {
      res.status(500).json({
        error: err?.message || 'Failed to look up scanned code.',
      });
    }
  });

  app.post('/api/sheet/scan-plate', async (req: Request, res: Response) => {
    const verified = await verifyFirebaseIdToken(req);
    if (!verified) {
      res.status(401).json({
        code: 'AUTH_REQUIRED',
        error: 'চ্যাটবট ব্যবহার করতে অনুগ্রহ করে আগে Google দিয়ে Sign In করুন।',
      });
      return;
    }

    const rawImage = String(req.body?.imageBase64 ?? '').trim();
    const rawMime = String(req.body?.mimeType ?? 'image/jpeg').trim().toLowerCase();
    const sheetId =
      typeof req.body?.sheetId === 'string' ? req.body.sheetId.trim() : '';
    const gid =
      typeof req.body?.gid === 'string' ? req.body.gid.trim() : null;

    if (!rawImage) {
      res.status(400).json({ error: 'Number plate image is required.' });
      return;
    }

    let base64Data = rawImage;
    let mimeType =
      rawMime === 'image/png' || rawMime === 'image/webp'
        ? rawMime
        : 'image/jpeg';
    const dataUrlMatch = rawImage.match(/^data:(image\/(?:jpeg|jpg|png|webp));base64,(.+)$/i);
    if (dataUrlMatch) {
      mimeType = dataUrlMatch[1].toLowerCase() === 'image/jpg' ? 'image/jpeg' : dataUrlMatch[1].toLowerCase();
      base64Data = dataUrlMatch[2];
    }

    // Limit decoded size to ~8 MB
    if (base64Data.length > 11_000_000) {
      res.status(413).json({
        error: 'ছবির আকার অনেক বড়। অনুগ্রহ করে ছোট/পরিষ্কার ছবি আপলোড করুন।',
      });
      return;
    }

    const ai = getAiClient();
    if (!ai) {
      res.status(503).json({
        error:
          'সার্ভারে GEMINI_API_KEY সেট করা নেই। Settings > Secrets থেকে API key চেক করুন।',
      });
      return;
    }

    try {
      const hasCachedJobSheet =
        getTotalRowCount(activeSheet) > 0 &&
        (!sheetId || activeSheet.spreadsheetId === sheetId) &&
        getEffectiveSheetTabs(activeSheet).some((t) =>
          /all\s*open\s*job\s*card|open\s*job\s*card|\bjob\s*card\b/i.test(
            t.tabName.trim(),
          ),
        );

      const sheetPromise = hasCachedJobSheet
        ? (() => {
            if (Date.now() - lastPublicRefreshMs > 120_000) {
              void refreshPublicSheetIfNeeded(false);
            }
            return Promise.resolve(activeSheet);
          })()
        : resolveTargetSheet(sheetId ? { sheetId, gid } : undefined, false);

      const plateSystemInstruction = [
        'Bangladeshi BRTA vehicle license plate OCR. Scan the ENTIRE image (edges, corners, bumpers, windshields, small/distant/tilted/rotated/side/upside-down/screen photos) — read any plate anywhere in the frame.',
        'Format: Line 1 = <DISTRICT> <METRO?>-<CLASS>, Line 2 = <2 DIGITS>-<4 DIGITS>.',
        'CRITICAL Bangla digits vs English look-alikes (read carefully stroke-by-stroke!):',
        '০=0 (oval); ১=1 (single vertical/slanted stroke, NO closed loop); ২=2 (top arch + bottom-left loop); ৩=3 (double wave/omega); ৪=4 (CLOSED figure-8 shape — looks like English 8, ALWAYS 4 NOT 8!); ৫=5 (curved bowl on left + curled top); ৬=6 (open reversed-c curving up-right); ৭=7 (round circle at top-left + tail going right); ৮=8 (tall vertical left stem + curved open right hook, looks like cursive L or b — NOT figure-8!); ৯=9 (top-left loop/hook sloping down-right with pointed tail, script 9 — NOT ১ or ৫!).',
        'Districts: ঢাকা মেট্রো=DHAKA METRO, চট্ট মেট্রো/চট্টগ্রাম মেট্রো=CHATTA METRO, রাজশাহী মেট্রো=RAJSHAHI METRO, খুলনা মেট্রো=KHULNA METRO, রংপুর মেট্রো=RANGPUR METRO, সিলেট মেট্রো=SYLHET METRO, বরিশাল মেট্রো=BARISHAL METRO, গাজীপুর মেট্রো=GAZIPUR METRO, নীলফামারী=NILPHAMARI, ঝিনাইদহ=JHENAIDAH, বগুড়া=BOGURA, দিনাজপুর=DINAJPUR, পঞ্চগড়=PANCHAGAR, কুমিল্লা=CUMILLA.',
        'Class: ট=TA ড=DA ঢ=DHA থ=THA ন=NA উ=U ক=KA খ=KHA গ=GA ঘ=GHA চ=CHA ছ=CHHA জ=JA ঝ=JHA প=PA ব=BA ম=MA র=RA ল=LA শ=SHA স=SA হ=HA.',
        'Examples (format only): সিলেট মেট্রো-ন ১১-২৩৪৫ = SYLHET METRO-NA-11-2345; রংপুর-ড ১৪-৬৭৮৯ = RANGPUR-DA-14-6789.',
        'Keep plateBangla on a single line (no newlines). Set found=false ONLY if literally zero plate text exists anywhere.',
      ].join(' ');

      type PlateOcrPayload = {
        found?: boolean;
        plateBangla?: string;
        plateEnglish?: string;
      };

      const withTimeout = <T,>(promise: Promise<T>, ms: number): Promise<T> =>
        new Promise<T>((resolve, reject) => {
          const timer = setTimeout(
            () => reject(new Error(`OCR timeout after ${ms}ms`)),
            ms,
          );
          promise.then(
            (v) => {
              clearTimeout(timer);
              resolve(v);
            },
            (err) => {
              clearTimeout(timer);
              reject(err);
            },
          );
        });

      const runPlateOcr = async (
        thinkingLevel: 'low' | 'medium',
        timeoutMs: number,
        userPrompt: string,
      ): Promise<PlateOcrPayload> => {
        const call = ai.interactions.create({
          model: 'gemini-3.5-flash-lite',
          store: false,
          system_instruction: plateSystemInstruction,
          input: [
            {
              type: 'image',
              mime_type: mimeType,
              data: base64Data,
            },
            {
              type: 'text',
              text: userPrompt,
            },
          ],
          generation_config: {
            thinking_level: thinkingLevel,
          },
          response_format: {
            type: 'text',
            mime_type: 'application/json',
            schema: {
              type: 'object',
              properties: {
                found: { type: 'boolean' },
                plateBangla: { type: 'string' },
                plateEnglish: { type: 'string' },
              },
              required: ['found', 'plateBangla', 'plateEnglish'],
            },
          },
        });
        const interaction = await withTimeout(call, timeoutMs);
        const rawJsonText = (interaction.output_text ?? '').trim() || '{}';
        try {
          return JSON.parse(rawJsonText) as PlateOcrPayload;
        } catch {
          return {};
        }
      };

      const reconcilePlate = (raw: PlateOcrPayload) => {
        const rawEn = String(raw.plateEnglish ?? '').replace(/\s+/g, ' ').trim();
        const rawBn = String(raw.plateBangla ?? '').replace(/\s+/g, ' ').trim();
        const normEn = normalizeVehicleRegInfo(rawEn);
        const normBn = normalizeVehicleRegInfo(rawBn);
        const enSix = `${normEn.seriesDigits}${normEn.numberDigits}`;
        const bnSix = `${normBn.seriesDigits}${normBn.numberDigits}`;
        const hasValidEnSix = enSix.length === 6;
        const hasValidBnSix = bnSix.length === 6;
        const chosen = hasValidBnSix
          ? normBn
          : hasValidEnSix
            ? normEn
            : normEn.english
              ? normEn
              : normBn;
        return {
          rawEnglish: rawEn,
          rawBangla: rawBn,
          normalized: chosen,
          hasValidSix: hasValidBnSix || hasValidEnSix,
        };
      };

      // Ultra-fast primary pass (1.0–1.5s typical on gemini-3.5-flash-lite with low thinking)
      let parsedPlate: PlateOcrPayload = {};
      try {
        parsedPlate = await runPlateOcr(
          'low',
          7_500,
          'Find and read any Bangladeshi number plate anywhere in the image. Return JSON.',
        );
      } catch {
        parsedPlate = {};
      }

      let reconciled = reconcilePlate(parsedPlate);

      // Wide-search recovery pass (medium thinking, 6.5s cap) if primary missed or lacked 6 digits
      if (!reconciled.normalized.english || !reconciled.hasValidSix) {
        try {
          const secondPass = await runPlateOcr(
            'medium',
            6_500,
            'Look VERY carefully across ALL regions of this photo (corners, bottom bumper, windshield, distant vehicle, or screen/monitor inside photo). Find ANY Bangladeshi Bangla or English vehicle number plate even if small, tilted, dusty, or off-center. Return JSON.',
          );
          const secondRec = reconcilePlate(secondPass);
          if (
            secondRec.normalized.english &&
            (secondRec.hasValidSix || !reconciled.hasValidSix)
          ) {
            parsedPlate = secondPass;
            reconciled = secondRec;
          }
        } catch {
          // Keep primary result
        }
      }

      const targetSheet = await sheetPromise;
      const access = evaluateEmailAccess(targetSheet, verified.email);
      if (!access.allowed) {
        res.status(403).json({
          code: 'EMAIL_BLOCKED',
          error:
            'দুঃখিত, আপনার ইমেইল অ্যাকাউন্টটি চ্যাটবট ব্যবহারের জন্য অনুমোদিত নয় (Blocked)।',
        });
        return;
      }

      const { rawBangla, normalized } = reconciled;
      // Never discard a valid 6-digit reading even if the model accidentally returned found=false
      const isFound = Boolean(
        normalized.english && (parsedPlate.found || reconciled.hasValidSix),
      );

      if (!isFound) {
        res.json({
          found: false,
          plateBangla: rawBangla,
          plateEnglish: '',
          plateShort: '',
          matches: [],
          suggestedPlates: [],
        });
        return;
      }

      const {
        scopedSheet,
        isTongiUser,
        isOtherBranchUser,
        isCentreAndShipmentOnly,
        stockTabName,
      } = scopeSheetForUser(targetSheet, verified.email);
      const lookupRes = lookupPartCards(scopedSheet, normalized.english, '', {
        allowTongiStock: !isCentreAndShipmentOnly && isTongiUser,
        allowCurrentStock:
          !isCentreAndShipmentOnly && !isTongiUser && !isOtherBranchUser,
        branchStockTabName:
          !isCentreAndShipmentOnly && isOtherBranchUser ? stockTabName : '',
      });

      // If exact match found 0 job cards, search All Open JobCard for close 1-digit (and confusable 2-digit same-district) matches
      const suggestedPlates: Array<{
        regNo: string;
        model: string;
        customer: string;
        jobCount: number;
      }> = [];

      const qSix = `${normalized.seriesDigits}${normalized.numberDigits}`;
      if (lookupRes.matches.length === 0 && qSix.length === 6) {
        const CONFUSABLE_PAIRS = new Set([
          '4-8', '8-4',
          '1-9', '9-1',
          '5-9', '9-5',
          '4-9', '9-4',
          '3-6', '6-3',
          '6-9', '9-6',
          '0-8', '8-0',
          '2-3', '3-2',
          '4-7', '7-4',
          '1-7', '7-1',
          '2-9', '9-2',
        ]);
        const jobTabs = getEffectiveSheetTabs(scopedSheet).filter((t) =>
          /all\s*open\s*job\s*card|open\s*job\s*card|\bjob\s*card\b/i.test(
            t.tabName.trim(),
          ),
        );
        const byCanonical = new Map<
          string,
          {
            regNo: string;
            model: string;
            customer: string;
            jobCount: number;
            distance: number;
            confusable: boolean;
            sameSeries: boolean;
            sameDistrict: boolean;
            sameClass: boolean;
          }
        >();

        for (const tab of jobTabs) {
          const hdrs = tab.headers.map((h) => h.trim());
          const regIdx = hdrs.findIndex((h) =>
            /veh\.?\s*reg|reg\.?\s*no|\breg\b/i.test(h),
          );
          if (regIdx === -1) continue;
          const modelIdx = hdrs.findIndex((h) => /^model$/i.test(h));
          const custIdx = hdrs.findIndex((h) => /customer/i.test(h));

          for (const row of tab.rows) {
            const cellReg = String(row[regIdx] ?? '').trim();
            if (!cellReg) continue;
            const cNorm = normalizeVehicleRegInfo(cellReg);
            const cSix = `${cNorm.seriesDigits}${cNorm.numberDigits}`;
            if (cSix.length !== 6) continue;

            const districtCompatible =
              !normalized.canonicalDistrict ||
              !cNorm.canonicalDistrict ||
              cNorm.canonicalDistrict === normalized.canonicalDistrict;
            if (!districtCompatible) continue;

            let diffCount = 0;
            let allConfusable = true;
            for (let i = 0; i < 6; i++) {
              if (qSix[i] !== cSix[i]) {
                diffCount++;
                if (!CONFUSABLE_PAIRS.has(`${qSix[i]}-${cSix[i]}`)) {
                  allConfusable = false;
                }
                if (diffCount > 2) break;
              }
            }
            if (diffCount === 0 || diffCount > 2) continue;
            // Only accept 2-digit differences when both digits are visually confusable Bangla pairs AND same district
            const hasExactDistrict =
              Boolean(normalized.canonicalDistrict) &&
              cNorm.canonicalDistrict === normalized.canonicalDistrict;
            if (diffCount === 2 && (!allConfusable || !hasExactDistrict)) {
              continue;
            }

            const key = `${cNorm.canonicalDistrict}-${cSix}`;
            const existing = byCanonical.get(key);
            if (existing) {
              existing.jobCount++;
            } else {
              byCanonical.set(key, {
                regNo: cNorm.english || cellReg,
                model: modelIdx >= 0 ? String(row[modelIdx] ?? '').trim() : '',
                customer: custIdx >= 0 ? String(row[custIdx] ?? '').trim() : '',
                jobCount: 1,
                distance: diffCount,
                confusable: allConfusable,
                sameSeries: cNorm.seriesDigits === normalized.seriesDigits,
                sameDistrict: hasExactDistrict,
                sameClass:
                  Boolean(normalized.vehicleClass) &&
                  cNorm.vehicleClass === normalized.vehicleClass,
              });
            }
          }
        }

        const rankedSuggestions = Array.from(byCanonical.values()).sort(
          (a, b) =>
            a.distance - b.distance ||
            Number(b.confusable) - Number(a.confusable) ||
            Number(b.sameSeries) - Number(a.sameSeries) ||
            Number(b.sameClass) - Number(a.sameClass) ||
            Number(b.sameDistrict) - Number(a.sameDistrict) ||
            b.jobCount - a.jobCount,
        );

        for (const s of rankedSuggestions.slice(0, 3)) {
          suggestedPlates.push({
            regNo: s.regNo,
            model: s.model,
            customer: s.customer,
            jobCount: s.jobCount,
          });
        }
      }

      res.json({
        found: true,
        plateBangla: rawBangla,
        plateEnglish: normalized.english,
        plateShort: normalized.shortAlias,
        district: normalized.canonicalDistrict,
        vehicleClass: normalized.vehicleClass,
        seriesDigits: normalized.seriesDigits,
        numberDigits: normalized.numberDigits,
        matches: lookupRes.matches,
        suggestedPlates,
      });
    } catch (err: any) {
      res.status(500).json({
        error:
          err?.message ||
          'নম্বর প্লেট স্ক্যান করতে সমস্যা হয়েছে। অনুগ্রহ করে আবার চেষ্টা করুন।',
      });
    }
  });

  app.post('/api/sheet/job-card-items', async (req: Request, res: Response) => {
    const verified = await verifyFirebaseIdToken(req);
    if (!verified) {
      res.status(401).json({
        code: 'AUTH_REQUIRED',
        error: 'চ্যাটবট ব্যবহার করতে অনুগ্রহ করে আগে Google দিয়ে Sign In করুন।',
      });
      return;
    }

    const rawJobCardNo = String(req.body?.jobCardNo ?? '').trim();
    const sheetId =
      typeof req.body?.sheetId === 'string' ? req.body.sheetId.trim() : '';
    const gid =
      typeof req.body?.gid === 'string' ? req.body.gid.trim() : null;

    const normalizeJcKey = (raw: string): string =>
      String(raw ?? '')
        .replace(/^#|^jc\s*#?\s*/i, '')
        .trim();

    const targetJc = normalizeJcKey(rawJobCardNo);
    if (!targetJc) {
      res.status(400).json({ error: 'Job Card No is required.' });
      return;
    }

    const parseJcNum = (val: string): number | null => {
      const cleaned = normalizeJcKey(val).replace(/,/g, '');
      if (!cleaned) return null;
      if (!/^\d+(?:\.\d+)?$/.test(cleaned)) return null;
      const n = Number(cleaned);
      return Number.isFinite(n) ? n : null;
    };

    const targetJcNum = parseJcNum(targetJc);

    const findIssueReportTab = (sheet: SheetState) =>
      getEffectiveSheetTabs(sheet).find((t) =>
        /issue\s*report/i.test(t.tabName.trim()),
      );

    try {
      let targetSheet =
        !sheetId && getTotalRowCount(activeSheet) > 0
          ? activeSheet
          : await resolveTargetSheet(sheetId ? { sheetId, gid } : undefined, false);

      const access = evaluateEmailAccess(targetSheet, verified.email);
      if (!access.allowed) {
        res.status(403).json({
          code: 'EMAIL_BLOCKED',
          error:
            'দুঃখিত, আপনার ইমেইল অ্যাকাউন্টটি চ্যাটবট ব্যবহারের জন্য অনুমোদিত নয় (Blocked)।',
        });
        return;
      }

      let { scopedSheet, isCentreAndShipmentOnly } = scopeSheetForUser(
        targetSheet,
        verified.email,
      );
      if (isCentreAndShipmentOnly) {
        res.status(403).json({
          code: 'RESTRICTED_SCOPE',
          error:
            'দুঃখিত, আপনার অ্যাকাউন্টে শুধুমাত্র Centre Wise Information এবং Shipment Information দেখার অনুমতি আছে।',
        });
        return;
      }
      let issueTab = findIssueReportTab(scopedSheet);

      if (!issueTab && inFlightPublicRefresh) {
        await inFlightPublicRefresh;
        targetSheet = sheetId
          ? await ensurePublicSheetById(sheetId, gid)
          : activeSheet;
        scopedSheet = scopeSheetForUser(targetSheet, verified.email).scopedSheet;
        issueTab = findIssueReportTab(scopedSheet);
      }

      if (!issueTab && Date.now() - lastPublicRefreshMs > 5_000) {
        targetSheet = await resolveTargetSheet(
          sheetId ? { sheetId, gid } : undefined,
          true,
        );
        scopedSheet = scopeSheetForUser(targetSheet, verified.email).scopedSheet;
        issueTab = findIssueReportTab(scopedSheet);
      }

      if (!issueTab) {
        res.json({
          jobCardNo: targetJc,
          tabName: 'Issue Report',
          issueDate: '',
          items: [],
          totalQty: 0,
          totalAmount: 0,
        });
        return;
      }

      const headers = issueTab.headers.map((h) => h.trim());
      const findIdx = (patterns: RegExp[]): number => {
        for (const pat of patterns) {
          const i = headers.findIndex((h) => pat.test(h));
          if (i !== -1) return i;
        }
        return -1;
      };

      const jcIdx = findIdx([/^job\s*card\s*no\.?$/i, /job\s*card/i]);
      if (jcIdx === -1) {
        res.json({
          jobCardNo: targetJc,
          tabName: issueTab.tabName,
          issueDate: '',
          items: [],
          totalQty: 0,
          totalAmount: 0,
        });
        return;
      }

      const slIdx = findIdx([/^sl\.?$/i]);
      const purchaseTypeIdx = findIdx([/^purchase\s*type$/i]);
      const itemCodeIdx = findIdx([/^item\s*code$/i, /item\s*code|part/i]);
      const descIdx = findIdx([/^description$/i, /^desc/i]);
      const addlDescIdx = findIdx([/add'?l\s*desc/i, /additional\s*desc/i]);
      const groupIdx = findIdx([/^group$/i]);
      const issueDateIdx = findIdx([/^issue\s*date$/i, /date/i]);
      const issueTypeIdx = findIdx([/^issue\s*type$/i]);
      const qtyIdx = findIdx([/^qty$/i, /quantity/i]);
      const unitPriceIdx = findIdx([/^unit\s*price$/i, /price|rate/i]);
      const amountIdx = findIdx([/^amount$/i, /^amt$/i]);

      const readCell = (row: string[], idx: number): string =>
        idx >= 0 ? String(row[idx] ?? '').trim() : '';

      const parseNum = (val: string): number => {
        const n = Number(String(val || '').replace(/,/g, '').trim());
        return Number.isFinite(n) ? n : 0;
      };

      const items: Array<{
        sl: string;
        purchaseType: string;
        itemCode: string;
        description: string;
        addlDescription: string;
        group: string;
        issueDate: string;
        issueType: string;
        qty: string;
        unitPrice: string;
        amount: string;
      }> = [];

      let totalQty = 0;
      let totalAmount = 0;
      let firstIssueDate = '';

      for (const row of issueTab.rows) {
        const rowJcRaw = readCell(row, jcIdx);
        if (!rowJcRaw) continue;
        const rowJcNorm = normalizeJcKey(rowJcRaw);
        const rowJcNum = parseJcNum(rowJcNorm);

        const isMatch =
          rowJcNorm.toLowerCase() === targetJc.toLowerCase() ||
          (targetJcNum !== null && rowJcNum !== null && targetJcNum === rowJcNum);
        if (!isMatch) continue;

        const qty = readCell(row, qtyIdx);
        const unitPrice = readCell(row, unitPriceIdx);
        const amount = readCell(row, amountIdx);
        const issueDate = readCell(row, issueDateIdx);
        if (!firstIssueDate && issueDate) firstIssueDate = issueDate;

        totalQty += parseNum(qty);
        totalAmount += parseNum(amount);

        items.push({
          sl: readCell(row, slIdx),
          purchaseType: readCell(row, purchaseTypeIdx),
          itemCode: readCell(row, itemCodeIdx),
          description: readCell(row, descIdx),
          addlDescription: readCell(row, addlDescIdx),
          group: readCell(row, groupIdx),
          issueDate,
          issueType: readCell(row, issueTypeIdx),
          qty,
          unitPrice,
          amount,
        });
      }

      res.json({
        jobCardNo: targetJc,
        tabName: issueTab.tabName,
        issueDate: firstIssueDate,
        items,
        totalQty: Math.round(totalQty * 100) / 100,
        totalAmount: Math.round(totalAmount * 100) / 100,
      });
    } catch (err: any) {
      res.status(500).json({
        error:
          err?.message ||
          'Issue Report থেকে তথ্য আনতে সমস্যা হয়েছে। অনুগ্রহ করে আবার চেষ্টা করুন।',
      });
    }
  });

  app.post('/api/chat-auth/verify', async (req: Request, res: Response) => {
    const verified = await verifyFirebaseIdToken(req);
    if (!verified) {
      res.status(401).json({
        allowed: false,
        code: 'AUTH_REQUIRED',
        error: 'চ্যাটবট ব্যবহার করতে অনুগ্রহ করে Google দিয়ে Sign In করুন।',
      });
      return;
    }

    const sheetId =
      typeof req.body?.sheetId === 'string' ? req.body.sheetId.trim() : '';
    const gid =
      typeof req.body?.gid === 'string' ? req.body.gid.trim() : null;
    const isNewSession = Boolean(req.body?.isNewSession);

    let targetSheet = activeSheet;
    try {
      if (sheetId) {
        const resolvePromise = resolveTargetSheet({ sheetId, gid }, false);
        targetSheet = await Promise.race([
          resolvePromise,
          new Promise<SheetState>((resolve) =>
            setTimeout(() => resolve(activeSheet), 1500),
          ),
        ]);
      } else if (getTotalRowCount(activeSheet) === 0) {
        // Don't block login for 10s on cold starts — warm in background and return fast
        const warmPromise = resolveTargetSheet(undefined, false);
        targetSheet = await Promise.race([
          warmPromise,
          new Promise<SheetState>((resolve) =>
            setTimeout(() => resolve(activeSheet), 1500),
          ),
        ]);
      } else if (Date.now() - lastPublicRefreshMs >= 60_000) {
        void refreshPublicSheetIfNeeded(false);
      }
    } catch {
      targetSheet = activeSheet;
    }

    const access = evaluateEmailAccess(targetSheet, verified.email);
    if (!access.allowed) {
      res.status(403).json({
        allowed: false,
        email: verified.email,
        code: 'EMAIL_BLOCKED',
        error:
          'দুঃখিত, এই ইমেইল অ্যাকাউন্টটি অ্যাডমিন দ্বারা চ্যাটবট ব্যবহারের জন্য বন্ধ (Blocked) করা হয়েছে। অনুগ্রহ করে অ্যাডমিনের সাথে যোগাযোগ করুন।',
      });
      return;
    }

    const staffDirectory = buildStaffDirectory(targetSheet);
    const staffLocationDirectory = buildStaffLocationDirectory(targetSheet);
    const userLocation =
      staffLocationDirectory[verified.email.toLowerCase()] || '';
    const resolvedName =
      staffDirectory[verified.email.toLowerCase()] ||
      verified.displayName ||
      verified.email.split('@')[0] ||
      'User';

    if (isNewSession && chatUsersWebhookUrl) {
      void fetch(chatUsersWebhookUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: resolvedName,
          email: verified.email,
          status: 'Allowed',
          loginAt: new Date().toISOString(),
        }),
      }).catch(() => {});
    }

    res.json({
      allowed: true,
      email: verified.email,
      name: resolvedName,
      location: userLocation,
      staffDirectory,
      staffLocationDirectory,
    });
  });

  app.post('/api/admin/webhook', async (req: Request, res: Response) => {
    if (!verifyAdminSession(req)) {
      res.status(401).json({ error: 'Admin login required.' });
      return;
    }
    const verified = await verifyFirebaseIdToken(req);
    if (!verified) {
      res.status(401).json({ error: 'Authentication required.' });
      return;
    }
    if (verified.email.toLowerCase() !== ADMIN_EMAIL) {
      res.status(403).json({ error: 'Admin permission required.' });
      return;
    }

    const rawUrl = String(req.body?.webhookUrl ?? '').trim();
    if (rawUrl) {
      try {
        const parsed = new URL(rawUrl);
        if (
          parsed.protocol !== 'https:' ||
          parsed.hostname !== 'script.google.com'
        ) {
          res.status(400).json({
            error:
              'Please enter a valid https://script.google.com/macros/s/... Web App URL.',
          });
          return;
        }
      } catch {
        res.status(400).json({ error: 'Invalid webhook URL.' });
        return;
      }
    }

    chatUsersWebhookUrl = rawUrl;
    savePersistedState();
    res.json({ ok: true, hasWebhook: Boolean(chatUsersWebhookUrl) });
  });

  app.get('/api/panchagar/order-analysis', async (req: Request, res: Response) => {
    const verified = await verifyFirebaseIdToken(req);
    if (!verified) {
      res.status(401).json({ error: 'Authentication required.' });
      return;
    }

    await refreshPublicSheetIfNeeded();
    const access = evaluateEmailAccess(activeSheet, verified.email);
    if (!access.allowed) {
      res.status(403).json({ error: 'Email is not permitted.' });
      return;
    }

    const { scopedSheet, isTongiUser, isOtherBranchUser } = scopeSheetForUser(
      activeSheet,
      verified.email,
      botConfig.enableAllModelPartsAnalysis === false,
    );
    if (isTongiUser || isOtherBranchUser) {
      res.status(403).json({
        error: 'All (Model & Parts) analysis is restricted to PTS-A Panchagar.',
      });
      return;
    }

    if (botConfig.enableAllModelPartsAnalysis === false) {
      res.json({ active: false, reason: 'disabled', analysis: null });
      return;
    }

    const analysis = analyzePanchagarOrderNeeds(scopedSheet);
    if (!analysis) {
      res.json({ active: false, reason: 'tab_missing', analysis: null });
      return;
    }

    res.json({ active: true, analysis });
  });

  app.post('/api/chat', async (req: Request, res: Response) => {
    const verified = await verifyFirebaseIdToken(req);
    if (!verified) {
      res.status(401).json({
        code: 'AUTH_REQUIRED',
        error: 'চ্যাটবট ব্যবহার করতে অনুগ্রহ করে আগে Google দিয়ে Sign In করুন।',
      });
      return;
    }

    const message = String(req.body?.message ?? '').trim();
    const rawHistory = Array.isArray(req.body?.history) ? req.body.history : [];
    const history = rawHistory.slice(-6);
    const sheetId =
      typeof req.body?.sheetId === 'string' ? req.body.sheetId.trim() : '';
    const gid =
      typeof req.body?.gid === 'string' ? req.body.gid.trim() : null;

    if (!message) {
      res.status(400).json({ error: 'Message text is required.' });
      return;
    }
    if (message.length > 1500) {
      res.status(400).json({ error: 'Message exceeds 1500 character limit.' });
      return;
    }

    try {
      const targetSheet = await resolveTargetSheet(
        sheetId ? { sheetId, gid } : undefined,
      );
      const access = evaluateEmailAccess(targetSheet, verified.email);
      if (!access.allowed) {
        res.status(403).json({
          code: 'EMAIL_BLOCKED',
          error:
            'দুঃখিত, আপনার ইমেইল অ্যাকাউন্টটি চ্যাটবট ব্যবহারের জন্য অনুমোদিত নয় (Blocked)। অনুগ্রহ করে অ্যাডমিনের সাথে যোগাযোগ করুন।',
        });
        return;
      }

      const cashflowHistory = sanitizeCashFlowHistory(req.body?.cashflowHistory);
      const result = await generateChatReply(
        message,
        history,
        sheetId ? { sheetId, gid } : undefined,
        verified.email,
        cashflowHistory,
      );
      res.json(result);
    } catch (err: any) {
      console.error('Gemini chat error:', err);
      const rawMsg = String(err?.message || '');
      const isTimeout =
        err?.name === 'AbortError' ||
        err?.name === 'TimeoutError' ||
        err?.status === 504 ||
        rawMsg.includes('CHAT_TIMEOUT') ||
        /abort|timed?\s*out/i.test(rawMsg);
      const isQuota =
        err?.status === 429 ||
        rawMsg.includes('429') ||
        rawMsg.includes('RESOURCE_EXHAUSTED');
      const isUnavailable =
        err?.status === 503 ||
        rawMsg.includes('503') ||
        rawMsg.includes('UNAVAILABLE') ||
        rawMsg.includes('high demand');
      const isAuth =
        err?.status === 401 ||
        err?.status === 403 ||
        rawMsg.includes('API_KEY_INVALID') ||
        rawMsg.includes('PERMISSION_DENIED') ||
        /api\s*key/i.test(rawMsg);

      if (isTimeout) {
        res.status(504).json({
          code: 'HTTP_504_TIMEOUT',
          error:
            'উত্তর পেতে সময় বেশি লাগছে (১ মিনিটের সীমা পূর্ণ হয়েছে)। অনুগ্রহ করে আবার চেষ্টা করুন।',
        });
        return;
      }

      if (isQuota) {
        res.status(429).json({
          code: 'HTTP_429_QUOTA',
          error:
            'দৈনিক ফ্রি কোটা (Free Tier limit) শেষ হয়ে গেছে। অনুগ্রহ করে কিছুক্ষণ পর আবার চেষ্টা করুন অথবা AI Studio-র Settings > Secrets থেকে বিলিং-যুক্ত API Key ব্যবহার করুন।',
        });
        return;
      }

      if (isUnavailable) {
        res.status(503).json({
          code: 'HTTP_503_UNAVAILABLE',
          error:
            'এই মুহূর্তে AI সার্ভারে চাপ বেশি আছে। অনুগ্রহ করে কয়েক সেকেন্ড পর আবার চেষ্টা করুন।',
        });
        return;
      }

      if (isAuth) {
        res.status(403).json({
          code: 'HTTP_403_API_KEY',
          error:
            'Gemini API Key সঠিক নয় বা অনুমোদিত নয়। অনুগ্রহ করে Settings > Secrets চেক করুন।',
        });
        return;
      }

      res.status(500).json({
        code: `HTTP_${Number(err?.status) || 500}`,
        error: rawMsg || 'Failed to generate reply from Gemini.',
      });
    }
  });

  app.use(
    '/api',
    (
      err: any,
      _req: Request,
      res: Response,
      _next: express.NextFunction,
    ) => {
      const status = Number(err?.status || err?.statusCode) || 500;
      res.status(status).json({
        code: `HTTP_${status}`,
        error: err?.message || 'Unexpected server error.',
      });
    },
  );

  const isRunningUnderTsx =
    process.execArgv.some((arg) => arg.includes('tsx')) ||
    process.env.npm_lifecycle_event === 'dev';
  const distDir = path.resolve(__dirname, 'dist');
  const distIndexHtml = path.resolve(distDir, 'index.html');
  const isDevMode =
    process.env.NODE_ENV !== 'production' &&
    (isRunningUnderTsx || !fs.existsSync(distIndexHtml));

  if (isDevMode) {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    app.use(express.static(distDir));
    app.get('*', (_req: Request, res: Response) => {
      res.sendFile(distIndexHtml);
    });
  }

  const PORT = Number(process.env.PORT) || 3000;
  app.listen(PORT, '0.0.0.0', () => {
    console.log(`SheetBot server listening on http://0.0.0.0:${PORT}`);
    void getSecureTokenCerts(true);
    void refreshPublicSheetIfNeeded(true);
  });
}

process.on('unhandledRejection', (reason) => {
  console.error('Unhandled promise rejection:', reason);
});

startServer().catch((err) => {
  console.error('Failed to start server:', err);
  process.exit(1);
});
