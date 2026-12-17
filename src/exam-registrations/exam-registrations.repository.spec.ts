import { NotFoundException } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { ExamRegistrationsRepository } from './exam-registrations.repository';

const registrationId = '22222222-2222-4222-8222-222222222222';
const authorizedExamId = '11111111-1111-4111-8111-111111111111';

describe('ExamRegistrationsRepository exam ownership fencing', () => {
  it('does not update a registration after it moves from the authorized exam', async () => {
    const updateManyAndReturn = jest.fn().mockResolvedValue([]);
    const prisma = {
      current: { examRegistration: { updateManyAndReturn } },
    } as unknown as PrismaService;
    const repository = new ExamRegistrationsRepository(prisma);

    await expect(
      repository.update(
        registrationId,
        { status: 'APPROVED' },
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
      }),
    );
  });

  it('does not delete a registration after it moves from the authorized exam', async () => {
    const updateMany = jest.fn().mockResolvedValue({ count: 0 });
    const prisma = {
      current: { examRegistration: { updateMany } },
    } as unknown as PrismaService;
    const repository = new ExamRegistrationsRepository(prisma);

    await expect(
      repository.softDelete(registrationId, authorizedExamId),
    ).rejects.toBeInstanceOf(NotFoundException);

    expect(updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          id: registrationId,
          exam_id: authorizedExamId,
          is_deleted: false,
        },
      }),
    );
  });
});
