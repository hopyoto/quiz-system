import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { MAX_TAG_LENGTH, MAX_TAGS_COUNT } from './config.js';

const VALID_QUESTION_TYPES = new Set(['single', 'multiple']);
const VALID_SOURCE_TYPES = new Set(['ai_generated', 'past_exam']);
export const DANGEROUS_OBJECT_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const HIGH_SIMILARITY_THRESHOLD = 0.82;

let writeQueue = Promise.resolve();

function isNonEmptyString(value) {
  return typeof value === 'string' && value.trim().length > 0;
}

function stripTagControlChars(value) {
  return String(value ?? '').replace(/[\x00-\x1F\x7F]/g, '').trim();
}

/**
 * Sanitize and deduplicate a tag list (array or delimiter-separated string),
 * removing blank entries, stripping control characters, and guarding against prototype-key injection.
 * @param {unknown} raw
 * @param {{ rejectDangerous?: boolean, rejectOversized?: boolean, maxCount?: number, maxLength?: number }} [options]
 * @returns {string[]}
 */
export function sanitizeTagList(
  raw,
  {
    rejectDangerous = false,
    rejectOversized = false,
    maxCount = MAX_TAGS_COUNT,
    maxLength = MAX_TAG_LENGTH,
  } = {}
) {
  let rawItems = [];
  if (Array.isArray(raw)) {
    rawItems = raw.map((t) => stripTagControlChars(t)).filter(Boolean);
  } else if (typeof raw === 'string') {
    rawItems = stripTagControlChars(raw)
      .split(/[,，|、]/)
      .map((t) => t.trim())
      .filter(Boolean);
  }

  const deduped = [];
  const seen = new Set();
  for (const item of rawItems) {
    if (DANGEROUS_OBJECT_KEYS.has(item)) {
      if (rejectDangerous) {
        throw createHttpError(`不允許的標籤名稱：「${item}」`, 400);
      }
      continue;
    }
    if (item.length > maxLength) {
      if (rejectOversized) {
        throw createHttpError(
          `標籤「${item.slice(0, 20)}…」長度為 ${item.length} 字元，超過上限（單一標籤最多 ${maxLength} 字元）`,
          400
        );
      }
    }
    const bounded = item.length > maxLength ? item.slice(0, maxLength).trim() : item;
    if (!bounded || DANGEROUS_OBJECT_KEYS.has(bounded)) {
      if (rejectDangerous && bounded) {
        throw createHttpError(`不允許的標籤名稱：「${bounded}」`, 400);
      }
      continue;
    }
    if (seen.has(bounded)) continue;
    seen.add(bounded);
    deduped.push(bounded);
  }

  if (deduped.length > maxCount) {
    throw createHttpError(`分類標籤數量不可超過 ${maxCount} 個`, 400);
  }

  return deduped;
}

/**
 * Normalize a question stem by applying NFKC normalization, lowercasing,
 * and removing all whitespace, punctuation, and symbol characters.
 * @param {unknown} stem
 */
export function normalizeStemForComparison(stem = '') {
  return String(stem ?? '')
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[\s\p{P}\p{S}]+/gu, '');
}

function buildCharBigrams(normText) {
  const counts = new Map();
  if (normText.length < 2) return { counts, total: 0 };
  for (let i = 0; i < normText.length - 1; i += 1) {
    const bg = normText.slice(i, i + 2);
    counts.set(bg, (counts.get(bg) || 0) + 1);
  }
  return { counts, total: normText.length - 1 };
}

/**
 * Compute Sørensen-Dice character bigram similarity in [0, 1] between two normalized stems.
 * @param {string} normA
 * @param {string} normB
 */
export function computeStemSimilarity(normA, normB) {
  if (!normA || !normB) return 0;
  if (normA === normB) return 1;
  if (normA.length < 4 || normB.length < 4) return 0;

  const a = buildCharBigrams(normA);
  const b = buildCharBigrams(normB);
  if (a.total === 0 || b.total === 0) return 0;

  let intersection = 0;
  for (const [bg, countA] of a.counts.entries()) {
    const countB = b.counts.get(bg) || 0;
    if (countB > 0) {
      intersection += Math.min(countA, countB);
    }
  }

  return (2 * intersection) / (a.total + b.total);
}

