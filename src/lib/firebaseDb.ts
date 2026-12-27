import type { User } from 'firebase/auth';
import {
  collection,
  deleteDoc,
  doc,
  getDoc,
  getDocs,
  increment,
  limit,
  onSnapshot,
  orderBy,
  query,
  serverTimestamp,
  setDoc,
  Timestamp,
  updateDoc,
} from 'firebase/firestore';
import type { BotConfig, CashFlowEntry } from '../types';
import { auth, db } from './firebaseAuth';

export enum OperationType {
  CREATE = 'create',
  UPDATE = 'update',
  DELETE = 'delete',
  LIST = 'list',
  GET = 'get',
  WRITE = 'write',
}

export interface FirestoreErrorInfo {
  error: string;
  operationType: OperationType;
  path: string | null;
  authInfo: {
    userId?: string | null;
    email?: string | null;
    emailVerified?: boolean | null;
    isAnonymous?: boolean | null;
    tenantId?: string | null;
    providerInfo?: {
      providerId?: string | null;
      email?: string | null;
    }[];
  };
}

export function handleFirestoreError(
  error: unknown,
  operationType: OperationType,
  path: string | null,
): never {
  const errInfo: FirestoreErrorInfo = {
    error: error instanceof Error ? error.message : String(error),
    authInfo: {
      userId: auth.currentUser?.uid,
      email: auth.currentUser?.email,
      emailVerified: auth.currentUser?.emailVerified,
      isAnonymous: auth.currentUser?.isAnonymous,
      tenantId: auth.currentUser?.tenantId,
      providerInfo:
        auth.currentUser?.providerData?.map((provider) => ({
          providerId: provider.providerId,
          email: provider.email,
        })) || [],
    },
    operationType,
    path,
  };
  console.error('Firestore Error: ', JSON.stringify(errInfo));
  throw new Error(JSON.stringify(errInfo));
}

export interface ChatUserRecord {
  uid: string;
  email: string;
  displayName: string;
  photoUrl?: string;
  loginCount: number;
  firstLoginAt: Date | null;
  lastLoginAt: Date | null;
}

function toDateValue(val: unknown): Date | null {
  if (val instanceof Timestamp) {
    return val.toDate();
  }
  if (val && typeof (val as any).toDate === 'function') {
    return (val as any).toDate();
  }
  return null;
}

export async function recordVisitorSignIn(
  user: User,
  resolvedDisplayName?: string,
): Promise<void> {
  if (!user.uid || !user.email || !user.emailVerified) {
    return;
  }

  const docPath = `chat_users/${user.uid}`;
  const ref = doc(db, 'chat_users', user.uid);
  const safeDisplayName = (
    resolvedDisplayName?.trim() ||
    user.displayName?.trim() ||
    user.email.split('@')[0] ||
    'User'
  ).slice(0, 160);
  const safePhotoUrl = user.photoURL?.trim()
    ? user.photoURL.trim().slice(0, 500)
    : undefined;

  let existsSnap = false;
  try {
    const snap = await getDoc(ref);
    existsSnap = snap.exists();
  } catch (error) {
    handleFirestoreError(error, OperationType.GET, docPath);
  }

  if (!existsSnap) {
    const payload: Record<string, unknown> = {
      uid: user.uid,
      email: user.email,
      displayName: safeDisplayName,
      loginCount: 1,
      firstLoginAt: serverTimestamp(),
      lastLoginAt: serverTimestamp(),
    };
    if (safePhotoUrl) {
      payload.photoUrl = safePhotoUrl;
    }
    try {
      await setDoc(ref, payload);
    } catch (error) {
      handleFirestoreError(error, OperationType.CREATE, docPath);
    }
  } else {
    const updatePayload: Record<string, unknown> = {
      displayName: safeDisplayName,
      loginCount: increment(1),
      lastLoginAt: serverTimestamp(),
    };
    if (safePhotoUrl) {
      updatePayload.photoUrl = safePhotoUrl;
    }
    try {
      await updateDoc(ref, updatePayload);
    } catch (error) {
      handleFirestoreError(error, OperationType.UPDATE, docPath);
    }
  }
}

export function subscribeChatUsers(
  onData: (users: ChatUserRecord[]) => void,
  onError?: (err: Error) => void,
): () => void {
  const path = 'chat_users';
  const q = query(collection(db, path), orderBy('lastLoginAt', 'desc'));
  return onSnapshot(
    q,
    (snapshot) => {
      const records: ChatUserRecord[] = snapshot.docs.map((d) => {
        const data = d.data();
        return {
          uid: String(data.uid || d.id),
          email: String(data.email || ''),
          displayName: String(data.displayName || ''),
          ...(typeof data.photoUrl === 'string' && data.photoUrl
            ? { photoUrl: data.photoUrl }
            : {}),
          loginCount:
            typeof data.loginCount === 'number' ? data.loginCount : 1,
          firstLoginAt: toDateValue(data.firstLoginAt),
          lastLoginAt: toDateValue(data.lastLoginAt),
        };
      });
      onData(records);
    },
    (error) => {
      try {
        handleFirestoreError(error, OperationType.LIST, path);
      } catch (wrappedErr: any) {
        onError?.(wrappedErr);
      }
    },
  );
}

