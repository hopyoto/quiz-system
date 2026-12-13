(() => {
  const DEFAULT_MAX_DIRECT_CHARS = 15000;
  const DEFAULT_MAX_UPLOAD_MB = 1024;
  const DEFAULT_CHUNK_SWITCH_BYTES = 8 * 1024 * 1024;
  const DEFAULT_CHUNK_BYTES = 5 * 1024 * 1024;
  const DEFAULT_MAX_CHUNK_BYTES = 8 * 1024 * 1024;
  const HIGH_SIMILARITY_THRESHOLD = 0.82;
  const MAX_TAG_LENGTH = 40;
  let maxDirectChars = DEFAULT_MAX_DIRECT_CHARS;

  const state = {
    activeTab: 'generate',
    reviewQueue: [],
    reviewMeta: null,
    selectedReviewIds: new Set(),
    bankQuestions: [],
    allBankStems: [],
    availableTags: [],
    tagCounts: [],
    pastExamTags: [],
    availableModels: [],
    modelsError: '',
    totalCount: 0,
    materials: [],
    schedulerOverview: null,
    usage: null,
    publishStatus: null,
    tools: { gs: false, soffice: false },
    inboxFiles: [],
    genRefTags: new Set(),
    matRefTags: new Set(),
    maxUploadMb: DEFAULT_MAX_UPLOAD_MB,
    maxUploadBytes: DEFAULT_MAX_UPLOAD_MB * 1024 * 1024,
    maxPptxUncompressedMb: 500,
    chunkSwitchBytes: DEFAULT_CHUNK_SWITCH_BYTES,
    recommendedChunkBytes: DEFAULT_CHUNK_BYTES,
    maxChunkBytes: DEFAULT_MAX_CHUNK_BYTES,
  };

  const reviewSaveTimers = new Map();
  const reviewSaveInFlight = new Map();

  function escapeHtml(value) {
    return String(value ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  let toastTimer = null;
  function showToast(message) {
    const el = document.getElementById('global-toast');
    el.textContent = message;
    el.classList.remove('hidden');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => {
      el.classList.add('hidden');
    }, 3800);
  }

  function renderErrorBox(boxEl, title, detail = '', stderr = '', rowErrors = []) {
    if (!title) {
      boxEl.classList.add('hidden');
      boxEl.innerHTML = '';
      return;
    }

    let html = `<strong>${escapeHtml(title)}</strong>`;
    if (detail) {
      html += `<div>${escapeHtml(detail)}</div>`;
    }
    if (Array.isArray(rowErrors) && rowErrors.length > 0) {
      const items = rowErrors
        .map(
          (r) =>
            `<li>第 ${escapeHtml(r.row)} 筆（${escapeHtml(r.questionPreview)}）：${escapeHtml(
              (r.errors || []).join('；')
            )}</li>`
        )
        .join('');
      html += `<ul>${items}</ul>`;
    }
    if (stderr) {
      html += `<pre>stderr:\n${escapeHtml(stderr)}</pre>`;
    }

    boxEl.innerHTML = html;
    boxEl.classList.remove('hidden');
  }

  function switchTab(tabName) {
    state.activeTab = tabName;
    document.querySelectorAll('.tab-btn').forEach((btn) => {
      btn.classList.toggle('active', btn.dataset.tab === tabName);
    });
    document.querySelectorAll('.tab-panel').forEach((panel) => {
      panel.classList.toggle('active', panel.id === `panel-${tabName}`);
    });
    if (tabName === 'scheduler') {
      loadSchedulerAndMaterials().catch(() => {});
    } else if (tabName === 'review') {
      loadReviewQueue().catch(() => {});
    }
  }

  async function apiFetch(url, options = {}) {
    const headers = new Headers(options.headers || {});
    headers.set('X-Local-Admin', '1');
    const res = await fetch(url, {
      ...options,
      headers,
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      const err = new Error(data.error || `HTTP ${res.status}`);
      err.status = res.status;
      err.code = data.code || '';
      err.maxUploadMb = data.maxUploadMb || null;
      err.stderr = data.stderr || '';
      err.rowErrors = data.rowErrors || [];
      err.duplicates = data.duplicates || [];
      throw err;
    }
    return data;
  }

  function syncMaxUploadLimitUi() {
    const labelText = Number.isInteger(state.maxUploadMb)
      ? String(state.maxUploadMb)
      : state.maxUploadMb.toFixed(1);
    document.querySelectorAll('[data-max-upload-mb]').forEach((el) => {
      el.textContent = labelText;
    });
  }

  function formatHumanFileSize(bytes) {
    const num = Number(bytes);
    if (!Number.isFinite(num) || num < 0) return '0 B';
    if (num >= 1024 * 1024 * 1024) {
      return `${(num / (1024 * 1024 * 1024)).toFixed(2)} GB`;
    }
    if (num >= 1024 * 1024) {
      return `${(num / (1024 * 1024)).toFixed(1)} MB`;
    }
    if (num >= 1024) {
      return `${(num / 1024).toFixed(1)} KB`;
    }
    return `${num} B`;
  }

  function renderInboxFiles() {
    const listEl = document.getElementById('inbox-file-list');
    if (!listEl) return;
    const files = Array.isArray(state.inboxFiles) ? state.inboxFiles : [];
    if (files.length === 0) {
      listEl.innerHTML =
        '<div class="empty-state inbox-empty">目前收件匣沒有可匯入的教材檔（僅顯示第一層合法 .pptx / .ppt / .pdf / .md / .txt 一般檔案）。</div>';
      return;
    }

    listEl.innerHTML = files
      .map((f) => {
        const modLabel = f.modifiedAt
          ? new Date(f.modifiedAt).toLocaleString('zh-TW', { hour12: false })
          : '';
        const overBadge = f.exceedsUploadLimit
          ? `<span class="chip chip-warn">超過目前 ${escapeHtml(String(state.maxUploadMb))} MB 上限</span>`
          : '';
        return `
          <div class="inbox-item">
            <div class="inbox-item-info">
              <div class="inbox-item-name">${escapeHtml(f.filename)} ${overBadge}</div>
              <div class="inbox-item-meta">${escapeHtml(formatHumanFileSize(f.size))} · 修改時間：${escapeHtml(modLabel)}</div>
            </div>
            <button
              type="button"
              class="btn btn-primary btn-sm inbox-import-btn"
              data-filename="${escapeHtml(f.filename)}"
              ${f.exceedsUploadLimit ? 'disabled' : ''}
            >
              從收件匣匯入
            </button>
          </div>
        `;
      })
      .join('');
  }

  async function loadInboxFiles() {
    try {
      const data = await apiFetch('/api/inbox');
      state.inboxFiles = Array.isArray(data.files) ? data.files : [];
      renderInboxFiles();
    } catch (err) {
      const errBox = document.getElementById('inbox-error-box');
      if (errBox) {
        renderErrorBox(errBox, '讀取本機收件匣失敗', err.message);
      }
    }
  }

  function formatUploadAwareErrorMessage(err) {
    if (!err) return '未知錯誤';
    const rawMsg = String(err.message || '').trim();
    if (err.status === 413) {
      if (
        err.code === 'CONTENT_SAFETY_LIMIT_EXCEEDED' ||
        /解壓|Zip Bomb|壓縮比|內部項目數|單一 XML/i.test(rawMsg)
      ) {
        return rawMsg.startsWith('【解壓')
          ? rawMsg
          : `【解壓／內容超過安全限制】${rawMsg || `簡報解壓內容超過 ${state.maxPptxUncompressedMb} MB 或疑似高壓縮比 Zip Bomb 安全限制。`}`;
      }
      if (err.code === 'FILE_TOO_LARGE') {
        const limitMb = err.maxUploadMb || state.maxUploadMb;
        return `【單檔超過 ${limitMb} MB 上限】${rawMsg || `上傳檔案總大小超過 ${limitMb} MB 上限，請壓縮或拆分檔案後再試。`}`;
      }
      if (err.code === 'CHUNK_TOO_LARGE') {
        return `【單一分塊超過上限】${rawMsg}`;
      }
      if (rawMsg && rawMsg !== 'HTTP 413') {
        return `【單檔超過 ${state.maxUploadMb} MB 上限】${rawMsg}`;
      }
      return `【單檔超過 ${state.maxUploadMb} MB 上限或通道單次請求限制】伺服器或遠端通道（如 VS Code Dev Tunnels 16 MB 限制）拒絕過大請求（HTTP 413）。`;
    }
    return rawMsg || '請求失敗';
  }

  async function abortRemoteChunkUpload(uploadId) {
    if (!uploadId) return;
    try {
      await fetch(`/api/uploads/${encodeURIComponent(uploadId)}/abort`, {
        method: 'POST',
        headers: { 'X-Local-Admin': '1' },
        keepalive: true,
      });
    } catch {
      // Best-effort temp cleanup; server also runs 1-hour orphan garbage collection.
    }
  }

  /**
   * Automatically switches files > 8 MB to 5 MB chunked upload (`init` -> `chunk` -> `complete`)
   * so large medical `.pptx` decks succeed both locally (up to 250 MB) and over VS Code Dev Tunnels (16 MB cap).
   */
  async function prepareFormDataWithChunkedUpload(
    form,
    fileInputId,
    { purpose = 'document', signal = null, progressEl = null } = {}
  ) {
    const formData = new FormData(form);
    const fileInput = document.getElementById(fileInputId);
    const file = fileInput?.files?.[0] || null;

    if (!file || file.size <= state.chunkSwitchBytes) {
      return {
        formData,
        uploadId: null,
        cleanupAbort: async () => {},
      };
    }

    const chunkSize = Math.min(state.recommendedChunkBytes, state.maxChunkBytes);
    const totalChunks = Math.max(1, Math.ceil(file.size / chunkSize));

    if (progressEl) {
      progressEl.classList.remove('hidden');
      progressEl.textContent = `準備分塊上傳（0 / ${totalChunks} 塊）...`;
    }

    const initRes = await apiFetch('/api/uploads/init', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        filename: file.name,
        mimeType: file.type || 'application/octet-stream',
        totalSize: file.size,
        totalChunks,
        chunkSize,
        purpose,
      }),
      signal,
    });

    const uploadId = initRes.uploadId;
    let abortedOrCleaned = false;
    const cleanupAbort = async () => {
      if (abortedOrCleaned || !uploadId) return;
      abortedOrCleaned = true;
      await abortRemoteChunkUpload(uploadId);
    };

    try {
      for (let idx = 0; idx < totalChunks; idx += 1) {
        if (signal?.aborted) {
          throw new DOMException('Upload aborted by user', 'AbortError');
        }
        const beforePct = Math.round((idx / totalChunks) * 100);
        if (progressEl) {
          progressEl.textContent = `上傳中 ${beforePct}%（${idx + 1} / ${totalChunks} 塊）`;
        }

        const start = idx * chunkSize;
        const end = Math.min(file.size, start + chunkSize);
        const chunkBlob = file.slice(start, end);

        await apiFetch(
          `/api/uploads/${encodeURIComponent(uploadId)}/chunk?chunkIndex=${idx}&totalChunks=${totalChunks}`,
          {
            method: 'POST',
            headers: {
              'Content-Type': 'application/octet-stream',
              'X-Chunk-Index': String(idx),
              'X-Total-Chunks': String(totalChunks),
            },
            body: chunkBlob,
            signal,
          }
        );

        const afterPct = Math.round(((idx + 1) / totalChunks) * 100);
        if (progressEl) {
          progressEl.textContent = `上傳中 ${afterPct}%（${idx + 1} / ${totalChunks} 塊）`;
        }
      }

      if (progressEl) {
        progressEl.textContent = `上傳中 100%（${totalChunks} / ${totalChunks} 塊）· 正在驗證檔案結構...`;
      }

      await apiFetch(`/api/uploads/${encodeURIComponent(uploadId)}/complete`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
        signal,
      });

      formData.delete('file');
      formData.set('uploadId', uploadId);

      return {
        formData,
        uploadId,
        cleanupAbort,
      };
    } catch (err) {
      await cleanupAbort();
      throw err;
    }
  }

  function normalizeStemForDedup(stem) {
    return String(stem ?? '')
      .normalize('NFKC')
      .toLowerCase()
      .replace(/[\s\p{P}\p{S}]+/gu, '');
  }

  function computeStemSimilarity(normA, normB) {
    if (!normA || !normB) return 0;
    if (normA === normB) return 1;
    if (normA.length < 4 || normB.length < 4) return 0;

    const mapA = new Map();
    for (let i = 0; i < normA.length - 1; i += 1) {
      const bg = normA.slice(i, i + 2);
      mapA.set(bg, (mapA.get(bg) || 0) + 1);
    }
    const mapB = new Map();
    for (let i = 0; i < normB.length - 1; i += 1) {
      const bg = normB.slice(i, i + 2);
      mapB.set(bg, (mapB.get(bg) || 0) + 1);
    }

    let inter = 0;
    for (const [bg, countA] of mapA.entries()) {
      const countB = mapB.get(bg) || 0;
      if (countB > 0) inter += Math.min(countA, countB);
    }
    return (2 * inter) / (normA.length - 1 + (normB.length - 1));
  }

  function detectReviewDuplicates(itemsToCheck) {
    const bankEntries = state.allBankStems
      .map((item) => ({
        id: String(item.id || ''),
        question: String(item.question || ''),
        norm: normalizeStemForDedup(item.question),
      }))
      .filter((item) => item.norm.length >= 4);

    const seenInReview = [];
    const results = new Map();

    itemsToCheck.forEach((entry, idx) => {
      const cand = entry.question || {};
      const norm = normalizeStemForDedup(cand.question);
      if (norm.length >= 4) {
        let best = null;

        for (const ex of bankEntries) {
          if (cand.id && ex.id && cand.id === ex.id) continue;
          if (norm === ex.norm) {
            best = {
              source: 'bank',
              matchedId: ex.id,
              matchedQuestion: ex.question,
              similarity: 1,
              exact: true,
            };
            break;
          }
          if (norm.length >= 10 && ex.norm.length >= 10) {
            const sim = computeStemSimilarity(norm, ex.norm);
            if (sim >= HIGH_SIMILARITY_THRESHOLD && (!best || sim > best.similarity)) {
              best = {
                source: 'bank',
                matchedId: ex.id,
                matchedQuestion: ex.question,
                similarity: sim,
                exact: false,
              };
            }
          }
        }

        if (!best || !best.exact) {
          for (const prev of seenInReview) {
            if (!prev.norm) continue;
            if (norm === prev.norm) {
              best = {
                source: 'batch',
                matchedId: `待審核 #${prev.idx + 1}`,
                matchedQuestion: prev.question,
                similarity: 1,
                exact: true,
              };
              break;
            }
            if (norm.length >= 10 && prev.norm.length >= 10) {
              const sim = computeStemSimilarity(norm, prev.norm);
              if (sim >= HIGH_SIMILARITY_THRESHOLD && (!best || sim > best.similarity)) {
                best = {
                  source: 'batch',
                  matchedId: `待審核 #${prev.idx + 1}`,
                  matchedQuestion: prev.question,
                  similarity: sim,
                  exact: false,
                };
              }
            }
          }
        }

        if (best) {
          results.set(entry.reviewId, best);
        }
      }

      seenInReview.push({
        idx,
        question: String(cand.question || ''),
        norm,
      });
    });

    return results;
  }

  async function loadHealth(refresh = false) {
    const pill = document.getElementById('agy-status-pill');
    const textEl = document.getElementById('agy-status-text');
    const toolsPill = document.getElementById('tools-status-pill');
    const schedPill = document.getElementById('scheduler-status-pill');
    const banner = document.getElementById('agy-warning-banner');

    try {
      const data = await apiFetch(`/api/health${refresh ? '?refresh=1' : ''}`);
      const agy = data.agy || {};
      const tools = data.tools || {};

      if (Number.isFinite(Number(data.maxDirectChars)) && Number(data.maxDirectChars) > 0) {
        maxDirectChars = Number(data.maxDirectChars);
        document.getElementById('gen-text').dispatchEvent(new Event('input'));
        document.getElementById('exam-text').dispatchEvent(new Event('input'));
      }

      if (Number.isFinite(Number(data.maxUploadBytes)) && Number(data.maxUploadBytes) > 0) {
        state.maxUploadBytes = Number(data.maxUploadBytes);
      }
      if (Number.isFinite(Number(data.maxUploadMb)) && Number(data.maxUploadMb) > 0) {
        state.maxUploadMb = Number(data.maxUploadMb);
        if (!Number.isFinite(Number(data.maxUploadBytes))) {
          state.maxUploadBytes = Math.round(state.maxUploadMb * 1024 * 1024);
        }
        syncMaxUploadLimitUi();
      }
      if (
        Number.isFinite(Number(data.maxPptxUncompressedMb)) &&
        Number(data.maxPptxUncompressedMb) > 0
      ) {
        state.maxPptxUncompressedMb = Number(data.maxPptxUncompressedMb);
      }
      if (data.chunkUpload && typeof data.chunkUpload === 'object') {
        if (Number(data.chunkUpload.maxChunkBytes) > 0) {
          state.maxChunkBytes = Number(data.chunkUpload.maxChunkBytes);
        }
        if (Number(data.chunkUpload.recommendedChunkBytes) > 0) {
          state.recommendedChunkBytes = Math.min(
            Number(data.chunkUpload.recommendedChunkBytes),
            state.maxChunkBytes
          );
        }
        if (Number(data.chunkUpload.switchThresholdBytes) > 0) {
          state.chunkSwitchBytes = Number(data.chunkUpload.switchThresholdBytes);
        }
      }

      if (agy.available) {
        pill.className = 'pill pill-ok';
        pill.title = agy.version ? `Antigravity CLI 版本：${agy.version}` : '本機 agy 已就緒';
        textEl.textContent = `agy 就緒 (${agy.version || 'OK'})`;
        banner.classList.add('hidden');
        banner.innerHTML = '';
      } else {
        pill.className = 'pill pill-error';
        pill.title = agy.error || '找不到 agy';
        textEl.textContent = '找不到 agy';
        banner.innerHTML = `
          <strong>找不到本機 Antigravity CLI（agy）</strong>
          <div>${escapeHtml(agy.error || '請確認 ~/.local/bin/agy 或 PATH 已安裝 agy 並具備執行權限。')}</div>
        `;
        banner.classList.remove('hidden');
      }

      const gsOk = Boolean(tools.gs?.available);
      const sofficeOk = Boolean(tools.soffice?.available);
      state.tools = { gs: gsOk, soffice: sofficeOk };
      toolsPill.className = gsOk ? 'pill pill-ok' : 'pill pill-neutral';
      toolsPill.textContent = `PDF圖=${gsOk ? 'gs' : '無'} · PPT=${sofficeOk ? 'soffice' : '需轉pptx'}`;
      toolsPill.title = `Ghostscript: ${tools.gs?.version || '未安裝'} / LibreOffice: ${tools.soffice?.version || '未安裝'}`;
      syncPptxVisionModeOptions();

      if (data.scheduler?.activeJob) {
        schedPill.className = 'pill pill-ok';
        schedPill.textContent = '排程：執行任務中';
      } else if (data.scheduler?.enabled) {
        schedPill.className = 'pill pill-ok';
        schedPill.textContent = '排程：已啟用';
      } else {
        schedPill.className = 'pill pill-neutral';
        schedPill.textContent = '排程：已暫停';
      }
    } catch (err) {
      pill.className = 'pill pill-error';
      textEl.textContent = '健康檢查失敗';
      banner.textContent = err.message;
      banner.classList.remove('hidden');
    }
  }

  function syncPptxVisionModeOptions() {
    const canFullSlide = Boolean(state.tools.soffice && state.tools.gs);
    ['gen-pptx-vision-mode', 'mat-pptx-vision-mode'].forEach((id) => {
      const sel = document.getElementById(id);
      if (!sel) return;
      const fullOpt = sel.querySelector('option[value="full_slide"]');
      if (!fullOpt) return;
      fullOpt.disabled = !canFullSlide;
      fullOpt.textContent = canFullSlide
        ? '整頁投影片渲染（保留箭頭／紅框／表格標註，LibreOffice + gs 已就緒）'
        : '整頁投影片渲染（無法使用：本機未偵測到 soffice 或 gs）';
      if (!canFullSlide && sel.value === 'full_slide') {
        sel.value = 'embedded';
      }
    });
  }

  function renderPublishStatus() {
    const badgeEl = document.getElementById('publish-status-badge');
    const detailEl = document.getElementById('publish-status-detail');
    const submitBtn = document.getElementById('publish-submit-btn');
    const noteInput = document.getElementById('publish-note-input');
    if (!badgeEl || !detailEl || !submitBtn) return;

    const st = state.publishStatus;
    if (!st) {
      badgeEl.className = 'chip';
      badgeEl.textContent = '檢查中...';
      submitBtn.disabled = true;
      return;
    }

    if (noteInput && st.defaultCommitMessage) {
      noteInput.placeholder = `選填備註（80 字內，預設：${st.defaultCommitMessage}）`;
    }

    if (st.blockingReasons && st.blockingReasons.length > 0) {
      badgeEl.className = 'chip chip-warn';
      badgeEl.textContent = '發布護欄攔截中';
      detailEl.textContent = `分支：${st.branch || 'detached HEAD'} · 題庫共 ${st.questionCount} 題 · ${st.blockingReasons.join('；')}`;
      submitBtn.disabled = true;
      return;
    }

    if (st.hasUnpublishedChanges) {
      badgeEl.className = 'chip chip-warn';
      badgeEl.textContent = '有未發布題庫變更';
      const changeParts = [];
      if (st.hasWorkingChanges) changeParts.push('questions.json 有未提交修改');
      if (st.hasUnpushedQuestionCommits) changeParts.push(`領先 origin/main ${st.aheadCount} 個題庫提交`);
      detailEl.textContent = `分支：${st.branch} · 題庫共 ${st.questionCount} 題（${changeParts.join('、')}）· 僅會提交並推送 web/public/data/questions.json`;
      submitBtn.disabled = Boolean(st.isPublishing);
    } else {
      badgeEl.className = 'chip chip-confirmed';
      badgeEl.textContent = '已與 GitHub 同步';
      detailEl.textContent = `分支：${st.branch} · 題庫共 ${st.questionCount} 題 · 目前無未發布的題庫變更`;
      submitBtn.disabled = true;
    }
  }

  async function loadPublishStatus() {
    try {
      const data = await apiFetch('/api/publish/status');
      state.publishStatus = data;
      renderPublishStatus();
    } catch (err) {
      const badgeEl = document.getElementById('publish-status-badge');
      const detailEl = document.getElementById('publish-status-detail');
      const submitBtn = document.getElementById('publish-submit-btn');
      if (badgeEl) {
        badgeEl.className = 'chip chip-exam';
        badgeEl.textContent = '狀態讀取失敗';
      }
      if (detailEl) detailEl.textContent = err.message;
      if (submitBtn) submitBtn.disabled = true;
    }
  }

  function updateModelHint(prefix) {
    const select = document.getElementById(`${prefix}-model-select`);
    const customInput = document.getElementById(`${prefix}-model-custom`);
    const hintEl = document.getElementById(`${prefix}-model-hint`);
    if (!select || !customInput || !hintEl) return;

    const val = select.value;
    if (val === '__custom__') {
      customInput.classList.remove('hidden');
      hintEl.textContent = state.modelsError
        ? `自訂模式（自動偵測失敗：${state.modelsError}）`
        : '請輸入完整的本機 agy 模型 ID（可透過終端機 agy models 查詢）。';
      return;
    }

    customInput.classList.add('hidden');
    if (!val) {
      if (state.availableModels.length > 0) {
        hintEl.textContent = `未指定時使用 agy 預設模型（已偵測 ${state.availableModels.length} 個可用模型；若遇逾時建議改選 -low 或 -medium）。`;
      } else if (state.modelsError) {
        hintEl.textContent = `使用 agy 預設模型（模型偵測未取得清單：${state.modelsError}）。`;
      } else {
        hintEl.textContent = '未指定時使用本機 agy 預設模型。';
      }
      return;
    }

    const found = state.availableModels.find((m) => m.id === val);
    hintEl.textContent = found?.hint || `已選擇模型：${val}`;
  }

  function populateModelSelectors() {
    ['gen', 'exam', 'mat'].forEach((prefix) => {
      const select = document.getElementById(`${prefix}-model-select`);
      if (!select) return;

      const prevValue = select.value;
      select.innerHTML = '';

      const defaultOpt = document.createElement('option');
      defaultOpt.value = '';
      defaultOpt.textContent = '使用 agy 預設模型（不傳入 --model）';
      select.appendChild(defaultOpt);

      state.availableModels.forEach((m) => {
        const opt = document.createElement('option');
        opt.value = m.id;
        opt.textContent =
          m.label && m.label !== m.id ? `${m.label} (${m.id})` : m.id;
        select.appendChild(opt);
      });

      const customOpt = document.createElement('option');
      customOpt.value = '__custom__';
      customOpt.textContent = '自訂模型 ID（手動輸入）';
      select.appendChild(customOpt);

      if (
        prevValue === '__custom__' ||
        state.availableModels.some((m) => m.id === prevValue)
      ) {
        select.value = prevValue;
      } else {
        select.value = '';
      }

      updateModelHint(prefix);
    });
  }

  function getSelectedModelValue(prefix) {
    const select = document.getElementById(`${prefix}-model-select`);
    const customInput = document.getElementById(`${prefix}-model-custom`);
    if (!select) return '';
    if (select.value === '__custom__') {
      return customInput ? customInput.value.trim() : '';
    }
    return select.value.trim();
  }

  async function loadModels(refresh = false) {
    try {
      const data = await apiFetch(`/api/models${refresh ? '?refresh=1' : ''}`);
      state.availableModels = Array.isArray(data.models) ? data.models : [];
      state.modelsError = data.error || '';
    } catch (err) {
      state.availableModels = [];
      state.modelsError = err.message || '無法取得可用模型清單';
    }
    populateModelSelectors();
  }

  async function loadUsage(refresh = false) {
    const listEl = document.getElementById('usage-list');
    if (!listEl) return;
    try {
      const data = await apiFetch(`/api/usage${refresh ? '?refresh=1' : ''}`);
      state.usage = data;
      const threshold = Number(state.schedulerOverview?.scheduler?.minQuotaPercent ?? 15);
      if (Array.isArray(data.entries) && data.entries.length > 0) {
        listEl.innerHTML = data.entries
          .map((e) => {
            const winLabel =
              e.window === '5-hour'
                ? '5 小時額度'
                : e.window === 'weekly'
                  ? '每週額度'
                  : e.metric;
            const pct = Number(e.remainingPercent);
            const isLow = threshold > 0 && Number.isFinite(pct) && pct < threshold;
            const pctText = Number.isFinite(pct) ? `${pct}%` : e.remaining;
            return `<div class="usage-row">
              <div><strong>${escapeHtml(e.group)}</strong> · ${escapeHtml(winLabel)}</div>
              <div class="${isLow ? 'usage-low' : ''}"><strong>${escapeHtml(pctText)}</strong> ${e.resetAt ? `<span class="help-text">(${escapeHtml(e.resetAt)})</span>` : ''}</div>
            </div>`;
          })
          .join('');
      } else if (Array.isArray(data.rawLines) && data.rawLines.length > 0) {
        listEl.innerHTML = data.rawLines
          .map((l) => `<div class="usage-row">${escapeHtml(l)}</div>`)
          .join('');
      } else {
        listEl.innerHTML = `<div class="usage-row">${escapeHtml(data.error || '暫無配額資訊')}</div>`;
      }
    } catch (err) {
      listEl.innerHTML = `<div class="usage-row">${escapeHtml(err.message)}</div>`;
    }
  }

  function renderPastExamTagPickers() {
    const renderInto = (containerId, selectedSet) => {
      const container = document.getElementById(containerId);
      if (!container) return;
      if (state.pastExamTags.length === 0) {
        container.innerHTML =
          '<span class="field-hint">（現有題庫尚未匯入帶標籤之考古題，可直接於下方貼上文字）</span>';
        return;
      }
      container.innerHTML = '';
      state.pastExamTags.forEach((tag) => {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = `chip-toggle${selectedSet.has(tag) ? ' selected' : ''}`;
        btn.textContent = `考古題：${tag}`;
        btn.addEventListener('click', () => {
          if (selectedSet.has(tag)) selectedSet.delete(tag);
          else selectedSet.add(tag);
          btn.classList.toggle('selected', selectedSet.has(tag));
        });
        container.appendChild(btn);
      });
    };

    renderInto('gen-past-exam-ref-tags', state.genRefTags);
    renderInto('mat-past-exam-ref-tags', state.matRefTags);
  }

  function renderBulkTagSuggestions() {
    const container = document.getElementById('bulk-tag-suggestions');
    if (!container) return;
    if (state.availableTags.length === 0) {
      container.innerHTML = '';
      return;
    }
    container.innerHTML = '';
    const label = document.createElement('span');
    label.className = 'field-hint';
    label.textContent = '題庫既有標籤快捷帶入：';
    container.appendChild(label);

    state.availableTags.slice(0, 24).forEach((tag) => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'chip-toggle';
      btn.textContent = `+ ${tag}`;
      btn.addEventListener('click', () => {
        const input = document.getElementById('bulk-tags-input');
        const current = parseClientTagsList(input.value);
        if (!current.includes(tag)) {
          current.push(tag);
          input.value = current.join(', ');
        }
      });
      container.appendChild(btn);
    });
  }

  async function loadBankQuestions() {
    const q = document.getElementById('filter-search').value.trim();
    const sourceType = document.getElementById('filter-source-type').value;
    const type = document.getElementById('filter-type').value;
    const tag = document.getElementById('filter-tag').value;

    const params = new URLSearchParams();
    if (q) params.set('q', q);
    if (sourceType) params.set('sourceType', sourceType);
    if (type) params.set('type', type);
    if (tag) params.set('tag', tag);

    const data = await apiFetch(`/api/questions?${params.toString()}`);
    state.bankQuestions = data.questions || [];
    if (Array.isArray(data.allQuestionStems)) {
      state.allBankStems = data.allQuestionStems;
    } else if (!q && !sourceType && !type && !tag) {
      state.allBankStems = state.bankQuestions.map((item) => ({
        id: item.id,
        question: item.question,
      }));
    }
    state.availableTags = data.availableTags || [];
    state.tagCounts = Array.isArray(data.tagCounts)
      ? data.tagCounts
      : state.availableTags.map((t) => ({ tag: t, count: 0 }));
    state.pastExamTags = data.pastExamTags || [];
    state.totalCount = data.totalCount || 0;

    document.getElementById('bank-count-pill').textContent = `目前題庫：${state.totalCount} 題`;
    document.getElementById('manage-summary').textContent =
      `共 ${state.totalCount} 題（篩選顯示 ${data.filteredCount} 題）· 最後更新：${data.updatedAt}`;

    const tagSelect = document.getElementById('filter-tag');
    const prevTag = tagSelect.value;
    tagSelect.innerHTML = '<option value="">全部標籤</option>';
    state.availableTags.forEach((t) => {
      const opt = document.createElement('option');
      opt.value = t;
      opt.textContent = t;
      tagSelect.appendChild(opt);
    });
    if (state.availableTags.includes(prevTag)) {
      tagSelect.value = prevTag;
    }

    populateBatchTagSourceSelect();
    updateBatchTagPanelUi();
    renderPastExamTagPickers();
    renderBulkTagSuggestions();
    renderManageList();
  }

  function parseClientTagsList(raw) {
    const seen = new Set();
    const out = [];
    String(raw ?? '')
      .split(/[,，|、]/)
      .map((t) => t.trim())
      .filter(Boolean)
      .forEach((t) => {
        if (!seen.has(t)) {
          seen.add(t);
          out.push(t);
        }
      });
    return out;
  }

  function populateBatchTagSourceSelect() {
    const select = document.getElementById('bank-batch-source-tag');
    if (!select) return;
    const prev = select.value;
    select.innerHTML = '';

    if (state.tagCounts.length === 0) {
      const emptyOpt = document.createElement('option');
      emptyOpt.value = '';
      emptyOpt.textContent = '目前題庫尚無標籤';
      select.appendChild(emptyOpt);
      return;
    }

    const placeholderOpt = document.createElement('option');
    placeholderOpt.value = '';
    placeholderOpt.textContent = '請選擇來源 Tag...';
    select.appendChild(placeholderOpt);

    state.tagCounts.forEach(({ tag, count }) => {
      const opt = document.createElement('option');
      opt.value = tag;
      opt.textContent = count > 0 ? `${tag} (${count} 題)` : tag;
      select.appendChild(opt);
    });

    if (state.tagCounts.some((item) => item.tag === prev)) {
      select.value = prev;
    }
  }

  function updateBatchTagPanelUi() {
    const sourceSelect = document.getElementById('bank-batch-source-tag');
    const actionSelect = document.getElementById('bank-batch-action');
    const targetWrap = document.getElementById('bank-batch-target-wrap');
    const targetInput = document.getElementById('bank-batch-target-tags');
    const applyBtn = document.getElementById('bank-batch-apply-btn');
    const previewEl = document.getElementById('bank-batch-preview');
    if (!sourceSelect || !actionSelect || !targetWrap || !targetInput || !applyBtn || !previewEl) {
      return;
    }

    const sourceTag = sourceSelect.value;
    const action = actionSelect.value || 'rename';
    const isRemove = action === 'remove';

    targetWrap.classList.toggle('hidden', isRemove);
    if (!isRemove) {
      targetInput.placeholder =
        action === 'rename'
          ? '輸入新 Tag（逗號分隔可一次替換／合併為多個 Tag）'
          : '輸入要額外加掛的 Tag（逗號分隔，自動去重）';
    }

    const matchedEntry = state.tagCounts.find((item) => item.tag === sourceTag);
    const matchedCount = matchedEntry ? matchedEntry.count : 0;
    const parsedTargets = isRemove ? [] : parseClientTagsList(targetInput.value);

    if (!sourceTag) {
      previewEl.textContent =
        state.tagCounts.length === 0
          ? '目前題庫尚無任何標籤可進行批次修改。'
          : '請先選擇要修改的來源 Tag。';
      applyBtn.disabled = true;
      return;
    }

    if (isRemove) {
      previewEl.textContent = `將更新 ${matchedCount} 題：從所有含「${sourceTag}」的題目移除此 Tag（若移除後將導致任何題目變成 0 個 Tag，系統會自動阻擋並建議改用重新命名）。`;
      applyBtn.disabled = matchedCount === 0;
      return;
    }

    if (parsedTargets.length === 0) {
      previewEl.textContent =
        action === 'rename'
          ? `已選取「${sourceTag}」（${matchedCount} 題），請輸入新的目標 Tag。`
          : `已選取「${sourceTag}」（${matchedCount} 題），請輸入要額外加掛的 Tag。`;
      applyBtn.disabled = true;
      return;
    }

    const oversizedTags = parsedTargets.filter((t) => t.length > MAX_TAG_LENGTH);
    if (oversizedTags.length > 0) {
      previewEl.textContent = `標籤「${oversizedTags[0].slice(0, 20)}…」長度為 ${oversizedTags[0].length} 字元，超過上限（單一標籤最多 ${MAX_TAG_LENGTH} 字元），請縮短後再執行。`;
      applyBtn.disabled = true;
      return;
    }

    const targetSummary = parsedTargets.map((t) => `「${t}」`).join('、');
    if (action === 'rename') {
      previewEl.textContent = `將更新 ${matchedCount} 題：把「${sourceTag}」改為 ${targetSummary}（若目標 Tag 已存在該題將自動去重合併）。`;
    } else {
      previewEl.textContent = `將更新 ${matchedCount} 題：保留「${sourceTag}」並額外加上 ${targetSummary}（自動去重）。`;
    }
    applyBtn.disabled = matchedCount === 0;
  }

  function renderManageList() {
    const container = document.getElementById('manage-list');
    if (state.bankQuestions.length === 0) {
      container.innerHTML = '<div class="empty-state">目前沒有符合篩選條件的題目。</div>';
      return;
    }

    container.innerHTML = state.bankQuestions
      .map((item) => {
        const sourceChip =
          item.sourceType === 'past_exam'
            ? `<span class="chip chip-exam">考古題 · ${escapeHtml(item.sourceLabel)}</span>`
            : `<span class="chip chip-ai">AI 出題 · ${escapeHtml(item.sourceLabel)}</span>`;
        const typeChip =
          item.type === 'multiple'
            ? '<span class="chip chip-primary">多選題</span>'
            : '<span class="chip chip-primary">單選題</span>';
        const tagChips = (item.tags || [])
          .map((t) => `<span class="chip">${escapeHtml(t)}</span>`)
          .join('');

        const optionsHtml = (item.options || [])
          .map((opt) => {
            const isCorrect = (item.answer || []).includes(opt.key);
            return `<li class="q-option ${isCorrect ? 'is-correct' : ''}">
              <strong>${escapeHtml(opt.key)}.</strong> ${escapeHtml(opt.text)}
              ${isCorrect ? ' ✓' : ''}
            </li>`;
          })
          .join('');

        return `
          <article class="q-card" data-id="${escapeHtml(item.id)}">
            <div class="q-card-top">
              <div class="q-tags">
                <span class="chip">${escapeHtml(item.id)}</span>
                ${typeChip}
                ${sourceChip}
                ${tagChips}
              </div>
              <div class="actions">
                <button type="button" class="btn btn-secondary btn-sm btn-edit-bank" data-id="${escapeHtml(item.id)}">編輯</button>
                <button type="button" class="btn btn-danger btn-sm btn-delete-bank" data-id="${escapeHtml(item.id)}">刪除</button>
              </div>
            </div>
            <p class="q-stem">${escapeHtml(item.question)}</p>
            <ul class="q-options">${optionsHtml}</ul>
            <div class="q-explanation"><strong>答案：</strong>${escapeHtml(
              (item.answer || []).join('、')
            )}<br /><strong>詳解：</strong>${
              item.explanation ? escapeHtml(item.explanation) : '（未附詳解）'
            }</div>
          </article>
        `;
      })
      .join('');
  }

  function buildQuestionEditorHtml(q, indexPrefix, onBankModal = false) {
    const safeGroupName = `${escapeHtml(indexPrefix)}-ans`;
    const optionsRows = (q.options || [])
      .map((opt, idx) => {
        const checked = (q.answer || []).includes(opt.key) ? 'checked' : '';
        const inputType = q.type === 'multiple' ? 'checkbox' : 'radio';
        return `
          <div class="option-edit-row" data-opt-index="${idx}">
            <input
              type="${inputType}"
              name="${safeGroupName}"
              class="ed-ans-toggle"
              value="${escapeHtml(opt.key)}"
              ${checked}
              title="設為正確答案"
            />
            <input type="text" class="ed-opt-key" value="${escapeHtml(opt.key)}" maxlength="4" />
            <input type="text" class="ed-opt-text" value="${escapeHtml(opt.text)}" />
            <button type="button" class="btn btn-ghost btn-sm ed-remove-opt">移除</button>
          </div>
        `;
      })
      .join('');

    return `
      <div class="form-grid">
        <div class="field col-span-2">
          <label>題幹</label>
          <textarea class="ed-question" rows="3">${escapeHtml(q.question)}</textarea>
        </div>

        <div class="field">
          <label>題型</label>
          <select class="ed-type">
            <option value="single" ${q.type === 'single' ? 'selected' : ''}>單選題（single）</option>
            <option value="multiple" ${q.type === 'multiple' ? 'selected' : ''}>多選題（multiple）</option>
          </select>
        </div>

        <div class="field">
          <label>來源類型（sourceType）</label>
          <select class="ed-source-type">
            <option value="ai_generated" ${q.sourceType === 'ai_generated' ? 'selected' : ''}>AI 出題（ai_generated）</option>
            <option value="past_exam" ${q.sourceType === 'past_exam' ? 'selected' : ''}>考古題（past_exam）</option>
          </select>
        </div>

        <div class="field">
          <label>來源名稱（sourceLabel）</label>
          <input type="text" class="ed-source-label" value="${escapeHtml(q.sourceLabel)}" />
        </div>

        <div class="field">
          <label>標籤（逗號分隔，至少須保留 1 個）</label>
          <input type="text" class="ed-tags" value="${escapeHtml((q.tags || []).join(', '))}" placeholder="請手動命名至少 1 個 Tag（逗號分隔）" />
          <p class="field-warning ed-empty-tag-hint${Array.isArray(q.tags) && q.tags.length > 0 ? ' hidden' : ''}">尚未命名 Tag：寫入題庫前必須手動命名至少 1 個 Tag</p>
        </div>

        <div class="field col-span-2">
          <div class="label-row">
            <label>選項與正確答案（勾選左側表示正確答案）</label>
            <button type="button" class="btn btn-secondary btn-sm ed-add-opt">+ 新增選項</button>
          </div>
          <div class="options-editor">${optionsRows}</div>
        </div>

        <div class="field col-span-2">
          <label>詳解（explanation）</label>
          <textarea class="ed-explanation" rows="5">${escapeHtml(q.explanation || '')}</textarea>
        </div>

        ${
          onBankModal
            ? `<div class="actions col-span-2">
                 <button type="button" class="btn btn-primary ed-save-bank">儲存變更</button>
                 <button type="button" class="btn btn-ghost" data-close-modal="1">取消</button>
               </div>`
            : ''
        }
      </div>
    `;
  }

  function readEditorElementValues(containerEl, original) {
    const question = containerEl.querySelector('.ed-question').value.trim();
    const type = containerEl.querySelector('.ed-type').value;
    const sourceType = containerEl.querySelector('.ed-source-type').value;
    const sourceLabel = containerEl.querySelector('.ed-source-label').value.trim();
    const explanation = containerEl.querySelector('.ed-explanation').value.trim();
    const tags = parseClientTagsList(containerEl.querySelector('.ed-tags').value);

    const options = [];
    const answer = [];
    containerEl.querySelectorAll('.option-edit-row').forEach((row) => {
      const key = row.querySelector('.ed-opt-key').value.trim().toUpperCase();
      const text = row.querySelector('.ed-opt-text').value.trim();
      const isChecked = row.querySelector('.ed-ans-toggle').checked;
      if (key && text) {
        options.push({ key, text });
        if (isChecked) {
          answer.push(key);
        }
      }
    });

    return {
      ...original,
      question,
      type,
      sourceType,
      sourceLabel,
      tags,
      options,
      answer: type === 'single' ? answer.slice(0, 1) : answer,
      explanation,
    };
  }

  function bindEditorInteractions(containerEl, onChange) {
    const syncAnswerInputTypes = () => {
      const type = containerEl.querySelector('.ed-type').value;
      const inputType = type === 'multiple' ? 'checkbox' : 'radio';
      let sawChecked = false;
      containerEl.querySelectorAll('.ed-ans-toggle').forEach((toggle) => {
        toggle.type = inputType;
        if (inputType === 'radio' && toggle.checked) {
          if (sawChecked) toggle.checked = false;
          sawChecked = true;
        }
      });
    };

    containerEl.addEventListener('change', (e) => {
      if (e.target.classList.contains('ed-type')) {
        syncAnswerInputTypes();
      }
      if (onChange) onChange();
    });

    containerEl.addEventListener('input', () => {
      if (onChange) onChange();
    });

    containerEl.addEventListener('click', (e) => {
      if (e.target.classList.contains('ed-remove-opt')) {
        const rows = containerEl.querySelectorAll('.option-edit-row');
        if (rows.length <= 2) {
          showToast('每題至少需保留 2 個選項');
          return;
        }
        e.target.closest('.option-edit-row').remove();
        if (onChange) onChange();
      } else if (e.target.classList.contains('ed-add-opt')) {
        const editor = containerEl.querySelector('.options-editor');
        const count = editor.querySelectorAll('.option-edit-row').length;
        if (count >= 10) {
          showToast('每題最多支援 10 個選項');
          return;
        }
        const nextLetter = String.fromCharCode(65 + count);
        const type = containerEl.querySelector('.ed-type').value;
        const inputType = type === 'multiple' ? 'checkbox' : 'radio';
        const existingToggle = editor.querySelector('.ed-ans-toggle');
        const groupName = existingToggle ? existingToggle.name : `opt-ans-${Date.now()}`;

        const row = document.createElement('div');
        row.className = 'option-edit-row';
        row.innerHTML = `
          <input type="${escapeHtml(inputType)}" name="${escapeHtml(groupName)}" class="ed-ans-toggle" value="${escapeHtml(nextLetter)}" title="設為正確答案" />
          <input type="text" class="ed-opt-key" value="${escapeHtml(nextLetter)}" maxlength="4" />
          <input type="text" class="ed-opt-text" value="" placeholder="請輸入選項內容" />
          <button type="button" class="btn btn-ghost btn-sm ed-remove-opt">移除</button>
        `;
        editor.appendChild(row);
        if (onChange) onChange();
      }
    });
  }

  function formatDuplicateNotice(dup) {
    if (!dup) return '';
    const pct = Math.round(dup.similarity * 100);
    const targetLabel =
      dup.source === 'bank' ? `現有題庫 ${dup.matchedId}` : dup.matchedId;
    const kindLabel = dup.exact ? '題幹完全重複' : `題幹高度相似（${pct}%）`;
    const snippet = String(dup.matchedQuestion || '').slice(0, 72);
    return `⚠️ ${kindLabel} — 對照${targetLabel}：「${snippet}${dup.matchedQuestion.length > 72 ? '…' : ''}」`;
  }

  function getFilteredReviewItems() {
    const matFilter = document.getElementById('review-filter-material')?.value || '';
    const tagStatusFilter = document.getElementById('review-filter-tag-status')?.value || '';
    return state.reviewQueue.filter((item) => {
      if (matFilter && (item.materialId || item.materialTitle) !== matFilter) return false;
      if (tagStatusFilter === 'true' && !item.tagConfirmed) return false;
      if (tagStatusFilter === 'false' && item.tagConfirmed) return false;
      return true;
    });
  }

  function updateReviewSelectionSummary() {
    const validIds = new Set(state.reviewQueue.map((i) => i.reviewId));
    for (const id of Array.from(state.selectedReviewIds)) {
      if (!validIds.has(id)) state.selectedReviewIds.delete(id);
    }
    const selectedCount = state.selectedReviewIds.size;
    const confirmedCount = state.reviewQueue.filter((i) => i.tagConfirmed).length;

    document.getElementById('review-selected-count').textContent = `已勾選 ${selectedCount} 題`;
    const commitSelBtn = document.getElementById('review-commit-selected-btn');
    const commitConfBtn = document.getElementById('review-commit-confirmed-btn');
    const clearBtn = document.getElementById('review-clear-btn');

    commitSelBtn.textContent = `寫入已勾選（${selectedCount} 題）`;
    commitSelBtn.disabled = selectedCount === 0;
    commitConfBtn.textContent = `只寫入已確認 Tag（${confirmedCount} 題）`;
    commitConfBtn.disabled = confirmedCount === 0;
    clearBtn.disabled = state.reviewQueue.length === 0;
  }

  function persistReviewItemNow(reviewId) {
    const prevTimer = reviewSaveTimers.get(reviewId);
    if (prevTimer) {
      clearTimeout(prevTimer);
      reviewSaveTimers.delete(reviewId);
    }
    const item = state.reviewQueue.find((i) => i.reviewId === reviewId);
    if (!item) return Promise.resolve();

    const previousInFlight = reviewSaveInFlight.get(reviewId) || Promise.resolve();
    const run = previousInFlight
      .catch(() => {})
      .then(async () => {
        const latest = state.reviewQueue.find((i) => i.reviewId === reviewId);
        if (!latest) return;
        await apiFetch(`/api/review-queue/${encodeURIComponent(reviewId)}`, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            question: latest.question,
            tagConfirmed: latest.tagConfirmed,
          }),
        });
      });

    const tracked = run.finally(() => {
      if (reviewSaveInFlight.get(reviewId) === tracked) {
        reviewSaveInFlight.delete(reviewId);
      }
    });
    reviewSaveInFlight.set(reviewId, tracked);
    return tracked;
  }

  function scheduleReviewItemSave(reviewId) {
    const prev = reviewSaveTimers.get(reviewId);
    if (prev) clearTimeout(prev);
    const timer = setTimeout(() => {
      reviewSaveTimers.delete(reviewId);
      persistReviewItemNow(reviewId).catch(() => {
        // Silent background save; explicit flush before confirm/commit will retry or surface errors.
      });
    }, 450);
    reviewSaveTimers.set(reviewId, timer);
  }

  async function flushReviewItemSaves(reviewIds = null) {
    const targetIds = Array.isArray(reviewIds)
      ? Array.from(new Set(reviewIds.filter(Boolean)))
      : Array.from(new Set([...reviewSaveTimers.keys(), ...reviewSaveInFlight.keys()]));

    const tasks = [];
    for (const id of targetIds) {
      if (reviewSaveTimers.has(id)) {
        tasks.push(persistReviewItemNow(id));
      } else if (reviewSaveInFlight.has(id)) {
        tasks.push(reviewSaveInFlight.get(id));
      }
    }
    if (tasks.length > 0) {
      await Promise.all(tasks);
    }
  }

  function populateReviewMaterialFilter() {
    const select = document.getElementById('review-filter-material');
    if (!select) return;
    const prev = select.value;
    const sources = new Map();
    for (const item of state.reviewQueue) {
      const key = item.materialId || item.materialTitle || '未分類';
      const label = item.materialTitle || '未分類';
      if (!sources.has(key)) sources.set(key, label);
    }
    select.innerHTML = '<option value="">全部教材來源</option>';
    for (const [key, label] of sources.entries()) {
      const opt = document.createElement('option');
      opt.value = key;
      opt.textContent = label;
      select.appendChild(opt);
    }
    if (sources.has(prev)) select.value = prev;
  }

  function refreshReviewDuplicateIndicators() {
    const dupMap = detectReviewDuplicates(state.reviewQueue);
    const cards = document.querySelectorAll('#review-list .editor-card');
    cards.forEach((card) => {
      const reviewId = card.dataset.reviewId;
      const dup = dupMap.get(reviewId);
      const alertEl = card.querySelector('.dup-warning-banner');
      card.classList.toggle('has-duplicate', Boolean(dup));
      if (alertEl) {
        if (dup) {
          alertEl.textContent = formatDuplicateNotice(dup);
          alertEl.classList.remove('hidden');
        } else {
          alertEl.textContent = '';
          alertEl.classList.add('hidden');
        }
      }
    });
    return dupMap;
  }

  function renderReviewQueue() {
    const badge = document.getElementById('review-badge');
    const metaBanner = document.getElementById('review-meta-banner');
    const list = document.getElementById('review-list');

    populateReviewMaterialFilter();

    const totalCount = state.reviewQueue.length;
    const visibleItems = getFilteredReviewItems();
    const dupMap = detectReviewDuplicates(state.reviewQueue);

    badge.textContent = String(totalCount);
    updateReviewSelectionSummary();

    if (state.reviewMeta || dupMap.size > 0) {
      const m = state.reviewMeta || {};
      const parts = [];
      if (m.charCount) parts.push(`來源字數：${Number(m.charCount).toLocaleString()} 字元`);
      if (m.chunksProcessed) parts.push(`處理段數：${m.chunksProcessed} 段`);
      if (m.batchesProcessed) {
        parts.push(
          m.plannedBatches && m.partialResult
            ? `處理批次：${m.batchesProcessed} / ${m.plannedBatches} 批（部分保留）`
            : `處理批次：${m.batchesProcessed} 批`
        );
      }
      if (m.visionUsed) parts.push(`已看圖：${m.imagesUsed || 0} 張`);
      if (m.model) parts.push(`model=${m.model}`);
      if (dupMap.size > 0) {
        parts.push(`重複／相似警示：${dupMap.size} 題`);
      }

      const warningsList = Array.isArray(m.warnings) ? [...m.warnings] : [];
      const warningsHtml =
        warningsList.length > 0
          ? `<br /><strong>提醒：</strong>${escapeHtml(warningsList.join('；'))}`
          : '';
      metaBanner.innerHTML = `${escapeHtml(parts.join(' · ') || '已持久化保存待審核題目')}${warningsHtml}`;
      metaBanner.classList.remove('hidden');
    } else {
      metaBanner.classList.add('hidden');
      metaBanner.innerHTML = '';
    }

    if (visibleItems.length === 0) {
      list.innerHTML =
        totalCount === 0
          ? '<div class="empty-state">待審核區目前是空的。請從「功能 A」、「教材庫與定時排程」或「功能 B」產生題目。</div>'
          : '<div class="empty-state">目前篩選條件下沒有待審核題目。</div>';
      return;
    }

    list.innerHTML = '';
    visibleItems.forEach((entry, idx) => {
      const q = entry.question;
      const dup = dupMap.get(entry.reviewId);
      const isChecked = state.selectedReviewIds.has(entry.reviewId);
      const card = document.createElement('article');
      card.className = `editor-card${dup ? ' has-duplicate' : ''}`;
      card.dataset.reviewId = entry.reviewId;

      const visionChip = entry.visionUsed
        ? `<span class="chip chip-vision">已看圖 ${escapeHtml(entry.imageCount || 1)} 張</span>`
        : '';
      const sourceChip = entry.materialTitle
        ? `<span class="chip chip-ai">${escapeHtml(entry.materialTitle)}${entry.pageRange ? ` · ${escapeHtml(entry.pageRange)}` : ''}</span>`
        : '';
      const hasTags = Array.isArray(q.tags) && q.tags.length > 0;
      if (!hasTags && entry.tagConfirmed) {
        entry.tagConfirmed = false;
      }
      const missingTagChip = `<span class="chip chip-warn review-missing-tag-chip${hasTags ? ' hidden' : ''}">⚠️ 待手動命名 Tag</span>`;
      const confirmChipClass = hasTags && entry.tagConfirmed ? 'chip chip-confirmed' : 'chip';
      const confirmBtnLabel = !hasTags
        ? '待手動命名 Tag'
        : entry.tagConfirmed
          ? '✓ Tag 已確認'
          : '待確認 Tag';

      card.innerHTML = `
        <div class="q-card-top">
          <div class="q-tags">
            <label class="review-select-label">
              <input type="checkbox" class="review-select-cb" ${isChecked ? 'checked' : ''} />
              <span class="chip chip-primary">待審核 #${idx + 1}</span>
            </label>
            ${sourceChip}
            ${visionChip}
            ${missingTagChip}
            <button type="button" class="btn btn-sm ${confirmChipClass} review-toggle-tag-btn">
              ${confirmBtnLabel}
            </button>
          </div>
          <button type="button" class="btn btn-danger btn-sm review-remove-btn">刪除此題</button>
        </div>
        <div class="dup-warning-banner${dup ? '' : ' hidden'}">${dup ? escapeHtml(formatDuplicateNotice(dup)) : ''}</div>
        <div class="review-editor-body">${buildQuestionEditorHtml(q, `rev-${entry.reviewId}`, false)}</div>
      `;

      card.querySelector('.review-select-cb').addEventListener('change', (e) => {
        if (e.target.checked) state.selectedReviewIds.add(entry.reviewId);
        else state.selectedReviewIds.delete(entry.reviewId);
        updateReviewSelectionSummary();
      });

      card.querySelector('.review-toggle-tag-btn').addEventListener('click', async () => {
        const currentHasTags =
          Array.isArray(entry.question?.tags) && entry.question.tags.length > 0;
        if (!currentHasTags) {
          showToast('此題尚未命名任何分類 Tag，請先於下方「標籤」欄位手動命名後再確認');
          return;
        }
        const prevConfirmed = entry.tagConfirmed;
        try {
          await flushReviewItemSaves([entry.reviewId]);
          entry.tagConfirmed = !prevConfirmed;
          await apiFetch(`/api/review-queue/${encodeURIComponent(entry.reviewId)}`, {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              question: entry.question,
              tagConfirmed: entry.tagConfirmed,
            }),
          });
          renderReviewQueue();
        } catch (err) {
          entry.tagConfirmed = prevConfirmed;
          showToast(`更新確認狀態失敗：${err.message}`);
        }
      });

      const bodyEl = card.querySelector('.review-editor-body');
      bindEditorInteractions(bodyEl, () => {
        entry.question = readEditorElementValues(bodyEl, entry.question);
        const nextHasTags =
          Array.isArray(entry.question?.tags) && entry.question.tags.length > 0;
        if (!nextHasTags && entry.tagConfirmed) {
          entry.tagConfirmed = false;
        }
        const missingChipEl = card.querySelector('.review-missing-tag-chip');
        if (missingChipEl) {
          missingChipEl.classList.toggle('hidden', nextHasTags);
        }
        const emptyHintEl = bodyEl.querySelector('.ed-empty-tag-hint');
        if (emptyHintEl) {
          emptyHintEl.classList.toggle('hidden', nextHasTags);
        }
        const toggleBtn = card.querySelector('.review-toggle-tag-btn');
        if (toggleBtn) {
          toggleBtn.className = `btn btn-sm ${
            nextHasTags && entry.tagConfirmed ? 'chip chip-confirmed' : 'chip'
          } review-toggle-tag-btn`;
          toggleBtn.textContent = !nextHasTags
            ? '待手動命名 Tag'
            : entry.tagConfirmed
              ? '✓ Tag 已確認'
              : '待確認 Tag';
        }
        updateReviewSelectionSummary();
        refreshReviewDuplicateIndicators();
        scheduleReviewItemSave(entry.reviewId);
      });

      card.querySelector('.review-remove-btn').addEventListener('click', async () => {
        const pendingTimer = reviewSaveTimers.get(entry.reviewId);
        if (pendingTimer) {
          clearTimeout(pendingTimer);
          reviewSaveTimers.delete(entry.reviewId);
        }
        try {
          await apiFetch(`/api/review-queue/${encodeURIComponent(entry.reviewId)}`, {
            method: 'DELETE',
          });
          state.reviewQueue = state.reviewQueue.filter((i) => i.reviewId !== entry.reviewId);
          state.selectedReviewIds.delete(entry.reviewId);
          renderReviewQueue();
        } catch (err) {
          showToast(`刪除失敗：${err.message}`);
        }
      });

      list.appendChild(card);
    });
  }

  async function loadReviewQueue() {
    const data = await apiFetch('/api/review-queue');
    state.reviewQueue = Array.isArray(data.items) ? data.items : [];
    renderReviewQueue();
  }

  function renderSchedulerAndMaterials() {
    const overview = state.schedulerOverview;
    const materials = state.materials || [];
    document.getElementById('materials-badge').textContent = String(materials.length);

    if (overview?.scheduler) {
      const s = overview.scheduler;
      document.getElementById('sched-enabled').checked = Boolean(s.enabled);
      document.getElementById('sched-interval').value = String(s.intervalHours || 2);
      document.getElementById('sched-max-batches').value = String(s.maxBatchesPerTick || 1);
      document.getElementById('sched-min-quota').value = String(s.minQuotaPercent ?? 15);
      document.getElementById('sched-quiet-enabled').checked = Boolean(s.quietHoursEnabled);
      document.getElementById('sched-quiet-start').value = String(s.quietStartHour ?? 1);
      document.getElementById('sched-quiet-end').value = String(s.quietEndHour ?? 7);

      const matSelect = document.getElementById('sched-active-material');
      matSelect.innerHTML = '<option value="">自動依序挑選待處理教材</option>';
      materials.forEach((m) => {
        const opt = document.createElement('option');
        opt.value = m.id;
        opt.textContent = `${m.title} (${m.completedChunks}/${m.totalChunks} 批)`;
        matSelect.appendChild(opt);
      });
      matSelect.value = s.activeMaterialId || '';

      const countdownEl = document.getElementById('sched-countdown');
      if (!s.enabled) {
        countdownEl.textContent = '排程目前為暫停狀態';
      } else if (overview.inQuietHours) {
        countdownEl.textContent = '目前位於靜音時段，暫停自動執行';
      } else if (s.backoffUntil && Date.parse(s.backoffUntil) > Date.now()) {
        const mins = Math.max(1, Math.ceil((Date.parse(s.backoffUntil) - Date.now()) / 60000));
        countdownEl.textContent = `錯誤退避中（約 ${mins} 分後重試）：${s.lastError || ''}`;
      } else if (s.lastSkipReason && s.nextTickAt) {
        const mins = Math.max(0, Math.ceil((Date.parse(s.nextTickAt) - Date.now()) / 60000));
        countdownEl.textContent = `${s.lastSkipReason}（下次檢查：約 ${mins} 分鐘後）`;
      } else if (s.nextTickAt) {
        const mins = Math.max(0, Math.ceil((Date.parse(s.nextTickAt) - Date.now()) / 60000));
        countdownEl.textContent = `下次預計執行：約 ${mins} 分鐘後 (${new Date(s.nextTickAt).toLocaleTimeString()})`;
      } else {
        countdownEl.textContent = '排程已就緒';
      }
    }

    const activeBanner = document.getElementById('active-job-banner');
    if (overview?.activeJob) {
      const j = overview.activeJob;
      activeBanner.innerHTML = `
        <div class="row-between">
          <div>
            <strong>正在執行：</strong>${escapeHtml(j.kind)}${j.materialTitle ? ` · ${escapeHtml(j.materialTitle)}` : ''}${j.pageRange ? `（${escapeHtml(j.pageRange)}）` : ''}
          </div>
          <button type="button" id="cancel-active-job-btn" class="btn btn-danger btn-sm">取消執行中任務</button>
        </div>
      `;
      activeBanner.classList.remove('hidden');
      activeBanner.querySelector('#cancel-active-job-btn').addEventListener('click', async () => {
        try {
          const res = await apiFetch('/api/scheduler/cancel', { method: 'POST' });
          showToast(res.message || '已取消執行中任務');
          await loadSchedulerAndMaterials();
        } catch (err) {
          showToast(`取消失敗：${err.message}`);
        }
      });
    } else {
      activeBanner.classList.add('hidden');
      activeBanner.innerHTML = '';
    }

    const matList = document.getElementById('materials-list');
    if (materials.length === 0) {
      matList.innerHTML = '<div class="empty-state">目前尚未加入任何教材。請於上方表單上傳 .pptx 或 .pdf 講義。</div>';
    } else {
      matList.innerHTML = materials
        .map((m) => {
          const pct = m.totalChunks > 0 ? Math.round((m.completedChunks / m.totalChunks) * 100) : 0;
          const nextChunk = (m.chunks || []).find((c) => c.status === 'pending');
          const statusLabel =
            m.status === 'completed' ? '全教材已覆蓋' : m.status === 'paused' ? '已暫停' : '待排程／進行中';
          const tagChips = (m.tags || []).map((t) => `<span class="chip">${escapeHtml(t)}</span>`).join('');
          const isRunningThis = overview?.activeJob?.materialId === m.id;
          return `
            <article class="q-card" data-mat-id="${escapeHtml(m.id)}">
              <div class="q-card-top">
                <div class="q-tags">
                  <span class="chip chip-primary">${escapeHtml(m.format.toUpperCase())}</span>
                  <span class="chip ${m.status === 'completed' ? 'chip-confirmed' : ''}">${escapeHtml(statusLabel)}</span>
                  <span class="chip">已覆蓋 ${escapeHtml(m.completedChunks)} / ${escapeHtml(m.totalChunks)} 批（共產出 ${escapeHtml(m.generatedTotal || 0)} 題）</span>
                  ${
                    m.enableVision && m.hasImages
                      ? `<span class="chip chip-vision">${m.format === 'pptx' && m.pptxVisionMode === 'full_slide' ? '整頁渲染看圖' : '看圖啟用'}（${escapeHtml(m.totalImages || 0)} 張圖）</span>`
                      : ''
                  }
                  ${tagChips}
                </div>
                <div class="actions">
                  ${
                    nextChunk
                      ? `<button type="button" class="btn btn-primary btn-sm mat-run-next-btn" data-id="${escapeHtml(m.id)}" ${overview?.activeJob ? 'disabled' : ''}>
                          ${isRunningThis ? '執行中...' : `立即跑下一批 (${escapeHtml(nextChunk.pageRange)})`}
                        </button>`
                      : ''
                  }
                  ${
                    m.status !== 'completed'
                      ? `<button type="button" class="btn btn-secondary btn-sm mat-toggle-pause-btn" data-id="${escapeHtml(m.id)}" data-status="${escapeHtml(m.status)}">
                          ${m.status === 'paused' ? '恢復排程' : '暫停'}
                        </button>`
                      : ''
                  }
                  <button type="button" class="btn btn-danger btn-sm mat-delete-btn" data-id="${escapeHtml(m.id)}">刪除</button>
                </div>
              </div>
              <strong>${escapeHtml(m.title)}</strong>
              <span class="help-text">（檔名：${escapeHtml(m.originalFilename)} · 難度：${escapeHtml(m.difficulty)}）</span>
              <div class="progress-bar-track"><div class="progress-bar-fill" style="width:${pct}%"></div></div>
            </article>
          `;
        })
        .join('');
    }

    const jobsList = document.getElementById('jobs-list');
    const jobs = overview?.jobs || [];
    if (jobs.length === 0) {
      jobsList.innerHTML = '<div class="empty-state">尚無執行紀錄。</div>';
    } else {
      jobsList.innerHTML = jobs
        .map((j) => {
          const statusChip =
            j.status === 'completed'
              ? '<span class="chip chip-confirmed">成功</span>'
              : j.status === 'skipped_quota'
                ? '<span class="chip chip-warn">配額避讓跳過</span>'
                : j.status === 'cancelled'
                  ? '<span class="chip">已取消</span>'
                  : j.status === 'interrupted'
                    ? '<span class="chip chip-warn">服務中斷</span>'
                    : j.status === 'timeout'
                      ? '<span class="chip chip-warn">執行逾時</span>'
                      : '<span class="chip chip-exam">失敗</span>';
          const warnLine =
            Array.isArray(j.warnings) && j.warnings.length > 0 && j.status === 'skipped_quota'
              ? `<div class="field-warning">${escapeHtml(j.warnings.join('；'))}</div>`
              : '';
          return `
            <div class="job-row">
              <div>
                ${statusChip}
                <strong>${escapeHtml(j.materialTitle)}</strong> · 第 ${escapeHtml(j.chunkIndex)}/${escapeHtml(j.totalChunks)} 批（${escapeHtml(j.pageRange)}）
                ${j.visionUsed ? `· 看圖 ${escapeHtml(j.imageCount)} 張` : ''}
                ${warnLine}
                ${j.error ? `<div class="field-warning">${escapeHtml(j.error)}</div>` : ''}
              </div>
              <div class="help-text">
                產出 ${escapeHtml(j.generatedCount)} 題 · ${escapeHtml(new Date(j.finishedAt || j.startedAt).toLocaleString())}
              </div>
            </div>
          `;
        })
        .join('');
    }
  }

  async function loadSchedulerAndMaterials() {
    const prevActiveJob = state.schedulerOverview?.activeJob || null;
    const [overview, matData] = await Promise.all([
      apiFetch('/api/scheduler'),
      apiFetch('/api/materials'),
    ]);
    state.schedulerOverview = overview;
    state.materials = matData.materials || [];
    renderSchedulerAndMaterials();

    if (prevActiveJob && !overview?.activeJob) {
      await loadReviewQueue().catch(() => {});
      const finishedJob = prevActiveJob.jobId
        ? (overview?.jobs || []).find((j) => j.id === prevActiveJob.jobId)
        : (overview?.jobs || [])[0];
      if (finishedJob) {
        if (finishedJob.status === 'completed') {
          showToast(
            `背景出題完成：「${finishedJob.materialTitle}（${finishedJob.pageRange}）」新增 ${finishedJob.generatedCount} 題至待審核區`
          );
        } else if (finishedJob.status === 'timeout' || finishedJob.status === 'failed' || finishedJob.status === 'interrupted') {
          showToast(`背景任務未完成：${finishedJob.error || finishedJob.status}`);
        }
      }
    }
  }

  function bindCharCounter(textareaId, counterId, warningId) {
    const textarea = document.getElementById(textareaId);
    const counter = document.getElementById(counterId);
    const warning = document.getElementById(warningId);

    const update = () => {
      const len = textarea.value.length;
      counter.textContent = `${len.toLocaleString()} 字元`;
      const over = len > maxDirectChars;
      counter.classList.toggle('warn', over);
      warning.classList.toggle('hidden', !over);
    };

    textarea.addEventListener('input', update);
    update();
  }

  function startElapsedTimer(el, label) {
    const started = Date.now();
    el.classList.remove('hidden');
    el.textContent = `${label}（0 秒）`;
    return setInterval(() => {
      const sec = Math.floor((Date.now() - started) / 1000);
      el.textContent = `${label}（已耗時 ${sec} 秒）`;
    }, 1000);
  }

  function openBankEditModal(questionObj) {
    const modal = document.getElementById('edit-modal');
    const body = document.getElementById('edit-modal-body');
    document.getElementById('edit-modal-title').textContent = `編輯題目（${questionObj.id}）`;
    body.innerHTML = buildQuestionEditorHtml(questionObj, 'modal', true);
    bindEditorInteractions(body);

    body.querySelector('.ed-save-bank').addEventListener('click', async () => {
      const updated = readEditorElementValues(body, questionObj);
      if (!Array.isArray(updated.tags) || updated.tags.length === 0) {
        showToast('寫入阻擋：題庫中的題目至少須保留 1 個非空 Tag，請先手動命名 Tag');
        return;
      }
      try {
        await apiFetch(`/api/questions/${encodeURIComponent(questionObj.id)}`, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(updated),
        });
        modal.classList.add('hidden');
        showToast('已更新題目並寫入 questions.json');
        await Promise.all([loadBankQuestions(), loadPublishStatus()]);
      } catch (err) {
        showToast(`更新失敗：${err.message}`);
      }
    });

    modal.classList.remove('hidden');
  }

  function wireEvents() {
    document.querySelectorAll('.tab-btn').forEach((btn) => {
      btn.addEventListener('click', () => switchTab(btn.dataset.tab));
    });

    document.getElementById('refresh-health-btn').addEventListener('click', () => {
      loadHealth(true);
      loadModels(true);
      loadPublishStatus();
    });

    document.getElementById('publish-refresh-btn').addEventListener('click', () => {
      document.getElementById('publish-result-banner').classList.add('hidden');
      loadPublishStatus();
    });

    document.getElementById('publish-submit-btn').addEventListener('click', async () => {
      const st = state.publishStatus;
      if (!st || !st.canPublish) {
        showToast('目前沒有可發布的題庫變更或受到安全護欄攔截');
        return;
      }
      const noteInput = document.getElementById('publish-note-input');
      const resultBanner = document.getElementById('publish-result-banner');
      const submitBtn = document.getElementById('publish-submit-btn');
      const customNote = noteInput ? noteInput.value.trim() : '';
      const previewMsg = customNote || st.defaultCommitMessage;

      const confirmed = confirm(
        `確定要將目前題庫（共 ${st.questionCount} 題）一鍵提交並推送至 GitHub main 分支嗎？\n\n` +
          `• 僅會納入檔案：web/public/data/questions.json\n` +
          `• Commit 訊息：${previewMsg}\n` +
          `• 推送完成後，GitHub Actions 將自動建置並在約 1–2 分鐘後更新公開練習網站。`
      );
      if (!confirmed) return;

      submitBtn.disabled = true;
      resultBanner.classList.add('hidden');
      try {
        const res = await apiFetch('/api/publish/questions', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ note: customNote }),
        });
        if (noteInput) noteInput.value = '';
        state.publishStatus = res.status || state.publishStatus;
        renderPublishStatus();
        resultBanner.textContent = `${res.message}${res.commitSha ? `（Commit: ${res.commitSha}）` : ''}`;
        resultBanner.classList.remove('hidden');
        showToast('已推送題庫至 GitHub！約 1–2 分鐘後公開練習站將自動更新');
      } catch (err) {
        showToast(`發布失敗：${err.message}`);
        await loadPublishStatus();
      }
    });

    document.getElementById('refresh-usage-btn').addEventListener('click', () => {
      loadUsage(true);
    });

    ['gen', 'exam', 'mat'].forEach((prefix) => {
      const select = document.getElementById(`${prefix}-model-select`);
      if (select) {
        select.addEventListener('change', () => updateModelHint(prefix));
      }
    });

    bindCharCounter('gen-text', 'gen-char-counter', 'gen-length-warning');
    bindCharCounter('exam-text', 'exam-char-counter', 'exam-length-warning');

    // 功能 A：AI 單次出題
    document.getElementById('generate-form').addEventListener('submit', async (e) => {
      e.preventDefault();
      const form = e.currentTarget;
      const submitBtn = document.getElementById('gen-submit-btn');
      const cancelBtn = document.getElementById('gen-cancel-btn');
      const progressEl = document.getElementById('gen-progress');
      const errBox = document.getElementById('gen-error-box');
      renderErrorBox(errBox, '');

      const abortController = new AbortController();
      const onCancel = () => abortController.abort();
      cancelBtn.addEventListener('click', onCancel, { once: true });
      cancelBtn.classList.remove('hidden');
      submitBtn.disabled = true;

      let timer = null;
      let uploadCtx = null;
      try {
        uploadCtx = await prepareFormDataWithChunkedUpload(form, 'gen-file', {
          purpose: 'document',
          signal: abortController.signal,
          progressEl,
        });
        const { formData } = uploadCtx;
        formData.set('autoChunk', document.getElementById('gen-auto-chunk').checked ? 'true' : 'false');
        formData.set('enableVision', document.getElementById('gen-enable-vision').checked ? 'true' : 'false');
        formData.set('pptxVisionMode', document.getElementById('gen-pptx-vision-mode').value || 'embedded');
        formData.set('model', getSelectedModelValue('gen'));
        formData.set('pastExamRefTags', Array.from(state.genRefTags).join(','));
        formData.delete('modelSelect');

        timer = startElapsedTimer(progressEl, '正在呼叫本機 agy 出題中...');
        const res = await apiFetch('/api/ai/generate', {
          method: 'POST',
          body: formData,
          signal: abortController.signal,
        });
        state.reviewMeta = res.meta || null;
        await loadReviewQueue();
        (res.reviewItems || []).forEach((item) => state.selectedReviewIds.add(item.reviewId));
        renderReviewQueue();
        switchTab('review');
        showToast(
          res.meta?.partialResult
            ? `部分批次完成：已為您保留 ${(res.questions || []).length} 題，請查看待審核區提醒`
            : `已產出 ${(res.questions || []).length} 題（持久保存於待審核區）`
        );
      } catch (err) {
        if (uploadCtx?.cleanupAbort) {
          await uploadCtx.cleanupAbort();
        }
        if (err.name === 'AbortError' || abortController.signal.aborted) {
          showToast('已取消上傳／AI 出題，後端已同步清理暫存與 agy 子行程');
        } else {
          renderErrorBox(errBox, 'AI 出題失敗', formatUploadAwareErrorMessage(err), err.stderr);
        }
      } finally {
        cancelBtn.removeEventListener('click', onCancel);
        cancelBtn.classList.add('hidden');
        if (timer) clearInterval(timer);
        progressEl.classList.add('hidden');
        submitBtn.disabled = false;
      }
    });

    // 教材庫與定時排程
    document.getElementById('scheduler-form').addEventListener('submit', async (e) => {
      e.preventDefault();
      try {
        const payload = {
          enabled: document.getElementById('sched-enabled').checked,
          intervalHours: Number(document.getElementById('sched-interval').value),
          maxBatchesPerTick: Number(document.getElementById('sched-max-batches').value),
          minQuotaPercent: Number(document.getElementById('sched-min-quota').value),
          activeMaterialId: document.getElementById('sched-active-material').value,
          quietHoursEnabled: document.getElementById('sched-quiet-enabled').checked,
          quietStartHour: Number(document.getElementById('sched-quiet-start').value),
          quietEndHour: Number(document.getElementById('sched-quiet-end').value),
        };
        const overview = await apiFetch('/api/scheduler', {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload),
        });
        state.schedulerOverview = overview;
        renderSchedulerAndMaterials();
        loadUsage(false);
        loadHealth(false);
        showToast('排程設定已儲存');
      } catch (err) {
        showToast(`儲存排程失敗：${err.message}`);
      }
    });

    document.getElementById('material-upload-form').addEventListener('submit', async (e) => {
      e.preventDefault();
      const form = e.currentTarget;
      const btn = document.getElementById('mat-upload-btn');
      const cancelBtn = document.getElementById('mat-cancel-btn');
      const progressEl = document.getElementById('mat-progress');
      const errBox = document.getElementById('mat-error-box');
      renderErrorBox(errBox, '');

      const abortController = new AbortController();
      const onCancel = () => abortController.abort();
      cancelBtn.addEventListener('click', onCancel, { once: true });
      cancelBtn.classList.remove('hidden');
      btn.disabled = true;

      let uploadCtx = null;
      try {
        uploadCtx = await prepareFormDataWithChunkedUpload(form, 'mat-file', {
          purpose: 'document',
          signal: abortController.signal,
          progressEl,
        });
        const { formData } = uploadCtx;
        formData.set('enableVision', document.getElementById('mat-enable-vision').checked ? 'true' : 'false');
        formData.set('pptxVisionMode', document.getElementById('mat-pptx-vision-mode').value || 'embedded');
        formData.set('model', getSelectedModelValue('mat'));
        formData.set('pastExamRefTags', Array.from(state.matRefTags).join(','));
        formData.delete('modelSelect');

        progressEl.classList.remove('hidden');
        progressEl.textContent = '正在解析教材並建立分批覆蓋計畫...';

        const res = await apiFetch('/api/materials', {
          method: 'POST',
          body: formData,
          signal: abortController.signal,
        });
        form.reset();
        document.getElementById('mat-enable-vision').checked = true;
        showToast(`已新增教材「${res.material.title}」（共 ${res.material.totalChunks} 批）`);
        await loadSchedulerAndMaterials();
      } catch (err) {
        if (uploadCtx?.cleanupAbort) {
          await uploadCtx.cleanupAbort();
        }
        if (err.name === 'AbortError' || abortController.signal.aborted) {
          showToast('已取消教材上傳並清除伺服器暫存');
        } else {
          renderErrorBox(errBox, '新增教材失敗', formatUploadAwareErrorMessage(err));
        }
      } finally {
        cancelBtn.removeEventListener('click', onCancel);
        cancelBtn.classList.add('hidden');
        progressEl.classList.add('hidden');
        btn.disabled = false;
      }
    });

    document.getElementById('materials-refresh-btn').addEventListener('click', () => {
      loadSchedulerAndMaterials().catch((err) => showToast(err.message));
    });

    const inboxRefreshBtn = document.getElementById('inbox-refresh-btn');
    if (inboxRefreshBtn) {
      inboxRefreshBtn.addEventListener('click', () => {
        const errBox = document.getElementById('inbox-error-box');
        if (errBox) renderErrorBox(errBox, '');
        loadInboxFiles()
          .then(() => showToast(`已重新整理收件匣（${state.inboxFiles.length} 個檔案）`))
          .catch((err) => showToast(err.message));
      });
    }

    const inboxListEl = document.getElementById('inbox-file-list');
    if (inboxListEl) {
      inboxListEl.addEventListener('click', async (e) => {
        const importBtn = e.target.closest('.inbox-import-btn');
        if (!importBtn) return;
        const filename = importBtn.dataset.filename;
        if (!filename) return;

        const errBox = document.getElementById('inbox-error-box');
        renderErrorBox(errBox, '');

        const keepOriginal = Boolean(document.getElementById('inbox-keep-original')?.checked);
        const origLabel = importBtn.textContent;
        importBtn.disabled = true;
        importBtn.textContent = '驗證與匯入中...';

        try {
          const payload = {
            filename,
            keepOriginal,
            title: document.getElementById('mat-title')?.value?.trim() || '',
            sourceLabel: document.getElementById('mat-source-label')?.value?.trim() || '',
            tags: document.getElementById('mat-tags')?.value?.trim() || '',
            questionsPerBatch: Number(document.getElementById('mat-count')?.value || 5),
            difficulty: document.getElementById('mat-difficulty')?.value || 'high_block',
            questionType: document.getElementById('mat-type')?.value || 'single',
            effort: document.getElementById('mat-effort')?.value || '',
            model: getSelectedModelValue('mat'),
            styleInstructions: document.getElementById('mat-style')?.value?.trim() || '',
            pastExamRefText: document.getElementById('mat-past-exam-ref-text')?.value || '',
            pastExamRefTags: Array.from(state.matRefTags),
            enableVision: Boolean(document.getElementById('mat-enable-vision')?.checked),
            pptxVisionMode: document.getElementById('mat-pptx-vision-mode')?.value || 'embedded',
          };

          const res = await apiFetch('/api/inbox/import', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(payload),
          });
          showToast(
            `已從收件匣匯入「${res.material.title}」（共 ${res.material.totalChunks} 批${res.removedFromInbox ? '，已移除原檔' : ''}）`
          );
          await Promise.all([loadSchedulerAndMaterials(), loadInboxFiles()]);
        } catch (err) {
          renderErrorBox(errBox, '收件匣匯入失敗', formatUploadAwareErrorMessage(err));
          importBtn.disabled = false;
          importBtn.textContent = origLabel;
        }
      });
    }

    document.getElementById('materials-list').addEventListener('click', async (e) => {
      const runBtn = e.target.closest('.mat-run-next-btn');
      const pauseBtn = e.target.closest('.mat-toggle-pause-btn');
      const delBtn = e.target.closest('.mat-delete-btn');

      if (runBtn) {
        const id = runBtn.dataset.id;
        runBtn.disabled = true;
        try {
          const res = await apiFetch(`/api/materials/${encodeURIComponent(id)}/run-next`, {
            method: 'POST',
          });
          if (res.accepted) {
            showToast(
              res.message ||
                `已於背景啟動單批出題（Job: ${res.jobId || ''}），重整或關閉分頁不會中斷執行`
            );
            await loadSchedulerAndMaterials();
          } else if (res.job) {
            showToast(
              `完成「${res.job.pageRange}」，新增 ${(res.addedReviewItems || []).length} 題至待審核區`
            );
            await Promise.all([loadSchedulerAndMaterials(), loadReviewQueue()]);
          }
        } catch (err) {
          showToast(`執行失敗：${err.message}`);
          await loadSchedulerAndMaterials().catch(() => {});
        }
      } else if (pauseBtn) {
        const id = pauseBtn.dataset.id;
        const nextStatus = pauseBtn.dataset.status === 'paused' ? 'active' : 'paused';
        try {
          await apiFetch(`/api/materials/${encodeURIComponent(id)}`, {
            method: 'PATCH',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ status: nextStatus }),
          });
          await loadSchedulerAndMaterials();
        } catch (err) {
          showToast(`狀態更新失敗：${err.message}`);
        }
      } else if (delBtn) {
        const id = delBtn.dataset.id;
        if (!confirm('確定要刪除這份教材與其原始上傳檔案嗎？（已產出至待審核區的題目會保留）')) return;
        try {
          await apiFetch(`/api/materials/${encodeURIComponent(id)}`, { method: 'DELETE' });
          showToast('已刪除教材');
          await loadSchedulerAndMaterials();
        } catch (err) {
          showToast(`刪除失敗：${err.message}`);
        }
      }
    });

    // 功能 B-1：結構化匯入
    async function submitStructuredImport(commit) {
      const form = document.getElementById('structured-import-form');
      const fileInput = document.getElementById('struct-file');
      const errBox = document.getElementById('struct-error-box');
      renderErrorBox(errBox, '');

      if (!fileInput.files || fileInput.files.length === 0) {
        renderErrorBox(errBox, '請先選擇要上傳的 .csv 或 .json 檔案');
        return;
      }

      const formData = new FormData(form);
      formData.set('commit', commit ? 'true' : 'false');

      try {
        let res;
        try {
          res = await apiFetch('/api/import/structured', {
            method: 'POST',
            body: formData,
          });
        } catch (firstErr) {
          if (commit && firstErr.status === 409 && Array.isArray(firstErr.duplicates) && firstErr.duplicates.length > 0) {
            const proceed = confirm(
              `偵測到 ${firstErr.duplicates.length} 題與現有題庫或同批題目高度相似／重複。\n確定仍要直接寫入題庫嗎？（建議按「取消」改用「上傳至待審核區預覽」逐題檢查）`
            );
            if (!proceed) return;
            formData.set('allowDuplicates', 'true');
            res = await apiFetch('/api/import/structured', {
              method: 'POST',
              body: formData,
            });
          } else {
            throw firstErr;
          }
        }

        if (commit) {
          showToast(`已直接寫入 ${res.added} 題考古題至題庫（目前共 ${res.total} 題）`);
          fileInput.value = '';
          await Promise.all([loadBankQuestions(), loadPublishStatus()]);
          switchTab('manage');
        } else {
          if (res.rowErrors && res.rowErrors.length > 0) {
            renderErrorBox(
              errBox,
              `有 ${res.rowErrors.length} 筆資料格式驗證未通過`,
              '其餘有效題目已放入待審核區，請修正錯誤筆數後再補充匯入。',
              '',
              res.rowErrors
            );
          }
          if ((res.questions || []).length > 0) {
            state.reviewMeta = null;
            await loadReviewQueue();
            (res.reviewItems || []).forEach((item) => state.selectedReviewIds.add(item.reviewId));
            renderReviewQueue();
            switchTab('review');
            showToast(`已解析 ${res.questions.length} 題進入持久化待審核區`);
          }
        }
      } catch (err) {
        renderErrorBox(
          errBox,
          '結構化匯入失敗',
          formatUploadAwareErrorMessage(err),
          '',
          err.rowErrors
        );
      }
    }

    document
      .getElementById('struct-commit-btn')
      .addEventListener('click', () => submitStructuredImport(true));
    document
      .getElementById('struct-preview-btn')
      .addEventListener('click', () => submitStructuredImport(false));

    // 功能 B-2：非結構化考古題 AI 解析
    document.getElementById('past-exam-ai-form').addEventListener('submit', async (e) => {
      e.preventDefault();
      const form = e.currentTarget;
      const submitBtn = document.getElementById('exam-submit-btn');
      const cancelBtn = document.getElementById('exam-cancel-btn');
      const progressEl = document.getElementById('exam-progress');
      const errBox = document.getElementById('exam-error-box');
      renderErrorBox(errBox, '');

      const abortController = new AbortController();
      const onCancel = () => abortController.abort();
      cancelBtn.addEventListener('click', onCancel, { once: true });
      cancelBtn.classList.remove('hidden');
      submitBtn.disabled = true;

      let timer = null;
      let uploadCtx = null;
      try {
        uploadCtx = await prepareFormDataWithChunkedUpload(form, 'exam-file', {
          purpose: 'document',
          signal: abortController.signal,
          progressEl,
        });
        const { formData } = uploadCtx;
        formData.set(
          'autoExplain',
          document.getElementById('exam-auto-explain').checked ? 'true' : 'false'
        );
        formData.set(
          'autoChunk',
          document.getElementById('exam-auto-chunk').checked ? 'true' : 'false'
        );
        formData.set('model', getSelectedModelValue('exam'));
        formData.delete('modelSelect');

        timer = startElapsedTimer(progressEl, '正在呼叫本機 agy 解析考古題中...');
        const res = await apiFetch('/api/ai/parse-past-exam', {
          method: 'POST',
          body: formData,
          signal: abortController.signal,
        });
        state.reviewMeta = res.meta || null;
        await loadReviewQueue();
        (res.reviewItems || []).forEach((item) => state.selectedReviewIds.add(item.reviewId));
        renderReviewQueue();
        switchTab('review');
        showToast(
          res.meta?.partialResult
            ? `部分段落完成：已為您保留 ${(res.questions || []).length} 題考古題，請查看待審核區提醒`
            : `已解析 ${(res.questions || []).length} 題考古題（持久保存於待審核區）`
        );
      } catch (err) {
        if (uploadCtx?.cleanupAbort) {
          await uploadCtx.cleanupAbort();
        }
        if (err.name === 'AbortError' || abortController.signal.aborted) {
          showToast('已取消上傳／考古題解析，後端已同步清理暫存與 agy 子行程');
        } else {
          renderErrorBox(
            errBox,
            '考古題 AI 解析失敗',
            formatUploadAwareErrorMessage(err),
            err.stderr
          );
        }
      } finally {
        cancelBtn.removeEventListener('click', onCancel);
        cancelBtn.classList.add('hidden');
        if (timer) clearInterval(timer);
        progressEl.classList.add('hidden');
        submitBtn.disabled = false;
      }
    });

    // 持久化待審核與 Tag 確認區
    ['review-filter-material', 'review-filter-tag-status'].forEach((id) => {
      document.getElementById(id).addEventListener('change', () => renderReviewQueue());
    });

    document.getElementById('review-refresh-btn').addEventListener('click', () => {
      loadReviewQueue().catch((err) => showToast(err.message));
    });

    document.getElementById('review-select-all-btn').addEventListener('click', () => {
      getFilteredReviewItems().forEach((i) => state.selectedReviewIds.add(i.reviewId));
      renderReviewQueue();
    });

    document.getElementById('review-select-unconfirmed-btn').addEventListener('click', () => {
      getFilteredReviewItems()
        .filter((i) => !i.tagConfirmed)
        .forEach((i) => state.selectedReviewIds.add(i.reviewId));
      renderReviewQueue();
    });

    document.getElementById('review-unselect-all-btn').addEventListener('click', () => {
      state.selectedReviewIds.clear();
      renderReviewQueue();
    });

    document.getElementById('bulk-apply-tags-btn').addEventListener('click', async () => {
      const reviewIds = Array.from(state.selectedReviewIds);
      if (reviewIds.length === 0) {
        showToast('請先勾選欲修改 Tag 的待審核題目');
        return;
      }
      const mode = document.getElementById('bulk-tag-mode').value;
      const tags = document.getElementById('bulk-tags-input').value;
      const markTagConfirmed = document.getElementById('bulk-mark-confirmed').checked;
      if (mode === 'replace' && parseClientTagsList(tags).length === 0 && markTagConfirmed) {
        showToast('無法將標籤清空並同時標記為「已確認 Tag」，請先輸入至少 1 個分類標籤');
        return;
      }

      try {
        await flushReviewItemSaves(reviewIds);
        const res = await apiFetch('/api/review-queue/bulk-tags', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ reviewIds, mode, tags, markTagConfirmed }),
        });
        showToast(`已更新 ${res.updatedCount} 題的分類標籤`);
        await loadReviewQueue();
      } catch (err) {
        showToast(`批量更新 Tag 失敗：${err.message}`);
      }
    });

    document.getElementById('review-clear-btn').addEventListener('click', async () => {
      if (!confirm('確定要清空持久化待審核區的所有題目嗎？')) return;
      try {
        await apiFetch('/api/review-queue', { method: 'DELETE' });
        state.reviewQueue = [];
        state.reviewMeta = null;
        state.selectedReviewIds.clear();
        renderReviewQueue();
      } catch (err) {
        showToast(`清空失敗：${err.message}`);
      }
    });

    async function commitReviewItems({ onlyTagConfirmed }) {
      const targetItems = onlyTagConfirmed
        ? state.reviewQueue.filter((i) => i.tagConfirmed)
        : state.reviewQueue.filter((i) => state.selectedReviewIds.has(i.reviewId));

      const missingTagItems = targetItems.filter(
        (i) => !Array.isArray(i.question?.tags) || i.question.tags.length === 0
      );
      if (missingTagItems.length > 0) {
        showToast(
          `寫入阻擋：共有 ${missingTagItems.length} 題尚未命名 Tag，請先於「標籤」欄位手動命名至少 1 個 Tag 後再寫入題庫！`
        );
        updateReviewSelectionSummary();
        return;
      }

      const payload = onlyTagConfirmed
        ? { onlyTagConfirmed: true }
        : { reviewIds: Array.from(state.selectedReviewIds) };

      const btn = onlyTagConfirmed
        ? document.getElementById('review-commit-confirmed-btn')
        : document.getElementById('review-commit-selected-btn');
      btn.disabled = true;

      try {
        await flushReviewItemSaves(targetItems.map((i) => i.reviewId));
        let res;
        try {
          res = await apiFetch('/api/review-queue/commit', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(payload),
          });
        } catch (firstErr) {
          if (firstErr.status === 409 && Array.isArray(firstErr.duplicates) && firstErr.duplicates.length > 0) {
            const ok = confirm(
              `偵測到 ${firstErr.duplicates.length} 題與現有題庫或同批題幹高度相似／重複。\n確定仍要強制寫入題庫嗎？`
            );
            if (!ok) {
              updateReviewSelectionSummary();
              return;
            }
            res = await apiFetch('/api/review-queue/commit', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ ...payload, allowDuplicates: true }),
            });
          } else {
            throw firstErr;
          }
        }

        state.reviewMeta = null;
        await Promise.all([loadBankQuestions(), loadReviewQueue(), loadPublishStatus()]);
        switchTab('manage');
        showToast(`已成功寫入 ${res.added} 題（題庫總計 ${res.total} 題）`);
      } catch (err) {
        showToast(`寫入題庫失敗：${err.message}`);
        updateReviewSelectionSummary();
      }
    }

    document
      .getElementById('review-commit-selected-btn')
      .addEventListener('click', () => commitReviewItems({ onlyTagConfirmed: false }));
    document
      .getElementById('review-commit-confirmed-btn')
      .addEventListener('click', () => commitReviewItems({ onlyTagConfirmed: true }));

    // 功能 C：篩選與編輯刪除
    ['filter-search', 'filter-source-type', 'filter-type', 'filter-tag'].forEach((id) => {
      document.getElementById(id).addEventListener('input', () => {
        loadBankQuestions().catch((err) => showToast(err.message));
      });
    });

    document.getElementById('manage-refresh-btn').addEventListener('click', () => {
      loadBankQuestions().catch((err) => showToast(err.message));
    });

    const batchSourceSelect = document.getElementById('bank-batch-source-tag');
    const batchActionSelect = document.getElementById('bank-batch-action');
    const batchTargetInput = document.getElementById('bank-batch-target-tags');
    const batchApplyBtn = document.getElementById('bank-batch-apply-btn');
    if (batchSourceSelect && batchActionSelect && batchTargetInput && batchApplyBtn) {
      batchSourceSelect.addEventListener('change', () => updateBatchTagPanelUi());
      batchActionSelect.addEventListener('change', () => updateBatchTagPanelUi());
      batchTargetInput.addEventListener('input', () => updateBatchTagPanelUi());
      batchApplyBtn.addEventListener('click', async () => {
        const errBox = document.getElementById('bank-batch-error-box');
        const resultBox = document.getElementById('bank-batch-result-box');
        renderErrorBox(errBox, '');
        if (resultBox) {
          resultBox.classList.add('hidden');
          resultBox.textContent = '';
        }

        const sourceTag = batchSourceSelect.value;
        const action = batchActionSelect.value;
        const rawTargetTags = batchTargetInput.value;
        const parsedTargets = parseClientTagsList(rawTargetTags);
        const matchedEntry = state.tagCounts.find((item) => item.tag === sourceTag);
        const matchedCount = matchedEntry ? matchedEntry.count : 0;

        if (!sourceTag) {
          showToast('請先選擇要修改的來源 Tag');
          return;
        }
        if (action !== 'remove' && parsedTargets.length === 0) {
          showToast('請至少輸入 1 個目標 Tag');
          return;
        }
        if (action !== 'remove') {
          const oversized = parsedTargets.find((t) => t.length > MAX_TAG_LENGTH);
          if (oversized) {
            const msg = `標籤「${oversized.slice(0, 20)}…」長度為 ${oversized.length} 字元，超過上限（單一標籤最多 ${MAX_TAG_LENGTH} 字元）`;
            renderErrorBox(errBox, '目標 Tag 長度超過上限', msg);
            showToast(msg);
            return;
          }
        }

        const actionConfirmText =
          action === 'rename'
            ? `把「${sourceTag}」重新命名／合併為「${parsedTargets.join('、')}」`
            : action === 'add'
              ? `為所有含「${sourceTag}」的題目額外加上「${parsedTargets.join('、')}」`
              : `從所有含「${sourceTag}」的題目移除「${sourceTag}」`;

        if (
          !confirm(
            `確定要對目前題庫中符合條件的 ${matchedCount} 題執行批次修改嗎？\n\n` +
              `• 操作內容：${actionConfirmText}\n` +
              `• 本操作只修改 tags 陣列，100% 保留每題 ID 與個人作答紀錄。`
          )
        ) {
          return;
        }

        batchApplyBtn.disabled = true;
        try {
          const res = await apiFetch('/api/questions/batch-tags', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              action,
              sourceTag,
              targetTags: action === 'remove' ? [] : parsedTargets,
            }),
          });

          if (action !== 'remove') {
            batchTargetInput.value = '';
          }
          await Promise.all([loadBankQuestions(), loadPublishStatus()]);

          const tagSummary =
            Array.isArray(res.updatedTags) && res.updatedTags.length > 0
              ? res.updatedTags.join('、')
              : '（無）';
          const successMsg = `批次修改完成：符合 ${res.matchedCount} 題，實際更新 ${res.updatedCount} 題（結果標籤摘要：${tagSummary}）。修改已寫入 questions.json，您現在可直接點擊上方「一鍵推上 GitHub Pages」發布至公開網站。`;
          if (resultBox) {
            resultBox.textContent = successMsg;
            resultBox.classList.remove('hidden');
          }
          showToast(`已批次更新 ${res.updatedCount} 題 Tag，可直接點擊「一鍵推上 GitHub Pages」發布`);
        } catch (err) {
          renderErrorBox(errBox, '批次修改 Tag 失敗', err.message);
          showToast(`批次修改失敗：${err.message}`);
          updateBatchTagPanelUi();
        }
      });
    }

    document.getElementById('manage-list').addEventListener('click', async (e) => {
      const editBtn = e.target.closest('.btn-edit-bank');
      const deleteBtn = e.target.closest('.btn-delete-bank');

      if (editBtn) {
        const item = state.bankQuestions.find((q) => q.id === editBtn.dataset.id);
        if (item) openBankEditModal(item);
      } else if (deleteBtn) {
        const id = deleteBtn.dataset.id;
        if (!confirm(`確定要從 questions.json 永久刪除題目「${id}」嗎？`)) return;
        try {
          const res = await apiFetch(`/api/questions/${encodeURIComponent(id)}`, {
            method: 'DELETE',
          });
          showToast(`已刪除 ${id}（剩餘 ${res.total} 題）`);
          await Promise.all([loadBankQuestions(), loadPublishStatus()]);
        } catch (err) {
          showToast(`刪除失敗：${err.message}`);
        }
      }
    });

    document.getElementById('edit-modal').addEventListener('click', (e) => {
      if (e.target.dataset.closeModal === '1') {
        document.getElementById('edit-modal').classList.add('hidden');
      }
    });

    // Gentle 5-second background refresh when scheduler tab is open or a job is active
    setInterval(() => {
      if (state.activeTab === 'scheduler' || state.schedulerOverview?.activeJob) {
        loadSchedulerAndMaterials().catch(() => {});
        loadHealth(false).catch(() => {});
      }
    }, 5000);
  }

  async function init() {
    wireEvents();
    await Promise.all([
      loadHealth(false),
      loadModels(false),
      loadUsage(false),
      loadBankQuestions(),
      loadReviewQueue(),
      loadSchedulerAndMaterials(),
      loadInboxFiles(),
      loadPublishStatus(),
    ]);
  }

  init().catch((err) => {
    showToast(`初始化失敗：${err.message}`);
  });
})();
