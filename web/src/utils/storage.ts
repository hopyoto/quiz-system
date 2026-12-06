import type { QuestionUserRecord, UserRecordsStore } from '../types/records';

export const STORAGE_KEY = 'quiz_system_user_records_v1';
export const MAX_IMPORT_FILE_BYTES = 5 * 1024 * 1024;
export const MAX_IMPORT_RECORDS = 20000;
export const MAX_PERSONAL_NOTE_CHARS = 5000;
export const DANGEROUS_PROTO_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

export function isSafeRecordKey(key: string): boolean {
  const trimmed = key.trim();
  return trimmed.length > 0 && trimmed.length <= 160 && !DANGEROUS_PROTO_KEYS.has(trimmed);
}

type StorageWriteListener = (error: string | null) => void;

let lastStorageWriteError: string | null = null;
const storageWriteListeners = new Set<StorageWriteListener>();

function notifyStorageWriteStatus(error: string | null): void {
  lastStorageWriteError = error;
  storageWriteListeners.forEach((listener) => {
    try {
      listener(error);
    } catch {
      // Ignore listener errors.
    }
  });
}

export function getLastStorageWriteError(): string | null {
  return lastStorageWriteError;
}

export function subscribeStorageWriteStatus(listener: StorageWriteListener): () => void {
  storageWriteListeners.add(listener);
  return () => {
    storageWriteListeners.delete(listener);
  };
}

/**
 * Create a prototype-less dictionary so keys like "constructor" or "__proto__"
 * never collide with Object.prototype properties while serializing identically to JSON.
 */
export function createNullProtoRecords(): Record<string, QuestionUserRecord> {
  return Object.create(null) as Record<string, QuestionUserRecord>;
}

export function getQuestionRecord(
  records: Record<string, QuestionUserRecord>,
  questionId: string
): QuestionUserRecord | undefined {
  if (
    !records ||
    DANGEROUS_PROTO_KEYS.has(questionId) ||
    !Object.prototype.hasOwnProperty.call(records, questionId)
  ) {
    return undefined;
  }
  return records[questionId];
}

export function setQuestionRecordEntry(
  records: Record<string, QuestionUserRecord>,
  questionId: string,
  value: QuestionUserRecord
): void {
  if (!isSafeRecordKey(questionId)) {
    return;
  }
  Object.defineProperty(records, questionId, {
    value,
    writable: true,
    enumerable: true,
    configurable: true,
  });
}

export function createEmptyRecord(): QuestionUserRecord {
  return {
    wrongCount: 0,
    correctCount: 0,
    needsReview: false,
    isFavorite: false,
    personalNote: '',
    lastAnsweredAt: null,
  };
}

export function createEmptyStore(): UserRecordsStore {
  return {
    version: 1,
    updatedAt: new Date().toISOString(),
    records: createNullProtoRecords(),
  };
}

function normalizeRecord(raw: unknown): QuestionUserRecord | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;

  const wrongCount =
    typeof obj.wrongCount === 'number' && Number.isFinite(obj.wrongCount) && obj.wrongCount >= 0
      ? Math.floor(obj.wrongCount)
      : 0;
  const correctCount =
    typeof obj.correctCount === 'number' &&
    Number.isFinite(obj.correctCount) &&
    obj.correctCount >= 0
      ? Math.floor(obj.correctCount)
      : 0;
  const needsReview = Boolean(obj.needsReview);
  const isFavorite = Boolean(obj.isFavorite);
  const personalNote =
    typeof obj.personalNote === 'string'
      ? obj.personalNote.slice(0, MAX_PERSONAL_NOTE_CHARS)
      : '';
  const lastAnsweredAt =
    typeof obj.lastAnsweredAt === 'string' && !Number.isNaN(Date.parse(obj.lastAnsweredAt))
      ? obj.lastAnsweredAt
      : null;

  return {
    wrongCount,
    correctCount,
    needsReview,
    isFavorite,
    personalNote,
    lastAnsweredAt,
  };
}

