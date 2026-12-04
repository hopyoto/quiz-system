import type { Question } from './question';

export interface QuestionUserRecord {
  wrongCount: number;
  correctCount: number;
  needsReview: boolean;
  isFavorite: boolean;
  personalNote: string;
  lastAnsweredAt: string | null;
}

export interface UserRecordsStore {
  version: 1;
  updatedAt: string;
  records: Record<string, QuestionUserRecord>;
}

export type SourceFilter = 'all' | 'ai_generated' | 'past_exam';

export type PracticeMode = 'mixed' | 'wrong_review' | 'favorites';

export type FeedbackMode = 'instant' | 'exam';

export type CountOption = 10 | 20 | 50 | 'all';

export interface QuizSession {
  id: string;
  mode: PracticeMode;
  feedbackMode: FeedbackMode;
  questions: Question[];
  startedAt: string;
  title: string;
}
