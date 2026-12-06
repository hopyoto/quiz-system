import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import multer from 'multer';
import {
  buildGeneratePrompt,
  buildParsePastExamPrompt,
  detectAgy,
  detectAgyModels,
  redactLocalPaths,
  redactSensitiveText,
  runAgyHeadless,
  terminateAllActiveAgyProcesses,
} from './agyClient.js';
import {
  CHUNK_TARGET_CHARS,
  HOST,
  MAX_BATCHES_PER_REQUEST,
  MAX_CHUNKS,
  MAX_DIRECT_CHARS,
  MAX_PROMPT_UTF8_BYTES,
  MAX_QUESTIONS_PER_BATCH,
  MAX_REQUEST_DURATION_MS,
  MAX_SOURCE_LABEL_CHARS,
  MAX_STYLE_INSTRUCTIONS_CHARS,
  MAX_TAG_LENGTH,
  MAX_TAGS_COUNT,
  PORT,
  QUESTIONS_FILE_PATH,
  SERVER_SOCKET_TIMEOUT_MS,
  VALID_EFFORT_LEVELS,
  VALID_MODEL_ID_REGEX,
} from './config.js';
import {
  appendQuestions,
  createHttpError,
  deleteQuestion,
  findDuplicateQuestions,
  normalizeCandidateQuestion,
  readQuestionBank,
  updateQuestion,
  validateQuestion,
} from './questionStore.js';
import {
  getPastExamCsvTemplate,
  getPastExamJsonTemplate,
  parseStructuredPastExam,
} from './structuredImport.js';
import {
  decodeUploadFilename,
  extractTextFromBuffer,
  splitTextIntoChunks,
  stripControlChars,
} from './textExtractor.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PUBLIC_DIR = path.resolve(__dirname, '../public');

const upload = multer({
  storage: multer.memoryStorage(),
  limits: {
    fileSize: 20 * 1024 * 1024,
  },
});

const ALLOWED_HOSTS = new Set(
  PORT === 80
    ? [`localhost:${PORT}`, `127.0.0.1:${PORT}`, 'localhost', '127.0.0.1']
    : [`localhost:${PORT}`, `127.0.0.1:${PORT}`]
);

const ALLOWED_ORIGINS = new Set([
  `http://localhost:${PORT}`,
  `http://127.0.0.1:${PORT}`,
]);

function extractRefererOrigin(rawReferer) {
  if (typeof rawReferer !== 'string' || !rawReferer.trim()) return '';
  try {
    return new URL(rawReferer.trim()).origin;
  } catch {
    return '__invalid__';
  }
}

const app = express();
app.disable('x-powered-by');

// Security headers on all local-admin responses.
app.use((_req, res, next) => {
  res.setHeader(
    'Content-Security-Policy',
    "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; font-src 'self'; object-src 'none'; base-uri 'self'; form-action 'self'; frame-ancestors 'none'"
  );
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'same-origin');
  res.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
  res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
  next();
});

// Strict Host header allowlist to block DNS Rebinding attacks.
app.use((req, res, next) => {
  const rawHost = String(req.headers.host ?? '')
    .trim()
    .toLowerCase();
  if (!rawHost || !ALLOWED_HOSTS.has(rawHost)) {
    return res.status(403).json({
      error: '拒絕存取：不允許的 Host 標頭（防範 DNS Rebinding 攻擊）',
    });
  }
  return next();
});

