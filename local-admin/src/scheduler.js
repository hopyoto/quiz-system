import path from 'node:path';
import {
  buildGeneratePrompt,
  detectAgyUsage,
  redactLocalPaths,
  runAgyHeadless,
} from './agyClient.js';
import {
  DEFAULT_MIN_QUOTA_PERCENT,
  MAX_MATERIAL_CHUNKS,
  MAX_MIN_QUOTA_PERCENT,
  MAX_PAST_EXAM_REF_CHARS,
  MAX_QUESTIONS_PER_BATCH,
  MAX_VISION_IMAGES_PER_BATCH,
  QUESTIONS_FILE_PATH,
  VALID_DIFFICULTIES,
  VALID_EFFORT_LEVELS,
  VALID_MODEL_ID_REGEX,
  VALID_PPTX_VISION_MODES,
  VALID_SCHEDULER_INTERVAL_HOURS,
} from './config.js';
import {
  createHttpError,
  normalizeCandidateQuestion,
  readQuestionBank,
  validateQuestion,
} from './questionStore.js';
import {
  deleteUploadedMaterialFile,
  ensureStateDirectories,
  generateStateId,
  mutateJobsState,
  mutateMaterialsState,
  mutateReviewQueueState,
  mutateSchedulerState,
  readJobsState,
  readMaterialsState,
  readSchedulerState,
  readUploadedMaterialFile,
  saveUploadedMaterialFile,
} from './stateStore.js';
import {
  buildStructuredChunks,
  decodeUploadFilename,
  extractDocumentFromBuffer,
  renderPdfPagesToPngBuffers,
  stripControlChars,
} from './textExtractor.js';

let activeRun = null;
let schedulerTimer = null;

export function isAgyWorkerBusy() {
  return Boolean(activeRun);
}

export function getActiveRunStatus() {
  if (!activeRun) return null;
  return {
    id: activeRun.id,
    kind: activeRun.kind,
    materialId: activeRun.materialId || null,
    materialTitle: activeRun.materialTitle || null,
    pageRange: activeRun.pageRange || null,
    startedAt: activeRun.startedAt,
  };
}

/**
 * Cancel the currently running agy job (manual or scheduled) and abort its process group.
 */
export function cancelActiveJob() {
  if (!activeRun) {
    return { cancelled: false, message: '目前沒有執行中的 agy 任務' };
  }
  const snapshot = getActiveRunStatus();
  if (!activeRun.abortController.signal.aborted) {
    activeRun.abortController.abort();
  }
  return {
    cancelled: true,
    job: snapshot,
    message: '已發送取消訊號，正在終止進行中的 agy 子行程群組',
  };
}

/**
 * Single-worker execution lock so scheduled jobs and manual requests never run two agy sessions concurrently.
 */
export async function withAgyExecutionLock(
  { kind, materialId = '', materialTitle = '', pageRange = '', abortController },
  fn
) {
  if (activeRun) {
    throw createHttpError(
      `目前已有任務執行中（${activeRun.kind}${activeRun.materialTitle ? `：${activeRun.materialTitle}` : ''}），請等待完成或先取消後再試。`,
      409
    );
  }

  const controller = abortController || new AbortController();
  activeRun = {
    id: generateStateId('run'),
    kind,
    materialId,
    materialTitle,
    pageRange,
    startedAt: new Date().toISOString(),
    abortController: controller,
  };

  try {
    return await fn(controller.signal);
  } finally {
    activeRun = null;
  }
}

/**
 * Append validated candidate questions into the persistent review queue (.state/review-queue.json).
 */
