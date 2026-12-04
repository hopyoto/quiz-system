import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import multer from 'multer';
import {
  buildGeneratePrompt,
  buildParsePastExamPrompt,
  detectAgy,
  runAgyHeadless,
} from './agyClient.js';
import {
  HOST,
  MAX_CHUNKS,
  MAX_DIRECT_CHARS,
  PORT,
  QUESTIONS_FILE_PATH,
  VALID_EFFORT_LEVELS,
} from './config.js';
import {
  appendQuestions,
  createHttpError,
  deleteQuestion,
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

const app = express();
app.use(express.json({ limit: '5mb' }));
app.use(express.static(PUBLIC_DIR));

function parseTagsInput(raw) {
  if (Array.isArray(raw)) {
    return raw.map((t) => String(t ?? '').trim()).filter(Boolean);
  }
  if (typeof raw === 'string') {
    return raw
      .split(/[,，|、]/)
      .map((t) => t.trim())
      .filter(Boolean);
  }
  return [];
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

  const pasted = typeof req.body?.text === 'string' ? req.body.text.trim() : '';
  if (pasted) {
    parts.push(pasted);
  }

  const combinedText = parts.join('\n\n').trim();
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

function prepareChunks(combinedText, autoChunk) {
  const charCount = combinedText.length;
  const utf8Bytes = Buffer.byteLength(combinedText, 'utf8');
  const exceedsDirectLimit = charCount > MAX_DIRECT_CHARS || utf8Bytes > 85000;

  if (exceedsDirectLimit && !autoChunk) {
    throw createHttpError(
      `輸入文字共 ${charCount.toLocaleString()} 字元（${utf8Bytes.toLocaleString()} bytes），超過單次 ${MAX_DIRECT_CHARS.toLocaleString()} 字元上限。請勾選「超過 35,000 字自動分段」或自行分批送出。`,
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

app.get('/api/health', async (req, res, next) => {
  try {
    const refresh = req.query.refresh === '1' || req.query.refresh === 'true';
    const agy = await detectAgy({ refresh });
    res.json({
      status: 'ok',
      host: HOST,
      port: PORT,
      agy,
      questionsFile: 'web/public/data/questions.json',
      maxDirectChars: MAX_DIRECT_CHARS,
    });
  } catch (err) {
    next(err);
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
      questions: filtered,
    });
  } catch (err) {
    next(err);
  }
});

app.post('/api/questions/batch', async (req, res, next) => {
  try {
    const questions = req.body?.questions;
    const result = await appendQuestions(questions, QUESTIONS_FILE_PATH);
    res.status(201).json({
      added: result.added,
      total: result.total,
      updatedAt: result.bank.updatedAt,
      questions: result.questions,
    });
  } catch (err) {
    next(err);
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
      if (!format) {
        if (ext === '.csv') format = 'csv';
        else if (ext === '.json') format = 'json';
      }
      rawText = req.file.buffer.toString('utf8');
    }

    if (!rawText.trim()) {
      throw createHttpError('請上傳 CSV 或 JSON 檔案（或提供 rawText）', 400);
    }

    const fallbackSourceLabel =
      String(req.body?.sourceLabel ?? '').trim() || '考古題匯入';
    const fallbackTags = parseTagsInput(req.body?.tags);
    const commit = parseBooleanFlag(req.body?.commit, false);

    const { validQuestions, rowErrors } = parseStructuredPastExam({
      format,
      text: rawText,
      fallbackSourceLabel,
      fallbackTags,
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

      const saved = await appendQuestions(validQuestions, QUESTIONS_FILE_PATH);
      return res.status(201).json({
        committed: true,
        added: saved.added,
        total: saved.total,
        updatedAt: saved.bank.updatedAt,
        questions: saved.questions,
        rowErrors: [],
      });
    }

    return res.json({
      committed: false,
      questions: validQuestions,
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
      : 'mixed';

    const effort = VALID_EFFORT_LEVELS.includes(req.body?.effort)
      ? req.body.effort
      : '';

    const model = typeof req.body?.model === 'string' ? req.body.model.trim() : '';
    const tags = parseTagsInput(req.body?.tags);
    const sourceLabel =
      String(req.body?.sourceLabel ?? '').trim() ||
      (filename ? path.parse(filename).name : 'AI 出題講義');
    const styleInstructions =
      typeof req.body?.styleInstructions === 'string'
        ? req.body.styleInstructions.trim()
        : '';
    const autoChunk = parseBooleanFlag(req.body?.autoChunk, true);

    const { charCount, utf8Bytes, chunks, wasChunked } = prepareChunks(
      combinedText,
      autoChunk
    );

    const countsPerChunk = distributeCountAcrossChunks(count, chunks.length);
    const normalizedQuestions = [];
    const warnings = [];

    for (let i = 0; i < chunks.length; i += 1) {
      const targetCount = countsPerChunk[i];
      if (targetCount <= 0) continue;

      const promptText = buildGeneratePrompt({
        sourceText: chunks[i],
        count: targetCount,
        difficulty,
        questionType,
        tags,
        styleInstructions,
        chunkIndex: i + 1,
        totalChunks: chunks.length,
      });

      const structured = await runAgyHeadless({
        promptText,
        effort,
        model,
      });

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
        } else {
          warnings.push(
            `略過 1 題格式不完整之輸出：${check.errors.join('；')}`
          );
        }
      }
    }

    if (normalizedQuestions.length === 0) {
      throw createHttpError('agy 未產出任何符合題庫格式的題目，請檢查輸入資料或重試。', 502);
    }

    res.json({
      questions: normalizedQuestions,
      meta: {
        sourceFormat,
        pageCount,
        charCount,
        utf8Bytes,
        chunksProcessed: chunks.length,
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
    const model = typeof req.body?.model === 'string' ? req.body.model.trim() : '';
    const tags = parseTagsInput(req.body?.tags);
    const sourceLabel =
      String(req.body?.sourceLabel ?? '').trim() ||
      (filename ? path.parse(filename).name : '考古題解析');
    const autoChunk = parseBooleanFlag(req.body?.autoChunk, true);

    const { charCount, utf8Bytes, chunks, wasChunked } = prepareChunks(
      combinedText,
      autoChunk
    );

    const normalizedQuestions = [];
    const warnings = [];

    for (let i = 0; i < chunks.length; i += 1) {
      const promptText = buildParsePastExamPrompt({
        sourceText: chunks[i],
        autoExplain,
        tags,
        chunkIndex: i + 1,
        totalChunks: chunks.length,
      });

      const structured = await runAgyHeadless({
        promptText,
        effort,
        model,
      });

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

    if (normalizedQuestions.length === 0) {
      throw createHttpError(
        '未能從文件中解析出任何符合格式（含選項與正確答案）的考古題，請確認文件是否包含選項與答案標示。',
        422
      );
    }

    res.json({
      questions: normalizedQuestions,
      meta: {
        sourceFormat,
        pageCount,
        charCount,
        utf8Bytes,
        chunksProcessed: chunks.length,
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
  if (err instanceof multer.MulterError) {
    const message =
      err.code === 'LIMIT_FILE_SIZE'
        ? '上傳檔案超過 20 MB 大小限制'
        : `檔案上傳錯誤：${err.message}`;
    return res.status(400).json({ error: message });
  }

  const statusCode = Number(err?.statusCode) || 500;
  return res.status(statusCode).json({
    error: err instanceof Error ? err.message : String(err),
    ...(err?.stderr ? { stderr: err.stderr } : {}),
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

  // Allow up to 20 minutes for multi-chunk headless agy processing.
  server.requestTimeout = 20 * 60 * 1000;
}

startServer();