export async function deleteChatUser(uid: string): Promise<void> {
  const safeUid = uid.trim();
  if (!safeUid || !/^[a-zA-Z0-9_-]{1,128}$/.test(safeUid)) {
    throw new Error('Invalid user ID.');
  }
  const path = `chat_users/${safeUid}`;
  try {
    await deleteDoc(doc(db, 'chat_users', safeUid));
  } catch (error) {
    handleFirestoreError(error, OperationType.DELETE, path);
  }
}

export async function getSheetSyncSetting(): Promise<{
  webhookUrl: string;
} | null> {
  const path = 'settings/sheetSync';
  try {
    const snap = await getDoc(doc(db, 'settings', 'sheetSync'));
    if (!snap.exists()) return null;
    const data = snap.data();
    return {
      webhookUrl: typeof data.webhookUrl === 'string' ? data.webhookUrl : '',
    };
  } catch (error) {
    handleFirestoreError(error, OperationType.GET, path);
  }
}

export async function saveSheetSyncSetting(params: {
  uid: string;
  webhookUrl?: string;
}): Promise<void> {
  const path = 'settings/sheetSync';
  const payload: Record<string, unknown> = {
    updatedBy: params.uid,
    lastSheetSyncAt: serverTimestamp(),
  };
  if (params.webhookUrl !== undefined) {
    payload.webhookUrl = params.webhookUrl.trim().slice(0, 500);
  }
  try {
    await setDoc(doc(db, 'settings', 'sheetSync'), payload);
  } catch (error) {
    handleFirestoreError(error, OperationType.WRITE, path);
  }
}

export interface StoredCashFlowRecord extends CashFlowEntry {
  enteredByUid: string;
  createdAtDate: Date | null;
}

function mapCashFlowDoc(id: string, data: Record<string, any>): StoredCashFlowRecord {
  const dt = toDateValue(data.createdAt);
  return {
    id: String(data.id || id),
    date: String(data.date || ''),
    description: String(data.description || ''),
    category: String(data.category || 'Other'),
    credit: typeof data.credit === 'number' ? data.credit : 0,
    debit: typeof data.debit === 'number' ? data.debit : 0,
    enteredBy: String(data.enteredBy || ''),
    enteredByEmail: String(data.enteredByEmail || ''),
    enteredByUid: String(data.enteredByUid || ''),
    rawNote: String(data.rawNote || ''),
    sheetSynced: Boolean(data.sheetSynced),
    createdAt: dt ? dt.toISOString() : undefined,
    createdAtDate: dt,
  };
}

export async function saveCashFlowEntries(
  user: User,
  entries: CashFlowEntry[],
): Promise<void> {
  if (!user.uid || !user.email || !user.emailVerified || entries.length === 0) {
    return;
  }

  for (const entry of entries) {
    const safeId = entry.id.replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 128);
    if (!safeId) continue;
    const credit = Number.isFinite(entry.credit) && entry.credit > 0 ? Math.min(100000000, entry.credit) : 0;
    const debit = Number.isFinite(entry.debit) && entry.debit > 0 ? Math.min(100000000, entry.debit) : 0;
    if (credit === 0 && debit === 0) continue;

    const docPath = `cashflow_entries/${safeId}`;
    const payload = {
      id: safeId,
      date: (entry.date || '').trim().slice(0, 40) || new Date().toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: 'numeric' }).replace(/ /g, '-'),
      description: (entry.description || '').trim().slice(0, 300) || 'Cash entry',
      category: (entry.category || '').trim().slice(0, 60) || (credit > 0 ? 'Cash Received' : 'Other'),
      credit,
      debit,
      enteredBy: (entry.enteredBy || user.displayName || user.email.split('@')[0] || 'User').trim().slice(0, 160),
      enteredByEmail: user.email,
      enteredByUid: user.uid,
      rawNote: (entry.rawNote || '').trim().slice(0, 1500) || 'Cash@ entry',
      sheetSynced: Boolean(entry.sheetSynced),
      createdAt: serverTimestamp(),
    };

    try {
      await setDoc(doc(db, 'cashflow_entries', safeId), payload);
    } catch (error) {
      handleFirestoreError(error, OperationType.CREATE, docPath);
    }
  }
}

