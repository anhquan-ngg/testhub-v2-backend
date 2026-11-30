import { UserRole } from '@prisma/client';
import { PrismaService } from '@/prisma/prisma.service';
import { ExamAnalyticsService } from './exam-analytics.service';

const item = (score: number | null) => ({
  question_id: 'question',
  answer: 'answer',
  score,
  is_correct: score === 1,
});

function fixture(submissions: object[]) {
  const prisma = {
    exam: {
      findFirst: jest
        .fn()
        .mockResolvedValue({ id: 'exam', title: 'Exam', lecturer_id: 'owner' }),
    },
    submission: { findMany: jest.fn().mockResolvedValue(submissions) },
    examQuestions: {
      findMany: jest.fn().mockResolvedValue([{ question_id: 'question' }]),
    },
    question: {
      findMany: jest.fn().mockResolvedValue([
        {
          id: 'question',
          question_text: 'Question',
          question_type: 'SINGLE_CHOICE',
          question_format: 'KNOWLEDGE',
          chapter: null,
        },
      ]),
    },
  };
  return new ExamAnalyticsService(prisma as unknown as PrismaService);
}

describe('ExamAnalyticsService graded samples', () => {
  it('excludes pending totals and ungraded items without excluding real zero scores', async () => {
    const service = fixture([
      { id: 'pending', total_score: null, questions: [item(1)] },
      { id: 'zero', total_score: 0, questions: [item(0)] },
      { id: 'scored', total_score: 10, questions: [item(1)] },
      { id: 'missing-item', total_score: 5, questions: [item(null)] },
    ]);
    const result = await service.getExamAnalytics('exam', {
      id: 'owner',
      role: UserRole.LECTURER,
    });
    expect(result.summary.mean).toBe(5);
    expect(result.questions[0]).toMatchObject({
      attempts: 2,
      correctCount: 1,
      averageScore: 0.5,
      difficultyIndex: 0.5,
    });
  });

  it('returns empty statistics while every completed submission is awaiting a grade', async () => {
    const service = fixture([
      { id: 'pending', total_score: null, questions: [item(null)] },
    ]);
    const result = await service.getExamAnalytics('exam', {
      id: 'owner',
      role: UserRole.LECTURER,
    });
    expect(result.summary.mean).toBeNull();
    expect(result.questions[0]).toMatchObject({
      attempts: 0,
      averageScore: null,
      difficultyIndex: null,
    });
  });
});
