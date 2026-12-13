import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { unzipSync } from 'fflate';
import {
  CHUNK_MAX_UTF8_BYTES,
  CHUNK_TARGET_CHARS,
  formatBytesAsMbLabel,
  GS_RENDER_DPI,
  GS_RENDER_TIMEOUT_MS,
  MAX_DIRECT_CHARS,
  MAX_PPTX_ARCHIVE_TOTAL_BYTES,
  MAX_PPTX_COMPRESSION_RATIO,
  MAX_PPTX_ENTRIES,
  MAX_PPTX_SINGLE_XML_BYTES,
  MAX_PPTX_UNCOMPRESSED_BYTES,
  MAX_UPLOAD_FILE_BYTES,
  MAX_VISION_IMAGE_BYTES,
  MAX_VISION_IMAGES_PER_BATCH,
  MIN_EMBEDDED_IMAGE_BYTES,
  PPTX_ENTRY_RATIO_CHECK_MIN_BYTES,
  PPTX_ZIP_BOMB_RATIO_CHECK_MIN_BYTES,
  REPEATED_IMAGE_SLIDE_RATIO,
  SOFFICE_CONVERT_TIMEOUT_MS,
  VALID_PPTX_VISION_MODES,
  ZIP_TOOL_TIMEOUT_MS,
} from './config.js';
import { createHttpError } from './questionStore.js';

let cachedToolsStatus = null;
const activeExtractorProcesses = new Set();

function resolveSignalAbortReason(signal) {
  const raw = signal?.reason;
  if (typeof raw === 'string' && raw.trim()) {
    return raw.trim();
  }
  if (raw && typeof raw === 'object' && typeof raw.abortReason === 'string') {
    return raw.abortReason;
  }
  return null;
}

function createExtractorAbortError(signal, stageLabel = '教材處理') {
  const reason = resolveSignalAbortReason(signal);
  let message = `${stageLabel}子行程收到中止訊號並已終止`;
  if (reason === 'manual_cancel') {
    message = '已手動取消執行';
  } else if (reason === 'server_shutdown') {
    message = '服務重新啟動或關閉，任務已中斷';
  }
  const abortErr = createHttpError(message, 499);
  abortErr.name = 'AbortError';
  abortErr.isAborted = true;
  abortErr.abortReason = reason;
  return abortErr;
}

/**
 * Remove NUL bytes and non-whitespace control characters that break CLI spawning or text parsing.
 * Preserves \t, \n, and \r.
 * @param {unknown} input
 */
export function stripControlChars(input = '') {
  return String(input ?? '').replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/g, '');
}

/**
 * Restore UTF-8 filenames that multer parsed as Latin-1.
 * @param {string} rawName
 */
export function decodeUploadFilename(rawName = '') {
  if (!rawName) return '';
  const safeRaw = stripControlChars(rawName);
  try {
    const decoded = Buffer.from(safeRaw, 'latin1').toString('utf8');
    // Only keep decoded version when original had non-ASCII bytes and decoded is valid UTF-8.
    if (/[^\x00-\x7f]/.test(safeRaw) && !decoded.includes('\uFFFD')) {
      return stripControlChars(decoded);
    }
  } catch {
    // Fall back to original filename.
  }
  return safeRaw;
}

function isExecutableFile(targetPath) {
  try {
    const stat = fs.statSync(targetPath);
    if (!stat.isFile()) return false;
    fs.accessSync(targetPath, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function findBinaryInPath(names) {
  const pathEnv = process.env.PATH || '';
  const dirs = pathEnv
    .split(path.delimiter)
    .map((d) => d.trim())
    .filter(Boolean);
  dirs.push('/usr/local/bin', '/usr/bin', '/bin');

  const seen = new Set();
  for (const name of names) {
    for (const dir of dirs) {
      const candidate = path.join(dir, name);
      if (seen.has(candidate)) continue;
      seen.add(candidate);
      if (isExecutableFile(candidate)) {
        return candidate;
      }
    }
  }
  return null;
}

function probeBinaryVersion(binPath, args) {
  return new Promise((resolve) => {
    let stdout = '';
    let stderr = '';
    let settled = false;
    const child = spawn(binPath, args, {
      cwd: os.tmpdir(),
      shell: false,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      child.kill('SIGKILL');
      resolve(null);
    }, 4000);

    child.stdout.on('data', (c) => (stdout += c));
    child.stderr.on('data', (c) => (stderr += c));
    child.on('error', () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(null);
    });
    child.on('close', (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (code === 0) {
        const line =
          `${stdout}\n${stderr}`
            .split(/\r?\n/)
            .map((l) => l.trim())
            .find(Boolean) || 'available';
        resolve(line);
      } else {
        resolve(null);
      }
    });
  });
}

/**
 * Detect local conversion tools (soffice for .ppt -> .pdf, gs for PDF -> PNG vision rendering).
 * Never throws; caches result until refresh=true.
 * @param {{ refresh?: boolean }} options
 */
export async function detectConversionTools({ refresh = false } = {}) {
  if (cachedToolsStatus && !refresh) {
    return cachedToolsStatus;
  }

  const sofficePath = findBinaryInPath(['soffice', 'libreoffice']);
  const gsPath = findBinaryInPath(['gs']);
  const zipinfoPath = findBinaryInPath(['zipinfo']);
  const unzipPath = findBinaryInPath(['unzip']);
  const zipPath = findBinaryInPath(['zip']);

  const [sofficeVersion, gsVersion] = await Promise.all([
    sofficePath ? probeBinaryVersion(sofficePath, ['--version']) : Promise.resolve(null),
    gsPath ? probeBinaryVersion(gsPath, ['--version']) : Promise.resolve(null),
  ]);

  cachedToolsStatus = {
    soffice: {
      available: Boolean(sofficePath && sofficeVersion),
      path: sofficePath,
      version: sofficeVersion,
    },
    gs: {
      available: Boolean(gsPath && gsVersion),
      path: gsPath,
      version: gsVersion,
    },
    zipinfo: {
      available: Boolean(zipinfoPath),
      path: zipinfoPath,
    },
    unzip: {
      available: Boolean(unzipPath),
      path: unzipPath,
    },
    zip: {
      available: Boolean(zipPath),
      path: zipPath,
    },
    checkedAt: new Date().toISOString(),
  };

  return cachedToolsStatus;
}

/**
 * Validate image magic bytes strictly against PNG, JPEG, and WEBP.
 * @param {Buffer | Uint8Array} buf
 * @returns {{ ext: 'png' | 'jpg' | 'webp', mime: string } | null}
 */
export function detectAllowedImageFormat(buf) {
  if (!buf || buf.length < 12) return null;
  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (
    buf[0] === 0x89 &&
    buf[1] === 0x50 &&
    buf[2] === 0x4e &&
    buf[3] === 0x47 &&
    buf[4] === 0x0d &&
    buf[5] === 0x0a &&
    buf[6] === 0x1a &&
    buf[7] === 0x0a
  ) {
    return { ext: 'png', mime: 'image/png' };
  }
  // JPEG: FF D8 FF
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    return { ext: 'jpg', mime: 'image/jpeg' };
  }
  // WEBP: RIFF....WEBP
  if (
    buf[0] === 0x52 &&
    buf[1] === 0x49 &&
    buf[2] === 0x46 &&
    buf[3] === 0x46 &&
    buf[8] === 0x57 &&
    buf[9] === 0x45 &&
    buf[10] === 0x42 &&
    buf[11] === 0x50
  ) {
    return { ext: 'webp', mime: 'image/webp' };
  }
  return null;
}

function decodeXmlEntities(raw = '') {
  return String(raw)
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#x([0-9a-fA-F]+);/g, (_m, hex) => {
      const code = Number.parseInt(hex, 16);
      return Number.isFinite(code) ? String.fromCodePoint(code) : '';
    })
    .replace(/&#(\d+);/g, (_m, dec) => {
      const code = Number.parseInt(dec, 10);
      return Number.isFinite(code) ? String.fromCodePoint(code) : '';
    })
    .replace(/&amp;/g, '&');
}

function extractDrawingMlText(xmlString = '') {
  const paragraphs = [];
  const pMatches = xmlString.match(/<a:p\b[^>]*>[\s\S]*?<\/a:p>/g) || [];

  for (const pBlock of pMatches) {
    const tokens = [];
    const textOrBreakRegex = /<a:t\b[^>]*>([\s\S]*?)<\/a:t>|<a:br\b[^>]*\/?>|<a:tab\b[^>]*\/?>/g;
    let match;
    while ((match = textOrBreakRegex.exec(pBlock)) !== null) {
      if (match[1] !== undefined) {
        tokens.push(decodeXmlEntities(match[1]));
      } else if (match[0].startsWith('<a:br')) {
        tokens.push('\n');
      } else {
        tokens.push(' ');
      }
    }
    const line = tokens
      .join('')
      .replace(/[ \t]+\n/g, '\n')
      .trim();
    if (line) {
      paragraphs.push(line);
    }
  }

  return stripControlChars(paragraphs.join('\n')).trim();
}

function parseRelationshipTargets(relsXml = '') {
  const relations = [];
  const relTagRegex = /<Relationship\b([^>]+)\/?>/gi;
  let match;
  while ((match = relTagRegex.exec(relsXml)) !== null) {
    const attrs = match[1];
    const typeMatch = attrs.match(/\bType="([^"]+)"/i);
    const targetMatch = attrs.match(/\bTarget="([^"]+)"/i);
    if (!targetMatch) continue;
    relations.push({
      type: typeMatch ? typeMatch[1] : '',
      target: targetMatch[1],
    });
  }
  return relations;
}

function resolvePptxRelPath(sourceXmlPath, target) {
  const cleanedTarget = String(target || '').replace(/\\/g, '/').trim();
  if (!cleanedTarget || cleanedTarget.startsWith('http://') || cleanedTarget.startsWith('https://')) {
    return null;
  }
  const normalized = cleanedTarget.startsWith('/')
    ? path.posix.normalize(cleanedTarget.slice(1))
    : path.posix.normalize(path.posix.join(path.posix.dirname(sourceXmlPath), cleanedTarget));
  if (normalized.startsWith('..') || normalized.includes('\u0000')) {
    return null;
  }
  return normalized;
}

export const SKIPPED_PPTX_MEDIA_EXTENSIONS = new Set([
  '.mp4',
  '.mov',
  '.avi',
  '.wmv',
  '.mkv',
  '.webm',
  '.m4v',
  '.mpg',
  '.mpeg',
  '.3gp',
  '.flv',
  '.ogv',
  '.ts',
  '.mts',
  '.vob',
  '.asf',
  '.wav',
  '.mp3',
  '.m4a',
  '.aac',
  '.ogg',
  '.oga',
  '.flac',
  '.wma',
  '.aif',
  '.aiff',
  '.mid',
  '.midi',
  '.opus',
  '.amr',
]);

function isSafeZipEntryPath(name = '') {
  const str = String(name);
  if (
    !str ||
    str.includes('\u0000') ||
    str.startsWith('/') ||
    str.startsWith('\\') ||
    /^[a-zA-Z]:/.test(str)
  ) {
    return false;
  }
  const normalized = str.replace(/\\/g, '/');
  if (normalized.split('/').includes('..')) {
    return false;
  }
  return true;
}

function isSkippedPptxAudioVideoMedia(entryName = '') {
  if (!/^ppt\/media\/[^/]+$/i.test(entryName)) return false;
  const ext = path.posix.extname(entryName).toLowerCase();
  return SKIPPED_PPTX_MEDIA_EXTENSIONS.has(ext);
}

function isCorePptxXmlOrRels(entryName = '') {
  return (
    /^ppt\/presentation\.xml$/i.test(entryName) ||
    /^ppt\/_rels\/presentation\.xml\.rels$/i.test(entryName) ||
    /^ppt\/slides\/slide\d+\.xml$/i.test(entryName) ||
    /^ppt\/slides\/_rels\/slide\d+\.xml\.rels$/i.test(entryName) ||
    /^ppt\/notesSlides\/notesSlide\d+\.xml$/i.test(entryName)
  );
}

function escapeInfoZipEntryArg(entryName = '') {
  return String(entryName).replace(/([\\*?[\]])/g, '\\$1');
}

const ZIPINFO_ENTRY_LINE_REGEX =
  /^([\-dlbcps?]\S{6,9})\s+\d+\.\d+\s+\S+\s+(\d+)\s+(\S+)\s+(\d+)\s+\S+\s+\d{8}\.\d{6}\s+(.+)$/;

