import type { Question, QuestionBank, QuestionOption } from '../types/question';

function isNonEmptyString(val: unknown): val is string {
  return typeof val === 'string' && val.trim().length > 0;
}

function isValidOption(opt: unknown): opt is QuestionOption {
  if (!opt || typeof opt !== 'object' || Array.isArray(opt)) return false;
  const candidate = opt as Record<string, unknown>;
  return isNonEmptyString(candidate.key) && isNonEmptyString(candidate.text);
}

function validateQuestionItem(item: unknown, index: number): Question {
  if (!item || typeof item !== 'object' || Array.isArray(item)) {
    throw new Error(`第 ${index + 1} 題格式錯誤：必須為物件`);
  }

  const q = item as Record<string, unknown>;

  if (!isNonEmptyString(q.id)) {
    throw new Error(`第 ${index + 1} 題缺少有效的 id`);
  }
  if (!isNonEmptyString(q.question)) {
    throw new Error(`題目 ${q.id} 缺少有效的 question 題幹`);
  }
  if (q.type !== 'single' && q.type !== 'multiple') {
    throw new Error(`題目 ${q.id} 的 type 必須為 "single" 或 "multiple"`);
  }
  if (!Array.isArray(q.options) || q.options.length < 2 || !q.options.every(isValidOption)) {
    throw new Error(`題目 ${q.id} 的 options 必須為至少 2 個有效選項`);
  }
  if (!Array.isArray(q.answer) || q.answer.length === 0 || !q.answer.every(isNonEmptyString)) {
    throw new Error(`題目 ${q.id} 的 answer 必須為非空字串陣列`);
  }
  // Empty string "" is valid when past exams have no explanation yet.
  if (typeof q.explanation !== 'string') {
    throw new Error(`題目 ${q.id} 的 explanation 必須為字串`);
  }
  if (!Array.isArray(q.tags) || !q.tags.every((t) => typeof t === 'string')) {
    throw new Error(`題目 ${q.id} 的 tags 必須為字串陣列`);
  }
  if (q.sourceType !== 'ai_generated' && q.sourceType !== 'past_exam') {
    throw new Error(`題目 ${q.id} 的 sourceType 必須為 "ai_generated" 或 "past_exam"`);
  }
  if (!isNonEmptyString(q.sourceLabel)) {
    throw new Error(`題目 ${q.id} 缺少有效的 sourceLabel`);
  }
  if (!isNonEmptyString(q.createdAt)) {
    throw new Error(`題目 ${q.id} 缺少有效的 createdAt`);
  }

  return {
    id: q.id,
    question: q.question,
    type: q.type,
    options: q.options,
    answer: q.answer,
    explanation: q.explanation,
    tags: q.tags.filter((t) => t.trim().length > 0),
    sourceType: q.sourceType,
    sourceLabel: q.sourceLabel,
    createdAt: q.createdAt,
  };
}

/**
 * Load and validate the static question bank JSON from GitHub Pages-safe BASE_URL.
 */
export async function loadQuestionBank(): Promise<QuestionBank> {
  const url = `${import.meta.env.BASE_URL}data/questions.json?v=${Date.now()}`;

  let response: Response;
  try {
    response = await fetch(url, { cache: 'no-store' });
  } catch (err) {
    throw new Error(
      `網路連線異常，無法讀取題庫檔案：${err instanceof Error ? err.message : String(err)}`
    );
  }

  if (!response.ok) {
    throw new Error(`無法載入題庫檔案（HTTP ${response.status}）`);
  }

  let parsed: unknown;
  try {
    parsed = await response.json();
  } catch {
    throw new Error('題庫檔案內容不是有效的 JSON 格式，請檢查 questions.json 語法。');
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('題庫 JSON 根結構必須為包含 questions 陣列的物件。');
  }

  const bank = parsed as Record<string, unknown>;
  if (!isNonEmptyString(bank.schemaVersion)) {
    throw new Error('題庫 JSON 缺少有效的 schemaVersion 欄位。');
  }
  if (!isNonEmptyString(bank.updatedAt)) {
    throw new Error('題庫 JSON 缺少有效的 updatedAt 欄位。');
  }
  if (!Array.isArray(bank.questions)) {
    throw new Error('題庫 JSON 缺少 questions 陣列。');
  }

  const questions = bank.questions.map((item, idx) => validateQuestionItem(item, idx));

  return {
    schemaVersion: bank.schemaVersion,
    updatedAt: bank.updatedAt,
    questions,
  };
}
