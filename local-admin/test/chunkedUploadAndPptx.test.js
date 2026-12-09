import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fsSync from 'node:fs';
import fsp from 'node:fs/promises';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import test, { after, before } from 'node:test';
import { fileURLToPath } from 'node:url';
import { zipSync } from 'fflate';

/**
 * Low-memory test limits (prevents WSL2 OOM / terminal crashes by never allocating 60–250 MB buffers):
 * - Single-file cap: 2 MB (2,097,152 bytes)
 * - Single-chunk cap & recommended chunk size: 512 KB (524,288 bytes)
 * - PPTX entry ratio check min: 256 KB; single XML cap: 512 KB; entry count cap: 120
 */
const TEST_MAX_UPLOAD_BYTES = 2 * 1024 * 1024; // 2 MB
const TEST_CHUNK_BYTES = 512 * 1024; // 512 KB
const TEST_PPTX_RATIO_MIN_BYTES = 256 * 1024; // 256 KB
const TEST_MAX_SINGLE_XML_BYTES = 512 * 1024; // 512 KB
const TEST_MAX_PPTX_ENTRIES = 120;

process.env.LOCAL_ADMIN_MAX_UPLOAD_BYTES = String(TEST_MAX_UPLOAD_BYTES);
process.env.LOCAL_ADMIN_MAX_CHUNK_BYTES = String(TEST_CHUNK_BYTES);
process.env.LOCAL_ADMIN_DEFAULT_CHUNK_BYTES = String(TEST_CHUNK_BYTES);
process.env.LOCAL_ADMIN_CHUNK_SWITCH_BYTES = String(TEST_CHUNK_BYTES);
process.env.LOCAL_ADMIN_PPTX_ENTRY_RATIO_MIN_BYTES = String(TEST_PPTX_RATIO_MIN_BYTES);
process.env.LOCAL_ADMIN_PPTX_RATIO_CHECK_MIN_BYTES = String(TEST_PPTX_RATIO_MIN_BYTES);
process.env.LOCAL_ADMIN_MAX_PPTX_SINGLE_XML_BYTES = String(TEST_MAX_SINGLE_XML_BYTES);
process.env.LOCAL_ADMIN_MAX_PPTX_ENTRIES = String(TEST_MAX_PPTX_ENTRIES);

const {
  CHUNK_MAX_UTF8_BYTES,
  CHUNK_TARGET_CHARS,
  DEFAULT_MAX_UPLOAD_MB,
  GS_RENDER_DPI,
  MAX_DIRECT_CHARS,
  MAX_PROMPT_UTF8_BYTES,
  MAX_VISION_IMAGE_BYTES,
  MAX_VISION_IMAGES_PER_BATCH,
  MIN_EMBEDDED_IMAGE_BYTES,
  REPEATED_IMAGE_SLIDE_RATIO,
  resolveBoundedIntEnv,
  resolveMaxUploadFileBytes,
} = await import('../src/config.js');
const {
  extractPptxFromBuffer,
  extractPptxFromDisk,
} = await import('../src/textExtractor.js');

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const LOCAL_ADMIN_ROOT = path.resolve(__dirname, '..');
const SERVER_ENTRY = path.join(LOCAL_ADMIN_ROOT, 'src', 'server.js');
const TEST_STATE_DIR = path.join(
  LOCAL_ADMIN_ROOT,
  '.state',
  `test-suite-${process.pid}-${crypto.randomBytes(4).toString('hex')}`
);
const EXTRA_TUNNEL_ORIGIN = 'https://medquiz-3001.asse.devtunnels.ms';

let serverPort = 0;
let baseUrl = '';
let trustedOrigin = '';
let serverProc = null;

function getFreeLocalPort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      srv.close((err) => (err ? reject(err) : resolve(port)));
    });
    srv.on('error', reject);
  });
}

function buildValidPngBuffer(minBytes = 4096) {
  const pngHeader = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const body = crypto.randomBytes(Math.max(64, minBytes - pngHeader.length));
  return Buffer.concat([pngHeader, body]);
}

/**
 * Build a compact synthetic .pptx buffer (all media <= ~1.5 MB) with slide text, speaker notes,
 * valid >= 3 KB PNG, and optional stored fake .mp4 / .wav files.
 */
