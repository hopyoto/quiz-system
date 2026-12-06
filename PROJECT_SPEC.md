# 線上題庫練習系統架構規格書（PROJECT_SPEC）

## 1. 專案目標與雙模組隔離架構

本專案為「免託管平台、免雲端資料庫、API Key 絕對不外洩」的線上題目練習系統。整個系統僅依賴 GitHub（存放題庫 JSON 與透過 GitHub Pages 提供公開靜態網站），並嚴格拆分為兩個完全獨立的模組：

1. **公開練習前端（`/web`）**
   - **技術棧**：Vite + React + TypeScript + Tailwind CSS + React Router（`HashRouter`）
   - **運作方式**：打包為 100% 純靜態網頁部署至 GitHub Pages，所有練習、篩選、計分、錯題追蹤、最愛收藏、個人筆記與紀錄備份皆在使用者瀏覽器端執行。
   - **題庫載入**：一律透過 `${import.meta.env.BASE_URL}data/questions.json?v=${Date.now()}` 讀取靜態題庫（禁止使用 `/data/questions.json` 絕對根路徑）。
   - **嚴格限制**：絕對不可包含任何 `/local-admin`、`agy`、後端 API 呼叫、敏感金鑰或 `VITE_` 機密環境變數，且嚴禁使用未過濾的 `dangerouslySetInnerHTML`。

2. **本機出題與題庫管理工具（`/local-admin`）**
   - **技術棧**：Node.js 22 ESM + Express + `multer` 2.x + `pdfjs-dist`（legacy ESM）+ 本機 Antigravity CLI（`agy` 無頭模式）
   - **運作方式**：僅於開發者本機電腦執行（在根目錄執行 `npm run admin` 啟動 `http://localhost:3001`，綁定 `127.0.0.1`），**不使用任何 `AI_API_KEY` 或 `.env` 設定**。由 Node.js 負責檔案文字萃取、分段防爆與題庫原子化讀寫，並透過 `child_process.spawn` 以沙盒無頭模式呼叫本機 `agy` 產生或解析結構化題目，最終寫入 `/web/public/data/questions.json`。
   - **嚴格限制**：絕對不會部署至 GitHub Pages。

---

## 2. 安全與穩定性規範檢查清單

- [x] **零 API Key 與零 `.env` 依賴**：已移除根目錄 `.env.example` 與所有 `AI_API_KEY` / `dotenv` 依賴，直接偵測並呼叫本機 `agy`（包含 `~/.local/bin/agy` 與 `PATH`）。
- [x] **排除敏感與原始素材檔案**：根目錄 `.gitignore` 已排除 `.env`、`.env.*`、`.npmrc`、`*.pem`、`*.key`、`*.p12`、`*.pfx`、`node_modules/`、`web/dist/`、`*.tmp`、`.*.tmp`、`raw-exams/` 及所有 `*.pdf`（防止誤推講義、考古題與原子寫入暫存檔）。
- [x] **禁止 `VITE_` 存放機密 & 路徑安全**：`/web` 不得出現任何 `VITE_` 機密設定；`web/vite.config.ts` 於 `build` 時依序採用 `GITHUB_PAGES_BASE`、`GITHUB_ACTIONS` + `GITHUB_REPOSITORY`（自動對應 `/quiz-system/`），本機則預設 `./`，搭配前端 `BASE_URL` 與 `HashRouter`（`react-router-dom` v7 修補版，`npm audit` 零漏洞）確保子路徑與重整零 404。
- [x] **本機伺服器跨站、DNS Rebinding 與安全標頭防護（`server.js`）**：
  - 僅綁定 `127.0.0.1`，並於最前端中介層強制驗證 `Host` 標頭必須為 `localhost:<PORT>` 或 `127.0.0.1:<PORT>`，阻斷 DNS Rebinding 攻擊。
  - 全域套用嚴格瀏覽器安全標頭（`Content-Security-Policy`、`X-Frame-Options: DENY`、`X-Content-Type-Options: nosniff`、`Referrer-Policy: same-origin`、`Cross-Origin-Opener-Policy: same-origin`、`Cross-Origin-Resource-Policy: same-origin`）並隱藏 `X-Powered-By`，絕不開放 wildcard CORS。
  - 所有跨站 API 請求（非本機 `Origin` / `Referer` 或非同源 `Sec-Fetch-Site`）一律回傳 `403`；所有狀態變更與觸發 AI 的請求（`POST` / `PUT` / `DELETE`）強制驗證本機 `Origin` / `Referer` 並要求自訂標頭 `X-Local-Admin: 1`。
  - `/api/health` 與全域錯誤處理器遮罩本機家目錄路徑且不回傳原始 `stderr` 堆疊，僅於本機終端機記錄除錯摘要。