/**
 * Detect exact or highly similar question stems against existing bank questions
 * and earlier items in the same candidate batch.
 * @param {Array<{ id?: string, question?: string }>} candidates
 * @param {Array<{ id?: string, question?: string }>} existingQuestions
 */
export function findDuplicateQuestions(candidates = [], existingQuestions = []) {
  const preparedExisting = Array.isArray(existingQuestions)
    ? existingQuestions
        .map((q) => ({
          id: String(q?.id ?? ''),
          question: String(q?.question ?? ''),
          norm: normalizeStemForComparison(q?.question),
        }))
        .filter((item) => item.norm.length >= 4)
    : [];

  const seenCandidates = [];
  const duplicates = [];

  (Array.isArray(candidates) ? candidates : []).forEach((cand, index) => {
    const norm = normalizeStemForComparison(cand?.question);
    if (norm.length < 4) {
      seenCandidates.push({ index, id: String(cand?.id ?? ''), question: String(cand?.question ?? ''), norm });
      return;
    }

    let bestMatch = null;

    for (const ex of preparedExisting) {
      if (cand?.id && ex.id && cand.id === ex.id) continue;
      if (norm === ex.norm) {
        bestMatch = {
          candidateIndex: index,
          candidateQuestion: String(cand?.question ?? '').slice(0, 80),
          matchedSource: 'bank',
          matchedId: ex.id,
          matchedQuestion: ex.question.slice(0, 80),
          similarity: 1,
          exact: true,
        };
        break;
      }
      if (norm.length >= 10 && ex.norm.length >= 10) {
        const sim = computeStemSimilarity(norm, ex.norm);
        if (sim >= HIGH_SIMILARITY_THRESHOLD && (!bestMatch || sim > bestMatch.similarity)) {
          bestMatch = {
            candidateIndex: index,
            candidateQuestion: String(cand?.question ?? '').slice(0, 80),
            matchedSource: 'bank',
            matchedId: ex.id,
            matchedQuestion: ex.question.slice(0, 80),
            similarity: Number(sim.toFixed(2)),
            exact: false,
          };
        }
      }
    }

    if (!bestMatch || !bestMatch.exact) {
      for (const prev of seenCandidates) {
        if (!prev.norm) continue;
        if (norm === prev.norm) {
          bestMatch = {
            candidateIndex: index,
            candidateQuestion: String(cand?.question ?? '').slice(0, 80),
            matchedSource: 'batch',
            matchedId: prev.id || `#${prev.index + 1}`,
            matchedQuestion: prev.question.slice(0, 80),
            similarity: 1,
            exact: true,
          };
          break;
        }
        if (norm.length >= 10 && prev.norm.length >= 10) {
          const sim = computeStemSimilarity(norm, prev.norm);
          if (sim >= HIGH_SIMILARITY_THRESHOLD && (!bestMatch || sim > bestMatch.similarity)) {
            bestMatch = {
              candidateIndex: index,
              candidateQuestion: String(cand?.question ?? '').slice(0, 80),
              matchedSource: 'batch',
              matchedId: prev.id || `#${prev.index + 1}`,
              matchedQuestion: prev.question.slice(0, 80),
              similarity: Number(sim.toFixed(2)),
              exact: false,
            };
          }
        }
      }
    }

    if (bestMatch) {
      duplicates.push(bestMatch);
    }

    seenCandidates.push({
      index,
      id: String(cand?.id ?? ''),
      question: String(cand?.question ?? ''),
      norm,
    });
  });

  return duplicates;
}

/**
 * Create an Error with an HTTP status code and optional structured error code attached.
 * @param {string} message
 * @param {number} statusCode
 * @param {string} [errorCode]
 */
export function createHttpError(message, statusCode, errorCode = '') {
  const err = new Error(message);
  err.statusCode = statusCode;
  if (errorCode) {
    err.errorCode = errorCode;
  }
  return err;
}

/**
 * Generate a collision-free question ID using timestamp + random hex suffix.
 * @param {string} prefix
 */
export function generateQuestionId(prefix = 'q') {
  const now = new Date();
  const datePart = [
    now.getUTCFullYear(),
    String(now.getUTCMonth() + 1).padStart(2, '0'),
    String(now.getUTCDate()).padStart(2, '0'),
  ].join('');
  const rand = crypto.randomBytes(3).toString('hex');
  return `${prefix}-${datePart}-${rand}`;
}