function buildSyntheticPptxBuffer({
  slideTitle = '急性高血鉀心電圖變化與鈣離子處置',
  notesText = '首選靜脈注射 Calcium gluconate 穩定心肌膜電位',
  mp4SizeBytes = 0,
  wavSizeBytes = 0,
  extraEntries = {},
} = {}) {
  const presentationXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<p:presentation xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"
                xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"
                xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main">
  <p:sldIdLst>
    <p:sldId id="256" r:id="rId1"/>
  </p:sldIdLst>
</p:presentation>`;

  const presentationRelsXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide1.xml"/>
</Relationships>`;

  const slide1Xml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<p:sld xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"
       xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"
       xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main">
  <p:cSld>
    <p:spTree>
      <p:sp>
        <p:txBody>
          <a:p><a:r><a:t>${slideTitle}</a:t></a:r></a:p>
        </p:txBody>
      </p:sp>
    </p:spTree>
  </p:cSld>
</p:sld>`;

  const relItems = [
    '<Relationship Id="rIdImg1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="../media/image1.png"/>',
    '<Relationship Id="rIdNotes1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/notesSlide" Target="../notesSlides/notesSlide1.xml"/>',
  ];
  if (mp4SizeBytes > 0) {
    relItems.push(
      '<Relationship Id="rIdVid1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/video" Target="../media/echo_clip.mp4"/>'
    );
  }
  if (wavSizeBytes > 0) {
    relItems.push(
      '<Relationship Id="rIdAud1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/audio" Target="../media/heart_sound.wav"/>'
    );
  }

  const slide1RelsXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  ${relItems.join('\n  ')}
</Relationships>`;

  const notesSlide1Xml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<p:notes xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"
         xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main">
  <p:cSld>
    <p:spTree>
      <p:sp>
        <p:txBody>
          <a:p><a:r><a:t>${notesText}</a:t></a:r></a:p>
        </p:txBody>
      </p:sp>
    </p:spTree>
  </p:cSld>
</p:notes>`;

  const archiveTree = {
    'ppt/presentation.xml': Buffer.from(presentationXml, 'utf8'),
    'ppt/_rels/presentation.xml.rels': Buffer.from(presentationRelsXml, 'utf8'),
    'ppt/slides/slide1.xml': Buffer.from(slide1Xml, 'utf8'),
    'ppt/slides/_rels/slide1.xml.rels': Buffer.from(slide1RelsXml, 'utf8'),
    'ppt/notesSlides/notesSlide1.xml': Buffer.from(notesSlide1Xml, 'utf8'),
    'ppt/media/image1.png': [buildValidPngBuffer(4500), { level: 0 }],
    ...extraEntries,
  };

  if (mp4SizeBytes > 0) {
    // Pseudo-random deterministic bytes so archive compression ratio stays ~1x (realistic H.264 MP4)
    const mp4Payload = crypto.randomBytes(mp4SizeBytes);
    mp4Payload.write('ftypisom', 4, 'ascii');
    archiveTree['ppt/media/echo_clip.mp4'] = [mp4Payload, { level: 0 }];
  }

  if (wavSizeBytes > 0) {
    const wavPayload = crypto.randomBytes(wavSizeBytes);
    wavPayload.write('RIFF', 0, 'ascii');
    archiveTree['ppt/media/heart_sound.wav'] = [wavPayload, { level: 0 }];
  }

  return Buffer.from(zipSync(archiveTree));
}

async function createLightweightMockAgy(dirPath) {
  const mockPath = path.join(dirPath, 'mock-agy');
  const script = `#!/usr/bin/env node
const args = process.argv.slice(2);
if (args.includes('--version')) {
  process.stdout.write('mock-agy 1.0.0\\n');
  process.exit(0);
}
if (args[0] === 'models') {
  process.stdout.write('mock-model-fast\\n');
  process.exit(0);
}
if (args[0] === 'usage') {
  process.stdout.write('Carbon\\tFive-Hour Remaining\\t90%\\n');
  process.exit(0);
}
const out = {
  status: 'SUCCESS',
  denied_actions: [],
  structured_output: {
    questions: [
      {
        question: '68 歲慢性腎病患者出現心電圖高尖 T 波與寬 QRS，血鉀 7.4 mEq/L，下列何者為第一線穩定心肌膜電位處置？',
        type: 'single',
        options: [
          { key: 'A', text: '靜脈注射 Calcium gluconate' },
          { key: 'B', text: '口服聚苯乙烯磺酸鈉（Kayexalate）' },
          { key: 'C', text: '皮下注射 Regular insulin' },
          { key: 'D', text: '靜脈滴注生理食鹽水' }
        ],
        answer: ['A'],
        explanation: '重度高血鉀合併心電圖變化首選靜脈注射鈣鹽穩定心肌細胞膜電位（出處：Slide 1）。',
        tags: ['腎臟內科', '急診醫學']
      }
    ]
  }
};
process.stdout.write(JSON.stringify(out) + '\\n');
`;
  await fsp.writeFile(mockPath, script, { encoding: 'utf8', mode: 0o755 });
  return mockPath;
}

async function waitForServerReady(url, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${url}/api/health`);
      if (res.ok) return;
    } catch {
      // Server still booting.
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error('local-admin test server failed to start within timeout');
}

function adminHeaders(extra = {}) {
  return {
    Origin: trustedOrigin,
    'X-Local-Admin': '1',
    ...extra,
  };
}

async function uploadBufferInChunks({ filename, buffer, chunkSize = TEST_CHUNK_BYTES }) {
  const totalChunks = Math.ceil(buffer.byteLength / chunkSize);
  const initRes = await fetch(`${baseUrl}/api/uploads/init`, {
    method: 'POST',
    headers: adminHeaders({ 'Content-Type': 'application/json' }),
    body: JSON.stringify({
      filename,
      mimeType: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
      totalSize: buffer.byteLength,
      totalChunks,
      chunkSize,
      purpose: 'document',
    }),
  });
  assert.equal(initRes.status, 201);
  const { uploadId } = await initRes.json();

  for (let i = 0; i < totalChunks; i += 1) {
    const slice = buffer.subarray(i * chunkSize, Math.min(buffer.byteLength, (i + 1) * chunkSize));
    const chunkRes = await fetch(
      `${baseUrl}/api/uploads/${uploadId}/chunk?chunkIndex=${i}&totalChunks=${totalChunks}`,
      {
        method: 'POST',
        headers: adminHeaders({
          'Content-Type': 'application/octet-stream',
          'X-Chunk-Index': String(i),
          'X-Total-Chunks': String(totalChunks),
        }),
        body: slice,
      }
    );
    assert.equal(chunkRes.status, 200);
  }

  const completeRes = await fetch(`${baseUrl}/api/uploads/${uploadId}/complete`, {
    method: 'POST',
    headers: adminHeaders({ 'Content-Type': 'application/json' }),
    body: JSON.stringify({}),
  });
  assert.equal(completeRes.status, 200);
  const completed = await completeRes.json();
  return { uploadId, totalChunks, completed };
}