- [x] **無頭模式沙盒隔離、反提示詞注入與行程生命週期管理（`agyClient.js`、`textExtractor.js`）**：
  - 使用 `child_process.spawn`（`shell: false`，禁止 shell 字串拼接；POSIX 環境啟用 `detached: true` 建立獨立行程群組，並以 `setEncoding('utf8')` 串流解碼防止多位元組中文字切塊亂碼）。
  - 每次呼叫皆透過 `fs.promises.mkdtemp` 於 `os.tmpdir()` 建立專屬空白暫存目錄作為 `cwd`，執行結束後立即移除，並嚴格鎖定 `--json-schema` 絕對路徑防止路徑遍歷。
  - 參數順序固定（預設 `-p` 置於最後；多人共用 Linux 主機亦支援設定 `AGY_USE_STDIN_PROMPT=1` 改由 `stdin` 傳遞提示詞或搭配 `/proc` `hidepid=2` 避免命令列曝光）：
    `["--sandbox", "--disable-slash-commands", (若手動選用 effort: "--effort", effortLevel), "--print-timeout", "10m", "--output-format", "json", "--json-schema", schemaPath, (選填且經 /^[a-z0-9][a-z0-9._:/-]{1,79}$/i 白名單驗證、禁止 .. 與前導 -: "--model", model), "-p", promptText]`（已移除無效旗標 `--mode=plan`）。
  - **控制字元清理、檔案內容驗證與反 Prompt Injection**：所有萃取與貼上文字皆先濾除 `\u0000` 等控制字元；上傳 PDF 強制檢查前 1024 bytes 具備 `%PDF-` 檔頭（掃描檔給出明確 OCR 提示）並設定 `pdfjs-dist` `isEvalSupported: false`，結構化匯入強制限制 `.csv`/`.json` 副檔名並攔截壓縮／PDF 二進位偽裝檔。提示詞將前批題幹隔離於 `<PREVIOUS_STEMS>` 純資料區塊，並對教材內容與標籤跳脫結構分隔標籤（`</SOURCE_MATERIAL>` 等）以阻斷標籤逃逸與二次注入。
  - **逾時、多批部分保留與孤兒行程清理**：單批 `AGY_TIMEOUT_MS` 設為 `630,000` ms（10 分 30 秒，對應 `--print-timeout 10m`），單次請求上限 `MAX_BATCHES_PER_REQUEST = 8` 批、執行前預先檢核每批提示詞 UTF-8 長度、應用層總時限 `86` 分鐘、HTTP Socket 閒置逾時 `90` 分鐘（`headersTimeout`、`keepAliveTimeout` 與 `requestTimeout` 維持 Node.js 安全預設值）。若後續批次失敗而前批已有產出，自動保留已完成題目並附帶警告回傳。支援前端「取消執行」按鈕（`AbortController`）與斷線偵測（`req.on('close')` / `res.on('close')`），取消、逾時或伺服器收到 `SIGINT`/`SIGTERM` 時先送 `SIGTERM`、逾時未退補送 `SIGKILL` 終止整個 `agy` 行程群組。
  - **可用模型自動偵測**：後端透過 `agy models` 解析本機可用模型清單（失敗時安全回退空陣列不阻斷啟動），提供功能 A 與功能 B 下拉選單、切換提示，並保留預設模型與自訂輸入。
  - 所有 `promptText` 開頭強制加上：`Do not call any tools, read files, or run shell commands. Output only valid JSON matching the schema.`
  - 超過 `15,000` 字元自動分段或提示分批處理（單段控制在 `12,000` 字元與 `85,000` UTF-8 bytes 以內，單次上限 `16` 段、執行上限 `8` 批）。