export async function appendItemsToReviewQueue(
  questions = [],
  {
    materialId = '',
    materialTitle = '',
    pageRange = '',
    visionUsed = false,
    imageCount = 0,
  } = {}
) {
  if (!Array.isArray(questions) || questions.length === 0) {
    return [];
  }

  const now = new Date().toISOString();
  const entries = questions.map((q) => ({
    reviewId: generateStateId('rev'),
    question: q,
    materialId: materialId || '',
    materialTitle: materialTitle || q.sourceLabel || '未分類教材',
    pageRange: pageRange || '',
    visionUsed: Boolean(visionUsed),
    imageCount: Number(imageCount) || 0,
    tagConfirmed: false,
    addedAt: now,
  }));

  await mutateReviewQueueState((state) => {
    state.items.push(...entries);
  });

  return entries;
}

/**
 * Build optional <PAST_EXAM_STYLE_REFERENCE> text from pasted past-exam text and/or existing bank past_exam items.
 */
export async function buildPastExamStyleReference({
  pastExamRefText = '',
  pastExamRefTags = [],
} = {}) {
  const sections = [];
  const selectedTags = Array.isArray(pastExamRefTags)
    ? pastExamRefTags.map((t) => String(t ?? '').trim()).filter(Boolean)
    : [];

  if (selectedTags.length > 0) {
    try {
      const bank = await readQuestionBank(QUESTIONS_FILE_PATH);
      const tagSet = new Set(selectedTags);
      const matched = bank.questions
        .filter(
          (q) =>
            q.sourceType === 'past_exam' &&
            Array.isArray(q.tags) &&
            q.tags.some((t) => tagSet.has(t))
        )
        .slice(0, 8);

      if (matched.length > 0) {
        const formatted = matched
          .map((q, idx) => {
            const opts = (q.options || []).map((o) => `${o.key}. ${o.text}`).join(' | ');
            return `[考古題參考 ${idx + 1}] (${q.tags.join(', ')})\n題幹：${q.question}\n選項：${opts}`;
          })
          .join('\n\n');
        sections.push(formatted);
      }
    } catch {
      // Ignore bank read failure when resolving optional style reference.
    }
  }

  const cleanedText = stripControlChars(pastExamRefText).trim();
  if (cleanedText) {
    sections.push(cleanedText);
  }

  return sections.join('\n\n').slice(0, MAX_PAST_EXAM_REF_CHARS);
}

/**
 * Persist an uploaded material and build its ordered page-range batch plan.
 */
