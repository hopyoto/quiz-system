import fsp from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import multer from 'multer';
import {
  ABORT_REASONS,
  buildGeneratePrompt,
  buildParsePastExamPrompt,
  detectAgy,
  detectAgyModels,
  detectAgyUsage,
  redactLocalPaths,
  redactSensitiveText,
  runAgyHeadless,
  terminateAllActiveAgyProcesses,
} from './agyClient.js';
import {
  CHUNK_TARGET_CHARS,
  CHUNK_UPLOAD_SWITCH_BYTES,
  DEFAULT_UPLOAD_CHUNK_BYTES,
  EXTRA_ALLOWED_ORIGINS,
  formatBytesAsMbLabel,
  HOST,
  MAX_BATCHES_PER_REQUEST,
  MAX_CHUNKS,
  MAX_DIRECT_CHARS,
  MAX_PPTX_UNCOMPRESSED_BYTES,
  MAX_PROMPT_UTF8_BYTES,
  MAX_QUESTIONS_PER_BATCH,
  MAX_REQUEST_DURATION_MS,
  MAX_SOURCE_LABEL_CHARS,
  MAX_STRUCTURED_IMPORT_BYTES,
  MAX_STYLE_INSTRUCTIONS_CHARS,
  MAX_TAG_LENGTH,
  MAX_TAGS_COUNT,
  MAX_UPLOAD_CHUNK_BYTES,
  MAX_UPLOAD_FILE_BYTES,
  MAX_UPLOAD_FILE_MB,
  MAX_VISION_IMAGES_PER_BATCH,
  PORT,
  QUESTIONS_FILE_PATH,
  SERVER_SOCKET_TIMEOUT_MS,
  VALID_DIFFICULTIES,
  VALID_EFFORT_LEVELS,
  VALID_MODEL_ID_REGEX,
  VALID_PPTX_VISION_MODES,
} from './config.js';
import {
  inspectPublishStatus,
  publishQuestionsBank,
} from './gitPublisher.js';
import {
  listInboxFiles,
  removeInboxFileIfSafe,
  resolveSafeInboxFile,
} from './inboxManager.js';
import {
  appendQuestions,
  batchUpdateQuestionTags,
  createHttpError,
  DANGEROUS_OBJECT_KEYS,
  deleteQuestion,
  findDuplicateQuestions,
  normalizeCandidateQuestion,
  readQuestionBank,
  sanitizeTagList,
  updateQuestion,
  validateQuestion,
} from './questionStore.js';
import {
  abortActiveJobForShutdown,
  appendItemsToReviewQueue,
  buildPastExamStyleReference,
  cancelActiveJob,
  createMaterialFromUpload,
  enqueueMaterialNextBatch,
  enqueueSchedulerRunNow,
  getActiveRunStatus,
  getSchedulerOverview,
  removeMaterialById,
  startSchedulerLoop,
  stopSchedulerLoop,
  updateSchedulerConfig,
  waitForActiveJobSettlement,
  withAgyExecutionLock,
} from './scheduler.js';
import {
  ensureStateDirectories,
  mutateMaterialsState,
  mutateReviewQueueState,
  readMaterialsState,
  readReviewQueueState,
  readSchedulerState,
} from './stateStore.js';
import {
  getPastExamCsvTemplate,
  getPastExamJsonTemplate,
  parseStructuredPastExam,
} from './structuredImport.js';
import {
  buildStructuredChunks,
  decodeUploadFilename,
  detectConversionTools,
  extractDocumentFromBuffer,
  extractTextFromBuffer,
  renderPdfPagesToPngBuffers,
  splitTextIntoChunks,
  stripControlChars,
  terminateAllActiveExtractorProcesses,
  validateUploadedFileOnDisk,
} from './textExtractor.js';
import {
  abortChunkedUpload,
  cleanupOrphanTmpUploads,
  cleanupRequestTempFiles,
  completeChunkedUpload,
  createSingleDiskUploadMiddleware,
  initChunkedUpload,
  resolveRequestUploadedFile,
  writeUploadChunkStream,
} from './uploadManager.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PUBLIC_DIR = path.resolve(__dirname, '../public');

const EFFECTIVE_STRUCTURED_IMPORT_BYTES = Math.min(
  MAX_UPLOAD_FILE_BYTES,
  MAX_STRUCTURED_IMPORT_BYTES
);

const uploadSingleFile = createSingleDiskUploadMiddleware({
  fieldName: 'file',
  maxFileBytes: MAX_UPLOAD_FILE_BYTES,
});

const uploadStructuredImportFile = createSingleDiskUploadMiddleware({
  fieldName: 'file',
  maxFileBytes: EFFECTIVE_STRUCTURED_IMPORT_BYTES,
});

let reviewCommitInProgress = false;

const ALLOWED_HOSTS = new Set([
  ...(PORT === 80
    ? [`localhost:${PORT}`, `127.0.0.1:${PORT}`, 'localhost', '127.0.0.1']
    : [`localhost:${PORT}`, `127.0.0.1:${PORT}`]),
  ...EXTRA_ALLOWED_ORIGINS.map((origin) => new URL(origin).host.toLowerCase()),
]);