// Strict Origin, Referer, Sec-Fetch-Site, and X-Local-Admin enforcement to block CSRF (no wildcard CORS).
app.use((req, res, next) => {
  const origin = typeof req.headers.origin === 'string' ? req.headers.origin.trim() : '';
  const refererOrigin = extractRefererOrigin(req.headers.referer);
  const secFetchSite =
    typeof req.headers['sec-fetch-site'] === 'string'
      ? req.headers['sec-fetch-site'].trim().toLowerCase()
      : '';
  const secFetchMode =
    typeof req.headers['sec-fetch-mode'] === 'string'
      ? req.headers['sec-fetch-mode'].trim().toLowerCase()
      : '';

  if (origin && !ALLOWED_ORIGINS.has(origin)) {
    return res.status(403).json({
      error: '拒絕跨站存取：Origin 不在允許的本機清單內',
    });
  }

  const isTopLevelStaticNavigate =
    (req.method === 'GET' || req.method === 'HEAD') &&
    !req.path.startsWith('/api/') &&
    secFetchMode === 'navigate';

  if (!isTopLevelStaticNavigate && refererOrigin && !ALLOWED_ORIGINS.has(refererOrigin)) {
    return res.status(403).json({
      error: '拒絕跨站存取：Referer 不在允許的本機清單內',
    });
  }

  if (
    !isTopLevelStaticNavigate &&
    secFetchSite &&
    secFetchSite !== 'same-origin' &&
    secFetchSite !== 'none'
  ) {
    return res.status(403).json({
      error: '拒絕跨站存取：Sec-Fetch-Site 非同源請求',
    });
  }

  if (req.method === 'OPTIONS') {
    return res.sendStatus(204);
  }

  if (req.method !== 'GET' && req.method !== 'HEAD') {
    const hasTrustedOrigin = Boolean(origin && ALLOWED_ORIGINS.has(origin));
    const hasTrustedReferer = Boolean(refererOrigin && ALLOWED_ORIGINS.has(refererOrigin));
    if (!hasTrustedOrigin && !hasTrustedReferer) {
      return res.status(403).json({
        error: '拒絕存取：狀態變更請求必須包含合法的本機 Origin 或 Referer 標頭（防範 CSRF）',
      });
    }
    if (req.get('x-local-admin') !== '1') {
      return res.status(403).json({
        error: '拒絕存取：缺少必要的 X-Local-Admin 安全標頭（防範跨站表單提交）',
      });
    }
  }

  return next();
});

app.use(express.json({ limit: '5mb' }));
app.use(express.static(PUBLIC_DIR));

function parseTagsInput(raw) {
  let items = [];
  if (Array.isArray(raw)) {
    items = raw.map((t) => stripControlChars(t).trim()).filter(Boolean);
  } else if (typeof raw === 'string') {
    items = stripControlChars(raw)
      .split(/[,，|、]/)
      .map((t) => t.trim())
      .filter(Boolean);
  }
  if (items.length > MAX_TAGS_COUNT) {
    throw createHttpError(`分類標籤數量不可超過 ${MAX_TAGS_COUNT} 個`, 400);
  }
  return items.map((t) => (t.length > MAX_TAG_LENGTH ? t.slice(0, MAX_TAG_LENGTH) : t));
}

function sanitizeSourceLabel(raw, fallback) {
  const cleaned = stripControlChars(raw ?? '').trim();
  const base = cleaned || stripControlChars(fallback ?? '').trim() || '未分類來源';
  return base.length > MAX_SOURCE_LABEL_CHARS ? base.slice(0, MAX_SOURCE_LABEL_CHARS) : base;
}

function validateOptionalModelId(raw) {
  const cleaned = typeof raw === 'string' ? stripControlChars(raw).trim() : '';
  if (cleaned && (!VALID_MODEL_ID_REGEX.test(cleaned) || cleaned.includes('..'))) {
    throw createHttpError(
      '無效的模型 ID 格式（僅允許英數字、.、_、-、/、:，不可為 - 開頭或包含 ..）',
      400
    );
  }
  return cleaned;
}

function parseBooleanFlag(value, defaultValue = false) {
  if (typeof value === 'boolean') return value;
  if (typeof value === 'string') {
    const lower = value.trim().toLowerCase();
    if (lower === 'true' || lower === '1' || lower === 'on') return true;
    if (lower === 'false' || lower === '0' || lower === 'off') return false;
  }
  return defaultValue;
}

async function resolveCombinedSourceText(req) {
  const parts = [];
  let sourceFormat = 'text';
  let pageCount = null;
  let filename = '';

  if (req.file) {
    const extracted = await extractTextFromBuffer(req.file);
    parts.push(extracted.text);
    sourceFormat = extracted.format;
    pageCount = extracted.pageCount;
    filename = extracted.filename;
  }

  const pasted =
    typeof req.body?.text === 'string' ? stripControlChars(req.body.text).trim() : '';
  if (pasted) {
    parts.push(pasted);
  }

  const combinedText = stripControlChars(parts.join('\n\n')).trim();
  if (!combinedText) {
    throw createHttpError('請上傳檔案（.pdf / .md / .txt）或貼上文字內容', 400);
  }

  return {
    combinedText,
    sourceFormat,
    pageCount,
    filename,
  };
}

function distributeCountAcrossChunks(totalCount, chunkCount) {
  const base = Math.floor(totalCount / chunkCount);
  const remainder = totalCount % chunkCount;
  const counts = [];
  for (let i = 0; i < chunkCount; i += 1) {
    counts.push(base + (i < remainder ? 1 : 0));
  }
  return counts;
}

/**
 * Split generation across text chunks and cap each agy invocation to maxPerBatch questions.
 * @param {string[]} chunks
 * @param {number} totalCount
 * @param {number} maxPerBatch
 */
