import { NotFoundException } from '@nestjs/common';
import { PrismaService } from '@/prisma/prisma.service';
import { NotificationService } from './notification.service';

const registrationId = '22222222-2222-4222-8222-222222222222';
const authorizedExamId = '11111111-1111-4111-8111-111111111111';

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
