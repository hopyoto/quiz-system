import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export const HOST = '127.0.0.1';
export const PORT = Number(process.env.LOCAL_ADMIN_PORT) || 3001;

function parseExtraAllowedOrigins(rawValue) {
  if (typeof rawValue !== 'string' || !rawValue.trim()) {
    return [];
  }

  const origins = new Set();
  for (const part of rawValue.split(',')) {
    const entry = part.trim();
    if (!entry) continue;

    if (entry.includes('*')) {
      console.warn(
        `[local-admin] 忽略無效的 LOCAL_ADMIN_EXTRA_ORIGINS 項目（禁止萬用字元 *）：${entry}`
      );
      continue;
    }

    let parsed;
    try {
      parsed = new URL(entry);
    } catch {
      console.warn(
        `[local-admin] 忽略無效的 LOCAL_ADMIN_EXTRA_ORIGINS 項目（URL 格式無效）：${entry}`
      );
      continue;
    }

    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      console.warn(
        `[local-admin] 忽略無效的 LOCAL_ADMIN_EXTRA_ORIGINS 項目（僅允許 http: 或 https:）：${entry}`
      );
      continue;
    }

    if (
      !parsed.host ||
      parsed.host.includes('*') ||
      parsed.username ||
      parsed.password ||
      parsed.pathname !== '/' ||
      parsed.search ||
      parsed.hash ||
      parsed.origin !== entry.toLowerCase()
    ) {
      console.warn(
        `[local-admin] 忽略無效的 LOCAL_ADMIN_EXTRA_ORIGINS 項目（必須為精確 Origin，不可含路徑、查詢參數或 Hash）：${entry}`
      );
      continue;
    }

    origins.add(parsed.origin);
  }

  return Array.from(origins);
}

export const EXTRA_ALLOWED_ORIGINS = parseExtraAllowedOrigins(
  process.env.LOCAL_ADMIN_EXTRA_ORIGINS
);

export const REPO_ROOT_PATH = path.resolve(__dirname, '../..');
export const QUESTIONS_REL_GIT_PATH = 'web/public/data/questions.json';

export const QUESTIONS_FILE_PATH = path.resolve(
  REPO_ROOT_PATH,
  QUESTIONS_REL_GIT_PATH
);

export const SCHEMA_FILE_PATH = path.resolve(__dirname, '../question-schema.json');

// Persistent local-only state directory (gitignored, never exposed to /web)
export const STATE_DIR_PATH = process.env.LOCAL_ADMIN_STATE_DIR
  ? path.resolve(process.env.LOCAL_ADMIN_STATE_DIR)
  : path.resolve(__dirname, '../.state');
export const STATE_UPLOADS_DIR = path.join(STATE_DIR_PATH, 'uploads');
export const STATE_TMP_UPLOADS_DIR = path.join(STATE_DIR_PATH, 'tmp-uploads');
export const STATE_INBOX_DIR = path.join(STATE_DIR_PATH, 'inbox');
export const MATERIALS_FILE_PATH = path.join(STATE_DIR_PATH, 'materials.json');
export const JOBS_FILE_PATH = path.join(STATE_DIR_PATH, 'jobs.json');
export const REVIEW_QUEUE_FILE_PATH = path.join(STATE_DIR_PATH, 'review-queue.json');
export const SCHEDULER_FILE_PATH = path.join(STATE_DIR_PATH, 'scheduler.json');

export const DEFAULT_MAX_UPLOAD_MB = 1024; // Default 1 GB (streaming disk-backed upload & inbox import)

