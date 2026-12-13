import crypto from 'node:crypto';
import fsSync from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import multer from 'multer';
import {
  CHUNK_UPLOAD_SWITCH_BYTES,
  DEFAULT_UPLOAD_CHUNK_BYTES,
  formatBytesAsMbLabel,
  MAX_STRUCTURED_IMPORT_BYTES,
  MAX_UPLOAD_CHUNK_BYTES,
  MAX_UPLOAD_FILE_BYTES,
  MAX_UPLOAD_TOTAL_CHUNKS,
  ORPHAN_TMP_UPLOAD_MAX_AGE_MS,
  STATE_TMP_UPLOADS_DIR,
} from './config.js';
import { createHttpError } from './questionStore.js';
import { ensureStateDirectories } from './stateStore.js';
import {
  ALLOWED_DOCUMENT_EXTENSIONS,
  ALLOWED_STRUCTURED_EXTENSIONS,
  decodeUploadFilename,
  validateUploadedFileOnDisk,
} from './textExtractor.js';

export const SAFE_UPLOAD_ID_REGEX =
  /^[0-9a-f]{32}$|^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const MAX_DRAIN_DISCARD_BYTES = 20 * 1024 * 1024; // Bounded memory-free socket drain so clients receive clean HTTP 413 JSON

/** @type {Map<string, object>} */
const uploadSessions = new Map();
/** @type {Map<string, Promise<unknown>>} */
const activeUploadLocks = new Map();
/** @type {Set<string>} */
const claimedUploads = new Set();

function withUploadLock(uploadId, fn) {
  const prev = activeUploadLocks.get(uploadId) || Promise.resolve();
  const run = prev.then(fn, fn);
  const settled = run
    .catch(() => {})
    .finally(() => {
      if (activeUploadLocks.get(uploadId) === settled) {
        activeUploadLocks.delete(uploadId);
      }
    });
  activeUploadLocks.set(uploadId, settled);
  return run;
}

/**
 * Strictly validate uploadId format (hex / UUID only) and resolve its isolated directory
 * inside local-admin/.state/tmp-uploads/. Blocks any path traversal attempt.
 * @param {unknown} rawUploadId
 */
export function assertValidUploadId(rawUploadId) {
  if (typeof rawUploadId !== 'string') {
    throw createHttpError('無效的 uploadId 格式', 400, 'INVALID_UPLOAD_ID');
  }
  const trimmed = rawUploadId.trim();
  if (!trimmed || !SAFE_UPLOAD_ID_REGEX.test(trimmed)) {
    throw createHttpError(
      '無效的 uploadId 格式（僅允許安全十六進位或 UUID 識別碼）',
      400,
      'INVALID_UPLOAD_ID'
    );
  }
  const normalized = trimmed.toLowerCase();
  const rootDir = path.resolve(STATE_TMP_UPLOADS_DIR);
  const sessionDir = path.resolve(rootDir, normalized);
  if (
    !sessionDir.startsWith(`${rootDir}${path.sep}`) ||
    path.basename(sessionDir) !== normalized
  ) {
    throw createHttpError('拒絕不安全的 uploadId 路徑', 400, 'INVALID_UPLOAD_ID');
  }
  return { uploadId: normalized, sessionDir };
}

function sanitizeSafeExt(filename = '', purpose = 'document') {
  const decoded = decodeUploadFilename(filename);
  const ext = path.extname(decoded).toLowerCase();
  const allowedSet =
    purpose === 'structured' ? ALLOWED_STRUCTURED_EXTENSIONS : ALLOWED_DOCUMENT_EXTENSIONS;
  if (!ext || !allowedSet.has(ext)) {
    const allowedList = Array.from(allowedSet).join('、');
    throw createHttpError(
      `不支援的上傳檔案副檔名「${ext || '無'}」，僅允許上傳 ${allowedList}`,
      400,
      'UNSUPPORTED_EXTENSION'
    );
  }
  return { decodedName: decoded, ext };
}

