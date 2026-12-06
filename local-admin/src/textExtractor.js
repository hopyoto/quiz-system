import path from 'node:path';
import {
  CHUNK_MAX_UTF8_BYTES,
  CHUNK_TARGET_CHARS,
  MAX_DIRECT_CHARS,
} from './config.js';
import { createHttpError } from './questionStore.js';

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

/**
 * Extract plain text from an uploaded PDF, Markdown, or TXT buffer.
 * @param {{ buffer: Buffer, originalname?: string, mimetype?: string }} file
 */
export async function extractTextFromBuffer({ buffer, originalname = '', mimetype = '' }) {
  if (!buffer || !Buffer.isBuffer(buffer)) {
    throw createHttpError('未收到有效的檔案內容', 400);
  }

  const decodedName = decodeUploadFilename(originalname);
  const ext = path.extname(decodedName).toLowerCase();
  const isPdf = ext === '.pdf' || mimetype === 'application/pdf';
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
        '偵測到 ZIP 或 Word (.docx / .pptx) 壓縮格式檔頭，請先匯出為 .pdf、.md 或純文字 .txt。',
        400
      );
    }

    const raw = stripControlChars(buffer.toString('utf8').replace(/^\uFEFF/, ''));
    return {
      text: raw.trim(),
      format: ext.replace('.', '') || 'txt',
      pageCount: null,
      filename: decodedName,
    };
  }

  if (isPdf) {
    // L9 Defense: Verify %PDF- magic header within the first 1024 bytes before invoking pdfjs.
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
    const pages = [];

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

      const pageText = lines.join('\n').replace(/[ \t]+\n/g, '\n').trim();
      if (pageText) {
        pages.push(`--- 第 ${pageNum} 頁 ---\n${pageText}`);
      }
    }

    const combined = stripControlChars(pages.join('\n\n')).trim();
    if (!combined) {
      throw createHttpError(
        'PDF 檔案中無法萃取出任何文字（可能為純掃描圖片 PDF，請先進行 OCR 或改貼純文字）。',
        400
      );
    }

    return {
      text: combined,
      format: 'pdf',
      pageCount: pdf.numPages,
      filename: decodedName,
    };
  }

  throw createHttpError(
    `不支援的檔案格式「${ext || mimetype || '未知'}」，僅支援 .pdf、.md、.txt`,
    400
  );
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