- [x] **嚴格輸出、重複題偵測與原子化寫入規則**：
  - `stdout` 強制設定 `10 MB` 累積上限（超過立即終止行程），支援單行與末尾多行 JSON 解析，驗證 `status === "SUCCESS"`、`denied_actions` 為空且無異常工具呼叫，**僅讀取 `structured_output` 欄位**。
  - **題幹重複與高度相似偵測**：忽略空白與標點進行 NFKC 正規化與字元二元組（2-gram Dice `>= 0.82`）相似度比對，於待審核預覽區即時標記重複／相似卡片，並在寫入題庫前二次攔截確認（`HTTP 409`，需顯式確認 `allowDuplicates` 才允許寫入）。
  - `questionStore.js` 寫入題庫採用 `fs.open` + `fh.sync()`（`fsync`）後再 `rename` 原子替換，並確保於 `finally` 區塊清理未完成之 `.tmp` 暫存檔。
- [x] **前端 XSS、CSP、大題庫效能與儲存安全防護（`/web`）**：
  - `web/index.html` 內建 `referrer="no-referrer"` 與嚴格 `Content-Security-Policy`（開發模式透過 `vite.config.ts` 自動相容 HMR，正式建置保留 `script-src 'self'`）。
  - 透過純 React JSX 元件 `SafeMarkdown.tsx` 渲染題幹、選項與詳解（零 `dangerouslySetInnerHTML`），Markdown 連結僅允許 `http:` / `https:` 絕對網址（自動攔截 `javascript:`、`data:` 等危險協定並降級為純文字）。
  - `questionLoader.ts` 逐題驗證選項唯一性、單選答案數與答案鍵值存在性；若單題異常僅略過該題並顯示提醒，避免整站白屏。
  - `storage.ts` 顯式攔截 `__proto__`、`constructor`、`prototype` 等危險鍵名並使用無原型字典（`Object.create(null)`）；寫入前先讀取合併最新 `localStorage` 並監聽 `window.storage` 防止多視窗覆蓋，攔截 `QuotaExceededError` 時提供一鍵匯出備份入口；備份匯入限制檔案上限 `5 MB`、筆數上限 `20,000` 筆、單題筆記上限 `5,000` 字元。
  - **1,000+ 題流暢度與行動端優化**：`NoteEditor.tsx` 實作 `300ms` 防抖寫入並於失焦、換題、`pagehide` 與卸載時立即 flush；`ReviewPage.tsx` 採用 `React.memo` 卡片與每頁 `30` 題「載入更多」分批渲染；刷題選項與操作鈕強化手機點擊面積，鍵盤快捷鍵與輸入框／對話框完全零衝突。

---

## 3. 資料夾結構