async function persistSessionMeta(session) {
  const metaPath = path.join(session.sessionDir, 'meta.json');
  const payload = {
    uploadId: session.uploadId,
    filename: session.filename,
    ext: session.ext,
    mimeType: session.mimeType,
    purpose: session.purpose,
    totalChunks: session.totalChunks,
    declaredTotalSize: session.declaredTotalSize,
    receivedBytes: session.receivedBytes,
    nextChunkIndex: session.nextChunkIndex,
    status: session.status,
    createdAtMs: session.createdAtMs,
    updatedAtMs: session.updatedAtMs,
  };
  await fsp.writeFile(metaPath, `${JSON.stringify(payload, null, 2)}\n`, {
    encoding: 'utf8',
    mode: 0o600,
  });
}

async function loadSessionIfNeeded(uploadId, sessionDir) {
  const cached = uploadSessions.get(uploadId);
  if (cached) return cached;

  const metaPath = path.join(sessionDir, 'meta.json');
  try {
    const raw = await fsp.readFile(metaPath, 'utf8');
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || parsed.uploadId !== uploadId) {
      return null;
    }
    const ext =
      typeof parsed.ext === 'string' && /^\.[a-z0-9]{1,12}$/.test(parsed.ext)
        ? parsed.ext
        : '.bin';
    const filePath = path.join(sessionDir, `payload${ext}`);
    const restored = {
      uploadId,
      sessionDir,
      filePath,
      filename: String(parsed.filename || `upload${ext}`),
      ext,
      mimeType: String(parsed.mimeType || ''),
      purpose: parsed.purpose === 'structured' ? 'structured' : 'document',
      totalChunks: Number(parsed.totalChunks) || 1,
      declaredTotalSize: Number(parsed.declaredTotalSize) || 0,
      receivedBytes: Number(parsed.receivedBytes) || 0,
      nextChunkIndex: Number(parsed.nextChunkIndex) || 0,
      status: String(parsed.status || 'uploading'),
      aborted: false,
      claimed: false,
      createdAtMs: Number(parsed.createdAtMs) || Date.now(),
      updatedAtMs: Number(parsed.updatedAtMs) || Date.now(),
    };
    uploadSessions.set(uploadId, restored);
    return restored;
  } catch {
    return null;
  }
}

/**
 * Permanently delete an upload session directory and remove in-memory tracking.
 * Safe and idempotent.
 * @param {string} rawUploadId
 */
export async function destroyUploadSession(rawUploadId) {
  let validated;
  try {
    validated = assertValidUploadId(rawUploadId);
  } catch {
    return;
  }
  const { uploadId, sessionDir } = validated;
  const existing = uploadSessions.get(uploadId);
  if (existing) {
    existing.aborted = true;
    existing.status = 'destroyed';
  }
  uploadSessions.delete(uploadId);
  claimedUploads.delete(uploadId);
  await fsp.rm(sessionDir, { recursive: true, force: true }).catch(() => {});
}

/**
 * Remove orphan chunk directories and stale single-upload temp files older than maxAgeMs (default 1 hour).
 * Invoked at server startup and on every chunked upload `init`.
 * @param {number} [maxAgeMs]
 */
