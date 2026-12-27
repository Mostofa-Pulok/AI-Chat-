import { initializeApp } from 'firebase/app';
import {
  getAuth,
  signInWithPopup,
  GoogleAuthProvider,
  onAuthStateChanged,
  User,
} from 'firebase/auth';
import { getFirestore } from 'firebase/firestore';
import firebaseConfig from '../../firebase-applet-config.json';

const app = initializeApp(firebaseConfig);
export const auth = getAuth(app);
export const db = getFirestore(app, firebaseConfig.firestoreDatabaseId);

export const SHEETS_SCOPES = ['https://www.googleapis.com/auth/spreadsheets'];

const provider = new GoogleAuthProvider();
provider.setCustomParameters({ prompt: 'select_account' });
for (const scope of SHEETS_SCOPES) {
  provider.addScope(scope);
}

let isSigningIn = false;
let cachedAccessToken: string | null = null;

export const initAuth = (
  onAuthSuccess?: (user: User, token: string) => void,
  onAuthFailure?: (user: User | null) => void,
) => {
  return onAuthStateChanged(auth, (user: User | null) => {
    if (user) {
      if (cachedAccessToken) {
        onAuthSuccess?.(user, cachedAccessToken);
      } else if (!isSigningIn) {
        cachedAccessToken = null;
        onAuthFailure?.(user);
      }
    } else {
      cachedAccessToken = null;
      onAuthFailure?.(null);
    }
  });
};

export const googleSignIn = async (): Promise<{
  user: User;
  accessToken: string;
} | null> => {
  try {
    isSigningIn = true;
    const result = await signInWithPopup(auth, provider);
    const credential = GoogleAuthProvider.credentialFromResult(result);
    if (!credential?.accessToken) {
      throw new Error('Could not obtain Google Sheets access token.');
    }
    cachedAccessToken = credential.accessToken;
    return { user: result.user, accessToken: cachedAccessToken };
  } finally {
    isSigningIn = false;
  }
};

export const subscribeToAuthUser = (
  onChange: (user: User | null, authReady: boolean) => void,
) => {
  return onAuthStateChanged(auth, (user: User | null) => {
    onChange(user, true);
  });
};

const quickProfileProvider = new GoogleAuthProvider();
const switchProfileProvider = new GoogleAuthProvider();
switchProfileProvider.setCustomParameters({ prompt: 'select_account' });

export const googleProfileSignIn = async (
  forceAccountSelect = false,
): Promise<User | null> => {
  try {
    isSigningIn = true;
    const result = await signInWithPopup(
      auth,
      forceAccountSelect ? switchProfileProvider : quickProfileProvider,
    );
    return result.user;
  } finally {
    isSigningIn = false;
  }
};

export const getAccessToken = (): string | null => {
  return cachedAccessToken;
};

export const logoutGoogle = async () => {
  await auth.signOut();
  cachedAccessToken = null;
};

export function extractSpreadsheetId(input: string): string | null {
  const trimmed = input.trim();
  if (!trimmed) return null;

  if (/^[a-zA-Z0-9_-]{15,80}$/.test(trimmed)) {
    return trimmed;
  }

  try {
    const url = new URL(trimmed);
    const match = url.pathname.match(/\/spreadsheets\/d\/([a-zA-Z0-9_-]+)/);
    if (match?.[1]) {
      return match[1];
    }
  } catch {
    return null;
  }
  return null;
}

export interface SpreadsheetMetadata {
  title: string;
  tabs: Array<{ sheetId: number; title: string }>;
}

export async function fetchSpreadsheetMetadata(
  spreadsheetId: string,
  accessToken: string,
): Promise<SpreadsheetMetadata> {
  const url = `https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(
    spreadsheetId,
  )}?fields=properties.title,sheets.properties(sheetId,title)`;

  const res = await fetch(url, {
    headers: { Authorization: `Bearer ${accessToken}` },
  });

  if (!res.ok) {
    const errBody = await res.json().catch(() => ({}));
    const message =
      errBody?.error?.message ||
      `Google Sheets API returned HTTP ${res.status}`;
    throw new Error(message);
  }

  const data = await res.json();
  return {
    title: data?.properties?.title || 'Untitled Spreadsheet',
    tabs: (data?.sheets || []).map((s: any) => ({
      sheetId: s?.properties?.sheetId ?? 0,
      title: s?.properties?.title || 'Sheet1',
    })),
  };
}