before(async () => {
  await fsp.mkdir(TEST_STATE_DIR, { recursive: true, mode: 0o700 });
  const mockAgyPath = await createLightweightMockAgy(TEST_STATE_DIR);
  serverPort = await getFreeLocalPort();
  baseUrl = `http://127.0.0.1:${serverPort}`;
  trustedOrigin = `http://127.0.0.1:${serverPort}`;

  serverProc = spawn(process.execPath, [SERVER_ENTRY], {
    cwd: LOCAL_ADMIN_ROOT,
    env: {
      ...process.env,
      AGY_PATH: mockAgyPath,
      LOCAL_ADMIN_PORT: String(serverPort),
      LOCAL_ADMIN_STATE_DIR: TEST_STATE_DIR,
      LOCAL_ADMIN_EXTRA_ORIGINS: EXTRA_TUNNEL_ORIGIN,
      LOCAL_ADMIN_MAX_UPLOAD_BYTES: String(TEST_MAX_UPLOAD_BYTES),
      LOCAL_ADMIN_MAX_CHUNK_BYTES: String(TEST_CHUNK_BYTES),
      LOCAL_ADMIN_DEFAULT_CHUNK_BYTES: String(TEST_CHUNK_BYTES),
      LOCAL_ADMIN_CHUNK_SWITCH_BYTES: String(TEST_CHUNK_BYTES),
      LOCAL_ADMIN_PPTX_ENTRY_RATIO_MIN_BYTES: String(TEST_PPTX_RATIO_MIN_BYTES),
      LOCAL_ADMIN_PPTX_RATIO_CHECK_MIN_BYTES: String(TEST_PPTX_RATIO_MIN_BYTES),
      LOCAL_ADMIN_MAX_PPTX_SINGLE_XML_BYTES: String(TEST_MAX_SINGLE_XML_BYTES),
      LOCAL_ADMIN_MAX_PPTX_ENTRIES: String(TEST_MAX_PPTX_ENTRIES),
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  serverProc.stdout.resume();
  serverProc.stderr.resume();

  await waitForServerReady(baseUrl);
});

after(async () => {
  if (serverProc && serverProc.exitCode === null) {
    serverProc.kill('SIGTERM');
    await new Promise((resolve) => {
      const t = setTimeout(() => {
        try {
          serverProc.kill('SIGKILL');
        } catch {}
        resolve();
      }, 2000);
      serverProc.once('exit', () => {
        clearTimeout(t);
        resolve();
      });
    });
  }
  await fsp.rm(TEST_STATE_DIR, { recursive: true, force: true }).catch(() => {});
});

test('1. 正式預設常數（1024MB / 8MB / 5MB）、Token 上限零增長與測試覆寫（2MB / 512KB）皆生效，且強制檢查安全標頭與同源 Origin', async () => {
  // Production defaults without env overrides must strictly equal 1024 MB (1 GB), 8 MB, 5 MB
  assert.equal(DEFAULT_MAX_UPLOAD_MB, 1024);
  assert.equal(resolveMaxUploadFileBytes({}), 1024 * 1024 * 1024);
  assert.equal(resolveBoundedIntEnv(undefined, 8 * 1024 * 1024), 8 * 1024 * 1024);
  assert.equal(resolveBoundedIntEnv(undefined, 5 * 1024 * 1024), 5 * 1024 * 1024);

  // Strict agy token-budget invariants MUST NOT be relaxed
  assert.equal(MAX_DIRECT_CHARS, 15000);
  assert.equal(CHUNK_TARGET_CHARS, 12000);
  assert.equal(CHUNK_MAX_UTF8_BYTES, 85000);
  assert.equal(MAX_PROMPT_UTF8_BYTES, 120000);
  assert.equal(MAX_VISION_IMAGES_PER_BATCH, 6);
  assert.equal(MIN_EMBEDDED_IMAGE_BYTES, 3 * 1024);
  assert.equal(REPEATED_IMAGE_SLIDE_RATIO, 0.5);
  assert.ok(GS_RENDER_DPI >= 72 && GS_RENDER_DPI <= 140);
  assert.ok(MAX_VISION_IMAGE_BYTES > 0 && MAX_VISION_IMAGE_BYTES <= 4 * 1024 * 1024);

  // Health endpoint reflects low-memory test overrides (2 MB max file, 512 KB chunk)
  const healthRes = await fetch(`${baseUrl}/api/health`);
  assert.equal(healthRes.status, 200);
  const health = await healthRes.json();
  assert.equal(health.maxUploadMb, 2);
  assert.equal(health.maxUploadBytes, TEST_MAX_UPLOAD_BYTES);
  assert.equal(health.chunkUpload.maxChunkBytes, TEST_CHUNK_BYTES);
  assert.equal(health.chunkUpload.recommendedChunkBytes, TEST_CHUNK_BYTES);

  // Missing X-Local-Admin: 1 -> 403
  const noHeaderRes = await fetch(`${baseUrl}/api/uploads/init`, {
    method: 'POST',
    headers: {
      Origin: trustedOrigin,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ filename: 'deck.pptx', totalSize: 1024, totalChunks: 1 }),
  });
  assert.equal(noHeaderRes.status, 403);

  // Disallowed Origin -> 403
  const badOriginRes = await fetch(`${baseUrl}/api/uploads/init`, {
    method: 'POST',
    headers: {
      Origin: 'https://malicious.example.com',
      'X-Local-Admin': '1',
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ filename: 'deck.pptx', totalSize: 1024, totalChunks: 1 }),
  });
  assert.equal(badOriginRes.status, 403);

  // Disallowed Host header (DNS Rebinding defense) -> 403
  const badHostStatus = await new Promise((resolve, reject) => {
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port: serverPort,
        path: '/api/uploads/init',
        method: 'POST',
        headers: {
          Host: 'rebind.attacker.example',
          Origin: trustedOrigin,
          'X-Local-Admin': '1',
          'Content-Type': 'application/json',
        },
      },
      (res) => {
        res.resume();
        res.once('end', () => resolve(res.statusCode));
      }
    );
    req.on('error', reject);
    req.end('{}');
  });
  assert.equal(badHostStatus, 403);

  // Missing X-Local-Admin on chunk / complete / abort -> 403
  const dummyId = 'a'.repeat(32);
  for (const endpoint of [
    `/api/uploads/${dummyId}/chunk?chunkIndex=0`,
    `/api/uploads/${dummyId}/complete`,
    `/api/uploads/${dummyId}/abort`,
  ]) {
    const res = await fetch(`${baseUrl}${endpoint}`, {
      method: 'POST',
      headers: { Origin: trustedOrigin },
    });
    assert.equal(res.status, 403);
  }

  // Allowed LOCAL_ADMIN_EXTRA_ORIGINS (Dev Tunnels) + X-Local-Admin: 1 -> 201 & clean abort
  const tunnelInitRes = await fetch(`${baseUrl}/api/uploads/init`, {
    method: 'POST',
    headers: {
      Origin: EXTRA_TUNNEL_ORIGIN,
      'X-Local-Admin': '1',
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ filename: 'tunnel-slides.pptx', totalSize: 2048, totalChunks: 1 }),
  });
  assert.equal(tunnelInitRes.status, 201);
  const { uploadId } = await tunnelInitRes.json();
  assert.match(uploadId, /^[0-9a-f]{32}$/);

  const abortRes = await fetch(`${baseUrl}/api/uploads/${uploadId}/abort`, {
    method: 'POST',
    headers: { Origin: EXTRA_TUNNEL_ORIGIN, 'X-Local-Admin': '1' },
  });
  assert.equal(abortRes.status, 200);
});

