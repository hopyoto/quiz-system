import { memo, useCallback, useDeferredValue, useEffect, useMemo, useState } from 'react';
import NoteEditor from '../components/NoteEditor';
import SafeMarkdown from '../components/SafeMarkdown';
import type { Question } from '../types/question';
import type { FeedbackMode, PracticeMode, QuestionUserRecord } from '../types/records';
import { getQuestionRecord } from '../utils/storage';

const PAGE_SIZE = 30;

interface ReviewPageProps {
  questions: Question[];
  records: Record<string, QuestionUserRecord>;
  storageError?: string | null;
  onToggleFavorite: (questionId: string) => void;
  onSetNeedsReview: (questionId: string, needsReview: boolean) => void;
  onSaveNote: (questionId: string, nextNote: string) => void;
  onStartQuiz: (params: {
    mode: PracticeMode;
    feedbackMode: FeedbackMode;
    selectedQuestions: Question[];
    title: string;
  }) => void;
}

type ReviewTab = 'needs_review' | 'historical_wrong' | 'favorites';

const SOURCE_TYPE_LABEL: Record<Question['sourceType'], string> = {
  ai_generated: 'AI 出題',
  past_exam: '考古題',
};

interface ReviewCardProps {
  question: Question;
  index: number;
  record?: QuestionUserRecord;
  expanded: boolean;
  storageError: string | null;
  onToggleExpand: (id: string, currentExpanded: boolean) => void;
  onToggleFavorite: (questionId: string) => void;
  onSetNeedsReview: (questionId: string, needsReview: boolean) => void;
  onSaveNote: (questionId: string, nextNote: string) => void;
}

const ReviewCard = memo(function ReviewCard({
  question: q,
  index,
  record: rec,
  expanded,
  storageError,
  onToggleExpand,
  onToggleFavorite,
  onSetNeedsReview,
  onSaveNote,
}: ReviewCardProps) {
  const isFav = rec?.isFavorite ?? false;
  const needsReview = rec?.needsReview ?? false;

  return (
    <article className="rounded-2xl border border-slate-200 bg-white p-5 shadow-sm sm:p-6">
      <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2 text-xs font-semibold">
          <span className="rounded-full bg-slate-100 px-2.5 py-1 text-slate-700">
            #{index + 1}
          </span>
          <span className="rounded-full bg-indigo-50 px-2.5 py-1 text-indigo-700">
            {q.type === 'multiple' ? '多選題' : '單選題'}
          </span>
          <span className="rounded-full bg-emerald-50 px-2.5 py-1 text-emerald-700">
            {SOURCE_TYPE_LABEL[q.sourceType]} · {q.sourceLabel}
          </span>
          {rec && (
            <span className="rounded-full bg-slate-100 px-2.5 py-1 text-slate-600">
              錯 {rec.wrongCount} 次 · 對 {rec.correctCount} 次
            </span>
          )}
          {q.tags.map((t) => (
            <span
              key={t}
              className="rounded-full bg-amber-50 px-2.5 py-1 text-amber-800"
            >
              {t}
            </span>
          ))}
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={() => onSetNeedsReview(q.id, !needsReview)}
            className={`min-h-[38px] rounded-lg border px-3 py-1.5 text-xs font-semibold transition ${
              needsReview
                ? 'border-amber-300 bg-amber-50 text-amber-900 hover:bg-amber-100'
                : 'border-slate-300 bg-white text-slate-700 hover:bg-slate-50'
            }`}
          >
            {needsReview ? '標記為已掌握（移出待複習）' : '加入待複習錯題'}
          </button>
          <button
            type="button"
            onClick={() => onToggleFavorite(q.id)}
            className={`min-h-[38px] rounded-lg border px-3 py-1.5 text-xs font-semibold transition ${
              isFav
                ? 'border-rose-300 bg-rose-50 text-rose-700'
                : 'border-slate-300 bg-white text-slate-700 hover:bg-slate-50'
            }`}
          >
            {isFav ? '♥ 已最愛' : '♡ 最愛'}
          </button>
          <button
            type="button"
            onClick={() => onToggleExpand(q.id, expanded)}
            className="min-h-[38px] rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-xs font-semibold text-slate-700 hover:bg-slate-50"
          >
            {expanded ? '隱藏答案' : '顯示答案'}
          </button>
        </div>
      </div>

      <SafeMarkdown
        content={q.question}
        className="mb-4 select-text text-[15px] font-semibold leading-relaxed text-slate-900 sm:text-base"
      />

      <ul className="mb-4 space-y-2">
        {q.options.map((opt) => {
          const isAns = expanded && q.answer.includes(opt.key);
          return (
            <li
              key={opt.key}
              className={`flex items-start gap-2.5 rounded-xl border px-3.5 py-2.5 text-sm leading-relaxed ${
                isAns
                  ? 'border-emerald-300 bg-emerald-50 text-emerald-950 font-medium'
                  : 'border-slate-200 bg-slate-50/70 text-slate-700'
              }`}
            >
              <span className="shrink-0 font-bold">{opt.key}.</span>
              <SafeMarkdown content={opt.text} className="select-text" />
            </li>
          );
        })}
      </ul>

      {expanded && (
        <div className="rounded-xl border border-emerald-200 bg-emerald-50/60 p-4 text-sm leading-relaxed text-slate-800">
          <p className="mb-1.5 font-bold text-emerald-900">
            正確答案：{q.answer.join('、')}
          </p>
          {q.explanation.trim() ? (
            <SafeMarkdown content={q.explanation} className="select-text text-slate-700" />
          ) : (
            <p className="text-xs italic text-slate-600">
              本題暫無詳解，可於下方個人筆記補充
            </p>
          )}
        </div>
      )}

      <NoteEditor
        questionId={q.id}
        note={rec?.personalNote ?? ''}
        storageError={storageError}
        onSaveNote={onSaveNote}
      />
    </article>
  );
});

