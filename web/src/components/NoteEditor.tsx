interface NoteEditorProps {
  questionId: string;
  note: string;
  onSaveNote: (questionId: string, nextNote: string) => void;
  placeholder?: string;
}

export default function NoteEditor({
  questionId,
  note,
  onSaveNote,
  placeholder = '寫下這題的解題關鍵、易錯陷阱或參考頁數（即時儲存於本機瀏覽器）...',
}: NoteEditorProps) {
  return (
    <div className="mt-4 rounded-xl border border-slate-200 bg-slate-50/80 p-3.5">
      <div className="mb-1.5 flex items-center justify-between gap-2">
        <label
          htmlFor={`note-${questionId}`}
          className="text-xs font-semibold text-slate-700"
        >
          個人筆記
        </label>
        <span className="text-[11px] text-emerald-700">
          {note.trim() ? '已自動儲存於本機瀏覽器' : '輸入後自動儲存'}
        </span>
      </div>
      <textarea
        id={`note-${questionId}`}
        rows={2}
        value={note}
        onChange={(e) => onSaveNote(questionId, e.target.value)}
        placeholder={placeholder}
        className="w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm text-slate-800 placeholder:text-slate-400 focus:border-indigo-500 focus:outline-none focus:ring-2 focus:ring-indigo-500/20"
      />
    </div>
  );
}
