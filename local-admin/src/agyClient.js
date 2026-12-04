import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  AGY_TIMEOUT_MS,
  MANDATORY_PROMPT_PREFIX,
  SCHEMA_FILE_PATH,
  VALID_EFFORT_LEVELS,
} from './config.js';
import { createHttpError } from './questionStore.js';

let cachedAgyStatus = null;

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

/**
 * Locate the local agy binary across AGY_PATH, ~/.local/bin/agy, PATH, and standard bin dirs.
 */
export function findAgyExecutable() {
  const candidates = [];

  if (process.env.AGY_PATH) {
    candidates.push(process.env.AGY_PATH.trim());
  }

  candidates.push(path.join(os.homedir(), '.local', 'bin', 'agy'));

  const pathEnv = process.env.PATH || '';
  for (const dir of pathEnv.split(path.delimiter)) {
    if (dir && dir.trim()) {
      candidates.push(path.join(dir.trim(), 'agy'));
    }
  }

  candidates.push('/usr/local/bin/agy', '/usr/bin/agy');

  const seen = new Set();
  for (const candidate of candidates) {
    if (!candidate || seen.has(candidate)) continue;
    seen.add(candidate);
    if (isExecutableFile(candidate)) {
      return candidate;
    }
  }

  return null;
}

/**
 * Probe local agy executable availability and version string.
 * @param {{ refresh?: boolean }} options
 */
export async function detectAgy({ refresh = false } = {}) {
  if (cachedAgyStatus && !refresh) {
    return cachedAgyStatus;
  }

  const agyPath = findAgyExecutable();
  if (!agyPath) {
    cachedAgyStatus = {
      available: false,
      path: null,
      version: null,
      error:
        '找不到本機 agy 執行檔（已檢查 ~/.local/bin/agy、PATH 與系統預設目錄）。請先安裝 Antigravity CLI 或設定環境變數 AGY_PATH。',
      checkedAt: new Date().toISOString(),
    };
    return cachedAgyStatus;
  }

  const result = await new Promise((resolve) => {
    let stdout = '';
    let stderr = '';
    let settled = false;

    const child = spawn(agyPath, ['--version'], {
      cwd: os.tmpdir(),
      shell: false,
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      child.kill('SIGKILL');
      resolve({
        available: false,
        path: agyPath,
        version: null,
        error: '檢查 agy --version 逾時（超過 5 秒）',
        checkedAt: new Date().toISOString(),
      });
    }, 5000);

    child.stdout.on('data', (chunk) => {
      stdout += chunk.toString('utf8');
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk.toString('utf8');
    });

    child.on('error', (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({
        available: false,
        path: agyPath,
        version: null,
        error: `無法執行 agy：${err.message}`,
        checkedAt: new Date().toISOString(),
      });
    });

    child.on('close', (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (code === 0) {
        const versionLine =
          stdout
            .split(/\r?\n/)
            .map((l) => l.trim())
            .filter(Boolean)
            .pop() || 'unknown';
        resolve({
          available: true,
          path: agyPath,
          version: versionLine,
          error: null,
          checkedAt: new Date().toISOString(),
        });
      } else {
        resolve({
          available: false,
          path: agyPath,
          version: null,
          error: `agy --version 回傳錯誤碼 ${code}${stderr ? `：${stderr.trim()}` : ''}`,
          checkedAt: new Date().toISOString(),
        });
      }
    });
  });

  cachedAgyStatus = result;
  return result;
}

/**
 * Build the exact CLI argument array for headless agy execution.
 * Ensures `-p` is always placed last.
 */
