import {
  createHttpError,
  normalizeCandidateQuestion,
  validateQuestion,
} from './questionStore.js';

/**
 * RFC-4180 compliant CSV parser supporting UTF-8 BOM, quoted commas/newlines, and escaped "".
 * @param {string} csvText
 * @returns {string[][]}
 */
export function parseCsv(csvText) {
  const input = String(csvText ?? '').replace(/^\uFEFF/, '');
  const rows = [];
  let currentRow = [];
  let currentField = '';
  let inQuotes = false;

  for (let i = 0; i < input.length; i += 1) {
    const ch = input[i];
    const next = input[i + 1];

    if (inQuotes) {
      if (ch === '"' && next === '"') {
        currentField += '"';
        i += 1;
      } else if (ch === '"') {
        inQuotes = false;
      } else {
        currentField += ch;
      }
      continue;
    }

    if (ch === '"') {
      inQuotes = true;
    } else if (ch === ',') {
      currentRow.push(currentField);
      currentField = '';
    } else if (ch === '\r' && next === '\n') {
      currentRow.push(currentField);
      rows.push(currentRow);
      currentRow = [];
      currentField = '';
      i += 1;
    } else if (ch === '\n' || ch === '\r') {
      currentRow.push(currentField);
      rows.push(currentRow);
      currentRow = [];
      currentField = '';
    } else {
      currentField += ch;
    }
  }

  if (inQuotes) {
    throw createHttpError('CSV 格式錯誤：引號（"）未正確閉合', 400);
  }

  if (currentField.length > 0 || currentRow.length > 0) {
    currentRow.push(currentField);
    rows.push(currentRow);
  }

  return rows.filter((row) => row.some((cell) => cell.trim() !== ''));
}

/**
 * Generate standard CSV template for structured past-exam import.
 */