function buildGenerateBatchPlan(chunks, totalCount, maxPerBatch = MAX_QUESTIONS_PER_BATCH) {
  const countsPerChunk = distributeCountAcrossChunks(totalCount, chunks.length);
  const plan = [];

  for (let i = 0; i < chunks.length; i += 1) {
    const chunkTarget = countsPerChunk[i];
    if (chunkTarget <= 0) continue;

    const subBatchCount = Math.ceil(chunkTarget / maxPerBatch);
    const subBatchCounts = distributeCountAcrossChunks(chunkTarget, subBatchCount);
    for (const batchTarget of subBatchCounts) {
      if (batchTarget <= 0) continue;
      plan.push({
        chunkIndex: i + 1,
        sourceText: chunks[i],
        count: batchTarget,
      });
    }
  }

  return plan.map((entry, idx) => ({
    ...entry,
    batchIndex: idx + 1,
    totalBatches: plan.length,
  }));
}

function prepareChunks(combinedText, autoChunk) {
  const charCount = combinedText.length;
  const utf8Bytes = Buffer.byteLength(combinedText, 'utf8');
  const exceedsDirectLimit = charCount > MAX_DIRECT_CHARS || utf8Bytes > 85000;

  if (exceedsDirectLimit && !autoChunk) {
    throw createHttpError(
      `輸入文字共 ${charCount.toLocaleString()} 字元（${utf8Bytes.toLocaleString()} bytes），超過單次 ${MAX_DIRECT_CHARS.toLocaleString()} 字元上限。請勾選「超過 ${MAX_DIRECT_CHARS.toLocaleString()} 字自動分段」或自行分批送出。`,
      400
    );
  }

  const chunks = splitTextIntoChunks(combinedText);
  if (chunks.length > MAX_CHUNKS) {
    throw createHttpError(
      `文件分段後共有 ${chunks.length} 段（超過單次最多 ${MAX_CHUNKS} 段的上限），建議拆分為多個章節檔案分批處理。`,
      400
    );
  }

  return {
    charCount,
    utf8Bytes,
    chunks,
    wasChunked: chunks.length > 1,
  };
}

/**
 * Track client disconnection and overall multi-batch wall-clock deadline so child processes
 * are immediately terminated when a browser tab closes, cancels, or exceeds total budget.
 */
function createRequestAbortContext(req, res, maxDurationMs = MAX_REQUEST_DURATION_MS) {
  const controller = new AbortController();
  let abortReason = null;

  const triggerAbort = (reason) => {
    if (!controller.signal.aborted) {
      abortReason = reason;
      controller.abort();
    }
  };

  const onReqAborted = () => triggerAbort('client_disconnected');
  const onReqClose = () => {
    if (!req.complete && !res.writableEnded) {
      triggerAbort('client_disconnected');
    }
  };
  const onResClose = () => {
    if (!res.writableEnded) {
      triggerAbort('client_disconnected');
    }
  };

  req.on('aborted', onReqAborted);
  req.on('close', onReqClose);
  res.on('close', onResClose);

  const deadlineTimer = setTimeout(() => {
    triggerAbort('request_deadline_exceeded');
  }, maxDurationMs);
  deadlineTimer.unref();

  const cleanup = () => {
    clearTimeout(deadlineTimer);
    req.off('aborted', onReqAborted);
    req.off('close', onReqClose);
    res.off('close', onResClose);
  };

  return {
    signal: controller.signal,
    getAbortReason: () => abortReason,
    cleanup,
  };
}

app.get('/api/health', async (req, res, next) => {
  try {
    const refresh = req.query.refresh === '1' || req.query.refresh === 'true';
    const agy = await detectAgy({ refresh });
    res.json({
      status: 'ok',
      host: HOST,
      port: PORT,
      agy: {
        available: agy.available,
        version: agy.version,
        error: agy.error ? redactSensitiveText(agy.error) : null,
        checkedAt: agy.checkedAt,
      },
      questionsFile: 'web/public/data/questions.json',
      maxDirectChars: MAX_DIRECT_CHARS,
      chunkTargetChars: CHUNK_TARGET_CHARS,
      maxQuestionsPerBatch: MAX_QUESTIONS_PER_BATCH,
      maxBatchesPerRequest: MAX_BATCHES_PER_REQUEST,
    });
  } catch (err) {
    next(err);
  }
});