export function resolveMaxUploadFileBytes(env = process.env) {
  const rawBytes = env?.LOCAL_ADMIN_MAX_UPLOAD_BYTES;
  if (typeof rawBytes === 'string' && rawBytes.trim()) {
    const parsedBytes = Number(rawBytes.trim());
    if (
      Number.isFinite(parsedBytes) &&
      parsedBytes >= 1024 &&
      parsedBytes <= 4 * 1024 * 1024 * 1024
    ) {
      return Math.round(parsedBytes);
    }
    console.warn(
      `[local-admin] 忽略無效的 LOCAL_ADMIN_MAX_UPLOAD_BYTES 設定（須為 1 KB–4 GB 正整數）：${rawBytes}`
    );
  }

  const rawMb = env?.LOCAL_ADMIN_MAX_UPLOAD_MB;
  if (typeof rawMb === 'string' && rawMb.trim()) {
    const parsedMb = Number(rawMb.trim());
    if (Number.isFinite(parsedMb) && parsedMb > 0 && parsedMb <= 4096) {
      return Math.round(parsedMb * 1024 * 1024);
    }
    console.warn(
      `[local-admin] 忽略無效的 LOCAL_ADMIN_MAX_UPLOAD_MB 設定（須為 >0 且 <=4096 之數值）：${rawMb}`
    );
  }

  return DEFAULT_MAX_UPLOAD_MB * 1024 * 1024;
}

export function formatBytesAsMbLabel(bytes) {
  const num = Number(bytes);
  if (!Number.isFinite(num) || num <= 0) return `${DEFAULT_MAX_UPLOAD_MB} MB`;
  if (num < 1024 * 1024) {
    const kb = Math.round((num / 1024) * 10) / 10;
    return Number.isInteger(kb) ? `${kb} KB` : `${kb.toFixed(1)} KB`;
  }
  const mb = num / (1024 * 1024);
  const rounded = Math.round(mb * 10) / 10;
  return Number.isInteger(rounded) ? `${rounded} MB` : `${rounded.toFixed(1)} MB`;
}

export function resolveBoundedIntEnv(
  rawValue,
  defaultValue,
  { min = 1, max = Number.MAX_SAFE_INTEGER, name = 'ENV' } = {}
) {
  if (typeof rawValue !== 'string' || !rawValue.trim()) {
    return defaultValue;
  }
  const parsed = Number(rawValue.trim());
  if (Number.isFinite(parsed) && parsed >= min && parsed <= max) {
    return Math.round(parsed);
  }
  console.warn(`[local-admin] 忽略無效的 ${name} 設定（須介於 ${min}–${max}）：${rawValue}`);
  return defaultValue;
}

export const MAX_UPLOAD_FILE_BYTES = resolveMaxUploadFileBytes(); // Default 1024 MB (env-overridable)
export const MAX_UPLOAD_FILE_MB =
  Math.round((MAX_UPLOAD_FILE_BYTES / (1024 * 1024)) * 100) / 100;
export const MAX_UPLOAD_SIZE_LABEL = formatBytesAsMbLabel(MAX_UPLOAD_FILE_BYTES);
export const MAX_STRUCTURED_IMPORT_BYTES = 20 * 1024 * 1024; // 20 MB independent cap for CSV / JSON structured import

// Chunked upload limits (<= 8 MB per chunk by default to stay well below VS Code Dev Tunnels' 16 MB hard cap;
// env-overridable for low-memory testing without allocating large buffers)
export const MAX_UPLOAD_CHUNK_BYTES = resolveBoundedIntEnv(
  process.env.LOCAL_ADMIN_MAX_CHUNK_BYTES,
  8 * 1024 * 1024,
  { min: 16 * 1024, max: 16 * 1024 * 1024, name: 'LOCAL_ADMIN_MAX_CHUNK_BYTES' }
);
export const DEFAULT_UPLOAD_CHUNK_BYTES = Math.min(
  MAX_UPLOAD_CHUNK_BYTES,
  resolveBoundedIntEnv(
    process.env.LOCAL_ADMIN_DEFAULT_CHUNK_BYTES,
    5 * 1024 * 1024,
    { min: 16 * 1024, max: 16 * 1024 * 1024, name: 'LOCAL_ADMIN_DEFAULT_CHUNK_BYTES' }
  )
);
export const CHUNK_UPLOAD_SWITCH_BYTES = Math.min(
  MAX_UPLOAD_CHUNK_BYTES,
  MAX_UPLOAD_FILE_BYTES,
  resolveBoundedIntEnv(
    process.env.LOCAL_ADMIN_CHUNK_SWITCH_BYTES,
    8 * 1024 * 1024,
    { min: 16 * 1024, max: 16 * 1024 * 1024, name: 'LOCAL_ADMIN_CHUNK_SWITCH_BYTES' }
  )
);
export const MAX_UPLOAD_TOTAL_CHUNKS = 1024;
export const ORPHAN_TMP_UPLOAD_MAX_AGE_MS = 60 * 60 * 1000; // 1 hour orphan cleanup TTL