test('2. 含假 .mp4 與 .wav 影音媒體之 .pptx 在磁碟串流（extractPptxFromDisk）與緩衝區模式皆略過影音並正確萃取文字、備忘稿與圖片', async () => {
  const pptxBuf = buildSyntheticPptxBuffer({
    slideTitle: '二尖瓣逆流心音與超音波判讀',
    notesText: '全收縮期雜音放射至左腋下',
    mp4SizeBytes: 380 * 1024,
    wavSizeBytes: 180 * 1024,
  });

  // 2A. Streaming disk extraction (native zipinfo + unzip, zero whole-file readFile)
  const diskPptxPath = path.join(TEST_STATE_DIR, 'streaming-media-test.pptx');
  await fsp.writeFile(diskPptxPath, pptxBuf);
  try {
    const diskExtracted = await extractPptxFromDisk(diskPptxPath, 'cardio-echo.pptx', {
      enableVision: true,
      fullSlideMode: false,
    });
    assert.equal(diskExtracted.format, 'pptx');
    assert.equal(diskExtracted.pageCount, 1);
    assert.equal(diskExtracted.skippedMediaCount, 2);
    assert.ok(diskExtracted.skippedMediaBytes >= 560 * 1024);
    assert.equal(diskExtracted.totalImages, 1);
    assert.equal(diskExtracted.pages[0].images.length, 1);
    assert.equal(diskExtracted.pages[0].images[0].mime, 'image/png');
    assert.match(diskExtracted.text, /二尖瓣逆流心音與超音波判讀/);
    assert.match(diskExtracted.text, /全收縮期雜音放射至左腋下/);
  } finally {
    await fsp.rm(diskPptxPath, { force: true }).catch(() => {});
  }

  // 2B. Buffer fallback extraction parity
  const extracted = extractPptxFromBuffer(pptxBuf, 'cardio-echo.pptx', {
    enableVision: true,
    fullSlideMode: false,
  });

  assert.equal(extracted.format, 'pptx');
  assert.equal(extracted.pageCount, 1);
  assert.equal(extracted.skippedMediaCount, 2);
  assert.ok(extracted.skippedMediaBytes >= 560 * 1024);
  assert.equal(extracted.totalImages, 1);
  assert.equal(extracted.pages[0].images.length, 1);
  assert.equal(extracted.pages[0].images[0].mime, 'image/png');
  assert.match(extracted.text, /二尖瓣逆流心音與超音波判讀/);
  assert.match(extracted.text, /全收縮期雜音放射至左腋下/);
});