export default function ReviewPage({
  questions,
  records,
  storageError = null,
  onToggleFavorite,
  onSetNeedsReview,
  onSaveNote,
  onStartQuiz,
}: ReviewPageProps) {
  const [activeTab, setActiveTab] = useState<ReviewTab>('needs_review');
  const [searchQuery, setSearchQuery] = useState('');
  const deferredSearchQuery = useDeferredValue(searchQuery);
  const [selectedTag, setSelectedTag] = useState('');
  const [expandAll, setExpandAll] = useState(true);
  const [perCardExpanded, setPerCardExpanded] = useState<Record<string, boolean>>({});
  const [visibleCount, setVisibleCount] = useState(PAGE_SIZE);

  useEffect(() => {
    setVisibleCount(PAGE_SIZE);
  }, [activeTab, deferredSearchQuery, selectedTag]);

  // Precompute static per-question lowercase search index & sorted tag list once per question bank load.
  const { allTags, staticSearchIndex } = useMemo(() => {
    const tagSet = new Set<string>();
    const searchMap = new Map<string, string>();
    for (const q of questions) {
      for (const t of q.tags) {
        tagSet.add(t);
      }
      const staticText = [
        q.id,
        q.question,
        q.explanation,
        q.sourceLabel,
        ...q.tags,
        ...q.options.map((o) => o.text),
      ]
        .join('\n')
        .toLowerCase();
      searchMap.set(q.id, staticText);
    }
    return {
      allTags: Array.from(tagSet).sort((a, b) => a.localeCompare(b, 'zh-Hant')),
      staticSearchIndex: searchMap,
    };
  }, [questions]);

  const counts = useMemo(() => {
    let needsReview = 0;
    let historicalWrong = 0;
    let favorites = 0;

    for (const q of questions) {
      const rec = getQuestionRecord(records, q.id);
      if (!rec) continue;
      if (rec.needsReview) needsReview += 1;
      if (rec.wrongCount > 0) historicalWrong += 1;
      if (rec.isFavorite) favorites += 1;
    }

    return {
      needsReview,
      historicalWrong,
      favorites,
    };
  }, [questions, records]);

  const filteredQuestions = useMemo(() => {
    const kw = deferredSearchQuery.trim().toLowerCase();
    return questions.filter((q) => {
      const rec = getQuestionRecord(records, q.id);
      if (activeTab === 'needs_review' && !rec?.needsReview) return false;
      if (activeTab === 'historical_wrong' && !(rec && rec.wrongCount > 0)) return false;
      if (activeTab === 'favorites' && !rec?.isFavorite) return false;

      if (selectedTag && !q.tags.includes(selectedTag)) return false;

      if (kw) {
        const staticHit = staticSearchIndex.get(q.id)?.includes(kw) ?? false;
        if (!staticHit) {
          const noteHit = rec?.personalNote
            ? rec.personalNote.toLowerCase().includes(kw)
            : false;
          if (!noteHit) return false;
        }
      }

      return true;
    });
  }, [questions, records, activeTab, selectedTag, deferredSearchQuery, staticSearchIndex]);

  const visibleQuestions = useMemo(
    () => filteredQuestions.slice(0, visibleCount),
    [filteredQuestions, visibleCount]
  );

  const handleToggleAllAnswers = useCallback(() => {
    setExpandAll((prev) => !prev);
    setPerCardExpanded({});
  }, []);

  const handleToggleCardExpand = useCallback((id: string, currentExpanded: boolean) => {
    setPerCardExpanded((prev) => ({ ...prev, [id]: !currentExpanded }));
  }, []);

  const handlePracticeFiltered = useCallback(() => {
    if (filteredQuestions.length === 0) return;
    const modeMap: Record<ReviewTab, PracticeMode> = {
      needs_review: 'wrong_review',
      historical_wrong: 'mixed',
      favorites: 'favorites',
    };
    const titleMap: Record<ReviewTab, string> = {
      needs_review: '錯題本重練（講義篩選）',
      historical_wrong: '歷史曾錯題重練',
      favorites: '最愛題目複習（講義篩選）',
    };
    onStartQuiz({
      mode: modeMap[activeTab],
      feedbackMode: 'instant',
      selectedQuestions: filteredQuestions,
      title: titleMap[activeTab],
    });
  }, [filteredQuestions, activeTab, onStartQuiz]);

  const remainingCount = Math.max(0, filteredQuestions.length - visibleQuestions.length);

  return (
    <main className="mx-auto max-w-5xl space-y-5 px-4 py-6 sm:px-6">
      <section className="rounded-2xl border border-slate-200 bg-white p-5 shadow-sm sm:p-6">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div>
            <h1 className="text-xl font-bold text-slate-900">錯題本與最愛講義模式</h1>
            <p className="mt-1 text-xs text-slate-600">
              免進測驗即可集中複習題目、答案、詳解與個人筆記，或一鍵將篩選結果轉為重練測驗。
            </p>
          </div>
          <button
            type="button"
            disabled={filteredQuestions.length === 0}
            onClick={handlePracticeFiltered}
            className="min-h-[42px] w-full rounded-xl bg-indigo-600 px-4 py-2.5 text-xs font-bold text-white hover:bg-indigo-700 disabled:cursor-not-allowed disabled:bg-slate-300 sm:w-auto"
          >
            將目前篩選結果轉為測驗重練（{filteredQuestions.length} 題）
          </button>
        </div>

        {/* 3 個切換子頁 */}
        <div className="mt-4 flex flex-wrap gap-2">
          {[
            { id: 'needs_review' as const, label: '待複習錯題', count: counts.needsReview },
            {
              id: 'historical_wrong' as const,
              label: '歷史曾錯題',
              count: counts.historicalWrong,
            },
            { id: 'favorites' as const, label: '最愛收藏', count: counts.favorites },
          ].map((tab) => {
            const active = activeTab === tab.id;
            return (
              <button
                key={tab.id}
                type="button"
                onClick={() => setActiveTab(tab.id)}
                className={`inline-flex min-h-[40px] items-center gap-1.5 rounded-xl border px-3.5 py-2 text-xs font-semibold transition ${
                  active
                    ? 'border-indigo-600 bg-indigo-600 text-white'
                    : 'border-slate-200 bg-slate-50 text-slate-700 hover:bg-slate-100'
                }`}
              >
                <span>{tab.label}</span>
                <span
                  className={`rounded-full px-1.5 py-0.5 text-[11px] ${
                    active ? 'bg-white/20 text-white' : 'bg-slate-200 text-slate-700'
                  }`}
                >
                  {tab.count}
                </span>
              </button>
            );
          })}
        </div>

        {/* 搜尋與全部展開控制 */}
        <div className="mt-4 grid gap-2.5 sm:grid-cols-3">
          <input
            type="search"
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            placeholder="搜尋題幹、選項、詳解或個人筆記..."
            className="min-h-[42px] rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm text-slate-800 focus:border-indigo-500 focus:outline-none"
          />
          <select
            value={selectedTag}
            onChange={(e) => setSelectedTag(e.target.value)}
            className="min-h-[42px] rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm text-slate-800 focus:border-indigo-500 focus:outline-none"
          >
            <option value="">全部標籤</option>
            {allTags.map((tag) => (
              <option key={tag} value={tag}>
                {tag}
              </option>
            ))}
          </select>
          <button
            type="button"
            onClick={handleToggleAllAnswers}
            className="min-h-[42px] rounded-lg border border-slate-300 bg-white px-3 py-2 text-xs font-semibold text-slate-700 hover:bg-slate-50"
          >
            {expandAll ? '一鍵全部隱藏答案與詳解' : '一鍵全部展開答案與詳解'}
          </button>
        </div>
      </section>

      {/* 題目講義清單 */}
      {filteredQuestions.length === 0 ? (
        <div className="rounded-2xl border border-dashed border-slate-300 bg-white p-10 text-center text-sm text-slate-500">
          目前此分類或篩選條件下沒有符合的題目。
        </div>
      ) : (
        <>
          <section className="space-y-4">
            {visibleQuestions.map((q, idx) => {
              const rec = getQuestionRecord(records, q.id);
              const expanded = Object.prototype.hasOwnProperty.call(perCardExpanded, q.id)
                ? perCardExpanded[q.id]
                : expandAll;

              return (
                <ReviewCard
                  key={q.id}
                  question={q}
                  index={idx}
                  record={rec}
                  expanded={expanded}
                  storageError={storageError}
                  onToggleExpand={handleToggleCardExpand}
                  onToggleFavorite={onToggleFavorite}
                  onSetNeedsReview={onSetNeedsReview}
                  onSaveNote={onSaveNote}
                />
              );
            })}
          </section>

          {remainingCount > 0 && (
            <div className="flex flex-col items-center justify-between gap-3 rounded-2xl border border-slate-200 bg-white p-4 shadow-sm sm:flex-row sm:px-6">
              <p className="text-xs font-medium text-slate-600">
                目前已載入 <strong className="text-slate-900">{visibleQuestions.length}</strong> /{' '}
                {filteredQuestions.length} 題（尚有 {remainingCount} 題）
              </p>
              <div className="flex w-full flex-wrap justify-center gap-2 sm:w-auto">
                <button
                  type="button"
                  onClick={() => setVisibleCount((prev) => prev + PAGE_SIZE)}
                  className="min-h-[42px] flex-1 rounded-xl bg-indigo-600 px-5 py-2 text-xs font-bold text-white hover:bg-indigo-700 sm:flex-initial"
                >
                  載入更多（+{Math.min(PAGE_SIZE, remainingCount)} 題）
                </button>
                {remainingCount > PAGE_SIZE && remainingCount <= 150 && (
                  <button
                    type="button"
                    onClick={() => setVisibleCount(filteredQuestions.length)}
                    className="min-h-[42px] rounded-xl border border-slate-300 bg-white px-4 py-2 text-xs font-semibold text-slate-700 hover:bg-slate-50"
                  >
                    一次展開全部
                  </button>
                )}
              </div>
            </div>
          )}
        </>
      )}
    </main>
  );
}