const ZIPINFO_KNOWN_META_LINE_PATTERNS = [
  /^Archive:\s+/i,
  /^Zip file size:\s*\d+\s+bytes,\s*number of entries:\s*\d+/i,
  /^\d+\s+files?,\s*\d+\s+bytes\s+uncompressed,\s*\d+\s+bytes\s+compressed:\s*[-+]?\d+(?:\.\d+)?%$/i,
  /^\d+\s+entries?,\s*\d+\s+bytes\s+uncompressed,\s*\d+\s+bytes\s+compressed:\s*[-+]?\d+(?:\.\d+)?%$/i,
];

function isKnownZipinfoMetaLine(rawLine) {
  const trimmed = String(rawLine ?? '').trim();
  if (!trimmed) return true;
  return ZIPINFO_KNOWN_META_LINE_PATTERNS.some((re) => re.test(trimmed));
}

async function verifyExtractedDirectoryTree(extractDir, maxTotalBytes = MAX_PPTX_ARCHIVE_TOTAL_BYTES) {
  const realRoot = await fsp.realpath(extractDir);
  let totalBytes = 0;

  const walk = async (currentDir) => {
    const names = await fsp.readdir(currentDir);
    for (const name of names) {
      const fullPath = path.join(currentDir, name);
      const lstat = await fsp.lstat(fullPath);

      if (lstat.isSymbolicLink()) {
        throw createHttpError(
          `PPTX 解壓後偵測到不安全的符號連結項目：「${stripControlChars(name).slice(0, 80)}」`,
          400,
          'UNSAFE_ZIP_PATH'
        );
      }

      if (!lstat.isFile() && !lstat.isDirectory()) {
        throw createHttpError(
          `PPTX 解壓後偵測到非一般檔案或目錄項目：「${stripControlChars(name).slice(0, 80)}」`,
          400,
          'UNSAFE_ZIP_PATH'
        );
      }

      const realEntry = await fsp.realpath(fullPath);
      if (realEntry !== realRoot && !realEntry.startsWith(`${realRoot}${path.sep}`)) {
        throw createHttpError(
          `PPTX 解壓項目超出安全暫存目錄：「${stripControlChars(name).slice(0, 80)}」`,
          400,
          'UNSAFE_ZIP_PATH'
        );
      }

      if (lstat.isDirectory()) {
        await walk(fullPath);
      } else {
        totalBytes += lstat.size;
        if (totalBytes > maxTotalBytes) {
          throw createHttpError(
            `PPTX 解壓／內容超過安全限制：實際解壓總容量超過 ${formatBytesAsMbLabel(maxTotalBytes)} 安全上限`,
            413,
            'CONTENT_SAFETY_LIMIT_EXCEEDED'
          );
        }
      }
    }
  };

  await walk(extractDir);
  return { totalBytes };
}

function runTrackedToolProcess(
  binPath,
  args,
  {
    cwd = os.tmpdir(),
    signal = null,
    timeoutMs = ZIP_TOOL_TIMEOUT_MS,
    maxStdoutBytes = 16 * 1024 * 1024,
    stageLabel = 'ZIP 串流處理',
  } = {}
) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(createExtractorAbortError(signal, stageLabel));
      return;
    }

    let stdout = '';
    let stdoutBytes = 0;
    let stderr = '';
    let settled = false;
    let terminationCause = null; // 'abort' | 'timeout' | 'overflow'
    let forceKillTimer = null;
    let postKillSettleTimer = null;

    const child = spawn(binPath, args, {
      cwd,
      shell: false,
      detached: process.platform !== 'win32',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    trackExtractorChild(child);

    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');

    const cleanupTimers = () => {
      clearTimeout(timer);
      if (forceKillTimer) clearTimeout(forceKillTimer);
      if (postKillSettleTimer) clearTimeout(postKillSettleTimer);
      if (signal) signal.removeEventListener('abort', onAbort);
    };

    const buildTimeoutError = () => {
      const timeoutSec = Math.max(1, Math.round(timeoutMs / 1000));
      const err = createHttpError(
        `教材解析逾時：${stageLabel}逾時（超過 ${timeoutSec} 秒）`,
        504
      );
      err.isTimeout = true;
      err.timeoutStage = 'extract';
      return err;
    };

    const stopChildGroupAndAwaitClose = (cause) => {
      if (settled || terminationCause) return;
      terminationCause = cause;
      clearTimeout(timer);
      forceKillTimer = terminateChildProcessGroup(child, 1500);
      postKillSettleTimer = setTimeout(() => {
        if (settled) return;
        settled = true;
        cleanupTimers();
        if (terminationCause === 'timeout') {
          reject(buildTimeoutError());
        } else if (terminationCause === 'overflow') {
          reject(
            createHttpError(
              `PPTX 解壓／內容超過安全限制：${stageLabel}輸出超過安全上限`,
              413,
              'CONTENT_SAFETY_LIMIT_EXCEEDED'
            )
          );
        } else {
          reject(createExtractorAbortError(signal, stageLabel));
        }
      }, 2200);
      postKillSettleTimer.unref?.();
    };

    const onAbort = () => stopChildGroupAndAwaitClose('abort');
    if (signal) {
      signal.addEventListener('abort', onAbort, { once: true });
    }

    const timer = setTimeout(() => {
      stopChildGroupAndAwaitClose('timeout');
    }, timeoutMs);

    child.stdout.on('data', (chunk) => {
      if (terminationCause) return;
      stdoutBytes += Buffer.byteLength(chunk, 'utf8');
      if (stdoutBytes > maxStdoutBytes) {
        stopChildGroupAndAwaitClose('overflow');
        return;
      }
      stdout += chunk;
    });

    child.stderr.on('data', (chunk) => {
      if (stderr.length < 16384) stderr += chunk;
    });

    child.on('error', (err) => {
      if (settled) return;
      settled = true;
      cleanupTimers();
      if (terminationCause === 'abort' || signal?.aborted) {
        reject(createExtractorAbortError(signal, stageLabel));
        return;
      }
      reject(createHttpError(`執行 ${stageLabel} 工具失敗：${err.message}`, 500));
    });

    child.on('close', (code) => {
      if (settled) return;
      settled = true;
      cleanupTimers();
      if (terminationCause === 'timeout') {
        reject(buildTimeoutError());
        return;
      }
      if (terminationCause === 'overflow') {
        reject(
          createHttpError(
            `PPTX 解壓／內容超過安全限制：${stageLabel}輸出超過安全上限`,
            413,
            'CONTENT_SAFETY_LIMIT_EXCEEDED'
          )
        );
        return;
      }
      if (terminationCause === 'abort' || signal?.aborted) {
        reject(createExtractorAbortError(signal, stageLabel));
        return;
      }
      resolve({ code: code ?? 1, stdout, stderr });
    });
  });
}

function assemblePptxDocumentFromUnzipped(
  unzipped,
  filename,
  {
    shouldUnzipEmbeddedMedia = true,
    fullSlideMode = false,
    validateOnly = false,
    skippedMediaCount = 0,
    skippedMediaBytes = 0,
    skippedMediaEntries = [],
    skippedOversizedImagesCount = 0,
    archiveNonMediaBytes = 0,
  } = {}
) {
  const allSlideMap = new Map();
  for (const name of Object.keys(unzipped)) {
    const m = name.match(/^ppt\/slides\/slide(\d+)\.xml$/i);
    if (m) {
      allSlideMap.set(name, { name, fileSlideNum: Number(m[1]) });
    }
  }

  if (allSlideMap.size === 0) {
    throw createHttpError('PPTX 中找不到任何投影片（ppt/slides/slide*.xml）', 400);
  }

  if (validateOnly) {
    return {
      text: '',
      format: 'pptx',
      pageCount: allSlideMap.size,
      filename,
      pages: [],
      totalImages: 0,
      hasImages: false,
      filteredRepeatedImagesCount: 0,
      skippedMediaCount,
      skippedMediaBytes,
      skippedMediaEntries,
      skippedOversizedImagesCount,
      archiveNonMediaBytes,
    };
  }

  // Respect presentation.xml <p:sldIdLst> display order when present so Slide N matches LibreOffice PDF page N.
  const orderedSlideFiles = [];
  const seenSlidePaths = new Set();
  if (unzipped['ppt/presentation.xml'] && unzipped['ppt/_rels/presentation.xml.rels']) {
    const presXml = Buffer.from(unzipped['ppt/presentation.xml']).toString('utf8');
    const presRelsXml = Buffer.from(unzipped['ppt/_rels/presentation.xml.rels']).toString('utf8');
    const relIdToTarget = new Map();
    const relTagRegex = /<Relationship\b([^>]*?)\/?>/gi;
    let rm;
    while ((rm = relTagRegex.exec(presRelsXml)) !== null) {
      const attrs = rm[1];
      const idMatch = attrs.match(/\bId\s*=\s*["']([^"']+)["']/i);
      const targetMatch = attrs.match(/\bTarget\s*=\s*["']([^"']+)["']/i);
      if (idMatch && targetMatch) {
        relIdToTarget.set(idMatch[1], targetMatch[1]);
      }
    }
    const sldIdRegex = /<(?:[a-zA-Z0-9_]+:)?sldId\b[^>]*?\br:id\s*=\s*["']([^"']+)["'][^>]*?\/?>/gi;
    let sm;
    while ((sm = sldIdRegex.exec(presXml)) !== null) {
      const relTarget = relIdToTarget.get(sm[1]);
      if (!relTarget) continue;
      const resolved = resolvePptxRelPath('ppt/presentation.xml', relTarget);
      if (resolved && allSlideMap.has(resolved) && !seenSlidePaths.has(resolved)) {
        seenSlidePaths.add(resolved);
        orderedSlideFiles.push(allSlideMap.get(resolved));
      }
    }
  }

  const remainingSlides = Array.from(allSlideMap.values())
    .filter((item) => !seenSlidePaths.has(item.name))
    .sort((a, b) => a.fileSlideNum - b.fileSlideNum);
  orderedSlideFiles.push(...remainingSlides);

  const rawPages = [];
  const hashSlideMap = new Map(); // sha256 -> Set<slideNum>
  let oversizedImageCount = skippedOversizedImagesCount;

  for (let idx = 0; idx < orderedSlideFiles.length; idx += 1) {
    const { name: slidePath, fileSlideNum } = orderedSlideFiles[idx];
    const displaySlideNum = idx + 1;
    const slideXml = Buffer.from(unzipped[slidePath]).toString('utf8');
    const slideText = extractDrawingMlText(slideXml);

    const relsPath = `ppt/slides/_rels/slide${fileSlideNum}.xml.rels`;
    const relsXml = unzipped[relsPath] ? Buffer.from(unzipped[relsPath]).toString('utf8') : '';
    const rels = relsXml ? parseRelationshipTargets(relsXml) : [];

    // Locate speaker notes via relationships first, then fallback to notesSlideN.xml.
    let notesPath = null;
    for (const rel of rels) {
      if (rel.type.toLowerCase().includes('notesslide') || /notesSlide\d+\.xml$/i.test(rel.target)) {
        const resolved = resolvePptxRelPath(slidePath, rel.target);
        if (resolved && unzipped[resolved]) {
          notesPath = resolved;
          break;
        }
      }
    }
    if (!notesPath) {
      const fallbackNotes = `ppt/notesSlides/notesSlide${fileSlideNum}.xml`;
      if (unzipped[fallbackNotes]) {
        notesPath = fallbackNotes;
      }
    }

    const notesText = notesPath
      ? extractDrawingMlText(Buffer.from(unzipped[notesPath]).toString('utf8'))
      : '';

    const candidateImages = [];
    if (shouldUnzipEmbeddedMedia) {
      const seenMediaOnSlide = new Set();
      for (const rel of rels) {
        if (!rel.type.toLowerCase().includes('/image') && !/\/media\//i.test(rel.target)) {
          continue;
        }
        const mediaPath = resolvePptxRelPath(slidePath, rel.target);
        if (!mediaPath || !unzipped[mediaPath] || seenMediaOnSlide.has(mediaPath)) {
          continue;
        }
        seenMediaOnSlide.add(mediaPath);

        const mediaBuf = Buffer.from(unzipped[mediaPath]);
        if (mediaBuf.byteLength < MIN_EMBEDDED_IMAGE_BYTES) {
          continue; // Skip tiny decorative icons < 3 KB
        }
        if (mediaBuf.byteLength > MAX_VISION_IMAGE_BYTES) {
          oversizedImageCount += 1;
          continue; // Cap per-image byte size to keep vision token usage bounded
        }
        const imgFormat = detectAllowedImageFormat(mediaBuf);
        if (!imgFormat) {
          continue; // Only allow PNG / JPEG / WEBP
        }

        const sha256 = crypto.createHash('sha256').update(mediaBuf).digest('hex');
        if (!hashSlideMap.has(sha256)) {
          hashSlideMap.set(sha256, new Set());
        }
        hashSlideMap.get(sha256).add(displaySlideNum);

        candidateImages.push({
          sha256,
          ext: imgFormat.ext,
          mime: imgFormat.mime,
          buffer: mediaBuf,
          byteLength: mediaBuf.byteLength,
        });
      }
    }

    rawPages.push({
      pageNumber: displaySlideNum,
      marker: `Slide ${displaySlideNum}`,
      slideText,
      notesText,
      candidateImages,
    });
  }

  // Filter out repeated logos/watermarks appearing on > 50% of slides (when deck has >= 3 slides).
  const repeatedHashes = new Set();
  if (rawPages.length >= 3) {
    for (const [hash, slideSet] of hashSlideMap.entries()) {
      if (slideSet.size / rawPages.length > REPEATED_IMAGE_SLIDE_RATIO) {
        repeatedHashes.add(hash);
      }
    }
  }

  const pages = [];
  const textSections = [];
  let totalImages = 0;

  for (const page of rawPages) {
    const filteredImages = fullSlideMode
      ? []
      : page.candidateImages
          .filter((img) => !repeatedHashes.has(img.sha256))
          .map((img, idx) => ({
            filename: `slide-${String(page.pageNumber).padStart(2, '0')}-img-${idx + 1}.${img.ext}`,
            mime: img.mime,
            buffer: img.buffer,
            byteLength: img.byteLength,
          }));

    totalImages += fullSlideMode ? 1 : filteredImages.length;

    const lines = [`--- [Slide ${page.pageNumber}] ---`];
    if (page.slideText) {
      lines.push(page.slideText);
    }
    if (page.notesText) {
      lines.push(`[Speaker Notes]\n${page.notesText}`);
    }
    if (fullSlideMode) {
      const renderedName = `page-${String(page.pageNumber).padStart(3, '0')}.png`;
      lines.push(
        `[Full-Slide Visual Render on Slide ${page.pageNumber}: ${renderedName}（含投影片完整排版、箭頭、框線與表格標註）]`
      );
    } else if (filteredImages.length > 0) {
      lines.push(
        `[Attached Images on Slide ${page.pageNumber}: ${filteredImages
          .map((img) => img.filename)
          .join(', ')}]`
      );
    }
    if (!fullSlideMode && !page.slideText && !page.notesText && filteredImages.length === 0) {
      continue;
    }

    const formattedPageText = stripControlChars(lines.join('\n')).trim();
    textSections.push(formattedPageText);
    pages.push({
      pageNumber: page.pageNumber,
      marker: `Slide ${page.pageNumber}`,
      text: formattedPageText,
      rawTextLength: page.slideText.length + page.notesText.length,
      images: filteredImages,
      needsVisionRender: Boolean(fullSlideMode),
    });
  }

  const combinedText = textSections.join('\n\n').trim();
  if (!combinedText && totalImages === 0) {
    throw createHttpError('PPTX 中無法萃取出任何文字或有效圖片內容。', 400);
  }

  return {
    text: combinedText,
    format: 'pptx',
    pageCount: rawPages.length,
    filename,
    pages,
    totalImages,
    hasImages: totalImages > 0,
    filteredRepeatedImagesCount: repeatedHashes.size,
    skippedMediaCount,
    skippedMediaBytes,
    skippedMediaEntries,
    skippedOversizedImagesCount: oversizedImageCount,
    archiveNonMediaBytes,
  };
}

