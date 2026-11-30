import 'reflect-metadata';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { CreateSubmissionDto } from './create-submission.dto';

describe('CreateSubmissionDto score boundary', () => {
  it.each([-0.01, 10.01])(
    'rejects out-of-scale score %s',
    async (total_score) => {
      const errors = await validate(
        plainToInstance(CreateSubmissionDto, {
          exam_id: '11111111-1111-4111-8111-111111111111',
          student_id: '22222222-2222-4222-8222-222222222222',
          total_score,
        }),
      );
      expect(errors.map((error) => error.property)).toEqual(['total_score']);
    },
  );
  it.each([undefined, 0, 8.5, 10])(
    'accepts optional or in-scale score %s',
    async (total_score) => {
      const errors = await validate(
        plainToInstance(CreateSubmissionDto, {
          exam_id: '11111111-1111-4111-8111-111111111111',
          student_id: '22222222-2222-4222-8222-222222222222',
          total_score,
        }),
      );
      expect(errors).toEqual([]);
    },
  );
});