test('3. 1.5 MB .pptx 透過 512 KB 多分塊重組成功，支援教材庫（/api/materials）與直接出題（/api/ai/generate）且清乾淨暫存', async () => {
  // ~1.5 MB .pptx (well above 512 KB chunk size, below 2 MB cap -> 3–4 chunks)
  const onePointFiveMbPptx = buildSyntheticPptxBuffer({
    slideTitle: '高血鉀急症處置 1.5MB 分塊測試',
    notesText: '首選 Calcium gluconate 穩定心肌膜電位',
    mp4SizeBytes: Math.round(1.48 * 1024 * 1024),
  });
  assert.ok(
    onePointFiveMbPptx.byteLength >= Math.round(1.45 * 1024 * 1024) &&
      onePointFiveMbPptx.byteLength <= Math.round(1.65 * 1024 * 1024),
    `Expected ~1.5 MB pptx, got ${onePointFiveMbPptx.byteLength}`
  );

  // 3A. Multi-chunk upload -> Materials library (POST /api/materials)
  const matUpload = await uploadBufferInChunks({
    filename: 'icu-1.5mb-lecture.pptx',
    buffer: onePointFiveMbPptx,
  });
  assert.ok(matUpload.totalChunks >= 3);
  assert.equal(matUpload.completed.ok, true);
  assert.equal(matUpload.completed.totalBytes, onePointFiveMbPptx.byteLength);
  assert.equal(matUpload.completed.pageCount, 1);

  const matTmpDir = path.join(TEST_STATE_DIR, 'tmp-uploads', matUpload.uploadId);
  assert.equal(fsSync.existsSync(matTmpDir), true);

  const matForm = new FormData();
  matForm.set('uploadId', matUpload.uploadId);
  matForm.set('title', '高血鉀 1.5MB 分塊教材');
  matForm.set('tags', '腎臟內科, 急診醫學');
  matForm.set('enableVision', 'true');
  matForm.set('pptxVisionMode', 'embedded');

  const matRes = await fetch(`${baseUrl}/api/materials`, {
    method: 'POST',
    headers: adminHeaders(),
    body: matForm,
  });
  assert.equal(matRes.status, 201);
  const matJson = await matRes.json();
  assert.equal(matJson.material.format, 'pptx');
  assert.equal(matJson.material.pageCount, 1);
  assert.equal(matJson.material.totalImages, 1);
  assert.equal(fsSync.existsSync(matTmpDir), false);

  // 3B. Multi-chunk upload -> Direct question generation (POST /api/ai/generate)
  const genUpload = await uploadBufferInChunks({
    filename: 'direct-gen-1.5mb.pptx',
    buffer: onePointFiveMbPptx,
  });
  const genTmpDir = path.join(TEST_STATE_DIR, 'tmp-uploads', genUpload.uploadId);
  assert.equal(fsSync.existsSync(genTmpDir), true);

  const genForm = new FormData();
  genForm.set('uploadId', genUpload.uploadId);
  genForm.set('count', '1');
  genForm.set('enableVision', 'true');
  genForm.set('pptxVisionMode', 'embedded');
  genForm.set('tags', '腎臟內科');

  const genRes = await fetch(`${baseUrl}/api/ai/generate`, {
    method: 'POST',
    headers: adminHeaders(),
    body: genForm,
  });
  assert.equal(genRes.status, 200);
  const genJson = await genRes.json();
  assert.equal(genJson.questions.length, 1);
  assert.equal(genJson.meta.sourceFormat, 'pptx');
  assert.equal(genJson.meta.visionUsed, true);
  assert.equal(fsSync.existsSync(genTmpDir), false);
});

test('4. 2.5 MB 超過單檔 2 MB 上限（含分塊宣告、偽造宣告累計寫入、單次上傳）與單塊超過 512 KB 皆回傳 HTTP 413 並清理暫存', async () => {
  const tmpUploadsRoot = path.join(TEST_STATE_DIR, 'tmp-uploads');
  const twoPointFiveMbBytes = Math.round(2.5 * 1024 * 1024);

  // 4A. Declared 2.5 MB on init (> 2 MB cap) -> HTTP 413 FILE_TOO_LARGE
  const initDeclaredOver = await fetch(`${baseUrl}/api/uploads/init`, {
    method: 'POST',
    headers: adminHeaders({ 'Content-Type': 'application/json' }),
    body: JSON.stringify({
      filename: 'declared-2.5mb.pptx',
      totalSize: twoPointFiveMbBytes,
      totalChunks: 5,
    }),
  });
  assert.equal(initDeclaredOver.status, 413);
  assert.equal((await initDeclaredOver.json()).code, 'FILE_TOO_LARGE');

  // 4B. Spoofed 1 MB totalSize on init, then stream 5 x 512 KB = 2.5 MB actual bytes (reusing one 512 KB buffer)
  const initSpoofed = await fetch(`${baseUrl}/api/uploads/init`, {
    method: 'POST',
    headers: adminHeaders({ 'Content-Type': 'application/json' }),
    body: JSON.stringify({
      filename: 'spoofed-2.5mb.pptx',
      totalSize: 1024 * 1024,
      totalChunks: 5,
    }),
  });
  assert.equal(initSpoofed.status, 201);
  const { uploadId: spoofedId } = await initSpoofed.json();
  const oneChunkBuf = Buffer.alloc(TEST_CHUNK_BYTES, 0x5a); // Single reusable 512 KB buffer

  let rejectedChunkIdx = -1;
  for (let i = 0; i < 5; i += 1) {
    const res = await fetch(
      `${baseUrl}/api/uploads/${spoofedId}/chunk?chunkIndex=${i}&totalChunks=5`,
      {
        method: 'POST',
        headers: adminHeaders({ 'Content-Type': 'application/octet-stream' }),
        body: oneChunkBuf,
      }
    );
    if (res.status === 413) {
      assert.equal((await res.json()).code, 'FILE_TOO_LARGE');
      rejectedChunkIdx = i;
      break;
    }
    assert.equal(res.status, 200);
  }
  // Chunks 0..3 = 2.0 MB ok; chunk 4 brings actual total to 2.5 MB > 2.0 MB -> 413!
  assert.equal(rejectedChunkIdx, 4);
  assert.equal(fsSync.existsSync(path.join(tmpUploadsRoot, spoofedId)), false);

  // 4C. Single chunk > 512 KB via Transfer-Encoding: chunked (640 KB without Content-Length) -> 413 CHUNK_TOO_LARGE
  const initOversizeChunk = await fetch(`${baseUrl}/api/uploads/init`, {
    method: 'POST',
    headers: adminHeaders({ 'Content-Type': 'application/json' }),
    body: JSON.stringify({
      filename: 'oversize-chunk.pptx',
      totalSize: 1024 * 1024,
      totalChunks: 2,
    }),
  });
  assert.equal(initOversizeChunk.status, 201);
  const { uploadId: oversizeChunkId } = await initOversizeChunk.json();

  let sentBlocks = 0;
  const block128Kb = new Uint8Array(128 * 1024);
  const stream640Kb = new ReadableStream({
    pull(controller) {
      if (sentBlocks >= 5) {
        controller.close();
        return;
      }
      sentBlocks += 1;
      controller.enqueue(block128Kb);
    },
  });

  const streamChunkRes = await fetch(
    `${baseUrl}/api/uploads/${oversizeChunkId}/chunk?chunkIndex=0&totalChunks=2`,
    {
      method: 'POST',
      headers: adminHeaders({ 'Content-Type': 'application/octet-stream' }),
      body: stream640Kb,
      duplex: 'half',
    }
  );
  assert.equal(streamChunkRes.status, 413);
  assert.equal((await streamChunkRes.json()).code, 'CHUNK_TOO_LARGE');
  assert.equal(fsSync.existsSync(path.join(tmpUploadsRoot, oversizeChunkId)), false);

  // 4D. Single-shot multer.diskStorage upload of 2.5 MB (> 2 MB cap) -> HTTP 413 FILE_TOO_LARGE & temp unlinked
  const single25MbBlob = new Blob([Buffer.alloc(twoPointFiveMbBytes, 0x41)], {
    type: 'text/plain',
  });
  const singleForm = new FormData();
  singleForm.set('file', single25MbBlob, 'oversize-2.5mb.txt');
  singleForm.set('title', '超限單次上傳');

  const singleOverRes = await fetch(`${baseUrl}/api/materials`, {
    method: 'POST',
    headers: adminHeaders(),
    body: singleForm,
  });
  assert.equal(singleOverRes.status, 413);
  assert.equal((await singleOverRes.json()).code, 'FILE_TOO_LARGE');
  assert.deepEqual(await fsp.readdir(tmpUploadsRoot), []);
});