export async function cleanupOrphanTmpUploads(maxAgeMs = ORPHAN_TMP_UPLOAD_MAX_AGE_MS) {
  await ensureStateDirectories();
  const now = Date.now();
  let removedCount = 0;

  let entries = [];
  try {
    entries = await fsp.readdir(STATE_TMP_UPLOADS_DIR, { withFileTypes: true });
  } catch {
    return { removedCount: 0 };
  }

  for (const dirent of entries) {
    const name = dirent.name;
    if (activeUploadLocks.has(name) || claimedUploads.has(name)) {
      continue;
    }

    const fullPath = path.join(STATE_TMP_UPLOADS_DIR, name);
    let lastActiveMs = 0;

    const memSession = uploadSessions.get(name);
    if (memSession && Number.isFinite(memSession.updatedAtMs)) {
      lastActiveMs = memSession.updatedAtMs;
    } else {
      try {
        if (dirent.isDirectory()) {
          const metaStat = await fsp.stat(path.join(fullPath, 'meta.json')).catch(() => null);
          const dirStat = metaStat || (await fsp.stat(fullPath));
          lastActiveMs = dirStat.mtimeMs;
        } else {
          const fileStat = await fsp.stat(fullPath);
          lastActiveMs = fileStat.mtimeMs;
        }
      } catch {
        continue;
      }
    }

    if (now - lastActiveMs > maxAgeMs) {
      uploadSessions.delete(name);
      await fsp.rm(fullPath, { recursive: true, force: true }).catch(() => {});
      removedCount += 1;
    }
  }

  return { removedCount };
}

/**
 * Initialize a new chunked upload session inside local-admin/.state/tmp-uploads/<uploadId>/.
 */
export async function initChunkedUpload({
  filename,
  mimeType = '',
  totalSize = 0,
  totalChunks,
  chunkSize = DEFAULT_UPLOAD_CHUNK_BYTES,
  purpose = 'document',
  maxFileBytes = MAX_UPLOAD_FILE_BYTES,
  maxChunkBytes = MAX_UPLOAD_CHUNK_BYTES,
  orphanMaxAgeMs = ORPHAN_TMP_UPLOAD_MAX_AGE_MS,
} = {}) {
  await cleanupOrphanTmpUploads(orphanMaxAgeMs);

  const normalizedPurpose = purpose === 'structured' ? 'structured' : 'document';
  const effectiveMaxFileBytes =
    normalizedPurpose === 'structured'
      ? Math.min(maxFileBytes, MAX_STRUCTURED_IMPORT_BYTES)
      : maxFileBytes;
  const { decodedName, ext } = sanitizeSafeExt(filename, normalizedPurpose);

  const parsedTotalChunks = Number(totalChunks);
  if (
    !Number.isInteger(parsedTotalChunks) ||
    parsedTotalChunks < 1 ||
    parsedTotalChunks > MAX_UPLOAD_TOTAL_CHUNKS
  ) {
    throw createHttpError(
      `無效的 totalChunks（須為 1–${MAX_UPLOAD_TOTAL_CHUNKS} 之正整數）`,
      400,
      'INVALID_CHUNK_METADATA'
    );
  }

  if (chunkSize !== undefined && chunkSize !== null) {
    const parsedChunkSize = Number(chunkSize);
    if (!Number.isFinite(parsedChunkSize) || parsedChunkSize < 1) {
      throw createHttpError('無效的分塊大小設定', 400, 'INVALID_CHUNK_METADATA');
    }
    if (parsedChunkSize > maxChunkBytes) {
      throw createHttpError(
        `單一分塊大小不可超過 ${formatBytesAsMbLabel(maxChunkBytes)} 安全上限`,
        413,
        'CHUNK_TOO_LARGE'
      );
    }
  }

  const parsedTotalSize = Number(totalSize);
  if (totalSize !== undefined && totalSize !== null && totalSize !== '') {
    if (!Number.isFinite(parsedTotalSize) || parsedTotalSize <= 0) {
      throw createHttpError('上傳檔案大小必須大於 0 bytes', 400, 'EMPTY_FILE');
    }
    if (parsedTotalSize > effectiveMaxFileBytes) {
      throw createHttpError(
        `單檔大小超過 ${formatBytesAsMbLabel(effectiveMaxFileBytes)} 上限，請壓縮或拆分檔案後再上傳`,
        413,
        'FILE_TOO_LARGE'
      );
    }
  }

  const uploadId = crypto.randomBytes(16).toString('hex');
  const { sessionDir } = assertValidUploadId(uploadId);
  await fsp.mkdir(sessionDir, { recursive: true, mode: 0o700 });

  const filePath = path.join(sessionDir, `payload${ext}`);
  const fh = await fsp.open(filePath, 'w', 0o600);
  await fh.close();

  const now = Date.now();
  const session = {
    uploadId,
    sessionDir,
    filePath,
    filename: decodedName,
    ext,
    mimeType: String(mimeType || '').slice(0, 160),
    purpose: normalizedPurpose,
    totalChunks: parsedTotalChunks,
    declaredTotalSize: Number.isFinite(parsedTotalSize) && parsedTotalSize > 0 ? parsedTotalSize : 0,
    receivedBytes: 0,
    nextChunkIndex: 0,
    status: 'uploading',
    aborted: false,
    claimed: false,
    createdAtMs: now,
    updatedAtMs: now,
  };

  uploadSessions.set(uploadId, session);
  await persistSessionMeta(session);

  return {
    uploadId,
    filename: decodedName,
    totalChunks: parsedTotalChunks,
    maxFileBytes: effectiveMaxFileBytes,
    maxUploadMb: Math.round((effectiveMaxFileBytes / (1024 * 1024)) * 10) / 10,
    maxChunkBytes,
    recommendedChunkBytes: Math.min(DEFAULT_UPLOAD_CHUNK_BYTES, maxChunkBytes),
    switchThresholdBytes: CHUNK_UPLOAD_SWITCH_BYTES,
  };
}

