import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fsSync from 'node:fs';
import fsp from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import test, { after, afterEach, before } from 'node:test';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const LOCAL_ADMIN_ROOT = path.resolve(__dirname, '..');
const TEST_STATE_DIR = path.join(
  LOCAL_ADMIN_ROOT,
  '.state',
  `test-bg-lifecycle-${process.pid}-${crypto.randomBytes(4).toString('hex')}`
);
const MOCK_AGY_SCRIPT = path.join(TEST_STATE_DIR, 'mock-agy.mjs');
const MOCK_AGY_META_FILE = path.join(TEST_STATE_DIR, 'mock-agy-proc.json');

// Isolate state directory & low-memory / fast-timeout test bounds before importing local-admin modules
process.env.LOCAL_ADMIN_STATE_DIR = TEST_STATE_DIR;
process.env.LOCAL_ADMIN_MAX_UPLOAD_BYTES = String(2 * 1024 * 1024); // 2 MB low-memory cap
process.env.LOCAL_ADMIN_AGY_TIMEOUT_MS = '650';
process.env.AGY_PATH = MOCK_AGY_SCRIPT;

const { PORT } = await import('../src/config.js');
const { detectAgy } = await import('../src/agyClient.js');
const { createHttpError } = await import('../src/questionStore.js');
const {
  abortActiveJobForShutdown,
  cancelActiveJob,
  isAgyWorkerBusy,
  resetSchedulerExecutorsForTest,
  setSchedulerExecutorsForTest,
  waitForActiveJobSettlement,
} = await import('../src/scheduler.js');
const { ensureStateDirectories } = await import('../src/stateStore.js');
const { app } = await import('../src/server.js');

let server = null;
let listenPort = 0;
let baseUrl = '';
const allowedHostHeader = `127.0.0.1:${PORT}`;
const trustedOriginHeader = `http://127.0.0.1:${PORT}`;

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
  } catch {
    return false;
  }
  if (process.platform === 'linux') {
    try {
      const stat = fsSync.readFileSync(`/proc/${pid}/stat`, 'utf8');
      const closeParen = stat.lastIndexOf(')');
      if (closeParen !== -1) {
        const stateChar = stat.slice(closeParen + 2).trim()[0];
        if (stateChar === 'Z' || stateChar === 'X') {
          return false;
        }
      }
    } catch {
      return false;
    }
  }
  return true;
}

async function waitUntilIdle(timeoutMs = 4000) {
  const deadline = Date.now() + timeoutMs;
  while (isAgyWorkerBusy()) {
    if (Date.now() > deadline) {
      throw new Error('Timed out waiting for background worker to become idle');
    }
    await sleep(20);
  }
  await waitForActiveJobSettlement(500);
}

function buildMockQuestionOutput(label = '喉部解剖與返喉神經支配') {
  return {
    questions: [
      {
        question: `關於「${label}」之臨床解剖敘述，下列何者最正確？`,
        type: 'single',
        options: [
          { key: 'A', text: '環甲肌（Cricothyroid muscle）由喉上神經外支支配' },
          { key: 'B', text: '環杓後肌由舌下神經支配' },
          { key: 'C', text: '聲帶感覺全部由舌咽神經支配' },
          { key: 'D', text: '返喉神經損傷不會影響發聲' },
        ],
        answer: ['A'],
        explanation:
          '環甲肌為唯一由喉上神經外支（External branch of superior laryngeal nerve）支配的喉內肌，其餘喉內肌皆由返喉神經支配。出處：Page 1',
        tags: ['耳鼻喉科', '解剖學'],
      },
      {
        question: `承「${label}」，雙側返喉神經完全麻痺最可能導致下列何種急性風險？`,
        type: 'single',
        options: [
          { key: 'A', text: '雙側聲帶處於旁正中位造成吸氣性喘鳴與上呼吸道阻塞' },
          { key: 'B', text: '雙側聲帶過度外展完全無法閉合但呼吸完全暢通' },
          { key: 'C', text: '舌前三分之二味覺完全喪失' },
          { key: 'D', text: '軟顎懸雍垂偏向健側' },
        ],
        answer: ['A'],
        explanation:
          '唯一負責打開聲門外展聲帶的環杓後肌（Posterior cricoarytenoid）失去支配，導致雙側聲帶停留在旁正中位引發急性呼吸道阻塞。出處：Page 2',
        tags: ['耳鼻喉科', '臨床醫學'],
      },
    ],
  };
}

