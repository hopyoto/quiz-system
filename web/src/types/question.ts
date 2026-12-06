export type QuestionType = 'single' | 'multiple';

export type SourceType = 'ai_generated' | 'past_exam';

export interface QuestionOption {
  key: string;
  text: string;
}

export interface Question {
  id: string;
  question: string;
  type: QuestionType;
  options: QuestionOption[];
  answer: string[];
  explanation: string;
  tags: string[];
  sourceType: SourceType;
  sourceLabel: string;
  createdAt: string;
}

export interface QuestionBank {
  schemaVersion: string;
  updatedAt: string;
  questions: Question[];
  loadWarnings?: string[];
}