async function drainRemainingRequestStreamBounded(reqStream, maxDiscardBytes = MAX_DRAIN_DISCARD_BYTES) {
  if (!reqStream || reqStream.readableEnded || reqStream.destroyed) return;
  let discarded = 0;
  try {
    for await (const chunk of reqStream) {
      discarded += chunk.byteLength;
      if (discarded > maxDiscardBytes) {
        break;
      }
    }
  } catch {
    // Ignore client disconnect during discard drain.
  }
}

/**
 * Stream a single binary upload chunk sequentially onto disk inside tmp-uploads/<uploadId>/,
 * enforcing strict chunkIndex ordering, <= 8 MB single-chunk limit, and <= 250 MB cumulative byte limit
 * based on actual bytes written (never trusting client declared sizes).
 */
export async function writeUploadChunkStream({
  uploadId: rawUploadId,
  chunkIndex: rawChunkIndex,
  totalChunks: rawTotalChunks,
  reqStream,
  contentLengthHeader,
  maxFileBytes = MAX_UPLOAD_FILE_BYTES,
  maxChunkBytes = MAX_UPLOAD_CHUNK_BYTES,
}) {
  const { uploadId, sessionDir } = assertValidUploadId(rawUploadId);
  const chunkIndex = Number(rawChunkIndex);
  if (!Number.isInteger(chunkIndex) || chunkIndex < 0) {
    throw createHttpError('無效的 chunkIndex（須為 >= 0 之整數）', 400, 'INVALID_CHUNK_INDEX');
  }

  return withUploadLock(uploadId, async () => {
    const session = await loadSessionIfNeeded(uploadId, sessionDir);
    if (!session) {
      await drainRemainingRequestStreamBounded(reqStream);
      throw createHttpError('找不到對應的分塊上傳工作階段（可能已逾時或已中止）', 404, 'UPLOAD_NOT_FOUND');
    }

    if (session.aborted || session.status !== 'uploading') {
      await drainRemainingRequestStreamBounded(reqStream);
      throw createHttpError('此分塊上傳工作階段已結束或已取消', 400, 'UPLOAD_INVALID_STATE');
    }

    if (rawTotalChunks !== undefined && rawTotalChunks !== null && rawTotalChunks !== '') {
      const declaredTotal = Number(rawTotalChunks);
      if (!Number.isInteger(declaredTotal) || declaredTotal !== session.totalChunks) {
        await drainRemainingRequestStreamBounded(reqStream);
        await destroyUploadSession(uploadId);
        throw createHttpError('totalChunks 與初始化設定不一致', 400, 'INVALID_CHUNK_METADATA');
      }
    }

    if (chunkIndex >= session.totalChunks || chunkIndex !== session.nextChunkIndex) {
      await drainRemainingRequestStreamBounded(reqStream);
      await destroyUploadSession(uploadId);
      throw createHttpError(
        `分塊順序錯誤：預期接收第 ${session.nextChunkIndex} 塊（共 ${session.totalChunks} 塊），實際收到第 ${chunkIndex} 塊`,
        400,
        'INVALID_CHUNK_INDEX'
      );
    }

    const declaredChunkLength =
      contentLengthHeader !== undefined && contentLengthHeader !== null && contentLengthHeader !== ''
        ? Number(contentLengthHeader)
        : NaN;

    if (Number.isFinite(declaredChunkLength) && declaredChunkLength > maxChunkBytes) {
      await destroyUploadSession(uploadId);
      await drainRemainingRequestStreamBounded(reqStream);
      throw createHttpError(
        `單一分塊超過 ${formatBytesAsMbLabel(maxChunkBytes)} 上限，已中止並清除暫存`,
        413,
        'CHUNK_TOO_LARGE'
      );
    }

    const effectiveMaxFileBytes =
      session.purpose === 'structured'
        ? Math.min(maxFileBytes, MAX_STRUCTURED_IMPORT_BYTES)
        : maxFileBytes;

    if (
      Number.isFinite(declaredChunkLength) &&
      session.receivedBytes + declaredChunkLength > effectiveMaxFileBytes
    ) {
      await destroyUploadSession(uploadId);
      await drainRemainingRequestStreamBounded(reqStream);
      throw createHttpError(
        `單檔累計大小超過 ${formatBytesAsMbLabel(effectiveMaxFileBytes)} 上限，已中止並清除暫存`,
        413,
        'FILE_TOO_LARGE'
      );
    }

    const startOffset = session.receivedBytes;
    let chunkBytes = 0;
    let fh = null;

    try {
      fh = await fsp.open(session.filePath, 'r+');

      for await (const buf of reqStream) {
        if (session.aborted) {
          throw createHttpError('分塊上傳已取消', 499, 'UPLOAD_ABORTED');
        }

        chunkBytes += buf.byteLength;

        if (chunkBytes > maxChunkBytes) {
          await fh.close().catch(() => {});
          fh = null;
          await destroyUploadSession(uploadId);
          await drainRemainingRequestStreamBounded(reqStream);
          throw createHttpError(
            `單一分塊實際大小超過 ${formatBytesAsMbLabel(maxChunkBytes)} 上限，已立即中止並清除暫存`,
            413,
            'CHUNK_TOO_LARGE'
          );
        }

        if (startOffset + chunkBytes > effectiveMaxFileBytes) {
          await fh.close().catch(() => {});
          fh = null;
          await destroyUploadSession(uploadId);
          await drainRemainingRequestStreamBounded(reqStream);
          throw createHttpError(
            `單檔實際累計大小超過 ${formatBytesAsMbLabel(effectiveMaxFileBytes)} 上限，已立即中止並清除暫存`,
            413,
            'FILE_TOO_LARGE'
          );
        }

        let offsetInBuf = 0;
        const fileWriteStart = startOffset + chunkBytes - buf.byteLength;
        while (offsetInBuf < buf.byteLength) {
          const { bytesWritten } = await fh.write(
            buf,
            offsetInBuf,
            buf.byteLength - offsetInBuf,
            fileWriteStart + offsetInBuf
          );
          if (bytesWritten <= 0) {
            throw createHttpError('寫入分塊暫存檔失敗', 500);
          }
          offsetInBuf += bytesWritten;
        }
      }

      if (reqStream.aborted || (typeof reqStream.complete === 'boolean' && !reqStream.complete)) {
        await fh.truncate(startOffset).catch(() => {});
        throw createHttpError('分塊上傳連線中斷', 499, 'CLIENT_DISCONNECTED');
      }

      if (chunkBytes <= 0) {
        await fh.close().catch(() => {});
        fh = null;
        await destroyUploadSession(uploadId);
        throw createHttpError('分塊內容不可為空（0 bytes）', 400, 'EMPTY_CHUNK');
      }

      await fh.close();
      fh = null;

      session.receivedBytes = startOffset + chunkBytes;
      session.nextChunkIndex = chunkIndex + 1;
      session.updatedAtMs = Date.now();
      await persistSessionMeta(session);

      return {
        uploadId,
        chunkIndex,
        receivedChunks: session.nextChunkIndex,
        totalChunks: session.totalChunks,
        chunkBytes,
        receivedBytes: session.receivedBytes,
      };
    } catch (err) {
      if (fh) {
        await fh.truncate(startOffset).catch(() => {});
        await fh.close().catch(() => {});
      }
      if (session.aborted) {
        await destroyUploadSession(uploadId);
      }
      throw err;
    }
  });
}