app.get('/api/models', async (req, res) => {
  const refresh = req.query.refresh === '1' || req.query.refresh === 'true';
  try {
    const result = await detectAgyModels({ refresh });
    res.json({
      available: result.available,
      models: result.models,
      error: result.error ? redactSensitiveText(result.error) : null,
      checkedAt: result.checkedAt,
    });
  } catch (err) {
    res.json({
      available: false,
      models: [],
      error: redactSensitiveText(err instanceof Error ? err.message : String(err)),
      checkedAt: new Date().toISOString(),
    });
  }
});

app.get('/api/questions', async (req, res, next) => {
  try {
    const bank = await readQuestionBank(QUESTIONS_FILE_PATH);
    const q = String(req.query.q ?? '').trim().toLowerCase();
    const tag = String(req.query.tag ?? '').trim();
    const sourceType = String(req.query.sourceType ?? '').trim();
    const type = String(req.query.type ?? '').trim();

    const tagSet = new Set();
    for (const item of bank.questions) {
      if (Array.isArray(item.tags)) {
        item.tags.forEach((t) => {
          if (t && t.trim()) tagSet.add(t.trim());
        });
      }
    }

    const filtered = bank.questions.filter((item) => {
      if (sourceType && item.sourceType !== sourceType) return false;
      if (type && item.type !== type) return false;
      if (tag && (!Array.isArray(item.tags) || !item.tags.includes(tag))) return false;
      if (q) {
        const haystack = [
          item.id,
          item.question,
          item.explanation,
          item.sourceLabel,
          ...(Array.isArray(item.tags) ? item.tags : []),
          ...(Array.isArray(item.options) ? item.options.map((o) => o.text) : []),
        ]
          .join('\n')
          .toLowerCase();
        if (!haystack.includes(q)) return false;
      }
      return true;
    });

    res.json({
      schemaVersion: bank.schemaVersion,
      updatedAt: bank.updatedAt,
      totalCount: bank.questions.length,
      filteredCount: filtered.length,
      availableTags: Array.from(tagSet).sort((a, b) => a.localeCompare(b, 'zh-Hant')),
      allQuestionStems: bank.questions.map((item) => ({
        id: item.id,
        question: item.question,
      })),
      questions: filtered,
    });
  } catch (err) {
    next(err);
  }
});

app.post('/api/questions/batch', async (req, res, next) => {
  try {
    const questions = req.body?.questions;
    const allowDuplicates = parseBooleanFlag(req.body?.allowDuplicates, false);

    if (!Array.isArray(questions) || questions.length === 0) {
      throw createHttpError('請至少提供 1 筆欲寫入的題目', 400);
    }

    const bank = await readQuestionBank(QUESTIONS_FILE_PATH);
    const duplicates = findDuplicateQuestions(questions, bank.questions);
    if (duplicates.length > 0 && !allowDuplicates) {
      return res.status(409).json({
        error: `偵測到 ${duplicates.length} 題與現有題庫或同批題目高度相似／重複，請確認後再決定是否強制寫入。`,
        duplicates,
      });
    }

    const result = await appendQuestions(questions, QUESTIONS_FILE_PATH);
    return res.status(201).json({
      added: result.added,
      total: result.total,
      updatedAt: result.bank.updatedAt,
      questions: result.questions,
    });
  } catch (err) {
    return next(err);
  }
});

app.put('/api/questions/:id', async (req, res, next) => {
  try {
    const result = await updateQuestion(req.params.id, req.body, QUESTIONS_FILE_PATH);
    res.json(result);
  } catch (err) {
    next(err);
  }
});

app.delete('/api/questions/:id', async (req, res, next) => {
  try {
    const result = await deleteQuestion(req.params.id, QUESTIONS_FILE_PATH);
    res.json(result);
  } catch (err) {
    next(err);
  }
});

app.get('/api/templates/past-exam.csv', (_req, res) => {
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', 'attachment; filename="past-exam-template.csv"');
  res.send(getPastExamCsvTemplate());
});

app.get('/api/templates/past-exam.json', (_req, res) => {
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Content-Disposition', 'attachment; filename="past-exam-template.json"');
  res.send(getPastExamJsonTemplate());
});

