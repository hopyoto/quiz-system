(() => {
  const DEFAULT_MAX_DIRECT_CHARS = 15000;
  const HIGH_SIMILARITY_THRESHOLD = 0.82;
  let maxDirectChars = DEFAULT_MAX_DIRECT_CHARS;

  const state = {
    activeTab: 'generate',
    reviewQueue: [],
    reviewMeta: null,
    bankQuestions: [],
    allBankStems: [],
    availableTags: [],
    availableModels: [],
    modelsError: '',
    totalCount: 0,
  };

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

  function detectReviewDuplicates() {
    const bankEntries = state.allBankStems
      .map((item) => ({
        id: String(item.id || ''),
        question: String(item.question || ''),
        norm: normalizeStemForDedup(item.question),
      }))
      .filter((item) => item.norm.length >= 4);

    const seenInReview = [];
    const results = new Map();

    state.reviewQueue.forEach((cand, idx) => {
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
          results.set(idx, best);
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
      err.stderr = data.stderr || '';
      err.rowErrors = data.rowErrors || [];
      err.duplicates = data.duplicates || [];
      throw err;
    }
    return data;
  }

  async function loadHealth(refresh = false) {
    const pill = document.getElementById('agy-status-pill');
    const textEl = document.getElementById('agy-status-text');
    const banner = document.getElementById('agy-warning-banner');

    try {
      const data = await apiFetch(`/api/health${refresh ? '?refresh=1' : ''}`);
      const agy = data.agy || {};

      if (Number.isFinite(Number(data.maxDirectChars)) && Number(data.maxDirectChars) > 0) {
        maxDirectChars = Number(data.maxDirectChars);
        document.getElementById('gen-text').dispatchEvent(new Event('input'));
        document.getElementById('exam-text').dispatchEvent(new Event('input'));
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
    } catch (err) {
      pill.className = 'pill pill-error';
      textEl.textContent = '健康檢查失敗';
      banner.textContent = err.message;
      banner.classList.remove('hidden');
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
    ['gen', 'exam'].forEach((prefix) => {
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

    renderManageList();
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
          <label>標籤（逗號分隔）</label>
          <input type="text" class="ed-tags" value="${escapeHtml((q.tags || []).join(', '))}" />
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
          <textarea class="ed-explanation" rows="4">${escapeHtml(q.explanation || '')}</textarea>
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
    const tags = containerEl
      .querySelector('.ed-tags')
      .value.split(/[,，|、]/)
      .map((s) => s.trim())
      .filter(Boolean);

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

  function refreshReviewDuplicateIndicators() {
    const dupMap = detectReviewDuplicates();
    const cards = document.querySelectorAll('#review-list .editor-card');
    cards.forEach((card, idx) => {
      const dup = dupMap.get(idx);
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
    const commitBtn = document.getElementById('review-commit-btn');
    const clearBtn = document.getElementById('review-clear-btn');
    const metaBanner = document.getElementById('review-meta-banner');
    const list = document.getElementById('review-list');

    const count = state.reviewQueue.length;
    const dupMap = detectReviewDuplicates();

    badge.textContent = String(count);
    commitBtn.textContent = `確認寫入題庫（${count} 題）`;
    commitBtn.disabled = count === 0;
    clearBtn.disabled = count === 0;

    if (state.reviewMeta || dupMap.size > 0) {
      const m = state.reviewMeta || {};
      const parts = [];
      if (m.charCount) parts.push(`來源字數：${Number(m.charCount).toLocaleString()} 字元`);
      if (m.chunksProcessed) parts.push(`處理段數：${m.chunksProcessed} 段`);
      if (m.batchesProcessed) {
        parts.push(
          m.plannedBatches && m.partialResult
            ? `處理批次：${m.batchesProcessed} / ${m.plannedBatches} 批（部分批次保留）`
            : `處理批次：${m.batchesProcessed} 批`
        );
      }
      if (m.effort) parts.push(`effort=${m.effort}`);
      if (m.model) parts.push(`model=${m.model}`);
      if (dupMap.size > 0) {
        parts.push(`重複／相似警示：${dupMap.size} 題`);
      }

      const warningsList = Array.isArray(m.warnings) ? [...m.warnings] : [];
      const warningsHtml =
        warningsList.length > 0
          ? `<br /><strong>提醒：</strong>${escapeHtml(warningsList.join('；'))}`
          : '';
      metaBanner.innerHTML = `${escapeHtml(parts.join(' · '))}${warningsHtml}`;
      metaBanner.classList.remove('hidden');
    } else {
      metaBanner.classList.add('hidden');
      metaBanner.innerHTML = '';
    }

    if (count === 0) {
      list.innerHTML =
        '<div class="empty-state">待審核預覽區目前是空的。請從「功能 A」或「功能 B」產生或解析題目。</div>';
      return;
    }

    list.innerHTML = '';
    state.reviewQueue.forEach((q, idx) => {
      const dup = dupMap.get(idx);
      const card = document.createElement('article');
      card.className = `editor-card${dup ? ' has-duplicate' : ''}`;
      card.innerHTML = `
        <div class="q-card-top">
          <div class="q-tags">
            <span class="chip chip-primary">待審核 #${idx + 1}</span>
            <span class="chip">${escapeHtml(q.id)}</span>
          </div>
          <button type="button" class="btn btn-danger btn-sm review-remove-btn">刪除此題</button>
        </div>
        <div class="dup-warning-banner${dup ? '' : ' hidden'}">${dup ? escapeHtml(formatDuplicateNotice(dup)) : ''}</div>
        <div class="review-editor-body">${buildQuestionEditorHtml(q, `rev-${idx}`, false)}</div>
      `;

      const bodyEl = card.querySelector('.review-editor-body');
      bindEditorInteractions(bodyEl, () => {
        state.reviewQueue[idx] = readEditorElementValues(bodyEl, state.reviewQueue[idx]);
        refreshReviewDuplicateIndicators();
      });

      card.querySelector('.review-remove-btn').addEventListener('click', () => {
        state.reviewQueue.splice(idx, 1);
        renderReviewQueue();
      });

      list.appendChild(card);
    });
  }

  function addCandidatesToReview(questions, meta = null) {
    state.reviewQueue = [...state.reviewQueue, ...questions];
    state.reviewMeta = meta;
    renderReviewQueue();
    switchTab('review');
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
      try {
        await apiFetch(`/api/questions/${encodeURIComponent(questionObj.id)}`, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(updated),
        });
        modal.classList.add('hidden');
        showToast('已更新題目並寫入 questions.json');
        await loadBankQuestions();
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
    });

    ['gen', 'exam'].forEach((prefix) => {
      const select = document.getElementById(`${prefix}-model-select`);
      if (select) {
        select.addEventListener('change', () => updateModelHint(prefix));
      }
    });

    bindCharCounter('gen-text', 'gen-char-counter', 'gen-length-warning');
    bindCharCounter('exam-text', 'exam-char-counter', 'exam-length-warning');

    // 功能 A：AI 出題
    document.getElementById('generate-form').addEventListener('submit', async (e) => {
      e.preventDefault();
      const form = e.currentTarget;
      const submitBtn = document.getElementById('gen-submit-btn');
      const cancelBtn = document.getElementById('gen-cancel-btn');
      const progressEl = document.getElementById('gen-progress');
      const errBox = document.getElementById('gen-error-box');
      renderErrorBox(errBox, '');

      const formData = new FormData(form);
      formData.set('autoChunk', document.getElementById('gen-auto-chunk').checked ? 'true' : 'false');
      formData.set('model', getSelectedModelValue('gen'));
      formData.delete('modelSelect');

      const abortController = new AbortController();
      const onCancel = () => abortController.abort();
      cancelBtn.addEventListener('click', onCancel, { once: true });
      cancelBtn.classList.remove('hidden');
      submitBtn.disabled = true;

      const timer = startElapsedTimer(progressEl, '正在呼叫本機 agy 出題中...');
      try {
        const res = await apiFetch('/api/ai/generate', {
          method: 'POST',
          body: formData,
          signal: abortController.signal,
        });
        addCandidatesToReview(res.questions || [], res.meta || null);
        showToast(
          res.meta?.partialResult
            ? `部分批次完成：已為您保留 ${(res.questions || []).length} 題，請查看待審核區提醒`
            : `已產出 ${(res.questions || []).length} 題，請於待審核區確認`
        );
      } catch (err) {
        if (err.name === 'AbortError' || abortController.signal.aborted) {
          showToast('已取消 AI 出題，後端已同步終止 agy 子行程');
        } else {
          renderErrorBox(errBox, 'AI 出題失敗', err.message, err.stderr);
        }
      } finally {
        cancelBtn.removeEventListener('click', onCancel);
        cancelBtn.classList.add('hidden');
        clearInterval(timer);
        progressEl.classList.add('hidden');
        submitBtn.disabled = false;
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
          await loadBankQuestions();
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
            addCandidatesToReview(res.questions, null);
            showToast(`已解析 ${res.questions.length} 題進入待審核預覽區`);
          }
        }
      } catch (err) {
        renderErrorBox(errBox, '結構化匯入失敗', err.message, '', err.rowErrors);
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

      const formData = new FormData(form);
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

      const abortController = new AbortController();
      const onCancel = () => abortController.abort();
      cancelBtn.addEventListener('click', onCancel, { once: true });
      cancelBtn.classList.remove('hidden');
      submitBtn.disabled = true;

      const timer = startElapsedTimer(progressEl, '正在呼叫本機 agy 解析考古題中...');
      try {
        const res = await apiFetch('/api/ai/parse-past-exam', {
          method: 'POST',
          body: formData,
          signal: abortController.signal,
        });
        addCandidatesToReview(res.questions || [], res.meta || null);
        showToast(
          res.meta?.partialResult
            ? `部分段落完成：已為您保留 ${(res.questions || []).length} 題考古題，請查看待審核區提醒`
            : `已解析 ${(res.questions || []).length} 題考古題，請於待審核區確認`
        );
      } catch (err) {
        if (err.name === 'AbortError' || abortController.signal.aborted) {
          showToast('已取消考古題解析，後端已同步終止 agy 子行程');
        } else {
          renderErrorBox(errBox, '考古題 AI 解析失敗', err.message, err.stderr);
        }
      } finally {
        cancelBtn.removeEventListener('click', onCancel);
        cancelBtn.classList.add('hidden');
        clearInterval(timer);
        progressEl.classList.add('hidden');
        submitBtn.disabled = false;
      }
    });

    // 待審核預覽區
    document.getElementById('review-clear-btn').addEventListener('click', () => {
      if (!confirm('確定要清空待審核預覽區的所有題目嗎？')) return;
      state.reviewQueue = [];
      state.reviewMeta = null;
      renderReviewQueue();
    });

    document.getElementById('review-commit-btn').addEventListener('click', async () => {
      if (state.reviewQueue.length === 0) return;

      const localDups = detectReviewDuplicates();
      let allowDuplicates = false;
      if (localDups.size > 0) {
        const ok = confirm(
          `待審核區中有 ${localDups.size} 題與現有題庫或同批題幹高度相似／完全重複。\n確定仍要全部寫入題庫嗎？`
        );
        if (!ok) return;
        allowDuplicates = true;
      }

      const btn = document.getElementById('review-commit-btn');
      btn.disabled = true;
      try {
        let res;
        try {
          res = await apiFetch('/api/questions/batch', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ questions: state.reviewQueue, allowDuplicates }),
          });
        } catch (firstErr) {
          if (firstErr.status === 409 && Array.isArray(firstErr.duplicates) && firstErr.duplicates.length > 0) {
            const ok = confirm(
              `後端比對發現 ${firstErr.duplicates.length} 題與題庫高度相似／重複，確定強制寫入嗎？`
            );
            if (!ok) {
              btn.disabled = false;
              return;
            }
            res = await apiFetch('/api/questions/batch', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ questions: state.reviewQueue, allowDuplicates: true }),
            });
          } else {
            throw firstErr;
          }
        }
        state.reviewQueue = [];
        state.reviewMeta = null;
        await loadBankQuestions();
        renderReviewQueue();
        switchTab('manage');
        showToast(`已成功寫入 ${res.added} 題（題庫總計 ${res.total} 題）`);
      } catch (err) {
        showToast(`寫入題庫失敗：${err.message}`);
        btn.disabled = false;
      }
    });

    // 功能 C：篩選與編輯刪除
    ['filter-search', 'filter-source-type', 'filter-type', 'filter-tag'].forEach((id) => {
      document.getElementById(id).addEventListener('input', () => {
        loadBankQuestions().catch((err) => showToast(err.message));
      });
    });

    document.getElementById('manage-refresh-btn').addEventListener('click', () => {
      loadBankQuestions().catch((err) => showToast(err.message));
    });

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
          await loadBankQuestions();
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
  }

  async function init() {
    wireEvents();
    await Promise.all([loadHealth(false), loadModels(false), loadBankQuestions()]);
    renderReviewQueue();
  }

  init().catch((err) => {
    showToast(`初始化失敗：${err.message}`);
  });
})();
