import { useCallback, useEffect, useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import NoteEditor from '../components/NoteEditor';
import SafeMarkdown from '../components/SafeMarkdown';
import type { Question } from '../types/question';
import type { QuestionUserRecord, QuizSession } from '../types/records';
import { isAnswerCorrect } from '../utils/quizEngine';
import { getQuestionRecord } from '../utils/storage';

const EXAM_RESULTS_PAGE_SIZE = 30;

interface QuizPageProps {
  session: QuizSession | null;
  records: Record<string, QuestionUserRecord>;
  shortcutsDisabled?: boolean;
  storageError?: string | null;
  onRecordAnswer: (questionId: string, correct: boolean) => void;
  onRecordAnswersBatch?: (results: Array<{ questionId: string; correct: boolean }>) => void;
  onSetNeedsReview: (questionId: string, needsReview: boolean) => void;
  onToggleFavorite: (questionId: string) => void;
  onSaveNote: (questionId: string, nextNote: string) => void;
}

const SOURCE_TYPE_LABEL: Record<Question['sourceType'], string> = {
  ai_generated: 'AI 出題',
  past_exam: '考古題',
};

export default function QuizPage({
  session,
  records,
  shortcutsDisabled = false,
  storageError = null,
  onRecordAnswer,
  onRecordAnswersBatch,
  onSetNeedsReview,
  onToggleFavorite,
  onSaveNote,
}: QuizPageProps) {
  const [currentIndex, setCurrentIndex] = useState(0);
  const [selections, setSelections] = useState<Record<string, string[]>>({});
  const [submittedInstant, setSubmittedInstant] = useState<Record<string, boolean>>({});
  const [examSubmitted, setExamSubmitted] = useState(false);
  const [instantCompleted, setInstantCompleted] = useState(false);
  const [resultFilter, setResultFilter] = useState<'all' | 'wrong'>('all');
  const [resultVisibleCount, setResultVisibleCount] = useState(EXAM_RESULTS_PAGE_SIZE);
  const [masteryDecisions, setMasteryDecisions] = useState<
    Record<string, 'mastered' | 'keep'>
  >({});

  useEffect(() => {
    setCurrentIndex(0);
    setSelections({});
    setSubmittedInstant({});
    setExamSubmitted(false);
    setInstantCompleted(false);
    setResultFilter('all');
    setResultVisibleCount(EXAM_RESULTS_PAGE_SIZE);
    setMasteryDecisions({});
  }, [session?.id]);

  useEffect(() => {
    setResultVisibleCount(EXAM_RESULTS_PAGE_SIZE);
  }, [resultFilter]);

  const questions = session?.questions ?? [];
  const currentQuestion = questions[currentIndex];

  const handleToggleOption = useCallback(
    (question: Question, optionKey: string) => {
      if (session?.feedbackMode === 'instant' && submittedInstant[question.id]) return;
      if (session?.feedbackMode === 'exam' && examSubmitted) return;

      setSelections((prev) => {
        const current = prev[question.id] ?? [];
        if (question.type === 'single') {
          return { ...prev, [question.id]: [optionKey] };
        }
        const exists = current.includes(optionKey);
        const next = exists
          ? current.filter((k) => k !== optionKey)
          : [...current, optionKey];
        return { ...prev, [question.id]: next };
      });
    },
    [session?.feedbackMode, submittedInstant, examSubmitted]
  );

  const handleSubmitInstant = useCallback(() => {
    if (!currentQuestion) return;
    const picked = selections[currentQuestion.id] ?? [];
    if (picked.length === 0) return;

    const correct = isAnswerCorrect(currentQuestion, picked);
    setSubmittedInstant((prev) => ({ ...prev, [currentQuestion.id]: true }));
    onRecordAnswer(currentQuestion.id, correct);
  }, [currentQuestion, selections, onRecordAnswer]);

  const handleSubmitExam = useCallback(() => {
    if (!session || examSubmitted) return;
    const batchResults: Array<{ questionId: string; correct: boolean }> = [];
    for (const q of session.questions) {
      const picked = selections[q.id] ?? [];
      if (picked.length > 0) {
        batchResults.push({
          questionId: q.id,
          correct: isAnswerCorrect(q, picked),
        });
      }
    }
    if (batchResults.length > 0) {
      if (onRecordAnswersBatch) {
        onRecordAnswersBatch(batchResults);
      } else {
        for (const item of batchResults) {
          onRecordAnswer(item.questionId, item.correct);
        }
      }
    }
    setExamSubmitted(true);
  }, [session, examSubmitted, selections, onRecordAnswersBatch, onRecordAnswer]);

  const handleNext = useCallback(() => {
    if (!session) return;
    if (currentIndex < session.questions.length - 1) {
      setCurrentIndex((i) => i + 1);
    } else if (session.feedbackMode === 'instant') {
      setInstantCompleted(true);
    }
  }, [session, currentIndex]);

  const handlePrev = useCallback(() => {
    setCurrentIndex((i) => Math.max(0, i - 1));
  }, []);

  // Keyboard shortcuts for desktop efficiency
  useEffect(() => {
    if (!session || !currentQuestion || examSubmitted || instantCompleted || shortcutsDisabled) {
      return;
    }

    const onKeyDown = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.ctrlKey || e.metaKey || e.altKey || e.isComposing || e.repeat) {
        return;
      }

      const target = e.target as HTMLElement | null;
      if (
        target &&
        (target.tagName === 'INPUT' ||
          target.tagName === 'TEXTAREA' ||
          target.tagName === 'SELECT' ||
          target.isContentEditable ||
          Boolean(target.closest('[role="dialog"]')))
      ) {
        return;
      }

      const keyUpper = e.key.toUpperCase();
      const numIdx = Number(e.key) - 1;
      if (/^[1-9]$/.test(e.key) && numIdx >= 0 && numIdx < currentQuestion.options.length) {
        e.preventDefault();
        handleToggleOption(currentQuestion, currentQuestion.options[numIdx].key);
        return;
      }

      if (/^[A-Z]$/.test(keyUpper)) {
        const matched = currentQuestion.options.find(
          (opt) => opt.key.toUpperCase() === keyUpper
        );
        if (matched) {
          e.preventDefault();
          handleToggleOption(currentQuestion, matched.key);
          return;
        }
        if (keyUpper === 'F' || keyUpper === 'S') {
          e.preventDefault();
          onToggleFavorite(currentQuestion.id);
          return;
        }
      }

      if (e.key === 'ArrowRight') {
        e.preventDefault();
        if (currentIndex < questions.length - 1) {
          setCurrentIndex((i) => i + 1);
        }
      } else if (e.key === 'ArrowLeft') {
        e.preventDefault();
        handlePrev();
      } else if (e.key === 'Enter') {
        if (target?.closest('button, a, summary, [role="button"]')) {
          return;
        }
        e.preventDefault();
        if (session.feedbackMode === 'instant') {
          if (!submittedInstant[currentQuestion.id]) {
            handleSubmitInstant();
          } else {
            handleNext();
          }
        } else if (currentIndex < questions.length - 1) {
          setCurrentIndex((i) => i + 1);
        }
      }
    };

    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [
    session,
    currentQuestion,
    examSubmitted,
    instantCompleted,
    shortcutsDisabled,
    currentIndex,
    questions.length,
    submittedInstant,
    handleToggleOption,
    handleSubmitInstant,
    handleNext,
    handlePrev,
    onToggleFavorite,
  ]);

  const examStats = useMemo(() => {
    if (!session) return { correct: 0, wrong: 0, unanswered: 0, total: 0, score: 0 };
    let correct = 0;
    let wrong = 0;
    let unanswered = 0;
    for (const q of session.questions) {
      const picked = selections[q.id] ?? [];
      if (picked.length === 0) {
        unanswered += 1;
      } else if (isAnswerCorrect(q, picked)) {
        correct += 1;
      } else {
        wrong += 1;
      }
    }
    const total = session.questions.length;
    const score = total > 0 ? Math.round((correct / total) * 100) : 0;
    return { correct, wrong, unanswered, total, score };
  }, [session, selections]);

  const indexedSessionQuestions = useMemo(
    () => (session?.questions ?? []).map((question, origIndex) => ({ question, origIndex })),
    [session?.questions]
  );

  const displayedResults = useMemo(() => {
    if (!examSubmitted || session?.feedbackMode !== 'exam') return [];
    return indexedSessionQuestions.filter(({ question: q }) => {
      if (resultFilter === 'all') return true;
      const picked = selections[q.id] ?? [];
      return picked.length === 0 || !isAnswerCorrect(q, picked);
    });
  }, [examSubmitted, session?.feedbackMode, indexedSessionQuestions, resultFilter, selections]);

  const visibleResults = useMemo(
    () => displayedResults.slice(0, resultVisibleCount),
    [displayedResults, resultVisibleCount]
  );

  const answeredTotal = useMemo(
    () => questions.filter((q) => (selections[q.id] ?? []).length > 0).length,
    [questions, selections]
  );

  if (!session || session.questions.length === 0) {
    return (
      <main className="mx-auto max-w-3xl px-4 py-12 text-center sm:px-6">
        <div className="rounded-2xl border border-slate-200 bg-white p-8 shadow-sm">
          <h1 className="text-lg font-bold text-slate-900">目前沒有進行中的練習</h1>
          <p className="mt-2 text-sm text-slate-600">
            請回到練習設定大廳選擇題庫範圍與模式後開始刷題。
          </p>
          <Link
            to="/"
            className="mt-5 inline-flex rounded-xl bg-indigo-600 px-5 py-2.5 text-sm font-semibold text-white hover:bg-indigo-700"
          >
            前往練習設定大廳
          </Link>
        </div>
      </main>
    );
  }

  // Instant mode summary screen after finishing the last question
  if (instantCompleted && session.feedbackMode === 'instant') {
    return (
      <main className="mx-auto max-w-3xl space-y-5 px-4 py-8 sm:px-6">
        <div className="rounded-2xl border border-slate-200 bg-white p-6 text-center shadow-sm sm:p-8">
          <p className="text-xs font-semibold uppercase tracking-wider text-indigo-600">
            {session.title} · 練習完成
          </p>
          <h1 className="mt-2 text-3xl font-extrabold text-slate-900">
            得分 {examStats.score} 分
          </h1>
          <p className="mt-2 text-sm text-slate-600">
            共 {examStats.total} 題 · 答對 {examStats.correct} 題 · 答錯 {examStats.wrong} 題
            {examStats.unanswered > 0 ? ` · 未作答 ${examStats.unanswered} 題` : ''}
          </p>
          <div className="mt-6 flex flex-wrap justify-center gap-3">
            <button
              type="button"
              onClick={() => {
                setInstantCompleted(false);
                setCurrentIndex(0);
              }}
              className="rounded-xl border border-slate-300 bg-white px-4 py-2.5 text-sm font-semibold text-slate-700 hover:bg-slate-50"
            >
              回顧本次題目與詳解
            </button>
            <Link
              to="/review"
              className="rounded-xl border border-amber-300 bg-amber-50 px-4 py-2.5 text-sm font-semibold text-amber-900 hover:bg-amber-100"
            >
              前往錯題本與最愛講義
            </Link>
            <Link
              to="/"
              className="rounded-xl bg-indigo-600 px-5 py-2.5 text-sm font-semibold text-white hover:bg-indigo-700"
            >
              返回練習設定大廳
            </Link>
          </div>
        </div>
      </main>
    );
  }

  // Exam mode full results screen after submission
  if (examSubmitted && session.feedbackMode === 'exam') {
    const remainingResultsCount = Math.max(0, displayedResults.length - visibleResults.length);

    return (
      <main className="mx-auto max-w-4xl space-y-6 px-4 py-6 sm:px-6">
        <section className="rounded-2xl border border-slate-200 bg-white p-6 shadow-sm">
          <div className="flex flex-wrap items-center justify-between gap-4">
            <div>
              <p className="text-xs font-semibold text-indigo-600">
                {session.title} · 模擬測驗成績單
              </p>
              <h1 className="mt-1 text-2xl font-extrabold text-slate-900">
                總分 {examStats.score} 分（{examStats.correct} / {examStats.total} 題）
              </h1>
              <p className="mt-1 text-sm text-slate-600">
                答對 {examStats.correct} 題 · 答錯 {examStats.wrong} 題 · 未作答{' '}
                {examStats.unanswered} 題
              </p>
            </div>

            <div className="flex flex-wrap gap-2">
              <button
                type="button"
                onClick={() => setResultFilter('all')}
                className={`rounded-lg border px-3 py-1.5 text-xs font-semibold ${
                  resultFilter === 'all'
                    ? 'border-indigo-600 bg-indigo-600 text-white'
                    : 'border-slate-300 bg-white text-slate-700'
                }`}
              >
                全部題目（{session.questions.length}）
              </button>
              <button
                type="button"
                onClick={() => setResultFilter('wrong')}
                className={`rounded-lg border px-3 py-1.5 text-xs font-semibold ${
                  resultFilter === 'wrong'
                    ? 'border-rose-600 bg-rose-600 text-white'
                    : 'border-slate-300 bg-white text-slate-700'
                }`}
              >
                僅看錯題 / 未作答（{examStats.wrong + examStats.unanswered}）
              </button>
              <Link
                to="/"
                className="rounded-lg bg-slate-900 px-3.5 py-1.5 text-xs font-semibold text-white hover:bg-slate-800"
              >
                返回練習大廳
              </Link>
            </div>
          </div>
        </section>

        <section className="space-y-4">
          {visibleResults.map(({ question: q, origIndex }) => {
            const picked = selections[q.id] ?? [];
            const correct = picked.length > 0 && isAnswerCorrect(q, picked);
            const rec = getQuestionRecord(records, q.id);
            const isFav = rec?.isFavorite ?? false;
            const decision = masteryDecisions[q.id];

            return (
              <article
                key={q.id}
                className="rounded-2xl border border-slate-200 bg-white p-5 shadow-sm sm:p-6"
              >
                <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
                  <div className="flex flex-wrap items-center gap-2 text-xs font-semibold">
                    <span className="rounded-full bg-slate-100 px-2.5 py-1 text-slate-700">
                      第 {origIndex + 1} 題
                    </span>
                    <span
                      className={`rounded-full px-2.5 py-1 ${
                        correct
                          ? 'bg-emerald-100 text-emerald-800'
                          : 'bg-rose-100 text-rose-800'
                      }`}
                    >
                      {picked.length === 0 ? '未作答' : correct ? '答對' : '答錯'}
                    </span>
                    <span className="rounded-full bg-indigo-50 px-2.5 py-1 text-indigo-700">
                      {q.type === 'multiple' ? '多選題' : '單選題'}
                    </span>
                    <span className="rounded-full bg-amber-50 px-2.5 py-1 text-amber-800">
                      {SOURCE_TYPE_LABEL[q.sourceType]} · {q.sourceLabel}
                    </span>
                  </div>

                  <button
                    type="button"
                    onClick={() => onToggleFavorite(q.id)}
                    className={`rounded-lg border px-3 py-1.5 text-xs font-semibold ${
                      isFav
                        ? 'border-rose-300 bg-rose-50 text-rose-700'
                        : 'border-slate-300 bg-white text-slate-700 hover:bg-slate-50'
                    }`}
                  >
                    {isFav ? '♥ 已加入最愛' : '♡ 加入最愛'}
                  </button>
                </div>

                <SafeMarkdown content={q.question} className="mb-4 text-base font-semibold text-slate-900" />

                <ul className="mb-4 space-y-2">
                  {q.options.map((opt) => {
                    const isAns = q.answer.includes(opt.key);
                    const isPicked = picked.includes(opt.key);
                    let style = 'border-slate-200 bg-slate-50/70 text-slate-700';
                    let badge = '';

                    if (isPicked && isAns) {
                      style = 'border-emerald-400 bg-emerald-50 text-emerald-950 font-medium';
                      badge = '正確（您的選擇）';
                    } else if (!isPicked && isAns) {
                      style = 'border-emerald-400 border-dashed bg-emerald-50/50 text-emerald-900 font-medium';
                      badge = '正確答案';
                    } else if (isPicked && !isAns) {
                      style = 'border-rose-300 bg-rose-50 text-rose-900';
                      badge = '誤選';
                    }

                    return (
                      <li
                        key={opt.key}
                        className={`flex flex-wrap items-start justify-between gap-2 rounded-xl border px-3.5 py-2.5 text-sm ${style}`}
                      >
                        <div className="flex items-start gap-2">
                          <span className="font-bold">{opt.key}.</span>
                          <SafeMarkdown content={opt.text} />
                        </div>
                        {badge && <span className="text-xs font-bold">{badge}</span>}
                      </li>
                    );
                  })}
                </ul>

                {session.mode === 'wrong_review' && correct && (
                  <div className="mb-4 flex flex-wrap items-center justify-between gap-2 rounded-xl border border-emerald-200 bg-emerald-50 p-3 text-xs">
                    <span className="font-semibold text-emerald-900">
                      您在錯題本重練答對此題！是否要將它移出待複習錯題？
                    </span>
                    <div className="flex flex-wrap gap-2">
                      <button
                        type="button"
                        onClick={() => {
                          onSetNeedsReview(q.id, false);
                          setMasteryDecisions((p) => ({ ...p, [q.id]: 'mastered' }));
                        }}
                        className={`rounded-lg px-3 py-1.5 font-semibold ${
                          decision === 'mastered'
                            ? 'bg-emerald-700 text-white'
                            : 'bg-emerald-600 text-white hover:bg-emerald-700'
                        }`}
                      >
                        {decision === 'mastered'
                          ? '✓ 已移出待複習錯題'
                          : '標記為已掌握（移出待複習錯題）'}
                      </button>
                      <button
                        type="button"
                        onClick={() => {
                          onSetNeedsReview(q.id, true);
                          setMasteryDecisions((p) => ({ ...p, [q.id]: 'keep' }));
                        }}
                        className="rounded-lg border border-emerald-300 bg-white px-3 py-1.5 font-semibold text-emerald-900 hover:bg-emerald-100"
                      >
                        {decision === 'keep' ? '✓ 已保留於錯題本' : '保留在錯題本繼續複習'}
                      </button>
                    </div>
                  </div>
                )}

                <div className="rounded-xl border border-slate-200 bg-slate-50 p-4 text-sm text-slate-800">
                  <p className="mb-1.5 text-xs font-bold text-slate-600">
                    正確答案：{q.answer.join('、')} · 您的作答：
                    {picked.length > 0 ? picked.join('、') : '未作答'}
                  </p>
                  {q.explanation.trim() ? (
                    <SafeMarkdown content={q.explanation} className="text-slate-700" />
                  ) : (
                    <p className="text-xs italic text-slate-500">
                      本題暫無詳解，可於下方個人筆記補充
                    </p>
                  )}
                </div>

                <NoteEditor
                  questionId={q.id}
                  note={rec?.personalNote ?? ''}
                  storageError={storageError}
                  onSaveNote={onSaveNote}
                />
              </article>
            );
          })}
        </section>

        {remainingResultsCount > 0 && (
          <div className="flex flex-col items-center justify-between gap-3 rounded-2xl border border-slate-200 bg-white p-4 shadow-sm sm:flex-row sm:px-6">
            <p className="text-xs font-medium text-slate-600">
              目前已載入 <strong className="text-slate-900">{visibleResults.length}</strong> /{' '}
              {displayedResults.length} 題（尚有 {remainingResultsCount} 題）
            </p>
            <div className="flex w-full flex-wrap justify-center gap-2 sm:w-auto">
              <button
                type="button"
                onClick={() => setResultVisibleCount((prev) => prev + EXAM_RESULTS_PAGE_SIZE)}
                className="min-h-[42px] flex-1 rounded-xl bg-indigo-600 px-5 py-2 text-xs font-bold text-white hover:bg-indigo-700 sm:flex-initial"
              >
                載入更多（+{Math.min(EXAM_RESULTS_PAGE_SIZE, remainingResultsCount)} 題）
              </button>
              {remainingResultsCount > EXAM_RESULTS_PAGE_SIZE && remainingResultsCount <= 150 && (
                <button
                  type="button"
                  onClick={() => setResultVisibleCount(displayedResults.length)}
                  className="min-h-[42px] rounded-xl border border-slate-300 bg-white px-4 py-2 text-xs font-semibold text-slate-700 hover:bg-slate-50"
                >
                  一次展開全部
                </button>
              )}
            </div>
          </div>
        )}
      </main>
    );
  }

  // Active question card (instant mode OR in-progress exam mode)
  const selected = selections[currentQuestion.id] ?? [];
  const showInstantFeedback =
    session.feedbackMode === 'instant' && Boolean(submittedInstant[currentQuestion.id]);
  const instantIsCorrect =
    showInstantFeedback && isAnswerCorrect(currentQuestion, selected);
  const rec = getQuestionRecord(records, currentQuestion.id);
  const isFav = rec?.isFavorite ?? false;
  const progressPct = Math.round(((currentIndex + 1) / questions.length) * 100);
  const masteryDecision = masteryDecisions[currentQuestion.id];

  return (
    <main className="mx-auto max-w-4xl space-y-5 px-4 py-6 sm:px-6">
      {/* 進度列與返回 */}
      <section className="rounded-2xl border border-slate-200 bg-white p-4 shadow-sm">
        <div className="flex flex-wrap items-center justify-between gap-2 text-xs font-semibold text-slate-600">
          <span>
            {session.title} · 第 {currentIndex + 1} / {questions.length} 題
          </span>
          <div className="flex items-center gap-3">
            {session.feedbackMode === 'exam' && (
              <span>
                已作答 {answeredTotal} / {questions.length} 題
              </span>
            )}
            <Link to="/" className="text-indigo-600 hover:underline">
              結束並返回大廳
            </Link>
          </div>
        </div>
        <div className="mt-2.5 h-2 w-full overflow-hidden rounded-full bg-slate-100">
          <div
            className="h-full rounded-full bg-indigo-600 transition-all"
            style={{ width: `${progressPct}%` }}
          />
        </div>

        {session.feedbackMode === 'exam' && (
          <div className="mt-3 flex max-h-28 flex-wrap gap-1.5 overflow-y-auto pr-1">
            {questions.map((q, idx) => {
              const hasAns = (selections[q.id] ?? []).length > 0;
              const isCurrent = idx === currentIndex;
              return (
                <button
                  key={q.id}
                  type="button"
                  onClick={() => setCurrentIndex(idx)}
                  className={`h-8 min-w-8 rounded-md px-2 text-xs font-bold transition ${
                    isCurrent
                      ? 'bg-indigo-600 text-white'
                      : hasAns
                        ? 'bg-emerald-100 text-emerald-800'
                        : 'bg-slate-100 text-slate-600 hover:bg-slate-200'
                  }`}
                >
                  {idx + 1}
                </button>
              );
            })}
          </div>
        )}
      </section>

      {/* 題目卡片 */}
      <article className="rounded-2xl border border-slate-200 bg-white p-5 shadow-sm sm:p-7">
        <div className="mb-4 flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-2 text-xs font-semibold">
            <span className="rounded-full bg-indigo-50 px-2.5 py-1 text-indigo-700">
              {currentQuestion.type === 'multiple' ? '多選題' : '單選題'}
            </span>
            <span className="rounded-full bg-emerald-50 px-2.5 py-1 text-emerald-700">
              {SOURCE_TYPE_LABEL[currentQuestion.sourceType]} · {currentQuestion.sourceLabel}
            </span>
            {currentQuestion.tags.map((tag) => (
              <span
                key={tag}
                className="rounded-full bg-amber-50 px-2.5 py-1 text-amber-800"
              >
                {tag}
              </span>
            ))}
          </div>

          <button
            type="button"
            onClick={() => onToggleFavorite(currentQuestion.id)}
            className={`min-h-[38px] rounded-lg border px-3 py-1.5 text-xs font-semibold transition ${
              isFav
                ? 'border-rose-300 bg-rose-50 text-rose-700'
                : 'border-slate-300 bg-white text-slate-700 hover:bg-slate-50'
            }`}
          >
            {isFav ? '♥ 已加入最愛' : '♡ 加入最愛'}
          </button>
        </div>

        <SafeMarkdown
          content={currentQuestion.question}
          className="mb-5 select-text text-[15px] font-semibold leading-relaxed text-slate-900 sm:text-lg"
        />

        {/* 選項列表 */}
        <div className="space-y-2.5">
          {currentQuestion.options.map((opt) => {
            const isPicked = selected.includes(opt.key);
            const isAns = currentQuestion.answer.includes(opt.key);

            let cardStyle =
              'border-slate-200 bg-white text-slate-800 hover:border-indigo-300 hover:bg-slate-50';
            let statusTag = '';

            if (showInstantFeedback) {
              if (isPicked && isAns) {
                cardStyle = 'border-emerald-500 bg-emerald-50 text-emerald-950';
                statusTag = '✓ 正確';
              } else if (!isPicked && isAns) {
                cardStyle = 'border-emerald-400 border-dashed bg-emerald-50/60 text-emerald-900';
                statusTag = '正確答案';
              } else if (isPicked && !isAns) {
                cardStyle = 'border-rose-400 bg-rose-50 text-rose-900';
                statusTag = '✕ 誤選';
              } else {
                cardStyle = 'border-slate-200 bg-slate-50/50 text-slate-500';
              }
            } else if (isPicked) {
              cardStyle =
                'border-indigo-600 bg-indigo-50/80 text-indigo-950 ring-2 ring-indigo-600/15';
            }

            return (
              <button
                key={opt.key}
                type="button"
                disabled={showInstantFeedback}
                onClick={() => handleToggleOption(currentQuestion, opt.key)}
                className={`flex min-h-[52px] w-full items-start justify-between gap-3 rounded-xl border px-4 py-3.5 text-left text-sm leading-relaxed transition ${cardStyle}`}
              >
                <div className="flex items-start gap-3">
                  <span
                    className={`mt-0.5 flex h-6 w-6 shrink-0 items-center justify-center rounded-md border text-xs font-bold ${
                      isPicked
                        ? 'border-indigo-600 bg-indigo-600 text-white'
                        : 'border-slate-300 bg-white text-slate-700'
                    }`}
                  >
                    {opt.key}
                  </span>
                  <SafeMarkdown content={opt.text} className="pt-0.5" />
                </div>
                {statusTag && (
                  <span className="shrink-0 pt-0.5 text-xs font-bold">{statusTag}</span>
                )}
              </button>
            );
          })}
        </div>

        {/* 即時詳解區 */}
        {showInstantFeedback && (
          <div className="mt-5 space-y-3">
            <div
              className={`rounded-xl border p-4 ${
                instantIsCorrect
                  ? 'border-emerald-200 bg-emerald-50/70'
                  : 'border-rose-200 bg-rose-50/70'
              }`}
            >
              <p
                className={`text-sm font-bold ${
                  instantIsCorrect ? 'text-emerald-900' : 'text-rose-900'
                }`}
              >
                {instantIsCorrect
                  ? '答對了！'
                  : `答錯了 — 正確答案為：${currentQuestion.answer.join('、')}`}
              </p>

              <div className="mt-2 border-t border-slate-200/70 pt-2 text-sm text-slate-800">
                {currentQuestion.explanation.trim() ? (
                  <SafeMarkdown content={currentQuestion.explanation} />
                ) : (
                  <p className="text-xs italic text-slate-600">
                    本題暫無詳解，可於下方個人筆記補充
                  </p>
                )}
              </div>
            </div>

            {session.mode === 'wrong_review' && instantIsCorrect && (
              <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-emerald-200 bg-emerald-50 p-3.5 text-xs">
                <span className="font-semibold text-emerald-900">
                  錯題本重練答對！請問是否已掌握本題？
                </span>
                <div className="flex flex-wrap gap-2">
                  <button
                    type="button"
                    onClick={() => {
                      onSetNeedsReview(currentQuestion.id, false);
                      setMasteryDecisions((p) => ({
                        ...p,
                        [currentQuestion.id]: 'mastered',
                      }));
                    }}
                    className={`rounded-lg px-3 py-1.5 font-semibold text-white ${
                      masteryDecision === 'mastered'
                        ? 'bg-emerald-700'
                        : 'bg-emerald-600 hover:bg-emerald-700'
                    }`}
                  >
                    {masteryDecision === 'mastered'
                      ? '✓ 已移出待複習錯題'
                      : '標記為已掌握（移出待複習錯題）'}
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      onSetNeedsReview(currentQuestion.id, true);
                      setMasteryDecisions((p) => ({
                        ...p,
                        [currentQuestion.id]: 'keep',
                      }));
                    }}
                    className="rounded-lg border border-emerald-300 bg-white px-3 py-1.5 font-semibold text-emerald-900 hover:bg-emerald-100"
                  >
                    {masteryDecision === 'keep'
                      ? '✓ 已保留於錯題本'
                      : '保留在錯題本繼續複習'}
                  </button>
                </div>
              </div>
            )}
          </div>
        )}

        {/* 個人筆記（即時儲存） */}
        <NoteEditor
          questionId={currentQuestion.id}
          note={rec?.personalNote ?? ''}
          storageError={storageError}
          onSaveNote={onSaveNote}
        />

        {/* 操作按鈕列 */}
        <div className="mt-6 flex flex-wrap items-center justify-between gap-3 border-t border-slate-100 pt-4">
          <button
            type="button"
            disabled={currentIndex === 0}
            onClick={handlePrev}
            className="min-h-[44px] rounded-xl border border-slate-300 bg-white px-4 py-2.5 text-sm font-semibold text-slate-700 hover:bg-slate-50 disabled:cursor-not-allowed disabled:opacity-40"
          >
            上一題
          </button>

          <div className="flex flex-1 flex-wrap items-center justify-end gap-2.5 sm:flex-initial">
            {session.feedbackMode === 'instant' ? (
              !showInstantFeedback ? (
                <button
                  type="button"
                  disabled={selected.length === 0}
                  onClick={handleSubmitInstant}
                  className="min-h-[44px] flex-1 rounded-xl bg-indigo-600 px-5 py-2.5 text-sm font-bold text-white hover:bg-indigo-700 disabled:cursor-not-allowed disabled:bg-slate-300 sm:flex-initial"
                >
                  確認答案
                </button>
              ) : (
                <button
                  type="button"
                  onClick={handleNext}
                  className="min-h-[44px] flex-1 rounded-xl bg-indigo-600 px-5 py-2.5 text-sm font-bold text-white hover:bg-indigo-700 sm:flex-initial"
                >
                  {currentIndex < questions.length - 1 ? '下一題' : '查看本次練習總結'}
                </button>
              )
            ) : (
              <>
                {currentIndex < questions.length - 1 && (
                  <button
                    type="button"
                    onClick={handleNext}
                    className="min-h-[44px] flex-1 rounded-xl border border-indigo-200 bg-indigo-50 px-4 py-2.5 text-sm font-semibold text-indigo-700 hover:bg-indigo-100 sm:flex-initial"
                  >
                    下一題
                  </button>
                )}
                <button
                  type="button"
                  onClick={handleSubmitExam}
                  className="min-h-[44px] flex-1 rounded-xl bg-emerald-600 px-5 py-2.5 text-sm font-bold text-white hover:bg-emerald-700 sm:flex-initial"
                >
                  交卷並計分（已答 {answeredTotal}/{questions.length}）
                </button>
              </>
            )}
          </div>
        </div>

        <p className="mt-4 hidden text-center text-[11px] text-slate-400 sm:block">
          鍵盤快捷鍵：1–4 或 A–D 選取選項 · Enter 確認／下一題 · ← / → 切換題目 · F / S 收藏最愛
        </p>
      </article>
    </main>
  );
}