app.post('/api/import/structured', upload.single('file'), async (req, res, next) => {
  try {
    let format = String(req.body?.format ?? '')
      .trim()
      .toLowerCase();
    let rawText = typeof req.body?.rawText === 'string' ? req.body.rawText : '';

    if (req.file) {
      const filename = decodeUploadFilename(req.file.originalname);
      const ext = path.extname(filename).toLowerCase();
      if (ext !== '.csv' && ext !== '.json') {
        throw createHttpError(
          `不支援的結構化匯入檔案副檔名「${ext || '無'}」，僅允許上傳 .csv 或 .json 檔案`,
          400
        );
      }
      const prefix = req.file.buffer.subarray(0, Math.min(req.file.buffer.length, 8));
      if (
        prefix.indexOf('%PDF-') === 0 ||
        (prefix.length >= 4 && prefix[0] === 0x50 && prefix[1] === 0x4b)
      ) {
        throw createHttpError('上傳檔案為 PDF 或壓縮檔二進位內容，非純文字 CSV / JSON', 400);
      }
      if (!format) {
        format = ext === '.csv' ? 'csv' : 'json';
      }
      rawText = req.file.buffer.toString('utf8');
    }

    if (!rawText.trim()) {
      throw createHttpError('請上傳 CSV 或 JSON 檔案（或提供 rawText）', 400);
    }

    const fallbackSourceLabel = sanitizeSourceLabel(req.body?.sourceLabel, '考古題匯入');
    const fallbackTags = parseTagsInput(req.body?.tags);
    const commit = parseBooleanFlag(req.body?.commit, false);
    const allowDuplicates = parseBooleanFlag(req.body?.allowDuplicates, false);

    const { validQuestions, rowErrors } = parseStructuredPastExam({
      format,
      text: stripControlChars(rawText),
      fallbackSourceLabel,
      fallbackTags,
    });

    const bank = await readQuestionBank(QUESTIONS_FILE_PATH);
    const duplicates = findDuplicateQuestions(validQuestions, bank.questions);

    if (commit) {
      if (rowErrors.length > 0) {
        return res.status(400).json({
          error: `共有 ${rowErrors.length} 筆資料格式驗證失敗，尚未寫入題庫`,
          rowErrors,
          validCount: validQuestions.length,
        });
      }
      if (validQuestions.length === 0) {
        throw createHttpError('沒有可寫入的有效題目', 400);
      }
      if (duplicates.length > 0 && !allowDuplicates) {
        return res.status(409).json({
          error: `偵測到 ${duplicates.length} 題與現有題庫或同批題目高度相似／重複，建議先上傳至待審核區確認或選擇強制寫入。`,
          duplicates,
          rowErrors: [],
        });
      }

      const saved = await appendQuestions(validQuestions, QUESTIONS_FILE_PATH);
      return res.status(201).json({
        committed: true,
        added: saved.added,
        total: saved.total,
        updatedAt: saved.bank.updatedAt,
        questions: saved.questions,
        duplicates,
        rowErrors: [],
      });
    }

    return res.json({
      committed: false,
      questions: validQuestions,
      duplicates,
      rowErrors,
    });
  } catch (err) {
    return next(err);
  }
});