test('5. 非法 uploadId（含路徑穿越）、高壓縮比 Zip Bomb、Entry 數量炸彈、單一 XML 炸彈與 ZIP 路徑穿越皆遭拒絕並清理暫存', async () => {
  const tmpUploadsRoot = path.join(TEST_STATE_DIR, 'tmp-uploads');

  // 5A. Illegal uploadId formats & path traversal -> 400 INVALID_UPLOAD_ID
  for (const badId of ['..%2Fevil', 'not-a-valid-hex-id', '12345', 'g'.repeat(32)]) {
    const res = await fetch(`${baseUrl}/api/uploads/${badId}/complete`, {
      method: 'POST',
      headers: adminHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({}),
    });
    assert.equal(res.status, 400);
    assert.equal((await res.json()).code, 'INVALID_UPLOAD_ID');
  }

  // 5B. High-compression-ratio Zip Bomb (600 KB of zeros -> < 5 KB compressed, ratio > 120x > 80x) -> 413 CONTENT_SAFETY_LIMIT_EXCEEDED
  const zeros600Kb = Buffer.alloc(600 * 1024, 0);
  const zipBombPptx = buildSyntheticPptxBuffer({
    extraEntries: {
      'ppt/media/bomb_image.png': [zeros600Kb, { level: 9 }],
    },
  });
  assert.ok(zipBombPptx.byteLength < 32 * 1024);

  const initBomb = await fetch(`${baseUrl}/api/uploads/init`, {
    method: 'POST',
    headers: adminHeaders({ 'Content-Type': 'application/json' }),
    body: JSON.stringify({
      filename: 'zip-bomb.pptx',
      totalSize: zipBombPptx.byteLength,
      totalChunks: 1,
    }),
  });
  assert.equal(initBomb.status, 201);
  const { uploadId: bombId } = await initBomb.json();

  const bombChunkRes = await fetch(
    `${baseUrl}/api/uploads/${bombId}/chunk?chunkIndex=0&totalChunks=1`,
    {
      method: 'POST',
      headers: adminHeaders({ 'Content-Type': 'application/octet-stream' }),
      body: zipBombPptx,
    }
  );
  assert.equal(bombChunkRes.status, 200);

  const bombCompleteRes = await fetch(`${baseUrl}/api/uploads/${bombId}/complete`, {
    method: 'POST',
    headers: adminHeaders({ 'Content-Type': 'application/json' }),
    body: JSON.stringify({}),
  });
  assert.equal(bombCompleteRes.status, 413);
  assert.equal((await bombCompleteRes.json()).code, 'CONTENT_SAFETY_LIMIT_EXCEEDED');
  assert.equal(fsSync.existsSync(path.join(tmpUploadsRoot, bombId)), false);

  // 5C. Entry-count Zip Bomb (> 120 entries in test override, total < 25 KB) -> 413 CONTENT_SAFETY_LIMIT_EXCEEDED
  const manyEntries = {};
  for (let i = 0; i < TEST_MAX_PPTX_ENTRIES + 5; i += 1) {
    manyEntries[`ppt/custom_${i}.txt`] = Buffer.from('x', 'utf8');
  }
  const entryBombPptx = buildSyntheticPptxBuffer({ extraEntries: manyEntries });
  assert.throws(
    () => extractPptxFromBuffer(entryBombPptx, 'entry-bomb.pptx'),
    (err) => err?.statusCode === 413 && err?.errorCode === 'CONTENT_SAFETY_LIMIT_EXCEEDED'
  );

  // 5D. Single XML > 512 KB cap (600 KB XML) -> 413 CONTENT_SAFETY_LIMIT_EXCEEDED
  const xmlBomb = `<p:sld>${'A'.repeat(600 * 1024)}</p:sld>`;
  const xmlBombPptx = buildSyntheticPptxBuffer({
    extraEntries: {
      'ppt/slides/slide2.xml': [Buffer.from(xmlBomb, 'utf8'), { level: 9 }],
    },
  });
  assert.throws(
    () => extractPptxFromBuffer(xmlBombPptx, 'xml-bomb.pptx'),
    (err) => err?.statusCode === 413 && err?.errorCode === 'CONTENT_SAFETY_LIMIT_EXCEEDED'
  );

  // 5E. Unsafe ZIP path traversal -> 400 UNSAFE_ZIP_PATH (both buffer and streaming disk extractor)
  const unsafePathPptx = buildSyntheticPptxBuffer({
    extraEntries: {
      '../escaped.xml': Buffer.from('<evil/>', 'utf8'),
    },
  });
  assert.throws(
    () => extractPptxFromBuffer(unsafePathPptx, 'unsafe.pptx'),
    (err) => err?.statusCode === 400 && err?.errorCode === 'UNSAFE_ZIP_PATH'
  );
  const unsafeDiskPath = path.join(TEST_STATE_DIR, 'unsafe-disk.pptx');
  await fsp.writeFile(unsafeDiskPath, unsafePathPptx);
  try {
    await assert.rejects(
      () => extractPptxFromDisk(unsafeDiskPath, 'unsafe.pptx'),
      (err) => err?.statusCode === 400 && err?.errorCode === 'UNSAFE_ZIP_PATH'
    );
  } finally {
    await fsp.rm(unsafeDiskPath, { force: true }).catch(() => {});
  }
});

