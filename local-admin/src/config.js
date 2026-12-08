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
export const MATERIALS_FILE_PATH = path.join(STATE_DIR_PATH, 'materials.json');
export const JOBS_FILE_PATH = path.join(STATE_DIR_PATH, 'jobs.json');
export const REVIEW_QUEUE_FILE_PATH = path.join(STATE_DIR_PATH, 'review-queue.json');
export const SCHEDULER_FILE_PATH = path.join(STATE_DIR_PATH, 'scheduler.json');

export const MAX_UPLOAD_FILE_BYTES = 50 * 1024 * 1024; // 50 MB for image-heavy medical slide decks
export const MAX_PPTX_ENTRIES = 1500;
export const MAX_PPTX_UNCOMPRESSED_BYTES = 80 * 1024 * 1024; // 80 MB Zip Bomb defense
export const MIN_EMBEDDED_IMAGE_BYTES = 3 * 1024; // Filter decorative icons < 3 KB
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
export const AGY_TIMEOUT_MS = 630000;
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