export async function fetchSheetTabValues(
  spreadsheetId: string,
  tabTitle: string,
  accessToken: string,
): Promise<{ headers: string[]; rows: string[][] }> {
  const escapedTab = `'${tabTitle.replace(/'/g, "''")}'`;
  const url = `https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(
    spreadsheetId,
  )}/values/${encodeURIComponent(escapedTab)}`;

  const res = await fetch(url, {
    headers: { Authorization: `Bearer ${accessToken}` },
  });

  if (!res.ok) {
    const errBody = await res.json().catch(() => ({}));
    const message =
      errBody?.error?.message ||
      `Failed to read tab "${tabTitle}" (HTTP ${res.status})`;
    throw new Error(message);
  }

  const data = await res.json();
  const values: string[][] = Array.isArray(data?.values) ? data.values : [];
  if (values.length === 0) {
    return { headers: [], rows: [] };
  }

  const headers = values[0].map((cell, idx) => {
    const val = String(cell ?? '').trim();
    return val || `Column ${idx + 1}`;
  });

  const rows = values.slice(1).map((row) =>
    headers.map((_, colIdx) => String(row[colIdx] ?? '').trim()),
  );

  return { headers, rows };
}

export interface SheetSyncUserInput {
  displayName: string;
  email: string;
  firstLoginAtLabel: string;
  lastLoginAtLabel: string;
  loginCount: number;
}

const CHAT_USERS_TAB_NAME = 'Chat Users';