/**
 * Finalize a chunked upload: verify all chunks arrived, fsync assembled payload, verify actual disk byte count,
 * and run the exact unified file validation pipeline (extension whitelist, magic bytes, .pptx Zip Bomb defense).
 * On any validation failure, deletes the temp directory immediately before throwing.
 */
export async function completeChunkedUpload({
  uploadId: rawUploadId,
  maxFileBytes = MAX_UPLOAD_FILE_BYTES,
}) {
  const { uploadId, sessionDir } = assertValidUploadId(rawUploadId);

  return withUploadLock(uploadId, async () => {
    const session = await loadSessionIfNeeded(uploadId, sessionDir);
    if (!session || session.aborted) {
      throw createHttpError('找不到對應的分塊上傳工作階段（可能已取消或已清除）', 404, 'UPLOAD_NOT_FOUND');
    }

    if (session.status === 'completed') {
      return {
        ok: true,
        uploadId,
        filename: session.filename,
        ext: session.ext,
        totalBytes: session.receivedBytes,
        totalChunks: session.totalChunks,
      };
    }

    if (session.status !== 'uploading') {
      throw createHttpError('此分塊上傳工作階段狀態無效', 400, 'UPLOAD_INVALID_STATE');
    }

    if (session.nextChunkIndex !== session.totalChunks) {
      await destroyUploadSession(uploadId);
      throw createHttpError(
        `分塊尚未上傳完整（已接收 ${session.nextChunkIndex} / ${session.totalChunks} 塊），已清除暫存`,
        400,
        'INCOMPLETE_CHUNKS'
      );
    }

    try {
      const fh = await fsp.open(session.filePath, 'r+');
      let stat;
      try {
        await fh.sync();
        stat = await fh.stat();
      } finally {
        await fh.close();
      }

      const effectiveMaxFileBytes =
        session.purpose === 'structured'
          ? Math.min(maxFileBytes, MAX_STRUCTURED_IMPORT_BYTES)
          : maxFileBytes;

      if (stat.size !== session.receivedBytes || stat.size <= 0) {
        throw createHttpError('重組檔案位元組長度校驗失敗', 400, 'CORRUPT_UPLOAD');
      }
      if (stat.size > effectiveMaxFileBytes) {
        throw createHttpError(
          `單檔實際總大小超過 ${formatBytesAsMbLabel(effectiveMaxFileBytes)} 上限`,
          413,
          'FILE_TOO_LARGE'
        );
      }

      const validated = await validateUploadedFileOnDisk({
        filePath: session.filePath,
        originalname: session.filename,
        mimetype: session.mimeType,
        purpose: session.purpose,
        maxFileBytes: effectiveMaxFileBytes,
      });

      session.status = 'completed';
      session.updatedAtMs = Date.now();
      await persistSessionMeta(session);

      return {
        ok: true,
        uploadId,
        filename: validated.filename,
        ext: validated.ext,
        totalBytes: validated.size,
        totalChunks: session.totalChunks,
        pageCount: validated.pageCount ?? null,
      };
    } catch (err) {
      await destroyUploadSession(uploadId);
      throw err;
    }
  });
}

