import { memo, useCallback, useEffect, useRef, useState } from 'react';
import { MAX_PERSONAL_NOTE_CHARS } from '../utils/storage';

const SAVE_DEBOUNCE_MS = 300;

interface NoteEditorProps {
  questionId: string;
  note: string;
  onSaveNote: (questionId: string, nextNote: string) => void;
  storageError?: string | null;
  placeholder?: string;
}

function NoteEditorComponent({
  questionId,
  note,
  onSaveNote,
  storageError = null,
  placeholder = '寫下這題的解題關鍵、易錯陷阱或參考頁數（自動儲存於本機瀏覽器）...',
}: NoteEditorProps) {
  const [draft, setDraft] = useState(note);
  const [isPendingSave, setIsPendingSave] = useState(false);

  const mountedRef = useRef(true);
  const dirtyRef = useRef(false);
  const draftRef = useRef(note);
  const questionIdRef = useRef(questionId);
  const onSaveNoteRef = useRef(onSaveNote);
  const timerRef = useRef<number | null>(null);

  onSaveNoteRef.current = onSaveNote;

  const flushSave = useCallback((updateState = true) => {
    if (timerRef.current !== null) {
      window.clearTimeout(timerRef.current);
      timerRef.current = null;
    }
    if (dirtyRef.current) {
      dirtyRef.current = false;
      if (updateState && mountedRef.current) {
        setIsPendingSave(false);
      }
      onSaveNoteRef.current(questionIdRef.current, draftRef.current);
    }
  }, []);

  // Flush previous question's pending note before switching to a new questionId.
  useEffect(() => {
    if (questionIdRef.current !== questionId) {
      flushSave(true);
      questionIdRef.current = questionId;
      draftRef.current = note;
      dirtyRef.current = false;
      setDraft(note);
      setIsPendingSave(false);
    }
  }, [questionId, note, flushSave]);

  // Sync external updates (e.g. multi-tab storage sync or backup import) when not actively editing.
  useEffect(() => {
    if (questionIdRef.current === questionId && !dirtyRef.current && draftRef.current !== note) {
      draftRef.current = note;
      setDraft(note);
    }
  }, [questionId, note]);

  // Flush pending note on pagehide / tab close and component unmount.
  useEffect(() => {
    mountedRef.current = true;
    const onPageHide = () => flushSave(false);
    window.addEventListener('pagehide', onPageHide);
    return () => {
      mountedRef.current = false;
      window.removeEventListener('pagehide', onPageHide);
      flushSave(false);
    };
  }, [flushSave]);

  const handleChange = (e: React.ChangeEvent<HTMLTextAreaElement>) => {
    const nextValue = e.target.value;
    setDraft(nextValue);
    draftRef.current = nextValue;
    dirtyRef.current = true;
    setIsPendingSave(true);

    if (timerRef.current !== null) {
      window.clearTimeout(timerRef.current);
    }
    timerRef.current = window.setTimeout(() => {
      timerRef.current = null;
      if (dirtyRef.current) {
        dirtyRef.current = false;
        if (mountedRef.current) {
          setIsPendingSave(false);
        }
        onSaveNoteRef.current(questionIdRef.current, draftRef.current);
      }
    }, SAVE_DEBOUNCE_MS);
  };

  return (
    <div className="mt-4 rounded-xl border border-slate-200 bg-slate-50/80 p-3.5">
      <div className="mb-1.5 flex items-center justify-between gap-2">
        <label
          htmlFor={`note-${questionId}`}
          className="text-xs font-semibold text-slate-700"
        >
          個人筆記
        </label>
        {storageError ? (
          <span className="text-[11px] font-semibold text-rose-600">
            本機空間不足或受限，尚未持久儲存
          </span>
        ) : isPendingSave ? (
          <span className="text-[11px] text-slate-500">自動儲存中...</span>
        ) : (
          <span className="text-[11px] text-emerald-700">
            {draft.trim() ? '已自動儲存' : '輸入後自動儲存'}
          </span>
        )}
      </div>
      <textarea
        id={`note-${questionId}`}
        rows={2}
        maxLength={MAX_PERSONAL_NOTE_CHARS}
        value={draft}
        onChange={handleChange}
        onBlur={() => flushSave(true)}
        placeholder={placeholder}
        className="w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm leading-relaxed text-slate-800 placeholder:text-slate-400 focus:border-indigo-500 focus:outline-none focus:ring-2 focus:ring-indigo-500/20"
      />
    </div>
  );
}

const NoteEditor = memo(NoteEditorComponent);
export default NoteEditor;
