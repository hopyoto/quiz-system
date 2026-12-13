import { execFile } from 'node:child_process';
import { redactLocalPaths, redactSensitiveText } from './agyClient.js';
import {
  GIT_COMMAND_TIMEOUT_MS,
  MAX_PUBLISH_NOTE_CHARS,
  QUESTIONS_FILE_PATH,
  QUESTIONS_REL_GIT_PATH,
  REPO_ROOT_PATH,
} from './config.js';
import {
  createHttpError,
  readQuestionBank,
  validateQuestionBank,
  withQuestionBankLock,
} from './questionStore.js';

let publishInProgress = false;

export function isPublishBusy() {
  return publishInProgress;
}

function maskGitMessage(text = '') {
  return redactLocalPaths(redactSensitiveText(String(text ?? ''))).trim();
}

/**
 * Execute a fixed git argument array with shell: false and interactive prompts disabled.
 * @param {string[]} args
 * @param {{ cwd?: string, timeoutMs?: number, allowNonZero?: boolean }} options
 * @returns {Promise<{ code: number, stdout: string, stderr: string }>}
 */
function runGit(
  args,
  { cwd = REPO_ROOT_PATH, timeoutMs = GIT_COMMAND_TIMEOUT_MS, allowNonZero = false } = {}
) {
  return new Promise((resolve, reject) => {
    execFile(
      'git',
      args,
      {
        cwd,
        shell: false,
        timeout: timeoutMs,
        maxBuffer: 2 * 1024 * 1024,
        env: {
          ...process.env,
          GIT_TERMINAL_PROMPT: '0',
          LC_ALL: 'C.UTF-8',
        },
      },
      (err, stdout = '', stderr = '') => {
        if (!err) {
          resolve({ code: 0, stdout: String(stdout), stderr: String(stderr) });
          return;
        }

        const exitCode = typeof err.code === 'number' ? err.code : 1;
        if (allowNonZero && !err.killed) {
          resolve({
            code: exitCode,
            stdout: String(stdout),
            stderr: String(stderr),
          });
          return;
        }

        const detail = maskGitMessage(stderr || stdout || err.message);
        if (err.killed) {
          reject(createHttpError('執行 Git 指令逾時，請檢查網路連線或遠端憑證狀態', 504));
          return;
        }
        reject(
          createHttpError(
            `Git 指令執行失敗（git ${args[0] || ''}）${detail ? `：${detail}` : ''}`,
            500
          )
        );
      }
    );
  });
}

function splitNonEmptyLines(text = '') {
  return String(text)
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
}

/**
 * Sanitize optional user commit note: strip control chars, ban leading '-', limit to 80 chars,
 * or default to `chore(bank): update questions.json (N questions)`.
 * @param {unknown} rawNote
 * @param {number} questionCount
 */
export function buildSafePublishCommitMessage(rawNote, questionCount) {
  const raw = typeof rawNote === 'string' ? rawNote : '';
  const cleaned = raw
    .replace(/[\x00-\x1F\x7F]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^-+/, '')
    .trim();

  if (cleaned.length > MAX_PUBLISH_NOTE_CHARS) {
    throw createHttpError(
      `自訂發布備註不可超過 ${MAX_PUBLISH_NOTE_CHARS} 字元（目前 ${cleaned.length} 字元）`,
      400
    );
  }

  if (!cleaned) {
    return `chore(bank): update questions.json (${questionCount} questions)`;
  }
  return cleaned;
}

/**
 * Read-only inspection of repository branch, staged files, uncommitted question-bank changes,
 * unpushed commits ahead of origin/main, and question bank validity.
 * @param {{ repoRoot?: string, questionsFilePath?: string, targetRelPath?: string }} options
 */
