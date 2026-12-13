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

export interface StorageWriteResult {
  ok: boolean;
  store: UserRecordsStore;
  error: string | null;
}

export interface QuestionRecordUpdate {
  questionId: string;
  updater: (prev: QuestionUserRecord) => QuestionUserRecord;
}

type StorageWriteListener = (error: string | null) => void;

let lastStorageWriteError: string | null = null;
let lastKnownRawJson: string | null = null;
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
  const cleanId = questionId.trim();
  if (
    !records ||
    !cleanId ||
    DANGEROUS_PROTO_KEYS.has(cleanId) ||
    !Object.prototype.hasOwnProperty.call(records, cleanId)
  ) {
    return undefined;
  }
  return records[cleanId];
}

export function setQuestionRecordEntry(
  records: Record<string, QuestionUserRecord>,
  questionId: string,
  value: QuestionUserRecord
): void {
  const cleanId = questionId.trim();
  if (!isSafeRecordKey(cleanId)) {
    return;
  }
  Object.defineProperty(records, cleanId, {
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

function readRawStorageJson(): string | null {
  try {
    return window.localStorage.getItem(STORAGE_KEY);
  } catch {
    return null;
  }
}

function parseRawUserRecords(raw: string | null): UserRecordsStore {
  if (!raw) return createEmptyStore();

  try {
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
      const cleanId = id.trim();
      if (!isSafeRecordKey(cleanId)) continue;
      const normalized = normalizeRecord(value);
      if (normalized) {
        setQuestionRecordEntry(records, cleanId, normalized);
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

export function loadUserRecords(): UserRecordsStore {
  const raw = readRawStorageJson();
  lastKnownRawJson = raw;
  return parseRawUserRecords(raw);
}

function persistUserRecords(next: UserRecordsStore): StorageWriteResult {
  try {
    const serialized = JSON.stringify(next);
    window.localStorage.setItem(STORAGE_KEY, serialized);
    lastKnownRawJson = serialized;
    notifyStorageWriteStatus(null);
    return { ok: true, store: next, error: null };
  } catch (err) {
    const isQuota =
      err instanceof DOMException &&
      (err.name === 'QuotaExceededError' ||
        err.name === 'NS_ERROR_DOM_QUOTA_REACHED' ||
        err.code === 22);
    const errorMsg = isQuota
      ? '瀏覽器本機儲存空間已滿（QuotaExceededError），最新作答與筆記無法寫入，請立即點擊「紀錄與設定」匯出 JSON 備份。'
      : '本機瀏覽器儲存空間受限（localStorage 寫入失敗），目前作答與筆記無法持久保存，請先匯出備份。';
    notifyStorageWriteStatus(errorMsg);
    return { ok: false, store: next, error: errorMsg };
  }
}

export function saveUserRecordsWithStatus(store: UserRecordsStore): StorageWriteResult {
  const safeRecords = createNullProtoRecords();
  for (const [id, rec] of Object.entries(store.records)) {
    const cleanId = id.trim();
    if (!isSafeRecordKey(cleanId)) continue;
    const normalized = normalizeRecord(rec);
    if (normalized) {
      setQuestionRecordEntry(safeRecords, cleanId, normalized);
    }
  }

  const next: UserRecordsStore = {
    version: 1,
    updatedAt: new Date().toISOString(),
    records: safeRecords,
  };

  return persistUserRecords(next);
}

export function saveUserRecords(store: UserRecordsStore): UserRecordsStore {
  return saveUserRecordsWithStatus(store).store;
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

function resolveMutationBaseRecords(
  store: UserRecordsStore
): { baseRecords: Record<string, QuestionUserRecord>; syncedFromOtherTab: boolean } {
  let currentRaw: string | null;
  try {
    currentRaw = window.localStorage.getItem(STORAGE_KEY);
  } catch {
    currentRaw = lastKnownRawJson;
  }

  if (currentRaw === lastKnownRawJson) {
    // No external tab modified localStorage: shallow-copy container only so all untouched
    // question record objects preserve exact reference identity (enabling React.memo(ReviewCard)).
    return {
      baseRecords: Object.assign(createNullProtoRecords(), store.records),
      syncedFromOtherTab: false,
    };
  }

  // Another tab modified or cleared localStorage: use latest disk snapshot as sole source of truth
  // without merging stale in-memory entries back (prevents resurrecting unfavorited/cleared data).
  lastKnownRawJson = currentRaw;
  const latestFromDisk = parseRawUserRecords(currentRaw);
  return {
    baseRecords: Object.assign(createNullProtoRecords(), latestFromDisk.records),
    syncedFromOtherTab: true,
  };
}

function isSameRecord(a: QuestionUserRecord | undefined, b: QuestionUserRecord): boolean {
  if (!a) return false;
  return (
    a.wrongCount === b.wrongCount &&
    a.correctCount === b.correctCount &&
    a.needsReview === b.needsReview &&
    a.isFavorite === b.isFavorite &&
    a.personalNote === b.personalNote &&
    a.lastAnsweredAt === b.lastAnsweredAt
  );
}

export function batchUpdateQuestionRecords(
  store: UserRecordsStore,
  updates: QuestionRecordUpdate[]
): UserRecordsStore {
  if (updates.length === 0) {
    return store;
  }

  const { baseRecords, syncedFromOtherTab } = resolveMutationBaseRecords(store);
  let mutated = false;

  for (const { questionId, updater } of updates) {
    const cleanId = questionId.trim();
    if (!isSafeRecordKey(cleanId)) continue;

    const existing = getQuestionRecord(baseRecords, cleanId);
    const prev = existing ?? createEmptyRecord();
    const rawUpdated = updater(prev);
    const updated: QuestionUserRecord = {
      wrongCount:
        typeof rawUpdated.wrongCount === 'number' &&
        Number.isFinite(rawUpdated.wrongCount) &&
        rawUpdated.wrongCount >= 0
          ? Math.floor(rawUpdated.wrongCount)
          : 0,
      correctCount:
        typeof rawUpdated.correctCount === 'number' &&
        Number.isFinite(rawUpdated.correctCount) &&
        rawUpdated.correctCount >= 0
          ? Math.floor(rawUpdated.correctCount)
          : 0,
      needsReview: Boolean(rawUpdated.needsReview),
      isFavorite: Boolean(rawUpdated.isFavorite),
      personalNote: rawUpdated.personalNote.slice(0, MAX_PERSONAL_NOTE_CHARS),
      lastAnsweredAt:
        typeof rawUpdated.lastAnsweredAt === 'string' &&
        !Number.isNaN(Date.parse(rawUpdated.lastAnsweredAt))
          ? rawUpdated.lastAnsweredAt
          : null,
    };

    if (!syncedFromOtherTab && isSameRecord(existing, updated)) {
      continue;
    }

    setQuestionRecordEntry(baseRecords, cleanId, updated);
    mutated = true;
  }

  if (!mutated && !syncedFromOtherTab) {
    return store;
  }

  return persistUserRecords({
    version: 1,
    updatedAt: new Date().toISOString(),
    records: baseRecords,
  }).store;
}

export function updateQuestionRecord(
  store: UserRecordsStore,
  questionId: string,
  updater: (prev: QuestionUserRecord) => QuestionUserRecord
): UserRecordsStore {
  return batchUpdateQuestionRecords(store, [{ questionId, updater }]);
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
    const cleanId = id.trim();
    if (DANGEROUS_PROTO_KEYS.has(cleanId)) {
      throw new Error(`匯入失敗：偵測到禁止使用的系統保留鍵名「${cleanId}」（原型污染防護）。`);
    }
    if (!isSafeRecordKey(cleanId)) {
      throw new Error('匯入失敗：發現空白或過長的題目 ID 索引。');
    }
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      throw new Error(`匯入失敗：題目「${cleanId}」的紀錄格式必須為物件。`);
    }
    const r = entry as Record<string, unknown>;
    if (
      typeof r.wrongCount !== 'number' ||
      typeof r.correctCount !== 'number' ||
      typeof r.needsReview !== 'boolean' ||
      typeof r.isFavorite !== 'boolean' ||
      typeof r.personalNote !== 'string'
    ) {
      throw new Error(`匯入失敗：題目「${cleanId}」缺少必要欄位或欄位型別錯誤。`);
    }
    if (r.personalNote.length > MAX_PERSONAL_NOTE_CHARS) {
      throw new Error(`匯入失敗：題目「${cleanId}」個人筆記超過 ${MAX_PERSONAL_NOTE_CHARS.toLocaleString()} 字元上限。`);
    }
    const normalized = normalizeRecord(r);
    if (!normalized) {
      throw new Error(`匯入失敗：題目「${cleanId}」資料無效。`);
    }
    setQuestionRecordEntry(validatedRecords, cleanId, normalized);
  }

  return {
    version: 1,
    updatedAt: typeof obj.updatedAt === 'string' ? obj.updatedAt : new Date().toISOString(),
    records: validatedRecords,
  };
}

export function mergeUserRecordsWithStatus(
  current: UserRecordsStore,
  incoming: UserRecordsStore
): StorageWriteResult {
  const { baseRecords } = resolveMutationBaseRecords(current);
  // mergeRecordDictionaries is strictly reserved for explicit backup file imports.
  const mergedRecords = mergeRecordDictionaries(baseRecords, incoming.records);

  return saveUserRecordsWithStatus({
    version: 1,
    updatedAt: new Date().toISOString(),
    records: mergedRecords,
  });
}

export function mergeUserRecords(
  current: UserRecordsStore,
  incoming: UserRecordsStore
): UserRecordsStore {
  return mergeUserRecordsWithStatus(current, incoming).store;
}

export function clearUserRecordsWithStatus(): StorageWriteResult {
  return saveUserRecordsWithStatus(createEmptyStore());
}

export function clearUserRecords(): UserRecordsStore {
  return clearUserRecordsWithStatus().store;
}