/**
 * Abort an active or unconsumed chunked upload session and delete its temp directory immediately.
 */
export async function abortChunkedUpload(rawUploadId) {
  const { uploadId } = assertValidUploadId(rawUploadId);
  const mem = uploadSessions.get(uploadId);
  if (mem && !mem.claimed) {
    mem.aborted = true;
  }
  await withUploadLock(uploadId, async () => {
    if (claimedUploads.has(uploadId)) {
      return;
    }
    await destroyUploadSession(uploadId);
  });
  return { aborted: true, uploadId };
}

/**
 * Atomically claim a completed chunked upload for one-time processing by `/api/ai/generate`,
 * `/api/materials`, `/api/ai/parse-past-exam`, or `/api/import/structured`.
 * The caller MUST invoke the returned `cleanup()` in a `finally` block.
 */
export async function claimCompletedUpload(
  rawUploadId,
  { expectedPurpose = 'document', maxFileBytes = MAX_UPLOAD_FILE_BYTES } = {}
) {
  const { uploadId, sessionDir } = assertValidUploadId(rawUploadId);

  return withUploadLock(uploadId, async () => {
    const session = await loadSessionIfNeeded(uploadId, sessionDir);
    if (!session || session.aborted) {
      throw createHttpError('找不到已完成的分塊上傳檔案（可能已逾時或已被清理）', 404, 'UPLOAD_NOT_FOUND');
    }
    if (session.claimed || claimedUploads.has(uploadId)) {
      throw createHttpError('此分塊上傳檔案已被使用或正在處理中', 409, 'UPLOAD_ALREADY_CLAIMED');
    }
    if (session.status !== 'completed') {
      await destroyUploadSession(uploadId);
      throw createHttpError('分塊上傳尚未完成驗證（請先完成 complete 步驟）', 400, 'UPLOAD_NOT_COMPLETED');
    }
    if (expectedPurpose && session.purpose !== expectedPurpose) {
      await destroyUploadSession(uploadId);
      throw createHttpError('分塊上傳檔案用途與目標端點不符', 400, 'UPLOAD_PURPOSE_MISMATCH');
    }

    const stat = await fsp.stat(session.filePath).catch(() => null);
    if (!stat || !stat.isFile() || stat.size <= 0) {
      await destroyUploadSession(uploadId);
      throw createHttpError('找不到重組後的暫存檔案', 404, 'UPLOAD_NOT_FOUND');
    }
    if (stat.size > maxFileBytes) {
      await destroyUploadSession(uploadId);
      throw createHttpError(
        `單檔大小超過 ${formatBytesAsMbLabel(maxFileBytes)} 上限`,
        413,
        'FILE_TOO_LARGE'
      );
    }

    session.claimed = true;
    claimedUploads.add(uploadId);

    let cleaned = false;
    const cleanup = async () => {
      if (cleaned) return;
      cleaned = true;
      await destroyUploadSession(uploadId);
    };

    return {
      uploadId,
      path: session.filePath,
      originalname: session.filename,
      mimetype: session.mimeType,
      size: stat.size,
      cleanup,
    };
  });
}