/**
 * Normalize a raw candidate question into the canonical 10-field schema.
 * @param {object} rawInput
 * @param {object} defaultsInput
 * @param {{ ignoreRawTags?: boolean }} [opts]
 */
export function normalizeCandidateQuestion(rawInput = {}, defaultsInput = {}, opts = {}) {
  const raw =
    rawInput && typeof rawInput === 'object' && !Array.isArray(rawInput) ? rawInput : {};
  const defaults =
    defaultsInput && typeof defaultsInput === 'object' && !Array.isArray(defaultsInput)
      ? defaultsInput
      : {};
  const { ignoreRawTags = false } =
    opts && typeof opts === 'object' ? opts : {};

  const options = Array.isArray(raw.options)
    ? raw.options
        .filter((opt) => opt && typeof opt === 'object' && !Array.isArray(opt))
        .map((opt) => ({
          key: String(opt?.key ?? '')
            .trim()
            .toUpperCase(),
          text: String(opt?.text ?? '').trim(),
        }))
        .filter((opt) => opt.key.length > 0 && opt.text.length > 0)
    : [];

  const validOptionKeys = new Set(options.map((opt) => opt.key));

  const rawAnswer = Array.isArray(raw.answer)
    ? raw.answer
    : isNonEmptyString(raw.answer)
      ? raw.answer.split(/[|,、;；\s]+/)
      : [];

  const dedupedAnswers = [];
  const seenAnswers = new Set();
  for (const item of rawAnswer) {
    const key = String(item ?? '')
      .trim()
      .toUpperCase();
    if (!key || seenAnswers.has(key)) continue;
    if (validOptionKeys.size > 0 && !validOptionKeys.has(key)) continue;
    seenAnswers.add(key);
    dedupedAnswers.push(key);
  }

  let type = raw.type === 'multiple' ? 'multiple' : 'single';
  if (dedupedAnswers.length > 1) {
    type = 'multiple';
  }
  const answer = type === 'single' ? dedupedAnswers.slice(0, 1) : dedupedAnswers;

  const defaultTags = sanitizeTagList(defaults.tags, { rejectDangerous: false });
  const rawTags = ignoreRawTags ? [] : sanitizeTagList(raw.tags, { rejectDangerous: false });
  const mergedTags = [];
  const seenTags = new Set();
  for (const tag of [...defaultTags, ...rawTags]) {
    if (!tag || seenTags.has(tag)) continue;
    seenTags.add(tag);
    mergedTags.push(tag);
    if (mergedTags.length >= MAX_TAGS_COUNT) break;
  }

  const sourceType = VALID_SOURCE_TYPES.has(defaults.sourceType)
    ? defaults.sourceType
    : VALID_SOURCE_TYPES.has(raw.sourceType)
      ? raw.sourceType
      : 'ai_generated';

  const defaultSourceLabel =
    typeof defaults.sourceLabel === 'string' || typeof defaults.sourceLabel === 'number'
      ? String(defaults.sourceLabel).trim()
      : '';
  const rawSourceLabel =
    typeof raw.sourceLabel === 'string' || typeof raw.sourceLabel === 'number'
      ? String(raw.sourceLabel).trim()
      : '';

  const sourceLabel = defaultSourceLabel || rawSourceLabel || '未分類來源';

  const rawId =
    typeof raw.id === 'string' || typeof raw.id === 'number' ? String(raw.id).trim() : '';
  const id =
    rawId && !DANGEROUS_OBJECT_KEYS.has(rawId)
      ? rawId
      : generateQuestionId(sourceType === 'past_exam' ? 'q-exam' : 'q-ai');

  const createdAt =
    isNonEmptyString(raw.createdAt) && !Number.isNaN(Date.parse(raw.createdAt))
      ? raw.createdAt.trim()
      : new Date().toISOString();

  return {
    id,
    question: String(raw.question ?? '').trim(),
    type,
    options,
    answer,
    explanation: typeof raw.explanation === 'string' ? raw.explanation.trim() : '',
    tags: mergedTags,
    sourceType,
    sourceLabel,
    createdAt,
  };
}