/**
 * Low-level HTTP helper supporting optional immediate socket destruction right after receiving
 * response headers (or immediately after writing request bytes) to simulate proxy/client disconnects.
 */
function sendAdminRequest({
  method = 'GET',
  urlPath = '/api/health',
  headers = {},
  body = null,
  includeSecurityHeaders = true,
  destroySocketOnResponse = false,
}) {
  return new Promise((resolve, reject) => {
    const finalHeaders = {
      Host: allowedHostHeader,
      Connection: 'close',
      ...(includeSecurityHeaders
        ? {
            Origin: trustedOriginHeader,
            Referer: `${trustedOriginHeader}/`,
            'X-Local-Admin': '1',
          }
        : {}),
      ...headers,
    };

    const payloadBuf =
      body === null
        ? null
        : Buffer.isBuffer(body)
          ? body
          : Buffer.from(typeof body === 'string' ? body : JSON.stringify(body), 'utf8');

    if (payloadBuf && !finalHeaders['Content-Length']) {
      finalHeaders['Content-Length'] = String(payloadBuf.byteLength);
    }
    if (body !== null && !Buffer.isBuffer(body) && typeof body !== 'string' && !finalHeaders['Content-Type']) {
      finalHeaders['Content-Type'] = 'application/json';
    }

    const req = http.request(
      {
        hostname: '127.0.0.1',
        port: listenPort,
        path: urlPath,
        method,
        headers: finalHeaders,
      },
      (res) => {
        const chunks = [];
        res.on('data', (chunk) => {
          chunks.push(chunk);
          if (destroySocketOnResponse) {
            res.destroy();
            req.destroy();
          }
        });
        const finalize = () => {
          const rawText = Buffer.concat(chunks).toString('utf8');
          let json = null;
          try {
            json = rawText ? JSON.parse(rawText) : null;
          } catch {
            json = null;
          }
          resolve({
            status: res.statusCode || 0,
            headers: res.headers,
            text: rawText,
            json,
          });
        };
        res.on('end', finalize);
        res.on('close', finalize);
      }
    );

    req.on('error', (err) => {
      if (destroySocketOnResponse && (err.code === 'ECONNRESET' || err.message.includes('socket hang up'))) {
        return;
      }
      reject(err);
    });

    if (payloadBuf) {
      req.write(payloadBuf);
    }
    req.end();
  });
}

async function uploadSmallTextMaterial(title = 'mouth_tongue_larynx_Hou') {
  const boundary = `----QuizTestBoundary${crypto.randomBytes(6).toString('hex')}`;
  const textContent = [
    '--- [Page 1] ---',
    '口腔、舌部與喉部臨床解剖重點：環甲肌由喉上神經外支支配，負責拉緊聲帶提高音調。',
    '--- [Page 2] ---',
    '環杓後肌為唯一外展聲帶打開聲門之喉內肌，由返喉神經支配。',
  ].join('\n');

  const parts = [
    `--${boundary}\r\nContent-Disposition: form-data; name="title"\r\n\r\n${title}\r\n`,
    `--${boundary}\r\nContent-Disposition: form-data; name="sourceLabel"\r\n\r\n${title}\r\n`,
    `--${boundary}\r\nContent-Disposition: form-data; name="tags"\r\n\r\n耳鼻喉科,解剖\r\n`,
    `--${boundary}\r\nContent-Disposition: form-data; name="questionsPerBatch"\r\n\r\n2\r\n`,
    `--${boundary}\r\nContent-Disposition: form-data; name="enableVision"\r\n\r\nfalse\r\n`,
    `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${title}.txt"\r\nContent-Type: text/plain; charset=utf-8\r\n\r\n${textContent}\r\n`,
    `--${boundary}--\r\n`,
  ];
  const bodyBuf = Buffer.from(parts.join(''), 'utf8');

  const res = await sendAdminRequest({
    method: 'POST',
    urlPath: '/api/materials',
    headers: {
      'Content-Type': `multipart/form-data; boundary=${boundary}`,
    },
    body: bodyBuf,
  });

  assert.equal(res.status, 201, `Expected 201 on material upload, got ${res.status}: ${res.text}`);
  assert.ok(res.json?.material?.id);
  return res.json.material;
}

