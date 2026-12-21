import { Injectable, NotFoundException } from '@nestjs/common';
import { UserRole } from '@prisma/client';
import { PrismaService } from '@/prisma/prisma.service';

type NotificationCreateInput = Record<string, unknown>;

@Injectable()
export class NotificationService {
  constructor(private readonly prisma: PrismaService) {}

  private get prismaUnsafe(): Record<string, any> {
    return this.prisma.current as unknown as Record<string, any>;
  }

  async getUnread(userId: string) {
    return this.prismaUnsafe.notification.findMany({
      where: {
        recipient_id: userId,
        is_read: false,
      },
      orderBy: {
        created_at: 'desc',
      },
    });
  }

  async countUnread(userId: string) {
    return this.prismaUnsafe.notification.count({
      where: {
        recipient_id: userId,
        is_read: false,
      },
    });
  }

  async markAsRead(notificationId: string, userId: string) {
    return this.prismaUnsafe.notification.update({
      where: {
        id: notificationId,
        recipient_id: userId,
      },
      data: {
        is_read: true,
      },
    });
  }

  async markAllAsRead(userId: string) {
    return this.prismaUnsafe.notification.updateMany({
      where: {
        recipient_id: userId,
        is_read: false,
      },
      data: {
        is_read: true,
      },
    });
  }

  async create(notification: NotificationCreateInput) {
    const data = { ...notification };
    const legacyUserId = (
      data.user as { connect?: { id?: string } } | undefined
    )?.connect?.id;

    if (legacyUserId && !data.recipient && !data.recipient_id) {
      data.recipient = { connect: { id: legacyUserId } };
      delete data.user;
    }

    return this.prismaUnsafe.notification.create({
      data,
    });
  }

  async getAll(userId: string, page = 1, limit = 20) {
    const skip = (page - 1) * limit;
    const [items, total] = await Promise.all([
      this.prismaUnsafe.notification.findMany({
        where: { recipient_id: userId },
        orderBy: { created_at: 'desc' },
        skip,
        take: limit,
      }),
      this.prismaUnsafe.notification.count({
        where: { recipient_id: userId },
      }),
    ]);
    return { items, total, page, limit };
  }

  async getDashboardMetrics() {
    const [usersCount, examsCount, questionsCount, submissionsCount] =
      await Promise.all([
        this.prisma.user.count(),
        this.prisma.exam.count({
          where: {
            is_deleted: false,
          },
        }),
        this.prisma.question.count(),
        this.prisma.submission.count({
          where: { status: 'COMPLETED' },
        }),
      ]);
    return { usersCount, examsCount, questionsCount, submissionsCount };
  }

  // ─── Exam Registration Helpers ───────────────────────────────────────────

  findExamWithLecturer(examId: string) {
    return this.prisma.current.exam.findUnique({
      where: { id: examId },
      include: { lecturer: { select: { id: true, full_name: true } } },
    });
  }

  async findUser(userId: string) {
    return this.prismaUnsafe.user.findUnique({
      where: { id: userId },
      select: { id: true, full_name: true, email: true },
    });
  }

  async findExamRegistration(registrationId: string) {
    return this.prismaUnsafe.examRegistration.findUnique({
      where: { id: registrationId },
      include: {
        exam: {
          include: {
            lecturer: { select: { id: true, full_name: true } },
          },
        },
        student: { select: { id: true, full_name: true, email: true } },
      },
    });
  }

  async createExamRegistration(
    examId: string,
    studentId: string,
    status: 'PENDING' | 'APPROVED',
  ): Promise<{
    registration: Record<string, any>;
    action: 'created' | 'restored' | 'approved' | 'unchanged';
  }> {
    const include = {
      student: { select: { id: true, full_name: true, email: true } },
      exam: { select: { id: true, title: true } },
    };
    const uniqueKey = { exam_id: examId, student_id: studentId };

    const registrations = this.prisma.current.examRegistration;
    const findRegistration = () =>
      registrations.findUnique({
        where: { exam_id_student_id: uniqueKey },
        include,
      });

    // A concurrent restore/approval can invalidate the state this update was based on.
    const MAX_UPDATE_ATTEMPTS = 3;
    const updateExisting = async (
      existing: NonNullable<Awaited<ReturnType<typeof findRegistration>>>,
      attemptsLeft = MAX_UPDATE_ATTEMPTS,
    ): Promise<{
      registration: Record<string, any>;
      action: 'restored' | 'approved' | 'unchanged';
    }> => {
      const action = existing.is_deleted
        ? 'restored'
        : status === 'APPROVED' && existing.status !== 'APPROVED'
          ? 'approved'
          : 'unchanged';
      if (action === 'unchanged')
        return { registration: existing, action } as const;

      const [registration] = await registrations.updateManyAndReturn({
        where: {
          ...uniqueKey,
          id: existing.id,
          is_deleted: existing.is_deleted,
        },
        data:
          action === 'restored'
            ? { is_deleted: false, deleted_at: null, status }
            : { status },
        include,
      });
      if (registration) return { registration, action };

      // Re-evaluate against the current row; reject if it vanished or is another record.
      const current = await findRegistration();
      if (!current || current.id !== existing.id || attemptsLeft <= 1) {
        throw new NotFoundException('Exam registration changed during update');
      }
      return updateExisting(current, attemptsLeft - 1);
    };

    const existing = await findRegistration();
    if (existing) return updateExisting(existing);

    // No existing row — attempt create, guard against concurrent inserts (P2002).
    try {
      const registration = await registrations.create({
        data: {
          exam: { connect: { id: examId } },
          student: { connect: { id: studentId } },
          status,
        },
        include,
      });
      return { registration, action: 'created' };
    } catch (error: unknown) {
      if (
        typeof error !== 'object' ||
        error === null ||
        !('code' in error) ||
        error.code !== 'P2002'
      ) {
        throw error;
      }
      const raced = await findRegistration();
      if (!raced) throw error;
      return updateExisting(raced);
    }
  }

  async updateExamRegistrationStatus(
    registrationId: string,
    status: 'APPROVED' | 'REJECTED',
    authorizedExamId: string,
  ) {
    const [registration] =
      await this.prisma.current.examRegistration.updateManyAndReturn({
        where: {
          id: registrationId,
          exam_id: authorizedExamId,
          is_deleted: false,
        },
        data: { status },
        include: {
          student: { select: { id: true, full_name: true, email: true } },
          exam: { select: { id: true, title: true } },
        },
      });
    if (!registration) {
      throw new NotFoundException('Exam registration not found');
    }
    return registration;
  }

  findUserByEmail(email: string, role?: UserRole) {
    return this.prisma.current.user.findFirst({
      where: { email, role },
      select: { id: true, full_name: true, email: true },
    });
  }
}
