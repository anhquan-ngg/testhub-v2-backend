import { NotFoundException } from '@nestjs/common';
import { Prisma, SubmissionStatus, UserRole } from '@prisma/client';
import { PrismaService } from '@/prisma/prisma.service';
import { ExamMonitorAggregator } from '@/exam-runtime/exam-monitor-aggregator.service';
import { ExamRuntimeService } from '@/exam-runtime/exam-runtime.service';
import { SubmissionRepository } from './submission.repository';
import { SubmissionService } from './submission.service';

const submissionId = '22222222-2222-4222-8222-222222222222';
const authorizedExamId = '11111111-1111-4111-8111-111111111111';

describe('SubmissionService result visibility', () => {
  it('only releases detailed student results for their own completed practice attempts', async () => {
    const questions = [{ question: { correct_answer: 'practice-answer-key' } }];
    const attempt = {
      student_id: 'student',
      exam: { lecturer_id: 'owner', practice: true },
      status: SubmissionStatus.IN_PROGRESS as SubmissionStatus,
      questions,
    };
    const repo = { findById: jest.fn().mockResolvedValue(attempt) };
    const service = new SubmissionService(
      {} as PrismaService,
      repo as unknown as SubmissionRepository,
      {} as ExamRuntimeService,
      {} as ExamMonitorAggregator,
    );
    const student = { id: 'student', role: UserRole.STUDENT };

    expect(
      (await service.findForViewer(submissionId, student)).questions,
    ).toEqual([]);
    await expect(
      service.findForViewer(submissionId, { ...student, id: 'other' }),
    ).rejects.toBeInstanceOf(NotFoundException);
    expect(
      (
        await service.findForViewer(submissionId, {
          id: 'owner',
          role: UserRole.LECTURER,
        })
      ).questions,
    ).toEqual(questions);
    attempt.status = SubmissionStatus.COMPLETED;
    expect(
      (await service.findForViewer(submissionId, student)).questions,
    ).toEqual(questions);
    attempt.exam.practice = false;
    expect(
      (await service.findForViewer(submissionId, student)).questions,
    ).toEqual([]);
  });
});

describe('SubmissionService internal selection metadata', () => {
  const metadata = { v: 1, seed: 'internal-seed', moves: [] };
  const questions = [{ question: { correct_answer: 'practice-answer-key' } }];

  function createService(status: SubmissionStatus) {
    const attempt = {
      student_id: 'student',
      exam: { lecturer_id: 'owner', practice: true },
      status,
      questions,
      selection_metadata: metadata,
    };
    const repo = { findById: jest.fn().mockResolvedValue(attempt) };
    return new SubmissionService(
      {} as PrismaService,
      repo as unknown as SubmissionRepository,
      {} as ExamRuntimeService,
      {} as ExamMonitorAggregator,
    );
  }

  it.each([SubmissionStatus.IN_PROGRESS, SubmissionStatus.COMPLETED])(
    'hides allocation data from students (%s) and keeps it for staff',
    async (status) => {
      const service = createService(status);
      const student = await service.findForViewer(submissionId, {
        id: 'student',
        role: UserRole.STUDENT,
      });
      expect(student).not.toHaveProperty('selection_metadata');
      expect(student.questions).toEqual(
        status === SubmissionStatus.COMPLETED ? questions : [],
      );

      for (const staff of [
        { id: 'owner', role: UserRole.LECTURER },
        { id: 'admin', role: UserRole.ADMIN },
      ]) {
        const full = await service.findForViewer(submissionId, staff);
        expect(full).toMatchObject({ selection_metadata: metadata });
        expect(full.questions).toEqual(questions);
      }
    },
  );
});

describe('SubmissionService exam ownership fencing', () => {
  function createService() {
    const findFirst = jest.fn().mockResolvedValue(null);
    const tx = {
      $queryRaw: jest.fn().mockResolvedValue([]),
      submission: { findFirst },
    } as unknown as Prisma.TransactionClient;
    const prisma = {
      inTransaction: jest.fn(
        (action: (client: Prisma.TransactionClient) => Promise<unknown>) =>
          action(tx),
      ),
    } as unknown as PrismaService;
    const update = jest.fn();
    const softDelete = jest.fn();
    const repository = {
      update,
      softDelete,
    } as unknown as SubmissionRepository;
    const service = new SubmissionService(
      prisma,
      repository,
      {} as ExamRuntimeService,
      {} as ExamMonitorAggregator,
    );
    return { service, findFirst, update, softDelete };
  }

  it('does not update a submission after it moves from the authorized exam', async () => {
    const { service, findFirst, update } = createService();

    await expect(
      service.update(submissionId, {}, authorizedExamId),
    ).rejects.toBeInstanceOf(NotFoundException);

    expect(findFirst).toHaveBeenCalledWith({
      where: {
        id: submissionId,
        exam_id: authorizedExamId,
        is_deleted: false,
      },
    });
    expect(update).not.toHaveBeenCalled();
  });

  it('does not delete a submission after it moves from the authorized exam', async () => {
    const { service, findFirst, softDelete } = createService();

    await expect(
      service.remove(submissionId, authorizedExamId),
    ).rejects.toBeInstanceOf(NotFoundException);

    expect(findFirst).toHaveBeenCalledWith({
      where: {
        id: submissionId,
        exam_id: authorizedExamId,
        is_deleted: false,
      },
      select: { id: true },
    });
    expect(softDelete).not.toHaveBeenCalled();
  });
});