before(async () => {
  await fsp.mkdir(TEST_STATE_DIR, { recursive: true, mode: 0o700 });
  await ensureStateDirectories();

  // Tiny mock agy binary (< 3 KB) for verifying real child process group SIGTERM->SIGKILL, timeout, & mkdtemp cleanup
  const mockAgySource = `#!/usr/bin/env node
import { spawn } from 'node:child_process';
import fs from 'node:fs';

const args = process.argv.slice(2);
if (args.includes('--version')) {
  process.stdout.write('agy-mock 1.0.0\\n');
  process.exit(0);
}

if (args.some((a) => a.includes('SYNC_SUCCESS_MARKER'))) {
  const payload = {
    status: 'SUCCESS',
    denied_actions: [],
    tool_calls: [],
    structured_output: {
      questions: [
        {
          question: '關於喉返神經損傷之敘述，下列何者最正確？',
          type: 'single',
          options: [
            { key: 'A', text: '單側損傷常表現聲音沙啞' },
            { key: 'B', text: '不影響任何喉內肌' },
            { key: 'C', text: '支配環甲肌' },
            { key: 'D', text: '由三叉神經分出' },
          ],
          answer: ['A'],
          explanation: '單側返喉神經麻痺常造成同側聲帶運動受限與聲音沙啞。出處：Page 1',
          tags: ['耳鼻喉科'],
        },
      ],
    },
  };
  setTimeout(() => {
    process.stdout.write(JSON.stringify(payload) + '\\n');
    process.exit(0);
  }, 40);
} else {
  const grandchild = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
    stdio: 'ignore',
  });

  fs.writeFileSync(
    ${JSON.stringify(MOCK_AGY_META_FILE)},
    JSON.stringify({
      pid: process.pid,
      grandchildPid: grandchild.pid,
      cwd: process.cwd(),
      hasSandbox: args.includes('--sandbox'),
      hasDisableSlash: args.includes('--disable-slash-commands'),
    }),
    'utf8'
  );

  setInterval(() => {}, 1000);
}
`;
  await fsp.writeFile(MOCK_AGY_SCRIPT, mockAgySource, { mode: 0o755 });
  await detectAgy({ refresh: true });

  await new Promise((resolve, reject) => {
    server = app.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      listenPort = typeof addr === 'object' && addr ? addr.port : 0;
      baseUrl = `http://127.0.0.1:${listenPort}`;
      resolve();
    });
    server.on('error', reject);
  });
});

afterEach(async () => {
  if (isAgyWorkerBusy()) {
    cancelActiveJob();
  }
  resetSchedulerExecutorsForTest();
  await waitUntilIdle(3500).catch(() => {});
});

after(async () => {
  resetSchedulerExecutorsForTest();
  if (server) {
    await new Promise((resolve) => server.close(() => resolve()));
    server = null;
  }
  await fsp.rm(TEST_STATE_DIR, { recursive: true, force: true }).catch(() => {});
});