/**
 * Validate a single question object against the standard quiz schema.
 * @param {unknown} q
 * @param {{ allowEmptyTags?: boolean }} [options]
 * @returns {{ valid: boolean, errors: string[] }}
 */
export function validateQuestion(q, options = {}) {
  const { allowEmptyTags = false } =
    options && typeof options === 'object' ? options : {};
  const errors = [];

  if (!q || typeof q !== 'object' || Array.isArray(q)) {
    return { valid: false, errors: ['題目必須為物件格式'] };
  }

  if (!isNonEmptyString(q.id) || DANGEROUS_OBJECT_KEYS.has(q.id.trim())) {
    errors.push('缺少有效且安全的 id 字串');
  }
  if (!isNonEmptyString(q.question)) errors.push('缺少有效的 question 題幹字串');
  if (!VALID_QUESTION_TYPES.has(q.type)) {
    errors.push('type 必須為 "single" 或 "multiple"');
  }

  const optionKeys = new Set();
  if (!Array.isArray(q.options) || q.options.length < 2) {
    errors.push('options 必須為至少包含 2 個選項的陣列');
  } else {
    q.options.forEach((opt, idx) => {
      if (!opt || typeof opt !== 'object' || Array.isArray(opt)) {
        errors.push(`options[${idx}] 必須為物件`);
        return;
      }
      if (!isNonEmptyString(opt.key)) {
        errors.push(`options[${idx}].key 必須為非空字串`);
      } else if (optionKeys.has(opt.key)) {
        errors.push(`options[${idx}].key "${opt.key}" 重複`);
      } else {
        optionKeys.add(opt.key);
      }
      if (!isNonEmptyString(opt.text)) {
        errors.push(`options[${idx}].text 必須為非空字串`);
      }
    });
  }

  if (!Array.isArray(q.answer) || q.answer.length === 0) {
    errors.push('answer 必須為非空字串陣列');
  } else {
    if (q.type === 'single' && q.answer.length !== 1) {
      errors.push('單選題（type: "single"）的 answer 長度必須為 1');
    }
    const seenAnswers = new Set();
    q.answer.forEach((ansKey, idx) => {
      if (!isNonEmptyString(ansKey)) {
        errors.push(`answer[${idx}] 必須為非空字串`);
        return;
      }
      if (optionKeys.size > 0 && !optionKeys.has(ansKey)) {
        errors.push(`answer[${idx}] ("${ansKey}") 不存在於 options 中`);
      }
      if (seenAnswers.has(ansKey)) {
        errors.push(`answer[${idx}] ("${ansKey}") 重複`);
      }
      seenAnswers.add(ansKey);
    });
  }

  // Pure past-exam parsing without auto-explanation allows empty string "".
  if (typeof q.explanation !== 'string') {
    errors.push('explanation 必須為字串（若無詳解可為空字串）');
  }

  if (
    !Array.isArray(q.tags) ||
    q.tags.some((t) => !isNonEmptyString(t) || DANGEROUS_OBJECT_KEYS.has(t.trim()))
  ) {
    errors.push('tags 必須為有效非空字串所組成的陣列');
  } else if (!allowEmptyTags && q.tags.length === 0) {
    errors.push('tags 至少須包含 1 個非空分類標籤（請先手動命名 Tag）');
  }

  if (!VALID_SOURCE_TYPES.has(q.sourceType)) {
    errors.push('sourceType 必須為 "ai_generated" 或 "past_exam"');
  }

  if (!isNonEmptyString(q.sourceLabel)) errors.push('缺少有效的 sourceLabel 字串');

  if (!isNonEmptyString(q.createdAt) || Number.isNaN(Date.parse(q.createdAt))) {
    errors.push('createdAt 必須為有效的 ISO-8601 時間字串');
  }

  return { valid: errors.length === 0, errors };
}

/**
 * Validate the full question bank JSON object.
 * @param {unknown} bank
 * @returns {{ valid: boolean, errors: string[] }}
 */
