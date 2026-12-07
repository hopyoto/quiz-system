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
  MAX_DIRECT_CHARS,
  MAX_PPTX_ENTRIES,
  MAX_PPTX_UNCOMPRESSED_BYTES,
  MAX_VISION_IMAGES_PER_BATCH,
  MIN_EMBEDDED_IMAGE_BYTES,
  REPEATED_IMAGE_SLIDE_RATIO,
  VALID_PPTX_VISION_MODES,
} from './config.js';
import { createHttpError } from './questionStore.js';

let cachedToolsStatus = null;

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

function isSafeZipEntryPath(name = '') {
  const str = String(name);
  if (!str || str.includes('\u0000') || str.startsWith('/') || str.startsWith('\\')) {
    return false;
  }
  const normalized = str.replace(/\\/g, '/');
  if (normalized.split('/').includes('..')) {
    return false;
  }
  return true;
}

/**
 * Extract structured slide text, speaker notes, and deduplicated valid images from a .pptx buffer.
 * Enforces Zip Bomb limits (entry count <= 1500, uncompressed bytes <= 80MB) and path safety.
 * @param {Buffer} buffer
 * @param {string} filename
 * @param {{ enableVision?: boolean, fullSlideMode?: boolean }} options
 */
export function extractPptxFromBuffer(
  buffer,
  filename = 'slides.pptx',
  { enableVision = true, fullSlideMode = false } = {}
) {
  if (!buffer || buffer.length < 4 || buffer[0] !== 0x50 || buffer[1] !== 0x4b) {
    throw createHttpError('無效的 PPTX 檔案格式（缺少 ZIP/OOXML 檔頭標記）', 400);
  }

  let entryCount = 0;
  let declaredBytes = 0;
  let unzipped;
  const shouldUnzipEmbeddedMedia = Boolean(enableVision && !fullSlideMode);

  try {
    unzipped = unzipSync(new Uint8Array(buffer), {
      filter(file) {
        entryCount += 1;
        if (entryCount > MAX_PPTX_ENTRIES) {
          throw createHttpError(
            `PPTX 內部項目數超過安全上限（>${MAX_PPTX_ENTRIES} 筆，疑似 Zip Bomb）`,
            400
          );
        }
        if (!isSafeZipEntryPath(file.name)) {
          throw createHttpError(`PPTX 含有不安全的路徑項目：「${file.name}」`, 400);
        }
        const entryName = file.name.replace(/\\/g, '/');
        const wanted =
          /^ppt\/presentation\.xml$/i.test(entryName) ||
          /^ppt\/_rels\/presentation\.xml\.rels$/i.test(entryName) ||
          /^ppt\/slides\/slide\d+\.xml$/i.test(entryName) ||
          /^ppt\/slides\/_rels\/slide\d+\.xml\.rels$/i.test(entryName) ||
          /^ppt\/notesSlides\/notesSlide\d+\.xml$/i.test(entryName) ||
          (shouldUnzipEmbeddedMedia && /^ppt\/media\/[^/]+$/i.test(entryName));

        if (!wanted) return false;

        if (Number.isFinite(file.originalSize) && file.originalSize >= 0) {
          declaredBytes += file.originalSize;
          if (declaredBytes > MAX_PPTX_UNCOMPRESSED_BYTES) {
            throw createHttpError(
              `PPTX 解壓容量超過 80 MB 安全上限（疑似 Zip Bomb），請拆檔或壓縮圖片後再試`,
              400
            );
          }
        }
        return true;
      },
    });
  } catch (err) {
    if (err?.statusCode) throw err;
    throw createHttpError(
      `PPTX 解壓失敗（檔案可能已損毀或受密碼保護）：${err instanceof Error ? err.message : String(err)}`,
      400
    );
  }

  let actualUnzippedBytes = 0;
  for (const data of Object.values(unzipped)) {
    actualUnzippedBytes += data.byteLength;
    if (actualUnzippedBytes > MAX_PPTX_UNCOMPRESSED_BYTES) {
      throw createHttpError('PPTX 實際解壓大小超過 80 MB 安全上限', 400);
    }
  }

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
  };
}

/**
 * Convert a .ppt or .pptx presentation buffer to PDF via local LibreOffice (soffice)
 * inside an isolated temp working directory (including an isolated UserInstallation profile).
 * @param {Buffer} presBuffer
 * @param {{ ext?: '.ppt' | '.pptx' }} options
 */
