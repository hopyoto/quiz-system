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

export const MAX_DIRECT_CHARS = 35000;
export const CHUNK_TARGET_CHARS = 28000;
export const CHUNK_MAX_UTF8_BYTES = 85000;
export const MAX_CHUNKS = 10;
export const AGY_TIMEOUT_MS = 255000;

export const VALID_EFFORT_LEVELS = ['low', 'medium', 'high'];

export const MANDATORY_PROMPT_PREFIX =
  'Do not call any tools, read files, or run shell commands. Output only valid JSON matching the schema.';