export function getPastExamCsvTemplate() {
  const rows = [
    [
      'question',
      'type',
      'optionA',
      'optionB',
      'optionC',
      'optionD',
      'optionE',
      'answer',
      'explanation',
      'tags',
      'sourceLabel',
    ],
    [
      '在時間複雜度分析中，快速排序法（Quick Sort）在平均情況下的時間複雜度為何？',
      'single',
      'O(n)',
      'O(n log n)',
      'O(n^2)',
      'O(log n)',
      '',
      'B',
      '快速排序在平均情況下每次分割接近平衡，遞迴深度為 O(log n)，每層處理 O(n)，總複雜度為 O(n log n)。',
      '資料結構|演算法',
      '113年考古題',
    ],
    [
      '下列哪些協定屬於 TCP/IP 模型的應用層協定？（多選）',
      'multiple',
      'HTTP',
      'TCP',
      'DNS',
      'SMTP',
      'ICMP',
      'A|C|D',
      'HTTP、DNS 與 SMTP 皆屬於應用層協定；TCP 位於傳輸層；ICMP 位於網路層。',
      '計算機網路|考古題',
      '113年考古題',
    ],
  ];

  const escapeCell = (value) => {
    const str = String(value ?? '');
    if (/[",\r\n]/.test(str)) {
      return `"${str.replace(/"/g, '""')}"`;
    }
    return str;
  };

  const csvBody = rows.map((row) => row.map(escapeCell).join(',')).join('\r\n');
  return `\uFEFF${csvBody}\r\n`;
}

/**
 * Generate standard JSON template for structured past-exam import.
 */
export function getPastExamJsonTemplate() {
  const template = {
    questions: [
      {
        question:
          '關聯式資料庫中，若要確保資料表中的某一欄位值不可為 NULL 且不可重複，應設定哪種約束？',
        type: 'single',
        options: [
          { key: 'A', text: 'FOREIGN KEY' },
          { key: 'B', text: 'PRIMARY KEY' },
          { key: 'C', text: 'CHECK' },
          { key: 'D', text: 'DEFAULT' },
        ],
        answer: ['B'],
        explanation:
          'PRIMARY KEY（主鍵）同時具備 NOT NULL 與 UNIQUE 的約束特性；FOREIGN KEY 用於參照完整性。',
        tags: ['資料庫系統'],
        sourceLabel: '113年考古題',
      },
      {
        question: '下列關於作業系統行程（Process）與執行緒（Thread）的敘述，哪些正確？（多選）',
        type: 'multiple',
        options: [
          { key: 'A', text: '同一行程內的執行緒共享程式碼區段與全域變數' },
          { key: 'B', text: '每個執行緒擁有獨立的堆疊（Stack）與暫存器狀態' },
          { key: 'C', text: '行程切換（Context Switch）通常比同行程內執行緒切換成本更低' },
          { key: 'D', text: '不同行程之間預設擁有獨立的虛擬位址空間' },
        ],
        answer: ['A', 'B', 'D'],
        explanation:
          '同行程內執行緒共享記憶體與資源但各自保留獨立堆疊與暫存器；行程間位址空間隔離，因此行程切換成本通常高於執行緒切換。',
        tags: ['作業系統'],
        sourceLabel: '113年考古題',
      },
    ],
  };

  return `${JSON.stringify(template, null, 2)}\n`;
}

function csvRowToRawQuestion(headerMap, row) {
  const get = (key) => {
    const idx = headerMap.get(key.toLowerCase());
    return idx === undefined ? '' : (row[idx] ?? '').trim();
  };

  const options = [];
  for (const letter of ['A', 'B', 'C', 'D', 'E', 'F']) {
    const text = get(`option${letter}`);
    if (text) {
      options.push({ key: letter, text });
    }
  }

  const rawTags = get('tags')
    ? get('tags')
        .split(/[|,、;；]/)
        .map((s) => s.trim())
        .filter(Boolean)
    : [];

  return {
    question: get('question'),
    type: get('type') || 'single',
    options,
    answer: get('answer'),
    explanation: get('explanation'),
    tags: rawTags,
    sourceLabel: get('sourceLabel'),
  };
}

/**
 * Parse and validate structured CSV or JSON past-exam data.
 */
export function parseStructuredPastExam({
  format,
  text,
  fallbackSourceLabel = '考古題匯入',
  fallbackTags = [],
  allowEmptyTags = false,
}) {
  const normalizedFormat = String(format ?? '')
    .trim()
    .toLowerCase();

  let rawItems = [];

  if (normalizedFormat === 'csv') {
    const rows = parseCsv(text);
    if (rows.length < 2) {
      throw createHttpError('CSV 至少須包含標題列與 1 筆題目資料', 400);
    }

    const headers = rows[0].map((h) => h.trim().toLowerCase());
    const headerMap = new Map();
    headers.forEach((h, idx) => {
      if (h) headerMap.set(h, idx);
    });

    for (const requiredCol of ['question', 'optiona', 'optionb', 'answer']) {
      if (!headerMap.has(requiredCol)) {
        throw createHttpError(`CSV 缺少必要欄位：${requiredCol}`, 400);
      }
    }

    rawItems = rows.slice(1).map((row) => csvRowToRawQuestion(headerMap, row));
  } else if (normalizedFormat === 'json') {
    let parsed;
    try {
      parsed = JSON.parse(String(text ?? '').replace(/^\uFEFF/, ''));
    } catch (err) {
      throw createHttpError(
        `JSON 解析失敗：${err instanceof Error ? err.message : String(err)}`,
        400
      );
    }

    if (Array.isArray(parsed)) {
      rawItems = parsed;
    } else if (parsed && typeof parsed === 'object' && Array.isArray(parsed.questions)) {
      rawItems = parsed.questions;
    } else {
      throw createHttpError('JSON 必須為題目陣列或包含 "questions" 陣列的物件', 400);
    }

    if (rawItems.length === 0) {
      throw createHttpError('JSON 中的題目陣列為空', 400);
    }
  } else {
    throw createHttpError('僅支援 csv 或 json 格式', 400);
  }

  const validQuestions = [];
  const rowErrors = [];

  rawItems.forEach((raw, idx) => {
    const rowNumber = normalizedFormat === 'csv' ? idx + 2 : idx + 1;
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      rowErrors.push({
        row: rowNumber,
        questionPreview: '(無效項目)',
        errors: ['題目必須為物件格式'],
      });
      return;
    }
    const candidateSourceLabel =
      typeof raw.sourceLabel === 'string' || typeof raw.sourceLabel === 'number'
        ? String(raw.sourceLabel).trim()
        : '';
    const normalized = normalizeCandidateQuestion(raw, {
      sourceType: 'past_exam',
      sourceLabel: candidateSourceLabel || fallbackSourceLabel,
      tags: fallbackTags,
    });
    const check = validateQuestion(normalized, { allowEmptyTags });
    if (check.valid) {
      validQuestions.push(normalized);
    } else {
      rowErrors.push({
        row: rowNumber,
        questionPreview: normalized.question.slice(0, 40) || '(空白題幹)',
        errors: check.errors,
      });
    }
  });

  return {
    validQuestions,
    rowErrors,
  };
}
