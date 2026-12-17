import {
  ExecutionContext,
  INestApplication,
  UnauthorizedException,
  ValidationPipe,
} from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { UserRole } from '@prisma/client';
import type { Server } from 'node:http';
import request from 'supertest';
import { AuthSessionService } from '../../auth/auth-session.service';
import { JwtGuard } from '../../auth/guards/jwt.guard';
import { ExamRegistrationsController } from '../../exam-registrations/exam-registrations.controller';
import { ExamRegistrationsService } from '../../exam-registrations/exam-registrations.service';
import { ExamsController } from '../../exams/exams.controller';
import { ExamsService } from '../../exams/exams.service';
import { NotificationController } from '../../notification/notification.controller';
import { NotificationGateway } from '../../notification/notification.gateway';
import { NotificationService } from '../../notification/notification.service';
import { PrismaService } from '../../prisma/prisma.service';
import { QuestionsController } from '../../questions/questions.controller';
import { QuestionsService } from '../../questions/questions.service';
import { ExamReportService } from '../../submission/exam-report.service';
import { PdfController } from '../../submission/pdf.controller';
import { PdfService } from '../../submission/pdf.service';
import { SubmissionController } from '../../submission/submission.controller';
import { SubmissionService } from '../../submission/submission.service';

const examId = '11111111-1111-4111-8111-111111111111';
const recordId = '22222222-2222-4222-8222-222222222222';
const otherExamId = '33333333-3333-4333-8333-333333333333';
const owner = { id: 'owner', role: UserRole.LECTURER };
const actors = {
  owner,
  outsider: { id: 'outsider', role: UserRole.LECTURER },
  student: { id: owner.id, role: UserRole.STUDENT },
  admin: { id: 'admin', role: UserRole.ADMIN },
};

const db = {
  exam: { findFirst: jest.fn() },
  examRegistration: { findFirst: jest.fn() },
  submission: { findFirst: jest.fn() },
};
const exams = {
  update: jest.fn().mockReturnValue({}),
  remove: jest.fn().mockReturnValue({}),
  addQuestion: jest.fn().mockReturnValue({}),
  removeQuestion: jest.fn().mockReturnValue({}),
};
const registrations = {
  update: jest.fn().mockReturnValue({}),
  remove: jest.fn().mockReturnValue({}),
  create: jest.fn().mockReturnValue({}),
};
const submissions = {
  update: jest.fn().mockReturnValue({}),
  remove: jest.fn().mockReturnValue({}),
};
const reports = {
  generateExamReportPdf: jest.fn().mockResolvedValue(Buffer.from('%PDF-test')),
};
const notifications = {
  updateExamRegistrationStatus: jest.fn().mockResolvedValue({
    student: { id: 'student' },
    exam: { id: examId, title: 'Exam' },
  }),
  createExamRegistration: jest
    .fn()
    .mockResolvedValue({ registration: {}, action: 'unchanged' }),
  findExamWithLecturer: jest.fn().mockResolvedValue({ id: examId }),
  findUserByEmail: jest.fn().mockResolvedValue({ id: 'student' }),
};