export async function inspectPublishStatus({
  repoRoot = REPO_ROOT_PATH,
  questionsFilePath = QUESTIONS_FILE_PATH,
  targetRelPath = QUESTIONS_REL_GIT_PATH,
} = {}) {
  let questionCount = 0;
  let updatedAt = null;
  let bankValid = false;
  let bankErrors = [];

  try {
    const bank = await readQuestionBank(questionsFilePath);
    const check = validateQuestionBank(bank);
    questionCount = Array.isArray(bank?.questions) ? bank.questions.length : 0;
    updatedAt = bank?.updatedAt || null;
    bankValid = check.valid;
    bankErrors = check.errors || [];
  } catch (err) {
    bankValid = false;
    bankErrors = [maskGitMessage(err instanceof Error ? err.message : String(err))];
  }

  const branchRes = await runGit(['symbolic-ref', '--quiet', '--short', 'HEAD'], {
    cwd: repoRoot,
    allowNonZero: true,
  });
  const isDetachedHead = branchRes.code !== 0;
  const branch = isDetachedHead ? null : branchRes.stdout.trim() || null;

  const [unmergedRes, stagedRes, questionPorcelainRes, originRefRes] = await Promise.all([
    runGit(['ls-files', '-u'], { cwd: repoRoot }),
    runGit(['diff', '--cached', '--name-only'], { cwd: repoRoot }),
    runGit(['status', '--porcelain', '--', targetRelPath], { cwd: repoRoot }),
    runGit(['rev-parse', '--verify', '--quiet', 'origin/main'], {
      cwd: repoRoot,
      allowNonZero: true,
    }),
  ]);

  const hasMergeConflicts =
    splitNonEmptyLines(unmergedRes.stdout).length > 0 ||
    /^(UU|AA|DD|AU|UA|DU|UD)\s/m.test(questionPorcelainRes.stdout);

  const stagedFiles = splitNonEmptyLines(stagedRes.stdout);
  const otherStagedFiles = stagedFiles.filter((f) => f !== targetRelPath);
  const hasWorkingChanges = splitNonEmptyLines(questionPorcelainRes.stdout).length > 0;

  let hasOriginMain = originRefRes.code === 0;
  let aheadCount = 0;
  let behindCount = 0;
  let hasUnpushedQuestionCommits = false;
  let otherAheadFiles = [];

  if (hasOriginMain) {
    const revListRes = await runGit(
      ['rev-list', '--left-right', '--count', 'origin/main...HEAD'],
      { cwd: repoRoot, allowNonZero: true }
    );
    if (revListRes.code === 0) {
      const parts = revListRes.stdout.trim().split(/\s+/);
      behindCount = Number(parts[0]) || 0;
      aheadCount = Number(parts[1]) || 0;
    }
    if (aheadCount > 0) {
      const diffAheadRes = await runGit(['diff', '--name-only', 'origin/main..HEAD'], {
        cwd: repoRoot,
        allowNonZero: true,
      });
      if (diffAheadRes.code === 0) {
        const aheadFiles = splitNonEmptyLines(diffAheadRes.stdout);
        hasUnpushedQuestionCommits = aheadFiles.includes(targetRelPath);
        otherAheadFiles = aheadFiles.filter((f) => f !== targetRelPath);
      }
    }
  }

  const hasUnpublishedChanges = Boolean(hasWorkingChanges || hasUnpushedQuestionCommits);
  const blockingReasons = [];

  if (isDetachedHead || branch !== 'main') {
    blockingReasons.push(
      `目前分支為「${branch || 'detached HEAD'}」，僅允許於 main 分支執行一鍵題庫發布`
    );
  }
  if (hasMergeConflicts) {
    blockingReasons.push('偵測到尚未解決的 Git 合併衝突，請先於終端機排解衝突');
  }
  if (otherStagedFiles.length > 0) {
    blockingReasons.push(
      `Git 暫存區（staged）包含非題庫檔案（${otherStagedFiles.slice(0, 5).join(', ')}），為防止誤推程式碼已阻擋發布`
    );
  }
  if (!bankValid) {
    blockingReasons.push(`題庫檔案格式驗證未通過：${bankErrors.slice(0, 3).join('；')}`);
  }
  if (aheadCount > 0 && otherAheadFiles.length > 0) {
    blockingReasons.push(
      `本地尚有非題庫檔案的未推送提交（${otherAheadFiles.slice(0, 5).join(', ')}），為防止一併誤推程式碼請改由終端機手動推送`
    );
  }

  const canPublish =
    blockingReasons.length === 0 && hasUnpublishedChanges && !publishInProgress;

  return {
    branch,
    isDetachedHead,
    hasMergeConflicts,
    targetFile: targetRelPath,
    questionCount,
    updatedAt,
    bankValid,
    bankErrors,
    hasWorkingChanges,
    hasUnpushedQuestionCommits,
    hasUnpublishedChanges,
    hasOriginMain,
    aheadCount,
    behindCount,
    stagedFiles,
    otherStagedFiles,
    otherAheadFiles,
    isPublishing: publishInProgress,
    canPublish,
    blockingReasons,
    defaultCommitMessage: `chore(bank): update questions.json (${questionCount} questions)`,
    checkedAt: new Date().toISOString(),
  };
}

/**
 * Controlled one-click publish of web/public/data/questions.json to origin/main.
 * Strictly blocks non-main branches, staged non-bank files, invalid schema, and empty commits.
 * Protected by an independent mutex separate from the agy scheduler worker lock.
 * @param {{ note?: string, repoRoot?: string, questionsFilePath?: string, targetRelPath?: string }} options
 */