export function validateQuestionBank(bank) {
  const errors = [];

  if (!bank || typeof bank !== 'object' || Array.isArray(bank)) {
    return { valid: false, errors: ['題庫根結構必須為物件'] };
  }

  if (!isNonEmptyString(bank.schemaVersion)) {
    errors.push('缺少有效的 schemaVersion 字串');
  }

  if (!isNonEmptyString(bank.updatedAt) || Number.isNaN(Date.parse(bank.updatedAt))) {
    errors.push('updatedAt 必須為有效的 ISO-8601 時間字串');
  }

  if (!Array.isArray(bank.questions)) {
    errors.push('questions 必須為陣列');
    return { valid: false, errors };
  }

  const seenIds = new Set();
  bank.questions.forEach((q, idx) => {
    const label = isNonEmptyString(q?.id) ? q.id : `index:${idx}`;
    if (isNonEmptyString(q?.id)) {
      if (seenIds.has(q.id)) {
        errors.push(`題目 ${label}: id 重複`);
      }
      seenIds.add(q.id);
    }
    const result = validateQuestion(q);
    if (!result.valid) {
      result.errors.forEach((err) => {
        errors.push(`題目 ${label}: ${err}`);
      });
    }
  });

  return { valid: errors.length === 0, errors };
}

/**
 * Read and parse the question bank JSON file.
 * @param {string} filePath
 */
export async function readQuestionBank(filePath) {
  const raw = await fs.readFile(filePath, 'utf8');
  return JSON.parse(raw);
}

/**
 * Validate and atomically write the question bank JSON file.
 * @param {object} bank
 * @param {string} filePath
 */
export async function writeQuestionBank(bank, filePath) {
  const nextBank = {
    ...bank,
    schemaVersion: isNonEmptyString(bank.schemaVersion) ? bank.schemaVersion : '1.0.0',
    updatedAt: new Date().toISOString(),
  };

  const validation = validateQuestionBank(nextBank);
  if (!validation.valid) {
    throw createHttpError(`題庫格式驗證失敗：\n${validation.errors.join('\n')}`, 400);
  }

  const dir = path.dirname(filePath);
  await fs.mkdir(dir, { recursive: true });

  const tmpPath = path.join(
    dir,
    `.${path.basename(filePath)}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`
  );
  const serialized = `${JSON.stringify(nextBank, null, 2)}\n`;

  // Atomic write with fsync and guaranteed temp file cleanup in finally on failure.
  let renamed = false;
  try {
    const fh = await fs.open(tmpPath, 'w', 0o600);
    try {
      await fh.writeFile(serialized, 'utf8');
      await fh.sync();
    } finally {
      await fh.close();
    }
    await fs.rename(tmpPath, filePath);
    renamed = true;
  } finally {
    if (!renamed) {
      await fs.unlink(tmpPath).catch(() => {});
    }
  }

  return nextBank;
}

function enqueueMutation(fn) {
  const next = writeQueue.then(fn, fn);
  writeQueue = next.catch(() => {});
  return next;
}

/**
 * Serialize critical sections against all question-bank mutations (e.g. git add/commit).
 * Callers MUST NOT re-enter `enqueueMutation` / `withQuestionBankLock` inside `fn`.
 * @template T
 * @param {() => Promise<T>} fn
 * @returns {Promise<T>}
 */
export function withQuestionBankLock(fn) {
  return enqueueMutation(fn);
}

/**
 * Validate and append new questions to the bank atomically.
 * Duplicate stem detection runs inside the bank write lock when `allowDuplicates` is false,
 * throwing HTTP 409 with `err.duplicates` preserved for UI confirmation workflows.
 * @param {object[]} newQuestions
 * @param {string} filePath
 * @param {{ allowDuplicates?: boolean, duplicateMessage?: string }} [options]
 */