export async function createMaterialFromUpload({
  file,
  title = '',
  sourceLabel = '',
  tags = [],
  difficulty = 'high_block',
  questionType = 'single',
  questionsPerBatch = 5,
  enableVision = true,
  pptxVisionMode = 'embedded',
  effort = '',
  model = '',
  styleInstructions = '',
  pastExamRefText = '',
  pastExamRefTags = [],
}) {
  if (!file || !Buffer.isBuffer(file.buffer)) {
    throw createHttpError('請上傳教材檔案（.pptx / .ppt / .pdf / .md / .txt）', 400);
  }

  await ensureStateDirectories();

  const normalizedPptxVisionMode = VALID_PPTX_VISION_MODES.includes(pptxVisionMode)
    ? pptxVisionMode
    : 'embedded';
  const decodedName = decodeUploadFilename(file.originalname || 'material.txt');
  const ext = path.extname(decodedName).toLowerCase() || '.txt';
  const doc = await extractDocumentFromBuffer(file, {
    enableVision,
    pptxVisionMode: normalizedPptxVisionMode,
  });
  const structuredChunks = buildStructuredChunks(doc);

  if (structuredChunks.length === 0) {
    throw createHttpError('無法從上傳的教材切分出任何有效段落或頁面', 400);
  }
  if (structuredChunks.length > MAX_MATERIAL_CHUNKS) {
    throw createHttpError(
      `教材分段數（${structuredChunks.length} 批）超過單份教材上限（${MAX_MATERIAL_CHUNKS} 批），請拆分為較小章節檔案上傳。`,
      400
    );
  }

  const materialId = generateStateId('mat');
  const storedFilename = await saveUploadedMaterialFile(materialId, ext, file.buffer);

  const normalizedDifficulty = VALID_DIFFICULTIES.includes(difficulty)
    ? difficulty
    : 'high_block';
  const normalizedType = ['single', 'multiple', 'mixed'].includes(questionType)
    ? questionType
    : 'single';
  const normalizedCount = Math.min(
    MAX_QUESTIONS_PER_BATCH,
    Math.max(1, Math.round(Number(questionsPerBatch) || 5))
  );
  const normalizedEffort = VALID_EFFORT_LEVELS.includes(effort) ? effort : '';
  const normalizedModel =
    typeof model === 'string' && VALID_MODEL_ID_REGEX.test(model.trim()) && !model.includes('..')
      ? model.trim()
      : '';

  const baseName = path.parse(decodedName).name || '醫學院講義教材';
  const cleanTitle = stripControlChars(title).trim() || baseName;
  const cleanSourceLabel = stripControlChars(sourceLabel).trim() || cleanTitle;

  const chunksPlan = structuredChunks.map((ch) => ({
    chunkIndex: ch.chunkIndex,
    pageStart: ch.pageStart,
    pageEnd: ch.pageEnd,
    pageRange: ch.pageRange,
    charCount: ch.text.length,
    imageCount: ch.images.length + (ch.pdfRenderPages?.length || 0),
    pdfRenderPages: ch.pdfRenderPages || [],
    status: 'pending',
    lastError: null,
    completedAt: null,
  }));

  const materialRecord = {
    id: materialId,
    title: cleanTitle,
    originalFilename: decodedName,
    storedFilename,
    format: doc.format,
    pageCount: doc.pageCount,
    totalImages: doc.totalImages || 0,
    hasImages: Boolean(doc.hasImages),
    enableVision: Boolean(enableVision),
    pptxVisionMode: doc.pptxVisionMode || normalizedPptxVisionMode,
    visionFallbackWarning: doc.visionFallbackWarning || null,
    sourceLabel: cleanSourceLabel,
    tags: Array.isArray(tags) ? tags : [],
    difficulty: normalizedDifficulty,
    questionType: normalizedType,
    questionsPerBatch: normalizedCount,
    effort: normalizedEffort,
    model: normalizedModel,
    styleInstructions: stripControlChars(styleInstructions).trim().slice(0, 1000),
    pastExamRefText: stripControlChars(pastExamRefText).trim().slice(0, MAX_PAST_EXAM_REF_CHARS),
    pastExamRefTags: Array.isArray(pastExamRefTags) ? pastExamRefTags : [],
    status: 'active', // 'active' | 'paused' | 'completed'
    totalChunks: chunksPlan.length,
    completedChunks: 0,
    chunks: chunksPlan,
    generatedStems: [],
    generatedTotal: 0,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  };

  await mutateMaterialsState((state) => {
    state.materials.unshift(materialRecord);
  });

  return materialRecord;
}

export async function removeMaterialById(materialId) {
  if (activeRun && activeRun.materialId === materialId) {
    throw createHttpError('此教材目前正在執行出題任務中，請先取消任務後再刪除', 409);
  }

  let removedRecord = null;
  await mutateMaterialsState((state) => {
    const idx = state.materials.findIndex((m) => m.id === materialId);
    if (idx === -1) {
      throw createHttpError(`找不到教材 ID：${materialId}`, 404);
    }
    removedRecord = state.materials[idx];
    state.materials.splice(idx, 1);
  });

  if (removedRecord?.storedFilename) {
    await deleteUploadedMaterialFile(removedRecord.storedFilename);
  }

  return removedRecord;
}

function isQuotaOrRateLimitError(err) {
  const msg = `${err?.message || ''} ${err?.stderr || ''}`.toLowerCase();
  return (
    err?.statusCode === 429 ||
    err?.statusCode === 504 ||
    /quota|limit|rate|resource_exhausted|deadline_exceeded|429/.test(msg)
  );
}

/**
 * Execute the next pending chunk of a stored material and persist generated items to review-queue.json.
 */