/**
 * Inspect and selectively extract a .pptx directly from disk via native `zipinfo` + `unzip`
 * (shell: false, process-group tracked, zero whole-file fs.readFile Buffer in Node RAM).
 * Skips audio/video media files completely while enforcing all Zip Bomb & path-traversal rules.
 * Falls back to `extractPptxFromBuffer` only when native `zipinfo`/`unzip` are unavailable on the host
 * and the file is small enough to safely inspect in memory.
 * @param {string} diskPath
 * @param {string} filename
 * @param {{ enableVision?: boolean, fullSlideMode?: boolean, validateOnly?: boolean, signal?: AbortSignal | null }} options
 */
export async function extractPptxFromDisk(
  diskPath,
  filename = 'slides.pptx',
  { enableVision = true, fullSlideMode = false, validateOnly = false, signal = null } = {}
) {
  const resolvedPath = path.resolve(diskPath);
  const headerSlice = await readFileHeaderSlice(resolvedPath, 4);
  if (headerSlice.length < 4 || headerSlice[0] !== 0x50 || headerSlice[1] !== 0x4b) {
    throw createHttpError(
      '無效的 PPTX 檔案格式（缺少 ZIP/OOXML 檔頭標記）',
      400,
      'INVALID_FILE_MAGIC'
    );
  }

  const tools = await detectConversionTools();
  if (!tools.zipinfo?.available || !tools.unzip?.available) {
    const stat = await fsp.stat(resolvedPath);
    if (stat.size > 250 * 1024 * 1024) {
      throw createHttpError(
        '本機未安裝 unzip / zipinfo 工具，無法對超過 250 MB 的大型 .pptx 執行串流解壓，請先安裝系統套件 unzip。',
        400
      );
    }
    const fallbackBuf = await fsp.readFile(resolvedPath);
    return extractPptxFromBuffer(fallbackBuf, filename, {
      enableVision,
      fullSlideMode,
      validateOnly,
    });
  }

  const listResult = await runTrackedToolProcess(
    tools.zipinfo.path,
    ['-l', '-T', resolvedPath],
    {
      signal,
      timeoutMs: ZIP_TOOL_TIMEOUT_MS,
      stageLabel: 'PPTX 目錄檢查（zipinfo）',
    }
  );

  // Info-ZIP exit codes: 0 = ok, 1 = non-fatal warning (e.g. extra bytes at beginning)
  if (listResult.code !== 0 && listResult.code !== 1) {
    throw createHttpError(
      `PPTX 解壓失敗（檔案可能已損毀或受密碼保護）：${(listResult.stderr || listResult.stdout).trim().slice(0, 180)}`,
      400,
      'CORRUPT_ARCHIVE'
    );
  }

  const shouldUnzipEmbeddedMedia = Boolean(enableVision && !fullSlideMode && !validateOnly);
  const checkEmbeddedMediaBudget = Boolean((enableVision && !fullSlideMode) || validateOnly);

  let entryCount = 0;
  let archiveCompressedBytes = 0;
  let archiveDeclaredBytes = 0;
  let extractedCompressedBytes = 0;
  let extractedDeclaredBytes = 0;
  let skippedMediaCount = 0;
  let skippedMediaBytes = 0;
  let skippedOversizedImagesCount = 0;
  const skippedMediaEntries = [];
  const slideEntries = [];
  const wantedCoreEntries = [];
  const wantedMediaEntries = [];

  for (const rawLine of listResult.stdout.split(/\r?\n/)) {
    const match = rawLine.match(ZIPINFO_ENTRY_LINE_REGEX);
    if (!match) {
      if (isKnownZipinfoMetaLine(rawLine)) {
        continue;
      }
      throw createHttpError(
        `PPTX 目錄結構異常（zipinfo 含有無法辨識的項目行）：${stripControlChars(rawLine.trim()).slice(0, 120)}`,
        400,
        'CORRUPT_ARCHIVE'
      );
    }

    const mode = match[1];
    const uncompressedSize = Number(match[2]);
    const flags = match[3];
    const compressedSize = Number(match[4]);
    const rawName = match[5];

    entryCount += 1;
    if (entryCount > MAX_PPTX_ENTRIES) {
      throw createHttpError(
        `PPTX 解壓／內容超過安全限制：內部項目數超過安全上限（>${MAX_PPTX_ENTRIES} 筆，疑似 Zip Bomb）`,
        413,
        'CONTENT_SAFETY_LIMIT_EXCEEDED'
      );
    }

    if (mode.startsWith('l') || !isSafeZipEntryPath(rawName)) {
      throw createHttpError(
        `PPTX 含有不安全的路徑或符號連結項目：「${stripControlChars(rawName).slice(0, 80)}」`,
        400,
        'UNSAFE_ZIP_PATH'
      );
    }

    if (/^[BT]/.test(flags)) {
      throw createHttpError(
        'PPTX 含有受密碼保護或加密的內部項目，無法解析。',
        400,
        'CORRUPT_ARCHIVE'
      );
    }

    const entryName = rawName.replace(/\\/g, '/');
    if (mode.startsWith('d') || entryName.endsWith('/')) {
      continue;
    }

    if (/\.(?:xml|rels)$/i.test(entryName) && uncompressedSize > MAX_PPTX_SINGLE_XML_BYTES) {
      throw createHttpError(
        `PPTX 解壓／內容超過安全限制：單一 XML 結構檔超過 ${formatBytesAsMbLabel(MAX_PPTX_SINGLE_XML_BYTES)} 安全上限（疑似 XML Zip Bomb）`,
        413,
        'CONTENT_SAFETY_LIMIT_EXCEEDED'
      );
    }

    if (uncompressedSize >= PPTX_ENTRY_RATIO_CHECK_MIN_BYTES) {
      const entryRatio = uncompressedSize / Math.max(1, compressedSize);
      if (entryRatio > MAX_PPTX_COMPRESSION_RATIO) {
        throw createHttpError(
          `PPTX 解壓／內容超過安全限制：偵測到異常高壓縮比項目（${Math.round(entryRatio)}x > ${MAX_PPTX_COMPRESSION_RATIO}x，疑似 Zip Bomb）`,
          413,
          'CONTENT_SAFETY_LIMIT_EXCEEDED'
        );
      }
    }

    archiveCompressedBytes += compressedSize;
    archiveDeclaredBytes += uncompressedSize;
    if (archiveDeclaredBytes > PPTX_ZIP_BOMB_RATIO_CHECK_MIN_BYTES) {
      const archiveRatio = archiveDeclaredBytes / Math.max(1, archiveCompressedBytes);
      if (archiveRatio > MAX_PPTX_COMPRESSION_RATIO) {
        throw createHttpError(
          `PPTX 解壓／內容超過安全限制：壓縮檔整體膨脹倍率過高（${Math.round(archiveRatio)}x > ${MAX_PPTX_COMPRESSION_RATIO}x，疑似 Zip Bomb）`,
          413,
          'CONTENT_SAFETY_LIMIT_EXCEEDED'
        );
      }
    }

    const isMediaEntry = /^ppt\/media\/[^/]+$/i.test(entryName);
    if (isMediaEntry && isSkippedPptxAudioVideoMedia(entryName)) {
      skippedMediaCount += 1;
      skippedMediaBytes += uncompressedSize;
      skippedMediaEntries.push(entryName);
      continue;
    }

    const isCore = isCorePptxXmlOrRels(entryName);
    if (/^ppt\/slides\/slide\d+\.xml$/i.test(entryName)) {
      slideEntries.push(entryName);
    }

    if (isMediaEntry && uncompressedSize > MAX_VISION_IMAGE_BYTES) {
      skippedOversizedImagesCount += 1;
      continue;
    }

    const countsTowardExtractBudget =
      isCore ||
      (checkEmbeddedMediaBudget && isMediaEntry && uncompressedSize >= MIN_EMBEDDED_IMAGE_BYTES);

    if (countsTowardExtractBudget) {
      extractedCompressedBytes += compressedSize;
      extractedDeclaredBytes += uncompressedSize;
      if (extractedDeclaredBytes > MAX_PPTX_UNCOMPRESSED_BYTES) {
        throw createHttpError(
          `PPTX 解壓／內容超過安全限制：投影片與圖片解壓容量超過 ${formatBytesAsMbLabel(MAX_PPTX_UNCOMPRESSED_BYTES)} 安全上限，請壓縮圖片或拆檔後再試`,
          413,
          'CONTENT_SAFETY_LIMIT_EXCEEDED'
        );
      }
      if (extractedDeclaredBytes > PPTX_ZIP_BOMB_RATIO_CHECK_MIN_BYTES) {
        const extractedRatio = extractedDeclaredBytes / Math.max(1, extractedCompressedBytes);
        if (extractedRatio > MAX_PPTX_COMPRESSION_RATIO) {
          throw createHttpError(
            `PPTX 解壓／內容超過安全限制：解壓內容壓縮比異常（${Math.round(extractedRatio)}x > ${MAX_PPTX_COMPRESSION_RATIO}x，疑似 Zip Bomb）`,
            413,
            'CONTENT_SAFETY_LIMIT_EXCEEDED'
          );
        }
      }
    }

    if (isCore) {
      wantedCoreEntries.push(entryName);
    } else if (
      shouldUnzipEmbeddedMedia &&
      isMediaEntry &&
      uncompressedSize >= MIN_EMBEDDED_IMAGE_BYTES &&
      uncompressedSize <= MAX_VISION_IMAGE_BYTES
    ) {
      wantedMediaEntries.push(entryName);
    }
  }

  const archiveNonMediaBytes = Math.max(0, archiveDeclaredBytes - skippedMediaBytes);
  if (fullSlideMode && archiveNonMediaBytes > MAX_PPTX_ARCHIVE_TOTAL_BYTES) {
    throw createHttpError(
      `PPTX 解壓／內容超過安全限制：整頁渲染模式下簡報非影音內容總解壓容量超過 ${formatBytesAsMbLabel(MAX_PPTX_ARCHIVE_TOTAL_BYTES)} 安全上限`,
      413,
      'CONTENT_SAFETY_LIMIT_EXCEEDED'
    );
  }

  if (slideEntries.length === 0) {
    throw createHttpError('PPTX 中找不到任何投影片（ppt/slides/slide*.xml）', 400);
  }

  const entriesToExtract = validateOnly
    ? [slideEntries[0]]
    : [...wantedCoreEntries, ...wantedMediaEntries];

  const workDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'quiz-pptx-stream-'));
  const unzipped = Object.create(null);

  try {
    const BATCH_SIZE = 150;
    for (let i = 0; i < entriesToExtract.length; i += BATCH_SIZE) {
      const batch = entriesToExtract.slice(i, i + BATCH_SIZE);
      const escapedArgs = batch.map((name) => escapeInfoZipEntryArg(name));
      const res = await runTrackedToolProcess(
        tools.unzip.path,
        ['-qq', '-o', resolvedPath, ...escapedArgs, '-d', workDir],
        {
          cwd: workDir,
          signal,
          timeoutMs: ZIP_TOOL_TIMEOUT_MS,
          stageLabel: 'PPTX 選擇性解壓（unzip）',
        }
      );
      if (res.code !== 0 && res.code !== 1) {
        throw createHttpError(
          `PPTX 解壓失敗（檔案可能已損毀或受密碼保護）：${(res.stderr || res.stdout).trim().slice(0, 180)}`,
          400,
          'CORRUPT_ARCHIVE'
        );
      }
    }

    const realWorkDir = await fsp.realpath(workDir);
    let actualUnzippedBytes = 0;

    for (const entryName of entriesToExtract) {
      const targetPath = path.resolve(workDir, entryName);
      if (!targetPath.startsWith(`${path.resolve(workDir)}${path.sep}`)) {
        throw createHttpError(`PPTX 含有不安全的解壓路徑：「${entryName}」`, 400, 'UNSAFE_ZIP_PATH');
      }
      let lstat;
      try {
        lstat = await fsp.lstat(targetPath);
      } catch {
        continue;
      }
      if (lstat.isSymbolicLink() || !lstat.isFile()) {
        throw createHttpError(`PPTX 含有不安全的符號連結或非檔案項目：「${entryName}」`, 400, 'UNSAFE_ZIP_PATH');
      }
      const realTarget = await fsp.realpath(targetPath);
      if (!realTarget.startsWith(`${realWorkDir}${path.sep}`)) {
        throw createHttpError(`PPTX 解壓目標超出安全暫存目錄：「${entryName}」`, 400, 'UNSAFE_ZIP_PATH');
      }

      if (/\.(?:xml|rels)$/i.test(entryName) && lstat.size > MAX_PPTX_SINGLE_XML_BYTES) {
        throw createHttpError(
          `PPTX 解壓／內容超過安全限制：單一 XML 實際解壓大小超過 ${formatBytesAsMbLabel(MAX_PPTX_SINGLE_XML_BYTES)} 安全上限`,
          413,
          'CONTENT_SAFETY_LIMIT_EXCEEDED'
        );
      }
      actualUnzippedBytes += lstat.size;
      if (actualUnzippedBytes > MAX_PPTX_UNCOMPRESSED_BYTES) {
        throw createHttpError(
          `PPTX 解壓／內容超過安全限制：實際解壓大小超過 ${formatBytesAsMbLabel(MAX_PPTX_UNCOMPRESSED_BYTES)} 安全上限`,
          413,
          'CONTENT_SAFETY_LIMIT_EXCEEDED'
        );
      }

      if (!validateOnly) {
        unzipped[entryName] = await fsp.readFile(realTarget);
      }
    }
  } finally {
    await fsp.rm(workDir, { recursive: true, force: true }).catch(() => {});
  }

  if (validateOnly) {
    return {
      text: '',
      format: 'pptx',
      pageCount: slideEntries.length,
      filename,
      pages: [],
      totalImages: 0,
      hasImages: false,
      filteredRepeatedImagesCount: 0,
      skippedMediaCount,
      skippedMediaBytes,
      skippedMediaEntries,
      skippedOversizedImagesCount,
      archiveNonMediaBytes,
    };
  }

  return assemblePptxDocumentFromUnzipped(unzipped, filename, {
    shouldUnzipEmbeddedMedia,
    fullSlideMode,
    validateOnly: false,
    skippedMediaCount,
    skippedMediaBytes,
    skippedMediaEntries,
    skippedOversizedImagesCount,
    archiveNonMediaBytes,
  });
}

