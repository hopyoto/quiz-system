import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export const HOST = '127.0.0.1';
export const PORT = Number(process.env.LOCAL_ADMIN_PORT) || 3001;

export const QUESTIONS_FILE_PATH = path.resolve(
  __dirname,
  '../../web/public/data/questions.json'
);

export const SCHEMA_FILE_PATH = path.resolve(__dirname, '../question-schema.json');

export const MAX_DIRECT_CHARS = 15000;
export const CHUNK_TARGET_CHARS = 12000;
export const CHUNK_MAX_UTF8_BYTES = 85000;
export const MAX_CHUNKS = 16;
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
export const MAX_REQUEST_DURATION_MS = 86 * 60 * 1000;
export const SERVER_SOCKET_TIMEOUT_MS = 90 * 60 * 1000;

export const VALID_EFFORT_LEVELS = ['low', 'medium', 'high'];
export const VALID_MODEL_ID_REGEX = /^[a-z0-9][a-z0-9._:/-]{1,79}$/i;

export const MANDATORY_PROMPT_PREFIX =
  'Do not call any tools, read files, or run shell commands. Output only valid JSON matching the schema.';
