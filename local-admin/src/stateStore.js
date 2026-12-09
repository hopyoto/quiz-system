import crypto from 'node:crypto';
import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import {
  JOBS_FILE_PATH,
  MATERIALS_FILE_PATH,
  REVIEW_QUEUE_FILE_PATH,
  SCHEDULER_FILE_PATH,
  STATE_DIR_PATH,
  STATE_INBOX_DIR,
  STATE_TMP_UPLOADS_DIR,
  STATE_UPLOADS_DIR,
} from './config.js';
import { createHttpError } from './questionStore.js';

const fileQueues = new Map();

function enqueueFileMutation(filePath, fn) {
  const prev = fileQueues.get(filePath) || Promise.resolve();
  const next = prev.then(fn, fn);
  fileQueues.set(
    filePath,
    next.catch(() => {})
  );
  return next;
}

/**
 * Atomically write JSON data with fsync and guaranteed temp-file cleanup in finally.
 * @param {string} filePath
 * @param {unknown} data
 */
export async function writeJsonAtomic(filePath, data) {
  const dir = path.dirname(filePath);
  await fs.mkdir(dir, { recursive: true });

  const tmpPath = path.join(
    dir,
    `.${path.basename(filePath)}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`
  );
  const serialized = `${JSON.stringify(data, null, 2)}\n`;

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
}

/**
 * Read a JSON state file, returning a deep-cloned default if missing or unreadable.
 * @template T
 * @param {string} filePath
 * @param {() => T} defaultFactory
 * @returns {Promise<T>}
 */
export async function readJsonState(filePath, defaultFactory) {
  try {
    const raw = await fs.readFile(filePath, 'utf8');
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === 'object') {
      return parsed;
    }
  } catch (err) {
    if (err && err.code !== 'ENOENT') {
      console.warn(`[local-admin] 讀取狀態檔失敗（${path.basename(filePath)}），將使用預設值：${err.message}`);
    }
  }
  return defaultFactory();
}

export function createDefaultMaterialsState() {
  return {
    version: 1,
    updatedAt: new Date().toISOString(),
    materials: [],
  };
}

export function createDefaultJobsState() {
  return {
    version: 1,
    updatedAt: new Date().toISOString(),
    jobs: [],
  };
}

export function createDefaultReviewQueueState() {
  return {
    version: 1,
    updatedAt: new Date().toISOString(),
    items: [],
  };
}

export function createDefaultSchedulerState() {
  return {
    version: 1,
    updatedAt: new Date().toISOString(),
    enabled: false,
    intervalHours: 2,
    maxBatchesPerTick: 1,
    minQuotaPercent: 15,
    quietHoursEnabled: false,
    quietStartHour: 1,
    quietEndHour: 7,
    activeMaterialId: '',
    lastTickAt: null,
    nextTickAt: null,
    backoffUntil: null,
    consecutiveErrors: 0,
    lastError: null,
    lastSkipReason: null,
  };
}

export async function ensureStateDirectories() {
  await fs.mkdir(STATE_DIR_PATH, { recursive: true });
  await fs.mkdir(STATE_UPLOADS_DIR, { recursive: true });
  await fs.mkdir(STATE_TMP_UPLOADS_DIR, { recursive: true, mode: 0o700 });
  await fs.mkdir(STATE_INBOX_DIR, { recursive: true });
}

export async function readMaterialsState() {
  const data = await readJsonState(MATERIALS_FILE_PATH, createDefaultMaterialsState);
  return {
    ...createDefaultMaterialsState(),
    ...data,
    materials: Array.isArray(data.materials) ? data.materials : [],
  };
}

export function mutateMaterialsState(mutator) {
  return enqueueFileMutation(MATERIALS_FILE_PATH, async () => {
    const current = await readMaterialsState();
    const result = await mutator(current);
    const nextState = {
      version: 1,
      updatedAt: new Date().toISOString(),
      materials: Array.isArray(current.materials) ? current.materials : [],
    };
    await writeJsonAtomic(MATERIALS_FILE_PATH, nextState);
    return result !== undefined ? result : nextState;
  });
}

export async function readJobsState() {
  const data = await readJsonState(JOBS_FILE_PATH, createDefaultJobsState);
  return {
    ...createDefaultJobsState(),
    ...data,
    jobs: Array.isArray(data.jobs) ? data.jobs : [],
  };
}

export function mutateJobsState(mutator) {
  return enqueueFileMutation(JOBS_FILE_PATH, async () => {
    const current = await readJobsState();
    const result = await mutator(current);
    const trimmedJobs = (Array.isArray(current.jobs) ? current.jobs : []).slice(0, 120);
    const nextState = {
      version: 1,
      updatedAt: new Date().toISOString(),
      jobs: trimmedJobs,
    };
    await writeJsonAtomic(JOBS_FILE_PATH, nextState);
    return result !== undefined ? result : nextState;
  });
}