async function convertPresentationToPdfBuffer(presBuffer, { ext = '.ppt' } = {}) {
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
  const inPath = path.join(workDir, `input${safeExt}`);
  const outPdfPath = path.join(workDir, 'input.pdf');
  const profileDir = path.join(workDir, 'lo-profile');
  const profileUrl = `file://${profileDir}`;

  try {
    await fsp.writeFile(inPath, presBuffer, { mode: 0o600 });
    await new Promise((resolve, reject) => {
      let stderr = '';
      let settled = false;
      const child = spawn(
        tools.soffice.path,
        [
          `-env:UserInstallation=${profileUrl}`,
          '--headless',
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
          stdio: ['ignore', 'pipe', 'pipe'],
        }
      );
      child.stderr.setEncoding('utf8');
      child.stderr.on('data', (c) => (stderr += c));

      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        child.kill('SIGKILL');
        reject(createHttpError(`使用 soffice 轉換 ${safeExt} 逾時（超過 90 秒）`, 504));
      }, 90000);

      child.on('error', (err) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(createHttpError(`執行 soffice 轉換 ${safeExt} 失敗：${err.message}`, 500));
      });

      child.on('close', (code) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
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

    const pdfBuffer = await fsp.readFile(outPdfPath);
    return pdfBuffer;
  } finally {
    await fsp.rm(workDir, { recursive: true, force: true }).catch(() => {});
  }
}

/**
 * Render selected 1-based slides of a .pptx buffer directly to full-slide PNG buffers via LibreOffice + Ghostscript.
 * Enforces Zip Bomb validation first and guarantees complete cleanup of all temp conversion directories.
 * @param {Buffer} pptxBuffer
 * @param {number[]} slideNumbers
 * @param {{ maxImages?: number }} options
 */
export async function renderPptxFullSlidesToPngBuffers(
  pptxBuffer,
  slideNumbers = [],
  { maxImages = MAX_VISION_IMAGES_PER_BATCH } = {}
) {
  const parsed = extractPptxFromBuffer(pptxBuffer, 'slides.pptx', {
    enableVision: false,
    fullSlideMode: true,
  });
  const targetSlides =
    Array.isArray(slideNumbers) && slideNumbers.length > 0
      ? slideNumbers
      : parsed.pages.map((p) => p.pageNumber);
  const pdfBuffer = await convertPresentationToPdfBuffer(pptxBuffer, { ext: '.pptx' });
  return renderPdfPagesToPngBuffers(pdfBuffer, targetSlides, { maxImages });
}

/**
 * Render selected PDF page numbers (1-based) to PNG buffers using local Ghostscript (gs).
 * Caps output to maxImages to control multimodal token consumption.
 * @param {Buffer} pdfBuffer
 * @param {number[]} pageNumbers
 * @param {{ maxImages?: number }} options
 * @returns {Promise<Array<{ filename: string, mime: string, buffer: Buffer, pageNumber: number }>>}
 */