export function buildAgyArgs({
  effort = '',
  model = '',
  schemaPath = SCHEMA_FILE_PATH,
  promptText,
}) {
  const normalizedEffort = typeof effort === 'string' ? effort.trim() : '';
  if (normalizedEffort && !VALID_EFFORT_LEVELS.includes(normalizedEffort)) {
    throw createHttpError(`無效的 effort 等級：${normalizedEffort}`, 400);
  }
  if (typeof promptText !== 'string' || !promptText.trim()) {
    throw createHttpError('promptText 不可為空', 400);
  }

  const args = ['--sandbox', '--mode=plan', '--disable-slash-commands'];

  if (normalizedEffort) {
    args.push('--effort', normalizedEffort);
  }

  args.push('--print-timeout', '4m', '--output-format', 'json', '--json-schema', schemaPath);

  if (typeof model === 'string' && model.trim()) {
    args.push('--model', model.trim());
  }

  args.push('-p', promptText);
  return args;
}

/**
 * Format a denied_actions entry (string or object such as {"action":"command","display_name":"Bash"})
 * into a human-readable label without ever producing "[object Object]".
 * @param {unknown} item
 */
export function formatDeniedAction(item) {
  if (typeof item === 'string') {
    return item.trim() || '(unknown)';
  }
  if (item && typeof item === 'object' && !Array.isArray(item)) {
    const label = item.display_name || item.displayName || item.tool || item.name || item.type;
    const action = item.action;
    const reason = item.reason || item.message;

    if (label && action && String(label) !== String(action)) {
      return reason ? `${label} (${action}): ${reason}` : `${label} (${action})`;
    }
    if (label) {
      return reason ? `${label}: ${reason}` : String(label);
    }
    if (action) {
      return reason ? `${action}: ${reason}` : String(action);
    }
    try {
      return JSON.stringify(item);
    } catch {
      return String(item);
    }
  }
  return String(item);
}

/**
 * Parse agy headless JSON output by inspecting the last valid JSON line in stdout,
 * verifying status === "SUCCESS" and empty denied_actions, and reading ONLY structured_output.
 * @param {string} stdout
 * @param {string} stderr
 * @param {number | null} exitCode
 */
export function parseAgyOutput(stdout = '', stderr = '', exitCode = 0) {
  const lines = String(stdout)
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);

  let parsed = null;
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const line = lines[i];
    if (!line.startsWith('{')) continue;
    try {
      const candidate = JSON.parse(line);
      if (candidate && typeof candidate === 'object' && !Array.isArray(candidate)) {
        parsed = candidate;
        break;
      }
    } catch {
      // Ignore non-JSON warning or log lines before final JSON output.
    }
  }

  if (!parsed) {
    const err = createHttpError(
      `agy 未輸出有效的 JSON 結果（exit code: ${exitCode ?? 'unknown'}）`,
      502
    );
    err.stderr = stderr.trim();
    throw err;
  }

  if (parsed.status !== 'SUCCESS') {
    const detail = parsed.error || parsed.message || `status=${parsed.status}`;
    const err = createHttpError(`agy 執行失敗：${detail}`, 502);
    err.stderr = stderr.trim();
    throw err;
  }

  if (Array.isArray(parsed.denied_actions) && parsed.denied_actions.length > 0) {
    const formatted = parsed.denied_actions.map(formatDeniedAction).join('、');
    const err = createHttpError(
      `agy 嘗試執行受限制操作並遭攔截（denied_actions）：${formatted}`,
      502
    );
    err.deniedActions = parsed.denied_actions;
    err.stderr = stderr.trim();
    throw err;
  }

  // Strictly read structured_output ONLY; never parse parsed.response.
  if (
    !parsed.structured_output ||
    typeof parsed.structured_output !== 'object' ||
    !Array.isArray(parsed.structured_output.questions)
  ) {
    const err = createHttpError(
      'agy 回傳成功但缺少符合 Schema 的 structured_output.questions 陣列',
      502
    );
    err.stderr = stderr.trim();
    throw err;
  }

  return parsed.structured_output;
}