// PPTX fflate extraction & Zip Bomb defense limits (defaults preserved; env-overridable for low-memory tests)
export const MAX_PPTX_ENTRIES = resolveBoundedIntEnv(
  process.env.LOCAL_ADMIN_MAX_PPTX_ENTRIES,
  1500,
  { min: 10, max: 10000, name: 'LOCAL_ADMIN_MAX_PPTX_ENTRIES' }
);
export const MAX_PPTX_UNCOMPRESSED_BYTES = resolveBoundedIntEnv(
  process.env.LOCAL_ADMIN_MAX_PPTX_UNCOMPRESSED_BYTES,
  500 * 1024 * 1024,
  { min: 256 * 1024, max: 2 * 1024 * 1024 * 1024, name: 'LOCAL_ADMIN_MAX_PPTX_UNCOMPRESSED_BYTES' }
); // 500 MB extracted XML + images cap (after skipping A/V media)
export const MAX_PPTX_ARCHIVE_TOTAL_BYTES = 1024 * 1024 * 1024; // 1 GB total archive uncompressed cap for full_slide LibreOffice
export const MAX_PPTX_SINGLE_XML_BYTES = resolveBoundedIntEnv(
  process.env.LOCAL_ADMIN_MAX_PPTX_SINGLE_XML_BYTES,
  15 * 1024 * 1024,
  { min: 64 * 1024, max: 100 * 1024 * 1024, name: 'LOCAL_ADMIN_MAX_PPTX_SINGLE_XML_BYTES' }
); // 15 MB max single XML / .rels entry
export const PPTX_ZIP_BOMB_RATIO_CHECK_MIN_BYTES = resolveBoundedIntEnv(
  process.env.LOCAL_ADMIN_PPTX_RATIO_CHECK_MIN_BYTES,
  20 * 1024 * 1024,
  { min: 64 * 1024, max: 500 * 1024 * 1024, name: 'LOCAL_ADMIN_PPTX_RATIO_CHECK_MIN_BYTES' }
); // Check aggregate compression ratio when > 20 MB
export const PPTX_ENTRY_RATIO_CHECK_MIN_BYTES = resolveBoundedIntEnv(
  process.env.LOCAL_ADMIN_PPTX_ENTRY_RATIO_MIN_BYTES,
  5 * 1024 * 1024,
  { min: 32 * 1024, max: 200 * 1024 * 1024, name: 'LOCAL_ADMIN_PPTX_ENTRY_RATIO_MIN_BYTES' }
); // Check single-entry compression ratio when >= 5 MB
export const MAX_PPTX_COMPRESSION_RATIO = 80; // Reject > 80x expansion ratio as Zip Bomb
export const SOFFICE_CONVERT_TIMEOUT_MS = resolveBoundedIntEnv(
  process.env.LOCAL_ADMIN_SOFFICE_TIMEOUT_MS,
  180000,
  { min: 50, max: 30 * 60 * 1000, name: 'LOCAL_ADMIN_SOFFICE_TIMEOUT_MS' }
); // 180s headless conversion timeout for large decks
export const GS_RENDER_TIMEOUT_MS = resolveBoundedIntEnv(
  process.env.LOCAL_ADMIN_GS_TIMEOUT_MS,
  45000,
  { min: 50, max: 15 * 60 * 1000, name: 'LOCAL_ADMIN_GS_TIMEOUT_MS' }
); // 45s per-page Ghostscript PNG render timeout
export const ZIP_TOOL_TIMEOUT_MS = resolveBoundedIntEnv(
  process.env.LOCAL_ADMIN_ZIP_TIMEOUT_MS,
  120000,
  { min: 500, max: 15 * 60 * 1000, name: 'LOCAL_ADMIN_ZIP_TIMEOUT_MS' }
); // 120s timeout for streaming zipinfo / unzip / zip media-stripping
export const GS_RENDER_DPI = resolveBoundedIntEnv(
  process.env.LOCAL_ADMIN_GS_DPI,
  120,
  { min: 72, max: 200, name: 'LOCAL_ADMIN_GS_DPI' }
); // 120 DPI: crisp medical diagrams/tables without inflating vision token cost
export const MIN_EMBEDDED_IMAGE_BYTES = 3 * 1024; // Filter decorative icons < 3 KB
export const MAX_VISION_IMAGE_BYTES = resolveBoundedIntEnv(
  process.env.LOCAL_ADMIN_MAX_VISION_IMAGE_BYTES,
  4 * 1024 * 1024,
  { min: 64 * 1024, max: 20 * 1024 * 1024, name: 'LOCAL_ADMIN_MAX_VISION_IMAGE_BYTES' }
); // 4 MB cap per single vision image sent to agy (prevents vision token/RAM spikes)
export const REPEATED_IMAGE_SLIDE_RATIO = 0.5; // Filter logos/backgrounds appearing on > 50% of slides
export const MAX_VISION_IMAGES_PER_BATCH = 6;
export const MAX_PAST_EXAM_REF_CHARS = 8000;