export function appendQuestions(
  newQuestions,
  filePath,
  { allowDuplicates = true, duplicateMessage = '' } = {}
) {
  if (!Array.isArray(newQuestions) || newQuestions.length === 0) {
    return Promise.reject(createHttpError('請至少提供 1 筆欲寫入的題目', 400));
  }

  return enqueueMutation(async () => {
    const bank = await readQuestionBank(filePath);
    const existingIds = new Set(bank.questions.map((q) => q.id));

    const prepared = [];
    for (let i = 0; i < newQuestions.length; i += 1) {
      const normalized = normalizeCandidateQuestion(newQuestions[i]);
      if (existingIds.has(normalized.id)) {
        normalized.id = generateQuestionId(
          normalized.sourceType === 'past_exam' ? 'q-exam' : 'q-ai'
        );
      }
      existingIds.add(normalized.id);

      const check = validateQuestion(normalized);
      if (!check.valid) {
        throw createHttpError(
          `第 ${i + 1} 題驗證失敗：${check.errors.join('；')}`,
          400
        );
      }
      prepared.push(normalized);
    }

    const duplicates = findDuplicateQuestions(prepared, bank.questions);
    if (duplicates.length > 0 && !allowDuplicates) {
      const msg =
        duplicateMessage ||
        `偵測到 ${duplicates.length} 題與現有題庫或同批題目高度相似／重複，請確認後再決定是否強制寫入。`;
      const dupErr = createHttpError(msg, 409, 'DUPLICATE_QUESTIONS');
      dupErr.duplicates = duplicates;
      throw dupErr;
    }

    const updatedBank = await writeQuestionBank(
      {
        ...bank,
        questions: [...bank.questions, ...prepared],
      },
      filePath
    );

    return {
      added: prepared.length,
      total: updatedBank.questions.length,
      questions: prepared,
      duplicates,
      bank: updatedBank,
    };
  });
}

/**
 * Update a single existing question by ID atomically.
 * @param {string} id
 * @param {object} updates
 * @param {string} filePath
 */
export function updateQuestion(id, updates, filePath) {
  return enqueueMutation(async () => {
    const bank = await readQuestionBank(filePath);
    const index = bank.questions.findIndex((q) => q.id === id);
    if (index === -1) {
      throw createHttpError(`找不到題目 ID：${id}`, 404);
    }

    const existing = bank.questions[index];
    const merged = normalizeCandidateQuestion(
      {
        ...existing,
        ...updates,
        id: existing.id,
        createdAt: existing.createdAt,
      },
      {
        sourceType: VALID_SOURCE_TYPES.has(updates?.sourceType)
          ? updates.sourceType
          : existing.sourceType,
        sourceLabel: isNonEmptyString(updates?.sourceLabel)
          ? updates.sourceLabel
          : existing.sourceLabel,
      }
    );

    const check = validateQuestion(merged);
    if (!check.valid) {
      throw createHttpError(`題目驗證失敗：${check.errors.join('；')}`, 400);
    }

    const nextQuestions = [...bank.questions];
    nextQuestions[index] = merged;

    const updatedBank = await writeQuestionBank(
      {
        ...bank,
        questions: nextQuestions,
      },
      filePath
    );

    return {
      question: merged,
      total: updatedBank.questions.length,
      updatedAt: updatedBank.updatedAt,
    };
  });
}

/**
 * Delete a single existing question by ID atomically.
 * @param {string} id
 * @param {string} filePath
 */
export function deleteQuestion(id, filePath) {
  return enqueueMutation(async () => {
    const bank = await readQuestionBank(filePath);
    const index = bank.questions.findIndex((q) => q.id === id);
    if (index === -1) {
      throw createHttpError(`找不到題目 ID：${id}`, 404);
    }

    const nextQuestions = bank.questions.filter((q) => q.id !== id);
    const updatedBank = await writeQuestionBank(
      {
        ...bank,
        questions: nextQuestions,
      },
      filePath
    );

    return {
      deletedId: id,
      total: updatedBank.questions.length,
      updatedAt: updatedBank.updatedAt,
    };
  });
}

/**
 * Batch update tags across all questions in the question bank matching `sourceTag`.
 * Supports `rename`, `add`, and `remove` while strictly preserving `id` and all other fields.
 * Rejects `remove` if any matched question would become tag-less (violating validateQuestionBank).
 * @param {{ action: 'rename' | 'add' | 'remove', sourceTag: string, targetTags?: string[] | string }} params
 * @param {string} filePath
 */
