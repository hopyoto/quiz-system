import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Navigate, Route, Routes, useNavigate } from 'react-router-dom';
import Header from './components/Header';
import SettingsModal from './components/SettingsModal';
import LobbyPage from './pages/LobbyPage';
import QuizPage from './pages/QuizPage';
import ReviewPage from './pages/ReviewPage';
import type { Question, QuestionBank } from './types/question';
import type {
  FeedbackMode,
  PracticeMode,
  QuizSession,
  UserRecordsStore,
} from './types/records';
import { loadQuestionBank } from './utils/questionLoader';
import {
  batchUpdateQuestionRecords,
  clearUserRecordsWithStatus,
  getLastStorageWriteError,
  getQuestionRecord,
  loadUserRecords,
  mergeUserRecordsWithStatus,
  saveUserRecordsWithStatus,
  STORAGE_KEY,
  subscribeStorageWriteStatus,
  updateQuestionRecord,
} from './utils/storage';

export default function App() {
  const navigate = useNavigate();
  const [bank, setBank] = useState<QuestionBank | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [userStore, setUserStore] = useState<UserRecordsStore>(() => loadUserRecords());
  const userStoreRef = useRef<UserRecordsStore>(userStore);
  userStoreRef.current = userStore;
  const [headerStatsVersion, setHeaderStatsVersion] = useState(0);
  const [storageError, setStorageError] = useState<string | null>(() => getLastStorageWriteError());
  const [activeSession, setActiveSession] = useState<QuizSession | null>(null);
  const [settingsOpen, setSettingsOpen] = useState(false);

  useEffect(() => {
    const unsubscribe = subscribeStorageWriteStatus((err) => {
      setStorageError(err);
    });
    const onWindowStorage = (e: StorageEvent) => {
      if (e.key === STORAGE_KEY || e.key === null) {
        const synced = loadUserRecords();
        userStoreRef.current = synced;
        setUserStore(synced);
        setHeaderStatsVersion((v) => v + 1);
      }
    };
    window.addEventListener('storage', onWindowStorage);
    return () => {
      unsubscribe();
      window.removeEventListener('storage', onWindowStorage);
    };
  }, []);

  const fetchBank = useCallback(async () => {
    setLoading(true);
    setLoadError(null);
    try {
      const data = await loadQuestionBank();
      setBank(data);
    } catch (err) {
      setLoadError(err instanceof Error ? err.message : '載入題庫失敗');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    fetchBank();
  }, [fetchBank]);

  const handleRecordAnswer = useCallback((questionId: string, correct: boolean) => {
    const answeredAt = new Date().toISOString();
    const next = updateQuestionRecord(userStoreRef.current, questionId, (rec) => ({
      ...rec,
      correctCount: correct ? rec.correctCount + 1 : rec.correctCount,
      wrongCount: correct ? rec.wrongCount : rec.wrongCount + 1,
      // Answering wrong marks needsReview=true; answering right keeps current needsReview until user confirms mastery.
      needsReview: correct ? rec.needsReview : true,
      lastAnsweredAt: answeredAt,
    }));
    userStoreRef.current = next;
    setUserStore(next);
    setHeaderStatsVersion((v) => v + 1);
  }, []);

  const handleRecordAnswersBatch = useCallback(
    (results: Array<{ questionId: string; correct: boolean }>) => {
      if (results.length === 0) return;
      const answeredAt = new Date().toISOString();
      const next = batchUpdateQuestionRecords(
        userStoreRef.current,
        results.map(({ questionId, correct }) => ({
          questionId,
          updater: (rec) => ({
            ...rec,
            correctCount: correct ? rec.correctCount + 1 : rec.correctCount,
            wrongCount: correct ? rec.wrongCount : rec.wrongCount + 1,
            needsReview: correct ? rec.needsReview : true,
            lastAnsweredAt: answeredAt,
          }),
        }))
      );
      userStoreRef.current = next;
      setUserStore(next);
      setHeaderStatsVersion((v) => v + 1);
    },
    []
  );

  const handleSetNeedsReview = useCallback((questionId: string, needsReview: boolean) => {
    const next = updateQuestionRecord(userStoreRef.current, questionId, (rec) => ({
      ...rec,
      needsReview,
    }));
    userStoreRef.current = next;
    setUserStore(next);
    setHeaderStatsVersion((v) => v + 1);
  }, []);

  const handleToggleFavorite = useCallback((questionId: string) => {
    const next = updateQuestionRecord(userStoreRef.current, questionId, (rec) => ({
      ...rec,
      isFavorite: !rec.isFavorite,
    }));
    userStoreRef.current = next;
    setUserStore(next);
    setHeaderStatsVersion((v) => v + 1);
  }, []);

  const handleSaveNote = useCallback((questionId: string, nextNote: string) => {
    const next = updateQuestionRecord(userStoreRef.current, questionId, (rec) => ({
      ...rec,
      personalNote: nextNote,
    }));
    if (next === userStoreRef.current) return;
    userStoreRef.current = next;
    setUserStore(next);
  }, []);

  const handleOpenSettings = useCallback(() => {
    setSettingsOpen(true);
  }, []);

  const handleCloseSettings = useCallback(() => {
    setSettingsOpen(false);
  }, []);

  const handleStartQuiz = useCallback(
    ({
      mode,
      feedbackMode,
      selectedQuestions,
      title,
    }: {
      mode: PracticeMode;
      feedbackMode: FeedbackMode;
      selectedQuestions: Question[];
      title: string;
    }) => {
      setActiveSession({
        id: `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
        mode,
        feedbackMode,
        questions: selectedQuestions,
        startedAt: new Date().toISOString(),
        title,
      });
      navigate('/quiz');
    },
    [navigate]
  );

  const handleImportRecords = useCallback(
    (
      imported: UserRecordsStore,
      mode: 'merge' | 'overwrite'
    ): { ok: boolean; error: string | null } => {
      const result =
        mode === 'merge'
          ? mergeUserRecordsWithStatus(userStoreRef.current, imported)
          : saveUserRecordsWithStatus(imported);
      userStoreRef.current = result.store;
      setUserStore(result.store);
      setHeaderStatsVersion((v) => v + 1);
      return { ok: result.ok, error: result.error };
    },
    []
  );

  const handleClearRecords = useCallback(() => {
    const result = clearUserRecordsWithStatus();
    userStoreRef.current = result.store;
    setUserStore(result.store);
    setHeaderStatsVersion((v) => v + 1);
  }, []);

  const headerCounts = useMemo(() => {
    let needsReviewCount = 0;
    let favoriteCount = 0;
    const targetQuestions = bank?.questions ?? [];
    const currentRecords = userStoreRef.current.records;
    for (const q of targetQuestions) {
      const rec = getQuestionRecord(currentRecords, q.id);
      if (!rec) continue;
      if (rec.needsReview) needsReviewCount += 1;
      if (rec.isFavorite) favoriteCount += 1;
    }
    return { needsReviewCount, favoriteCount };
  }, [bank, headerStatsVersion]);

  const loadWarnings = bank?.loadWarnings ?? [];

  return (
    <div className="min-h-screen bg-slate-50 text-slate-900">
      <Header
        needsReviewCount={headerCounts.needsReviewCount}
        favoriteCount={headerCounts.favoriteCount}
        onOpenSettings={handleOpenSettings}
      />

      {storageError && (
        <div
          role="alert"
          className="mx-auto mt-4 max-w-5xl px-4 sm:px-6"
        >
          <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-rose-200 bg-rose-50 px-4 py-3 text-xs font-medium text-rose-800">
            <span>{storageError}</span>
            <button
              type="button"
              onClick={() => setSettingsOpen(true)}
              className="shrink-0 rounded-lg bg-rose-600 px-3 py-1.5 text-xs font-bold text-white hover:bg-rose-700"
            >
              匯出備份
            </button>
          </div>
        </div>
      )}

      {!loading && loadWarnings.length > 0 && (
        <div
          role="status"
          className="mx-auto mt-4 max-w-5xl px-4 sm:px-6"
        >
          <div className="rounded-xl border border-amber-200 bg-amber-50 px-4 py-3 text-xs text-amber-900">
            <strong>題庫格式提醒：</strong>已自動略過 {loadWarnings.length} 題異常項目（{loadWarnings.slice(0, 2).join('；')}）。
          </div>
        </div>
      )}

      {loading && (
        <main className="mx-auto max-w-3xl px-4 py-12 sm:px-6">
          <div className="rounded-2xl border border-slate-200 bg-white p-8 text-center text-sm text-slate-500 shadow-sm">
            正在從靜態題庫載入題目...
          </div>
        </main>
      )}

      {!loading && loadError && (
        <main className="mx-auto max-w-3xl px-4 py-12 sm:px-6">
          <div className="rounded-2xl border border-rose-200 bg-rose-50 p-6 text-rose-900 shadow-sm">
            <h1 className="text-base font-bold">題庫載入失敗</h1>
            <p className="mt-1.5 text-sm">{loadError}</p>
            <button
              type="button"
              onClick={fetchBank}
              className="mt-4 rounded-xl bg-rose-600 px-4 py-2 text-xs font-bold text-white hover:bg-rose-700"
            >
              重新載入
            </button>
          </div>
        </main>
      )}

      {!loading && !loadError && bank && (
        <Routes>
          <Route
            path="/"
            element={
              <LobbyPage
                questions={bank.questions}
                updatedAt={bank.updatedAt}
                records={userStore.records}
                onStartQuiz={handleStartQuiz}
              />
            }
          />
          <Route
            path="/quiz"
            element={
              <QuizPage
                session={activeSession}
                records={userStore.records}
                shortcutsDisabled={settingsOpen}
                storageError={storageError}
                onRecordAnswer={handleRecordAnswer}
                onRecordAnswersBatch={handleRecordAnswersBatch}
                onSetNeedsReview={handleSetNeedsReview}
                onToggleFavorite={handleToggleFavorite}
                onSaveNote={handleSaveNote}
              />
            }
          />
          <Route
            path="/review"
            element={
              <ReviewPage
                questions={bank.questions}
                records={userStore.records}
                storageError={storageError}
                onToggleFavorite={handleToggleFavorite}
                onSetNeedsReview={handleSetNeedsReview}
                onSaveNote={handleSaveNote}
                onStartQuiz={handleStartQuiz}
              />
            }
          />
          <Route path="*" element={<Navigate to="/" replace />} />
        </Routes>
      )}

      <SettingsModal
        open={settingsOpen}
        store={userStore}
        onClose={handleCloseSettings}
        onImport={handleImportRecords}
        onClearAll={handleClearRecords}
      />
    </div>
  );
}