```text
quiz-system/
├── package.json                        # 根目錄整合指令（npm run admin / web:dev / web:build / install:all）
├── .gitignore                          # 排除 .env、node_modules、web/dist、raw-exams/
├── GEMINI.md                           # 專案開發安全護欄規則
├── PROJECT_SPEC.md                     # 本架構規格與操作說明文件
├── .github/
│   └── workflows/
│       └── deploy.yml                  # 推送至 main 時自動建置 /web 並部署 GitHub Pages
├── web/                                # 【公開純靜態前端】部署至 GitHub Pages
│   ├── index.html
│   ├── package.json
│   ├── postcss.config.js
│   ├── tailwind.config.js
│   ├── tsconfig.json
│   ├── tsconfig.app.json
│   ├── tsconfig.node.json
│   ├── vite.config.ts                  # 設定動態 base 路徑以相容 GitHub Pages 子路徑
│   ├── public/
│   │   └── data/
│   │       └── questions.json          # 標準題庫資料檔（唯一題庫來源）
│   └── src/
│       ├── App.tsx                     # 題庫載入、狀態管理與 HashRouter 路由設定
│       ├── index.css
│       ├── main.tsx                    # 使用 HashRouter 避免重新整理出現 404
│       ├── vite-env.d.ts
│       ├── types/
│       │   ├── question.ts             # 題庫 JSON TypeScript 型別
│       │   └── records.ts              # 個人作答紀錄、篩選條件與練習工作階段型別
│       ├── utils/
│       │   ├── questionLoader.ts       # 使用 BASE_URL + ?v= 載入並驗證題庫 JSON
│       │   ├── storage.ts              # localStorage（quiz_system_user_records_v1）讀寫與匯出匯入
│       │   └── quizEngine.ts           # 篩選、優先抽未作答洗牌、批改與儀表板統計
│       ├── components/
│       │   ├── Header.tsx              # 頂部導覽列與設定入口
│       │   ├── NoteEditor.tsx          # 即時儲存個人筆記元件
│       │   ├── SafeMarkdown.tsx        # 純 JSX 安全 Markdown 渲染器（零 dangerouslySetInnerHTML）
│       │   └── SettingsModal.tsx       # 匯出 / 匯入（合併或覆蓋）/ 二次確認清除個人紀錄
│       └── pages/
│           ├── LobbyPage.tsx           # 練習設定大廳（統計、模式、來源、標籤複選、題數、回饋模式）
│           ├── QuizPage.tsx            # 刷題與詳解閱讀介面（即時/模擬測驗、錯題掌握、鍵盤快捷鍵）
│           └── ReviewPage.tsx          # 錯題本與最愛講義閱讀模式（支援篩選、展開、筆記與一鍵重練）
└── local-admin/                        # 【本機管理工具】僅於 localhost:3001 執行
    ├── package.json
    ├── question-schema.json            # agy --json-schema 嚴格輸出結構定義
    ├── public/
    │   ├── index.html                  # 本機管理介面（功能 A/B/C + 待審核預覽區）
    │   ├── styles.css
    │   └── app.js
    └── src/
        ├── config.js                   # 埠號、路徑、分段字數、單批上限與逾時設定
        ├── agyClient.js                # agy 與可用模型偵測、無頭沙盒 spawn、--effort 自動回退與 JSON 解析
        ├── textExtractor.js            # PDF / MD / TXT 文字萃取與安全分段模組
        ├── structuredImport.js         # CSV / JSON 範本產生與結構化考古題解析
        ├── questionStore.js            # 題庫 Schema 驗證與原子化 CRUD 寫入模組
        └── server.js                   # Express 伺服器與 API 路由（127.0.0.1:3001）
```

---

## 4. 標準題庫與個人紀錄 Schema

### 4.1 題庫檔（`/web/public/data/questions.json`）

- 頂層物件：`{ schemaVersion: string, updatedAt: string, questions: Question[] }`
- 每筆 `Question` 包含 10 個欄位：
  - `id` (`string`)、`question` (`string`)、`type` (`"single" | "multiple"`)
  - `options` (`Array<{ key: string, text: string }>`)、`answer` (`string[]`)
  - `explanation` (`string`，考古題未補詳解時允許 `""`)
  - `tags` (`string[]`)、`sourceType` (`"ai_generated" | "past_exam"`)、`sourceLabel` (`string`)、`createdAt` (`string`)

### 4.2 瀏覽器端個人紀錄（`localStorage` key：`quiz_system_user_records_v1`）

以題目 `id` 為索引，確保題庫擴充或重新排序後仍保留舊紀錄：

```json
{
  "version": 1,
  "updatedAt": "2026-12-04T02:00:00.000Z",
  "records": {
    "q-sample-001": {
      "wrongCount": 1,
      "correctCount": 2,
      "needsReview": true,
      "isFavorite": true,
      "personalNote": "注意 VITE_ 變數會被靜態嵌入 bundle",
      "lastAnsweredAt": "2026-12-04T02:00:00.000Z"
    }
  }
}
```

---

## 5. `/local-admin` API 端點與功能說明