app.post('/api/ai/generate', upload.single('file'), async (req, res, next) => {
  try {
    const { combinedText, sourceFormat, pageCount, filename } =
      await resolveCombinedSourceText(req);

    const rawCount = Number(req.body?.count ?? 5);
    const count = Number.isFinite(rawCount)
      ? Math.min(30, Math.max(1, Math.round(rawCount)))
      : 5;

    const difficulty = ['easy', 'medium', 'hard', 'mixed'].includes(req.body?.difficulty)
      ? req.body.difficulty
      : 'medium';

    const questionType = ['single', 'multiple', 'mixed'].includes(req.body?.questionType)
      ? req.body.questionType
      : 'single';

    const effort = VALID_EFFORT_LEVELS.includes(req.body?.effort)
      ? req.body.effort
      : '';

    const model = validateOptionalModelId(req.body?.model);
    const tags = parseTagsInput(req.body?.tags);
    const sourceLabel = sanitizeSourceLabel(
      req.body?.sourceLabel,
      filename ? path.parse(filename).name : 'AI 出題講義'
    );
    const styleInstructions =
      typeof req.body?.styleInstructions === 'string'
        ? stripControlChars(req.body.styleInstructions).trim()
        : '';
    if (styleInstructions.length > MAX_STYLE_INSTRUCTIONS_CHARS) {
      throw createHttpError(
        `額外出題風格指示不可超過 ${MAX_STYLE_INSTRUCTIONS_CHARS} 字元（目前 ${styleInstructions.length} 字元）`,
        400
      );
    }
    const autoChunk = parseBooleanFlag(req.body?.autoChunk, true);

    const { charCount, utf8Bytes, chunks, wasChunked } = prepareChunks(
      combinedText,
      autoChunk
    );

    const batchPlan = buildGenerateBatchPlan(chunks, count, MAX_QUESTIONS_PER_BATCH);
    if (batchPlan.length > MAX_BATCHES_PER_REQUEST) {
      throw createHttpError(
        `單次出題共需執行 ${batchPlan.length} 批 agy 呼叫（超過單次最多 ${MAX_BATCHES_PER_REQUEST} 批的安全上限），請減少單次題數或分章節上傳。`,
        400
      );
    }

    // M4 Defense: Pre-validate prompt byte budget (including worst-case 30 previous stems) before running batch 1.
    const worstCaseAvoid = Array.from({ length: 30 }, (_, idx) => `${idx + 1}. ${'預'.repeat(140)}`);
    for (const batch of batchPlan) {
      const estimatedPrompt = buildGeneratePrompt({
        sourceText: batch.sourceText,
        count: batch.count,
        difficulty,
        questionType,
        tags,
        styleInstructions,
        chunkIndex: batch.chunkIndex,
        totalChunks: chunks.length,
        batchIndex: batch.batchIndex,
        totalBatches: batch.totalBatches,
        avoidQuestions: worstCaseAvoid,
      });
      const estimatedBytes = Buffer.byteLength(estimatedPrompt, 'utf8');
      if (estimatedBytes >= MAX_PROMPT_UTF8_BYTES) {
        throw createHttpError(
          `第 ${batch.batchIndex} 批預估提示詞大小（${estimatedBytes.toLocaleString()} bytes）超過系統上限，請啟用自動分段或縮短輸入內容。`,
          400
        );
      }
    }

    req.socket?.setKeepAlive?.(true, 30000);
    const abortCtx = createRequestAbortContext(req, res);
    const normalizedQuestions = [];
    const previousStems = [];
    const warnings = [];
    let completedBatches = 0;
    let partialResult = false;

    try {
      for (const batch of batchPlan) {
        if (abortCtx.signal.aborted) {
          break;
        }

        const promptText = buildGeneratePrompt({
          sourceText: batch.sourceText,
          count: batch.count,
          difficulty,
          questionType,
          tags,
          styleInstructions,
          chunkIndex: batch.chunkIndex,
          totalChunks: chunks.length,
          batchIndex: batch.batchIndex,
          totalBatches: batch.totalBatches,
          avoidQuestions: previousStems,
        });

        let structured;
        try {
          structured = await runAgyHeadless({
            promptText,
            effort,
            model,
            signal: abortCtx.signal,
          });
        } catch (batchErr) {
          if (batchErr?.isAborted || abortCtx.signal.aborted) {
            throw batchErr;
          }
          // M4 Defense: Preserve already-generated valid questions if a subsequent batch fails.
          if (normalizedQuestions.length > 0) {
            partialResult = true;
            warnings.push(
              `第 ${batch.batchIndex}/${batch.totalBatches} 批執行失敗（${redactLocalPaths(batchErr.message)}），已為您保留前 ${completedBatches} 批成功產出的 ${normalizedQuestions.length} 題。`
            );
            break;
          }
          throw batchErr;
        }

        completedBatches += 1;

        if (
          structured._effortFallbackWarning &&
          !warnings.includes(structured._effortFallbackWarning)
        ) {
          warnings.push(structured._effortFallbackWarning);
        }

        for (const rawQ of structured.questions) {
          const normalized = normalizeCandidateQuestion(rawQ, {
            sourceType: 'ai_generated',
            sourceLabel,
            tags,
          });
          const check = validateQuestion(normalized);
          if (check.valid) {
            normalizedQuestions.push(normalized);
            const stemSummary = normalized.question.replace(/\s+/g, ' ').trim();
            if (stemSummary) {
              previousStems.push(stemSummary.slice(0, 140));
            }
          } else {
            warnings.push(
              `略過 1 題格式不完整之輸出：${check.errors.join('；')}`
            );
          }
        }
      }
    } catch (err) {
      if (abortCtx.getAbortReason() === 'client_disconnected' || res.writableEnded) {
        console.info('[local-admin] 客戶端已中斷或取消出題請求，已終止進行中的 agy 子行程群組。');
        return;
      }
      if (abortCtx.getAbortReason() === 'request_deadline_exceeded') {
        if (normalizedQuestions.length > 0) {
          partialResult = true;
          warnings.push(
            `多批出題達到總時限上限，已自動中止後續批次並保留已完成的 ${normalizedQuestions.length} 題。`
          );
        } else {
          throw createHttpError(
            '單次多批出題總耗時超過伺服器安全上限，已自動中止執行；建議減少單次題數或改選較快模型。',
            504
          );
        }
      } else {
        throw err;
      }
    } finally {
      abortCtx.cleanup();
    }

    if (abortCtx.getAbortReason() === 'client_disconnected' || res.writableEnded) {
      return;
    }

    if (normalizedQuestions.length === 0) {
      throw createHttpError('agy 未產出任何符合題庫格式的題目，請檢查輸入資料或重試。', 502);
    }

    const bank = await readQuestionBank(QUESTIONS_FILE_PATH);
    const duplicates = findDuplicateQuestions(normalizedQuestions, bank.questions);
    if (duplicates.length > 0) {
      warnings.push(`偵測到 ${duplicates.length} 題與現有題庫或同批題目高度相似，已於待審核卡片標註提醒。`);
    }

    res.json({
      questions: normalizedQuestions,
      duplicates,
      meta: {
        sourceFormat,
        pageCount,
        charCount,
        utf8Bytes,
        chunksProcessed: chunks.length,
        batchesProcessed: completedBatches,
        plannedBatches: batchPlan.length,
        partialResult,
        maxQuestionsPerBatch: MAX_QUESTIONS_PER_BATCH,
        wasChunked,
        effort,
        model: model || null,
        warnings,
      },
    });
  } catch (err) {
    next(err);
  }
});