const ALLOWED_ORIGINS = new Set([
  `http://localhost:${PORT}`,
  `http://127.0.0.1:${PORT}`,
  ...EXTRA_ALLOWED_ORIGINS,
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
  return sanitizeTagList(raw, {
    rejectDangerous: false,
    maxCount: MAX_TAGS_COUNT,
    maxLength: MAX_TAG_LENGTH,
  });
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

async function resolveCombinedSourceText(req, { signal = null } = {}) {
  const parts = [];
  let sourceFormat = 'text';
  let pageCount = null;
  let filename = '';

  const uploadedFile = await resolveRequestUploadedFile(req, { purpose: 'document' });
  if (uploadedFile) {
    const extracted = await extractTextFromBuffer(uploadedFile, { signal });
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
    throw createHttpError('請上傳檔案（.pdf / .pptx / .md / .txt）或貼上文字內容', 400);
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

    const chunkItem =
      typeof chunks[i] === 'string'
        ? {
            chunkIndex: i + 1,
            pageRange: '',
            text: chunks[i],
            images: [],
            pdfRenderPages: [],
          }
        : chunks[i];

    const subBatchCount = Math.ceil(chunkTarget / maxPerBatch);
    const subBatchCounts = distributeCountAcrossChunks(chunkTarget, subBatchCount);
    for (let s = 0; s < subBatchCounts.length; s += 1) {
      const batchTarget = subBatchCounts[s];
      if (batchTarget <= 0) continue;
      plan.push({
        chunkIndex: chunkItem.chunkIndex || i + 1,
        pageRange: chunkItem.pageRange || '',
        sourceText: chunkItem.text,
        images: s === 0 ? chunkItem.images || [] : [],
        pdfRenderPages: s === 0 ? chunkItem.pdfRenderPages || [] : [],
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
 * Track client disconnection and overall multi-batch wall-clock deadline for SYNCHRONOUS endpoints only
 * (`/api/ai/generate` and `/api/ai/parse-past-exam`).
 * Uses `res.on('close', () => { if (!res.writableEnded) ... })` exclusively — never `req.on('close')`
 * (which fires as soon as request body consumption finishes in Node.js 22) and is NEVER attached to
 * background 202 Accepted material / scheduler tasks.
 */
function createRequestAbortContext(_req, res, maxDurationMs = MAX_REQUEST_DURATION_MS) {
  const controller = new AbortController();
  let abortReason = null;

  const triggerAbort = (reason) => {
    if (!controller.signal.aborted) {
      abortReason = reason;
      controller.abort(reason);
    }
  };

  const onResClose = () => {
    if (!res.writableEnded) {
      triggerAbort(ABORT_REASONS.CLIENT_DISCONNECTED);
    }
  };

  res.on('close', onResClose);

  const deadlineTimer = setTimeout(() => {
    triggerAbort(ABORT_REASONS.REQUEST_DEADLINE_EXCEEDED);
  }, maxDurationMs);
  deadlineTimer.unref();

  const cleanup = () => {
    clearTimeout(deadlineTimer);
    res.off('close', onResClose);
  };

  return {
    controller,
    signal: controller.signal,
    getAbortReason: () =>
      abortReason ||
      (typeof controller.signal.reason === 'string' ? controller.signal.reason : null),
    cleanup,
  };
}

app.get('/api/health', async (req, res, next) => {
  try {
    const refresh = req.query.refresh === '1' || req.query.refresh === 'true';
    const [agy, tools, scheduler] = await Promise.all([
      detectAgy({ refresh }),
      detectConversionTools({ refresh }),
      readSchedulerState(),
    ]);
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
      tools: {
        soffice: {
          available: tools.soffice.available,
          version: tools.soffice.version,
        },
        gs: {
          available: tools.gs.available,
          version: tools.gs.version,
        },
      },
      scheduler: {
        enabled: scheduler.enabled,
        activeJob: getActiveRunStatus(),
      },
      questionsFile: 'web/public/data/questions.json',
      maxDirectChars: MAX_DIRECT_CHARS,
      chunkTargetChars: CHUNK_TARGET_CHARS,
      maxQuestionsPerBatch: MAX_QUESTIONS_PER_BATCH,
      maxBatchesPerRequest: MAX_BATCHES_PER_REQUEST,
      maxUploadBytes: MAX_UPLOAD_FILE_BYTES,
      maxUploadMb: MAX_UPLOAD_FILE_MB,
      maxPptxUncompressedMb: Math.round(MAX_PPTX_UNCOMPRESSED_BYTES / (1024 * 1024)),
      chunkUpload: {
        maxChunkBytes: MAX_UPLOAD_CHUNK_BYTES,
        recommendedChunkBytes: DEFAULT_UPLOAD_CHUNK_BYTES,
        switchThresholdBytes: CHUNK_UPLOAD_SWITCH_BYTES,
      },
    });
  } catch (err) {
    next(err);
  }
});

app.get('/api/usage', async (req, res) => {
  const refresh = req.query.refresh === '1' || req.query.refresh === 'true';
  try {
    const usage = await detectAgyUsage({ refresh });
    res.json({
      available: usage.available,
      entries: usage.entries,
      rawLines: usage.rawLines,
      error: usage.error ? redactSensitiveText(usage.error) : null,
      checkedAt: usage.checkedAt,
    });
  } catch (err) {
    res.json({
      available: false,
      entries: [],
      rawLines: [],
      error: redactSensitiveText(err instanceof Error ? err.message : String(err)),
      checkedAt: new Date().toISOString(),
    });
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
    const pastExamTagSet = new Set();
    const tagCountMap = new Map();
    for (const item of bank.questions) {
      if (Array.isArray(item.tags)) {
        const seenOnItem = new Set();
        item.tags.forEach((rawTag) => {
          const trimmed = typeof rawTag === 'string' ? rawTag.trim() : '';
          if (!trimmed || seenOnItem.has(trimmed)) return;
          seenOnItem.add(trimmed);
          tagSet.add(trimmed);
          tagCountMap.set(trimmed, (tagCountMap.get(trimmed) || 0) + 1);
          if (item.sourceType === 'past_exam') {
            pastExamTagSet.add(trimmed);
          }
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
      tagCounts: Array.from(tagCountMap.entries())
        .map(([tagName, count]) => ({ tag: tagName, count }))
        .sort((a, b) => a.tag.localeCompare(b.tag, 'zh-Hant')),
      pastExamTags: Array.from(pastExamTagSet).sort((a, b) => a.localeCompare(b, 'zh-Hant')),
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

    const result = await appendQuestions(questions, QUESTIONS_FILE_PATH, {
      allowDuplicates,
    });
    return res.status(201).json({
      added: result.added,
      total: result.total,
      updatedAt: result.bank.updatedAt,
      questions: result.questions,
    });
  } catch (err) {
    if (err?.statusCode === 409 && Array.isArray(err?.duplicates)) {
      return res.status(409).json({
        error: err.message,
        duplicates: err.duplicates,
      });
    }
    return next(err);
  }
});

app.post('/api/questions/batch-tags', async (req, res, next) => {
  try {
    const body = req.body;
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      throw createHttpError('無效的請求格式', 400);
    }
    for (const key of Object.keys(body)) {
      if (DANGEROUS_OBJECT_KEYS.has(key)) {
        throw createHttpError(`拒絕不安全的請求欄位：「${key}」`, 400);
      }
    }

    const action = typeof body.action === 'string' ? body.action.trim() : '';
    const sourceTag = body.sourceTag;
    const targetTags = body.targetTags ?? body.newTags ?? body.tags ?? [];

    const result = await batchUpdateQuestionTags(
      { action, sourceTag, targetTags },
      QUESTIONS_FILE_PATH
    );
    return res.json(result);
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

// ==================== Secure Chunked Upload APIs (<= 8 MB per chunk, <= 250 MB total) ====================

app.post('/api/uploads/init', async (req, res, next) => {
  try {
    const result = await initChunkedUpload({
      filename: req.body?.filename,
      mimeType: req.body?.mimeType,
      totalSize: req.body?.totalSize,
      totalChunks: req.body?.totalChunks,
      chunkSize: req.body?.chunkSize,
      purpose: req.body?.purpose,
    });
    res.status(201).json(result);
  } catch (err) {
    next(err);
  }
});

async function handleChunkUpload(req, res, next) {
  try {
    const contentType = String(req.get('content-type') || '').toLowerCase();
    if (contentType.includes('application/json')) {
      throw createHttpError(
        '分塊內容請以 application/octet-stream 二進位串流上傳',
        400,
        'INVALID_CHUNK_CONTENT_TYPE'
      );
    }
    const chunkIndex = req.query.chunkIndex ?? req.get('x-chunk-index');
    const totalChunks = req.query.totalChunks ?? req.get('x-total-chunks');
    const result = await writeUploadChunkStream({
      uploadId: req.params.uploadId,
      chunkIndex,
      totalChunks,
      reqStream: req,
      contentLengthHeader: req.get('content-length'),
    });
    res.json(result);
  } catch (err) {
    if (err?.statusCode === 413) {
      res.setHeader('Connection', 'close');
    }
    next(err);
  }
}

app.post('/api/uploads/:uploadId/chunk', handleChunkUpload);
app.put('/api/uploads/:uploadId/chunk', handleChunkUpload);

app.post('/api/uploads/:uploadId/complete', async (req, res, next) => {
  try {
    const result = await completeChunkedUpload({
      uploadId: req.params.uploadId,
    });
    res.json(result);
  } catch (err) {
    next(err);
  }
});

async function handleAbortUpload(req, res, next) {
  try {
    const result = await abortChunkedUpload(req.params.uploadId);
    res.json(result);
  } catch (err) {
    next(err);
  }
}

app.post('/api/uploads/:uploadId/abort', handleAbortUpload);
app.delete('/api/uploads/:uploadId', handleAbortUpload);

app.post('/api/import/structured', uploadStructuredImportFile, async (req, res, next) => {
  try {
    let format = String(req.body?.format ?? '')
      .trim()
      .toLowerCase();
    let rawText = typeof req.body?.rawText === 'string' ? req.body.rawText : '';

    const uploadedFile = await resolveRequestUploadedFile(req, {
      purpose: 'structured',
      maxFileBytes: EFFECTIVE_STRUCTURED_IMPORT_BYTES,
    });
    if (uploadedFile) {
      const filename = decodeUploadFilename(uploadedFile.originalname);
      const ext = path.extname(filename).toLowerCase();
      if (!format) {
        format = ext === '.csv' ? 'csv' : 'json';
      }
      rawText = await fsp.readFile(uploadedFile.path, 'utf8');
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
      allowEmptyTags: !commit,
    });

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

      let saved;
      try {
        saved = await appendQuestions(validQuestions, QUESTIONS_FILE_PATH, {
          allowDuplicates,
          duplicateMessage:
            '偵測到與現有題庫或同批題目高度相似／重複，建議先上傳至待審核區確認或選擇強制寫入。',
        });
      } catch (appendErr) {
        if (appendErr?.statusCode === 409 && Array.isArray(appendErr?.duplicates)) {
          return res.status(409).json({
            error: `偵測到 ${appendErr.duplicates.length} 題與現有題庫或同批題目高度相似／重複，建議先上傳至待審核區確認或選擇強制寫入。`,
            duplicates: appendErr.duplicates,
            rowErrors: [],
          });
        }
        throw appendErr;
      }

      await cleanupRequestTempFiles(req);
      return res.status(201).json({
        committed: true,
        added: saved.added,
        total: saved.total,
        updatedAt: saved.bank.updatedAt,
        questions: saved.questions,
        duplicates: saved.duplicates || [],
        rowErrors: [],
      });
    }

    const bank = await readQuestionBank(QUESTIONS_FILE_PATH);
    const duplicates = findDuplicateQuestions(validQuestions, bank.questions);

    let reviewItems = [];
    if (validQuestions.length > 0) {
      reviewItems = await appendItemsToReviewQueue(validQuestions, {
        materialTitle: fallbackSourceLabel,
        pageRange: '結構化匯入',
        visionUsed: false,
        imageCount: 0,
      });
    }

    await cleanupRequestTempFiles(req);
    return res.json({
      committed: false,
      questions: validQuestions,
      reviewItems,
      duplicates,
      rowErrors,
    });
  } catch (err) {
    return next(err);
  } finally {
    await cleanupRequestTempFiles(req);
  }
});

app.post('/api/ai/generate', uploadSingleFile, async (req, res, next) => {
  const abortCtx = createRequestAbortContext(req, res);
  let doc = null;
  try {
    const enableVision = parseBooleanFlag(req.body?.enableVision, true);
    const pptxVisionMode = VALID_PPTX_VISION_MODES.includes(req.body?.pptxVisionMode)
      ? req.body.pptxVisionMode
      : 'embedded';
    let fileText = '';
    let sourceFormat = 'text';
    let pageCount = null;
    let filename = '';

    const uploadedFile = await resolveRequestUploadedFile(req, { purpose: 'document' });
    if (uploadedFile) {
      doc = await extractDocumentFromBuffer(uploadedFile, {
        enableVision,
        pptxVisionMode,
        signal: abortCtx.signal,
      });
      fileText = doc.text;
      sourceFormat = doc.format;
      pageCount = doc.pageCount;
      filename = doc.filename;
    }

    const pasted =
      typeof req.body?.text === 'string' ? stripControlChars(req.body.text).trim() : '';
    if (!fileText && !pasted) {
      throw createHttpError('請上傳教材檔案（.pptx / .ppt / .pdf / .md / .txt）或貼上文字內容', 400);
    }

    const combinedText = [fileText, pasted].filter(Boolean).join('\n\n').trim();

    const rawCount = Number(req.body?.count ?? 5);
    const count = Number.isFinite(rawCount)
      ? Math.min(30, Math.max(1, Math.round(rawCount)))
      : 5;

    const difficulty = VALID_DIFFICULTIES.includes(req.body?.difficulty)
      ? req.body.difficulty
      : 'high_block';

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

    const pastExamRefText =
      typeof req.body?.pastExamRefText === 'string' ? req.body.pastExamRefText : '';
    const pastExamRefTags = parseTagsInput(req.body?.pastExamRefTags);
    const pastExamReferenceText = await buildPastExamStyleReference({
      pastExamRefText,
      pastExamRefTags,
    });

    const autoChunk = parseBooleanFlag(req.body?.autoChunk, true);
    const charCount = combinedText.length;
    const utf8Bytes = Buffer.byteLength(combinedText, 'utf8');

    let structuredChunks;
    if (doc && (doc.format === 'pptx' || doc.format === 'ppt' || doc.format === 'pdf')) {
      const docForChunks = pasted
        ? {
            ...doc,
            pages: [
              ...(doc.pages || []),
              {
                pageNumber: (doc.pageCount || doc.pages?.length || 0) + 1,
                marker: 'Notes',
                text: `--- [補充重點文字] ---\n${pasted}`,
                rawTextLength: pasted.length,
                images: [],
                needsVisionRender: false,
              },
            ],
          }
        : doc;
      structuredChunks = buildStructuredChunks(docForChunks);
      if (structuredChunks.length > 1 && !autoChunk) {
        throw createHttpError(
          `教材經分段與看圖上限切分後共 ${structuredChunks.length} 段（超過單次不分段上限），請勾選「自動分段處理」或改由「教材庫與排程」分批覆蓋。`,
          400
        );
      }
      if (structuredChunks.length > MAX_CHUNKS) {
        throw createHttpError(
          `文件分段後共有 ${structuredChunks.length} 段（超過單次出題最多 ${MAX_CHUNKS} 段的上限），建議改至「教材庫與排程」自動分批覆蓋整份講義。`,
          400
        );
      }
    } else {
      const prepared = prepareChunks(combinedText, autoChunk);
      structuredChunks = prepared.chunks.map((c, idx) => ({
        chunkIndex: idx + 1,
        pageRange: prepared.chunks.length > 1 ? `Part ${idx + 1}/${prepared.chunks.length}` : '',
        text: c,
        images: [],
        pdfRenderPages: [],
      }));
    }

    const wasChunked = structuredChunks.length > 1;
    const batchPlan = buildGenerateBatchPlan(structuredChunks, count, MAX_QUESTIONS_PER_BATCH);
    if (batchPlan.length > MAX_BATCHES_PER_REQUEST) {
      throw createHttpError(
        `單次出題共需執行 ${batchPlan.length} 批 agy 呼叫（超過單次最多 ${MAX_BATCHES_PER_REQUEST} 批的安全上限），請減少單次題數或改至「教材庫與排程」分批覆蓋。`,
        400
      );
    }

    // Pre-validate prompt byte budget (including worst-case 30 previous stems) before locking or running batch 1.
    const worstCaseAvoid = Array.from({ length: 30 }, (_, idx) => `${idx + 1}. ${'預'.repeat(140)}`);
    for (const batch of batchPlan) {
      const plannedImageNames =
        batch.images.length > 0
          ? batch.images.map((img) => img.filename)
          : enableVision && batch.pdfRenderPages?.length > 0
            ? batch.pdfRenderPages
                .slice(0, MAX_VISION_IMAGES_PER_BATCH)
                .map((p) => `page-${String(p).padStart(3, '0')}.png`)
            : [];

      const estimatedPrompt = buildGeneratePrompt({
        sourceText: batch.sourceText,
        count: batch.count,
        difficulty,
        questionType,
        tags,
        styleInstructions,
        pastExamReferenceText,
        attachedImageNames: plannedImageNames,
        pageRangeLabel: batch.pageRange,
        chunkIndex: batch.chunkIndex,
        totalChunks: structuredChunks.length,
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
    const normalizedQuestions = [];
    const createdReviewItems = [];
    const previousStems = [];
    const warnings = [];
    if (doc?.visionFallbackWarning) {
      warnings.push(doc.visionFallbackWarning);
    }
    let completedBatches = 0;
    let partialResult = false;
    let totalImagesUsed = 0;

    try {
      await withAgyExecutionLock(
        {
          kind: '功能 A 單次出題',
          materialTitle: sourceLabel,
          pageRange: batchPlan.map((b) => b.pageRange).filter(Boolean).join(', ').slice(0, 60),
          abortController: abortCtx.controller,
        },
        async (signal) => {
          for (const batch of batchPlan) {
            if (signal.aborted) {
              break;
            }

            let batchImages = Array.isArray(batch.images) ? [...batch.images] : [];
            const pdfSource = doc?.pdfPath || doc?.pdfBuffer;
            if (
              enableVision &&
              batchImages.length === 0 &&
              pdfSource &&
              Array.isArray(batch.pdfRenderPages) &&
              batch.pdfRenderPages.length > 0
            ) {
              batchImages = await renderPdfPagesToPngBuffers(
                pdfSource,
                batch.pdfRenderPages,
                { maxImages: MAX_VISION_IMAGES_PER_BATCH, signal }
              );
            }
            batchImages = batchImages.slice(0, MAX_VISION_IMAGES_PER_BATCH);

            const promptText = buildGeneratePrompt({
              sourceText: batch.sourceText,
              count: batch.count,
              difficulty,
              questionType,
              tags,
              styleInstructions,
              pastExamReferenceText,
              attachedImageNames: batchImages.map((img) => img.filename),
              pageRangeLabel: batch.pageRange,
              chunkIndex: batch.chunkIndex,
              totalChunks: structuredChunks.length,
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
                images: batchImages,
                signal,
              });
            } catch (batchErr) {
              if (batchErr?.isAborted || signal.aborted) {
                throw batchErr;
              }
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
            totalImagesUsed += batchImages.length;

            if (
              structured._effortFallbackWarning &&
              !warnings.includes(structured._effortFallbackWarning)
            ) {
              warnings.push(structured._effortFallbackWarning);
            }

            const batchValid = [];
            for (const rawQ of structured.questions) {
              const normalized = normalizeCandidateQuestion(
                rawQ,
                {
                  sourceType: 'ai_generated',
                  sourceLabel,
                  tags,
                },
                { ignoreRawTags: true }
              );
              const check = validateQuestion(normalized, { allowEmptyTags: true });
              if (check.valid) {
                normalizedQuestions.push(normalized);
                batchValid.push(normalized);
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

            if (batchValid.length > 0) {
              const persisted = await appendItemsToReviewQueue(batchValid, {
                materialTitle: sourceLabel,
                pageRange: batch.pageRange,
                visionUsed: batchImages.length > 0,
                imageCount: batchImages.length,
              });
              createdReviewItems.push(...persisted);
            }
          }
        }
      );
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

    await cleanupRequestTempFiles(req);
    res.json({
      questions: normalizedQuestions,
      reviewItems: createdReviewItems,
      duplicates,
      meta: {
        sourceFormat,
        pageCount,
        charCount,
        utf8Bytes,
        chunksProcessed: structuredChunks.length,
        batchesProcessed: completedBatches,
        plannedBatches: batchPlan.length,
        partialResult,
        maxQuestionsPerBatch: MAX_QUESTIONS_PER_BATCH,
        wasChunked,
        visionUsed: totalImagesUsed > 0,
        imagesUsed: totalImagesUsed,
        pptxVisionMode: doc?.pptxVisionMode || null,
        difficulty,
        effort,
        model: model || null,
        warnings,
      },
    });
  } catch (err) {
    if (abortCtx.getAbortReason() === 'client_disconnected' || res.writableEnded) {
      return;
    }
    next(err);
  } finally {
    abortCtx.cleanup();
    if (typeof doc?.cleanup === 'function') {
      await doc.cleanup();
    }
    await cleanupRequestTempFiles(req);
  }
});

app.post('/api/ai/parse-past-exam', uploadSingleFile, async (req, res, next) => {
  const abortCtx = createRequestAbortContext(req, res);
  try {
    const { combinedText, sourceFormat, pageCount, filename } =
      await resolveCombinedSourceText(req, { signal: abortCtx.signal });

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
    const normalizedQuestions = [];
    const warnings = [];
    let completedChunks = 0;
    let partialResult = false;

    try {
      await withAgyExecutionLock(
        {
          kind: '功能 B 考古題解析',
          materialTitle: sourceLabel,
          abortController: abortCtx.controller,
        },
        async (signal) => {
          for (let i = 0; i < chunks.length; i += 1) {
            if (signal.aborted) {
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
                signal,
              });
            } catch (chunkErr) {
              if (chunkErr?.isAborted || signal.aborted) {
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
              const normalized = normalizeCandidateQuestion(
                rawQ,
                {
                  sourceType: 'past_exam',
                  sourceLabel,
                  tags,
                },
                { ignoreRawTags: true }
              );
              const check = validateQuestion(normalized, { allowEmptyTags: true });
              if (check.valid) {
                normalizedQuestions.push(normalized);
              } else {
                warnings.push(
                  `略過 1 題無法對應標準格式之解析結果（${normalized.question.slice(0, 24)}...）：${check.errors.join('；')}`
                );
              }
            }
          }
        }
      );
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

    const reviewItems = await appendItemsToReviewQueue(normalizedQuestions, {
      materialTitle: sourceLabel,
      pageRange: '考古題解析',
      visionUsed: false,
      imageCount: 0,
    });

    const bank = await readQuestionBank(QUESTIONS_FILE_PATH);
    const duplicates = findDuplicateQuestions(normalizedQuestions, bank.questions);
    if (duplicates.length > 0) {
      warnings.push(`偵測到 ${duplicates.length} 題與現有題庫或同批題目高度相似，已於待審核卡片標註提醒。`);
    }

    await cleanupRequestTempFiles(req);
    res.json({
      questions: normalizedQuestions,
      reviewItems,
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
    if (abortCtx.getAbortReason() === 'client_disconnected' || res.writableEnded) {
      return;
    }
    next(err);
  } finally {
    abortCtx.cleanup();
    if (typeof doc?.cleanup === 'function') {
      await doc.cleanup();
    }
    await cleanupRequestTempFiles(req);
  }
});

// ==================== Persistent Review Queue & Tag Confirmation APIs ====================

app.get('/api/review-queue', async (req, res, next) => {
  try {
    const state = await readReviewQueueState();
    const materialIdFilter = String(req.query.materialId ?? '').trim();
    const tagConfirmedParam = String(req.query.tagConfirmed ?? '').trim().toLowerCase();

    const filtered = state.items.filter((item) => {
      if (materialIdFilter && item.materialId !== materialIdFilter) return false;
      if (tagConfirmedParam === 'true' && !item.tagConfirmed) return false;
      if (tagConfirmedParam === 'false' && item.tagConfirmed) return false;
      return true;
    });

    res.json({
      totalCount: state.items.length,
      confirmedCount: state.items.filter((i) => i.tagConfirmed).length,
      updatedAt: state.updatedAt,
      items: filtered,
    });
  } catch (err) {
    next(err);
  }
});

app.put('/api/review-queue/:reviewId', async (req, res, next) => {
  try {
    const reviewId = String(req.params.reviewId ?? '').trim();
    const updated = await mutateReviewQueueState((state) => {
      const idx = state.items.findIndex((i) => i.reviewId === reviewId);
      if (idx === -1) {
        throw createHttpError(`找不到待審核項目：${reviewId}`, 404);
      }
      const existing = state.items[idx];
      let nextQuestion = existing.question;
      if (req.body?.question && typeof req.body.question === 'object') {
        const updates = req.body.question;
        const nextSourceType = ['ai_generated', 'past_exam'].includes(updates?.sourceType)
          ? updates.sourceType
          : existing.question.sourceType;
        const nextSourceLabel =
          typeof updates?.sourceLabel === 'string' && updates.sourceLabel.trim().length > 0
            ? updates.sourceLabel.trim()
            : existing.question.sourceLabel;
        const merged = normalizeCandidateQuestion(
          {
            ...existing.question,
            ...updates,
            id: existing.question.id,
            createdAt: existing.question.createdAt,
          },
          {
            sourceType: nextSourceType,
            sourceLabel: nextSourceLabel,
          }
        );
        const check = validateQuestion(merged, { allowEmptyTags: true });
        if (!check.valid) {
          throw createHttpError(`題目格式驗證失敗：${check.errors.join('；')}`, 400);
        }
        nextQuestion = merged;
      }

      const hasTags = Array.isArray(nextQuestion.tags) && nextQuestion.tags.length > 0;
      if (req.body?.tagConfirmed === true && !hasTags) {
        throw createHttpError(
          '此題尚未命名任何分類 Tag，請先手動命名至少 1 個 Tag 後再標記確認',
          400
        );
      }

      const nextTagConfirmed = !hasTags
        ? false
        : typeof req.body?.tagConfirmed === 'boolean'
          ? req.body.tagConfirmed
          : existing.tagConfirmed;

      state.items[idx] = {
        ...existing,
        question: nextQuestion,
        tagConfirmed: nextTagConfirmed,
      };
      return state.items[idx];
    });

    res.json({ item: updated });
  } catch (err) {
    next(err);
  }
});

app.post('/api/review-queue/bulk-tags', async (req, res, next) => {
  try {
    const reviewIds = Array.isArray(req.body?.reviewIds)
      ? req.body.reviewIds.map((id) => String(id ?? '').trim()).filter(Boolean)
      : [];
    const mode = ['add', 'replace', 'remove'].includes(req.body?.mode)
      ? req.body.mode
      : 'add';
    const tags = sanitizeTagList(req.body?.tags, {
      rejectDangerous: true,
      maxCount: MAX_TAGS_COUNT,
      maxLength: MAX_TAG_LENGTH,
    });
    const markTagConfirmed =
      typeof req.body?.markTagConfirmed === 'boolean' ? req.body.markTagConfirmed : null;

    if (reviewIds.length === 0) {
      throw createHttpError('請至少勾選 1 題待審核題目', 400);
    }
    if (mode === 'replace' && tags.length === 0 && markTagConfirmed === true) {
      throw createHttpError(
        '無法將標籤清空並同時標記為「已確認 Tag」，請先輸入至少 1 個分類標籤',
        400
      );
    }

    const idSet = new Set(reviewIds);
    const tagSet = new Set(tags);

    const updatedItems = await mutateReviewQueueState((state) => {
      const touched = [];
      for (const item of state.items) {
        if (!idSet.has(item.reviewId)) continue;
        const currentTags = Array.isArray(item.question?.tags) ? item.question.tags : [];
        let nextTags = currentTags;

        if (mode === 'replace') {
          nextTags = [...tags];
        } else if (mode === 'add') {
          const seen = new Set(currentTags);
          nextTags = [...currentTags];
          for (const t of tags) {
            if (!seen.has(t)) {
              seen.add(t);
              nextTags.push(t);
            }
          }
        } else if (mode === 'remove') {
          nextTags = currentTags.filter((t) => !tagSet.has(t));
        }

        if (nextTags.length > MAX_TAGS_COUNT) {
          nextTags = nextTags.slice(0, MAX_TAGS_COUNT);
        }

        item.question = {
          ...item.question,
          tags: nextTags,
        };
        if (nextTags.length === 0) {
          item.tagConfirmed = false;
        } else if (markTagConfirmed !== null) {
          item.tagConfirmed = markTagConfirmed;
        }
        touched.push(item);
      }
      return touched;
    });

    res.json({
      updatedCount: updatedItems.length,
      items: updatedItems,
    });
  } catch (err) {
    next(err);
  }
});

app.delete('/api/review-queue/:reviewId', async (req, res, next) => {
  try {
    const reviewId = String(req.params.reviewId ?? '').trim();
    const remaining = await mutateReviewQueueState((state) => {
      const idx = state.items.findIndex((i) => i.reviewId === reviewId);
      if (idx === -1) {
        throw createHttpError(`找不到待審核項目：${reviewId}`, 404);
      }
      state.items.splice(idx, 1);
      return state.items.length;
    });
    res.json({ deletedId: reviewId, remaining });
  } catch (err) {
    next(err);
  }
});

app.delete('/api/review-queue', async (req, res, next) => {
  try {
    const materialId = String(req.query.materialId ?? '').trim();
    const remaining = await mutateReviewQueueState((state) => {
      if (materialId) {
        state.items = state.items.filter((i) => i.materialId !== materialId);
      } else {
        state.items = [];
      }
      return state.items.length;
    });
    res.json({ remaining });
  } catch (err) {
    next(err);
  }
});

app.post('/api/review-queue/commit', async (req, res, next) => {
  if (reviewCommitInProgress) {
    return res.status(409).json({
      error: '目前已有待審核題目寫入作業進行中，請勿重複點擊。',
    });
  }

  reviewCommitInProgress = true;
  try {
    const requestedIds = Array.isArray(req.body?.reviewIds)
      ? req.body.reviewIds.map((id) => String(id ?? '').trim()).filter(Boolean)
      : [];
    const onlyTagConfirmed = parseBooleanFlag(req.body?.onlyTagConfirmed, false);
    const allowDuplicates = parseBooleanFlag(req.body?.allowDuplicates, false);

    const queueState = await readReviewQueueState();
    const idSet = requestedIds.length > 0 ? new Set(requestedIds) : null;

    const targetItems = queueState.items.filter((item) => {
      if (idSet && !idSet.has(item.reviewId)) return false;
      if (onlyTagConfirmed && !item.tagConfirmed) return false;
      return true;
    });

    if (targetItems.length === 0) {
      throw createHttpError(
        onlyTagConfirmed
          ? '目前沒有「已確認 Tag」的待審核題目可寫入'
          : '請至少選擇 1 題待審核題目寫入題庫',
        400
      );
    }

    const candidateQuestions = [];
    const emptyTagIndices = [];
    for (let i = 0; i < targetItems.length; i += 1) {
      const normalized = normalizeCandidateQuestion(targetItems[i].question);
      if (!Array.isArray(normalized.tags) || normalized.tags.length === 0) {
        emptyTagIndices.push(i + 1);
      }
      candidateQuestions.push(normalized);
    }

    if (emptyTagIndices.length > 0) {
      const preview = emptyTagIndices.slice(0, 5).map((n) => `#${n}`).join('、');
      throw createHttpError(
        `寫入阻擋：共有 ${emptyTagIndices.length} 題尚未命名分類 Tag（待寫入項目 ${preview}${emptyTagIndices.length > 5 ? ' 等' : ''}），請先於待審核區手動命名至少 1 個 Tag 後再寫入題庫。`,
        400
      );
    }

    for (let i = 0; i < candidateQuestions.length; i += 1) {
      const check = validateQuestion(candidateQuestions[i]);
      if (!check.valid) {
        throw createHttpError(
          `待審核題目 #${i + 1} 格式驗證失敗：${check.errors.join('；')}`,
          400
        );
      }
    }

    let saved;
    try {
      saved = await appendQuestions(candidateQuestions, QUESTIONS_FILE_PATH, {
        allowDuplicates,
      });
    } catch (appendErr) {
      if (appendErr?.statusCode === 409 && Array.isArray(appendErr?.duplicates)) {
        return res.status(409).json({
          error: appendErr.message,
          duplicates: appendErr.duplicates,
        });
      }
      throw appendErr;
    }

    const committedIdSet = new Set(targetItems.map((i) => i.reviewId));
    const remaining = await mutateReviewQueueState((state) => {
      state.items = state.items.filter((i) => !committedIdSet.has(i.reviewId));
      return state.items.length;
    });

    return res.status(201).json({
      added: saved.added,
      total: saved.total,
      remainingInQueue: remaining,
      updatedAt: saved.bank.updatedAt,
      questions: saved.questions,
    });
  } catch (err) {
    return next(err);
  } finally {
    reviewCommitInProgress = false;
  }
});

// ==================== Local Inbox Import APIs (.state/inbox/, zero HTTP transfer) ====================

app.get('/api/inbox', async (_req, res, next) => {
  try {
    const files = await listInboxFiles({ maxFileBytes: MAX_UPLOAD_FILE_BYTES });
    res.json({
      files,
      maxUploadBytes: MAX_UPLOAD_FILE_BYTES,
      maxUploadMb: MAX_UPLOAD_FILE_MB,
      inboxHint: {
        wslPath: '~/quiz-system/local-admin/.state/inbox/',
        windowsPathTemplate:
          '\\\\wsl.localhost\\<WSL發行版名稱>\\home\\<使用者名稱>\\quiz-system\\local-admin\\.state\\inbox\\',
      },
    });
  } catch (err) {
    next(err);
  }
});

app.post('/api/inbox/import', async (req, res, next) => {
  try {
    const rawFilename = req.body?.filename;
    const keepOriginal = parseBooleanFlag(req.body?.keepOriginal, true);

    const inboxFile = await resolveSafeInboxFile(rawFilename);

    // Run exact unified upload validation pipeline (size <= max, extension, magic bytes, streaming PPTX Zip Bomb defense)
    await validateUploadedFileOnDisk({
      filePath: inboxFile.filePath,
      originalname: inboxFile.filename,
      purpose: 'document',
      maxFileBytes: MAX_UPLOAD_FILE_BYTES,
    });

    const tags = parseTagsInput(req.body?.tags);
    const pastExamRefTags = parseTagsInput(req.body?.pastExamRefTags);
    const model = validateOptionalModelId(req.body?.model);
    const effort = VALID_EFFORT_LEVELS.includes(req.body?.effort) ? req.body.effort : '';
    const difficulty = VALID_DIFFICULTIES.includes(req.body?.difficulty)
      ? req.body.difficulty
      : 'high_block';
    const questionType = ['single', 'multiple', 'mixed'].includes(req.body?.questionType)
      ? req.body.questionType
      : 'single';
    const enableVision = parseBooleanFlag(req.body?.enableVision, true);
    const pptxVisionMode = VALID_PPTX_VISION_MODES.includes(req.body?.pptxVisionMode)
      ? req.body.pptxVisionMode
      : 'embedded';
    const questionsPerBatch = Number(req.body?.questionsPerBatch ?? 5);

    const styleInstructions =
      typeof req.body?.styleInstructions === 'string'
        ? stripControlChars(req.body.styleInstructions).trim()
        : '';
    if (styleInstructions.length > MAX_STYLE_INSTRUCTIONS_CHARS) {
      throw createHttpError(
        `額外出題風格指示不可超過 ${MAX_STYLE_INSTRUCTIONS_CHARS} 字元`,
        400
      );
    }

    const material = await createMaterialFromUpload({
      file: {
        path: inboxFile.filePath,
        originalname: inboxFile.filename,
        size: inboxFile.size,
      },
      title: req.body?.title,
      sourceLabel: req.body?.sourceLabel,
      tags,
      difficulty,
      questionType,
      questionsPerBatch,
      enableVision,
      pptxVisionMode,
      effort,
      model,
      styleInstructions,
      pastExamRefText: req.body?.pastExamRefText || '',
      pastExamRefTags,
    });

    let removedFromInbox = false;
    if (!keepOriginal) {
      await removeInboxFileIfSafe(inboxFile.filename);
      removedFromInbox = true;
    }

    res.status(201).json({
      material,
      importedFromInbox: inboxFile.filename,
      removedFromInbox,
    });
  } catch (err) {
    next(err);
  }
});

// ==================== Materials Library & Background Scheduler APIs ====================

app.get('/api/materials', async (_req, res, next) => {
  try {
    const state = await readMaterialsState();
    res.json({
      updatedAt: state.updatedAt,
      materials: state.materials,
    });
  } catch (err) {
    next(err);
  }
});

app.post('/api/materials', uploadSingleFile, async (req, res, next) => {
  try {
    const uploadedFile = await resolveRequestUploadedFile(req, { purpose: 'document' });
    if (!uploadedFile) {
      throw createHttpError('請選擇要加入教材庫的檔案（.pptx / .ppt / .pdf / .md / .txt）', 400);
    }

    const tags = parseTagsInput(req.body?.tags);
    const pastExamRefTags = parseTagsInput(req.body?.pastExamRefTags);
    const model = validateOptionalModelId(req.body?.model);
    const effort = VALID_EFFORT_LEVELS.includes(req.body?.effort) ? req.body.effort : '';
    const difficulty = VALID_DIFFICULTIES.includes(req.body?.difficulty)
      ? req.body.difficulty
      : 'high_block';
    const questionType = ['single', 'multiple', 'mixed'].includes(req.body?.questionType)
      ? req.body.questionType
      : 'single';
    const enableVision = parseBooleanFlag(req.body?.enableVision, true);
    const pptxVisionMode = VALID_PPTX_VISION_MODES.includes(req.body?.pptxVisionMode)
      ? req.body.pptxVisionMode
      : 'embedded';
    const questionsPerBatch = Number(req.body?.questionsPerBatch ?? 5);

    const styleInstructions =
      typeof req.body?.styleInstructions === 'string'
        ? stripControlChars(req.body.styleInstructions).trim()
        : '';
    if (styleInstructions.length > MAX_STYLE_INSTRUCTIONS_CHARS) {
      throw createHttpError(
        `額外出題風格指示不可超過 ${MAX_STYLE_INSTRUCTIONS_CHARS} 字元`,
        400
      );
    }

    const material = await createMaterialFromUpload({
      file: uploadedFile,
      title: req.body?.title,
      sourceLabel: req.body?.sourceLabel,
      tags,
      difficulty,
      questionType,
      questionsPerBatch,
      enableVision,
      pptxVisionMode,
      effort,
      model,
      styleInstructions,
      pastExamRefText: req.body?.pastExamRefText || '',
      pastExamRefTags,
    });

    await cleanupRequestTempFiles(req);
    res.status(201).json({ material });
  } catch (err) {
    next(err);
  } finally {
    await cleanupRequestTempFiles(req);
  }
});

async function handleMaterialPatch(req, res, next) {
  try {
    const materialId = String(req.params.id ?? '').trim();
    const updated = await mutateMaterialsState((state) => {
      const m = state.materials.find((item) => item.id === materialId);
      if (!m) {
        throw createHttpError(`找不到教材 ID：${materialId}`, 404);
      }
      if (['active', 'paused'].includes(req.body?.status)) {
        if (m.completedChunks < m.totalChunks) {
          m.status = req.body.status;
        }
      }
      if (req.body?.tags !== undefined) {
        m.tags = parseTagsInput(req.body.tags);
      }
      if (req.body?.difficulty && VALID_DIFFICULTIES.includes(req.body.difficulty)) {
        m.difficulty = req.body.difficulty;
      }
      if (typeof req.body?.enableVision === 'boolean') {
        m.enableVision = req.body.enableVision;
      }
      if (
        req.body?.pptxVisionMode !== undefined &&
        VALID_PPTX_VISION_MODES.includes(req.body.pptxVisionMode)
      ) {
        m.pptxVisionMode = req.body.pptxVisionMode;
      }
      if (req.body?.questionsPerBatch !== undefined) {
        const n = Math.round(Number(req.body.questionsPerBatch));
        if (Number.isFinite(n) && n >= 1 && n <= MAX_QUESTIONS_PER_BATCH) {
          m.questionsPerBatch = n;
        }
      }
      if (req.body?.model !== undefined) {
        m.model = validateOptionalModelId(req.body.model);
      }
      if (req.body?.effort !== undefined) {
        m.effort = VALID_EFFORT_LEVELS.includes(req.body.effort) ? req.body.effort : '';
      }
      m.updatedAt = new Date().toISOString();
      return m;
    });

    res.json({ material: updated });
  } catch (err) {
    next(err);
  }
}

app.patch('/api/materials/:id', handleMaterialPatch);
app.put('/api/materials/:id', handleMaterialPatch);

app.delete('/api/materials/:id', async (req, res, next) => {
  try {
    const removed = await removeMaterialById(String(req.params.id ?? '').trim());
    res.json({ deletedId: removed.id });
  } catch (err) {
    next(err);
  }
});

app.post('/api/materials/:id/run-next', async (req, res, next) => {
  try {
    const launched = await enqueueMaterialNextBatch(String(req.params.id ?? '').trim(), {
      trigger: 'manual',
    });
    res.status(202).json({
      accepted: true,
      jobId: launched.jobId,
      activeJob: launched.activeJob,
      materialId: launched.materialId,
      materialTitle: launched.materialTitle,
      chunkIndex: launched.chunkIndex,
      totalChunks: launched.totalChunks,
      pageRange: launched.pageRange,
      message: `已於背景啟動「${launched.materialTitle} · 第 ${launched.chunkIndex}/${launched.totalChunks} 批（${launched.pageRange}）」出題任務`,
    });
  } catch (err) {
    next(err);
  }
});

app.get('/api/scheduler', async (_req, res, next) => {
  try {
    const overview = await getSchedulerOverview();
    res.json(overview);
  } catch (err) {
    next(err);
  }
});

app.put('/api/scheduler', async (req, res, next) => {
  try {
    const updated = await updateSchedulerConfig(req.body || {});
    const overview = await getSchedulerOverview();
    res.json({ ...overview, scheduler: updated });
  } catch (err) {
    next(err);
  }
});

app.post('/api/scheduler/run-now', async (_req, res, next) => {
  try {
    const launched = await enqueueSchedulerRunNow();
    const overview = await getSchedulerOverview();
    if (!launched.accepted) {
      return res.status(200).json({
        accepted: false,
        jobId: null,
        result: { skipped: launched.skipped },
        ...overview,
      });
    }
    return res.status(202).json({
      accepted: true,
      jobId: launched.jobId,
      activeJob: launched.activeJob,
      message: '已於背景啟動排程出題任務',
      ...overview,
    });
  } catch (err) {
    return next(err);
  }
});

app.post('/api/scheduler/cancel', (_req, res) => {
  const result = cancelActiveJob({ reason: ABORT_REASONS.MANUAL_CANCEL });
  res.json(result);
});

// ==================== Controlled One-Click Git Publish APIs ====================

app.get('/api/publish/status', async (_req, res, next) => {
  try {
    const status = await inspectPublishStatus();
    res.json(status);
  } catch (err) {
    next(err);
  }
});

app.post('/api/publish/questions', async (req, res, next) => {
  try {
    const note = typeof req.body?.note === 'string' ? req.body.note : '';
    const result = await publishQuestionsBank({ note });
    res.json(result);
  } catch (err) {
    next(err);
  }
});

app.use((err, req, res, _next) => {
  cleanupRequestTempFiles(req).catch(() => {});

  if (res.headersSent) {
    return;
  }

  if (err instanceof multer.MulterError) {
    if (err.code === 'LIMIT_FILE_SIZE') {
      res.setHeader('Connection', 'close');
      const limitBytes =
        Number.isFinite(Number(err.maxFileBytes)) && Number(err.maxFileBytes) > 0
          ? Number(err.maxFileBytes)
          : MAX_UPLOAD_FILE_BYTES;
      const limitMb = Math.round((limitBytes / (1024 * 1024)) * 100) / 100;
      const maxLabel = formatBytesAsMbLabel(limitBytes);
      return res.status(413).json({
        error: `單檔大小超過 ${maxLabel} 上限，請壓縮或拆分檔案後再上傳`,
        code: 'FILE_TOO_LARGE',
        maxUploadBytes: limitBytes,
        maxUploadMb: limitMb,
      });
    }
    return res.status(400).json({
      error: `檔案上傳錯誤：${err.message}`,
      code: 'UPLOAD_ERROR',
    });
  }

  if (err?.type === 'entity.too.large') {
    return res.status(413).json({
      error: 'JSON 請求內容超過 5 MB 上限（大型檔案請透過檔案欄位或分塊上傳）',
      code: 'JSON_PAYLOAD_TOO_LARGE',
    });
  }

  if (err?.stderr) {
    console.error('[local-admin] agy stderr 紀錄：\n', String(err.stderr).slice(0, 2000));
  }

  const statusCode = Number(err?.statusCode) || 500;
  const safeMessage =
    redactLocalPaths(err instanceof Error ? err.message : String(err)).trim() ||
    '伺服器處理失敗';

  const payload = {
    error: safeMessage,
  };
  if (typeof err?.errorCode === 'string' && err.errorCode) {
    payload.code = err.errorCode;
    if (err.errorCode === 'FILE_TOO_LARGE') {
      payload.maxUploadBytes = MAX_UPLOAD_FILE_BYTES;
      payload.maxUploadMb = MAX_UPLOAD_FILE_MB;
    }
  }

  // Never expose raw CLI stderr or local home directory paths to HTTP clients.
  return res.status(statusCode).json(payload);
});

export async function startServer() {
  await ensureStateDirectories();
  const orphanCleanup = await cleanupOrphanTmpUploads();
  if (orphanCleanup.removedCount > 0) {
    console.log(
      `[local-admin] 啟動清理：已清除 ${orphanCleanup.removedCount} 個超過 1 小時的孤兒上傳暫存項目`
    );
  }
  const [agyStatus, toolsStatus] = await Promise.all([
    detectAgy({ refresh: true }),
    detectConversionTools({ refresh: true }),
  ]);

  const server = app.listen(PORT, HOST, () => {
    console.log(`[local-admin] 本機管理伺服器已啟動：http://localhost:${PORT} (${HOST}:${PORT})`);
    if (EXTRA_ALLOWED_ORIGINS.length > 0) {
      console.log(
        `[local-admin] 額外允許的受信任 Origin（LOCAL_ADMIN_EXTRA_ORIGINS）：${EXTRA_ALLOWED_ORIGINS.join(', ')}`
      );
    }
    if (agyStatus.available) {
      console.log(
        `[local-admin] Antigravity CLI (agy) 就緒：${agyStatus.version}`
      );
    } else {
      console.warn(`[local-admin] 警告：${agyStatus.error}`);
    }
    console.log(
      `[local-admin] 多模態工具：Ghostscript (gs)=${toolsStatus.gs.available ? toolsStatus.gs.version : '未安裝'} · LibreOffice (soffice)=${toolsStatus.soffice.available ? toolsStatus.soffice.version : '未安裝（僅影響舊版 .ppt 與 PPTX 整頁渲染）'}`
    );
    console.log(
      `[local-admin] 上傳限制：單檔上限 ${formatBytesAsMbLabel(MAX_UPLOAD_FILE_BYTES)}（> ${formatBytesAsMbLabel(CHUNK_UPLOAD_SWITCH_BYTES)} 自動切換 ${formatBytesAsMbLabel(DEFAULT_UPLOAD_CHUNK_BYTES)} 分塊上傳）`
    );
    console.log(`[local-admin] 題庫檔案路徑：${QUESTIONS_FILE_PATH}`);
    startSchedulerLoop();
  });

  // Keep headersTimeout (60s), keepAliveTimeout (5s), and requestTimeout (5m) at safe Node defaults;
  // extend only socket idle timeout above max multi-batch execution budget.
  server.setTimeout(SERVER_SOCKET_TIMEOUT_MS);

  let shuttingDown = false;
  const shutdown = (sig) => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.info(`[local-admin] 收到 ${sig}，正在停止排程器並清理執行中的子行程...`);
    stopSchedulerLoop();
    abortActiveJobForShutdown(sig);
    terminateAllActiveAgyProcesses({ immediate: false });
    terminateAllActiveExtractorProcesses({ immediate: false });

    const closeServerPromise = new Promise((resolve) => {
      server.close(() => resolve());
    });

    Promise.allSettled([closeServerPromise, waitForActiveJobSettlement(1500)]).then(() => {
      terminateAllActiveAgyProcesses({ immediate: true });
      terminateAllActiveExtractorProcesses({ immediate: true });
      process.exit(0);
    });

    setTimeout(() => {
      terminateAllActiveAgyProcesses({ immediate: true });
      terminateAllActiveExtractorProcesses({ immediate: true });
      process.exit(0);
    }, 2200).unref();
  };

  process.once('SIGINT', () => shutdown('SIGINT'));
  process.once('SIGTERM', () => shutdown('SIGTERM'));
  process.once('exit', () => {
    stopSchedulerLoop();
    terminateAllActiveAgyProcesses({ immediate: true });
    terminateAllActiveExtractorProcesses({ immediate: true });
  });

  return server;
}

export { app };

const isDirectEntry =
  Boolean(process.argv[1]) && path.resolve(process.argv[1]) === __filename;
if (isDirectEntry) {
  startServer();
}