/**
 * Strip embedded audio/video media files from a .pptx on disk into a lightweight temporary .pptx
 * (using native `unzip -x` + `zip -0 -r`) before passing to LibreOffice headless `full_slide` conversion.
 * Never loads the original media bytes into Node RAM or writes them to disk.
 * Caller MUST invoke the returned `cleanup()` in a `finally` block.
 */
async function createMediaStrippedPptxForSoffice(
  diskPath,
  skippedMediaEntries = [],
  { signal = null } = {}
) {
  const tools = await detectConversionTools();
  if (!tools.unzip?.available || !tools.zip?.available || skippedMediaEntries.length === 0) {
    return null;
  }

  const workDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'quiz-pptx-strip-'));
  const extractDir = path.join(workDir, 'extracted');
  const strippedPptxPath = path.join(workDir, 'stripped.pptx');
  await fsp.mkdir(extractDir, { recursive: true, mode: 0o700 });

  const cleanup = async () => {
    await fsp.rm(workDir, { recursive: true, force: true }).catch(() => {});
  };

  try {
    const excludeArgs = skippedMediaEntries.map((name) => escapeInfoZipEntryArg(name));
    const unzipRes = await runTrackedToolProcess(
      tools.unzip.path,
      ['-qq', '-o', path.resolve(diskPath), '-d', extractDir, '-x', ...excludeArgs],
      {
        cwd: workDir,
        signal,
        timeoutMs: ZIP_TOOL_TIMEOUT_MS,
        stageLabel: 'PPTX 剝離影音媒體（unzip）',
      }
    );
    if (unzipRes.code !== 0 && unzipRes.code !== 1) {
      await cleanup();
      return null;
    }

    // Secondary defense-in-depth scan: strictly reject any symlink, non-regular entry,
    // realpath escape outside extractDir, or actual uncompressed size > MAX_PPTX_ARCHIVE_TOTAL_BYTES.
    await verifyExtractedDirectoryTree(extractDir, MAX_PPTX_ARCHIVE_TOTAL_BYTES);

    const zipRes = await runTrackedToolProcess(
      tools.zip.path,
      ['-qq', '-0', '-r', strippedPptxPath, '.'],
      {
        cwd: extractDir,
        signal,
        timeoutMs: ZIP_TOOL_TIMEOUT_MS,
        stageLabel: 'PPTX 建立無影音暫存檔（zip）',
      }
    );
    if (zipRes.code !== 0) {
      await cleanup();
      return null;
    }

    await fsp.rm(extractDir, { recursive: true, force: true }).catch(() => {});
    return { strippedPptxPath, cleanup };
  } catch (err) {
    await cleanup();
    if (
      err?.isAborted ||
      err?.isTimeout ||
      err?.errorCode === 'UNSAFE_ZIP_PATH' ||
      err?.errorCode === 'CONTENT_SAFETY_LIMIT_EXCEEDED' ||
      err?.errorCode === 'CORRUPT_ARCHIVE'
    ) {
      throw err;
    }
    return null;
  }
}

/**
 * Extract structured slide text, speaker notes, and deduplicated valid images from a .pptx buffer.
 * Enforces Zip Bomb limits (entry count, path safety, single-XML cap, compression ratio limit,
 * and 500 MB extracted payload cap) while skipping large embedded audio/video files in `embedded` mode.
 * @param {Buffer | Uint8Array} buffer
 * @param {string} filename
 * @param {{ enableVision?: boolean, fullSlideMode?: boolean, validateOnly?: boolean }} options
 */
export function extractPptxFromBuffer(
  buffer,
  filename = 'slides.pptx',
  { enableVision = true, fullSlideMode = false, validateOnly = false } = {}
) {
  if (!buffer || buffer.length < 4 || buffer[0] !== 0x50 || buffer[1] !== 0x4b) {
    throw createHttpError(
      '無效的 PPTX 檔案格式（缺少 ZIP/OOXML 檔頭標記）',
      400,
      'INVALID_FILE_MAGIC'
    );
  }

  let entryCount = 0;
  let archiveCompressedBytes = 0;
  let archiveDeclaredBytes = 0;
  let extractedCompressedBytes = 0;
  let extractedDeclaredBytes = 0;
  let skippedMediaCount = 0;
  let skippedMediaBytes = 0;
  let unzipped;
  const shouldUnzipEmbeddedMedia = Boolean(enableVision && !fullSlideMode && !validateOnly);
  const checkEmbeddedMediaBudget = Boolean((enableVision && !fullSlideMode) || validateOnly);

  const zipView =
    buffer instanceof Uint8Array
      ? new Uint8Array(buffer.buffer, buffer.byteOffset, buffer.byteLength)
      : new Uint8Array(buffer);

  try {
    unzipped = unzipSync(zipView, {
      filter(file) {
        entryCount += 1;
        if (entryCount > MAX_PPTX_ENTRIES) {
          throw createHttpError(
            `PPTX 解壓／內容超過安全限制：內部項目數超過安全上限（>${MAX_PPTX_ENTRIES} 筆，疑似 Zip Bomb）`,
            413,
            'CONTENT_SAFETY_LIMIT_EXCEEDED'
          );
        }
        if (!isSafeZipEntryPath(file.name)) {
          throw createHttpError(
            `PPTX 含有不安全的路徑項目：「${stripControlChars(file.name).slice(0, 80)}」`,
            400,
            'UNSAFE_ZIP_PATH'
          );
        }

        const entryName = file.name.replace(/\\/g, '/');
        const compressedSize =
          Number.isFinite(file.size) && file.size >= 0 ? file.size : 0;
        const uncompressedSize =
          Number.isFinite(file.originalSize) && file.originalSize >= 0 ? file.originalSize : 0;

        if (/\.(?:xml|rels)$/i.test(entryName) && uncompressedSize > MAX_PPTX_SINGLE_XML_BYTES) {
          throw createHttpError(
            `PPTX 解壓／內容超過安全限制：單一 XML 結構檔超過 ${formatBytesAsMbLabel(MAX_PPTX_SINGLE_XML_BYTES)} 安全上限（疑似 XML Zip Bomb）`,
            413,
            'CONTENT_SAFETY_LIMIT_EXCEEDED'
          );
        }

        if (uncompressedSize >= PPTX_ENTRY_RATIO_CHECK_MIN_BYTES) {
          const entryRatio = uncompressedSize / Math.max(1, compressedSize);
          if (entryRatio > MAX_PPTX_COMPRESSION_RATIO) {
            throw createHttpError(
              `PPTX 解壓／內容超過安全限制：偵測到異常高壓縮比項目（${Math.round(entryRatio)}x > ${MAX_PPTX_COMPRESSION_RATIO}x，疑似 Zip Bomb）`,
              413,
              'CONTENT_SAFETY_LIMIT_EXCEEDED'
            );
          }
        }

        archiveCompressedBytes += compressedSize;
        archiveDeclaredBytes += uncompressedSize;
        if (archiveDeclaredBytes > PPTX_ZIP_BOMB_RATIO_CHECK_MIN_BYTES) {
          const archiveRatio = archiveDeclaredBytes / Math.max(1, archiveCompressedBytes);
          if (archiveRatio > MAX_PPTX_COMPRESSION_RATIO) {
            throw createHttpError(
              `PPTX 解壓／內容超過安全限制：壓縮檔整體膨脹倍率過高（${Math.round(archiveRatio)}x > ${MAX_PPTX_COMPRESSION_RATIO}x，疑似 Zip Bomb）`,
              413,
              'CONTENT_SAFETY_LIMIT_EXCEEDED'
            );
          }
        }
        if (fullSlideMode && archiveDeclaredBytes > MAX_PPTX_ARCHIVE_TOTAL_BYTES) {
          throw createHttpError(
            `PPTX 解壓／內容超過安全限制：整頁渲染模式下簡報總解壓容量超過 ${formatBytesAsMbLabel(MAX_PPTX_ARCHIVE_TOTAL_BYTES)} 安全上限`,
            413,
            'CONTENT_SAFETY_LIMIT_EXCEEDED'
          );
        }

        const isMediaEntry = /^ppt\/media\/[^/]+$/i.test(entryName);
        if (isMediaEntry && isSkippedPptxAudioVideoMedia(entryName)) {
          skippedMediaCount += 1;
          skippedMediaBytes += uncompressedSize;
          return false;
        }

        const isCoreXmlOrRels =
          /^ppt\/presentation\.xml$/i.test(entryName) ||
          /^ppt\/_rels\/presentation\.xml\.rels$/i.test(entryName) ||
          /^ppt\/slides\/slide\d+\.xml$/i.test(entryName) ||
          /^ppt\/slides\/_rels\/slide\d+\.xml\.rels$/i.test(entryName) ||
          /^ppt\/notesSlides\/notesSlide\d+\.xml$/i.test(entryName);

        const countsTowardExtractBudget =
          isCoreXmlOrRels || (checkEmbeddedMediaBudget && isMediaEntry);

        if (countsTowardExtractBudget) {
          extractedCompressedBytes += compressedSize;
          extractedDeclaredBytes += uncompressedSize;
          if (extractedDeclaredBytes > MAX_PPTX_UNCOMPRESSED_BYTES) {
            throw createHttpError(
              `PPTX 解壓／內容超過安全限制：投影片與圖片解壓容量超過 ${formatBytesAsMbLabel(MAX_PPTX_UNCOMPRESSED_BYTES)} 安全上限，請壓縮圖片或拆檔後再試`,
              413,
              'CONTENT_SAFETY_LIMIT_EXCEEDED'
            );
          }
          if (extractedDeclaredBytes > PPTX_ZIP_BOMB_RATIO_CHECK_MIN_BYTES) {
            const extractedRatio = extractedDeclaredBytes / Math.max(1, extractedCompressedBytes);
            if (extractedRatio > MAX_PPTX_COMPRESSION_RATIO) {
              throw createHttpError(
                `PPTX 解壓／內容超過安全限制：解壓內容壓縮比異常（${Math.round(extractedRatio)}x > ${MAX_PPTX_COMPRESSION_RATIO}x，疑似 Zip Bomb）`,
                413,
                'CONTENT_SAFETY_LIMIT_EXCEEDED'
              );
            }
          }
        }

        const wanted = isCoreXmlOrRels || (shouldUnzipEmbeddedMedia && isMediaEntry);
        return wanted;
      },
    });
  } catch (err) {
    if (err?.statusCode) throw err;
    throw createHttpError(
      `PPTX 解壓失敗（檔案可能已損毀或受密碼保護）：${err instanceof Error ? err.message : String(err)}`,
      400,
      'CORRUPT_ARCHIVE'
    );
  }

  let actualUnzippedBytes = 0;
  for (const [entryKey, data] of Object.entries(unzipped)) {
    if (/\.(?:xml|rels)$/i.test(entryKey) && data.byteLength > MAX_PPTX_SINGLE_XML_BYTES) {
      throw createHttpError(
        `PPTX 解壓／內容超過安全限制：單一 XML 實際解壓大小超過 ${formatBytesAsMbLabel(MAX_PPTX_SINGLE_XML_BYTES)} 安全上限`,
        413,
        'CONTENT_SAFETY_LIMIT_EXCEEDED'
      );
    }
    actualUnzippedBytes += data.byteLength;
    if (actualUnzippedBytes > MAX_PPTX_UNCOMPRESSED_BYTES) {
      throw createHttpError(
        `PPTX 解壓／內容超過安全限制：實際解壓大小超過 ${formatBytesAsMbLabel(MAX_PPTX_UNCOMPRESSED_BYTES)} 安全上限`,
        413,
        'CONTENT_SAFETY_LIMIT_EXCEEDED'
      );
    }
  }

  return assemblePptxDocumentFromUnzipped(unzipped, filename, {
    shouldUnzipEmbeddedMedia,
    fullSlideMode,
    validateOnly,
    skippedMediaCount,
    skippedMediaBytes,
    archiveNonMediaBytes: Math.max(0, archiveDeclaredBytes - skippedMediaBytes),
  });
}

