import type { Question } from '../types/question';
import type {
  CountOption,
  PracticeMode,
  QuestionUserRecord,
  SourceFilter,
} from '../types/records';
import { getQuestionRecord } from './storage';

export interface FilterCriteria {
  mode: PracticeMode;
  sourceFilter: SourceFilter;
  selectedTags: string[];
}

export interface BuildQuizOptions {
  mode: PracticeMode;
  preferUnanswered: boolean;
  count: CountOption;
}

export interface TagCountItem {
  tag: string;
  count: number;
}

export interface DashboardStats {
  total: number;
  aiCount: number;
  pastExamCount: number;
  answeredCount: number;
  needsReviewCount: number;
  historicalWrongCount: number;
  favoriteCount: number;
  tagCounts: TagCountItem[];
}

export function shuffleArray<T>(items: readonly T[]): T[] {
  const copy = [...items];
  for (let i = copy.length - 1; i > 0; i -= 1) {
    const j = Math.floor(Math.random() * (i + 1));
    [copy[i], copy[j]] = [copy[j], copy[i]];
  }
  return copy;
}

export function filterQuestions(
  questions: Question[],
  records: Record<string, QuestionUserRecord>,
  criteria: FilterCriteria
): Question[] {
  const tagSet =
    criteria.selectedTags.length > 0 ? new Set(criteria.selectedTags) : null;

  return questions.filter((q) => {
    const rec = getQuestionRecord(records, q.id);
    if (criteria.mode === 'wrong_review' && !rec?.needsReview) {
      return false;
    }
    if (criteria.mode === 'favorites' && !rec?.isFavorite) {
      return false;
    }
    if (criteria.sourceFilter !== 'all' && q.sourceType !== criteria.sourceFilter) {
      return false;
    }
    if (tagSet) {
      const hasMatch = q.tags.some((t) => tagSet.has(t));
      if (!hasMatch) return false;
    }
    return true;
  });
}

export function buildQuizQuestionList(
  filteredQuestions: Question[],
  records: Record<string, QuestionUserRecord>,
  options: BuildQuizOptions
): Question[] {
  let ordered: Question[];

  if (options.mode === 'mixed' && options.preferUnanswered) {
    const unanswered: Question[] = [];
    const answered: Question[] = [];

    for (const q of filteredQuestions) {
      const rec = getQuestionRecord(records, q.id);
      const totalAttempts = (rec?.correctCount ?? 0) + (rec?.wrongCount ?? 0);
      if (totalAttempts === 0) {
        unanswered.push(q);
      } else {
        answered.push(q);
      }
    }

    ordered = [...shuffleArray(unanswered), ...shuffleArray(answered)];
  } else {
    ordered = shuffleArray(filteredQuestions);
  }

  if (options.count === 'all') {
    return ordered;
  }
  return ordered.slice(0, options.count);
}

export function isAnswerCorrect(question: Question, selectedKeys: string[]): boolean {
  const expected = Array.from(new Set(question.answer.map((k) => k.trim()))).sort();
  const actual = Array.from(new Set(selectedKeys.map((k) => k.trim()))).sort();
  if (expected.length !== actual.length) return false;
  return expected.every((val, idx) => val === actual[idx]);
}

export function computeDashboardStats(
  questions: Question[],
  records: Record<string, QuestionUserRecord>
): DashboardStats {
  let aiCount = 0;
  let pastExamCount = 0;
  let answeredCount = 0;
  let needsReviewCount = 0;
  let historicalWrongCount = 0;
  let favoriteCount = 0;
  const tagMap = new Map<string, number>();

  for (const q of questions) {
    if (q.sourceType === 'ai_generated') aiCount += 1;
    else if (q.sourceType === 'past_exam') pastExamCount += 1;

    const rec = getQuestionRecord(records, q.id);
    if (rec) {
      if (rec.correctCount + rec.wrongCount > 0) answeredCount += 1;
      if (rec.needsReview) needsReviewCount += 1;
      if (rec.wrongCount > 0) historicalWrongCount += 1;
      if (rec.isFavorite) favoriteCount += 1;
    }

    for (const tag of q.tags) {
      tagMap.set(tag, (tagMap.get(tag) ?? 0) + 1);
    }
  }

  const tagCounts: TagCountItem[] = Array.from(tagMap.entries())
    .map(([tag, count]) => ({ tag, count }))
    .sort((a, b) => a.tag.localeCompare(b.tag, 'zh-Hant'));

  return {
    total: questions.length,
    aiCount,
    pastExamCount,
    answeredCount,
    needsReviewCount,
    historicalWrongCount,
    favoriteCount,
    tagCounts,
  };
}