export async function readReviewQueueState() {
  const data = await readJsonState(REVIEW_QUEUE_FILE_PATH, createDefaultReviewQueueState);
  return {
    ...createDefaultReviewQueueState(),
    ...data,
    items: Array.isArray(data.items) ? data.items : [],
  };
}

export function mutateReviewQueueState(mutator) {
  return enqueueFileMutation(REVIEW_QUEUE_FILE_PATH, async () => {
    const current = await readReviewQueueState();
    const result = await mutator(current);
    const nextState = {
      version: 1,
      updatedAt: new Date().toISOString(),
      items: Array.isArray(current.items) ? current.items : [],
    };
    await writeJsonAtomic(REVIEW_QUEUE_FILE_PATH, nextState);
    return result !== undefined ? result : nextState;
  });
}

export async function readSchedulerState() {
  const data = await readJsonState(SCHEDULER_FILE_PATH, createDefaultSchedulerState);
  return {
    ...createDefaultSchedulerState(),
    ...data,
  };
}

export function mutateSchedulerState(mutator) {
  return enqueueFileMutation(SCHEDULER_FILE_PATH, async () => {
    const current = await readSchedulerState();
    const updated = (await mutator(current)) || current;
    const nextState = {
      ...createDefaultSchedulerState(),
      ...updated,
      version: 1,
      updatedAt: new Date().toISOString(),
    };
    await writeJsonAtomic(SCHEDULER_FILE_PATH, nextState);
    return nextState;
  });
}

export function generateStateId(prefix = 'item') {
  const now = new Date();
  const stamp = [
    now.getUTCFullYear(),
    String(now.getUTCMonth() + 1).padStart(2, '0'),
    String(now.getUTCDate()).padStart(2, '0'),
  ].join('');
  return `${prefix}-${stamp}-${crypto.randomBytes(4).toString('hex')}`;
}

/**
 * Safely resolve a stored upload filename strictly inside STATE_UPLOADS_DIR.
 * @param {string} storedFilename
 */
export function resolveStoredUploadPath(storedFilename) {
  const safeBase = path.basename(String(storedFilename ?? '').trim());
  if (!safeBase || safeBase !== storedFilename || safeBase.includes('..')) {
    throw createHttpError('無效的教材檔案名稱', 400);
  }
  const resolved = path.resolve(STATE_UPLOADS_DIR, safeBase);
  const rootPrefix = `${path.resolve(STATE_UPLOADS_DIR)}${path.sep}`;
  if (!resolved.startsWith(rootPrefix)) {
    throw createHttpError('無效的教材檔案路徑', 400);
  }
  return resolved;
}

/**
 * Atomically persist an uploaded raw material (from a disk path or Buffer) into local-admin/.state/uploads/.
 * Uses pure disk streams (createReadStream -> createWriteStream) when source is a file path
 * so up to 1 GB presentations never need to be loaded into Node RAM.
 * @param {string} materialId
 * @param {string} extWithDot
 * @param {Buffer | string} sourceBufferOrPath
 */
export async function saveUploadedMaterialFile(materialId, extWithDot, sourceBufferOrPath) {
  await ensureStateDirectories();
  const cleanExt = String(extWithDot || '.txt')
    .toLowerCase()
    .replace(/[^a-z0-9.]/g, '');
  const safeExt = cleanExt.startsWith('.') ? cleanExt : `.${cleanExt || 'txt'}`;
  const storedFilename = `${materialId}${safeExt}`;
  const targetPath = resolveStoredUploadPath(storedFilename);
  const tmpPath = path.join(
    STATE_UPLOADS_DIR,
    `.${storedFilename}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`
  );

  let renamed = false;
  try {
    if (typeof sourceBufferOrPath === 'string' && sourceBufferOrPath.trim()) {
      await pipeline(
        fsSync.createReadStream(sourceBufferOrPath),
        fsSync.createWriteStream(tmpPath, { flags: 'w', mode: 0o600 })
      );
      const fh = await fs.open(tmpPath, 'r+');
      try {
        await fh.chmod(0o600);
        await fh.sync();
      } finally {
        await fh.close();
      }
    } else if (Buffer.isBuffer(sourceBufferOrPath)) {
      const fh = await fs.open(tmpPath, 'w', 0o600);
      try {
        await fh.writeFile(sourceBufferOrPath);
        await fh.sync();
      } finally {
        await fh.close();
      }
    } else {
      throw createHttpError('無效的教材檔案來源內容', 400);
    }
    await fs.rename(tmpPath, targetPath);
    renamed = true;
  } finally {
    if (!renamed) {
      await fs.unlink(tmpPath).catch(() => {});
    }
  }

  return storedFilename;
}

export async function readUploadedMaterialFile(storedFilename) {
  const fullPath = resolveStoredUploadPath(storedFilename);
  return fs.readFile(fullPath);
}

export async function deleteUploadedMaterialFile(storedFilename) {
  if (!storedFilename) return;
  try {
    const fullPath = resolveStoredUploadPath(storedFilename);
    await fs.unlink(fullPath).catch(() => {});
  } catch {
    // Ignore invalid or already removed files.
  }
}