export async function fetchCashFlowEntries(maxRows = 250): Promise<StoredCashFlowRecord[]> {
  const path = 'cashflow_entries';
  try {
    const q = query(
      collection(db, path),
      orderBy('createdAt', 'desc'),
      limit(Math.max(1, Math.min(500, maxRows))),
    );
    const snap = await getDocs(q);
    return snap.docs.map((d) => mapCashFlowDoc(d.id, d.data()));
  } catch (error) {
    handleFirestoreError(error, OperationType.LIST, path);
  }
}

export function subscribeCashFlowEntries(
  onData: (rows: StoredCashFlowRecord[]) => void,
  onError?: (err: Error) => void,
): () => void {
  const path = 'cashflow_entries';
  const q = query(collection(db, path), orderBy('createdAt', 'desc'), limit(300));
  return onSnapshot(
    q,
    (snapshot) => {
      onData(snapshot.docs.map((d) => mapCashFlowDoc(d.id, d.data())));
    },
    (error) => {
      try {
        handleFirestoreError(error, OperationType.LIST, path);
      } catch (wrappedErr: any) {
        onError?.(wrappedErr);
      }
    },
  );
}

export async function markCashFlowEntriesSynced(ids: string[]): Promise<void> {
  for (const rawId of ids) {
    const safeId = rawId.trim();
    if (!safeId || !/^[a-zA-Z0-9_-]{1,128}$/.test(safeId)) continue;
    const path = `cashflow_entries/${safeId}`;
    try {
      await updateDoc(doc(db, 'cashflow_entries', safeId), {
        sheetSynced: true,
      });
    } catch (error) {
      handleFirestoreError(error, OperationType.UPDATE, path);
    }
  }
}

export interface PublicBotConfigRecord {
  businessName: string;
  botName: string;
  replyLanguage: BotConfig['replyLanguage'];
  fallbackMessage: string;
}

const VALID_REPLY_LANGS = new Set<BotConfig['replyLanguage']>([
  'auto',
  'bn',
  'banglish',
  'en',
]);

export async function getPublicBotConfig(): Promise<PublicBotConfigRecord | null> {
  const path = 'public_config/bot';
  try {
    const snap = await getDoc(doc(db, 'public_config', 'bot'));
    if (!snap.exists()) return null;
    const data = snap.data();
    const businessName =
      typeof data.businessName === 'string' ? data.businessName.trim() : '';
    const botName =
      typeof data.botName === 'string' ? data.botName.trim() : '';
    const replyLanguage = VALID_REPLY_LANGS.has(data.replyLanguage)
      ? (data.replyLanguage as BotConfig['replyLanguage'])
      : 'auto';
    const fallbackMessage =
      typeof data.fallbackMessage === 'string'
        ? data.fallbackMessage.trim()
        : '';
    if (!botName) return null;
    return {
      businessName: businessName || botName,
      botName,
      replyLanguage,
      fallbackMessage,
    };
  } catch (error) {
    handleFirestoreError(error, OperationType.GET, path);
  }
}

export async function savePublicBotConfig(
  uid: string,
  config: BotConfig,
): Promise<void> {
  const safeUid = uid.trim();
  if (!safeUid || !/^[a-zA-Z0-9_-]{1,128}$/.test(safeUid)) {
    throw new Error('Invalid admin user ID.');
  }
  const businessName = (config.businessName || config.botName || 'Tata Spare Parts')
    .trim()
    .slice(0, 100);
  const botName = (config.botName || config.businessName || 'Tata Spare Parts')
    .trim()
    .slice(0, 100);
  const replyLanguage: BotConfig['replyLanguage'] = VALID_REPLY_LANGS.has(
    config.replyLanguage,
  )
    ? config.replyLanguage
    : 'auto';
  const fallbackMessage = (
    config.fallbackMessage ||
    'দুঃখিত, এই তথ্যটি আমাদের Google Sheet-এ খুঁজে পাওয়া যায়নি।'
  )
    .trim()
    .slice(0, 1000);

  const path = 'public_config/bot';
  try {
    await setDoc(doc(db, 'public_config', 'bot'), {
      businessName: businessName || 'Tata Spare Parts',
      botName: botName || 'Tata Spare Parts',
      replyLanguage,
      fallbackMessage:
        fallbackMessage ||
        'দুঃখিত, এই তথ্যটি আমাদের Google Sheet-এ খুঁজে পাওয়া যায়নি।',
      updatedBy: safeUid,
      updatedAt: serverTimestamp(),
    });
  } catch (error) {
    handleFirestoreError(error, OperationType.WRITE, path);
  }
}
