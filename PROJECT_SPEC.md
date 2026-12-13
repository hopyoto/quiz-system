# 線上題庫練習系統架構規格書（PROJECT_SPEC）

## 1. 專案目標與雙模組隔離架構

本專案為「免託管平台、免雲端資料庫、API Key 絕對不外洩」的線上題目練習系統。整個系統僅依賴 GitHub（存放題庫 JSON 與透過 GitHub Pages 提供公開靜態網站），並嚴格拆分為兩個完全獨立的模組：

1. **公開練習前端（`/web`）**
   - **技術棧**：Vite + React + TypeScript + Tailwind CSS + React Router（`HashRouter`）
   - **運作方式**：打包為 100% 純靜態網頁部署至 GitHub Pages，所有練習、篩選、計分、錯題追蹤、最愛收藏、個人筆記與紀錄備份皆在使用者瀏覽器端執行。
   - **題庫載入**：一律透過 `${import.meta.env.BASE_URL}data/questions.json` 搭配 `fetch(..., { cache: 'no-cache' })` 讀取靜態題庫（禁止使用 `/data/questions.json` 絕對根路徑；由 GitHub Pages CDN `ETag` / `304 Not Modified` 條件快取維持即時更新並避免大題庫重複下載）。
   - **嚴格限制**：絕對不可包含任何 `/local-admin`、`agy`、後端 API 呼叫、敏感金鑰或 `VITE_` 機密環境變數，且嚴禁使用未過濾的 `dangerouslySetInnerHTML`。

2. **本機出題與題庫管理工具（`/local-admin`）**
   - **技術棧**：Node.js 22 ESM + Express + `multer` 2.x + `pdfjs-dist`（legacy ESM）+ `fflate`（零子相依 ZIP/PPTX 解析）+ 本機 LibreOffice（`soffice`，PPTX 整頁渲染／PPT 轉檔）+ 本機 Ghostscript（PDF／投影片整頁 PNG 渲染）+ 本機 Antigravity CLI（`agy` 無頭多模態視圖與 `read_file` 看圖）
   - **運作方式**：僅於開發者本機電腦執行（在根目錄執行 `npm run admin` 啟動 `http://localhost:3001`，綁定 `127.0.0.1`），**不使用任何 `AI_API_KEY` 或 `.env` 設定**。由 Node.js 負責檔案文字萃取、分段防爆與題庫原子化讀寫，並透過 `child_process.spawn` 以沙盒無頭模式呼叫本機 `agy` 產生或解析結構化題目，最終寫入 `/web/public/data/questions.json`。
   - **嚴格限制**：絕對不會部署至 GitHub Pages。

---

## 2. 安全與穩定性規範檢查清單

