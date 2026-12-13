import { useRef, useState } from 'react';
import type { UserRecordsStore } from '../types/records';
import {
  exportUserRecordsJson,
  MAX_IMPORT_FILE_BYTES,
  parseAndValidateImportedRecords,
} from '../utils/storage';

interface SettingsModalProps {
  open: boolean;
  store: UserRecordsStore;
  onClose: () => void;
  onImport: (
    imported: UserRecordsStore,
    mode: 'merge' | 'overwrite'
  ) => { ok: boolean; error: string | null };
  onClearAll: () => void;
}

export default function SettingsModal({
  open,
  store,
  onClose,
  onImport,
  onClearAll,
}: SettingsModalProps) {
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const [importMode, setImportMode] = useState<'merge' | 'overwrite'>('merge');
  const [importError, setImportError] = useState<string | null>(null);
  const [importSuccess, setImportSuccess] = useState<string | null>(null);
  const [confirmClearStep, setConfirmClearStep] = useState(false);

  if (!open) return null;

  const recordCount = Object.keys(store.records).length;

  const handleDownloadBackup = () => {
    const json = exportUserRecordsJson(store);
    const blob = new Blob([json], { type: 'application/json;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const today = new Date().toISOString().slice(0, 10).replace(/-/g, '');
    const anchor = document.createElement('a');
    anchor.href = url;
    anchor.download = `quiz-records-${today}.json`;
    document.body.appendChild(anchor);
    anchor.click();
    document.body.removeChild(anchor);
    URL.revokeObjectURL(url);
  };

  const handleImportFile = async (e: React.ChangeEvent<HTMLInputElement>) => {
    setImportError(null);
    setImportSuccess(null);

    const file = e.target.files?.[0];
    if (!file) return;

    if (file.size > MAX_IMPORT_FILE_BYTES) {
      setImportError('匯入失敗：備份檔案超過 5 MB 安全上限。');
      if (fileInputRef.current) {
        fileInputRef.current.value = '';
      }
      return;
    }

    try {
      const text = await file.text();
      const validated = parseAndValidateImportedRecords(text);
      const count = Object.keys(validated.records).length;
      const result = onImport(validated, importMode);
      if (!result.ok || result.error) {
        setImportError(
          result.error ?? '本機瀏覽器儲存空間受限，匯入紀錄無法寫入，請先匯出備份。'
        );
      } else {
        setImportSuccess(
          `成功以「${importMode === 'merge' ? '合併' : '覆蓋'}」方式匯入 ${count} 筆題目紀錄。`
        );
      }
    } catch (err) {
      setImportError(err instanceof Error ? err.message : '匯入檔案失敗');
    } finally {
      if (fileInputRef.current) {
        fileInputRef.current.value = '';
      }
    }
  };

  const handleConfirmClear = () => {
    onClearAll();
    setConfirmClearStep(false);
    setImportError(null);
    setImportSuccess('已清除所有本機作答紀錄、錯題本、最愛與筆記。');
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center p-4"
      role="dialog"
      aria-modal="true"
      aria-labelledby="settings-modal-title"
    >
      <div
        className="absolute inset-0 bg-slate-900/50 backdrop-blur-sm"
        onClick={onClose}
      />
      <div className="relative z-10 max-h-[90vh] w-full max-w-lg overflow-y-auto rounded-2xl border border-slate-200 bg-white p-6 shadow-xl">
        <div className="mb-4 flex items-center justify-between border-b border-slate-100 pb-3">
          <div>
            <h2 id="settings-modal-title" className="text-lg font-bold text-slate-900">
              個人紀錄備份與設定
            </h2>
            <p className="text-xs text-slate-500">
              目前儲存 {recordCount} 筆題目紀錄（儲存鍵：quiz_system_user_records_v1）
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="rounded-lg border border-slate-200 px-2.5 py-1 text-xs font-semibold text-slate-600 hover:bg-slate-50"
          >
            關閉
          </button>
        </div>

        <div className="space-y-5">
          {/* 匯出 */}
          <section className="rounded-xl border border-slate-200 bg-slate-50/70 p-4">
            <h3 className="text-sm font-bold text-slate-900">1. 匯出個人紀錄</h3>
            <p className="mt-1 text-xs leading-relaxed text-slate-600">
              將您的作答次數、錯題標記、最愛收藏與個人筆記下載為 JSON 檔，方便跨裝置轉移或定期備份。
            </p>
            <button
              type="button"
              onClick={handleDownloadBackup}
              className="mt-3 rounded-lg bg-indigo-600 px-3.5 py-2 text-xs font-semibold text-white hover:bg-indigo-700"
            >
              下載個人紀錄（.json）
            </button>
          </section>

          {/* 匯入 */}
          <section className="rounded-xl border border-slate-200 bg-slate-50/70 p-4">
            <h3 className="text-sm font-bold text-slate-900">2. 匯入個人紀錄</h3>
            <p className="mt-1 text-xs leading-relaxed text-slate-600">
              選擇匯入模式後上傳先前匯出的 <code>.json</code> 備份檔（系統會驗證格式與版本號）。
            </p>

            <div className="mt-3 flex flex-wrap gap-4 text-xs font-medium text-slate-700">
              <label className="inline-flex cursor-pointer items-center gap-1.5">
                <input
                  type="radio"
                  name="import-mode"
                  value="merge"
                  checked={importMode === 'merge'}
                  onChange={() => setImportMode('merge')}
                />
                <span>合併至現有紀錄（推薦）</span>
              </label>
              <label className="inline-flex cursor-pointer items-center gap-1.5">
                <input
                  type="radio"
                  name="import-mode"
                  value="overwrite"
                  checked={importMode === 'overwrite'}
                  onChange={() => setImportMode('overwrite')}
                />
                <span>完全覆蓋現有紀錄</span>
              </label>
            </div>

            <input
              ref={fileInputRef}
              type="file"
              accept=".json,application/json"
              onChange={handleImportFile}
              className="mt-3 block w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-xs text-slate-700 file:mr-3 file:rounded-md file:border-0 file:bg-indigo-50 file:px-2.5 file:py-1 file:text-xs file:font-semibold file:text-indigo-700"
            />

            {importError && (
              <p className="mt-2 rounded-lg border border-rose-200 bg-rose-50 px-3 py-2 text-xs text-rose-700">
                {importError}
              </p>
            )}
            {importSuccess && (
              <p className="mt-2 rounded-lg border border-emerald-200 bg-emerald-50 px-3 py-2 text-xs text-emerald-800">
                {importSuccess}
              </p>
            )}
          </section>

          {/* 清除 */}
          <section className="rounded-xl border border-rose-200 bg-rose-50/50 p-4">
            <h3 className="text-sm font-bold text-rose-900">3. 清除所有個人紀錄</h3>
            <p className="mt-1 text-xs leading-relaxed text-rose-700">
              將清空此瀏覽器中的所有作答紀錄、錯題本、最愛與個人筆記（不會影響公開題庫內容）。
            </p>

            {!confirmClearStep ? (
              <button
                type="button"
                onClick={() => setConfirmClearStep(true)}
                className="mt-3 rounded-lg border border-rose-300 bg-white px-3.5 py-2 text-xs font-semibold text-rose-700 hover:bg-rose-50"
              >
                清除所有個人紀錄
              </button>
            ) : (
              <div className="mt-3 rounded-lg border border-rose-300 bg-white p-3">
                <p className="text-xs font-semibold text-rose-900">
                  確定要永久清除全部 {recordCount} 筆個人紀錄嗎？此動作無法復原。
                </p>
                <div className="mt-2.5 flex flex-wrap gap-2">
                  <button
                    type="button"
                    onClick={handleConfirmClear}
                    className="rounded-lg bg-rose-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-rose-700"
                  >
                    確認永久清除
                  </button>
                  <button
                    type="button"
                    onClick={() => setConfirmClearStep(false)}
                    className="rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-xs font-semibold text-slate-700 hover:bg-slate-50"
                  >
                    取消
                  </button>
                </div>
              </div>
            )}
          </section>
        </div>
      </div>
    </div>
  );
}
