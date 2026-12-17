import {
  applyDecorators,
  BadRequestException,
  CanActivate,
  createParamDecorator,
  ExecutionContext,
  ForbiddenException,
  Injectable,
  NotFoundException,
  UnauthorizedException,
  UseGuards,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { UserRole } from '@prisma/client';
import { isUUID } from 'class-validator';
import { PrismaService } from '../../prisma/prisma.service';

type Target = { resource: 'exam' | 'registration' | 'submission' } & (
  | { param: string; destination?: 'exam_id' }
  | { body: string }
);

type ExamOwnerRequest = {
  user?: { id?: string; role?: string };
  params: Record<string, unknown>;
  body?: Record<string, unknown>;
  authorizedExamId?: string;
};

const ExamOwnerTarget = Reflector.createDecorator<Target>();

@Injectable()
export class ExamOwnerGuard implements CanActivate {
  constructor(
    private readonly reflector: Reflector,
    private readonly prisma: PrismaService,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const target = this.reflector.get(ExamOwnerTarget, context.getHandler());
    const request = context.switchToHttp().getRequest<ExamOwnerRequest>();
    const { user, params, body } = request;
    if (!user?.id) throw new UnauthorizedException();
    if (
      !target ||
      (user.role !== UserRole.ADMIN && user.role !== UserRole.LECTURER)
    ) {
      throw new ForbiddenException();
    }

    const id = this.readId(
      'param' in target ? params[target.param] : body?.[target.body],
    );
    const db = this.prisma.current;
    const examSelect = { id: true, lecturer_id: true } as const;
    const relatedExam = { exam: { select: examSelect } } as const;
    const where = { id, is_deleted: false, exam: { is_deleted: false } };
    const exam =
      target.resource === 'exam'
        ? await db.exam.findFirst({
            where: { id, is_deleted: false },
            select: examSelect,
          })
        : target.resource === 'registration'
          ? (
              await db.examRegistration.findFirst({
                where,
                select: relatedExam,
              })
            )?.exam
          : (await db.submission.findFirst({ where, select: relatedExam }))
              ?.exam;
    if (!exam) throw new NotFoundException('Exam resource not found');
    if (user.role !== UserRole.ADMIN && exam.lecturer_id !== user.id) {
      throw new ForbiddenException(
        'Only the exam lecturer or an admin may perform this action',
      );
    }

    // A move can affect two exams; access to the current record is not enough.
    const destination =
      'destination' in target && target.destination
        ? body?.[target.destination]
        : undefined;
    if (destination != null) {
      const destinationId = this.readId(destination);
      if (destinationId.toLowerCase() !== exam.id.toLowerCase()) {
        const next = await db.exam.findFirst({
          where: { id: destinationId, is_deleted: false },
          select: examSelect,
        });
        if (!next) throw new NotFoundException('Destination exam not found');
        if (user.role !== UserRole.ADMIN && next.lecturer_id !== user.id) {
          throw new ForbiddenException(
            'Only the destination exam lecturer or an admin may move this record',
          );
        }
      }
    }
    request.authorizedExamId = exam.id;
    return true;
  }

  private readId(value: unknown): string {
    // Guards run before route pipes and must not send malformed UUIDs to Prisma.
    if (typeof value !== 'string' || !isUUID(value)) {
      throw new BadRequestException('A valid UUID is required');
    }
    return value;
  }
}

export const AuthorizedExamId = createParamDecorator(
  (_data: unknown, context: ExecutionContext): string => {
    const examId = context
      .switchToHttp()
      .getRequest<ExamOwnerRequest>().authorizedExamId;
    if (!examId) throw new ForbiddenException();
    return examId;
  },
);

/** Requires an authenticated administrator or the lecturer responsible for the exam. */
export function RequireExamOwner(target: Target) {
  return applyDecorators(ExamOwnerTarget(target), UseGuards(ExamOwnerGuard));
}