function sendSignalToProcessGroup(child, sig) {
  if (!child || !child.pid) return;
  if (process.platform !== 'win32' && child.pid > 0) {
    try {
      process.kill(-child.pid, sig);
      return;
    } catch (err) {
      if (err && err.code === 'ESRCH') return;
    }
  }
  try {
    child.kill(sig);
  } catch {
    // Ignore ESRCH on already exited child.
  }
}

function terminateChildProcessGroup(child, forceAfterMs = 1500) {
  if (!child) return null;
  sendSignalToProcessGroup(child, 'SIGTERM');
  if (forceAfterMs > 0) {
    const killTimer = setTimeout(() => {
      sendSignalToProcessGroup(child, 'SIGKILL');
    }, forceAfterMs);
    killTimer.unref?.();
    return killTimer;
  }
  sendSignalToProcessGroup(child, 'SIGKILL');
  return null;
}

function trackExtractorChild(child) {
  activeExtractorProcesses.add(child);
  const untrack = () => {
    activeExtractorProcesses.delete(child);
  };
  child.once('error', untrack);
  child.once('close', untrack);
}

/**
 * Terminate all active soffice / gs child process groups on server shutdown.
 * @param {{ immediate?: boolean }} options
 */
export function terminateAllActiveExtractorProcesses({ immediate = false } = {}) {
  for (const child of activeExtractorProcesses) {
    terminateChildProcessGroup(child, immediate ? 0 : 1000);
  }
  activeExtractorProcesses.clear();
}

/**
 * Convert a .ppt or .pptx presentation (disk file path or Buffer) to a temporary PDF file on disk via
 * local LibreOffice (soffice) inside an isolated temp working directory (including an isolated
 * UserInstallation profile). Keeps the converted PDF on disk so Ghostscript can read it directly
 * without retaining large PDF buffers in Node RAM.
 * Caller MUST invoke the returned `cleanup()` in a `finally` block.
 * @param {Buffer | string} presSource
 * @param {{ ext?: '.ppt' | '.pptx', signal?: AbortSignal | null, timeoutMs?: number }} options
 * @returns {Promise<{ pdfPath: string, cleanup: () => Promise<void> }>}
 */
async function convertPresentationToPdfFile(
  presSource,
  { ext = '.ppt', signal = null, timeoutMs = SOFFICE_CONVERT_TIMEOUT_MS } = {}
) {
  const safeExt = ext === '.pptx' ? '.pptx' : '.ppt';
  const tools = await detectConversionTools();
  if (!tools.soffice.available || !tools.soffice.path) {
    throw createHttpError(
      safeExt === '.ppt'
        ? '偵測到舊版二進位 .ppt 檔案，但本機尚未安裝 LibreOffice（soffice）。請於本機將簡報另存為 .pptx 或 .pdf 後再上傳，或先安裝 libreoffice-impress。'
        : '本機尚未安裝 LibreOffice（soffice），無法執行 PPTX 整頁投影片渲染。',
      400
    );
  }

  const workDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'quiz-ppt-conv-'));
  let inPath = path.join(workDir, `input${safeExt}`);
  let outPdfPath = path.join(workDir, 'input.pdf');
  const profileDir = path.join(workDir, 'lo-profile');
  const profileUrl = `file://${profileDir}`;
  let cleaned = false;
  const cleanup = async () => {
    if (cleaned) return;
    cleaned = true;
    await fsp.rm(workDir, { recursive: true, force: true }).catch(() => {});
  };

  try {
    if (typeof presSource === 'string' && presSource.trim()) {
      const resolvedSrc = path.resolve(presSource);
      const srcExt = path.extname(resolvedSrc).toLowerCase();
      const baseName = path.parse(resolvedSrc).name;
      if (srcExt === safeExt && /^[a-zA-Z0-9._-]+$/.test(path.basename(resolvedSrc))) {
        inPath = resolvedSrc;
        outPdfPath = path.join(workDir, `${baseName}.pdf`);
      } else {
        await fsp.copyFile(resolvedSrc, inPath);
      }
    } else if (Buffer.isBuffer(presSource)) {
      await fsp.writeFile(inPath, presSource, { mode: 0o600 });
    } else {
      throw createHttpError('無效的簡報轉檔輸入來源', 400);
    }

    await new Promise((resolve, reject) => {
      if (signal?.aborted) {
        reject(createExtractorAbortError(signal, '簡報轉檔'));
        return;
      }

      let stderr = '';
      let settled = false;
      let terminationCause = null; // 'abort' | 'timeout'
      let forceKillTimer = null;
      let postKillSettleTimer = null;

      const child = spawn(
        tools.soffice.path,
        [
          `-env:UserInstallation=${profileUrl}`,
          '--headless',
          '--nodefault',
          '--nolockcheck',
          '--norestore',
          '--convert-to',
          'pdf',
          '--outdir',
          workDir,
          inPath,
        ],
        {
          cwd: workDir,
          shell: false,
          detached: process.platform !== 'win32',
          stdio: ['ignore', 'pipe', 'pipe'],
        }
      );
      trackExtractorChild(child);

      child.stderr.setEncoding('utf8');
      child.stderr.on('data', (c) => {
        if (stderr.length < 16384) stderr += c;
      });

      const timeoutSec = Math.max(1, Math.round(timeoutMs / 1000));
      const buildTimeoutError = () => {
        const label =
          timeoutMs >= 1000 ? `超過 ${timeoutSec} 秒` : `超過 ${timeoutMs} 毫秒`;
        const err = createHttpError(
          `教材解析／簡報轉檔逾時：使用 soffice 轉換 ${safeExt} 逾時（${label}）`,
          504
        );
        err.isTimeout = true;
        err.timeoutStage = 'extract';
        return err;
      };

      const cleanupTimers = () => {
        clearTimeout(timer);
        if (forceKillTimer) clearTimeout(forceKillTimer);
        if (postKillSettleTimer) clearTimeout(postKillSettleTimer);
        if (signal) signal.removeEventListener('abort', onAbort);
      };

      const stopChildGroupAndAwaitClose = (cause) => {
        if (settled || terminationCause) return;
        terminationCause = cause;
        clearTimeout(timer);
        forceKillTimer = terminateChildProcessGroup(child, 1500);
        postKillSettleTimer = setTimeout(() => {
          if (settled) return;
          settled = true;
          cleanupTimers();
          if (terminationCause === 'timeout') {
            reject(buildTimeoutError());
          } else {
            reject(createExtractorAbortError(signal, '簡報轉檔'));
          }
        }, 2200);
        postKillSettleTimer.unref?.();
      };

      const onAbort = () => {
        stopChildGroupAndAwaitClose('abort');
      };
      if (signal) {
        signal.addEventListener('abort', onAbort, { once: true });
      }

      const timer = setTimeout(() => {
        stopChildGroupAndAwaitClose('timeout');
      }, timeoutMs);

      child.on('error', (err) => {
        if (settled) return;
        settled = true;
        cleanupTimers();
        if (terminationCause === 'abort' || signal?.aborted) {
          reject(createExtractorAbortError(signal, '簡報轉檔'));
          return;
        }
        reject(createHttpError(`執行 soffice 轉換 ${safeExt} 失敗：${err.message}`, 500));
      });

      child.on('close', (code) => {
        if (settled) return;
        settled = true;
        cleanupTimers();
        if (terminationCause === 'timeout') {
          reject(buildTimeoutError());
          return;
        }
        if (terminationCause === 'abort' || signal?.aborted) {
          reject(createExtractorAbortError(signal, '簡報轉檔'));
          return;
        }
        if (code === 0) {
          resolve();
        } else {
          reject(
            createHttpError(
              `soffice 轉換 ${safeExt} 失敗（exit code ${code}）${stderr ? `：${stderr.trim().slice(0, 200)}` : ''}`,
              400
            )
          );
        }
      });
    });

    const outStat = await fsp.stat(outPdfPath).catch(() => null);
    if (!outStat || !outStat.isFile() || outStat.size <= 0) {
      throw createHttpError(`soffice 轉換 ${safeExt} 未產生有效的 PDF 輸出檔`, 400);
    }

    // Remove LibreOffice profile and copied input immediately; keep only the converted PDF until cleanup().
    await fsp.rm(profileDir, { recursive: true, force: true }).catch(() => {});
    if (inPath.startsWith(`${workDir}${path.sep}`)) {
      await fsp.unlink(inPath).catch(() => {});
    }

    return { pdfPath: outPdfPath, cleanup };
  } catch (err) {
    await cleanup();
    throw err;
  }
}

/**
 * Render selected 1-based slides of a .pptx (disk file path or Buffer) directly to full-slide PNG buffers
 * via LibreOffice + Ghostscript. Enforces Zip Bomb validation first and guarantees complete temp cleanup.
 * @param {Buffer | string} pptxSource
 * @param {number[]} slideNumbers
 * @param {{ maxImages?: number, signal?: AbortSignal | null }} options
 */