export async function syncChatUsersToGoogleSheet(params: {
  spreadsheetId: string;
  accessToken: string;
  users: SheetSyncUserInput[];
  overrideStatus?: { email: string; status: 'Allowed' | 'Blocked' };
  removeEmail?: string;
}): Promise<{ syncedCount: number; tabTitle: string }> {
  const { spreadsheetId, accessToken, users, overrideStatus, removeEmail } =
    params;
  const meta = await fetchSpreadsheetMetadata(spreadsheetId, accessToken);
  const existingTab = meta.tabs.find(
    (t) => t.title.trim().toLowerCase() === CHAT_USERS_TAB_NAME.toLowerCase(),
  );

  const tabTitle = existingTab ? existingTab.title : CHAT_USERS_TAB_NAME;

  if (!existingTab) {
    const createRes = await fetch(
      `https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(
        spreadsheetId,
      )}:batchUpdate`,
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${accessToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          requests: [
            {
              addSheet: {
                properties: {
                  title: CHAT_USERS_TAB_NAME,
                },
              },
            },
          ],
        }),
      },
    );
    if (!createRes.ok) {
      const errBody = await createRes.json().catch(() => ({}));
      throw new Error(
        errBody?.error?.message ||
          `Failed to create "${CHAT_USERS_TAB_NAME}" tab (HTTP ${createRes.status})`,
      );
    }
  }

  const existingByEmail = new Map<
    string,
    {
      name: string;
      email: string;
      status: string;
      firstLogin: string;
      lastLogin: string;
      totalLogins: string;
    }
  >();

  if (existingTab) {
    const existingData = await fetchSheetTabValues(
      spreadsheetId,
      tabTitle,
      accessToken,
    );
    const emailIdx = existingData.headers.findIndex((h) =>
      /email/i.test(h),
    );
    const nameIdx = existingData.headers.findIndex((h) =>
      /name/i.test(h),
    );
    const statusIdx = existingData.headers.findIndex((h) =>
      /status|access/i.test(h),
    );
    const firstIdx = existingData.headers.findIndex((h) =>
      /first/i.test(h),
    );
    const lastIdx = existingData.headers.findIndex((h) =>
      /last/i.test(h),
    );
    const countIdx = existingData.headers.findIndex((h) =>
      /total|count|login/i.test(h),
    );

    if (emailIdx !== -1) {
      for (const row of existingData.rows) {
        const em = (row[emailIdx] ?? '').trim().toLowerCase();
        if (!em || !em.includes('@')) continue;
        existingByEmail.set(em, {
          name: nameIdx !== -1 ? (row[nameIdx] ?? '').trim() : '',
          email: (row[emailIdx] ?? '').trim(),
          status:
            statusIdx !== -1 && (row[statusIdx] ?? '').trim()
              ? (row[statusIdx] ?? '').trim()
              : 'Allowed',
          firstLogin: firstIdx !== -1 ? (row[firstIdx] ?? '').trim() : '',
          lastLogin: lastIdx !== -1 ? (row[lastIdx] ?? '').trim() : '',
          totalLogins: countIdx !== -1 ? (row[countIdx] ?? '').trim() : '1',
        });
      }
    }
  }

  for (const u of users) {
    const em = u.email.trim().toLowerCase();
    if (!em) continue;
    const prev = existingByEmail.get(em);
    existingByEmail.set(em, {
      name: u.displayName || prev?.name || em.split('@')[0],
      email: u.email.trim(),
      status: prev?.status || 'Allowed',
      firstLogin: u.firstLoginAtLabel || prev?.firstLogin || '',
      lastLogin: u.lastLoginAtLabel || prev?.lastLogin || '',
      totalLogins: String(u.loginCount || prev?.totalLogins || 1),
    });
  }

  if (overrideStatus?.email) {
    const em = overrideStatus.email.trim().toLowerCase();
    const prev = existingByEmail.get(em);
    existingByEmail.set(em, {
      name: prev?.name || em.split('@')[0],
      email: overrideStatus.email.trim(),
      status: overrideStatus.status,
      firstLogin: prev?.firstLogin || '',
      lastLogin: prev?.lastLogin || '',
      totalLogins: prev?.totalLogins || '0',
    });
  }

  if (removeEmail?.trim()) {
    existingByEmail.delete(removeEmail.trim().toLowerCase());
  }

  const mergedRows = Array.from(existingByEmail.values());
  const values: string[][] = [
    ['SL', 'Name', 'Email', 'Status', 'First Login', 'Last Login', 'Total Logins'],
    ...mergedRows.map((row, idx) => [
      String(idx + 1),
      row.name,
      row.email,
      row.status,
      row.firstLogin,
      row.lastLogin,
      row.totalLogins,
    ]),
  ];

  const escapedTab = `'${tabTitle.replace(/'/g, "''")}'!A1`;
  const clearRes = await fetch(
    `https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(
      spreadsheetId,
    )}/values/${encodeURIComponent(`'${tabTitle.replace(/'/g, "''")}'!A:Z`)}:clear`,
    {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${accessToken}`,
      },
    },
  );
  if (!clearRes.ok) {
    const errBody = await clearRes.json().catch(() => ({}));
    throw new Error(
      errBody?.error?.message ||
        `Failed to clear "${tabTitle}" before sync (HTTP ${clearRes.status})`,
    );
  }

  const updateRes = await fetch(
    `https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(
      spreadsheetId,
    )}/values/${encodeURIComponent(escapedTab)}?valueInputOption=USER_ENTERED`,
    {
      method: 'PUT',
      headers: {
        Authorization: `Bearer ${accessToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ values }),
    },
  );

  if (!updateRes.ok) {
    const errBody = await updateRes.json().catch(() => ({}));
    throw new Error(
      errBody?.error?.message ||
        `Failed to write "${tabTitle}" (HTTP ${updateRes.status})`,
    );
  }

  return { syncedCount: mergedRows.length, tabTitle };
}

const CASHFLOW_TAB_NAME = 'CashFlow';
const CASHFLOW_HEADERS = [
  'Date',
  'Description',
  'Category',
  'Credit',
  'Debit',
  'Entered By',
  'Raw Note',
  'Created At',
];

export interface SheetSyncCashFlowInput {
  id: string;
  date: string;
  description: string;
  category: string;
  credit: number;
  debit: number;
  enteredBy: string;
  rawNote: string;
  createdAt?: string;
}