- [x] **零 API Key 與零 `.env` 依賴**：已移除根目錄 `.env.example` 與所有 `AI_API_KEY` / `dotenv` 依賴，直接偵測並呼叫本機 `agy`（包含 `~/.local/bin/agy` 與 `PATH`）。
- [x] **排除敏感與原始素材檔案**：根目錄 `.gitignore` 已排除 `.env`、`.env.*`、`.npmrc`、`*.pem`、`*.key`、`*.p12`、`*.pfx`、`node_modules/`、`web/dist/`、`*.tmp`、`.*.tmp`、`raw-exams/`、`local-admin/.state/`（本機教材庫、排程設定、執行紀錄與待審核佇列）及所有 `*.pdf`（防止誤推講義、考古題與原子寫入暫存檔）。
- [x] **禁止 `VITE_` 存放機密 & 路徑安全**：`/web` 不得出現任何 `VITE_` 機密設定；`web/vite.config.ts` 於 `build` 時依序採用 `GITHUB_PAGES_BASE`、`GITHUB_ACTIONS` + `GITHUB_REPOSITORY`（自動對應 `/quiz-system/`），本機則預設 `./`，搭配前端 `BASE_URL` 與 `HashRouter`（`react-router-dom` v7 修補版，`npm audit` 零漏洞）確保子路徑與重整零 404。
- [x] **本機伺服器跨站、DNS Rebinding 與安全標頭防護（`server.js`）**：
  - 僅綁定 `127.0.0.1`，並於最前端中介層強制驗證 `Host` 標頭必須為 `localhost:<PORT>` 或 `127.0.0.1:<PORT>`（或由選填 `LOCAL_ADMIN_EXTRA_ORIGINS` 顯式白名單解析之 `.host`），阻斷 DNS Rebinding 攻擊。
  - 全域套用嚴格瀏覽器安全標頭（`Content-Security-Policy`、`X-Frame-Options: DENY`、`X-Content-Type-Options: nosniff`、`Referrer-Policy: same-origin`、`Cross-Origin-Opener-Policy: same-origin`、`Cross-Origin-Resource-Policy: same-origin`）並隱藏 `X-Powered-By`，絕不開放 wildcard CORS。
  - 所有跨站 API 請求（非允許清單之 `Origin` / `Referer` 或非同源 `Sec-Fetch-Site`）一律回傳 `403`；所有狀態變更與觸發 AI 的請求（`POST` / `PUT` / `DELETE`）強制驗證允許清單內之 `Origin` / `Referer` 並要求自訂標頭 `X-Local-Admin: 1`（支援以逗號分隔之 `LOCAL_ADMIN_EXTRA_ORIGINS` 新增精確 `http:` / `https:` Origin，拒絕路徑／查詢參數／Hash 與 `*` 萬用字元）。
  - `/api/health` 與全域錯誤處理器遮罩本機家目錄路徑且不回傳原始 `stderr` 堆疊，僅於本機終端機記錄除錯摘要。
  - **1 GB（1024 MB）純磁碟串流上傳、5 MB 自動分塊與本機收件匣匯入（`uploadManager.js`、`inboxManager.js`、`stateStore.js`、`server.js`、`app.js`，相容 VS Code Dev Tunnels 16 MB 上限）**：
    - 單檔總大小上限集中設定為 `MAX_UPLOAD_FILE_BYTES`（預設 `1024 MB`／`1 GB`，可透過環境變數 `LOCAL_ADMIN_MAX_UPLOAD_MB` 或 `LOCAL_ADMIN_MAX_UPLOAD_BYTES` 覆寫；分塊上限 `LOCAL_ADMIN_MAX_CHUNK_BYTES`、預設分塊 `LOCAL_ADMIN_DEFAULT_CHUNK_BYTES`、切換門檻 `LOCAL_ADMIN_CHUNK_SWITCH_BYTES` 與 `.pptx` 解壓防護門檻亦支援環境變數覆寫以利低記憶體測試），並經由 `/api/health` 動態同步至前端介面與錯誤訊息。
    - 單次上傳、分塊重組（`local-admin/.state/tmp-uploads/`）與教材庫落盤（`saveUploadedMaterialFile` 採用 `fs.createReadStream` → `fs.createWriteStream` 串流管線＋`fsync`＋原子 `rename`）全程純磁碟串流，**絕不將整份大檔 `readFile` 載入 Node RAM**，並於請求完成、錯誤或客戶端中斷時在 `finally` 確保刪除暫存檔。
    - 前端（直接出題、教材庫上傳與考古題解析表單）偵測檔案 `> 8 MB` 時自動切換為每塊 `5 MB` 二進位分塊上傳（`POST /api/uploads/init` → `POST|PUT /api/uploads/:uploadId/chunk` → `POST /api/uploads/:uploadId/complete`；取消或失敗立即呼叫 `POST /api/uploads/:uploadId/abort`），即時顯示繁體中文進度（如 `上傳中 45%（9 / 20 塊）`），並於收到 `HTTP 413` 時清楚區分「單檔超過上限」與「解壓／內容超過安全限制」。
    - **本機收件匣匯入（`local-admin/.state/inbox/`，超大檔免走 HTTP 上傳）**：提供 `GET /api/inbox` 與 `POST /api/inbox/import`，全數受 `Host` / `Origin` / `Referer` / `Sec-Fetch-Site` / `LOCAL_ADMIN_EXTRA_ORIGINS` 與 `X-Local-Admin: 1` 保護；僅列舉第一層合法副檔名一般檔案（禁止掃描子目錄與符號連結 symlink），匯入時嚴格驗證 `path.basename`、禁止 `..`/`/`/`\`/symlink 與校驗 `fs.realpath` 落在 `.state/inbox/` 內，套用與上傳完全一致之大小、Magic Bytes 與 `.pptx` Zip Bomb 驗證流程後串流寫入教材庫（可選匯入後保留或移除原檔），並於前端顯示 WSL 與 Windows 檔案總管放置路徑提示。
    - 分塊端點全數受 `Host` / `Origin` / `Referer` / `Sec-Fetch-Site` / `LOCAL_ADMIN_EXTRA_ORIGINS` 與 `X-Local-Admin: 1` 保護；強制校驗 `uploadId` 格式（32 字元 hex / UUID，禁止路徑穿越）、嚴格驗證依序 `chunkIndex`、單塊 `<= 8 MB` 與實際累計寫入位元組（絕不信任前端宣告大小，超過上限立即中止、刪除暫存並回傳 `HTTP 413`），重組完成於 `complete` 執行與單次上傳完全一致之副檔名白名單、Magic Bytes 與串流 `.pptx` Zip Bomb 驗證；服務啟動時、每次 `init` 以及排程器每小時定期自動清除超過 `1` 小時的孤兒暫存目錄。結構化考古題匯入（`POST /api/import/structured`）另套用獨立上限 `MAX_STRUCTURED_IMPORT_BYTES`（`20 MB`），避免沿用 1 GB 簡報上限導致文字讀入 OOM。
- [x] **無頭模式沙盒隔離、受控多模態看圖、反提示詞注入與行程生命週期管理（`agyClient.js`、`textExtractor.js`、`scheduler.js`）**：
  - 使用 `child_process.spawn`（`shell: false`，禁止 shell 字串拼接；POSIX 環境啟用 `detached: true` 建立獨立行程群組，並以 `setEncoding('utf8')` 串流解碼防止多位元組中文字切塊亂碼）。
  - **受控雙模態沙盒目錄**：每次呼叫皆透過 `fs.promises.mkdtemp` 於 `os.tmpdir()` 建立專屬暫存目錄作為 `cwd`，執行結束後立即移除，並嚴格鎖定 `--json-schema` 絕對路徑防止路徑遍歷。純文字批次維持空白 `cwd` 與禁讀檔案；**看圖批次（Vision Mode）** 僅將該批投影片／PDF 頁面正規化後之圖檔（安全命名 `slide-img-XX.png` 等）複製進該獨立 `cwd`，維持 `--sandbox --disable-slash-commands`，提示詞強制要求只呼叫 `read_file` 檢視該批明確列出的當前目錄圖檔，且 `parseAgyOutput` 嚴格解析每筆 `read_file` / `read` 參數（相容 JSON 字串與 `path` / `file_path` / `filepath` / `target_file` / `filename`），驗證經 `path.resolve(isolatedWorkDir, rawPath)` 後嚴格位於 `isolatedWorkDir` 第一層（禁止子目錄穿越、空路徑與 null byte）且命中該批圖片白名單（越界、缺路徑或額外工具一律回傳 `HTTP 502` 拒絕），同時支援解析與保留有效的多模態圖片回傳。
  - **PPTX / PPT / PDF 多模態串流萃取與 Token 零增長防護（`textExtractor.js`、`agyClient.js`）**：磁碟 `.pptx` 優先使用系統原生 `zipinfo` + `unzip`（`spawn(..., { shell: false })` 與行程群組追蹤）進行**純磁碟串流選擇性解壓**（不將 1 GB 簡報整檔 `readFile` 載入 Node `Buffer`，避免 WSL2 OOM），先以嚴格解析檢視 `zipinfo -l -T` 輸出（僅略過空行與已知表頭／表尾彙總行，其餘無法辨識項目一律回傳 `HTTP 400 CORRUPT_ARCHIVE`）並實施多層 Zip Bomb 防護（最多 `1,500` 個 entry、拒絕 `..`／絕對路徑／null bytes／ZIP 內符號連結／加密項目、單一 XML 結構檔上限 `15 MB`、單項 `>= 5 MB` 或累計 `> 20 MB` 強制檢查膨脹壓縮比 `<= 80x`、有效投影片與圖片解壓總上限 `500 MB`），**完全跳過** `.mp4`、`.mov`、`.avi`、`.wmv`、`.mkv`、`.m4a`、`.mp3`、`.wav`、`.ogg` 等影音檔（不計入文字／圖片解壓上限亦不載入記憶體），依 `ppt/presentation.xml` 投影片實際順序輸出 `[Slide N]` 與 `[Speaker Notes]`；`.pptx` 支援雙看圖模式：
    - `embedded`（預設，速度快）：僅從磁碟選擇性抽出投影片 XML、notes、`_rels` 與合法圖片，再校驗 PNG/JPEG/WEBP Magic Bytes、過濾 `< 3 KB` 小圖示、略過超過單圖 `4 MB`（`MAX_VISION_IMAGE_BYTES`）之超大圖檔，以及過濾在 `>= 3` 頁投影片中重複出現 `> 50%` 頁數的母片 Logo／背景圖；
    - `full_slide`（整頁投影片渲染，保留箭頭／紅框／表格標註）：先通過串流 ZIP 結構與高壓縮比 Zip Bomb 驗證；若含大型影音檔則先以 `unzip -x` + `zip -0` 於獨立暫存目錄建立無影音輕量暫存 `.pptx`（解壓後遞迴走訪 `extractDir`，以 `lstat` / `realpath` 嚴格禁止 symlink、非一般檔案、目錄逃逸與超過 `MAX_PPTX_ARCHIVE_TOTAL_BYTES`，違反即清理並拒絕），再交給隔離 `-env:UserInstallation` 且強化 `--headless --nodefault --nolockcheck --norestore` 參數之 `soffice --convert-to pdf`（`180` 秒逾時，轉出之 PDF 保留於受控暫存路徑供 `gs` 讀取並於呼叫端 `finally` 清理，避免整份轉檔 PDF 常駐 Node RAM），接著由 Ghostscript（`gs`，參數一律於輸入檔前加 `-f` 隔離）以預設 `120` DPI（`GS_RENDER_DPI`，單圖超過 `4 MB` 自動降階至 `96`/`72` DPI）依該批頁碼渲染整頁 PNG；若無 `soffice` 或 `gs` 則自動安全退回 `embedded` 並附上提示。
    舊版 `.ppt` 自動偵測 `soffice` 轉檔，缺工具時回傳清晰 `HTTP 400` 指引；`.pdf` 採零拷貝視圖、每頁檢查 `AbortSignal` 並呼叫 `page.cleanup()`，於 `finally` 釋放 `pdf.destroy()` / `loadingTask.destroy()`，磁碟路徑直接交給 `gs -f` 渲染（每批維持上限 `6` 張圖，單批文字維持 `12,000`–`15,000` 字、`< 85,000` UTF-8 bytes，`agyClient.js` 同步強制單圖 `<= 4 MB` 與最多 `6` 張圖，確保不增加 `agy` token 消耗）。
  - **`med-school-tutor` 出題規範與難度分級**：內建 `high_block`（預設，模擬台灣醫師國考／USMLE Step 2 CK 高階臨床決策）、`vignette_hard` 與 `standard` 難度；強制嚴格範圍規則（Strict Scope Rule，臨床與機制細節須忠實對應教材或明確標註頁碼之一般醫學共識，嚴禁憑空捏造檢驗數值或投影片未提之次要機制）；支援貼上參考文本或從 `questions.json` 勾選既有 `past_exam` 標籤組裝 `<PAST_EXAM_STYLE_REFERENCE>` 考古題風格指引；強迫產出三段式高密度詳解（最佳答案病理／藥理機制、逐一排除其餘干擾選項之具體錯誤原因、`出處：Slide N` / `Page N` 頁碼引用）。
  - 參數順序固定（預設 `-p` 置於最後；多人共用 Linux 主機亦支援設定 `AGY_USE_STDIN_PROMPT=1` 改由 `stdin` 傳遞提示詞或搭配 `/proc` `hidepid=2` 避免命令列曝光）：
    `["--sandbox", "--disable-slash-commands", (若手動選用 effort: "--effort", effortLevel), "--print-timeout", "10m", "--output-format", "json", "--json-schema", schemaPath, (選填且經 /^[a-z0-9][a-z0-9._:/-]{1,79}$/i 白名單驗證、禁止 .. 與前導 -: "--model", model), "-p", promptText]`（已移除無效旗標 `--mode=plan`）。
  - **控制字元清理、檔案內容驗證與反 Prompt Injection**：所有萃取與貼上文字皆先濾除 `\u0000` 等控制字元；上傳 PDF 強制檢查前 1024 bytes 具備 `%PDF-` 檔頭（掃描檔或純圖片講義支援自動看圖出題）並設定 `pdfjs-dist` `isEvalSupported: false`，`.pptx` 檢查 `PK` ZIP 檔頭與結構；結構化匯入強制限制 `.csv`/`.json` 副檔名並攔截壓縮／PDF 二進位偽裝檔。提示詞將前批題幹隔離於 `<PREVIOUS_STEMS>` 純資料區塊、考古題風格參考隔離於 `<PAST_EXAM_STYLE_REFERENCE>`，並對教材內容與標籤跳脫結構分隔標籤（`</SOURCE_MATERIAL>` 等）以阻斷標籤逃逸與二次注入。
  - **單一 Worker 鎖、背景任務 HTTP 解耦、中止原因明確分類與行程群組清理**：
    - **背景任務與 HTTP 請求完全解耦（`202 Accepted`）**：教材庫單批立即執行（`POST /api/materials/:id/run-next`）與手動觸發排程（`POST /api/scheduler/run-now`）於驗證與同步佔用單一 Worker 鎖後立即回傳 `HTTP 202 Accepted`（含 `jobId` 與 `activeJob`），在背景獨立執行並寫入持久化待審核佇列，**嚴禁**將觸發該任務的 HTTP `req` / `res` `close` 或 `aborted` 事件綁定至背景任務的 `AbortController`（即使瀏覽器分頁關閉、重整或遠端 Tunnel 閒置斷線仍持續跑完）。同步端點（`POST /api/ai/generate`、`POST /api/ai/parse-past-exam`）僅使用 `res.on('close', () => { if (!res.writableEnded) ... })` 偵測客戶端提前斷線，全面禁止在 Node.js 22 中會於請求 body 讀完即觸發的 `req.on('close')`。
    - **中止與失敗原因四分類規則（`jobs.json` 與教材批次狀態）**：
      1. **明確手動取消（`status: "cancelled"`, `failureReason: "manual_cancel"`）**：僅當使用者明確呼叫 `POST /api/scheduler/cancel` 時，才記錄 `已手動取消執行`（不計入排程錯誤退避）。
      2. **服務重啟／關閉中斷（`status: "interrupted"`, `failureReason: "server_shutdown"`）**：伺服器收到 `SIGINT` / `SIGTERM` 時透過 `abortActiveJobForShutdown` 中止任務並等待狀態落盤，明確記錄為 `服務重新啟動或關閉，任務已中斷`（不計入排程錯誤退避）。
      3. **階段逾時中止（`status: "timeout"`, `failureReason: "timeout"`）**：依實際階段明確記錄 `stage`（`extract`、`render_images`、`ai_generate`）與逾時原因（如 `soffice` 教材解析／簡報轉檔逾時、`gs` 渲染圖片逾時、或 `AGY_TIMEOUT_MS` AI 出題逾時）。
      4. **未預期錯誤（`status: "failed"`, `failureReason: "unexpected_error"`）**：記錄經路徑與敏感資訊遮罩後之具體錯誤摘要，絕不誤歸類為手動取消。
    - **排程避讓與子行程群組清理**：後端透過單一互斥鎖排隊執行 `agy` 出題；排程器（`scheduler.js`）支援可設定間隔（1/2/4/6/12 小時）、單輪批次（1–2 批）、勿擾時段、**低額度自動避讓門檻 `minQuotaPercent`**（預設 `15%`，範圍 `0`–`80%`，`0` 表示不限制：自動排程觸發前透過 `detectAgyUsage({ refresh: true })` 解析 `group`、`window`［`5-hour` / `weekly`］、`remainingPercent` 與 `resetAt`，低於門檻自動跳過並寫入 `skipped_quota`，遇 `HTTP 409` Worker 忙碌碰撞則視為 `busy` 略過，兩者皆不計入錯誤退避）與遇額度／逾時錯誤指數退避。單批 `AGY_TIMEOUT_MS` 預設 `630,000` ms（10 分 30 秒，對應 `--print-timeout 10m`），單次同步請求上限 `MAX_BATCHES_PER_REQUEST = 8` 批、應用層總時限 `86` 分鐘、HTTP Socket 閒置逾時 `90` 分鐘。手動取消、階段逾時或伺服器收到 `SIGINT`/`SIGTERM` 時，皆以 `SIGTERM` -> `SIGKILL` 終止整個 `agy`、`soffice` 與 `gs` 獨立行程群組（均附 `SIGKILL` 後約 `2.2` 秒保底 settle 計時器）並確保清理 `os.tmpdir()` 下之 `mkdtemp` 暫存目錄與釋放單一 Worker 鎖。
  - **可用模型自動偵測**：後端透過 `agy models` 解析本機可用模型清單（失敗時安全回退空陣列不阻斷啟動），提供功能 A、功能 B 與背景排程下拉選單、切換提示，並保留預設模型與自訂輸入。
  - 純文字模式 `promptText` 開頭強制加上：`Do not call any tools, read files, or run shell commands. Output only valid JSON matching the schema.`；多模態看圖模式開頭強制加上：`Use read_file ONLY to inspect the listed image files in the current working directory. Do not run shell commands, do not edit files, and do not access paths outside the current working directory. Output only valid JSON matching the schema.`
  - 超過 `15,000` 字元自動結構化分段處理（單段控制在 `12,000` 字元與 `85,000` UTF-8 bytes 以內，單次上手動／排程出題最多每批 `6` 張圖）。
- [x] **嚴格輸出、持久化待審核／Tag 工作流與原子化寫入規則**：
  - `stdout` 強制設定 `10 MB` 累積上限（超過立即終止行程），支援單行與末尾多行 JSON 解析，驗證 `status === "SUCCESS"`、`denied_actions` 為空且無異常／越界工具呼叫，**僅讀取 `structured_output` 欄位**。
  - **僅限使用者手動命名 Tag 規則**：徹底停用系統預設與 AI 自定義 Tag。`question-schema.json` 與 AI 提示詞明確要求 `tags` 一律回傳 `[]`；`parseAgyOutput` 與正規化函式無條件丟棄任何 AI 回傳之 `tags`，僅保留使用者明確輸入的 Tag（未填則以 `tags: []` 暫存於待審核佇列並標示「待手動命名 Tag」且維持未確認狀態）；所有表單、排程與匯入流程皆不以檔名或預設字填充 Tag。寫入 `web/public/data/questions.json` 前，前後端皆強制執行 `validateQuestionBank`／`validateQuestion` 驗證（每題至少須包含 1 個非空 Tag），缺 Tag 時明確阻擋並提示手動命名。
  - **持久化待審核佇列與 Tag 確認工作流（`stateStore.js`）**：手動生成（功能 A）、AI 解析（功能 B）、結構化匯入與背景排程產出之候選題一律原子寫入 `local-admin/.state/review-queue.json`（含 `materialId`、`materialTitle`、`pageRange`、`visionUsed`、`imageCount`、`tagConfirmed`），支援單題編修（含正確保留更新後之 `sourceType` / `sourceLabel`）、批次增刪／覆蓋 Tag、標記 Tag 已確認，前端於確認 Tag 與寫入題庫前自動 flush 450ms 防抖存檔，`POST /api/review-queue/commit` 具單例互斥鎖防止連點併發重複寫入，可選擇寫入「全部」或「僅 Tag 已確認」題目至 `/web/public/data/questions.json`，重開後端不遺失。
  - **題庫依 Tag 批次修改（功能 C）**：提供 `POST /api/questions/batch-tags` 與管理介面「依 Tag 批次管理」面板，支援對符合來源 Tag 的題目批次執行 `rename`（重新命名／自動去重合併）、`add`（額外加上）或 `remove`（移除，若會造成任何題目變成 0 個 Tag 而違反 `validateQuestionBank` 則回傳 HTTP 400 阻擋並建議改用重新命名），單一標籤超過 `MAX_TAG_LENGTH`（40 字元）時前後端皆明確阻擋並回傳 HTTP 400（不靜默截斷），100% 保留每題 `id` 與其餘欄位並以鎖機制與原子寫入落盤。
  - **題幹重複與高度相似偵測**：忽略空白與標點進行 NFKC 正規化與字元二元組（2-gram Dice `>= 0.82`）相似度比對，於待審核預覽區即時標記重複／相似卡片，並在 `appendQuestions` 題庫寫入鎖內原子化執行二次攔截確認（`HTTP 409`，需顯式確認 `allowDuplicates` 才允許寫入）。
  - `questionStore.js` 與 `stateStore.js` 寫入 JSON 與教材檔皆採用寫入佇列串行化、`fs.open` + `fh.sync()`（`fsync`）後再 `rename` 原子替換，並於 `finally` 區塊清理未完成之 `.tmp` 暫存檔。
- [x] **後台受控「一鍵發布題庫（Git Publish）」安全護欄（`gitPublisher.js`）**：
  - 全程使用 `execFile('git', args, { shell: false, cwd: REPO_ROOT })` 與 `GIT_TERMINAL_PROMPT=0`，絕不拼接 shell 字串，並由與排程器獨立的發布互斥鎖防止重複連點；其中 `inspectPublishStatus` → `git add` → `git commit` 共享 `questionStore.js` 的 `withQuestionBankLock` 題庫寫入鎖避免與寫入作業競態（耗時的網路 `git push` 留在題庫鎖外執行）。
  - `POST /api/publish/questions` 執行前強制驗證 5 道護欄：(1) 目前分支必須為 `main`（非 detached HEAD 且無合併衝突）；(2) Git 暫存區（`git diff --cached --name-only`）與本地未推送提交不得包含 `web/public/data/questions.json` 以外的任何檔案，防止誤推程式碼；(3) `validateQuestionBank()` 驗證題庫完全合法；(4) 確認題庫確實有未提交或未推送變更（拒絕空提交）；(5) 選填備註濾除控制字元與前導 `-` 並限制 80 字元以內（預設 `chore(bank): update questions.json (N questions)`），所有錯誤皆經 `redactSensitiveText` 與 `redactLocalPaths` 遮罩。
- [x] **前端 XSS、CSP、大題庫效能與儲存安全防護（`/web`）**：
  - `web/index.html` 內建 `referrer="no-referrer"` 與嚴格 `Content-Security-Policy`（開發模式透過 `vite.config.ts` 自動相容 HMR，正式建置保留 `script-src 'self'`）。
  - 透過 `React.memo` 封裝之純 React JSX 元件 `SafeMarkdown.tsx` 渲染題幹、選項與詳解（零 `dangerouslySetInnerHTML`），支援「標題緊接清單」混合區塊拆解與白名單純 JSX 上下標／生理公式渲染（`$O_2$`、`$CO_2$`、`$PaO_2$`、`$H^+$`、`$Ca^{2+}$`、`$\text{...}$` 等），Markdown 連結僅允許 `http:` / `https:` 絕對網址（自動攔截 `javascript:`、`data:` 等危險協定並降級為純文字）。
  - `questionLoader.ts` 採用 `cache: 'no-cache'` 條件快取（支援 `ETag` / `304` 零傳輸驗證），逐題驗證選項唯一性、單選答案數與答案鍵值存在性；若單題異常僅略過該題並顯示提醒，避免整站白屏。
  - `storage.ts` 顯式攔截 `__proto__`、`constructor`、`prototype` 等危險鍵名、於入口統一 `id.trim()` 並使用無原型字典（`Object.create(null)`）；以 `lastKnownRawJson` 追蹤本分頁最後已知快照（無他分頁異動時僅淺拷貝容器並替換目標題目物件，完整保留未異動卡片參考；若他分頁已修改或清除則以最新磁碟為唯一基準，杜絕舊紀錄復活，並將 `mergeRecordDictionaries` 限定僅用於手動匯入備份檔）；提供 `batchUpdateQuestionRecords` 供模擬測驗交卷單次批次寫入，並以同步回傳寫入結果（`{ ok, error }`）取代 `setState` updater 內副作用，確保 `QuotaExceededError` 正確回報並提供一鍵匯出備份入口；搭配 `window.storage` 跨分頁即時同步，備份匯入限制檔案上限 `5 MB`、筆數上限 `20,000` 筆、單題筆記上限 `5,000` 字元。
  - **1,000–5,000 題大題庫流暢度與行動端優化**：`NoteEditor.tsx` 實作 `300ms` 防抖寫入並於失焦、換題、`pagehide` 與卸載時立即 flush；`ReviewPage.tsx` 預建每題靜態小寫搜尋索引與 `allTags`、套用 `useDeferredValue` 搜尋防抖，搭配 `React.memo(ReviewCard)` 與每頁 `30` 題「載入更多」分批渲染；`QuizPage.tsx` 模擬測驗交卷改採單次批次寫入、結果頁採 `30` 題分頁並以預映射索引消除 O(N²) `findIndex`、題號跳轉列加入限高捲動；`Header.tsx` 採 `React.memo` 並與純筆記存檔解耦；刷題選項與操作鈕強化手機點擊面積，鍵盤快捷鍵與輸入框／對話框完全零衝突。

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
│       │   ├── questionLoader.ts       # 使用 BASE_URL + cache: 'no-cache' 條件快取載入並驗證題庫 JSON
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
    ├── .state/                         # 【本機狀態，已加入 .gitignore】教材庫、排程設定、紀錄與待審核佇列
    │   ├── uploads/
    │   ├── tmp-uploads/                # 單次與分塊上傳磁碟串流暫存區（完成／中斷即刪，啟動與 init 清除 >1h 孤兒）
    │   ├── inbox/                      # 本機大檔收件匣（免走 HTTP 上傳；僅掃描第一層合法一般檔案，禁子目錄與 symlink）
    │   ├── materials.json
    │   ├── jobs.json
    │   ├── review-queue.json
    │   └── scheduler.json
    ├── systemd/
    │   └── quiz-system-admin.service.example # 使用 %h 之 systemd --user 常駐背景服務範本
    ├── public/
    │   ├── index.html                  # 本機管理介面（一鍵題庫發布 + 功能 A/B/C + 排程自動化 + 待審核 Tag 工作流）
    │   ├── styles.css
    │   └── app.js
    ├── test/
    │   ├── backgroundJobLifecycle.test.js # 低記憶體背景任務測試（202 Accepted 立即斷線不誤殺、明確取消終止行程群組與清理 mkdtemp、關閉中斷與三階段逾時／錯誤分類）
    │   └── chunkedUploadAndPptx.test.js   # 低記憶體安全自動化測試（2MB/512KB 驗證 1GB 串流上限、.state/inbox 安全匯入、串流 PPTX 影音略過、Zip Bomb 與 Token 上限不變）
    └── src/
        ├── config.js                   # 埠號、路徑、.state 路徑、1GB 上傳／分塊上限、PPTX 串流解壓防護、看圖與排程設定
        ├── stateStore.js               # .state/ 原子化 JSON 與純磁碟串流教材檔儲存管理模組
        ├── uploadManager.js            # 磁碟暫存 multer 與安全分塊上傳（init / chunk / complete / abort / 孤兒清理）模組
        ├── inboxManager.js             # .state/inbox/ 本機收件匣第一層安全列表與防路徑穿越／防 symlink 驗證模組
        ├── agyClient.js                # agy 與額度／模型偵測、雙模態沙盒 spawn、med-school-tutor 提示詞與輸出稽核
        ├── textExtractor.js            # PPTX（embedded / full_slide）/ PPT / PDF / MD / TXT 多模態圖文萃取模組
        ├── structuredImport.js         # CSV / JSON 範本產生與結構化考古題解析
        ├── questionStore.js            # 題庫 Schema 驗證與原子化 CRUD 寫入模組
        ├── scheduler.js                # 單一 Worker 鎖、低額度自動避讓排程器、退避重試與持久化佇列匯入
        ├── gitPublisher.js             # 受控 Git 狀態檢查與僅限 questions.json 之一鍵提交推送護欄模組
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
| `GET /api/health` | 檢查伺服器、本機 `agy`、`gs`/`soffice` 工具與排程器狀態（支援 `?refresh=1` 重新偵測） |
| `GET /api/models` | 執行本機 `agy models` 解析可用模型清單與切換提示（支援 `?refresh=1`，失敗時安全回退空陣列） |
| `GET /api/usage` | 解析本機 `agy usage` 各模型群組之 `group`、`window`（`5-hour` / `weekly`）、`remainingPercent` 與 `resetAt`（無敏感金鑰） |
| `GET /api/questions` | 讀取並篩選題庫（支援 `q` 關鍵字、`tag`、`sourceType`、`type`，並回傳 `availableTags` 與 `tagCounts` 題數統計） |
| `POST /api/questions/batch` | 批次驗證並附加寫入題目至 `/web/public/data/questions.json` |
| `POST /api/questions/batch-tags` | 依來源 Tag 批次執行 `rename`（重新命名／去重合併）、`add`（加掛）或 `remove`（含空 Tag 防呆阻擋），100% 保留題目 `id` 與其他欄位 |
| `PUT /api/questions/:id` | 編輯並更新指定題目 |
| `DELETE /api/questions/:id` | 刪除指定題目 |
| `GET /api/templates/past-exam.csv` | 下載標準考古題 CSV 範本（UTF-8 BOM） |
| `GET /api/templates/past-exam.json` | 下載標準考古題 JSON 範本 |
| `POST /api/uploads/init` | 初始化大檔分塊上傳工作階段（校驗副檔名白名單、分塊上限 `<= 8 MB`、總上限預設 `<= 1024 MB`［1 GB］，並自動清除 `> 1` 小時孤兒暫存） |
| `POST /api/uploads/:uploadId/chunk`、`PUT /api/uploads/:uploadId/chunk` | 以 `application/octet-stream` 依序串流寫入單一分塊（嚴格檢查 `chunkIndex`、單塊 `<= 8 MB` 與實際累計寫入 `<= 1024 MB`） |
| `POST /api/uploads/:uploadId/complete` | 驗證所有分塊到齊並對重組後磁碟檔執行副檔名、Magic Bytes 與串流 `.pptx` Zip Bomb 安全驗證 |
| `POST /api/uploads/:uploadId/abort`、`DELETE /api/uploads/:uploadId` | 中止分塊上傳並立即清除 `local-admin/.state/tmp-uploads/<uploadId>/` 暫存目錄 |
| `GET /api/inbox` | 列出 `local-admin/.state/inbox/` 第一層合法教材一般檔案（檔名、大小、修改時間；忽略子目錄、隱藏檔與 symlink） |
| `POST /api/inbox/import` | 驗證單一收件匣檔名（禁 `..`/`/`/`\`/symlink 且 `realpath` 須落於 `.state/inbox/` 內）並套用與上傳相同之 Magic Bytes／Zip Bomb 驗證後串流匯入教材庫（可選保留或移除原檔） |
| `POST /api/import/structured` | 結構化 CSV / JSON 上傳解析；支援直接寫入或持久化寫入待審核區 |
| `POST /api/ai/generate` | **功能 A**：上傳（含 `uploadId` 分塊重組檔）`.pptx`（支援 `embedded` 內嵌圖片或 `full_slide` 整頁渲染）/`.ppt`/`.pdf`/`.md`/`.txt` 或貼文，由 `agy` 出題並寫入待審核佇列 |
| `POST /api/ai/parse-past-exam` | **功能 B**：上傳（含 `uploadId` 分塊重組檔）考古題 `.pdf`/`.pptx` 或貼文，由 `agy` 純格式解析並支援選填補齊詳解與持久化寫入待審核區 |
| `GET /api/review-queue` | 讀取持久化待審核佇列（含來源教材、頁碼、看圖標記與 `tagConfirmed` 狀態） |
| `PUT /api/review-queue/:reviewId` | 編修待審核佇列單題內容、Tag 與確認狀態 |
| `POST /api/review-queue/bulk-tags` | 批次對指定待審核題目新增／取代／移除 Tag 或標記為 Tag 已確認 |
| `POST /api/review-queue/commit` | 將待審核題目（全部／已確認／指定項目）驗證後寫入 `questions.json` 並從佇列移除 |
| `DELETE /api/review-queue/:reviewId`、`DELETE /api/review-queue` | 刪除單筆或清空（／僅清除已確認）待審核項目 |
| `GET /api/materials`、`POST /api/materials` | 管理本機教材庫：支援單次、`uploadId` 分塊上傳或 `.state/inbox/` 匯入 `.pptx`/`.ppt`/`.pdf`/`.md`/`.txt`（預設最大 `1024 MB`／1 GB）自動切段並追蹤每段頁碼與已處理進度 |
| `PUT /api/materials/:id`、`PATCH /api/materials/:id`、`DELETE /api/materials/:id` | 更新教材啟用狀態／每輪設定／PPTX 看圖模式或刪除教材與本機檔案 |
| `POST /api/materials/:id/run-next` | 同步佔用單一 Worker 鎖後立即回傳 `202 Accepted`（含 `jobId`），於背景獨立執行指定教材的下一未出題段落（與觸發之 HTTP 連線完全解耦） |
| `GET /api/scheduler`、`PUT /api/scheduler` | 讀取／更新自動排程設定（間隔、單輪批次、`minQuotaPercent` 低額度避讓門檻、勿擾時段等）與最近執行紀錄（含明確區分之 `completed` / `cancelled` / `interrupted` / `timeout` / `failed` / `skipped_quota` 狀態） |
| `POST /api/scheduler/run-now`、`POST /api/scheduler/cancel` | 立即回傳 `202 Accepted`（含 `jobId`）於背景觸發排程出題，或明確發送手動取消訊號以 `SIGTERM` -> `SIGKILL` 終止執行中子行程群組並記錄 `已手動取消執行` |
| `GET /api/publish/status` | 唯讀檢查目前 Git 分支、`questions.json` 是否有未提交／未推送變更、暫存區乾淨度與題庫總題數 |
| `POST /api/publish/questions` | 受控一鍵提交並推送 `web/public/data/questions.json` 至 `origin/main`（含分支、暫存區、Schema 與空提交防護） |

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

### 6.4 Linux / WSL2 `systemd --user` 常駐背景服務與筆電零額外軟體遠端操作

1. **啟用使用者級常駐服務**（使用 `local-admin/systemd/quiz-system-admin.service.example` 內建 `%h` 家目錄變數，免硬編碼帳號）：
   ```bash
   mkdir -p ~/.config/systemd/user
   cp ~/quiz-system/local-admin/systemd/quiz-system-admin.service.example \
      ~/.config/systemd/user/quiz-system-admin.service
   systemctl --user daemon-reload
   systemctl --user enable --now quiz-system-admin.service
   # 選用：登出 SSH 後仍保持背景定時排程持續運作
   loginctl enable-linger "$USER"
   ```
2. **從筆電安全連線管理後台（維持伺服器僅綁定 `127.0.0.1:3001`，無須開放公網埠或安裝額外軟體）**：
   - **方式 A（原生 SSH 本機埠轉發）**：於筆電終端機執行 `ssh -L 3001:127.0.0.1:3001 <主機帳號>@<主機位址>`，接著在筆電瀏覽器開啟 `http://localhost:3001`。
   - **方式 B（VS Code Remote-SSH）**：以 VS Code Remote-SSH 連入主機後，於底部 **Ports（連接埠）** 面板轉發 `3001` 埠，於筆電瀏覽器開啟 `http://localhost:3001`。
   - **方式 C（Private VS Code Remote Tunnel）**：若透過 **Private（私人）** 權限的 VS Code Remote Tunnel 轉發 `3001` 埠（例如 `https://<id>-3001.<region>.devtunnels.ms`），可於啟動環境或 `systemd --user` 服務檔設定 `LOCAL_ADMIN_EXTRA_ORIGINS=https://<id>-3001.<region>.devtunnels.ms`（支援逗號分隔多筆精確 `http:` / `https:` Origin，禁止路徑／查詢參數／Hash 與 `*` 萬用字元），在不放寬 CSRF／DNS Rebinding 防護與零 wildcard CORS 前提下安全操作後台；上傳 `> 8 MB` 大型簡報（預設最高 `1024 MB`／1 GB）時，前端會自動切換為每塊 `5 MB` 分塊上傳以無縫通過 Dev Tunnels `16 MB` 單次請求限制，或直接放入 `local-admin/.state/inbox/` 進行免 HTTP 本機匯入。
   - 在筆電上完成「待審核與 Tag 確認 → 寫入題庫 → 一鍵推上 GitHub Pages」後，約 1–2 分鐘公開練習站即自動更新。