export async function renderPptxFullSlidesToPngBuffers(
  pptxSource,
  slideNumbers = [],
  { maxImages = MAX_VISION_IMAGES_PER_BATCH, signal = null } = {}
) {
  const isDisk = typeof pptxSource === 'string' && pptxSource.trim().length > 0;
  const parsed = isDisk
    ? await extractPptxFromDisk(pptxSource, 'slides.pptx', {
        enableVision: false,
        fullSlideMode: true,
        signal,
      })
    : extractPptxFromBuffer(pptxSource, 'slides.pptx', {
        enableVision: false,
        fullSlideMode: true,
      });
  const targetSlides =
    Array.isArray(slideNumbers) && slideNumbers.length > 0
      ? slideNumbers
      : parsed.pages.map((p) => p.pageNumber);

  let stripped = null;
  let converted = null;
  try {
    if (isDisk && Array.isArray(parsed.skippedMediaEntries) && parsed.skippedMediaEntries.length > 0) {
      stripped = await createMediaStrippedPptxForSoffice(pptxSource, parsed.skippedMediaEntries, {
        signal,
      });
    }
    converted = await convertPresentationToPdfFile(
      stripped ? stripped.strippedPptxPath : pptxSource,
      {
        ext: '.pptx',
        signal,
      }
    );
    return await renderPdfPagesToPngBuffers(converted.pdfPath, targetSlides, { maxImages, signal });
  } finally {
    if (converted?.cleanup) {
      await converted.cleanup();
    }
    if (stripped?.cleanup) {
      await stripped.cleanup();
    }
  }
}

/**
 * Render selected PDF page numbers (1-based) to PNG buffers using local Ghostscript (gs).
 * Caps output to maxImages to control multimodal token consumption, runs inside its own process group,
 * and cleans up both the process group (SIGTERM -> SIGKILL) and mkdtemp directory on abort or timeout.
 * @param {Buffer | string} pdfSource
 * @param {number[]} pageNumbers
 * @param {{ maxImages?: number, signal?: AbortSignal | null, timeoutMs?: number }} options
 * @returns {Promise<Array<{ filename: string, mime: string, buffer: Buffer, pageNumber: number }>>}
 */
export async function renderPdfPagesToPngBuffers(
  pdfSource,
  pageNumbers = [],
  {
    maxImages = MAX_VISION_IMAGES_PER_BATCH,
    signal = null,
    timeoutMs = GS_RENDER_TIMEOUT_MS,
  } = {}
) {
  if (signal?.aborted) {
    throw createExtractorAbortError(signal, '渲染圖片');
  }

  const uniquePages = Array.from(
    new Set(
      (Array.isArray(pageNumbers) ? pageNumbers : [])
        .map((n) => Math.floor(Number(n)))
        .filter((n) => Number.isFinite(n) && n >= 1)
    )
  ).slice(0, maxImages);

  if (uniquePages.length === 0) {
    return [];
  }

  const tools = await detectConversionTools();
  if (!tools.gs.available || !tools.gs.path) {
    return [];
  }

  const workDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'quiz-gs-render-'));
  let inPdfPath = path.join(workDir, 'source.pdf');
  const rendered = [];

  try {
    if (typeof pdfSource === 'string' && pdfSource.trim()) {
      inPdfPath = path.resolve(pdfSource);
    } else if (Buffer.isBuffer(pdfSource)) {
      await fsp.writeFile(inPdfPath, pdfSource);
    } else {
      return [];
    }

    const renderPageAtDpi = (pageNum, outPngPath, dpi) =>
      new Promise((resolve, reject) => {
        if (signal?.aborted) {
          reject(createExtractorAbortError(signal, '渲染圖片'));
          return;
        }

        let stderr = '';
        let settled = false;
        let terminationCause = null; // 'abort' | 'timeout'
        let forceKillTimer = null;
        let postKillSettleTimer = null;

        const child = spawn(
          tools.gs.path,
          [
            '-dSAFER',
            '-dBATCH',
            '-dNOPAUSE',
            '-sDEVICE=png16m',
            `-r${dpi}`,
            `-dFirstPage=${pageNum}`,
            `-dLastPage=${pageNum}`,
            `-sOutputFile=${outPngPath}`,
            '-f',
            inPdfPath,
          ],
          {
            cwd: workDir,
            shell: false,
            detached: process.platform !== 'win32',
            stdio: ['ignore', 'ignore', 'pipe'],
          }
        );
        trackExtractorChild(child);

        child.stderr.setEncoding('utf8');
        child.stderr.on('data', (c) => {
          if (stderr.length < 16384) stderr += c;
        });

        const timeoutSec = Math.max(1, Math.round(timeoutMs / 1000));
        const buildTimeoutError = () => {
          const label =
            timeoutMs >= 1000 ? `超過 ${timeoutSec} 秒` : `超過 ${timeoutMs} 毫秒`;
          const err = createHttpError(
            `渲染圖片逾時：Ghostscript 渲染第 ${pageNum} 頁逾時（${label}）`,
            504
          );
          err.isTimeout = true;
          err.timeoutStage = 'render_images';
          return err;
        };

        const cleanupTimers = () => {
          clearTimeout(timer);
          if (forceKillTimer) clearTimeout(forceKillTimer);
          if (postKillSettleTimer) clearTimeout(postKillSettleTimer);
          if (signal) signal.removeEventListener('abort', onAbort);
        };

        const stopChildGroupAndAwaitClose = (cause) => {
          if (settled || terminationCause) return;
          terminationCause = cause;
          clearTimeout(timer);
          forceKillTimer = terminateChildProcessGroup(child, 1500);
          postKillSettleTimer = setTimeout(() => {
            if (settled) return;
            settled = true;
            cleanupTimers();
            if (terminationCause === 'timeout') {
              reject(buildTimeoutError());
            } else {
              reject(createExtractorAbortError(signal, '渲染圖片'));
            }
          }, 2200);
          postKillSettleTimer.unref?.();
        };

        const onAbort = () => {
          stopChildGroupAndAwaitClose('abort');
        };
        if (signal) {
          signal.addEventListener('abort', onAbort, { once: true });
        }

        const timer = setTimeout(() => {
          stopChildGroupAndAwaitClose('timeout');
        }, timeoutMs);

        child.on('error', (err) => {
          if (settled) return;
          settled = true;
          cleanupTimers();
          if (terminationCause === 'abort' || signal?.aborted) {
            reject(createExtractorAbortError(signal, '渲染圖片'));
            return;
          }
          reject(createHttpError(`啟動 Ghostscript 失敗：${err.message}`, 500));
        });

        child.on('close', (code) => {
          if (settled) return;
          settled = true;
          cleanupTimers();
          if (terminationCause === 'timeout') {
            reject(buildTimeoutError());
            return;
          }
          if (terminationCause === 'abort' || signal?.aborted) {
            reject(createExtractorAbortError(signal, '渲染圖片'));
            return;
          }
          if (code === 0) {
            resolve();
          } else {
            reject(
              createHttpError(
                `Ghostscript 渲染第 ${pageNum} 頁失敗（code ${code}）${stderr ? `：${stderr.trim().slice(0, 160)}` : ''}`,
                500
              )
            );
          }
        });
      });

    for (const pageNum of uniquePages) {
      if (signal?.aborted) {
        throw createExtractorAbortError(signal, '渲染圖片');
      }

      const filename = `page-${String(pageNum).padStart(3, '0')}.png`;
      const outPngPath = path.join(workDir, filename);

      const candidateDpis = [GS_RENDER_DPI];
      if (GS_RENDER_DPI > 96) candidateDpis.push(96);
      if (GS_RENDER_DPI > 72) candidateDpis.push(72);

      let pngBuf = null;
      for (const dpi of candidateDpis) {
        await renderPageAtDpi(pageNum, outPngPath, dpi);
        const buf = await fsp.readFile(outPngPath);
        pngBuf = buf;
        if (buf.byteLength <= MAX_VISION_IMAGE_BYTES) {
          break;
        }
      }

      if (
        pngBuf &&
        pngBuf.byteLength <= MAX_VISION_IMAGE_BYTES &&
        detectAllowedImageFormat(pngBuf)?.ext === 'png'
      ) {
        rendered.push({
          filename,
          mime: 'image/png',
          buffer: pngBuf,
          byteLength: pngBuf.byteLength,
          pageNumber: pageNum,
        });
      }
    }

    return rendered;
  } finally {
    await fsp.rm(workDir, { recursive: true, force: true }).catch(() => {});
  }
}

async function extractPdfDocument(
  buffer,
  decodedName,
  { enableVision = false, retainBuffer = true, signal = null } = {}
) {
  if (signal?.aborted) {
    throw createExtractorAbortError(signal, 'PDF 解析');
  }

  // Verify %PDF- magic header within the first 1024 bytes before invoking pdfjs.
  const headerSlice = buffer.subarray(0, Math.min(buffer.length, 1024));
  if (headerSlice.indexOf('%PDF-') === -1) {
    throw createHttpError('無效的 PDF 檔案格式（缺少 %PDF- 檔頭標記）', 400);
  }

  let pdfjsLib;
  try {
    pdfjsLib = await import('pdfjs-dist/legacy/build/pdf.mjs');
  } catch (err) {
    throw createHttpError(
      `PDF 解析套件載入失敗（請確認已於 local-admin 執行 npm install）：${
        err instanceof Error ? err.message : String(err)
      }`,
      500
    );
  }

  const zeroCopyPdfView = new Uint8Array(
    buffer.buffer,
    buffer.byteOffset,
    buffer.byteLength
  );
  const loadingTask = pdfjsLib.getDocument({
    data: zeroCopyPdfView,
    useSystemFonts: true,
    isEvalSupported: false,
    disableFontFace: true,
    verbosity: 0,
  });

  let pdf = null;
  let numPages = 0;
  const pages = [];
  const textBlocks = [];
  let visionCandidateCount = 0;

  try {
    pdf = await loadingTask.promise;
    numPages = pdf.numPages;

    const imageOps = new Set(
      [
        pdfjsLib.OPS?.paintImageXObject,
        pdfjsLib.OPS?.paintInlineImageXObject,
        pdfjsLib.OPS?.paintImageMaskXObject,
        pdfjsLib.OPS?.paintJpegXObject,
      ].filter((v) => typeof v === 'number')
    );

    for (let pageNum = 1; pageNum <= numPages; pageNum += 1) {
      if (signal?.aborted) {
        throw createExtractorAbortError(signal, 'PDF 解析');
      }

      let page = null;
      try {
        page = await pdf.getPage(pageNum);
        if (signal?.aborted) {
          throw createExtractorAbortError(signal, 'PDF 解析');
        }

        const textContent = await page.getTextContent();
        const lines = [];
        let currentLine = '';

        for (const item of textContent.items) {
          if (!('str' in item)) continue;
          currentLine += item.str;
          if (item.hasEOL) {
            lines.push(currentLine.trimEnd());
            currentLine = '';
          } else if (item.str && !item.str.endsWith(' ')) {
            currentLine += ' ';
          }
        }
        if (currentLine.trim()) {
          lines.push(currentLine.trimEnd());
        }

        const pageText = stripControlChars(
          lines.join('\n').replace(/[ \t]+\n/g, '\n')
        ).trim();

        let hasPaintedImages = false;
        if (enableVision && imageOps.size > 0) {
          try {
            const opList = await page.getOperatorList();
            if (Array.isArray(opList?.fnArray)) {
              hasPaintedImages = opList.fnArray.some((fn) => imageOps.has(fn));
            }
          } catch {
            // Fallback to low-text heuristic below.
          }
        }

        const needsVisionRender = Boolean(enableVision && (hasPaintedImages || pageText.length < 180));
        if (needsVisionRender) {
          visionCandidateCount += 1;
        }

        const formatted = pageText
          ? `--- [Page ${pageNum}] ---\n${pageText}`
          : `--- [Page ${pageNum}] ---\n[本頁為圖片或低文字頁，請搭配頁面截圖判讀]`;

        if (pageText || needsVisionRender) {
          textBlocks.push(formatted);
          pages.push({
            pageNumber: pageNum,
            marker: `Page ${pageNum}`,
            text: formatted,
            rawTextLength: pageText.length,
            images: [],
            needsVisionRender,
          });
        }
      } finally {
        try {
          page?.cleanup?.();
        } catch {
          // Ignore page cleanup errors during abort/shutdown.
        }
      }
    }
  } finally {
    await pdf?.destroy?.().catch(() => {});
    await loadingTask?.destroy?.().catch(() => {});
  }

  const tools = enableVision ? await detectConversionTools() : null;
  const hasGs = Boolean(tools?.gs?.available);
  const totalTextChars = pages.reduce((acc, p) => acc + p.rawTextLength, 0);

  if (totalTextChars === 0 && !(enableVision && hasGs && pages.length > 0)) {
    throw createHttpError(
      'PDF 檔案中無法萃取出任何文字（可能為純掃描圖片 PDF，請啟用「看圖出題」搭配本機 Ghostscript，或先進行 OCR 後再上傳）。',
      400
    );
  }

  return {
    text: textBlocks.join('\n\n').trim(),
    format: 'pdf',
    pageCount: numPages,
    filename: decodedName,
    pages,
    totalImages: hasGs ? visionCandidateCount : 0,
    hasImages: hasGs && visionCandidateCount > 0,
    pdfBuffer: retainBuffer ? buffer : null,
  };
}