export async function syncCashFlowToGoogleSheet(params: {
  spreadsheetId: string;
  accessToken: string;
  entries: SheetSyncCashFlowInput[];
}): Promise<{ syncedCount: number; syncedIds: string[]; tabTitle: string }> {
  const { spreadsheetId, accessToken, entries } = params;
  const meta = await fetchSpreadsheetMetadata(spreadsheetId, accessToken);
  const existingTab = meta.tabs.find(
    (t) =>
      t.title.trim().toLowerCase().replace(/\s+/g, '') ===
      CASHFLOW_TAB_NAME.toLowerCase(),
  );
  const tabTitle = existingTab ? existingTab.title : CASHFLOW_TAB_NAME;

  if (!existingTab) {
    const createRes = await fetch(
      `https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(
        spreadsheetId,
      )}:batchUpdate`,
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${accessToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          requests: [{ addSheet: { properties: { title: CASHFLOW_TAB_NAME } } }],
        }),
      },
    );
    if (!createRes.ok) {
      const errBody = await createRes.json().catch(() => ({}));
      throw new Error(
        errBody?.error?.message ||
          `Failed to create "${CASHFLOW_TAB_NAME}" tab (HTTP ${createRes.status})`,
      );
    }
  }

  const existingData = existingTab
    ? await fetchSheetTabValues(spreadsheetId, tabTitle, accessToken)
    : { headers: [], rows: [] };

  const escapedTab = `'${tabTitle.replace(/'/g, "''")}'`;
  const hasHeaders = existingData.headers.some((h) => h.trim().length > 0);
  if (!hasHeaders) {
    const headerRes = await fetch(
      `https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(
        spreadsheetId,
      )}/values/${encodeURIComponent(`${escapedTab}!A1:H1`)}?valueInputOption=USER_ENTERED`,
      {
        method: 'PUT',
        headers: {
          Authorization: `Bearer ${accessToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ values: [CASHFLOW_HEADERS] }),
      },
    );
    if (!headerRes.ok) {
      const errBody = await headerRes.json().catch(() => ({}));
      throw new Error(
        errBody?.error?.message ||
          `Failed to write headers to "${tabTitle}" (HTTP ${headerRes.status})`,
      );
    }
  }

  const keyFor = (
    date: string,
    description: string,
    credit: number | string,
    debit: number | string,
    rawNote: string,
  ) =>
    [
      String(date || '').trim().toLowerCase(),
      String(description || '').trim().toLowerCase(),
      Number(String(credit || '0').replace(/,/g, '')) || 0,
      Number(String(debit || '0').replace(/,/g, '')) || 0,
      String(rawNote || '').trim().toLowerCase().slice(0, 60),
    ].join('|');

  const existingKeys = new Set<string>();
  const h = hasHeaders ? existingData.headers : CASHFLOW_HEADERS;
  const dateIdx = h.findIndex((c) => /date|tarik/i.test(c));
  const descIdx = h.findIndex((c) => /desc|discrip|particular|details|biboron/i.test(c));
  const creditIdx = h.findIndex((c) => /credit|cridet|cash\s*in|joma/i.test(c));
  const debitIdx = h.findIndex((c) => /debit|dibet|expense|khoroch|cash\s*out/i.test(c));
  const rawIdx = h.findIndex((c) => /raw|note/i.test(c));

  for (const row of existingData.rows) {
    existingKeys.add(
      keyFor(
        dateIdx !== -1 ? row[dateIdx] : '',
        descIdx !== -1 ? row[descIdx] : '',
        creditIdx !== -1 ? row[creditIdx] : '0',
        debitIdx !== -1 ? row[debitIdx] : '0',
        rawIdx !== -1 ? row[rawIdx] : '',
      ),
    );
  }

  const toAppend = [...entries]
    .reverse()
    .filter(
      (entry) =>
        !existingKeys.has(
          keyFor(
            entry.date,
            entry.description,
            entry.credit,
            entry.debit,
            entry.rawNote,
          ),
        ),
    );

  if (toAppend.length === 0) {
    return {
      syncedCount: 0,
      syncedIds: entries.map((e) => e.id),
      tabTitle,
    };
  }

  const appendValues = toAppend.map((entry) => [
    entry.date,
    entry.description,
    entry.category,
    entry.credit || 0,
    entry.debit || 0,
    entry.enteredBy,
    entry.rawNote,
    entry.createdAt || new Date().toISOString(),
  ]);

  const appendRes = await fetch(
    `https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(
      spreadsheetId,
    )}/values/${encodeURIComponent(`${escapedTab}!A:H`)}:append?valueInputOption=USER_ENTERED&insertDataOption=INSERT_ROWS`,
    {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${accessToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ values: appendValues }),
    },
  );
  if (!appendRes.ok) {
    const errBody = await appendRes.json().catch(() => ({}));
    throw new Error(
      errBody?.error?.message ||
        `Failed to append CashFlow rows (HTTP ${appendRes.status})`,
    );
  }

  return {
    syncedCount: toAppend.length,
    syncedIds: entries.map((e) => e.id),
    tabTitle,
  };
}