test('6. 超過 1 小時孤兒暫存自動清理與單次 multer 磁碟上傳後 tmp-uploads 完全零殘留', async () => {
  const tmpUploadsRoot = path.join(TEST_STATE_DIR, 'tmp-uploads');
  const staleOrphanDir = path.join(tmpUploadsRoot, 'b'.repeat(32));
  await fsp.mkdir(staleOrphanDir, { recursive: true });
  const staleMetaPath = path.join(staleOrphanDir, 'meta.json');
  await fsp.writeFile(staleMetaPath, '{"orphan":true}\n', 'utf8');

  const twoHoursAgo = new Date(Date.now() - 2 * 60 * 60 * 1000);
  await fsp.utimes(staleMetaPath, twoHoursAgo, twoHoursAgo);
  await fsp.utimes(staleOrphanDir, twoHoursAgo, twoHoursAgo);

  const initRes = await fetch(`${baseUrl}/api/uploads/init`, {
    method: 'POST',
    headers: adminHeaders({ 'Content-Type': 'application/json' }),
    body: JSON.stringify({ filename: 'fresh.md', totalSize: 128, totalChunks: 1 }),
  });
  assert.equal(initRes.status, 201);
  const { uploadId } = await initRes.json();
  assert.equal(fsSync.existsSync(staleOrphanDir), false);

  const abortRes = await fetch(`${baseUrl}/api/uploads/${uploadId}/abort`, {
    method: 'POST',
    headers: adminHeaders(),
  });
  assert.equal(abortRes.status, 200);

  const smallPptx = buildSyntheticPptxBuffer({
    slideTitle: '單次磁碟暫存上傳測試',
    notesText: '完成後 tmp-uploads 不得殘留任何 single-* 暫存檔',
  });
  const singleForm = new FormData();
  singleForm.set(
    'file',
    new Blob([smallPptx], {
      type: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
    }),
    'single-disk-test.pptx'
  );
  singleForm.set('title', '單次磁碟上傳教材');

  const singleMatRes = await fetch(`${baseUrl}/api/materials`, {
    method: 'POST',
    headers: adminHeaders(),
    body: singleForm,
  });
  assert.equal(singleMatRes.status, 201);

  assert.deepEqual(await fsp.readdir(tmpUploadsRoot), []);
});

