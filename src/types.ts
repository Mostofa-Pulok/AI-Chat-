export type UiLanguage = 'en' | 'bn';

export interface BotConfig {
  businessName: string;
  botName: string;
  replyLanguage: 'auto' | 'bn' | 'banglish' | 'en';
  fallbackMessage: string;
  enableAllModelPartsAnalysis?: boolean;
}

export interface SheetTab {
  tabName: string;
  gid?: string;
  stockUpdatedAt?: string;
  headers: string[];
  rows: string[][];
}

export interface SheetData {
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

export interface ServerCapabilities {
  appUrl: string;
  chatUrl: string;
  hasGeminiKey: boolean;
}

export interface PublicBotInfo {
  businessName: string;
  botName: string;
  sheetTitle: string;
  rowCount: number;
  replyLanguage: BotConfig['replyLanguage'];
  staffDirectory?: Record<string, string>;
  staffLocationDirectory?: Record<string, string>;
  userLocation?: string;
  visitorEmail?: string;
  sheetError?: string;
}

export type LookupMatchCategory =
  | 'job_card'
  | 'current_stock'
  | 'alternative_code'
  | 'spd_stock'
  | 'shipment_info';

export interface LookupMatchField {
  label: string;
  value: string;
}

export interface ChatImageItem {
  itemCode: string;
  title: string;
  imageUrl: string;
  model?: string;
  remark?: string;
}

export interface LookupMatchItem {
  category?: LookupMatchCategory;
  originType?: 'F' | 'L';
  tabName: string;
  rowNum: number;
  itemCode: string;
  title: string;
  stock: string;
  stockUpdatedAt?: string;
  location: string;
  ptsPrice: string;
  otcPrice: string;
  mrp: string;
  model: string;
  imageUrl?: string;
  remark?: string;
  fields: LookupMatchField[];
}

export interface JobCardIssuedItem {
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
}

export interface JobCardItemsResponse {
  jobCardNo: string;
  tabName: string;
  issueDate: string;
  items: JobCardIssuedItem[];
  totalQty: number;
  totalAmount: number;
}

export interface CashFlowEntry {
  id: string;
  date: string;
  description: string;
  category: string;
  credit: number;
  debit: number;
  enteredBy: string;
  enteredByEmail: string;
  rawNote: string;
  sheetSynced: boolean;
  createdAt?: string;
}

export interface ChatTurn {
  id: string;
  role: 'user' | 'bot';
  text: string;
  timestamp: string;
  isoTimestamp?: string;
  latencyMs?: number;
  error?: boolean;
  cards?: LookupMatchItem[];
  images?: ChatImageItem[];
  cashflowEntries?: CashFlowEntry[];
}