export async function runMaterialNextBatch(
  materialId,
  { trigger = 'manual', externalSignal = null } = {}
) {
  const materialsState = await readMaterialsState();
  const material = materialsState.materials.find((m) => m.id === materialId);
  if (!material) {
    throw createHttpError(`找不到教材 ID：${materialId}`, 404);
  }

  const nextChunkPlan = material.chunks.find((c) => c.status === 'pending');
  if (!nextChunkPlan) {
    throw createHttpError(`教材「${material.title}」已全數覆蓋完成，無待執行批次`, 400);
  }

  const controller = new AbortController();
  let onExternalAbort = null;
  if (externalSignal) {
    if (externalSignal.aborted) {
      controller.abort();
    } else {
      onExternalAbort = () => controller.abort();
      externalSignal.addEventListener('abort', onExternalAbort, { once: true });
    }
  }

  const jobId = generateStateId('job');
  const startedAt = new Date().toISOString();

  try {
    return await withAgyExecutionLock(
      {
        kind: trigger === 'scheduler' ? '定時排程出題' : '教材單批出題',
        materialId: material.id,
        materialTitle: material.title,
        pageRange: nextChunkPlan.pageRange,
        abortController: controller,
      },
      async (signal) => {
        try {
          const fileBuf = await readUploadedMaterialFile(material.storedFilename);
          const doc = await extractDocumentFromBuffer(
            {
              buffer: fileBuf,
              originalname: material.originalFilename,
            },
            {
              enableVision: material.enableVision,
              pptxVisionMode: material.pptxVisionMode || 'embedded',
            }
          );
          const structuredChunks = buildStructuredChunks(doc);
          const targetChunk =
            structuredChunks.find((c) => c.chunkIndex === nextChunkPlan.chunkIndex) ||
            structuredChunks[nextChunkPlan.chunkIndex - 1];

          if (!targetChunk) {
            throw createHttpError(
              `找不到教材第 ${nextChunkPlan.chunkIndex} 批對應內容`,
              500
            );
          }

          let batchImages = Array.isArray(targetChunk.images) ? [...targetChunk.images] : [];
          if (
            material.enableVision &&
            batchImages.length === 0 &&
            doc.pdfBuffer &&
            Array.isArray(targetChunk.pdfRenderPages) &&
            targetChunk.pdfRenderPages.length > 0
          ) {
            batchImages = await renderPdfPagesToPngBuffers(
              doc.pdfBuffer,
              targetChunk.pdfRenderPages,
              { maxImages: MAX_VISION_IMAGES_PER_BATCH }
            );
          }
          batchImages = batchImages.slice(0, MAX_VISION_IMAGES_PER_BATCH);

          const pastExamReferenceText = await buildPastExamStyleReference({
            pastExamRefText: material.pastExamRefText,
            pastExamRefTags: material.pastExamRefTags,
          });

          const promptText = buildGeneratePrompt({
            sourceText: targetChunk.text,
            count: material.questionsPerBatch,
            difficulty: material.difficulty,
            questionType: material.questionType,
            tags: material.tags,
            styleInstructions: material.styleInstructions,
            pastExamReferenceText,
            attachedImageNames: batchImages.map((img) => img.filename),
            pageRangeLabel: targetChunk.pageRange,
            chunkIndex: targetChunk.chunkIndex,
            totalChunks: material.totalChunks,
            avoidQuestions: material.generatedStems || [],
          });

          const structured = await runAgyHeadless({
            promptText,
            effort: material.effort,
            model: material.model,
            images: batchImages,
            signal,
          });

          const validQuestions = [];
          const warnings = [];
          if (doc.visionFallbackWarning) {
            warnings.push(doc.visionFallbackWarning);
          }
          if (structured._effortFallbackWarning) {
            warnings.push(structured._effortFallbackWarning);
          }

          for (const rawQ of structured.questions) {
            const normalized = normalizeCandidateQuestion(rawQ, {
              sourceType: 'ai_generated',
              sourceLabel: material.sourceLabel,
              tags: material.tags,
            });
            const check = validateQuestion(normalized);
            if (check.valid) {
              validQuestions.push(normalized);
            } else {
              warnings.push(`略過 1 題格式不完整之輸出：${check.errors.join('；')}`);
            }
          }

          if (validQuestions.length === 0) {
            throw createHttpError('本批未產出任何符合題庫格式的題目', 502);
          }

          const reviewItems = await appendItemsToReviewQueue(validQuestions, {
            materialId: material.id,
            materialTitle: material.title,
            pageRange: targetChunk.pageRange,
            visionUsed: batchImages.length > 0,
            imageCount: batchImages.length,
          });

          const updatedMaterial = await mutateMaterialsState((state) => {
            const target = state.materials.find((m) => m.id === material.id);
            if (!target) return null;
            const ch = target.chunks.find((c) => c.chunkIndex === nextChunkPlan.chunkIndex);
            if (ch) {
              ch.status = 'completed';
              ch.lastError = null;
              ch.completedAt = new Date().toISOString();
            }
            const newStems = validQuestions
              .map((q) => q.question.replace(/\s+/g, ' ').trim().slice(0, 140))
              .filter(Boolean);
            target.generatedStems = [...(target.generatedStems || []), ...newStems].slice(-100);
            target.generatedTotal = (target.generatedTotal || 0) + validQuestions.length;
            target.completedChunks = target.chunks.filter((c) => c.status === 'completed').length;
            if (target.completedChunks >= target.totalChunks) {
              target.status = 'completed';
            }
            target.updatedAt = new Date().toISOString();
            return target;
          });

          const jobRecord = {
            id: jobId,
            trigger,
            materialId: material.id,
            materialTitle: material.title,
            chunkIndex: nextChunkPlan.chunkIndex,
            totalChunks: material.totalChunks,
            pageRange: targetChunk.pageRange,
            status: 'completed',
            generatedCount: validQuestions.length,
            visionUsed: batchImages.length > 0,
            imageCount: batchImages.length,
            warnings,
            error: null,
            startedAt,
            finishedAt: new Date().toISOString(),
          };

          await mutateJobsState((state) => {
            state.jobs.unshift(jobRecord);
          });

          return {
            job: jobRecord,
            material: updatedMaterial,
            addedReviewItems: reviewItems,
          };
        } catch (err) {
          const isCancelled = Boolean(err?.isAborted || signal.aborted);
          const safeMsg = redactLocalPaths(err instanceof Error ? err.message : String(err));

          await mutateMaterialsState((state) => {
            const target = state.materials.find((m) => m.id === material.id);
            if (!target) return;
            const ch = target.chunks.find((c) => c.chunkIndex === nextChunkPlan.chunkIndex);
            if (ch) {
              ch.lastError = isCancelled ? '已手動取消' : safeMsg;
            }
            target.updatedAt = new Date().toISOString();
          });

          await mutateJobsState((state) => {
            state.jobs.unshift({
              id: jobId,
              trigger,
              materialId: material.id,
              materialTitle: material.title,
              chunkIndex: nextChunkPlan.chunkIndex,
              totalChunks: material.totalChunks,
              pageRange: nextChunkPlan.pageRange,
              status: isCancelled ? 'cancelled' : 'failed',
              generatedCount: 0,
              visionUsed: false,
              imageCount: 0,
              warnings: [],
              error: isCancelled ? '已手動取消執行' : safeMsg,
              startedAt,
              finishedAt: new Date().toISOString(),
            });
          });

          throw err;
        }
      }
    );
  } finally {
    if (externalSignal && onExternalAbort) {
      externalSignal.removeEventListener('abort', onExternalAbort);
    }
  }
}