test('1A. 教材庫立即執行回傳 202 Accepted 且客戶端立即斷開 HTTP 連線後，背景任務不會被取消並完整產出題目', async () => {
  assert.ok(baseUrl.startsWith('http://127.0.0.1:'));
  const material = await uploadSmallTextMaterial('mouth_tongue_larynx_Hou');

  let observedSignalAbortedDuringRun = false;
  setSchedulerExecutorsForTest({
    async runAgyFn({ signal }) {
      for (let i = 0; i < 6; i += 1) {
        await sleep(25);
        if (signal?.aborted) {
          observedSignalAbortedDuringRun = true;
          const err = new Error('Unexpected abort');
          err.isAborted = true;
          throw err;
        }
      }
      return buildMockQuestionOutput('mouth_tongue_larynx_Hou Page 1-2');
    },
  });

  // Trigger run-next and immediately destroy the HTTP socket on 202 response
  const runRes = await sendAdminRequest({
    method: 'POST',
    urlPath: `/api/materials/${encodeURIComponent(material.id)}/run-next`,
    destroySocketOnResponse: true,
  });

  assert.equal(runRes.status, 202, `Expected 202 Accepted, got ${runRes.status}: ${runRes.text}`);
  assert.equal(runRes.json?.accepted, true);
  assert.match(String(runRes.json?.jobId || ''), /^job-/);
  const launchedJobId = runRes.json.jobId;

  // Wait for background task to complete after client HTTP connection is already dead
  await waitUntilIdle(3000);
  assert.equal(observedSignalAbortedDuringRun, false, 'Background job AbortSignal must NEVER fire on HTTP close');

  const schedRes = await sendAdminRequest({ method: 'GET', urlPath: '/api/scheduler' });
  assert.equal(schedRes.status, 200);
  const recordedJob = (schedRes.json?.jobs || []).find((j) => j.id === launchedJobId);
  assert.ok(recordedJob, 'Expected completed job record in scheduler history');
  assert.equal(recordedJob.status, 'completed');
  assert.equal(recordedJob.generatedCount, 2);
  assert.equal(recordedJob.error, null);

  const queueRes = await sendAdminRequest({
    method: 'GET',
    urlPath: `/api/review-queue?materialId=${encodeURIComponent(material.id)}`,
  });
  assert.equal(queueRes.status, 200);
  assert.equal(queueRes.json?.items?.length, 2);
});

test('1B. 排程立即觸發 (/api/scheduler/run-now) 回傳 202 Accepted（含 jobId）且與 HTTP 連線完全解耦', async () => {
  const material = await uploadSmallTextMaterial('larynx_sched_batch');

  setSchedulerExecutorsForTest({
    async runAgyFn({ signal }) {
      await sleep(100);
      assert.equal(Boolean(signal?.aborted), false);
      return buildMockQuestionOutput('larynx_sched_batch');
    },
  });

  const runNowRes = await sendAdminRequest({
    method: 'POST',
    urlPath: '/api/scheduler/run-now',
    destroySocketOnResponse: true,
  });

  assert.equal(runNowRes.status, 202);
  assert.equal(runNowRes.json?.accepted, true);
  assert.match(String(runNowRes.json?.jobId || ''), /^job-/);

  await waitUntilIdle(3000);

  const schedRes = await sendAdminRequest({ method: 'GET', urlPath: '/api/scheduler' });
  const finishedJob = (schedRes.json?.jobs || []).find((j) => j.id === runNowRes.json.jobId);
  assert.ok(finishedJob);
  assert.equal(finishedJob.status, 'completed');
  assert.equal(finishedJob.generatedCount, 2);
  assert.equal(finishedJob.error, null);
});

