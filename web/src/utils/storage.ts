import type { QuestionUserRecord, UserRecordsStore } from '../types/records';

export const STORAGE_KEY = 'quiz_system_user_records_v1';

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
    records: {},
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
  const personalNote = typeof obj.personalNote === 'string' ? obj.personalNote : '';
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
    if (storeObj.version !== 1 || !storeObj.records || typeof storeObj.records !== 'object') {
      return createEmptyStore();
    }

    const records: Record<string, QuestionUserRecord> = {};
    for (const [id, value] of Object.entries(storeObj.records as Record<string, unknown>)) {
      if (!id.trim()) continue;
      const normalized = normalizeRecord(value);
      if (normalized) {
        records[id] = normalized;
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
  const next: UserRecordsStore = {
    version: 1,
    updatedAt: new Date().toISOString(),
    records: store.records,
  };
  try {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(next));
  } catch {
    // Ignore storage quota errors gracefully in private mode.
  }
  return next;
}

export function updateQuestionRecord(
  store: UserRecordsStore,
  questionId: string,
  updater: (prev: QuestionUserRecord) => QuestionUserRecord
): UserRecordsStore {
  const prev = store.records[questionId] ?? createEmptyRecord();
  const updated = updater(prev);
  const nextStore: UserRecordsStore = {
    version: 1,
    updatedAt: new Date().toISOString(),
    records: {
      ...store.records,
      [questionId]: updated,
    },
  };
  return saveUserRecords(nextStore);
}

export function exportUserRecordsJson(store: UserRecordsStore): string {
  return `${JSON.stringify(store, null, 2)}\n`;
}

export function parseAndValidateImportedRecords(rawText: string): UserRecordsStore {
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

  const validatedRecords: Record<string, QuestionUserRecord> = {};
  for (const [id, entry] of Object.entries(obj.records as Record<string, unknown>)) {
    if (!id.trim()) {
      throw new Error('匯入失敗：發現空白的題目 ID 索引。');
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
    const normalized = normalizeRecord(r);
    if (!normalized) {
      throw new Error(`匯入失敗：題目「${id}」資料無效。`);
    }
    validatedRecords[id] = normalized;
  }

  return {
    version: 1,
    updatedAt: typeof obj.updatedAt === 'string' ? obj.updatedAt : new Date().toISOString(),
    records: validatedRecords,
  };
}

function getTimeMs(iso: string | null): number {
  if (!iso) return 0;
  const ms = Date.parse(iso);
  return Number.isNaN(ms) ? 0 : ms;
}

export function mergeUserRecords(
  current: UserRecordsStore,
  incoming: UserRecordsStore
): UserRecordsStore {
  const mergedRecords: Record<string, QuestionUserRecord> = { ...current.records };

  for (const [id, inc] of Object.entries(incoming.records)) {
    const cur = mergedRecords[id];
    if (!cur) {
      mergedRecords[id] = inc;
      continue;
    }

    const curMs = getTimeMs(cur.lastAnsweredAt);
    const incMs = getTimeMs(inc.lastAnsweredAt);
    const incomingIsNewer = incMs > curMs;

    let personalNote = cur.personalNote;
    if (inc.personalNote.trim() && !cur.personalNote.trim()) {
      personalNote = inc.personalNote;
    } else if (inc.personalNote.trim() && incomingIsNewer) {
      personalNote = inc.personalNote;
    }

    mergedRecords[id] = {
      wrongCount: Math.max(cur.wrongCount, inc.wrongCount),
      correctCount: Math.max(cur.correctCount, inc.correctCount),
      needsReview: incomingIsNewer ? inc.needsReview : cur.needsReview,
      isFavorite: cur.isFavorite || inc.isFavorite,
      personalNote,
      lastAnsweredAt: incomingIsNewer ? inc.lastAnsweredAt : cur.lastAnsweredAt,
    };
  }

  return saveUserRecords({
    version: 1,
    updatedAt: new Date().toISOString(),
    records: mergedRecords,
  });
}

export function clearUserRecords(): UserRecordsStore {
  return saveUserRecords(createEmptyStore());
}