/**
 * Create a single-file multer middleware backed by diskStorage inside local-admin/.state/tmp-uploads/
 * (zero 250 MB memoryStorage retention) with automatic tracking for guaranteed cleanup.
 */
export function createSingleDiskUploadMiddleware({
  fieldName = 'file',
  maxFileBytes = MAX_UPLOAD_FILE_BYTES,
} = {}) {
  const storage = multer.diskStorage({
    destination(req, _file, cb) {
      try {
        fsSync.mkdirSync(STATE_TMP_UPLOADS_DIR, { recursive: true, mode: 0o700 });
        cb(null, STATE_TMP_UPLOADS_DIR);
      } catch (err) {
        cb(err);
      }
    },
    filename(req, file, cb) {
      const decoded = decodeUploadFilename(file.originalname || '');
      const rawExt = path.extname(decoded).toLowerCase();
      const safeExt = /^\.[a-z0-9]{1,12}$/.test(rawExt) ? rawExt : '.part';
      const generatedName = `single-${Date.now()}-${crypto.randomBytes(8).toString('hex')}${safeExt}`;
      const fullTmpPath = path.join(STATE_TMP_UPLOADS_DIR, generatedName);
      if (!req._trackedTmpUploadPaths) {
        req._trackedTmpUploadPaths = new Set();
      }
      req._trackedTmpUploadPaths.add(fullTmpPath);
      cb(null, generatedName);
    },
  });

  const uploader = multer({
    storage,
    limits: {
      fileSize: maxFileBytes,
      files: 1,
    },
  }).single(fieldName);

  return (req, res, next) => {
    if (!req._trackedTmpUploadPaths) {
      req._trackedTmpUploadPaths = new Set();
    }

    let routeEntered = false;
    const unlinkTrackedIfBeforeRoute = () => {
      if (!routeEntered && !res.writableEnded) {
        cleanupRequestTempFiles(req).catch(() => {});
      }
    };
    res.once('close', unlinkTrackedIfBeforeRoute);

    uploader(req, res, (err) => {
      res.off('close', unlinkTrackedIfBeforeRoute);
      if (err) {
        if (err instanceof multer.MulterError && err.code === 'LIMIT_FILE_SIZE') {
          err.maxFileBytes = maxFileBytes;
        }
        Promise.all([
          cleanupRequestTempFiles(req),
          drainRemainingRequestStreamBounded(req),
        ])
          .catch(() => {})
          .finally(() => next(err));
        return;
      }
      if (req.file?.path) {
        req._trackedTmpUploadPaths.add(req.file.path);
      }
      routeEntered = true;
      next();
    });
  };
}