test('2. 明確呼叫 POST /api/scheduler/cancel 時，終止整個 agy 子行程群組、清理 mkdtemp 並記錄「已手動取消執行」', async () => {
  await fsp.rm(MOCK_AGY_META_FILE, { force: true }).catch(() => {});
  const material = await uploadSmallTextMaterial('cancel_real_proc_group');

  // Use the real runAgyHeadless against our tiny mock-agy.mjs child + grandchild process group
  resetSchedulerExecutorsForTest();

  const startRes = await sendAdminRequest({
    method: 'POST',
    urlPath: `/api/materials/${encodeURIComponent(material.id)}/run-next`,
  });
  assert.equal(startRes.status, 202);
  const jobId = startRes.json.jobId;

  // Wait until mock-agy writes its PID, grandchild PID, sandbox flags, and mkdtemp cwd
  let procMeta = null;
  for (let i = 0; i < 60; i += 1) {
    if (fsSync.existsSync(MOCK_AGY_META_FILE)) {
      try {
        procMeta = JSON.parse(await fsp.readFile(MOCK_AGY_META_FILE, 'utf8'));
        break;
      } catch {
        // Retry if file write is mid-flush
      }
    }
    await sleep(25);
  }
  assert.ok(procMeta, 'Expected mock agy subprocess to start and record metadata');
  assert.equal(procMeta.hasSandbox, true, 'Must preserve --sandbox flag');
  assert.equal(procMeta.hasDisableSlash, true, 'Must preserve --disable-slash-commands flag');
  assert.match(path.basename(procMeta.cwd), /^quiz-agy-work-/);

  // Explicitly call cancel API
  const cancelRes = await sendAdminRequest({
    method: 'POST',
    urlPath: '/api/scheduler/cancel',
  });
  assert.equal(cancelRes.status, 200);
  assert.equal(cancelRes.json?.cancelled, true);
  assert.equal(cancelRes.json?.reason, 'manual_cancel');

  await waitUntilIdle(4000);

  // Allow brief OS reap window and verify entire process group + mkdtemp dir are gone
  for (let i = 0; i < 30; i += 1) {
    if (!isPidAlive(procMeta.pid) && !isPidAlive(procMeta.grandchildPid)) break;
    await sleep(30);
  }
  assert.equal(isPidAlive(procMeta.pid), false, 'agy child process must be terminated');
  assert.equal(isPidAlive(procMeta.grandchildPid), false, 'agy grandchild in process group must be terminated');
  assert.equal(fsSync.existsSync(procMeta.cwd), false, 'mkdtemp isolated workDir must be cleaned up');

  const schedRes = await sendAdminRequest({ method: 'GET', urlPath: '/api/scheduler' });
  const cancelledJob = (schedRes.json?.jobs || []).find((j) => j.id === jobId);
  assert.ok(cancelledJob);
  assert.equal(cancelledJob.status, 'cancelled');
  assert.equal(cancelledJob.failureReason, 'manual_cancel');
  assert.equal(cancelledJob.error, '已手動取消執行');
  assert.equal(cancelledJob.generatedCount, 0);
});

test('3A. 服務重啟／關閉訊號中止時，日誌記錄「服務重新啟動或關閉，任務已中斷」而非手動取消', async () => {
  const material = await uploadSmallTextMaterial('shutdown_interrupt_case');

  setSchedulerExecutorsForTest({
    runAgyFn({ signal }) {
      return new Promise((_resolve, reject) => {
        signal.addEventListener(
          'abort',
          () => {
            const err = new Error('Aborted due to signal');
            err.isAborted = true;
            err.abortReason = typeof signal.reason === 'string' ? signal.reason : null;
            reject(err);
          },
          { once: true }
        );
      });
    },
  });

  const startRes = await sendAdminRequest({
    method: 'POST',
    urlPath: `/api/materials/${encodeURIComponent(material.id)}/run-next`,
  });
  assert.equal(startRes.status, 202);
  const jobId = startRes.json.jobId;

  await sleep(30);
  const shutdownInfo = abortActiveJobForShutdown('SIGTERM');
  assert.equal(shutdownInfo.interrupted, true);
  await waitUntilIdle(3000);

  const schedRes = await sendAdminRequest({ method: 'GET', urlPath: '/api/scheduler' });
  const job = (schedRes.json?.jobs || []).find((j) => j.id === jobId);
  assert.ok(job);
  assert.equal(job.status, 'interrupted');
  assert.equal(job.failureReason, 'server_shutdown');
  assert.equal(job.error, '服務重新啟動或關閉，任務已中斷');
  assert.notEqual(job.error, '已手動取消執行');
});