app.post('/api/ai/parse-past-exam', upload.single('file'), async (req, res, next) => {
  try {
    const { combinedText, sourceFormat, pageCount, filename } =
      await resolveCombinedSourceText(req);

    const autoExplain = parseBooleanFlag(req.body?.autoExplain, false);
    const effort = VALID_EFFORT_LEVELS.includes(req.body?.effort)
      ? req.body.effort
      : '';
    const model = validateOptionalModelId(req.body?.model);
    const tags = parseTagsInput(req.body?.tags);
    const sourceLabel = sanitizeSourceLabel(
      req.body?.sourceLabel,
      filename ? path.parse(filename).name : '考古題解析'
    );
    const autoChunk = parseBooleanFlag(req.body?.autoChunk, true);

    const { charCount, utf8Bytes, chunks, wasChunked } = prepareChunks(
      combinedText,
      autoChunk
    );

    if (chunks.length > MAX_BATCHES_PER_REQUEST) {
      throw createHttpError(
        `考古題分段共 ${chunks.length} 段（超過單次最多 ${MAX_BATCHES_PER_REQUEST} 批的安全上限），請拆分為較小檔案分批解析。`,
        400
      );
    }

    for (let i = 0; i < chunks.length; i += 1) {
      const estimatedPrompt = buildParsePastExamPrompt({
        sourceText: chunks[i],
        autoExplain,
        tags,
        chunkIndex: i + 1,
        totalChunks: chunks.length,
      });
      const estimatedBytes = Buffer.byteLength(estimatedPrompt, 'utf8');
      if (estimatedBytes >= MAX_PROMPT_UTF8_BYTES) {
        throw createHttpError(
          `第 ${i + 1} 段預估提示詞大小（${estimatedBytes.toLocaleString()} bytes）超過系統上限，請縮短單段長度。`,
          400
        );
      }
    }

    req.socket?.setKeepAlive?.(true, 30000);
    const abortCtx = createRequestAbortContext(req, res);
    const normalizedQuestions = [];
    const warnings = [];
    let completedChunks = 0;
    let partialResult = false;

    try {
      for (let i = 0; i < chunks.length; i += 1) {
        if (abortCtx.signal.aborted) {
          break;
        }

        const promptText = buildParsePastExamPrompt({
          sourceText: chunks[i],
          autoExplain,
          tags,
          chunkIndex: i + 1,
          totalChunks: chunks.length,
        });

        let structured;
        try {
          structured = await runAgyHeadless({
            promptText,
            effort,
            model,
            signal: abortCtx.signal,
          });
        } catch (chunkErr) {
          if (chunkErr?.isAborted || abortCtx.signal.aborted) {
            throw chunkErr;
          }
          if (normalizedQuestions.length > 0) {
            partialResult = true;
            warnings.push(
              `第 ${i + 1}/${chunks.length} 段解析失敗（${redactLocalPaths(chunkErr.message)}），已為您保留前 ${completedChunks} 段成功解析的 ${normalizedQuestions.length} 題。`
            );
            break;
          }
          throw chunkErr;
        }

        completedChunks += 1;

        if (
          structured._effortFallbackWarning &&
          !warnings.includes(structured._effortFallbackWarning)
        ) {
          warnings.push(structured._effortFallbackWarning);
        }

        for (const rawQ of structured.questions) {
          const normalized = normalizeCandidateQuestion(rawQ, {
            sourceType: 'past_exam',
            sourceLabel,
            tags,
          });
          const check = validateQuestion(normalized);
          if (check.valid) {
            normalizedQuestions.push(normalized);
          } else {
            warnings.push(
              `略過 1 題無法對應標準格式之解析結果（${normalized.question.slice(0, 24)}...）：${check.errors.join('；')}`
            );
          }
        }
      }
    } catch (err) {
      if (abortCtx.getAbortReason() === 'client_disconnected' || res.writableEnded) {
        console.info('[local-admin] 客戶端已中斷或取消解析請求，已終止進行中的 agy 子行程群組。');
        return;
      }
      if (abortCtx.getAbortReason() === 'request_deadline_exceeded') {
        if (normalizedQuestions.length > 0) {
          partialResult = true;
          warnings.push(
            `多段解析達到總時限上限，已自動中止後續段落並保留已完成的 ${normalizedQuestions.length} 題。`
          );
        } else {
          throw createHttpError(
            '單次多段解析總耗時超過伺服器安全上限，已自動中止執行；建議縮小單次上傳篇幅或改選較快模型。',
            504
          );
        }
      } else {
        throw err;
      }
    } finally {
      abortCtx.cleanup();
    }

    if (abortCtx.getAbortReason() === 'client_disconnected' || res.writableEnded) {
      return;
    }

    if (normalizedQuestions.length === 0) {
      throw createHttpError(
        '未能從文件中解析出任何符合格式（含選項與正確答案）的考古題，請確認文件是否包含選項與答案標示。',
        422
      );
    }

    const bank = await readQuestionBank(QUESTIONS_FILE_PATH);
    const duplicates = findDuplicateQuestions(normalizedQuestions, bank.questions);
    if (duplicates.length > 0) {
      warnings.push(`偵測到 ${duplicates.length} 題與現有題庫或同批題目高度相似，已於待審核卡片標註提醒。`);
    }

    res.json({
      questions: normalizedQuestions,
      duplicates,
      meta: {
        sourceFormat,
        pageCount,
        charCount,
        utf8Bytes,
        chunksProcessed: completedChunks,
        plannedChunks: chunks.length,
        partialResult,
        wasChunked,
        autoExplain,
        effort,
        model: model || null,
        warnings,
      },
    });
  } catch (err) {
    next(err);
  }
});

