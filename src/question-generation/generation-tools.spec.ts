import JSZip from 'jszip';
import { createHash } from 'node:crypto';
import {
  buildDocx,
  buildHtml,
  escapeMarkup,
  ExportSet,
} from './generation-export';
import { GenerationToolsService } from './generation-tools.service';
import { GenerationBatchRepository } from './generation-batch.repository';
import {
  generationOptionsSchema,
  reviseResponseSchema,
} from './question-generation.contract';

const actor = { id: '11111111-1111-4111-8111-111111111111', role: 'LECTURER' };
const question = (
  text: string,
  flags = [true, false, false, false],
  type = 'SINGLE_CHOICE',
) => ({
  question_text: text,
  question_type: type,
  question_format: 'KNOWLEDGE',
  correct_answer: null,
  options: flags.map((isCorrect, index) => ({
    text: `Phương án ${index + 1}`,
    isCorrect,
  })),
});
const shortAnswer = {
  ...question('Write the missing inequality.'),
  question_type: 'ESSAY',
  options: [],
  correct_answer: 'n < 4',
};
const set: ExportSet = {
  title: 'Chuẩn hóa <CSDL> & "dạng chuẩn"',
  includeAnswers: true,
  questions: [
    {
      number: 1,
      text: 'a < b && c > d?',
      multiple: true,
      options: [
        { text: 'x', isCorrect: true },
        { text: 'y', isCorrect: true },
        { text: 'z', isCorrect: false },
        { text: 'w', isCorrect: false },
      ],
    },
  ],
};

describe('export rendering', () => {
  it('escapes markup and omits answers unless requested', () => {
    expect(escapeMarkup(`<a href="x">&</a>`)).toBe(
      '&lt;a href=&quot;x&quot;&gt;&amp;&lt;/a&gt;',
    );
    const withKey = buildHtml(set);
    expect(withKey).toContain('Đáp án');
    expect(withKey).toContain('1. A, B');
    expect(withKey).not.toContain('<CSDL>');
    expect(buildHtml({ ...set, includeAnswers: false })).not.toContain(
      'Đáp án',
    );
  });

  it('builds a valid .docx whose XML is well formed and escaped', async () => {
    const zip = await JSZip.loadAsync(await buildDocx(set));
    const xml = await zip.file('word/document.xml')!.async('string');
    expect(Object.keys(zip.files)).toEqual(
      expect.arrayContaining([
        '[Content_Types].xml',
        '_rels/.rels',
        'word/document.xml',
      ]),
    );
    expect(xml).toContain('a &lt; b &amp;&amp; c &gt; d?');
    expect(xml).toContain('Chọn tất cả đáp án đúng');
    expect(xml).toContain('Đáp án');
    const without = await JSZip.loadAsync(
      await buildDocx({ ...set, includeAnswers: false }),
    );
    expect(
      await without.file('word/document.xml')!.async('string'),
    ).not.toContain('Đáp án');
  });

  it('preserves escaped multiline stems and options in printable HTML', () => {
    const question = {
      ...set.questions[0],
      text: 'Read:\n  <stem>',
      options: [{ text: 'Line one\n  <option>', isCorrect: true }],
    };
    const html = buildHtml({ ...set, questions: [question] });
    expect(html).toContain(
      'section h2,ol li,section.key p{white-space:pre-wrap}',
    );
    expect(html).toContain('<h2>1. Read:\n  &lt;stem&gt;</h2>');
    expect(html).toContain('<li>Line one\n  &lt;option&gt;</li>');
  });

  it('strips XML-forbidden characters while preserving valid Unicode', async () => {
    const zip = await JSZip.loadAsync(
      await buildDocx({
        ...set,
        questions: [
          {
            ...set.questions[0],
            text: 'bad\u0001\uFFFE\uFFFFchar \u00e9\u{1F600}',
          },
        ],
      }),
    );
    expect(await zip.file('word/document.xml')!.async('string')).toContain(
      'badchar \u00e9\u{1F600}',
    );
  });
});