export function batchUpdateQuestionTags({ action, sourceTag, targetTags = [] }, filePath) {
  const validActions = new Set(['rename', 'add', 'remove']);
  if (!validActions.has(action)) {
    return Promise.reject(
      createHttpError('無效的批次操作模式（僅支援 rename、add 或 remove）', 400)
    );
  }

  if (typeof sourceTag !== 'string') {
    return Promise.reject(createHttpError('請選擇或輸入有效的來源 Tag', 400));
  }
  const cleanSourceTag = stripTagControlChars(sourceTag);
  if (!cleanSourceTag) {
    return Promise.reject(createHttpError('來源 Tag 不可為空', 400));
  }
  if (DANGEROUS_OBJECT_KEYS.has(cleanSourceTag)) {
    return Promise.reject(
      createHttpError(`不允許的來源標籤名稱：「${cleanSourceTag}」`, 400)
    );
  }

  let cleanTargetTags = [];
  if (action === 'rename' || action === 'add') {
    try {
      cleanTargetTags = sanitizeTagList(targetTags, {
        rejectDangerous: true,
        rejectOversized: true,
      });
    } catch (err) {
      return Promise.reject(err);
    }
    if (cleanTargetTags.length === 0) {
      return Promise.reject(createHttpError('請至少輸入 1 個有效的目標 Tag', 400));
    }
  }

  return enqueueMutation(async () => {
    const bank = await readQuestionBank(filePath);
    let matchedCount = 0;
    let updatedCount = 0;
    let emptyTagAffectedCount = 0;
    const updatedTagSummary = new Set();

    const nextQuestions = bank.questions.map((q) => {
      const prevTags = Array.isArray(q.tags) ? q.tags : [];
      if (!prevTags.includes(cleanSourceTag)) {
        return q;
      }

      matchedCount += 1;
      const expanded = [];

      if (action === 'rename') {
        for (const existingTag of prevTags) {
          if (existingTag === cleanSourceTag) {
            expanded.push(...cleanTargetTags);
          } else {
            expanded.push(existingTag);
          }
        }
      } else if (action === 'add') {
        expanded.push(...prevTags, ...cleanTargetTags);
      } else {
        for (const existingTag of prevTags) {
          if (existingTag !== cleanSourceTag) {
            expanded.push(existingTag);
          }
        }
      }

      const nextTags = [];
      const seen = new Set();
      for (const t of expanded) {
        if (!t || seen.has(t)) continue;
        seen.add(t);
        nextTags.push(t);
      }

      if (nextTags.length > MAX_TAGS_COUNT) {
        throw createHttpError(
          `題目 ${q.id} 合併後標籤數量（${nextTags.length} 個）超過上限（${MAX_TAGS_COUNT} 個）`,
          400
        );
      }

      if (nextTags.length === 0) {
        emptyTagAffectedCount += 1;
      }

      nextTags.forEach((t) => updatedTagSummary.add(t));

      const changed =
        nextTags.length !== prevTags.length ||
        nextTags.some((t, idx) => t !== prevTags[idx]);
      if (changed) {
        updatedCount += 1;
        return {
          ...q,
          tags: nextTags,
        };
      }
      return q;
    });

    if (matchedCount === 0) {
      throw createHttpError(`題庫中找不到包含標籤「${cleanSourceTag}」的題目`, 404);
    }

    if (action === 'remove' && emptyTagAffectedCount > 0) {
      throw createHttpError(
        `無法移除標籤「${cleanSourceTag}」：將導致 ${emptyTagAffectedCount} 題變成 0 個 Tag 而違反題庫驗證規則（每題至少須保留 1 個非空 Tag），請改用「重新命名／合併」功能。`,
        400
      );
    }

    const candidateBank = {
      ...bank,
      questions: nextQuestions,
    };

    const validation = validateQuestionBank(candidateBank);
    if (!validation.valid) {
      throw createHttpError(
        `批次修改後題庫驗證失敗：\n${validation.errors.join('\n')}`,
        400
      );
    }

    if (updatedCount === 0) {
      return {
        action,
        sourceTag: cleanSourceTag,
        targetTags: cleanTargetTags,
        matchedCount,
        updatedCount: 0,
        updatedTags: Array.from(updatedTagSummary),
        total: bank.questions.length,
        updatedAt: bank.updatedAt,
      };
    }

    const savedBank = await writeQuestionBank(candidateBank, filePath);
    return {
      action,
      sourceTag: cleanSourceTag,
      targetTags: cleanTargetTags,
      matchedCount,
      updatedCount,
      updatedTags: Array.from(updatedTagSummary),
      total: savedBank.questions.length,
      updatedAt: savedBank.updatedAt,
    };
  });
}