export function loadUserRecords(): UserRecordsStore {
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (!raw) return createEmptyStore();

    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return createEmptyStore();
    }

    const storeObj = parsed as Record<string, unknown>;
    if (
      storeObj.version !== 1 ||
      !storeObj.records ||
      typeof storeObj.records !== 'object' ||
      Array.isArray(storeObj.records)
    ) {
      return createEmptyStore();
    }

    const records = createNullProtoRecords();
    for (const [id, value] of Object.entries(storeObj.records as Record<string, unknown>)) {
      if (!isSafeRecordKey(id)) continue;
      const normalized = normalizeRecord(value);
      if (normalized) {
        setQuestionRecordEntry(records, id, normalized);
      }
    }

    return {
      version: 1,
      updatedAt:
        typeof storeObj.updatedAt === 'string' ? storeObj.updatedAt : new Date().toISOString(),
      records,
    };
  } catch {
    return createEmptyStore();
  }
}

export function saveUserRecords(store: UserRecordsStore): UserRecordsStore {
  const safeRecords = createNullProtoRecords();
  for (const [id, rec] of Object.entries(store.records)) {
    if (!isSafeRecordKey(id)) continue;
    const normalized = normalizeRecord(rec);
    if (normalized) {
      setQuestionRecordEntry(safeRecords, id, normalized);
    }
  }

  const next: UserRecordsStore = {
    version: 1,
    updatedAt: new Date().toISOString(),
    records: safeRecords,
  };

  try {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(next));
    notifyStorageWriteStatus(null);
  } catch (err) {
    const isQuota =
      err instanceof DOMException &&
      (err.name === 'QuotaExceededError' ||
        err.name === 'NS_ERROR_DOM_QUOTA_REACHED' ||
        err.code === 22);
    notifyStorageWriteStatus(
      isQuota
        ? '瀏覽器本機儲存空間已滿（QuotaExceededError），最新作答與筆記無法寫入，請立即點擊「紀錄與設定」匯出 JSON 備份。'
        : '本機瀏覽器儲存空間受限（localStorage 寫入失敗），目前作答與筆記無法持久保存，請先匯出備份。'
    );
  }

  return next;
}

function getTimeMs(iso: string | null): number {
  if (!iso) return 0;
  const ms = Date.parse(iso);
  return Number.isNaN(ms) ? 0 : ms;
}

function mergeTwoRecordEntries(
  cur: QuestionUserRecord,
  inc: QuestionUserRecord
): QuestionUserRecord {
  const curMs = getTimeMs(cur.lastAnsweredAt);
  const incMs = getTimeMs(inc.lastAnsweredAt);
  const incomingIsNewer = incMs >= curMs;

  let personalNote = cur.personalNote;
  if (inc.personalNote.trim() && !cur.personalNote.trim()) {
    personalNote = inc.personalNote;
  } else if (inc.personalNote.trim() && incomingIsNewer) {
    personalNote = inc.personalNote;
  }

  return {
    wrongCount: Math.max(cur.wrongCount, inc.wrongCount),
    correctCount: Math.max(cur.correctCount, inc.correctCount),
    needsReview: incomingIsNewer ? inc.needsReview : cur.needsReview,
    isFavorite: cur.isFavorite || inc.isFavorite,
    personalNote: personalNote.slice(0, MAX_PERSONAL_NOTE_CHARS),
    lastAnsweredAt: incomingIsNewer ? inc.lastAnsweredAt : cur.lastAnsweredAt,
  };
}

function mergeRecordDictionaries(
  first: Record<string, QuestionUserRecord>,
  second: Record<string, QuestionUserRecord>
): Record<string, QuestionUserRecord> {
  const merged = createNullProtoRecords();

  for (const [id, rec] of Object.entries(first)) {
    setQuestionRecordEntry(merged, id, rec);
  }

  for (const [id, inc] of Object.entries(second)) {
    const existing = getQuestionRecord(merged, id);
    if (!existing) {
      setQuestionRecordEntry(merged, id, inc);
    } else {
      setQuestionRecordEntry(merged, id, mergeTwoRecordEntries(existing, inc));
    }
  }

  return merged;
}