describe('contracts', () => {
  it('normalizes generation options and rejects unknown values', () => {
    expect(generationOptionsSchema.parse({})).toEqual({
      output_language: 'vi',
      reading_level: 'GENERAL',
    });
    expect(
      generationOptionsSchema.parse({ teacher_note: '   ' }).teacher_note,
    ).toBeNull();
    expect(
      generationOptionsSchema.safeParse({ output_language: 'fr' }).success,
    ).toBe(false);
    expect(
      generationOptionsSchema.safeParse({ teacher_note: 'x'.repeat(501) })
        .success,
    ).toBe(false);
    expect(generationOptionsSchema.safeParse({ extra: true }).success).toBe(
      false,
    );
  });

  it('accepts exactly one rewritten question with four options', () => {
    const ok = { question_text: 'Câu?', options: question('q').options };
    expect(reviseResponseSchema.safeParse(ok).success).toBe(true);
    expect(
      reviseResponseSchema.safeParse({ ...ok, options: ok.options.slice(0, 3) })
        .success,
    ).toBe(false);
    expect(
      reviseResponseSchema.safeParse({ ...ok, citations: [] }).success,
    ).toBe(false);
  });
});

type Call = { where: Record<string, unknown> };
type Rewrite = {
  revision: number;
  data: { question_type: string; question_text: string };
};

function service(overrides: Record<string, unknown> = {}) {
  const prisma = {
    questionGenerationItem: { findFirst: jest.fn() },
    questionGenerationBatch: { findFirst: jest.fn(), count: jest.fn() },
    questionGenerationShare: {
      create: jest.fn(({ data }: { data: Record<string, unknown> }) =>
        Promise.resolve({
          id: 's1',
          include_answers: data.include_answers,
          expires_at: data.expires_at,
        }),
      ),
      findFirst: jest.fn<Promise<unknown>, [Call]>(),
      updateMany: jest.fn(),
      findMany: jest.fn(),
    },
    ...overrides,
  };
  const batches = {
    ownerScope: jest.fn(() => ({})),
    ownerScope_forShare: () =>
      new GenerationBatchRepository(prisma as never).ownerScope_forShare(),
  };
  const review = {
    edit: jest.fn<Promise<unknown>, [string, string, string, Rewrite]>(() =>
      Promise.resolve(undefined),
    ),
  };
  const rag = { revise: jest.fn() };
  const instance = new GenerationToolsService(
    prisma as never,
    batches as never,
    review as never,
    rag as never,
  );
  return { instance, prisma, review, rag };
}

