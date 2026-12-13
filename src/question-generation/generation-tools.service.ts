import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  HttpException,
  HttpStatus,
  Injectable,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { QuestionGenerationItemStatus as ItemStatus } from '@prisma/client';
import { createHash, randomBytes } from 'node:crypto';
import { z } from 'zod';
import { PrismaService } from '../prisma/prisma.service';
import { RagClient } from '../learning-documents/rag-client.service';
import { DocumentProcessingError } from '../learning-documents/document-client.service';
import { GenerationBatchRepository } from './generation-batch.repository';
import { GenerationReviewRepository } from './generation-review.repository';
import {
  GenerationOptions,
  generatedQuestionSchema,
  generationOptionsSchema,
  REVISE_ACTIONS,
} from './question-generation.contract';
import { provenanceSchema } from './grounded-generation.contract';
import { buildDocx, buildHtml, ExportSet } from './generation-export';
import type { GenerationActor } from './question-generation.service';

export const SHARE_TTL_DAYS = [1, 7, 30] as const;
export const EXPORT_FORMATS = ['docx', 'pdf'] as const;
export type ExportFormat = (typeof EXPORT_FORMATS)[number];

const reviseSchema = z
  .object({
    revision: z.number().int().min(1).max(2_000_000_000),
    action: z.enum(REVISE_ACTIONS),
  })
  .strict();
const shareSchema = z
  .object({
    include_answers: z.boolean().default(false),
    ttl_days: z.union([z.literal(1), z.literal(7), z.literal(30)]).default(7),
  })
  .strict();
const NON_EXPORTABLE = [ItemStatus.REJECTED, ItemStatus.SKIPPED] as const;