export const ALLOWED_DOCUMENT_EXTENSIONS = new Set([
  '.pptx',
  '.ppt',
  '.pdf',
  '.md',
  '.txt',
  '.markdown',
]);

export const ALLOWED_STRUCTURED_EXTENSIONS = new Set(['.csv', '.json']);

const OLE2_MAGIC = Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]);

async function readFileHeaderSlice(filePath, maxBytes = 1024) {
  const fh = await fsp.open(filePath, 'r');
  try {
    const buf = Buffer.alloc(maxBytes);
    const { bytesRead } = await fh.read(buf, 0, maxBytes, 0);
    return buf.subarray(0, bytesRead);
  } finally {
    await fh.close();
  }
}

function validateHeaderMagicForTextFile(headerPrefix, extLabel = '純文字') {
  if (headerPrefix.indexOf('%PDF-') !== -1 && headerPrefix.indexOf('%PDF-') <= 16) {
    throw createHttpError(
      '此檔案內容實際為 PDF 格式，請將副檔名改為 .pdf 後重新上傳。',
      400,
      'INVALID_FILE_MAGIC'
    );
  }
  if (
    headerPrefix.length >= 4 &&
    headerPrefix[0] === 0x50 &&
    headerPrefix[1] === 0x4b &&
    (headerPrefix[2] === 0x03 || headerPrefix[2] === 0x05 || headerPrefix[2] === 0x07)
  ) {
    throw createHttpError(
      `偵測到 ZIP 或 Office 壓縮格式二進位檔頭，非有效的${extLabel}檔案。`,
      400,
      'INVALID_FILE_MAGIC'
    );
  }
  if (headerPrefix.length >= 8 && headerPrefix.subarray(0, 8).equals(OLE2_MAGIC)) {
    throw createHttpError(
      `偵測到舊版 Office OLE2 二進位檔頭，非有效的${extLabel}檔案。`,
      400,
      'INVALID_FILE_MAGIC'
    );
  }
}

/**
 * Validate an uploaded disk file using the unified single-shot & chunked validation pipeline:
 * 1) actual byte size <= maxFileBytes (413 FILE_TOO_LARGE if exceeded)
 * 2) extension whitelist
 * 3) magic bytes (ZIP/OOXML, %PDF-, OLE2, PNG/JPEG/WEBP, or plain-text non-binary guard)
 * 4) .pptx Zip Bomb & structure inspection
 * @param {{
 *   filePath: string,
 *   originalname: string,
 *   mimetype?: string,
 *   purpose?: 'document' | 'structured',
 *   maxFileBytes?: number
 * }} params
 */
export async function validateUploadedFileOnDisk({
  filePath,
  originalname = '',
  mimetype = '',
  purpose = 'document',
  maxFileBytes = MAX_UPLOAD_FILE_BYTES,
}) {
  if (!filePath || typeof filePath !== 'string') {
    throw createHttpError('未收到有效的上傳暫存檔案路徑', 400);
  }

  let stat;
  try {
    stat = await fsp.stat(filePath);
  } catch {
    throw createHttpError('找不到上傳暫存檔案或已被清除', 400);
  }

  if (!stat.isFile()) {
    throw createHttpError('上傳目標不是有效的一般檔案', 400);
  }
  if (stat.size <= 0) {
    throw createHttpError('上傳檔案內容不可為空（0 bytes）', 400, 'EMPTY_FILE');
  }
  if (stat.size > maxFileBytes) {
    throw createHttpError(
      `單檔大小超過 ${formatBytesAsMbLabel(maxFileBytes)} 上限，請壓縮或拆分檔案後再上傳`,
      413,
      'FILE_TOO_LARGE'
    );
  }

  const decodedName = decodeUploadFilename(originalname);
  const ext = path.extname(decodedName).toLowerCase();
  const allowedSet =
    purpose === 'structured' ? ALLOWED_STRUCTURED_EXTENSIONS : ALLOWED_DOCUMENT_EXTENSIONS;

  if (!ext || !allowedSet.has(ext)) {
    const allowedList = Array.from(allowedSet).join('、');
    throw createHttpError(
      `不支援的檔案格式「${ext || mimetype || '未知'}」，僅允許上傳 ${allowedList}`,
      400,
      'UNSUPPORTED_EXTENSION'
    );
  }

  const headerSlice = await readFileHeaderSlice(filePath, 1024);

  if (purpose === 'structured') {
    validateHeaderMagicForTextFile(headerSlice, ' CSV / JSON ');
    return {
      filename: decodedName,
      ext,
      size: stat.size,
    };
  }

  if (ext === '.md' || ext === '.txt' || ext === '.markdown') {
    validateHeaderMagicForTextFile(headerSlice, '純文字');
    return {
      filename: decodedName,
      ext,
      size: stat.size,
    };
  }

  if (ext === '.pdf') {
    if (headerSlice.indexOf('%PDF-') === -1) {
      throw createHttpError(
        '無效的 PDF 檔案格式（缺少 %PDF- 檔頭標記）',
        400,
        'INVALID_FILE_MAGIC'
      );
    }
    return {
      filename: decodedName,
      ext,
      size: stat.size,
    };
  }

  if (ext === '.ppt') {
    if (
      headerSlice.length >= 4 &&
      headerSlice[0] === 0x50 &&
      headerSlice[1] === 0x4b
    ) {
      throw createHttpError(
        '此檔案實際為新版 ZIP/OOXML (.pptx) 格式，請將副檔名改為 .pptx 後重新上傳。',
        400,
        'INVALID_FILE_MAGIC'
      );
    }
    if (headerSlice.length < 8 || !headerSlice.subarray(0, 8).equals(OLE2_MAGIC)) {
      throw createHttpError(
        '無效的舊版 PPT 檔案格式（缺少 OLE2 簡報檔頭標記）',
        400,
        'INVALID_FILE_MAGIC'
      );
    }
    return {
      filename: decodedName,
      ext,
      size: stat.size,
    };
  }

  if (ext === '.pptx') {
    if (headerSlice.length < 4 || headerSlice[0] !== 0x50 || headerSlice[1] !== 0x4b) {
      throw createHttpError(
        '無效的 PPTX 檔案格式（缺少 ZIP/OOXML 檔頭標記）',
        400,
        'INVALID_FILE_MAGIC'
      );
    }
    const pptxMeta = await extractPptxFromDisk(filePath, decodedName, {
      enableVision: false,
      fullSlideMode: false,
      validateOnly: true,
    });
    return {
      filename: decodedName,
      ext,
      size: stat.size,
      pageCount: pptxMeta.pageCount,
      skippedMediaCount: pptxMeta.skippedMediaCount,
    };
  }

  return {
    filename: decodedName,
    ext,
    size: stat.size,
  };
}

/**
 * Unified multimodal document extractor supporting .pptx (`embedded` or `full_slide`),
 * .ppt (via soffice), .pdf (via pdfjs + gs), .md, and .txt from either a disk `path` or in-memory `buffer`.
 * @param {{ path?: string, buffer?: Buffer, originalname?: string, mimetype?: string }} file
 * @param {{
 *   enableVision?: boolean,
 *   pptxVisionMode?: 'embedded' | 'full_slide',
 *   forceSofficeUnavailable?: boolean,
 *   signal?: AbortSignal | null
 * }} options
 */
export async function extractDocumentFromBuffer(
  { path: diskPath = '', buffer = null, originalname = '', mimetype = '' } = {},
  {
    enableVision = true,
    pptxVisionMode = 'embedded',
    forceSofficeUnavailable = false,
    signal = null,
  } = {}
) {
  const hasDiskPath = typeof diskPath === 'string' && diskPath.trim().length > 0;
  const hasBuffer = Buffer.isBuffer(buffer);

  if (!hasDiskPath && !hasBuffer) {
    throw createHttpError('未收到有效的檔案內容', 400);
  }

  if (hasDiskPath) {
    const stat = await fsp.stat(diskPath).catch(() => null);
    if (!stat || !stat.isFile()) {
      throw createHttpError('找不到上傳暫存檔案或已被清除', 400);
    }
    if (stat.size > MAX_UPLOAD_FILE_BYTES) {
      throw createHttpError(
        `單檔大小超過 ${formatBytesAsMbLabel(MAX_UPLOAD_FILE_BYTES)} 上限`,
        413,
        'FILE_TOO_LARGE'
      );
    }
  } else if (buffer.byteLength > MAX_UPLOAD_FILE_BYTES) {
    throw createHttpError(
      `單檔大小超過 ${formatBytesAsMbLabel(MAX_UPLOAD_FILE_BYTES)} 上限`,
      413,
      'FILE_TOO_LARGE'
    );
  }

  const decodedName = decodeUploadFilename(originalname || (hasDiskPath ? path.basename(diskPath) : ''));
  const ext = path.extname(decodedName).toLowerCase();
  const isPdf = ext === '.pdf' || mimetype === 'application/pdf';
  const isPptx =
    ext === '.pptx' ||
    mimetype === 'application/vnd.openxmlformats-officedocument.presentationml.presentation';
  const isPpt = ext === '.ppt' || mimetype === 'application/vnd.ms-powerpoint';
  const isText = ext === '.md' || ext === '.txt' || ext === '.markdown';

  if (isText) {
    const headerPrefix = hasDiskPath
      ? await readFileHeaderSlice(diskPath, 16)
      : buffer.subarray(0, Math.min(buffer.length, 16));
    validateHeaderMagicForTextFile(headerPrefix, '純文字');

    const textBuf = hasBuffer ? buffer : await fsp.readFile(diskPath);
    const raw = stripControlChars(textBuf.toString('utf8').replace(/^\uFEFF/, '')).trim();
    return {
      text: raw,
      format: ext.replace('.', '') || 'txt',
      pageCount: null,
      filename: decodedName,
      pages: raw
        ? [
            {
              pageNumber: 1,
              marker: 'Section 1',
              text: raw,
              rawTextLength: raw.length,
              images: [],
              needsVisionRender: false,
            },
          ]
        : [],
      totalImages: 0,
      hasImages: false,
    };
  }

  if (isPptx) {
    const requestedMode = VALID_PPTX_VISION_MODES.includes(pptxVisionMode)
      ? pptxVisionMode
      : 'embedded';

    if (enableVision && requestedMode === 'full_slide') {
      const tools = await detectConversionTools();
      const sofficeOk =
        !forceSofficeUnavailable && Boolean(tools.soffice?.available && tools.soffice?.path);
      const gsOk = Boolean(tools.gs?.available && tools.gs?.path);

      if (sofficeOk && gsOk) {
        // Validate OOXML structure & Zip Bomb limits via disk streaming BEFORE invoking LibreOffice
        const fullSlideDoc = hasDiskPath
          ? await extractPptxFromDisk(diskPath, decodedName, {
              enableVision: false,
              fullSlideMode: true,
              signal,
            })
          : extractPptxFromBuffer(buffer, decodedName, {
              enableVision: false,
              fullSlideMode: true,
            });

        let stripped = null;
        let mediaStripWarning = null;
        try {
          if (
            hasDiskPath &&
            Array.isArray(fullSlideDoc.skippedMediaEntries) &&
            fullSlideDoc.skippedMediaEntries.length > 0
          ) {
            stripped = await createMediaStrippedPptxForSoffice(
              diskPath,
              fullSlideDoc.skippedMediaEntries,
              { signal }
            );
            if (!stripped) {
              mediaStripWarning =
                '此簡報內含影音檔且本機無法預先剝離影音，已改以原始磁碟檔透過隔離 LibreOffice 轉檔。';
              console.warn(`[local-admin] ${mediaStripWarning}`);
            }
          }
          const converted = await convertPresentationToPdfFile(
            stripped ? stripped.strippedPptxPath : hasDiskPath ? diskPath : buffer,
            {
              ext: '.pptx',
              signal,
            }
          );
          return {
            ...fullSlideDoc,
            pptxVisionMode: 'full_slide',
            requestedPptxVisionMode: 'full_slide',
            visionFallbackWarning: mediaStripWarning,
            pdfPath: converted.pdfPath,
            pdfBuffer: null,
            cleanup: converted.cleanup,
          };
        } finally {
          if (stripped?.cleanup) {
            await stripped.cleanup();
          }
        }
      }

      const missingToolLabel = !sofficeOk ? 'LibreOffice（soffice）' : 'Ghostscript（gs）';
      const fallbackWarning = `本機未偵測到 ${missingToolLabel}，無法執行 PPTX 整頁渲染（full_slide），已自動安全退回「內嵌圖片萃取（embedded）」模式。`;
      const embeddedDoc = hasDiskPath
        ? await extractPptxFromDisk(diskPath, decodedName, {
            enableVision: true,
            fullSlideMode: false,
            signal,
          })
        : extractPptxFromBuffer(buffer, decodedName, {
            enableVision: true,
            fullSlideMode: false,
          });
      return {
        ...embeddedDoc,
        pptxVisionMode: 'embedded',
        requestedPptxVisionMode: 'full_slide',
        visionFallbackWarning: fallbackWarning,
      };
    }

    const embeddedDoc = hasDiskPath
      ? await extractPptxFromDisk(diskPath, decodedName, {
          enableVision,
          fullSlideMode: false,
          signal,
        })
      : extractPptxFromBuffer(buffer, decodedName, {
          enableVision,
          fullSlideMode: false,
        });
    return {
      ...embeddedDoc,
      pptxVisionMode: 'embedded',
      requestedPptxVisionMode: requestedMode,
      visionFallbackWarning: null,
    };
  }

  if (isPpt) {
    const headerSlice = hasDiskPath
      ? await readFileHeaderSlice(diskPath, 16)
      : buffer.subarray(0, Math.min(buffer.length, 16));
    if (
      headerSlice.length >= 4 &&
      headerSlice[0] === 0x50 &&
      headerSlice[1] === 0x4b
    ) {
      throw createHttpError(
        '此檔案實際為新版 ZIP/OOXML (.pptx) 格式，請將副檔名改為 .pptx 後重新上傳。',
        400,
        'INVALID_FILE_MAGIC'
      );
    }
    if (headerSlice.length < 8 || !headerSlice.subarray(0, 8).equals(OLE2_MAGIC)) {
      throw createHttpError(
        '無效的舊版 PPT 檔案格式（缺少 OLE2 簡報檔頭標記）',
        400,
        'INVALID_FILE_MAGIC'
      );
    }

    const converted = await convertPresentationToPdfFile(hasDiskPath ? diskPath : buffer, {
      ext: '.ppt',
      signal,
    });
    try {
      const pdfBuf = await fsp.readFile(converted.pdfPath);
      const pdfDoc = await extractPdfDocument(pdfBuf, decodedName, {
        enableVision,
        retainBuffer: false,
        signal,
      });
      if (!enableVision) {
        await converted.cleanup();
        return {
          ...pdfDoc,
          format: 'ppt',
          pdfPath: null,
        };
      }
      return {
        ...pdfDoc,
        format: 'ppt',
        pdfPath: converted.pdfPath,
        cleanup: converted.cleanup,
      };
    } catch (err) {
      await converted.cleanup();
      throw err;
    }
  }

  if (isPdf) {
    if (hasDiskPath) {
      const headerSlice = await readFileHeaderSlice(diskPath, 1024);
      if (headerSlice.indexOf('%PDF-') === -1) {
        throw createHttpError(
          '無效的 PDF 檔案格式（缺少 %PDF- 檔頭標記）',
          400,
          'INVALID_FILE_MAGIC'
        );
      }
    }
    const pdfBuf = hasBuffer ? buffer : await fsp.readFile(diskPath);
    const extractedPdf = await extractPdfDocument(pdfBuf, decodedName, {
      enableVision,
      retainBuffer: !hasDiskPath,
      signal,
    });
    if (hasDiskPath) {
      // Ghostscript renders directly from diskPath so Node does not retain a multi-hundred-MB pdfBuffer
      extractedPdf.pdfPath = diskPath;
    }
    return extractedPdf;
  }

  throw createHttpError(
    `不支援的檔案格式「${ext || mimetype || '未知'}」，僅支援 .pptx、.ppt（需 soffice）、.pdf、.md、.txt`,
    400,
    'UNSUPPORTED_EXTENSION'
  );
}

