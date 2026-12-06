import { useCallback, useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import type { Question } from '../types/question';
import type {
  CountOption,
  FeedbackMode,
  PracticeMode,
  QuestionUserRecord,
  SourceFilter,
} from '../types/records';
import {
  buildQuizQuestionList,
  computeDashboardStats,
  filterQuestions,
} from '../utils/quizEngine';

interface LobbyPageProps {
  questions: Question[];
  updatedAt: string;
  records: Record<string, QuestionUserRecord>;
  onStartQuiz: (params: {
    mode: PracticeMode;
    feedbackMode: FeedbackMode;
    selectedQuestions: Question[];
    title: string;
  }) => void;
}

const COUNT_OPTIONS: Array<{ value: CountOption; label: string }> = [
  { value: 10, label: '10 題' },
  { value: 20, label: '20 題' },
  { value: 50, label: '50 題' },
  { value: 'all', label: '全部符合題目' },
];

export default function LobbyPage({
  questions,
  updatedAt,
  records,
  onStartQuiz,
}: LobbyPageProps) {
  const [mode, setMode] = useState<PracticeMode>('mixed');
  const [preferUnanswered, setPreferUnanswered] = useState(true);
  const [sourceFilter, setSourceFilter] = useState<SourceFilter>('all');
  const [selectedTags, setSelectedTags] = useState<string[]>([]);
  const [count, setCount] = useState<CountOption>(10);
  const [feedbackMode, setFeedbackMode] = useState<FeedbackMode>('instant');

  const stats = useMemo(
    () => computeDashboardStats(questions, records),
    [questions, records]
  );

  const filteredQuestions = useMemo(
    () =>
      filterQuestions(questions, records, {
        mode,
        sourceFilter,
        selectedTags,
      }),
    [questions, records, mode, sourceFilter, selectedTags]
  );

  const toggleTag = useCallback((tag: string) => {
    setSelectedTags((prev) =>
      prev.includes(tag) ? prev.filter((t) => t !== tag) : [...prev, tag]
    );
  }, []);

  const zeroReason = useMemo(() => {
    if (filteredQuestions.length > 0) return null;
    if (questions.length === 0) return '目前題庫中尚無任何題目。';
    if (mode === 'wrong_review' && stats.needsReviewCount === 0) {
      return '您目前沒有標記為「待複習」的錯題，可先選擇「混合刷題」。';
    }
    if (mode === 'favorites' && stats.favoriteCount === 0) {
      return '您目前尚未收藏任何最愛題目，可在刷題或講義頁點擊愛心加入收藏。';
    }
    return '目前篩選條件（來源 / 分類標籤）下沒有符合的題目，請放寬條件再試。';
  }, [filteredQuestions.length, questions.length, mode, stats.needsReviewCount, stats.favoriteCount]);

  const handleStart = useCallback(() => {
    if (filteredQuestions.length === 0) return;
    const picked = buildQuizQuestionList(filteredQuestions, records, {
      mode,
      preferUnanswered,
      count,
    });
    const modeTitleMap: Record<PracticeMode, string> = {
      mixed: '混合刷題',
      wrong_review: '錯題本重練',
      favorites: '最愛題目複習',
    };
    onStartQuiz({
      mode,
      feedbackMode,
      selectedQuestions: picked,
      title: modeTitleMap[mode],
    });
  }, [filteredQuestions, records, mode, preferUnanswered, count, feedbackMode, onStartQuiz]);

  return (
    <main className="mx-auto max-w-5xl space-y-6 px-4 py-6 sm:px-6">
      {/* 統計總覽 */}
      <section aria-label="題庫與個人統計">
        <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
          <h1 className="text-xl font-bold text-slate-900">練習設定大廳</h1>
          <span className="text-xs text-slate-500">題庫更新時間：{updatedAt}</span>
        </div>

        <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-6">
          <div className="rounded-xl border border-slate-200 bg-white p-3.5 shadow-sm">
            <p className="text-xs text-slate-500">題庫總題數</p>
            <p className="mt-1 text-xl font-bold text-slate-900">{stats.total}</p>
          </div>
          <div className="rounded-xl border border-slate-200 bg-white p-3.5 shadow-sm">
            <p className="text-xs text-slate-500">AI 出題數</p>
            <p className="mt-1 text-xl font-bold text-emerald-700">{stats.aiCount}</p>
          </div>
          <div className="rounded-xl border border-slate-200 bg-white p-3.5 shadow-sm">
            <p className="text-xs text-slate-500">考古題數</p>
            <p className="mt-1 text-xl font-bold text-amber-700">{stats.pastExamCount}</p>
          </div>
          <div className="rounded-xl border border-slate-200 bg-white p-3.5 shadow-sm">
            <p className="text-xs text-slate-500">已作答題數</p>
            <p className="mt-1 text-xl font-bold text-indigo-700">{stats.answeredCount}</p>
          </div>
          <Link
            to="/review"
            className="rounded-xl border border-amber-200 bg-amber-50/70 p-3.5 shadow-sm transition hover:bg-amber-50"
          >
            <p className="text-xs text-amber-800">待複習錯題</p>
            <p className="mt-1 text-xl font-bold text-amber-900">{stats.needsReviewCount}</p>
          </Link>
          <Link
            to="/review"
            className="rounded-xl border border-rose-200 bg-rose-50/60 p-3.5 shadow-sm transition hover:bg-rose-50"
          >
            <p className="text-xs text-rose-800">最愛收藏</p>
            <p className="mt-1 text-xl font-bold text-rose-900">{stats.favoriteCount}</p>
          </Link>
        </div>
      </section>

      {/* 組合篩選與設定 */}
      <section className="rounded-2xl border border-slate-200 bg-white p-5 shadow-sm sm:p-6">
        <div className="space-y-6">
          {/* 1. 練習模式 */}
          <div>
            <h2 className="mb-2.5 text-sm font-bold text-slate-900">1. 選擇練習模式</h2>
            <div className="grid gap-3 sm:grid-cols-3">
              {[
                {
                  id: 'mixed' as const,
                  title: '混合刷題',
                  desc: '依來源與標籤隨機抽取題目練習',
                },
                {
                  id: 'wrong_review' as const,
                  title: `錯題本重練（${stats.needsReviewCount} 題）`,
                  desc: '專攻目前標記為「待複習」的錯題',
                },
                {
                  id: 'favorites' as const,
                  title: `最愛題目複習（${stats.favoriteCount} 題）`,
                  desc: '只練習您標記愛心的重點題目',
                },
              ].map((item) => {
                const active = mode === item.id;
                return (
                  <button
                    key={item.id}
                    type="button"
                    onClick={() => setMode(item.id)}
                    className={`rounded-xl border p-3.5 text-left transition ${
                      active
                        ? 'border-indigo-600 bg-indigo-50/70 ring-2 ring-indigo-600/15'
                        : 'border-slate-200 bg-white hover:bg-slate-50'
                    }`}
                  >
                    <p
                      className={`text-sm font-bold ${
                        active ? 'text-indigo-900' : 'text-slate-900'
                      }`}
                    >
                      {item.title}
                    </p>
                    <p className="mt-1 text-xs text-slate-600">{item.desc}</p>
                  </button>
                );
              })}
            </div>

            {mode === 'mixed' && (
              <label className="mt-3 inline-flex cursor-pointer items-center gap-2 rounded-lg bg-slate-50 px-3 py-2 text-xs font-medium text-slate-700">
                <input
                  type="checkbox"
                  checked={preferUnanswered}
                  onChange={(e) => setPreferUnanswered(e.target.checked)}
                />
                <span>優先抽尚未作答過的題目（未作答題目將排在前面隨機抽取）</span>
              </label>
            )}
          </div>

          {/* 2. 來源篩選 */}
          <div>
            <h2 className="mb-2.5 text-sm font-bold text-slate-900">2. 依出題來源篩選</h2>
            <div className="flex flex-wrap gap-2">
              {[
                { value: 'all' as const, label: '全部題庫' },
                { value: 'ai_generated' as const, label: '僅 AI 出題' },
                { value: 'past_exam' as const, label: '僅考古題' },
              ].map((opt) => (
                <button
                  key={opt.value}
                  type="button"
                  onClick={() => setSourceFilter(opt.value)}
                  className={`rounded-lg border px-3.5 py-2 text-xs font-semibold transition ${
                    sourceFilter === opt.value
                      ? 'border-indigo-600 bg-indigo-600 text-white'
                      : 'border-slate-300 bg-white text-slate-700 hover:bg-slate-50'
                  }`}
                >
                  {opt.label}
                </button>
              ))}
            </div>
          </div>

          {/* 3. 分類標籤複選 */}
          <div>
            <div className="mb-2.5 flex items-center justify-between gap-2">
              <h2 className="text-sm font-bold text-slate-900">
                3. 分類標籤複選（未選表示不限）
              </h2>
              {selectedTags.length > 0 && (
                <button
                  type="button"
                  onClick={() => setSelectedTags([])}
                  className="text-xs font-semibold text-indigo-600 hover:underline"
                >
                  清除已選（{selectedTags.length}）
                </button>
              )}
            </div>

            {stats.tagCounts.length === 0 ? (
              <p className="text-xs text-slate-500">目前題庫尚未建立標籤。</p>
            ) : (
              <div className="flex flex-wrap gap-2">
                {stats.tagCounts.map(({ tag, count: tagCount }) => {
                  const selected = selectedTags.includes(tag);
                  return (
                    <button
                      key={tag}
                      type="button"
                      onClick={() => toggleTag(tag)}
                      className={`inline-flex items-center gap-1.5 rounded-full border px-3 py-1.5 text-xs font-medium transition ${
                        selected
                          ? 'border-indigo-600 bg-indigo-600 text-white'
                          : 'border-slate-200 bg-slate-50 text-slate-700 hover:bg-slate-100'
                      }`}
                    >
                      <span>{tag}</span>
                      <span
                        className={`rounded-full px-1.5 py-0.5 text-[10px] ${
                          selected
                            ? 'bg-white/20 text-white'
                            : 'bg-slate-200/80 text-slate-600'
                        }`}
                      >
                        {tagCount}
                      </span>
                    </button>
                  );
                })}
              </div>
            )}
          </div>

          {/* 4. 題數與回饋模式 */}
          <div className="grid gap-6 sm:grid-cols-2">
            <div>
              <h2 className="mb-2.5 text-sm font-bold text-slate-900">4. 本次練習題數</h2>
              <div className="flex flex-wrap gap-2">
                {COUNT_OPTIONS.map((opt) => (
                  <button
                    key={String(opt.value)}
                    type="button"
                    onClick={() => setCount(opt.value)}
                    className={`rounded-lg border px-3.5 py-2 text-xs font-semibold transition ${
                      count === opt.value
                        ? 'border-indigo-600 bg-indigo-600 text-white'
                        : 'border-slate-300 bg-white text-slate-700 hover:bg-slate-50'
                    }`}
                  >
                    {opt.label}
                  </button>
                ))}
              </div>
            </div>

            <div>
              <h2 className="mb-2.5 text-sm font-bold text-slate-900">5. 作答回饋模式</h2>
              <div className="flex flex-col gap-2">
                <label className="flex cursor-pointer items-center gap-2 rounded-lg border border-slate-200 px-3 py-2 text-xs font-medium text-slate-800 hover:bg-slate-50">
                  <input
                    type="radio"
                    name="feedback-mode"
                    value="instant"
                    checked={feedbackMode === 'instant'}
                    onChange={() => setFeedbackMode('instant')}
                  />
                  <span>寫一題看一題詳解（即時對答案與寫筆記）</span>
                </label>
                <label className="flex cursor-pointer items-center gap-2 rounded-lg border border-slate-200 px-3 py-2 text-xs font-medium text-slate-800 hover:bg-slate-50">
                  <input
                    type="radio"
                    name="feedback-mode"
                    value="exam"
                    checked={feedbackMode === 'exam'}
                    onChange={() => setFeedbackMode('exam')}
                  />
                  <span>模擬測驗：全部交卷後統一計分與看詳解</span>
                </label>
              </div>
            </div>
          </div>
        </div>

        {/* 底部開始區 */}
        <div className="mt-6 flex flex-col gap-3 border-t border-slate-100 pt-5 sm:flex-row sm:items-center sm:justify-between">
          <div>
            <p className="text-sm font-semibold text-slate-900">
              符合目前條件的題目：
              <span
                className={`ml-1.5 font-bold ${
                  filteredQuestions.length > 0 ? 'text-indigo-600' : 'text-rose-600'
                }`}
              >
                {filteredQuestions.length} 題
              </span>
            </p>
            {zeroReason && <p className="mt-1 text-xs text-rose-600">{zeroReason}</p>}
          </div>

          <button
            type="button"
            disabled={filteredQuestions.length === 0}
            onClick={handleStart}
            className="min-h-[48px] w-full rounded-xl bg-indigo-600 px-6 py-3 text-sm font-bold text-white shadow-sm transition hover:bg-indigo-700 disabled:cursor-not-allowed disabled:bg-slate-300 sm:w-auto"
          >
            開始練習（
            {count === 'all'
              ? filteredQuestions.length
              : Math.min(count, filteredQuestions.length)}{' '}
            題）
          </button>
        </div>
      </section>
    </main>
  );
}