function isInQuietHours(scheduler) {
  if (!scheduler.quietHoursEnabled) return false;
  const start = Number(scheduler.quietStartHour);
  const end = Number(scheduler.quietEndHour);
  if (!Number.isInteger(start) || !Number.isInteger(end) || start === end) {
    return false;
  }
  const hour = new Date().getHours();
  if (start < end) {
    return hour >= start && hour < end;
  }
  return hour >= start || hour < end;
}

function selectNextSchedulableMaterial(materials, preferredMaterialId = '') {
  const activeMaterials = materials.filter(
    (m) => m.status === 'active' && Array.isArray(m.chunks) && m.chunks.some((c) => c.status === 'pending')
  );
  if (activeMaterials.length === 0) return null;
  if (preferredMaterialId) {
    const preferred = activeMaterials.find((m) => m.id === preferredMaterialId);
    if (preferred) return preferred;
  }
  return activeMaterials[0];
}

/**
 * Evaluate whether remaining quota for the selected model group meets minQuotaPercent.
 * @param {{
 *   usageEntries?: Array<{ group: string, window?: string, metric?: string, remainingPercent: number }>,
 *   modelId?: string,
 *   minQuotaPercent?: number
 * }} params
 */
export function evaluateQuotaForModel({
  usageEntries = [],
  modelId = '',
  minQuotaPercent = DEFAULT_MIN_QUOTA_PERCENT,
} = {}) {
  const threshold = Math.round(Number(minQuotaPercent));
  if (!Number.isFinite(threshold) || threshold <= 0) {
    return { allowed: true, reason: null, lowEntry: null, matchedEntries: [] };
  }

  const validEntries = (Array.isArray(usageEntries) ? usageEntries : []).filter(
    (e) =>
      e &&
      Number.isFinite(Number(e.remainingPercent)) &&
      (!e.window || e.window === '5-hour' || e.window === 'weekly')
  );
  if (validEntries.length === 0) {
    return { allowed: true, reason: null, lowEntry: null, matchedEntries: [] };
  }

  const lowerModel = String(modelId || '')
    .trim()
    .toLowerCase();
  const wantsClaudeOrGpt = /claude|opus|sonnet|haiku|gpt|o1|o3|o4/.test(lowerModel);

  let matchedEntries = validEntries.filter((e) =>
    wantsClaudeOrGpt
      ? /claude|gpt|anthropic|openai/i.test(String(e.group || ''))
      : /gemini/i.test(String(e.group || ''))
  );
  if (matchedEntries.length === 0) {
    matchedEntries = validEntries;
  }

  const below = matchedEntries
    .filter((e) => Number(e.remainingPercent) < threshold)
    .sort((a, b) => Number(a.remainingPercent) - Number(b.remainingPercent));

  if (below.length > 0) {
    const lowEntry = below[0];
    const windowLabel =
      lowEntry.window === '5-hour'
        ? '5 小時額度'
        : lowEntry.window === 'weekly'
          ? '每週額度'
          : lowEntry.metric || '配額';
    return {
      allowed: false,
      lowEntry,
      matchedEntries,
      reason: `配額低於門檻自動避讓：${lowEntry.group}（${windowLabel}）剩餘 ${lowEntry.remainingPercent}% 低於設定門檻 ${threshold}%，已自動跳過本輪排程`,
    };
  }

  return { allowed: true, reason: null, lowEntry: null, matchedEntries };
}

