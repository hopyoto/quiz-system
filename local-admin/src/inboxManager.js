import fsp from 'node:fs/promises';
import path from 'node:path';
import {
  MAX_UPLOAD_FILE_BYTES,
  STATE_INBOX_DIR,
} from './config.js';
import { createHttpError } from './questionStore.js';
import { ensureStateDirectories } from './stateStore.js';
import {
  ALLOWED_DOCUMENT_EXTENSIONS,
  stripControlChars,
} from './textExtractor.js';

/**
 * Strictly validate an inbox filename and verify it resolves to a top-level regular file
 * (never a symlink, subdirectory, or traversal target) strictly inside local-admin/.state/inbox/.
 * @param {unknown} rawFilename
 */
export async function resolveSafeInboxFile(rawFilename) {
  if (typeof rawFilename !== 'string') {
    throw createHttpError('請提供有效的收件匣檔案名稱', 400, 'INVALID_INBOX_FILENAME');
  }

  const trimmed = rawFilename.trim();
  if (
    !trimmed ||
    trimmed !== stripControlChars(trimmed) ||
    trimmed.includes('\u0000') ||
    trimmed.includes('/') ||
    trimmed.includes('\\') ||
    trimmed.includes('..') ||
    trimmed.startsWith('.') ||
    path.basename(trimmed) !== trimmed
  ) {
    throw createHttpError(
      '無效或不安全的收件匣檔案名稱（禁止路徑分隔符號、相對路徑或隱藏檔）',
      400,
      'INVALID_INBOX_FILENAME'
    );
  }

  const ext = path.extname(trimmed).toLowerCase();
  if (!ext || !ALLOWED_DOCUMENT_EXTENSIONS.has(ext)) {
    const allowedList = Array.from(ALLOWED_DOCUMENT_EXTENSIONS).join('、');
    throw createHttpError(
      `收件匣檔案格式「${ext || '無'}」不受支援，僅允許匯入 ${allowedList}`,
      400,
      'UNSUPPORTED_EXTENSION'
    );
  }

  await ensureStateDirectories();
  const rootDir = path.resolve(STATE_INBOX_DIR);
  const candidatePath = path.resolve(rootDir, trimmed);
  if (
    !candidatePath.startsWith(`${rootDir}${path.sep}`) ||
    path.dirname(candidatePath) !== rootDir
  ) {
    throw createHttpError('拒絕不安全的收件匣檔案路徑', 400, 'INVALID_INBOX_FILENAME');
  }

  let lstat;
  try {
    lstat = await fsp.lstat(candidatePath);
  } catch (err) {
    if (err && err.code === 'ENOENT') {
      throw createHttpError(`收件匣中找不到檔案：「${trimmed}」`, 404, 'INBOX_FILE_NOT_FOUND');
    }
    throw createHttpError('無法讀取收件匣檔案狀態', 500);
  }

  if (lstat.isSymbolicLink()) {
    throw createHttpError(
      '安全防護：禁止從收件匣匯入符號連結（symlink）檔案',
      403,
      'INBOX_SYMLINK_FORBIDDEN'
    );
  }

  if (!lstat.isFile()) {
    throw createHttpError('收件匣匯入目標必須為一般檔案（不可為子目錄）', 400, 'INBOX_NOT_A_FILE');
  }

  const [realInboxDir, realFilePath] = await Promise.all([
    fsp.realpath(rootDir),
    fsp.realpath(candidatePath),
  ]);

  if (
    !realFilePath.startsWith(`${realInboxDir}${path.sep}`) ||
    path.dirname(realFilePath) !== realInboxDir
  ) {
    throw createHttpError(
      '安全防護：檔案真實路徑超出本機收件匣範圍',
      403,
      'INBOX_PATH_OUTSIDE_ROOT'
    );
  }

  return {
    filePath: realFilePath,
    filename: trimmed,
    ext,
    size: lstat.size,
    modifiedAt: lstat.mtime.toISOString(),
  };
}

/**
 * List top-level regular files with allowed document extensions inside local-admin/.state/inbox/.
 * Silently ignores subdirectories, symlinks, dotfiles, and unsupported extensions.
 */
export async function listInboxFiles({ maxFileBytes = MAX_UPLOAD_FILE_BYTES } = {}) {
  await ensureStateDirectories();
  const realInboxDir = await fsp.realpath(STATE_INBOX_DIR);
  const entries = await fsp.readdir(STATE_INBOX_DIR, { withFileTypes: true });
  const files = [];

  for (const dirent of entries) {
    const name = dirent.name;
    if (!name || name.startsWith('.') || name.endsWith('.tmp')) {
      continue;
    }

    const ext = path.extname(name).toLowerCase();
    if (!ext || !ALLOWED_DOCUMENT_EXTENSIONS.has(ext)) {
      continue;
    }

    const fullPath = path.join(STATE_INBOX_DIR, name);
    let lstat;
    try {
      lstat = await fsp.lstat(fullPath);
    } catch {
      continue;
    }

    // Strictly skip symlinks and subdirectories
    if (lstat.isSymbolicLink() || !lstat.isFile()) {
      continue;
    }

    try {
      const realFilePath = await fsp.realpath(fullPath);
      if (
        !realFilePath.startsWith(`${realInboxDir}${path.sep}`) ||
        path.dirname(realFilePath) !== realInboxDir
      ) {
        continue;
      }
    } catch {
      continue;
    }

    files.push({
      filename: name,
      ext,
      size: lstat.size,
      modifiedAt: lstat.mtime.toISOString(),
      exceedsUploadLimit: lstat.size > maxFileBytes,
    });
  }

  files.sort((a, b) => b.modifiedAt.localeCompare(a.modifiedAt));
  return files;
}

/**
 * Safely delete an inbox file after successful import when keepOriginal === false.
 * Re-validates symlink & realpath bounds immediately before unlinking.
 * @param {string} filename
 */
export async function removeInboxFileIfSafe(filename) {
  const safe = await resolveSafeInboxFile(filename);
  await fsp.unlink(safe.filePath);
  return true;
}