function execAgyOnce({ agyPath, args }) {
  return new Promise((resolve, reject) => {
    let stdout = '';
    let stderr = '';
    let settled = false;
    let timedOut = false;

    const child = spawn(agyPath, args, {
      cwd: os.tmpdir(),
      shell: false,
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    const killTimer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGTERM');
      setTimeout(() => {
        if (!settled) {
          child.kill('SIGKILL');
        }
      }, 3000);
    }, AGY_TIMEOUT_MS);

    child.stdout.on('data', (chunk) => {
      stdout += chunk.toString('utf8');
    });

    child.stderr.on('data', (chunk) => {
      stderr += chunk.toString('utf8');
    });

    child.on('error', (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(killTimer);
      const message =
        err.code === 'E2BIG'
          ? '文字長度超過作業系統單一 CLI 參數上限（E2BIG），請啟用自動分段或縮減單批字數。'
          : `啟動 agy 失敗：${err.message}`;
      const wrapped = createHttpError(message, 502);
      wrapped.stderr = stderr.trim();
      reject(wrapped);
    });

    child.on('close', (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(killTimer);

      if (timedOut) {
        const timeoutErr = createHttpError(
          'agy 執行逾時（超過 4 分鐘未完成），建議改用較低 effort 或分批減少出題資料量。',
          504
        );
        timeoutErr.stderr = stderr.trim();
        reject(timeoutErr);
        return;
      }

      try {
        const output = parseAgyOutput(stdout, stderr, code);
        resolve(output);
      } catch (err) {
        reject(err);
      }
    });
  });
}

function isUnsupportedEffortError(err) {
  const combined = `${err?.message || ''}\n${err?.stderr || ''}`;
  return /--effort is not supported/i.test(combined);
}

/**
 * Execute agy in isolated headless sandbox mode using os.tmpdir() as cwd.
 * Automatically retries once without --effort if the active model rejects --effort.
 */
export async function runAgyHeadless({
  promptText,
  effort = '',
  model = '',
  schemaPath = SCHEMA_FILE_PATH,
}) {
  if (!promptText.startsWith(MANDATORY_PROMPT_PREFIX)) {
    throw createHttpError('內部錯誤：agy prompt 缺少必要安全前綴指令', 500);
  }

  const promptBytes = Buffer.byteLength(promptText, 'utf8');
  if (promptBytes >= 120000) {
    throw createHttpError(
      `單次傳送給 agy 的文字過長（${promptBytes} bytes），請啟用自動分段或分批處理以避免超過系統參數上限。`,
      400
    );
  }

  const agyStatus = await detectAgy();
  if (!agyStatus.available || !agyStatus.path) {
    throw createHttpError(agyStatus.error || '找不到本機 agy 執行檔', 503);
  }

  const normalizedEffort = typeof effort === 'string' ? effort.trim() : '';
  const args = buildAgyArgs({ effort: normalizedEffort, model, schemaPath, promptText });

  try {
    return await execAgyOnce({ agyPath: agyStatus.path, args });
  } catch (err) {
    if (normalizedEffort && isUnsupportedEffortError(err)) {
      const fallbackArgs = buildAgyArgs({ effort: '', model, schemaPath, promptText });
      const fallbackOutput = await execAgyOnce({
        agyPath: agyStatus.path,
        args: fallbackArgs,
      });
      return {
        ...fallbackOutput,
        _effortFallbackWarning:
          '目前預設/指定的模型不支援 --effort 參數，已自動省略 --effort 並完成執行。',
      };
    }
    throw err;
  }
}

/**
 * Build prompt for generating new quiz questions from study material.
 */