export async function updateSchedulerConfig(patch = {}) {
  return mutateSchedulerState((cur) => {
    const next = { ...cur };

    if (typeof patch.enabled === 'boolean') {
      next.enabled = patch.enabled;
    }
    if (patch.intervalHours !== undefined) {
      const hours = Number(patch.intervalHours);
      if (!VALID_SCHEDULER_INTERVAL_HOURS.includes(hours)) {
        throw createHttpError(
          `不支援的排程間隔（僅支援 ${VALID_SCHEDULER_INTERVAL_HOURS.join(' / ')} 小時）`,
          400
        );
      }
      next.intervalHours = hours;
    }
    if (patch.maxBatchesPerTick !== undefined) {
      const n = Math.round(Number(patch.maxBatchesPerTick));
      next.maxBatchesPerTick = Math.min(2, Math.max(1, Number.isFinite(n) ? n : 1));
    }
    if (patch.minQuotaPercent !== undefined) {
      const q = Math.round(Number(patch.minQuotaPercent));
      if (!Number.isFinite(q) || q < 0 || q > MAX_MIN_QUOTA_PERCENT) {
        throw createHttpError(
          `最低配額避讓門檻須介於 0% 至 ${MAX_MIN_QUOTA_PERCENT}% 之間（0 表示不限制）`,
          400
        );
      }
      next.minQuotaPercent = q;
    }
    if (typeof patch.quietHoursEnabled === 'boolean') {
      next.quietHoursEnabled = patch.quietHoursEnabled;
    }
    if (patch.quietStartHour !== undefined) {
      const h = Math.round(Number(patch.quietStartHour));
      if (Number.isFinite(h) && h >= 0 && h <= 23) next.quietStartHour = h;
    }
    if (patch.quietEndHour !== undefined) {
      const h = Math.round(Number(patch.quietEndHour));
      if (Number.isFinite(h) && h >= 0 && h <= 23) next.quietEndHour = h;
    }
    if (typeof patch.activeMaterialId === 'string') {
      next.activeMaterialId = patch.activeMaterialId.trim();
    }

    if (next.enabled) {
      next.backoffUntil = null;
      next.consecutiveErrors = 0;
      next.lastError = null;
      if (!cur.enabled || !next.nextTickAt || patch.intervalHours !== undefined) {
        next.nextTickAt = new Date(Date.now() + next.intervalHours * 3600_000).toISOString();
      }
    } else {
      next.nextTickAt = null;
    }

    return next;
  });
}