test('3B. 模擬解析轉檔、渲染圖片與 AI 出題逾時，以及未預期錯誤時，明確記錄對應原因與階段而非「已手動取消執行」', async () => {
  // (1) soffice / extract timeout
  const matExtract = await uploadSmallTextMaterial('timeout_extract_case');
  setSchedulerExecutorsForTest({
    async extractDocumentFn() {
      const err = createHttpError('教材解析／簡報轉檔逾時：使用 soffice 轉換 .pptx 逾時（超過 180 秒）', 504);
      err.isTimeout = true;
      err.timeoutStage = 'extract';
      throw err;
    },
  });
  const res1 = await sendAdminRequest({
    method: 'POST',
    urlPath: `/api/materials/${encodeURIComponent(matExtract.id)}/run-next`,
  });
  assert.equal(res1.status, 202);
  await waitUntilIdle(2000);

  // (2) Ghostscript render_images timeout
  const matRender = await uploadSmallTextMaterial('timeout_render_case');
  setSchedulerExecutorsForTest({
    async extractDocumentFn() {
      return {
        text: '--- [Page 1] ---\n[低文字圖頁]',
        format: 'pdf',
        pageCount: 1,
        filename: 'timeout_render_case.pdf',
        pdfBuffer: Buffer.from('%PDF-1.4\n'),
        pages: [
          {
            pageNumber: 1,
            marker: 'Page 1',
            text: '--- [Page 1] ---\n[低文字圖頁]',
            rawTextLength: 10,
            images: [],
            needsVisionRender: true,
          },
        ],
        totalImages: 1,
        hasImages: true,
      };
    },
    async renderPdfPagesFn() {
      const err = createHttpError('渲染圖片逾時：Ghostscript 渲染第 1 頁逾時（超過 45 秒）', 504);
      err.isTimeout = true;
      err.timeoutStage = 'render_images';
      throw err;
    },
  });
  // Enable vision on matRender so renderPdfPagesFn is invoked
  await sendAdminRequest({
    method: 'PATCH',
    urlPath: `/api/materials/${encodeURIComponent(matRender.id)}`,
    body: { enableVision: true },
  });
  const res2 = await sendAdminRequest({
    method: 'POST',
    urlPath: `/api/materials/${encodeURIComponent(matRender.id)}/run-next`,
  });
  assert.equal(res2.status, 202);
  await waitUntilIdle(2000);

  // (3) AGY_TIMEOUT_MS AI generation timeout
  const matAgyTimeout = await uploadSmallTextMaterial('timeout_agy_case');
  setSchedulerExecutorsForTest({
    async runAgyFn() {
      const err = createHttpError('agy 執行逾時（超過 10 分鐘未完成）', 504);
      err.isTimeout = true;
      err.timeoutStage = 'ai_generate';
      throw err;
    },
  });
  const res3 = await sendAdminRequest({
    method: 'POST',
    urlPath: `/api/materials/${encodeURIComponent(matAgyTimeout.id)}/run-next`,
  });
  assert.equal(res3.status, 202);
  await waitUntilIdle(2000);

  // (4) Unexpected error (and verify /home/<user> path redaction)
  const matErr = await uploadSmallTextMaterial('unexpected_error_case');
  setSchedulerExecutorsForTest({
    async runAgyFn() {
      throw createHttpError('agy 回傳格式異常（讀取 /home/demo_user/slides.pptx 失敗）', 502);
    },
  });
  const res4 = await sendAdminRequest({
    method: 'POST',
    urlPath: `/api/materials/${encodeURIComponent(matErr.id)}/run-next`,
  });
  assert.equal(res4.status, 202);
  await waitUntilIdle(2000);

  const schedRes = await sendAdminRequest({ method: 'GET', urlPath: '/api/scheduler' });
  const jobs = schedRes.json?.jobs || [];

  const job1 = jobs.find((j) => j.id === res1.json.jobId);
  assert.equal(job1?.status, 'timeout');
  assert.equal(job1?.stage, 'extract');
  assert.match(job1?.error || '', /教材解析.*逾時/);
  assert.notEqual(job1?.error, '已手動取消執行');

  const job2 = jobs.find((j) => j.id === res2.json.jobId);
  assert.equal(job2?.status, 'timeout');
  assert.equal(job2?.stage, 'render_images');
  assert.match(job2?.error || '', /渲染圖片逾時/);
  assert.notEqual(job2?.error, '已手動取消執行');

  const job3 = jobs.find((j) => j.id === res3.json.jobId);
  assert.equal(job3?.status, 'timeout');
  assert.equal(job3?.stage, 'ai_generate');
  assert.match(job3?.error || '', /AI 出題逾時/);
  assert.notEqual(job3?.error, '已手動取消執行');

  const job4 = jobs.find((j) => j.id === res4.json.jobId);
  assert.equal(job4?.status, 'failed');
  assert.equal(job4?.failureReason, 'unexpected_error');
  assert.match(job4?.error || '', /agy 回傳格式異常/);
  assert.equal((job4?.error || '').includes('/home/'), false, 'Must redact local /home/ paths');
  assert.notEqual(job4?.error, '已手動取消執行');
});