export async function publishQuestionsBank({
  note = '',
  repoRoot = REPO_ROOT_PATH,
  questionsFilePath = QUESTIONS_FILE_PATH,
  targetRelPath = QUESTIONS_REL_GIT_PATH,
} = {}) {
  if (publishInProgress) {
    throw createHttpError('目前已有題庫發布任務正在進行中，請勿重複點擊', 409);
  }

  publishInProgress = true;
  try {
    // Share the question-bank write lock across inspect -> git add -> git commit
    // so concurrent bank mutations cannot race with staging/committing questions.json.
    // Network git push remains outside the bank lock (still protected by publishInProgress).
    const { status, commitMessage, committed } = await withQuestionBankLock(async () => {
      const lockedStatus = await inspectPublishStatus({
        repoRoot,
        questionsFilePath,
        targetRelPath,
      });

      if (lockedStatus.isDetachedHead || lockedStatus.branch !== 'main') {
        throw createHttpError(
          `拒絕發布：目前分支為「${lockedStatus.branch || 'detached HEAD'}」，僅允許在 main 分支發布題庫`,
          400
        );
      }
      if (lockedStatus.hasMergeConflicts) {
        throw createHttpError('拒絕發布：偵測到尚未解決的 Git 合併衝突', 409);
      }
      if (lockedStatus.otherStagedFiles.length > 0) {
        throw createHttpError(
          `拒絕發布：Git 暫存區（staged）含有其他非題庫檔案（${lockedStatus.otherStagedFiles.slice(0, 5).join(', ')}），請先取消暫存以避免誤推程式碼`,
          409
        );
      }
      if (!lockedStatus.bankValid) {
        throw createHttpError(
          `拒絕發布：questions.json 結構驗證失敗（${lockedStatus.bankErrors.slice(0, 3).join('；')}）`,
          400
        );
      }
      if (lockedStatus.aheadCount > 0 && lockedStatus.otherAheadFiles.length > 0) {
        throw createHttpError(
          `拒絕發布：本地含有非題庫檔案的未推送提交（${lockedStatus.otherAheadFiles.slice(0, 5).join(', ')}），請改於終端機手動確認推送`,
          409
        );
      }
      if (!lockedStatus.hasUnpublishedChanges) {
        throw createHttpError(
          `目前 ${targetRelPath} 沒有未提交或未推送的變更，已拒絕空提交`,
          400
        );
      }

      const safeCommitMessage = buildSafePublishCommitMessage(note, lockedStatus.questionCount);
      let didCommit = false;

      if (lockedStatus.hasWorkingChanges) {
        await runGit(['add', '--', targetRelPath], { cwd: repoRoot });

        // Double-check staged files right before committing
        const verifyStaged = await runGit(['diff', '--cached', '--name-only'], {
          cwd: repoRoot,
        });
        const stagedNow = splitNonEmptyLines(verifyStaged.stdout);
        const unexpected = stagedNow.filter((f) => f !== targetRelPath);
        if (unexpected.length > 0) {
          throw createHttpError(
            `安全攔截：暫存區出現非預期檔案（${unexpected.join(', ')}），已中止提交`,
            409
          );
        }
        if (!stagedNow.includes(targetRelPath)) {
          throw createHttpError('暫存後未偵測到實質題庫內容差異，已取消空提交', 400);
        }

        await runGit(['commit', '-m', safeCommitMessage], { cwd: repoRoot });
        didCommit = true;
      }

      return {
        status: lockedStatus,
        commitMessage: safeCommitMessage,
        committed: didCommit,
      };
    });

    await runGit(['push', 'origin', 'main'], { cwd: repoRoot });

    const headRes = await runGit(['rev-parse', '--short', 'HEAD'], {
      cwd: repoRoot,
      allowNonZero: true,
    });
    const commitSha = headRes.code === 0 ? headRes.stdout.trim() : null;
    const updatedStatus = await inspectPublishStatus({
      repoRoot,
      questionsFilePath,
      targetRelPath,
    });

    return {
      published: true,
      committed,
      pushed: true,
      commitSha,
      commitMessage,
      questionCount: status.questionCount,
      message: '已成功提交並推送 questions.json 至 origin/main，約 1–2 分鐘後 GitHub Pages 公開練習站將自動完成更新。',
      status: updatedStatus,
    };
  } catch (err) {
    const code = Number(err?.statusCode) || 500;
    throw createHttpError(
      maskGitMessage(err instanceof Error ? err.message : String(err)) || '題庫發布失敗',
      code
    );
  } finally {
    publishInProgress = false;
  }
}