export const MAX_DIRECT_CHARS = 15000;
export const CHUNK_TARGET_CHARS = 12000;
export const CHUNK_MAX_UTF8_BYTES = 85000;
export const MAX_CHUNKS = 16;
export const MAX_MATERIAL_CHUNKS = 120;
export const MAX_QUESTIONS_PER_BATCH = 5;
export const MAX_BATCHES_PER_REQUEST = 8;
export const MAX_PROMPT_UTF8_BYTES = 120000;
export const MAX_AGY_OUTPUT_BYTES = 10 * 1024 * 1024;
export const MAX_AGY_STDERR_BYTES = 64 * 1024;
export const MAX_STYLE_INSTRUCTIONS_CHARS = 1000;
export const MAX_TAGS_COUNT = 20;
export const MAX_TAG_LENGTH = 40;
export const MAX_SOURCE_LABEL_CHARS = 120;
export const AGY_PRINT_TIMEOUT = '10m';
export const AGY_TIMEOUT_MS = resolveBoundedIntEnv(
  process.env.LOCAL_ADMIN_AGY_TIMEOUT_MS,
  630000,
  { min: 50, max: 60 * 60 * 1000, name: 'LOCAL_ADMIN_AGY_TIMEOUT_MS' }
);
export const AGY_MODELS_TIMEOUT_MS = 15000;
export const AGY_USAGE_TIMEOUT_MS = 15000;
export const MAX_REQUEST_DURATION_MS = 86 * 60 * 1000;
export const SERVER_SOCKET_TIMEOUT_MS = 90 * 60 * 1000;

export const VALID_EFFORT_LEVELS = ['low', 'medium', 'high'];
export const VALID_DIFFICULTIES = [
  'high_block',
  'standard',
  'vignette_hard',
  'easy',
  'medium',
  'hard',
  'mixed',
];
export const VALID_SCHEDULER_INTERVAL_HOURS = [1, 2, 4, 6, 12];
export const DEFAULT_MIN_QUOTA_PERCENT = 15;
export const MAX_MIN_QUOTA_PERCENT = 80;
export const VALID_PPTX_VISION_MODES = ['embedded', 'full_slide'];
export const MAX_PUBLISH_NOTE_CHARS = 80;
export const GIT_COMMAND_TIMEOUT_MS = 45000;
export const VALID_MODEL_ID_REGEX = /^[a-z0-9][a-z0-9._:/-]{1,79}$/i;

export const MANDATORY_TEXT_PROMPT_PREFIX =
  'Do not call any tools, read files, or run shell commands. Output only valid JSON matching the schema.';
export const MANDATORY_PROMPT_PREFIX = MANDATORY_TEXT_PROMPT_PREFIX;

export const MANDATORY_VISION_PROMPT_PREFIX =
  'Use read_file ONLY to inspect the listed image files in the current working directory. Do not run shell commands, do not write files, and do not access parent directories. Output only valid JSON matching the schema.';