/**
 * Evaluate and execute due scheduled batches (safe against overlap, quiet hours, low quota, and error backoff).
 */
export async function runSchedulerTickIfDue({
  force = false,
  checkQuota = !force,
  detectUsageFn = detectAgyUsage,
} = {}) {
  if (isAgyWorkerBusy()) return { skipped: 'busy' };

  const scheduler = await readSchedulerState();
  if (!force && !scheduler.enabled) return { skipped: 'disabled' };
  if (!force && isInQuietHours(scheduler)) return { skipped: 'quiet_hours' };

  const nowMs = Date.now();
  if (!force && scheduler.backoffUntil) {
    const backoffMs = Date.parse(scheduler.backoffUntil);
    if (Number.isFinite(backoffMs) && nowMs < backoffMs) {
      return { skipped: 'backoff' };
    }
  }
  if (!force && scheduler.nextTickAt) {
    const nextMs = Date.parse(scheduler.nextTickAt);
    if (Number.isFinite(nextMs) && nowMs < nextMs) {
      return { skipped: 'not_due' };
    }
  }

  const materialsState = await readMaterialsState();
  const initialTarget = selectNextSchedulableMaterial(
    materialsState.materials,
    scheduler.activeMaterialId
  );
  if (!initialTarget) {
    await mutateSchedulerState((cur) => ({
      ...cur,
      lastTickAt: new Date().toISOString(),
      nextTickAt: cur.enabled
        ? new Date(Date.now() + cur.intervalHours * 3600_000).toISOString()
        : null,
    }));
    return { skipped: 'no_pending_materials' };
  }

  const minQuotaPercent = Number.isFinite(Number(scheduler.minQuotaPercent))
    ? Math.max(0, Math.min(MAX_MIN_QUOTA_PERCENT, Math.round(Number(scheduler.minQuotaPercent))))
    : DEFAULT_MIN_QUOTA_PERCENT;
  const maxBatches = Math.min(2, Math.max(1, Number(scheduler.maxBatchesPerTick) || 1));
  let batchesDone = 0;

  try {
    for (let i = 0; i < maxBatches; i += 1) {
      const latestMaterials = await readMaterialsState();
      const target = selectNextSchedulableMaterial(
        latestMaterials.materials,
        scheduler.activeMaterialId
      );
      if (!target) break;

      if (checkQuota && minQuotaPercent > 0) {
        const usage = await detectUsageFn({ refresh: true });
        const quotaCheck = evaluateQuotaForModel({
          usageEntries: usage?.entries || [],
          modelId: target.model || '',
          minQuotaPercent,
        });
        if (!quotaCheck.allowed) {
          const skipIso = new Date().toISOString();
          const nextPendingChunk = (target.chunks || []).find((c) => c.status === 'pending');

          await mutateJobsState((state) => {
            state.jobs.unshift({
              id: generateStateId('job'),
              trigger: 'scheduler',
              materialId: target.id,
              materialTitle: target.title,
              chunkIndex: nextPendingChunk?.chunkIndex ?? 0,
              totalChunks: target.totalChunks,
              pageRange: nextPendingChunk?.pageRange || '低配額跳過',
              status: 'skipped_quota',
              generatedCount: 0,
              visionUsed: false,
              imageCount: 0,
              warnings: [quotaCheck.reason],
              error: null,
              startedAt: skipIso,
              finishedAt: skipIso,
            });
          });

          await mutateSchedulerState((cur) => ({
            ...cur,
            lastTickAt: skipIso,
            nextTickAt: cur.enabled
              ? new Date(Date.now() + cur.intervalHours * 3600_000).toISOString()
              : null,
            lastSkipReason: quotaCheck.reason,
          }));

          return {
            skipped: 'low_quota',
            reason: quotaCheck.reason,
            executedBatches: batchesDone,
          };
        }
      }

      await runMaterialNextBatch(target.id, { trigger: 'scheduler' });
      batchesDone += 1;
    }

    await mutateSchedulerState((cur) => ({
      ...cur,
      lastTickAt: new Date().toISOString(),
      nextTickAt: cur.enabled
        ? new Date(Date.now() + cur.intervalHours * 3600_000).toISOString()
        : null,
      backoffUntil: null,
      consecutiveErrors: 0,
      lastError: null,
      lastSkipReason: null,
    }));

    return { executedBatches: batchesDone };
  } catch (err) {
    const safeMsg = redactLocalPaths(err instanceof Error ? err.message : String(err));
    const quotaIssue = isQuotaOrRateLimitError(err);

    await mutateSchedulerState((cur) => {
      const nextErrCount = (cur.consecutiveErrors || 0) + 1;
      const baseMinutes = quotaIssue ? 30 : 15;
      const backoffMinutes = Math.min(360, baseMinutes * 2 ** (nextErrCount - 1));
      const backoffIso = new Date(Date.now() + backoffMinutes * 60_000).toISOString();

      return {
        ...cur,
        lastTickAt: new Date().toISOString(),
        backoffUntil: backoffIso,
        nextTickAt: cur.enabled ? backoffIso : null,
        consecutiveErrors: nextErrCount,
        lastError: safeMsg,
      };
    });

    return { executedBatches: batchesDone, error: safeMsg };
  }
}

export async function getSchedulerOverview() {
  const [scheduler, jobsState, materialsState] = await Promise.all([
    readSchedulerState(),
    readJobsState(),
    readMaterialsState(),
  ]);

  return {
    scheduler,
    activeJob: getActiveRunStatus(),
    inQuietHours: isInQuietHours(scheduler),
    pendingMaterialsCount: materialsState.materials.filter(
      (m) => m.status === 'active' && m.chunks.some((c) => c.status === 'pending')
    ).length,
    jobs: jobsState.jobs.slice(0, 30),
  };
}

export function startSchedulerLoop() {
  if (schedulerTimer) return;
  schedulerTimer = setInterval(() => {
    runSchedulerTickIfDue({ force: false }).catch((err) => {
      console.warn('[local-admin] 排程檢查失敗：', err?.message || err);
    });
  }, 60 * 1000);
  schedulerTimer.unref();
}

export function stopSchedulerLoop() {
  if (schedulerTimer) {
    clearInterval(schedulerTimer);
    schedulerTimer = null;
  }
}