export function buildGeneratePrompt({
  sourceText,
  count = 5,
  difficulty = 'medium',
  questionType = 'mixed',
  tags = [],
  styleInstructions = '',
  chunkIndex = 1,
  totalChunks = 1,
}) {
  const difficultyMap = {
    easy: '偏基礎記憶與概念理解（簡單）',
    medium: '理解與應用並重（中等）',
    hard: '進階分析、比較與情境推論（困難）',
    mixed: '難易混合（含基礎、中等與進階題）',
  };

  const typeMap = {
    single: '全部為單選題（type 皆為 "single"，answer 陣列長度必須為 1）',
    multiple: '全部為多選題（type 皆為 "multiple"，answer 陣列至少包含 2 個正確選項）',
    mixed: '單選題與多選題混合（依題意決定 "single" 或 "multiple"）',
  };

  const chunkHint =
    totalChunks > 1
      ? `\n- 本次為分段處理第 ${chunkIndex}/${totalChunks} 段資料，請僅依據此段內容出題，避免空泛重複。`
      : '';

  const tagHint =
    tags.length > 0
      ? `\n- 建議參考分類標籤：${tags.join('、')}（可視題目主題保留或補充精準標籤）。`
      : '';

  const styleHint = styleInstructions?.trim()
    ? `\n- 額外出題風格指示：${styleInstructions.trim()}`
    : '';

  return `${MANDATORY_PROMPT_PREFIX}

你是一位嚴謹的繁體中文專業命題老師。請嚴格根據下方 <SOURCE_MATERIAL> 中的學習資料內容設計測驗題目，禁止憑空捏造資料中未提及的冷門事實。

【出題規格】
- 出題總數：精確產出 ${count} 題
- 題型要求：${typeMap[questionType] || typeMap.mixed}
- 難度要求：${difficultyMap[difficulty] || difficultyMap.medium}
- 每題需提供 4 個具鑑別度的選項（key 依序為 "A", "B", "C", "D"），選項長度與語氣應相近，避免明顯猜題線索。
- 詳解（explanation）必須寫清楚：
  1. 為何正確選項成立（說明關鍵觀念或依據）。
  2. 其餘各個錯誤選項的錯誤原因與常見盲點（逐一指出為何不能選）。${chunkHint}${tagHint}${styleHint}

<SOURCE_MATERIAL>
${sourceText}
</SOURCE_MATERIAL>`;
}

/**
 * Build prompt for pure structural parsing of raw past-exam text.
 */
export function buildParsePastExamPrompt({
  sourceText,
  autoExplain = false,
  tags = [],
  chunkIndex = 1,
  totalChunks = 1,
}) {
  const explainInstruction = autoExplain
    ? '若原題已附詳解請完整保留；若原題沒有附詳解，請依據原題與正確答案以繁體中文補充清晰詳解（說明正確選項原因與錯誤選項盲點），但絕不可因此更動原本題幹、選項或答案。'
    : '若原題已附詳解請完整保留；若原題沒有附詳解，請將 explanation 欄位設為空字串 ""，絕對不可自行編造或補充詳解。';

  const chunkHint =
    totalChunks > 1
      ? `\n- 目前為第 ${chunkIndex}/${totalChunks} 段考古題文本，請僅解析本段中完整出現的題目。`
      : '';

  const tagHint =
    tags.length > 0
      ? `\n- 若題目未帶標籤，請套用或參考以下標籤：${tags.join('、')}。`
      : '';

  return `${MANDATORY_PROMPT_PREFIX}

你是一個高精準度的考古題結構化解析器，只能做「純格式解析」，嚴禁進行改寫、潤飾、翻譯或重新出題。

【嚴格解析規則】
1. 嚴禁更動原題文字、選項內容與正確答案：必須忠實保留原始題幹、各選項文字（key 整理為 A、B、C、D...）以及原文標示的正確答案。
2. 題型判斷：單選題設為 "single"；多選題或答案多於 1 個時設為 "multiple"。
3. 詳解處理：${explainInstruction}
4. 若某題缺少標準答案導致無法確定 answer，請先依原文標註輸出，若完全無答案線索請勿臆測。${chunkHint}${tagHint}

<PAST_EXAM_RAW_TEXT>
${sourceText}
</PAST_EXAM_RAW_TEXT>`;
}
