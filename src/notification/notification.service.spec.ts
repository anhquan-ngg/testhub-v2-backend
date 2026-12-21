import { NotFoundException } from '@nestjs/common';
import { PrismaService } from '@/prisma/prisma.service';
import { NotificationService } from './notification.service';

const registrationId = '22222222-2222-4222-8222-222222222222';
const authorizedExamId = '11111111-1111-4111-8111-111111111111';
const studentId = '33333333-3333-4333-8333-333333333333';

function registrationService() {
  const findUnique = jest.fn();
  const updateManyAndReturn = jest.fn();
  const prisma = {
    current: { examRegistration: { findUnique, updateManyAndReturn } },
  } as unknown as PrismaService;
  return {
    service: new NotificationService(prisma),
    findUnique,
    updateManyAndReturn,
  };
}

const row = (overrides: Record<string, unknown> = {}) => ({
  id: registrationId,
  exam_id: authorizedExamId,
  student_id: studentId,
  is_deleted: false,
  status: 'PENDING',
  ...overrides,
});

describe('NotificationService concurrent registration restore', () => {
  it('approves a registration the student restored after the lecturer read it as deleted', async () => {
    const { service, findUnique, updateManyAndReturn } = registrationService();
    findUnique
      .mockResolvedValueOnce(row({ is_deleted: true, status: 'REJECTED' }))
      .mockResolvedValueOnce(row());
    updateManyAndReturn
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([row({ status: 'APPROVED' })]);

    await expect(
      service.createExamRegistration(authorizedExamId, studentId, 'APPROVED'),
    ).resolves.toMatchObject({
      action: 'approved',
      registration: { status: 'APPROVED' },
    });

    expect(updateManyAndReturn).toHaveBeenCalledTimes(2);
    const filters = (
      updateManyAndReturn.mock.calls as [{ where: { is_deleted: boolean } }][]
    ).map(([arg]) => arg.where.is_deleted);
    expect(filters).toEqual([true, false]);
  });

  it('keeps an approval the lecturer restored first instead of downgrading it', async () => {
    const { service, findUnique, updateManyAndReturn } = registrationService();
    const approved = row({ status: 'APPROVED' });
    findUnique
      .mockResolvedValueOnce(row({ is_deleted: true, status: 'REJECTED' }))
      .mockResolvedValueOnce(approved);
    updateManyAndReturn.mockResolvedValueOnce([]);

    await expect(
      service.createExamRegistration(authorizedExamId, studentId, 'PENDING'),
    ).resolves.toEqual({ registration: approved, action: 'unchanged' });

    expect(updateManyAndReturn).toHaveBeenCalledTimes(1);
  });

  it('rejects when the registration disappeared or is a different record', async () => {
    for (const reread of [null, row({ id: 'another-registration' })]) {
      const { service, findUnique, updateManyAndReturn } =
        registrationService();
      findUnique
        .mockResolvedValueOnce(row({ is_deleted: true }))
        .mockResolvedValueOnce(reread);
      updateManyAndReturn.mockResolvedValue([]);

      await expect(
        service.createExamRegistration(authorizedExamId, studentId, 'APPROVED'),
      ).rejects.toBeInstanceOf(NotFoundException);
      expect(updateManyAndReturn).toHaveBeenCalledTimes(1);
    }
  });

  it('stops retrying after a bounded number of misses', async () => {
    const { service, findUnique, updateManyAndReturn } = registrationService();
    findUnique.mockResolvedValue(row({ is_deleted: true }));
    updateManyAndReturn.mockResolvedValue([]);

    await expect(
      service.createExamRegistration(authorizedExamId, studentId, 'APPROVED'),
    ).rejects.toBeInstanceOf(NotFoundException);
    expect(updateManyAndReturn).toHaveBeenCalledTimes(3);
  });
});

describe('NotificationService exam ownership fencing', () => {
  it('does not approve a registration after it moves from the authorized exam', async () => {
    const updateManyAndReturn = jest.fn().mockResolvedValue([]);
    const prisma = {
      current: { examRegistration: { updateManyAndReturn } },
    } as unknown as PrismaService;
    const service = new NotificationService(prisma);

    await expect(
      service.updateExamRegistrationStatus(
        registrationId,
        'APPROVED',
        authorizedExamId,
      ),
    ).rejects.toBeInstanceOf(NotFoundException);

    expect(updateManyAndReturn).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          id: registrationId,
          exam_id: authorizedExamId,
          is_deleted: false,
        },
        data: { status: 'APPROVED' },
      }),
    );
  });
});