describe('Exam-scoped HTTP authorization', () => {
  let app: INestApplication;
  let api: ReturnType<typeof request>;

  beforeAll(async () => {
    const module = await Test.createTestingModule({
      controllers: [
        ExamsController,
        ExamRegistrationsController,
        SubmissionController,
        PdfController,
        QuestionsController,
        NotificationController,
      ],
      providers: [
        { provide: PrismaService, useValue: { current: db } },
        { provide: ExamsService, useValue: exams },
        { provide: QuestionsService, useValue: { findAll: () => [] } },
        { provide: ExamRegistrationsService, useValue: registrations },
        { provide: SubmissionService, useValue: submissions },
        { provide: AuthSessionService, useValue: {} },
        { provide: ExamReportService, useValue: reports },
        { provide: PdfService, useValue: {} },
        { provide: NotificationService, useValue: notifications },
        {
          provide: NotificationGateway,
          useValue: { sendToUser: jest.fn(), emitExamEvent: jest.fn() },
        },
      ],
    })
      .overrideGuard(JwtGuard)
      .useValue({
        canActivate(context: ExecutionContext) {
          const req = context.switchToHttp().getRequest<{
            user?: (typeof actors)[keyof typeof actors];
            headers: { 'x-test-actor'?: keyof typeof actors };
          }>();
          const actor = req.headers['x-test-actor'];
          if (!actor || !actors[actor]) throw new UnauthorizedException();
          req.user = actors[actor];
          return true;
        },
      })
      .compile();
    app = module.createNestApplication();
    app.useGlobalPipes(
      new ValidationPipe({ whitelist: true, transform: true }),
    );
    await app.init();
    api = request(app.getHttpServer() as Server);
  });

  afterAll(async () => {
    await app?.close();
  });

  beforeEach(() => {
    jest.clearAllMocks();
    const exam = { id: examId, lecturer_id: owner.id };
    db.exam.findFirst.mockResolvedValue(exam);
    db.examRegistration.findFirst.mockResolvedValue({ exam });
    db.submission.findFirst.mockResolvedValue({ exam });
  });

  it.each([
    ['patch', `/exams/${examId}`, {}, exams.update, 200],
    ['delete', `/exams/${examId}`, {}, exams.remove, 200],
    [
      'post',
      `/exams/${examId}/questions`,
      { question_id: recordId },
      exams.addQuestion,
      201,
    ],
    [
      'delete',
      `/exams/${examId}/questions/${recordId}`,
      {},
      exams.removeQuestion,
      200,
    ],
    [
      'patch',
      `/exam-registrations/${recordId}`,
      { status: 'APPROVED' },
      registrations.update,
      200,
    ],
    [
      'delete',
      `/exam-registrations/${recordId}`,
      {},
      registrations.remove,
      200,
    ],
    ['patch', `/submission/${recordId}`, {}, submissions.update, 200],
    ['delete', `/submission/${recordId}`, {}, submissions.remove, 200],
    [
      'get',
      `/submission/exam/${examId}/report-pdf`,
      {},
      reports.generateExamReportPdf,
      200,
    ],
    [
      'post',
      '/notification/exam/approve-registration',
      { registrationId: recordId },
      notifications.updateExamRegistrationStatus,
      201,
    ],
    [
      'post',
      '/notification/exam/add-student',
      { examId, studentEmail: 'student@example.test' },
      notifications.findExamWithLecturer,
      201,
    ],
    [
      'post',
      '/exam-registrations',
      { exam_id: examId, student_id: recordId, status: 'APPROVED' },
      registrations.create,
      201,
    ],
  ] as const)('protects %s %s', async (method, url, body, handler, success) => {
    await api[method](url).send(body).expect(401);
    for (const actor of ['student', 'outsider']) {
      await api[method](url).set('x-test-actor', actor).send(body).expect(403);
    }
    expect(handler).not.toHaveBeenCalled();
    for (const actor of ['owner', 'admin']) {
      const result = await api[method](url)
        .set('x-test-actor', actor)
        .send(body)
        .expect(success);
      if (method === 'get')
        expect(result.headers['content-type']).toBe('application/pdf');
    }
    expect(handler).toHaveBeenCalledTimes(2);
  });

  it.each([
    ['/exam-registrations', registrations.update],
    ['/submission', submissions.update],
  ] as const)(
    'validates both exams when moving a record in %s',
    async (base, update) => {
      db.exam.findFirst.mockResolvedValue({
        id: otherExamId,
        lecturer_id: 'outsider',
      });
      const url = `${base}/${recordId}`;
      await api
        .patch(url)
        .set('x-test-actor', 'owner')
        .send({ exam_id: otherExamId })
        .expect(403);
      expect(update).not.toHaveBeenCalled();
      await api
        .patch(url)
        .set('x-test-actor', 'admin')
        .send({ exam_id: otherExamId })
        .expect(200);
      expect(update).toHaveBeenCalledWith(
        recordId,
        expect.objectContaining({ exam_id: otherExamId }),
        examId,
      );
    },
  );

  it('passes the guard-verified source exam to protected mutations', async () => {
    await api
      .patch(`/exam-registrations/${recordId}`)
      .set('x-test-actor', 'owner')
      .send({ status: 'APPROVED' })
      .expect(200);
    expect(registrations.update).toHaveBeenCalledWith(
      recordId,
      { status: 'APPROVED' },
      examId,
    );

    await api
      .delete(`/exam-registrations/${recordId}`)
      .set('x-test-actor', 'owner')
      .expect(200);
    expect(registrations.remove).toHaveBeenCalledWith(recordId, examId);

    await api
      .patch(`/submission/${recordId}`)
      .set('x-test-actor', 'owner')
      .send({})
      .expect(200);
    expect(submissions.update).toHaveBeenCalledWith(recordId, {}, examId);

    await api
      .delete(`/submission/${recordId}`)
      .set('x-test-actor', 'owner')
      .expect(200);
    expect(submissions.remove).toHaveBeenCalledWith(recordId, examId);

    await api
      .post('/notification/exam/approve-registration')
      .set('x-test-actor', 'owner')
      .send({ registrationId: recordId })
      .expect(201);
    expect(notifications.updateExamRegistrationStatus).toHaveBeenCalledWith(
      recordId,
      'APPROVED',
      examId,
    );
  });

  it('returns 404 when the submission or its exam is unavailable', async () => {
    db.submission.findFirst.mockResolvedValue(null);
    await api
      .delete(`/submission/${recordId}`)
      .set('x-test-actor', 'admin')
      .expect(404);
    expect(db.submission.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: recordId, is_deleted: false, exam: { is_deleted: false } },
      }),
    );
    expect(submissions.remove).not.toHaveBeenCalled();
  });

  it('rejects malformed IDs before asking Prisma', async () => {
    await api
      .patch('/exams/not-a-uuid')
      .set('x-test-actor', 'owner')
      .send({})
      .expect(400);
    expect(db.exam.findFirst).not.toHaveBeenCalled();
  });

  it('keeps the authoring question bank available to staff, not students', async () => {
    await api.get('/questions').set('x-test-actor', 'student').expect(403);
    await api.get('/questions').set('x-test-actor', 'owner').expect(200);
  });

  it('keeps the student self-registration flow accessible', async () => {
    await api
      .post('/notification/exam/request-registration')
      .set('x-test-actor', 'student')
      .send({ examId })
      .expect(201);
    expect(notifications.createExamRegistration).toHaveBeenCalledWith(
      examId,
      actors.student.id,
      'PENDING',
    );
  });
});