---

## 7. GitHub Pages 自動部署與設定說明

- **目標倉庫與公開網址**：`https://github.com/hopyoto/quiz-system.git` → `https://hopyoto.github.io/quiz-system/`
- **自動化工作流程（`.github/workflows/deploy.yml`）**：
  - 升級為支援 **Node 24** 執行環境之官方 GitHub Actions（`actions/checkout@v6.1.0`、`actions/setup-node@v6.5.0`、`actions/upload-pages-artifact@v5.0.0`、`actions/deploy-pages@v5.0.1`），全部固定至 40 字元完整 Commit SHA 以消除 Node 20 棄用警告，並設定 `persist-credentials: false` 與 `timeout-minutes: 10`。
  - 採用最小權限拆分：頂層與 `build` 工作僅具備 `contents: read`；`pages: write` 與 `id-token: write` 僅限 `deploy` 工作使用。
  - 固定使用 Node.js 22 LTS，於 `./web` 執行 `npm ci` 與 `npm run build`（自動注入 `GITHUB_PAGES_BASE: /${{ github.event.repository.name }}/`），呼叫 `questionStore.js` 的 `validateQuestionBank` 嚴格驗證 `web/dist/data/questions.json` 格式與唯一性，並執行 `web/dist` 零洩漏自動阻擋掃描（檢核 `index.html` 與 `assets/` 絕不含 `local-admin`、`LOCAL_ADMIN_EXTRA_ORIGINS`、`agyClient`、`.state/`、`AI_API_KEY`、`/home/`、`127.0.0.1:3001` 與 `VITE_.*(KEY|SECRET|TOKEN)`）後，僅上傳 `./web/dist` 至 GitHub Pages。
- **啟用步驟**：
  1. 前往 GitHub Repository 的 **Settings → Pages → Build and deployment → Source** 選擇 **GitHub Actions**。
  2. 推送程式碼或更新後的 `web/public/data/questions.json` 至 `main` 分支後，`.github/workflows/deploy.yml` 會自動執行 `/web` 建置並部署至 GitHub Pages。

---

## 8. 開發階段進度

- **第一階段（已完成）**：專案初始化、雙模組架構隔離、GitHub Actions 部署檔、標準題庫 Schema 與範例題目。
- **第二階段（已完成）**：本機出題與題庫管理工具（`/local-admin`），採用本機 `agy` 無頭沙盒模式、Node.js `pdfjs-dist` 萃取、結構化匯入與即時 CRUD。
- **第三階段（已完成）**：公開練習前端（`/web`），實作練習設定大廳、即時/模擬測驗刷題介面（支援多選、安全 Markdown、鍵盤快捷鍵、錯題掌握確認）、錯題本與最愛講義頁，以及 `localStorage` 匯出/匯入/清除備份機制。