export async function renderPdfPagesToPngBuffers(
  pdfBuffer,
  pageNumbers = [],
  { maxImages = MAX_VISION_IMAGES_PER_BATCH } = {}
) {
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
  const inPdfPath = path.join(workDir, 'source.pdf');
  const rendered = [];

  try {
    await fsp.writeFile(inPdfPath, pdfBuffer);

    for (const pageNum of uniquePages) {
      const filename = `page-${String(pageNum).padStart(3, '0')}.png`;
      const outPngPath = path.join(workDir, filename);

      await new Promise((resolve, reject) => {
        let stderr = '';
        let settled = false;
        const child = spawn(
          tools.gs.path,
          [
            '-dSAFER',
            '-dBATCH',
            '-dNOPAUSE',
            '-sDEVICE=png16m',
            '-r140',
            `-dFirstPage=${pageNum}`,
            `-dLastPage=${pageNum}`,
            `-sOutputFile=${outPngPath}`,
            inPdfPath,
          ],
          {
            cwd: workDir,
            shell: false,
            stdio: ['ignore', 'ignore', 'pipe'],
          }
        );
        child.stderr.setEncoding('utf8');
        child.stderr.on('data', (c) => (stderr += c));

        const timer = setTimeout(() => {
          if (settled) return;
          settled = true;
          child.kill('SIGKILL');
          reject(createHttpError(`Ghostscript 渲染第 ${pageNum} 頁逾時`, 504));
        }, 45000);

        child.on('error', (err) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          reject(createHttpError(`啟動 Ghostscript 失敗：${err.message}`, 500));
        });

        child.on('close', (code) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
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

      const pngBuf = await fsp.readFile(outPngPath);
      if (detectAllowedImageFormat(pngBuf)?.ext === 'png') {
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

async function extractPdfDocument(buffer, decodedName, { enableVision = false } = {}) {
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

  const loadingTask = pdfjsLib.getDocument({
    data: new Uint8Array(buffer),
    useSystemFonts: true,
    isEvalSupported: false,
    disableFontFace: true,
    verbosity: 0,
  });

  const pdf = await loadingTask.promise;
  const imageOps = new Set(
    [
      pdfjsLib.OPS?.paintImageXObject,
      pdfjsLib.OPS?.paintInlineImageXObject,
      pdfjsLib.OPS?.paintImageMaskXObject,
      pdfjsLib.OPS?.paintJpegXObject,
    ].filter((v) => typeof v === 'number')
  );

  const pages = [];
  const textBlocks = [];
  let visionCandidateCount = 0;

  for (let pageNum = 1; pageNum <= pdf.numPages; pageNum += 1) {
    const page = await pdf.getPage(pageNum);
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
    pageCount: pdf.numPages,
    filename: decodedName,
    pages,
    totalImages: hasGs ? visionCandidateCount : 0,
    hasImages: hasGs && visionCandidateCount > 0,
    pdfBuffer: buffer,
  };
}

/**
 * Unified multimodal document extractor supporting .pptx (`embedded` or `full_slide`),
 * .ppt (via soffice), .pdf (via pdfjs + gs), .md, and .txt.
 * @param {{ buffer: Buffer, originalname?: string, mimetype?: string }} file
 * @param {{ enableVision?: boolean, pptxVisionMode?: 'embedded' | 'full_slide', forceSofficeUnavailable?: boolean }} options
 */
export async function extractDocumentFromBuffer(
  { buffer, originalname = '', mimetype = '' },
  { enableVision = true, pptxVisionMode = 'embedded', forceSofficeUnavailable = false } = {}
) {
  if (!buffer || !Buffer.isBuffer(buffer)) {
    throw createHttpError('未收到有效的檔案內容', 400);
  }

  const decodedName = decodeUploadFilename(originalname);
  const ext = path.extname(decodedName).toLowerCase();
  const isPdf = ext === '.pdf' || mimetype === 'application/pdf';
  const isPptx =
    ext === '.pptx' ||
    mimetype === 'application/vnd.openxmlformats-officedocument.presentationml.presentation';
  const isPpt = ext === '.ppt' || mimetype === 'application/vnd.ms-powerpoint';
  const isText = ext === '.md' || ext === '.txt' || ext === '.markdown';

  if (isText) {
    const headerPrefix = buffer.subarray(0, Math.min(buffer.length, 8));
    if (headerPrefix.indexOf('%PDF-') === 0) {
      throw createHttpError('此檔案內容實際為 PDF 格式，請將副檔名改為 .pdf 後重新上傳。', 400);
    }
    if (
      headerPrefix.length >= 4 &&
      headerPrefix[0] === 0x50 &&
      headerPrefix[1] === 0x4b &&
      headerPrefix[2] === 0x03 &&
      headerPrefix[3] === 0x04
    ) {
      throw createHttpError(
        '偵測到 ZIP 或 Office (.docx / .pptx) 壓縮格式檔頭，請改上傳 .pptx / .pdf / .md / .txt。',
        400
      );
    }

    const raw = stripControlChars(buffer.toString('utf8').replace(/^\uFEFF/, '')).trim();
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
      const sofficeOk = !forceSofficeUnavailable && Boolean(tools.soffice?.available && tools.soffice?.path);
      const gsOk = Boolean(tools.gs?.available && tools.gs?.path);

      if (sofficeOk && gsOk) {
        // Validate OOXML structure & Zip Bomb limits BEFORE passing buffer to LibreOffice
        const fullSlideDoc = extractPptxFromBuffer(buffer, decodedName, {
          enableVision: false,
          fullSlideMode: true,
        });
        const pdfBuffer = await convertPresentationToPdfBuffer(buffer, { ext: '.pptx' });
        return {
          ...fullSlideDoc,
          pptxVisionMode: 'full_slide',
          requestedPptxVisionMode: 'full_slide',
          visionFallbackWarning: null,
          pdfBuffer,
        };
      }

      const missingToolLabel = !sofficeOk
        ? 'LibreOffice（soffice）'
        : 'Ghostscript（gs）';
      const fallbackWarning = `本機未偵測到 ${missingToolLabel}，無法執行 PPTX 整頁渲染（full_slide），已自動安全退回「內嵌圖片萃取（embedded）」模式。`;
      const embeddedDoc = extractPptxFromBuffer(buffer, decodedName, {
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

    const embeddedDoc = extractPptxFromBuffer(buffer, decodedName, {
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
    const pdfBuffer = await convertPresentationToPdfBuffer(buffer, { ext: '.ppt' });
    const pdfDoc = await extractPdfDocument(pdfBuffer, decodedName, { enableVision });
    return {
      ...pdfDoc,
      format: 'ppt',
    };
  }

  if (isPdf) {
    return extractPdfDocument(buffer, decodedName, { enableVision });
  }

  throw createHttpError(
    `不支援的檔案格式「${ext || mimetype || '未知'}」，僅支援 .pptx、.ppt（需 soffice）、.pdf、.md、.txt`,
    400
  );
}

/**
 * Backward-compatible plain text extractor used by past-exam parsing and legacy callers.
 * @param {{ buffer: Buffer, originalname?: string, mimetype?: string }} file
 */
export async function extractTextFromBuffer(file) {
  const doc = await extractDocumentFromBuffer(file, { enableVision: false });
  return {
    text: doc.text,
    format: doc.format,
    pageCount: doc.pageCount,
    filename: doc.filename,
  };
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