describe('GenerationToolsService', () => {
  it('rejects non-lecturers before touching storage', async () => {
    const { instance, prisma } = service();
    await expect(
      instance.createShare({ id: actor.id, role: 'STUDENT' } as never, 'b', {}),
    ).rejects.toThrow('Lecturer required');
    expect(prisma.questionGenerationShare.create).not.toHaveBeenCalled();
  });

  it('stores only the token hash and returns the raw token once', async () => {
    const { instance, prisma } = service();
    prisma.questionGenerationBatch.count.mockResolvedValue(1);
    const result = await instance.createShare(actor as never, 'b', {
      ttl_days: 1,
    });
    const stored = (
      prisma.questionGenerationShare.create.mock.calls[0][0] as {
        data: { token_hash: string };
      }
    ).data;
    expect(result.token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(stored.token_hash).toBe(
      createHash('sha256').update(result.token).digest('hex'),
    );
    expect(JSON.stringify(stored)).not.toContain(result.token);
  });

  it('refuses unsupported share options and unowned batches', async () => {
    const { instance, prisma } = service();
    prisma.questionGenerationBatch.count.mockResolvedValue(1);
    await expect(
      instance.createShare(actor as never, 'b', { ttl_days: 365 }),
    ).rejects.toThrow('Invalid share options');
    prisma.questionGenerationBatch.count.mockResolvedValue(0);
    await expect(instance.createShare(actor as never, 'b', {})).rejects.toThrow(
      'not found',
    );
  });

  it('hides unknown, malformed, expired or revoked links with the same 404', async () => {
    const { instance, prisma } = service();
    prisma.questionGenerationShare.findFirst.mockResolvedValue(null);
    await expect(instance.publicSet('short')).rejects.toThrow(
      'Share link not found',
    );
    await expect(instance.publicSet('a'.repeat(43))).rejects.toThrow(
      'Share link not found',
    );
    const { where } = prisma.questionGenerationShare.findFirst.mock.calls[0][0];
    expect(where.revoked_at).toBeNull();
    expect(where.expires_at).toEqual({ gt: expect.any(Date) as unknown });
  });

  it('uses the same live-target filter for public detail and download', async () => {
    const { instance, prisma } = service();
    const token = 'a'.repeat(43);
    await expect(instance.publicSet(token)).rejects.toThrow(
      'Share link not found',
    );
    await expect(instance.publicExport(token, 'docx')).rejects.toThrow(
      'Share link not found',
    );
    const [detail, download] =
      prisma.questionGenerationShare.findFirst.mock.calls;
    expect(download[0].where.batch).toEqual(detail[0].where.batch);
    expect(detail[0].where.batch).toMatchObject({
      AND: [
        { OR: [{ chapter_id: null }, { chapter: { is_deleted: false } }] },
        {
          OR: [
            { source_mode: 'text' },
            {
              source_mode: 'document',
              sourceVersion: {
                document: {
                  is_deleted: false,
                  OR: [
                    { chapter_id: null },
                    { chapter: { is_deleted: false } },
                  ],
                },
              },
            },
          ],
        },
      ],
    });
  });

  it('never reveals answers, sources or ids on a link without answers', async () => {
    const { instance, prisma } = service();
    prisma.questionGenerationShare.findFirst.mockResolvedValue({
      include_answers: false,
      expires_at: new Date(),
      batch: {
        topic: { name: 'CSDL' },
        items: [{ data: question('Câu 1?') }, { data: { broken: true } }],
      },
    });
    const view = await instance.publicSet('a'.repeat(43));
    expect(view.questions).toHaveLength(1);
    expect(JSON.stringify(view)).not.toContain('isCorrect');
    expect(Object.keys(view.questions[0]).sort()).toEqual([
      'multiple',
      'number',
      'options',
      'text',
    ]);
  });

  it('includes answers only when the link was created with them', async () => {
    const { instance, prisma } = service();
    prisma.questionGenerationShare.findFirst.mockResolvedValue({
      include_answers: true,
      expires_at: new Date(),
      batch: { topic: { name: 'CSDL' }, items: [{ data: question('Câu 1?') }] },
    });
    expect(
      (await instance.publicSet('a'.repeat(43))).questions[0].options[0],
    ).toEqual({
      text: 'Phương án 1',
      isCorrect: true,
    });
  });

  it.each([false, true])(
    'gates short answers in public views and Word exports (include_answers=%s)',
    async (includeAnswers) => {
      const { instance, prisma } = service();
      prisma.questionGenerationShare.findFirst.mockResolvedValue({
        include_answers: includeAnswers,
        expires_at: new Date(),
        batch: { topic: { name: 'Math' }, items: [{ data: shortAnswer }] },
      });
      const token = 'a'.repeat(43);
      const view = await instance.publicSet(token);
      expect(view.questions).toEqual([
        {
          number: 1,
          text: shortAnswer.question_text,
          multiple: false,
          options: [],
          ...(includeAnswers
            ? { correct_answer: shortAnswer.correct_answer }
            : {}),
        },
      ]);
      const file = await instance.publicExport(token, 'docx');
      const zip = await JSZip.loadAsync(file.body);
      const xml = await zip.file('word/document.xml')?.async('string');
      expect(xml).toContain('________________');
      expect(xml?.includes('n &lt; 4')).toBe(includeAnswers);
    },
  );

  it('renders a blank for short answers and escapes the optional PDF answer key', () => {
    const questions = [
      {
        number: 1,
        text: shortAnswer.question_text,
        multiple: false,
        options: [],
        correct_answer: shortAnswer.correct_answer,
      },
    ];
    const without = buildHtml({ ...set, questions, includeAnswers: false });
    expect(without).toContain('________________');
    expect(without).not.toContain('n &lt; 4');
    expect(buildHtml({ ...set, questions })).toContain('n &lt; 4');
  });

  it('preserves consecutive spaces only in the printable answer key', () => {
    const questions = [
      {
        number: 1,
        text: 'Điền vào chỗ trống',
        multiple: false,
        options: [],
        correct_answer: 'x  <  y',
      },
    ];
    const html = buildHtml({ ...set, questions });
    expect(html).toContain('<p>1. x  &lt;  y</p>');
    expect(html).toContain('section.key p{white-space:pre-wrap}');
    expect(html).not.toMatch(/(?:^|[,}])\s*p\{white-space:pre-wrap\}/);
  });

  it('refuses to export without drafts or with an unknown format', async () => {
    const { instance, prisma } = service();
    prisma.questionGenerationBatch.findFirst.mockResolvedValue({
      topic: { name: 'T' },
      items: [],
    });
    await expect(
      instance.export(actor as never, 'b', 'docx', false),
    ).rejects.toThrow('No drafts to export');
    await expect(
      instance.export(actor as never, 'b', 'exe', false),
    ).rejects.toThrow('Unsupported export format');
  });

  describe('revise', () => {
    const row = (overrides = {}) => ({
      revision: 3,
      status: 'VALID',
      data: question('Theo tài liệu, 1NF là gì?'),
      provenance: null,
      batch: {
        generation_options: { output_language: 'vi', reading_level: 'BASIC' },
      },
      ...overrides,
    });

    it('does not call AI rewrite for an ESSAY draft', async () => {
      const { instance, prisma, rag } = service();
      prisma.questionGenerationItem.findFirst.mockResolvedValue(
        row({ data: shortAnswer }),
      );
      await expect(
        instance.revise(actor as never, 'b', 'i', {
          revision: 3,
          action: 'EASIER',
        }),
      ).rejects.toThrow('AI rewrite only supports choice questions');
      expect(rag.revise).not.toHaveBeenCalled();
    });

    it('saves the AI rewrite as an ordinary edit at the same revision', async () => {
      const { instance, prisma, review, rag } = service();
      prisma.questionGenerationItem.findFirst.mockResolvedValue(row());
      rag.revise.mockResolvedValue({
        question_text: '1NF yêu cầu điều gì?',
        options: question('q').options,
      });
      await instance.revise(actor as never, 'b', 'i', {
        revision: 3,
        action: 'STANDALONE',
      });
      const [sent] = rag.revise.mock.calls[0] as [
        { action: string; generation_options: { reading_level: string } },
      ];
      expect(sent.action).toBe('STANDALONE');
      expect(sent.generation_options.reading_level).toBe('BASIC');
      const [, , , command] = review.edit.mock.calls[0];
      expect(command.revision).toBe(3);
      expect(command.data.question_text).toBe('1NF yêu cầu điều gì?');
      expect(command.data.question_type).toBe('SINGLE_CHOICE');
    });

    it('rejects a stale revision or committed item without calling the AI', async () => {
      const { instance, prisma, rag } = service();
      prisma.questionGenerationItem.findFirst.mockResolvedValue(
        row({ revision: 4 }),
      );
      await expect(
        instance.revise(actor as never, 'b', 'i', {
          revision: 3,
          action: 'EASIER',
        }),
      ).rejects.toThrow('Draft changed');
      prisma.questionGenerationItem.findFirst.mockResolvedValue(
        row({ status: 'COMMITTED' }),
      );
      await expect(
        instance.revise(actor as never, 'b', 'i', {
          revision: 3,
          action: 'EASIER',
        }),
      ).rejects.toThrow('cannot be edited');
      expect(rag.revise).not.toHaveBeenCalled();
    });

    it('does not save a rewrite whose correct-option count breaks the type', async () => {
      const { instance, prisma, review, rag } = service();
      prisma.questionGenerationItem.findFirst.mockResolvedValue(row());
      rag.revise.mockResolvedValue({
        question_text: 'Câu?',
        options: question('q', [true, true, false, false]).options,
      });
      await expect(
        instance.revise(actor as never, 'b', 'i', {
          revision: 3,
          action: 'HARDER',
        }),
      ).rejects.toMatchObject({
        response: { code: 'AI_REVISE_INVALID' },
      });
      expect(review.edit).not.toHaveBeenCalled();
    });

    it.each([0, 1, 2, 3, 4])(
      'checks %i correct options on a multiple-choice rewrite',
      async (correct) => {
        const { instance, prisma, review, rag } = service();
        prisma.questionGenerationItem.findFirst.mockResolvedValue(
          row({
            data: question(
              'Original?',
              [true, true, false, false],
              'MULTIPLE_CHOICE',
            ),
          }),
        );
        rag.revise.mockResolvedValue({
          question_text: 'Rewritten?',
          options: question(
            'q',
            Array.from({ length: 4 }, (_, i) => i < correct),
          ).options,
        });
        const result = instance.revise(actor as never, 'b', 'i', {
          revision: 3,
          action: 'HARDER',
        });
        if (correct === 2 || correct === 3) {
          await result;
          expect(review.edit).toHaveBeenCalledTimes(1);
        } else {
          await expect(result).rejects.toMatchObject({
            response: { code: 'AI_REVISE_INVALID' },
          });
          expect(review.edit).not.toHaveBeenCalled();
        }
      },
    );

    it('rejects unknown actions', async () => {
      const { instance } = service();
      await expect(
        instance.revise(actor as never, 'b', 'i', {
          revision: 1,
          action: 'DELETE_ALL',
        }),
      ).rejects.toThrow('Invalid revision');
    });
  });
});