/** Per-question AI rewrite, document export and read-only sharing for staged drafts. */
@Injectable()
export class GenerationToolsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly batches: GenerationBatchRepository,
    private readonly review: GenerationReviewRepository,
    private readonly rag: RagClient,
  ) {}

  private lecturer(actor: GenerationActor) {
    if (
      actor?.role !== 'LECTURER' ||
      !z.string().uuid().safeParse(actor.id).success
    )
      throw new ForbiddenException('Lecturer required');
  }

  /** Rewrite one draft from its own cited quotes; the result is saved as a normal edit. */
  async revise(
    actor: GenerationActor,
    batchId: string,
    itemId: string,
    input: unknown,
  ) {
    this.lecturer(actor);
    const parsed = reviseSchema.safeParse(input);
    if (!parsed.success)
      throw new BadRequestException('Invalid revision command');
    const item = await this.prisma.questionGenerationItem.findFirst({
      where: {
        id: itemId,
        batch_id: batchId,
        batch: this.batches.ownerScope(actor.id),
      },
      select: {
        revision: true,
        status: true,
        data: true,
        provenance: true,
        batch: { select: { generation_options: true } },
      },
    });
    if (!item)
      throw new NotFoundException('Question generation item not found');
    if (item.revision !== parsed.data.revision)
      throw new ConflictException('Draft changed; reload before continuing');
    if (
      item.status === ItemStatus.COMMITTED ||
      item.status === ItemStatus.SKIPPED
    )
      throw new ConflictException(
        'Committed or skipped items cannot be edited',
      );
    const draft = generatedQuestionSchema.safeParse(item.data);
    if (!draft.success)
      throw new ConflictException('Invalid drafts must be corrected first');
    if (draft.data.question_type === 'ESSAY')
      throw new ConflictException('AI rewrite only supports choice questions');
    const provenance = provenanceSchema.safeParse(item.provenance);
    const options = generationOptionsSchema.safeParse(
      item.batch.generation_options ?? undefined,
    );
    let revised: Awaited<ReturnType<RagClient['revise']>>;
    try {
      revised = await this.rag.revise({
        question_text: draft.data.question_text,
        options: draft.data.options,
        question_type: draft.data.question_type,
        action: parsed.data.action,
        evidence: provenance.success
          ? provenance.data.citations.map(({ quote }) => quote)
          : [],
        ...(options.success && options.data
          ? { generation_options: options.data }
          : {}),
      });
    } catch (error) {
      if (error instanceof DocumentProcessingError)
        throw new HttpException(
          {
            code: 'AI_REVISE_FAILED',
            message: 'AI could not revise this question',
          },
          error.code === 'RAG_OUTPUT_INVALID'
            ? HttpStatus.BAD_GATEWAY
            : HttpStatus.SERVICE_UNAVAILABLE,
        );
      throw error;
    }
    const data = generatedQuestionSchema.safeParse({
      ...draft.data,
      question_text: revised.question_text,
      options: revised.options,
    });
    if (!data.success)
      throw new HttpException(
        {
          code: 'AI_REVISE_INVALID',
          message: 'AI returned an invalid question',
        },
        HttpStatus.BAD_GATEWAY,
      );
    return this.review.edit(actor.id, batchId, itemId, {
      revision: parsed.data.revision,
      data: data.data,
    });
  }

  private async exportSet(
    actor: GenerationActor,
    batchId: string,
    includeAnswers: boolean,
  ): Promise<ExportSet> {
    this.lecturer(actor);
    const batch = await this.prisma.questionGenerationBatch.findFirst({
      where: { id: batchId, ...this.batches.ownerScope(actor.id) },
      select: {
        created_at: true,
        topic: { select: { name: true } },
        items: {
          where: { status: { notIn: [...NON_EXPORTABLE] } },
          orderBy: { source_index: 'asc' },
          select: { data: true },
        },
      },
    });
    if (!batch)
      throw new NotFoundException('Question generation batch not found');
    return this.toSet(batch.topic.name, batch.items, includeAnswers);
  }

  private toSet(
    title: string,
    items: { data: unknown }[],
    includeAnswers: boolean,
  ): ExportSet {
    const questions = items.flatMap(({ data }) => {
      const parsed = generatedQuestionSchema.safeParse(data);
      return parsed.success ? [parsed.data] : [];
    });
    if (!questions.length) throw new ConflictException('No drafts to export');
    return {
      title,
      includeAnswers,
      questions: questions.map((question, index) => ({
        number: index + 1,
        text: question.question_text,
        options: question.options,
        multiple: question.question_type === 'MULTIPLE_CHOICE',
        ...(includeAnswers && question.question_type === 'ESSAY'
          ? { correct_answer: question.correct_answer }
          : {}),
      })),
    };
  }

  /** Render owned drafts as .docx or PDF; answers are opt-in. */
  async export(
    actor: GenerationActor,
    batchId: string,
    format: string,
    includeAnswers: boolean,
  ): Promise<{ body: Buffer; contentType: string; fileName: string }> {
    if (!EXPORT_FORMATS.includes(format as ExportFormat))
      throw new BadRequestException('Unsupported export format');
    const set = await this.exportSet(actor, batchId, includeAnswers);
    return this.render(set, format as ExportFormat);
  }

  private async render(set: ExportSet, format: ExportFormat) {
    if (format === 'docx')
      return {
        body: await buildDocx(set),
        contentType:
          'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
        fileName: 'question-set.docx',
      };
    const puppeteer = await import('puppeteer');
    const browser = await puppeteer.launch({
      headless: true,
      args: ['--no-sandbox', '--disable-setuid-sandbox'],
    });
    try {
      const page = await browser.newPage();
      // Output is fully inline; block every network request so nothing external is fetched.
      await page.setRequestInterception(true);
      page.on('request', (request) => {
        (request.url().startsWith('data:') || request.url() === 'about:blank'
          ? request.continue()
          : request.abort('blockedbyclient')
        ).catch(() => undefined);
      });
      await page.setContent(buildHtml(set), {
        waitUntil: 'load',
        timeout: 20_000,
      });
      const pdf = await page.pdf({
        format: 'A4',
        printBackground: true,
        margin: { top: '16mm', bottom: '16mm', left: '14mm', right: '14mm' },
      });
      return {
        body: Buffer.from(pdf),
        contentType: 'application/pdf',
        fileName: 'question-set.pdf',
      };
    } catch {
      throw new ServiceUnavailableException(
        'PDF export is temporarily unavailable',
      );
    } finally {
      await browser.close();
    }
  }

  /** Create a revocable read-only link; the raw token is returned exactly once. */
  async createShare(actor: GenerationActor, batchId: string, input: unknown) {
    this.lecturer(actor);
    const parsed = shareSchema.safeParse(input ?? {});
    if (!parsed.success) throw new BadRequestException('Invalid share options');
    const owned = await this.prisma.questionGenerationBatch.count({
      where: { id: batchId, ...this.batches.ownerScope(actor.id) },
    });
    if (!owned)
      throw new NotFoundException('Question generation batch not found');
    const token = randomBytes(32).toString('base64url');
    const expiresAt = new Date(Date.now() + parsed.data.ttl_days * 86_400_000);
    const share = await this.prisma.questionGenerationShare.create({
      data: {
        batch_id: batchId,
        created_by: actor.id,
        token_hash: createHash('sha256').update(token).digest('hex'),
        include_answers: parsed.data.include_answers,
        expires_at: expiresAt,
      },
      select: { id: true, include_answers: true, expires_at: true },
    });
    return { ...share, token };
  }

  /** List active links; tokens are never recoverable. */
  async listShares(actor: GenerationActor, batchId: string) {
    this.lecturer(actor);
    return this.prisma.questionGenerationShare.findMany({
      where: {
        batch_id: batchId,
        created_by: actor.id,
        revoked_at: null,
        expires_at: { gt: new Date() },
        batch: this.batches.ownerScope(actor.id),
      },
      orderBy: { created_at: 'desc' },
      select: {
        id: true,
        created_at: true,
        include_answers: true,
        expires_at: true,
      },
    });
  }

  /** Revoke one link immediately. */
  async revokeShare(actor: GenerationActor, batchId: string, shareId: string) {
    this.lecturer(actor);
    const result = await this.prisma.questionGenerationShare.updateMany({
      where: {
        id: shareId,
        batch_id: batchId,
        created_by: actor.id,
        revoked_at: null,
      },
      data: { revoked_at: new Date() },
    });
    if (!result.count) throw new NotFoundException('Share link not found');
  }

  /** Resolve a public token to questions only (no sources, no ids, no review data). */
  async publicSet(token: string) {
    if (!/^[A-Za-z0-9_-]{43}$/.test(token))
      throw new NotFoundException('Share link not found');
    const share = await this.prisma.questionGenerationShare.findFirst({
      where: {
        token_hash: createHash('sha256').update(token).digest('hex'),
        revoked_at: null,
        expires_at: { gt: new Date() },
        batch: this.batches.ownerScope_forShare(),
      },
      select: {
        include_answers: true,
        expires_at: true,
        batch: {
          select: {
            topic: { select: { name: true } },
            items: {
              where: { status: { notIn: [...NON_EXPORTABLE] } },
              orderBy: { source_index: 'asc' },
              select: { data: true },
            },
          },
        },
      },
    });
    if (!share) throw new NotFoundException('Share link not found');
    const set = this.toSet(
      share.batch.topic.name,
      share.batch.items,
      share.include_answers,
    );
    return {
      title: set.title,
      include_answers: set.includeAnswers,
      expires_at: share.expires_at,
      questions: set.questions.map(
        ({ number, text, options, multiple, correct_answer }) => ({
          number,
          text,
          multiple,
          ...(set.includeAnswers && correct_answer !== undefined
            ? { correct_answer }
            : {}),
          options: options.map(({ text: optionText, isCorrect }) => ({
            text: optionText,
            ...(set.includeAnswers ? { isCorrect } : {}),
          })),
        }),
      ),
    };
  }

  /** Export the same public view, so a shared link can be downloaded without an account. */
  async publicExport(token: string, format: string) {
    if (!EXPORT_FORMATS.includes(format as ExportFormat))
      throw new BadRequestException('Unsupported export format');
    const view = await this.publicSet(token);
    return this.render(
      {
        title: view.title,
        includeAnswers: view.include_answers,
        questions: view.questions.map((question) => ({
          ...question,
          options: question.options.map((option) => ({
            text: option.text,
            isCorrect:
              'isCorrect' in option ? option.isCorrect === true : false,
          })),
        })),
      },
      format as ExportFormat,
    );
  }
}

export type { GenerationOptions };