/**
 * Clean up all temporary disk files or claimed chunked upload directories associated with an HTTP request.
 * Safe to invoke multiple times (`finally` + `res.once('close')`).
 */
export async function cleanupRequestTempFiles(req) {
  const tasks = [];
  if (req?._trackedTmpUploadPaths instanceof Set) {
    for (const p of Array.from(req._trackedTmpUploadPaths)) {
      req._trackedTmpUploadPaths.delete(p);
      tasks.push(fsp.unlink(p).catch(() => {}));
    }
  }
  if (typeof req?._claimedUploadCleanup === 'function') {
    const fn = req._claimedUploadCleanup;
    req._claimedUploadCleanup = null;
    tasks.push(Promise.resolve().then(fn).catch(() => {}));
  }
  if (tasks.length > 0) {
    await Promise.all(tasks);
  }
}

/**
 * Resolve the uploaded file for an endpoint from either a single-shot disk `req.file`
 * or a completed chunked `req.body.uploadId`, validating single-shot uploads with the same
 * `validateUploadedFileOnDisk` pipeline and registering cleanup on `req`.
 */
export async function resolveRequestUploadedFile(
  req,
  { purpose = 'document', maxFileBytes = MAX_UPLOAD_FILE_BYTES } = {}
) {
  if (req.file?.path) {
    await validateUploadedFileOnDisk({
      filePath: req.file.path,
      originalname: req.file.originalname,
      mimetype: req.file.mimetype,
      purpose,
      maxFileBytes,
    });
    return {
      path: req.file.path,
      originalname: req.file.originalname,
      mimetype: req.file.mimetype,
      size: req.file.size,
    };
  }

  const rawUploadId =
    typeof req.body?.uploadId === 'string' ? req.body.uploadId.trim() : '';
  if (rawUploadId) {
    const claimed = await claimCompletedUpload(rawUploadId, {
      expectedPurpose: purpose,
      maxFileBytes,
    });
    req._claimedUploadCleanup = claimed.cleanup;
    return {
      path: claimed.path,
      originalname: claimed.originalname,
      mimetype: claimed.mimetype,
      size: claimed.size,
      uploadId: claimed.uploadId,
    };
  }

  return null;
}