export const extractDocumentFromFile = extractDocumentFromBuffer;

/**
 * Backward-compatible plain text extractor used by past-exam parsing and legacy callers.
 * @param {{ buffer: Buffer, originalname?: string, mimetype?: string }} file
 */
export async function extractTextFromBuffer(file, { signal = null } = {}) {
  const doc = await extractDocumentFromBuffer(file, { enableVision: false, signal });
  try {
    return {
      text: doc.text,
      format: doc.format,
      pageCount: doc.pageCount,
      filename: doc.filename,
    };
  } finally {
    if (typeof doc?.cleanup === 'function') {
      await doc.cleanup();
    }
  }
}

function splitLongPiece(piece, targetChars, maxBytes) {
  const parts = [];
  let start = 0;

  while (start < piece.length) {
    let end = Math.min(piece.length, start + targetChars);
    let slice = piece.slice(start, end);

    while (end > start + 1 && Buffer.byteLength(slice, 'utf8') > maxBytes) {
      const ratio = maxBytes / Buffer.byteLength(slice, 'utf8');
      end = Math.max(start + 1, start + Math.floor((end - start) * ratio * 0.92));
      slice = piece.slice(start, end);
    }

    const trimmed = slice.trim();
    if (trimmed) {
      parts.push(trimmed);
    }
    start = end;
  }

  return parts;
}

/**
 * Split oversized text into chunks bounded by both character count and UTF-8 bytes
 * so Linux CLI argument limits (E2BIG) are never exceeded.
 * @param {string} text
 * @param {{ targetChars?: number, maxBytes?: number }} options
 */
export function splitTextIntoChunks(
  text,
  { targetChars = CHUNK_TARGET_CHARS, maxBytes = CHUNK_MAX_UTF8_BYTES } = {}
) {
  const normalized = String(text ?? '')
    .replace(/\r\n/g, '\n')
    .trim();
  if (!normalized) return [];

  if (
    normalized.length <= MAX_DIRECT_CHARS &&
    Buffer.byteLength(normalized, 'utf8') <= maxBytes
  ) {
    return [normalized];
  }

  const paragraphs = normalized.split(/\n{2,}/);
  const chunks = [];
  let current = '';

  const flush = () => {
    if (current.trim()) {
      chunks.push(current.trim());
      current = '';
    }
  };

  for (const rawPara of paragraphs) {
    const para = rawPara.trim();
    if (!para) continue;

    const candidate = current ? `${current}\n\n${para}` : para;
    if (
      candidate.length <= targetChars &&
      Buffer.byteLength(candidate, 'utf8') <= maxBytes
    ) {
      current = candidate;
      continue;
    }

    flush();

    if (
      para.length <= targetChars &&
      Buffer.byteLength(para, 'utf8') <= maxBytes
    ) {
      current = para;
      continue;
    }

    const lines = para.split('\n');
    for (const rawLine of lines) {
      const line = rawLine.trim();
      if (!line) continue;

      const lineCandidate = current ? `${current}\n${line}` : line;
      if (
        lineCandidate.length <= targetChars &&
        Buffer.byteLength(lineCandidate, 'utf8') <= maxBytes
      ) {
        current = lineCandidate;
        continue;
      }

      flush();

      if (
        line.length <= targetChars &&
        Buffer.byteLength(line, 'utf8') <= maxBytes
      ) {
        current = line;
      } else {
        chunks.push(...splitLongPiece(line, targetChars, maxBytes));
      }
    }
  }

  flush();
  return chunks;
}

function formatPageRangeLabel(unitLabel, startPage, endPage) {
  if (!startPage || !endPage) return '';
  return startPage === endPage
    ? `${unitLabel} ${startPage}`
    : `${unitLabel} ${startPage}–${endPage}`;
}

/**
 * Group extracted pages into ordered, page-bounded multimodal batches,
 * respecting both text limits and maxImagesPerBatch (default 6).
 * @param {Awaited<ReturnType<typeof extractDocumentFromBuffer>>} doc
 * @param {{ targetChars?: number, maxBytes?: number, maxImagesPerBatch?: number }} options
 */
export function buildStructuredChunks(
  doc,
  {
    targetChars = CHUNK_TARGET_CHARS,
    maxBytes = CHUNK_MAX_UTF8_BYTES,
    maxImagesPerBatch = MAX_VISION_IMAGES_PER_BATCH,
  } = {}
) {
  const pages = Array.isArray(doc?.pages) ? doc.pages : [];
  if (pages.length === 0) {
    const plainChunks = splitTextIntoChunks(doc?.text || '', { targetChars, maxBytes });
    return plainChunks.map((text, idx) => ({
      chunkIndex: idx + 1,
      pageStart: null,
      pageEnd: null,
      pageRange: `Part ${idx + 1}`,
      text,
      images: [],
      pdfRenderPages: [],
    }));
  }

  const isSlideDeck = doc.format === 'pptx' || doc.format === 'ppt';
  const unitLabel = isSlideDeck ? 'Slide' : doc.format === 'pdf' ? 'Page' : 'Section';

  // Single-page plain text document falls back to paragraph chunker for long MD/TXT files.
  if (!isSlideDeck && doc.format !== 'pdf' && pages.length === 1) {
    const plainChunks = splitTextIntoChunks(pages[0].text, { targetChars, maxBytes });
    return plainChunks.map((text, idx) => ({
      chunkIndex: idx + 1,
      pageStart: 1,
      pageEnd: 1,
      pageRange: plainChunks.length > 1 ? `Part ${idx + 1}/${plainChunks.length}` : 'Section 1',
      text,
      images: [],
      pdfRenderPages: [],
    }));
  }

  const chunks = [];
  let accPages = [];
  let accText = '';
  let accImages = [];
  let accPdfRenderPages = [];

  const flush = () => {
    if (!accText.trim() && accImages.length === 0 && accPdfRenderPages.length === 0) {
      return;
    }
    const pageStart = accPages[0]?.pageNumber ?? null;
    const pageEnd = accPages[accPages.length - 1]?.pageNumber ?? null;
    chunks.push({
      chunkIndex: chunks.length + 1,
      pageStart,
      pageEnd,
      pageRange: formatPageRangeLabel(unitLabel, pageStart, pageEnd),
      text: accText.trim(),
      images: accImages,
      pdfRenderPages: accPdfRenderPages,
    });
    accPages = [];
    accText = '';
    accImages = [];
    accPdfRenderPages = [];
  };

  for (const page of pages) {
    const pageImgs = Array.isArray(page.images) ? page.images : [];
    const pageNeedsRender = Boolean(page.needsVisionRender);
    const candidateText = accText ? `${accText}\n\n${page.text}` : page.text;
    const candidateImageCount =
      accImages.length +
      pageImgs.length +
      accPdfRenderPages.length +
      (pageNeedsRender ? 1 : 0);

    const wouldOverflowText =
      accPages.length > 0 &&
      (candidateText.length > targetChars || Buffer.byteLength(candidateText, 'utf8') > maxBytes);
    const wouldOverflowImages = accPages.length > 0 && candidateImageCount > maxImagesPerBatch;

    if (wouldOverflowText || wouldOverflowImages) {
      flush();
    }

    // Handle an oversized single page that exceeds targetChars/maxBytes on its own.
    if (
      page.text.length > targetChars ||
      Buffer.byteLength(page.text, 'utf8') > maxBytes
    ) {
      const subTexts = splitTextIntoChunks(page.text, { targetChars, maxBytes });
      subTexts.forEach((subText, subIdx) => {
        chunks.push({
          chunkIndex: chunks.length + 1,
          pageStart: page.pageNumber,
          pageEnd: page.pageNumber,
          pageRange: `${unitLabel} ${page.pageNumber} (${subIdx + 1}/${subTexts.length})`,
          text: subText,
          images: subIdx === 0 ? pageImgs.slice(0, maxImagesPerBatch) : [],
          pdfRenderPages: subIdx === 0 && pageNeedsRender ? [page.pageNumber] : [],
        });
      });
      continue;
    }

    accPages.push(page);
    accText = accText ? `${accText}\n\n${page.text}` : page.text;
    if (pageImgs.length > 0) {
      const remainingSlots = Math.max(0, maxImagesPerBatch - accImages.length);
      accImages.push(...pageImgs.slice(0, remainingSlots));
    }
    if (pageNeedsRender && accPdfRenderPages.length + accImages.length < maxImagesPerBatch) {
      accPdfRenderPages.push(page.pageNumber);
    }
  }

  flush();
  return chunks;
}