app.use((err, _req, res, _next) => {
  if (res.headersSent) {
    return;
  }

  if (err instanceof multer.MulterError) {
    const message =
      err.code === 'LIMIT_FILE_SIZE'
        ? '上傳檔案超過 20 MB 大小限制'
        : `檔案上傳錯誤：${err.message}`;
    return res.status(400).json({ error: message });
  }

  if (err?.stderr) {
    console.error('[local-admin] agy stderr 紀錄：\n', String(err.stderr).slice(0, 2000));
  }

  const statusCode = Number(err?.statusCode) || 500;
  const safeMessage =
    redactLocalPaths(err instanceof Error ? err.message : String(err)).trim() ||
    '伺服器處理失敗';

  // H2 Defense: Never expose raw CLI stderr or local home directory paths to HTTP clients.
  return res.status(statusCode).json({
    error: safeMessage,
  });
});

async function startServer() {
  const agyStatus = await detectAgy({ refresh: true });
  const server = app.listen(PORT, HOST, () => {
    console.log(`[local-admin] 本機管理伺服器已啟動：http://localhost:${PORT} (${HOST}:${PORT})`);
    if (agyStatus.available) {
      console.log(
        `[local-admin] Antigravity CLI (agy) 就緒：${agyStatus.version} (${agyStatus.path})`
      );
    } else {
      console.warn(`[local-admin] 警告：${agyStatus.error}`);
    }
    console.log(`[local-admin] 題庫檔案路徑：${QUESTIONS_FILE_PATH}`);
  });

  // Keep headersTimeout (60s), keepAliveTimeout (5s), and requestTimeout (5m) at safe Node defaults;
  // extend only socket idle timeout above max multi-batch execution budget.
  server.setTimeout(SERVER_SOCKET_TIMEOUT_MS);

  const shutdown = (sig) => {
    console.info(`[local-admin] 收到 ${sig}，正在清理執行中的 agy 子行程並關閉伺服器...`);
    terminateAllActiveAgyProcesses({ immediate: false });
    server.close(() => {
      process.exit(0);
    });
    setTimeout(() => {
      terminateAllActiveAgyProcesses({ immediate: true });
      process.exit(0);
    }, 2000).unref();
  };

  process.once('SIGINT', () => shutdown('SIGINT'));
  process.once('SIGTERM', () => shutdown('SIGTERM'));
  process.once('exit', () => {
    terminateAllActiveAgyProcesses({ immediate: true });
  });
}

startServer();