export function updateQuestionRecord(
  store: UserRecordsStore,
  questionId: string,
  updater: (prev: QuestionUserRecord) => QuestionUserRecord
): UserRecordsStore {
  // M6 Defense: Read latest localStorage before mutating so concurrent tabs never overwrite each other.
  const latestFromDisk = loadUserRecords();
  const baseRecords = mergeRecordDictionaries(store.records, latestFromDisk.records);

  const prev = getQuestionRecord(baseRecords, questionId) ?? createEmptyRecord();
  const rawUpdated = updater(prev);
  const updated: QuestionUserRecord = {
    ...rawUpdated,
    personalNote: rawUpdated.personalNote.slice(0, MAX_PERSONAL_NOTE_CHARS),
  };

  setQuestionRecordEntry(baseRecords, questionId, updated);

  return saveUserRecords({
    version: 1,
    updatedAt: new Date().toISOString(),
    records: baseRecords,
  });
}

export function exportUserRecordsJson(store: UserRecordsStore): string {
  return `${JSON.stringify(store, null, 2)}\n`;
}

export function parseAndValidateImportedRecords(rawText: string): UserRecordsStore {
  if (new Blob([rawText]).size > MAX_IMPORT_FILE_BYTES) {
    throw new Error('匯入失敗：備份檔案超過 5 MB 安全上限。');
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText.replace(/^\uFEFF/, ''));
  } catch {
    throw new Error('匯入失敗：檔案不是有效的 JSON 格式。');
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('匯入失敗：JSON 根結構必須為物件。');
  }

  const obj = parsed as Record<string, unknown>;
  if (obj.version !== 1) {
    throw new Error('匯入失敗：不支援的紀錄版本（僅支援 version: 1）。');
  }

  if (!obj.records || typeof obj.records !== 'object' || Array.isArray(obj.records)) {
    throw new Error('匯入失敗：缺少有效的 records 物件。');
  }

  const entries = Object.entries(obj.records as Record<string, unknown>);
  if (entries.length > MAX_IMPORT_RECORDS) {
    throw new Error(`匯入失敗：紀錄筆數（${entries.length} 筆）超過 ${MAX_IMPORT_RECORDS.toLocaleString()} 筆安全上限。`);
  }

  const validatedRecords = createNullProtoRecords();
  for (const [id, entry] of entries) {
    if (DANGEROUS_PROTO_KEYS.has(id.trim())) {
      throw new Error(`匯入失敗：偵測到禁止使用的系統保留鍵名「${id.trim()}」（原型污染防護）。`);
    }
    if (!isSafeRecordKey(id)) {
      throw new Error('匯入失敗：發現空白或過長的題目 ID 索引。');
    }
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      throw new Error(`匯入失敗：題目「${id}」的紀錄格式必須為物件。`);
    }
    const r = entry as Record<string, unknown>;
    if (
      typeof r.wrongCount !== 'number' ||
      typeof r.correctCount !== 'number' ||
      typeof r.needsReview !== 'boolean' ||
      typeof r.isFavorite !== 'boolean' ||
      typeof r.personalNote !== 'string'
    ) {
      throw new Error(`匯入失敗：題目「${id}」缺少必要欄位或欄位型別錯誤。`);
    }
    if (r.personalNote.length > MAX_PERSONAL_NOTE_CHARS) {
      throw new Error(`匯入失敗：題目「${id}」個人筆記超過 ${MAX_PERSONAL_NOTE_CHARS.toLocaleString()} 字元上限。`);
    }
    const normalized = normalizeRecord(r);
    if (!normalized) {
      throw new Error(`匯入失敗：題目「${id}」資料無效。`);
    }
    setQuestionRecordEntry(validatedRecords, id, normalized);
  }

  return {
    version: 1,
    updatedAt: typeof obj.updatedAt === 'string' ? obj.updatedAt : new Date().toISOString(),
    records: validatedRecords,
  };
}

export function mergeUserRecords(
  current: UserRecordsStore,
  incoming: UserRecordsStore
): UserRecordsStore {
  const latestFromDisk = loadUserRecords();
  const base = mergeRecordDictionaries(current.records, latestFromDisk.records);
  const mergedRecords = mergeRecordDictionaries(base, incoming.records);

  return saveUserRecords({
    version: 1,
    updatedAt: new Date().toISOString(),
    records: mergedRecords,
  });
}

export function clearUserRecords(): UserRecordsStore {
  return saveUserRecords(createEmptyStore());
}