test('4. 真實子行程 AGY_TIMEOUT_MS 逾時與同步端點 (/api/ai/generate) body 讀取完成不誤觸發斷線驗證，且安全中介層防護不退化', async () => {
  // (A) Real AGY_TIMEOUT_MS (650ms) against real spawnIsolatedAgy child process group
  await fsp.rm(MOCK_AGY_META_FILE, { force: true }).catch(() => {});
  const matRealTimeout = await uploadSmallTextMaterial('real_agy_timeout_proc');
  resetSchedulerExecutorsForTest();

  const startRes = await sendAdminRequest({
    method: 'POST',
    urlPath: `/api/materials/${encodeURIComponent(matRealTimeout.id)}/run-next`,
  });
  assert.equal(startRes.status, 202);
  await waitUntilIdle(4000);

  const schedRes = await sendAdminRequest({ method: 'GET', urlPath: '/api/scheduler' });
  const timedOutJob = (schedRes.json?.jobs || []).find((j) => j.id === startRes.json.jobId);
  assert.ok(timedOutJob);
  assert.equal(timedOutJob.status, 'timeout');
  assert.equal(timedOutJob.stage, 'ai_generate');
  assert.match(timedOutJob.error || '', /AI 出題逾時：agy 執行逾時/);
  assert.notEqual(timedOutJob.error, '已手動取消執行');

  // (B) Synchronous /api/ai/generate body finish does NOT false-abort after removing req.on('close')
  const syncRes = await sendAdminRequest({
    method: 'POST',
    urlPath: '/api/ai/generate',
    body: {
      text: 'SYNC_SUCCESS_MARKER 喉返神經臨床解剖講義重點整理',
      count: 1,
      sourceLabel: '同步出題驗證',
      enableVision: false,
    },
  });
  assert.equal(syncRes.status, 200, `Expected 200 on sync generate, got ${syncRes.status}: ${syncRes.text}`);
  assert.equal(syncRes.json?.questions?.length, 1);

  // (C) Security middleware checks remain enforced
  const noHeaderRes = await sendAdminRequest({
    method: 'POST',
    urlPath: '/api/scheduler/cancel',
    includeSecurityHeaders: false,
  });
  assert.equal(noHeaderRes.status, 403);

  const badHostRes = await sendAdminRequest({
    method: 'POST',
    urlPath: '/api/scheduler/run-now',
    headers: { Host: 'evil.example.com:3001' },
  });
  assert.equal(badHostRes.status, 403);
});