| 方法與路徑 | 說明 |
| --- | --- |
| `GET /api/health` | 檢查伺服器與本機 `agy` 狀態（支援 `?refresh=1` 重新偵測），並回傳字數分段與單批題數設定 |
| `GET /api/models` | 執行本機 `agy models` 解析可用模型清單與切換提示（支援 `?refresh=1`，失敗時安全回退空陣列） |
| `GET /api/questions` | 讀取並篩選題庫（支援 `q` 關鍵字、`tag`、`sourceType`、`type`） |
| `POST /api/questions/batch` | 批次驗證並附加寫入題目至 `/web/public/data/questions.json` |
| `PUT /api/questions/:id` | 編輯並更新指定題目 |
| `DELETE /api/questions/:id` | 刪除指定題目 |
| `GET /api/templates/past-exam.csv` | 下載標準考古題 CSV 範本（UTF-8 BOM） |
| `GET /api/templates/past-exam.json` | 下載標準考古題 JSON 範本 |
| `POST /api/import/structured` | 結構化 CSV / JSON 上傳解析；支援直接寫入或送入待審核區 |
| `POST /api/ai/generate` | **功能 A**：上傳 `.pdf`/`.md`/`.txt` 或貼文，由 `agy` 出題（預設 `single`，超過 5 題自動拆批並防重複）送入待審核區 |
| `POST /api/ai/parse-past-exam` | **功能 B**：上傳考古題 `.pdf` 或貼文，由 `agy` 純格式解析並支援選填補齊詳解 |

---

## 6. 常用指令與本機雙模組測試流程

### 6.1 安裝全部依賴（於根目錄執行）

```bash
npm run install:all
```

### 6.2 同時啟動 `/local-admin` 與 `/web`

- 終端機 1（本機出題與管理後台，`http://localhost:3001`）：
  ```bash
  npm run admin
  ```
- 終端機 2（公開練習前端開發伺服器，`http://localhost:5173`）：
  ```bash
  npm run web:dev
  ```

### 6.3 靜態建置驗證（`/web`）

```bash
npm run web:build
```

---

## 7. GitHub Pages 自動部署與設定說明

- **目標倉庫與公開網址**：`https://github.com/hopyoto/quiz-system.git` → `https://hopyoto.github.io/quiz-system/`
- **自動化工作流程（`.github/workflows/deploy.yml`）**：
  - 升級為支援 **Node 24** 執行環境之官方 GitHub Actions（`actions/checkout@v6.1.0`、`actions/setup-node@v6.5.0`、`actions/upload-pages-artifact@v5.0.0`、`actions/deploy-pages@v5.0.1`），全部固定至 40 字元完整 Commit SHA 以消除 Node 20 棄用警告，並設定 `persist-credentials: false` 與 `timeout-minutes: 10`。
  - 採用最小權限拆分：頂層與 `build` 工作僅具備 `contents: read`；`pages: write` 與 `id-token: write` 僅限 `deploy` 工作使用。
  - 固定使用 Node.js 22 LTS，於 `./web` 執行 `npm ci` 與 `npm run build`（自動注入 `GITHUB_PAGES_BASE: /${{ github.event.repository.name }}/`），並呼叫 `questionStore.js` 的 `validateQuestionBank` 嚴格驗證 `web/dist/data/questions.json` 格式與唯一性後，僅上傳 `./web/dist` 至 GitHub Pages。
- **啟用步驟**：
  1. 前往 GitHub Repository 的 **Settings → Pages → Build and deployment → Source** 選擇 **GitHub Actions**。
  2. 推送程式碼或更新後的 `web/public/data/questions.json` 至 `main` 分支後，`.github/workflows/deploy.yml` 會自動執行 `/web` 建置並部署至 GitHub Pages。

---

## 8. 開發階段進度

- **第一階段（已完成）**：專案初始化、雙模組架構隔離、GitHub Actions 部署檔、標準題庫 Schema 與範例題目。
- **第二階段（已完成）**：本機出題與題庫管理工具（`/local-admin`），採用本機 `agy` 無頭沙盒模式、Node.js `pdfjs-dist` 萃取、結構化匯入與即時 CRUD。
- **第三階段（已完成）**：公開練習前端（`/web`），實作練習設定大廳、即時/模擬測驗刷題介面（支援多選、安全 Markdown、鍵盤快捷鍵、錯題掌握確認）、錯題本與最愛講義頁，以及 `localStorage` 匯出/匯入/清除備份機制。