test('7. .state/inbox/ 本機收件匣列表與匯入可運作，並嚴格拒絕路徑穿越、symlink、非法副檔名、Zip Bomb 與非法安全標頭', async () => {
  const inboxDir = path.join(TEST_STATE_DIR, 'inbox');
  const outsideDir = path.join(TEST_STATE_DIR, 'outside-secret');
  await fsp.mkdir(inboxDir, { recursive: true });
  await fsp.mkdir(outsideDir, { recursive: true });
  await fsp.mkdir(path.join(inboxDir, 'nested-subdir'), { recursive: true });

  // Place valid .pptx (with fake .mp4 media), valid .md, disallowed .sh, nested file, dotfile, and symlink pointing outside
  const inboxPptx = buildSyntheticPptxBuffer({
    slideTitle: '收件匣大檔匯入測試（略過 MP4）',
    notesText: '免 HTTP 上傳直接從磁碟串流匯入教材庫',
    mp4SizeBytes: 1024 * 1024,
  });
  const validPptxName = 'neuro-inbox-lecture.pptx';
  const validMdName = 'cardio-notes.md';
  await fsp.writeFile(path.join(inboxDir, validPptxName), inboxPptx);
  await fsp.writeFile(path.join(inboxDir, validMdName), '# 心衰治療重點\nARNI + BB + MRA + SGLT2i\n');
  await fsp.writeFile(path.join(inboxDir, 'blocked.sh'), '#!/bin/sh\necho hi\n');
  await fsp.writeFile(path.join(inboxDir, '.hidden.md'), 'hidden\n');
  await fsp.writeFile(path.join(inboxDir, 'nested-subdir', 'inside.md'), 'nested\n');

  const outsideTarget = path.join(outsideDir, 'escape.md');
  await fsp.writeFile(outsideTarget, 'outside secret\n');
  await fsp.symlink(outsideTarget, path.join(inboxDir, 'link-escape.md'));

  // 7A. GET /api/inbox must list ONLY top-level regular allowed files (no symlink, no subdir, no dotfile, no .sh)
  const listRes = await fetch(`${baseUrl}/api/inbox`);
  assert.equal(listRes.status, 200);
  const listJson = await listRes.json();
  const listedNames = listJson.files.map((f) => f.filename).sort();
  assert.deepEqual(listedNames, [validMdName, validPptxName].sort());

  // 7B. Security header / Origin enforcement on POST /api/inbox/import
  const noHeaderRes = await fetch(`${baseUrl}/api/inbox/import`, {
    method: 'POST',
    headers: { Origin: trustedOrigin, 'Content-Type': 'application/json' },
    body: JSON.stringify({ filename: validMdName }),
  });
  assert.equal(noHeaderRes.status, 403);

  const badOriginRes = await fetch(`${baseUrl}/api/inbox/import`, {
    method: 'POST',
    headers: {
      Origin: 'https://evil.example.com',
      'X-Local-Admin': '1',
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ filename: validMdName }),
  });
  assert.equal(badOriginRes.status, 403);

  // 7C. Reject path traversal, subdirectory path, disallowed extension, and symlink
  for (const badName of ['../outside-secret/escape.md', 'nested-subdir/inside.md', '..\\escape.md', '.hidden.md']) {
    const res = await fetch(`${baseUrl}/api/inbox/import`, {
      method: 'POST',
      headers: adminHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({ filename: badName }),
    });
    assert.equal(res.status, 400);
    assert.equal((await res.json()).code, 'INVALID_INBOX_FILENAME');
  }

  const badExtRes = await fetch(`${baseUrl}/api/inbox/import`, {
    method: 'POST',
    headers: adminHeaders({ 'Content-Type': 'application/json' }),
    body: JSON.stringify({ filename: 'blocked.sh' }),
  });
  assert.equal(badExtRes.status, 400);
  assert.equal((await badExtRes.json()).code, 'UNSUPPORTED_EXTENSION');

  const symlinkRes = await fetch(`${baseUrl}/api/inbox/import`, {
    method: 'POST',
    headers: adminHeaders({ 'Content-Type': 'application/json' }),
    body: JSON.stringify({ filename: 'link-escape.md' }),
  });
  assert.equal(symlinkRes.status, 403);
  assert.equal((await symlinkRes.json()).code, 'INBOX_SYMLINK_FORBIDDEN');

  // 7D. Reject Zip Bomb & > 2 MB oversized file in inbox using identical upload validation pipeline
  const bombPptx = buildSyntheticPptxBuffer({
    extraEntries: { 'ppt/media/bomb.png': [Buffer.alloc(600 * 1024, 0), { level: 9 }] },
  });
  await fsp.writeFile(path.join(inboxDir, 'inbox-bomb.pptx'), bombPptx);
  const bombRes = await fetch(`${baseUrl}/api/inbox/import`, {
    method: 'POST',
    headers: adminHeaders({ 'Content-Type': 'application/json' }),
    body: JSON.stringify({ filename: 'inbox-bomb.pptx' }),
  });
  assert.equal(bombRes.status, 413);
  assert.equal((await bombRes.json()).code, 'CONTENT_SAFETY_LIMIT_EXCEEDED');

  // 7E. Successful import with keepOriginal: true (keeps original file in inbox)
  const importKeepRes = await fetch(`${baseUrl}/api/inbox/import`, {
    method: 'POST',
    headers: adminHeaders({ 'Content-Type': 'application/json' }),
    body: JSON.stringify({
      filename: validPptxName,
      keepOriginal: true,
      title: '神經內科收件匣教材',
      tags: '神經內科, 臨床醫學',
      enableVision: true,
      pptxVisionMode: 'embedded',
    }),
  });
  assert.equal(importKeepRes.status, 201);
  const keepJson = await importKeepRes.json();
  assert.equal(keepJson.material.format, 'pptx');
  assert.equal(keepJson.material.pageCount, 1);
  assert.equal(keepJson.material.totalImages, 1);
  assert.equal(keepJson.removedFromInbox, false);
  assert.equal(fsSync.existsSync(path.join(inboxDir, validPptxName)), true);

  // 7F. Successful import with keepOriginal: false (safely deletes inbox file after import)
  const importRemoveRes = await fetch(`${baseUrl}/api/inbox/import`, {
    method: 'POST',
    headers: adminHeaders({ 'Content-Type': 'application/json' }),
    body: JSON.stringify({
      filename: validMdName,
      keepOriginal: false,
      title: '心衰筆記收件匣匯入',
    }),
  });
  assert.equal(importRemoveRes.status, 201);
  const removeJson = await importRemoveRes.json();
  assert.equal(removeJson.removedFromInbox, true);
  assert.equal(fsSync.existsSync(path.join(inboxDir, validMdName)), false);
});
