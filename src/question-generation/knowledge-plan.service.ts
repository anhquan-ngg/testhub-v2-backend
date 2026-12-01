import {
  BadRequestException,
  ConflictException,
  HttpException,
  Injectable,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { createHash } from 'node:crypto';
import { z } from 'zod';
import { DocumentRepository } from '../learning-documents/document.repository';
import { extractionQualitySchema } from '../learning-documents/document.contract';
import {
  planOcrSchema,
  retryPlanOcrSchema,
} from '../learning-documents/document-ocr.contract';
import { RagClient } from '../learning-documents/rag-client.service';
import { DocumentProcessingError } from '../learning-documents/document-client.service';
import { DocumentGenerationService } from './document-generation.service';
import { KnowledgePlanRepository } from './knowledge-plan.repository';
import {
  ContentMap,
  PlanMatrix,
  PlanOutlineInvalidError,
  buildMatrix,
  disambiguateSiblings,
  freezeMatrix,
  expandPlanItems,
  matchesMatrixConfigs,
  matrixWarnings,
  matrixTotal,
  outlineSchema,
  planMatrixSchema,
  planNodeSchema,
} from './knowledge-plan.contract';
import {
  generationOptionsSchema,
  questionConfigsSchema,
  totalQuestionCount,
} from './question-generation.contract';

const createSchema = z
  .object({
    topic_id: z.string().uuid(),
    version_id: z.string().uuid(),
    question_configs: questionConfigsSchema,
    external_processing_consent: z.literal(true),
  })
  .strict();
const editSchema = z
  .object({ revision: z.number().int().positive(), matrix: planMatrixSchema })
  .strict();
const rebuildSchema = z
  .object({
    revision: z.number().int().positive(),
    nodes: z.array(planNodeSchema).min(1).max(1000),
  })
  .strict();
const revisionSchema = z
  .object({ revision: z.number().int().positive() })
  .strict();
const generateSchema = z
  .object({
    revision: z.number().int().positive(),
    generation_options: generationOptionsSchema.optional(),
  })
  .strict();

/** Source-wide planning and teacher confirmation. Bank changes occur exclusively at question commit. */
@Injectable()
export class KnowledgePlanService {
  constructor(
    private readonly repository: KnowledgePlanRepository,
    private readonly documents: DocumentRepository,
    private readonly sources: DocumentGenerationService,
    private readonly client: RagClient,
  ) {}

  /** Accept a durable, idempotent plan before extraction/indexing finishes. */
  async create(owner: string, input: unknown, key?: string) {
    if (!this.client.enabled)
      throw new ServiceUnavailableException('Document generation requires RAG');
    const parsed = createSchema.safeParse(input);
    if (!parsed.success || !key || !/^[A-Za-z0-9._-]{16,128}$/.test(key))
      throw new BadRequestException('Invalid plan, consent or Idempotency-Key');
    const canonical = {
      topic_id: parsed.data.topic_id,
      version_id: parsed.data.version_id,
      question_configs: parsed.data.question_configs,
      external_processing_consent: true,
    };
    return this.repository.create(
      owner,
      parsed.data,
      key,
      createHash('sha256').update(JSON.stringify(canonical)).digest('hex'),
    );
  }

  /** Read the proposal and current conservative matches in the bank. */
  async get(owner: string, id: string) {
    const { question_configs, ...plan } = await this.repository.get(owner, id);
    const matrix = planMatrixSchema.safeParse(plan.matrix);
    return {
      ...plan,
      question_configs,
      target_total: this.targetTotal(question_configs),
      planning_warnings: matrix.success
        ? this.warnings(matrix.data, question_configs)
        : [],
      chapter_matches: matrix.success
        ? await this.repository.matches(owner, plan.topic_id, matrix.data)
        : [],
    };
  }

  /** Explicit consent creates a separate immutable extraction, never a plan or batch retry. */
  async requestOcr(owner: string, id: string, input: unknown) {
    const parsed = planOcrSchema.safeParse(input);
    if (!parsed.success)
      throw new BadRequestException('Invalid OCR revision or explicit consent');
    return this.documents.requestPlanOcr(owner, id, parsed.data.revision);
  }

  /** A fresh consented retry creates another child; the failed extraction remains immutable. */
  async retryOcr(owner: string, id: string, input: unknown) {
    const parsed = retryPlanOcrSchema.safeParse(input);
    if (!parsed.success)
      throw new BadRequestException('Invalid OCR retry or explicit consent');
    return this.documents.requestPlanOcr(
      owner,
      id,
      parsed.data.revision,
      parsed.data.version_id,
    );
  }

  /** Resume plans after navigation without browser source storage. */
  list(owner: string, page: number, limit: number) {
    if (
      !Number.isSafeInteger(page) ||
      page < 1 ||
      page > 1_000_000 ||
      !Number.isSafeInteger(limit) ||
      limit < 1 ||
      limit > 100
    )
      throw new BadRequestException('Invalid pagination');
    return this.repository.list(owner, page, limit);
  }

  /** Batch size the lecturer asked for; every approved matrix must add up to it. */
  private targetTotal(configs: unknown): number | null {
    const parsed = questionConfigsSchema.safeParse(configs);
    return parsed.success ? totalQuestionCount(parsed.data) : null;
  }

  private validateUnits(matrix: PlanMatrix, map: ContentMap) {
    const allowed = new Set(
      map.source_units.map((unit) => `${unit.kind}:${unit.position}`),
    );
    if (
      [
        ...matrix.nodes.flatMap((node) => node.source_units),
        ...matrix.rows.flatMap((row) => row.source_units),
      ].some((unit) => !allowed.has(`${unit.kind}:${unit.position}`))
    )
      throw new BadRequestException(
        'Source pages/slides are outside the pinned document',
      );
  }

  /** Save an exact revision of the editable tree, objectives, units and cognitive counts. */
  async edit(owner: string, id: string, input: unknown) {
    const parsed = editSchema.safeParse(input);
    if (!parsed.success)
      throw new BadRequestException('Invalid matrix or cyclic chapter tree');
    const plan = await this.repository.owned(owner, id);
    if (!['REVIEW_REQUIRED', 'APPROVED'].includes(plan.status))
      throw new ConflictException('Plan is not editable');
    this.validateUnits(
      parsed.data.matrix,
      outlineSchema.parse(plan.content_map),
    );
    await this.repository.edit(
      owner,
      id,
      parsed.data.revision,
      parsed.data.matrix,
    );
    return this.get(owner, id);
  }

  /**
   * Regenerate the topic x cognitive-level rows for an edited chapter list so
   * the matrix again adds up to the batch size. Editing or deleting chapters
   * never requires deleting rows by hand; this clears any approval.
   */
  async rebuildMatrix(owner: string, id: string, input: unknown) {
    const parsed = rebuildSchema.safeParse(input);
    if (!parsed.success) throw new BadRequestException('Invalid chapter list');
    const plan = await this.repository.owned(owner, id);
    if (!['REVIEW_REQUIRED', 'APPROVED'].includes(plan.status))
      throw new ConflictException('Plan is not editable');
    this.validateUnits(
      { nodes: parsed.data.nodes, rows: [] },
      outlineSchema.parse(plan.content_map),
    );
    let matrix: PlanMatrix;
    try {
      matrix = buildMatrix(
        parsed.data.nodes,
        questionConfigsSchema.parse(plan.question_configs),
      );
    } catch (error) {
      if (error instanceof PlanOutlineInvalidError)
        throw new BadRequestException('Invalid or cyclic chapter tree');
      throw error;
    }
    await this.repository.edit(owner, id, parsed.data.revision, matrix);
    return this.get(owner, id);
  }

  private warnings(matrix: PlanMatrix, configs: unknown): string[] {
    const parsed = questionConfigsSchema.safeParse(configs);
    return parsed.success ? matrixWarnings(matrix, parsed.data) : [];
  }

  private assertBatchTotal(matrix: PlanMatrix, configs: unknown) {
    const parsed = questionConfigsSchema.safeParse(configs);
    if (!parsed.success)
      throw new ConflictException('PLAN_MATRIX_CONFIG_MISMATCH');
    if (matrixTotal(matrix.rows) !== totalQuestionCount(parsed.data))
      throw new ConflictException('PLAN_MATRIX_TOTAL_MISMATCH');
    if (!matchesMatrixConfigs(matrix, parsed.data))
      throw new ConflictException('PLAN_MATRIX_CONFIG_MISMATCH');
  }

  /** Approval freezes the matrix only; no chapters/questions are created here. */
  async approve(owner: string, id: string, input: unknown) {
    const parsed = revisionSchema.safeParse(input);
    if (!parsed.success) throw new BadRequestException('Invalid revision');
    const plan = await this.repository.owned(owner, id);
    if (plan.status !== 'REVIEW_REQUIRED')
      throw new ConflictException('Plan is not awaiting approval');
    if (plan.revision !== parsed.data.revision)
      throw new ConflictException('Plan revision changed');
    const matrix = planMatrixSchema.parse(plan.matrix);
    this.validateUnits(matrix, outlineSchema.parse(plan.content_map));
    this.assertBatchTotal(matrix, plan.question_configs);
    const items = await this.checkEvidence(plan, matrix);
    const details = items.filter((item) => item.status !== 'OK');
    if (details.length)
      throw new ConflictException({
        statusCode: 409,
        error: 'Conflict',
        code: 'PLAN_EVIDENCE_INSUFFICIENT',
        message:
          'Some plan slots lack complete or sufficiently substantive evidence; review source pages, OCR, objectives, question type and cognitive level',
        details,
      });
    await this.repository.edit(owner, id, parsed.data.revision, matrix, true);
    return this.get(owner, id);
  }

  /** Inspect one saved revision without edits, approval, extraction, embedding or generation. */
  async evidencePreview(owner: string, id: string, revision: number) {
    if (!revisionSchema.safeParse({ revision }).success)
      throw new BadRequestException('Invalid revision');
    const plan = await this.repository.owned(owner, id);
    if (plan.revision !== revision)
      throw new ConflictException('Plan revision changed');
    if (!['REVIEW_REQUIRED', 'APPROVED'].includes(plan.status))
      throw new ConflictException('Plan is not ready for evidence review');
    const matrix = planMatrixSchema.parse(plan.matrix);
    this.validateUnits(matrix, outlineSchema.parse(plan.content_map));
    const items = await this.checkEvidence(plan, matrix);
    const warnings = this.warnings(matrix, plan.question_configs);
    return {
      plan_id: id,
      revision,
      evidence_sufficient: items.every((item) => item.status === 'OK'),
      request_satisfied:
        questionConfigsSchema.safeParse(plan.question_configs).success &&
        !warnings.includes('PLAN_MATRIX_CONFIG_MISMATCH'),
      warnings,
      items,
    };
  }

  /** Check every frozen slot at its own cognitive level; approval never trusts a cached preview. */
  private async checkEvidence(
    plan: Awaited<ReturnType<KnowledgePlanRepository['owned']>>,
    matrix: PlanMatrix,
  ) {
    const slots = expandPlanItems(freezeMatrix(plan.id, plan.revision, matrix));
    const requested = slots.map((item, index) => ({
      id: `${item.id}/${index + 1}`,
      source_units: item.source_units,
      question_type: item.question_type,
      question_format: item.question_format,
      objective: item.objective,
      knowledge_title: item.knowledge_title,
    }));
    let result: Awaited<ReturnType<RagClient['evidenceCheck']>>;
    try {
      if (!plan.source_index_id || !plan.source_profile_id)
        throw new DocumentProcessingError('RAG_OUTPUT_INVALID');
      const source = await this.documents.source(
        plan.created_by,
        plan.source_version_id,
      );
      if (!source) throw new DocumentProcessingError('RAG_OUTPUT_INVALID');
      // Legacy extractions have no OCR metadata; still check their indexed evidence.
      const quality =
        source.quality === null
          ? null
          : extractionQualitySchema.parse(source.quality);
      result = await this.client.evidenceCheck({
        owner_id: plan.created_by,
        index_id: plan.source_index_id,
        profile_id: plan.source_profile_id,
        ocr_candidate_units: quality?.ocr_candidate_units ?? [],
        ocr_pages: quality?.ocr_pages ?? [],
        items: requested,
      });
    } catch {
      throw new ServiceUnavailableException({
        statusCode: 503,
        error: 'Service Unavailable',
        code: 'PLAN_EVIDENCE_CHECK_UNAVAILABLE',
        message:
          'Evidence could not be verified; retry confirmation when the source and checker are available',
        retryable: true,
      });
    }
    // Do not disclose source excerpts after revocation or return results for an edited revision.
    const current = await this.repository.owned(plan.created_by, plan.id);
    if (
      current.revision !== plan.revision ||
      current.status !== plan.status ||
      current.source_index_id !== plan.source_index_id ||
      current.source_profile_id !== plan.source_profile_id ||
      current.source_version_id !== plan.source_version_id
    )
      throw new ConflictException('Plan changed during evidence check');
    const checked = new Map(result.items.map((item) => [item.id, item]));
    return requested.map((request, index) => {
      const evidence = checked.get(request.id);
      if (!evidence)
        throw new ServiceUnavailableException(
          'PLAN_EVIDENCE_CHECK_UNAVAILABLE',
        );
      return {
        slot: index + 1,
        row_id: slots[index].id.split('/')[0],
        item_id: slots[index].id,
        node_id: slots[index].node_id,
        node_name: request.knowledge_title,
        knowledge_title: request.knowledge_title,
        objective: request.objective,
        question_type: request.question_type,
        question_format: request.question_format,
        source_units: request.source_units,
        status: evidence.status,
        body_chars: evidence.body_chars,
        unit_count: evidence.unit_count,
        substantive_chars: evidence.substantive_chars,
        fact_count: evidence.fact_count,
        ...(evidence.excerpt !== undefined
          ? { excerpt: evidence.excerpt }
          : {}),
        ...(evidence.reason !== undefined ? { reason: evidence.reason } : {}),
      };
    });
  }

  /** Build a source-pinned generation command exclusively from the approved stored revision. */
  async generation(owner: string, id: string, input: unknown) {
    const parsed = generateSchema.safeParse(input);
    if (!parsed.success) throw new BadRequestException('Invalid revision');
    const plan = await this.repository.owned(owner, id);
    if (plan.status !== 'APPROVED' || plan.revision !== parsed.data.revision)
      throw new ConflictException('Plan changed or is not approved');
    const matrix = planMatrixSchema.parse(plan.matrix);
    this.assertBatchTotal(matrix, plan.question_configs);
    const snapshot = freezeMatrix(id, plan.revision, matrix);
    return {
      snapshot,
      command: {
        topic_id: plan.topic_id,
        chapter_id: null,
        plan_id: id,
        source: {
          mode: 'document' as const,
          version_id: plan.source_version_id,
          query: '',
        },
        question_configs: snapshot.items.map(
          ({ question_type, question_format, count }) => ({
            question_type,
            question_format,
            count,
          }),
        ),
        language: 'vi' as const,
        ...(parsed.data.generation_options
          ? { generation_options: parsed.data.generation_options }
          : {}),
        external_processing_consent: true as const,
      },
    };
  }

  /** Run only from the existing dedicated AI worker's durable reconciliation loop. */
  async prepareDue() {
    for (const candidate of await this.repository.due()) {
      const token = await this.repository.claim(
        candidate.created_by,
        candidate.id,
      );
      if (!token) continue;
      try {
        const plan = await this.repository.owned(
          candidate.created_by,
          candidate.id,
        );
        const source = await this.documents.source(
          plan.created_by,
          plan.source_version_id,
        );
        if (!source || source.document.topic_id !== plan.topic_id)
          throw new NotFoundException('Source unavailable');
        const input = {
          created_by: plan.created_by,
          topic_id: plan.topic_id,
          chapter_id: source.document.chapter_id,
          source_version_id: source.id,
          source_index_id: plan.source_index_id,
          source_profile_id: plan.source_profile_id,
          source_query: '',
        };
        const observed = await this.sources.inspect(input);
        if (
          !(await this.repository.checkpoint(
            plan.created_by,
            plan.id,
            token,
            observed,
          ))
        )
          continue;
        const state = await this.sources.prepare(input);
        if (
          !(await this.repository.checkpoint(
            plan.created_by,
            plan.id,
            token,
            state,
          ))
        )
          continue;
        if (!state.ready || !state.index) {
          await this.repository.finish(plan.id, token, plan.created_by, {
            status: 'WAITING_SOURCE',
            ...(state.index
              ? {
                  source_index_id: state.index.id,
                  source_profile_id: state.index.profile_id,
                }
              : {}),
          });
          continue;
        }
        const raw = await this.client.outline({
          owner_id: plan.created_by,
          index_id: state.index.id,
          profile_id: state.index.profile_id,
          title: source.document.title,
        });
        if (
          raw.index_id !== state.index.id ||
          raw.version_id !== source.id ||
          raw.document_id !== source.document_id ||
          raw.source_sha256 !== source.source_sha256
        )
          throw new BadRequestException('Source identity changed');
        // Older AI outlines may repeat sibling names; never fail a plan on that.
        const map: ContentMap = {
          ...raw,
          nodes: disambiguateSiblings(raw.nodes, (node) => node.evidence),
        };
        const configs = questionConfigsSchema.parse(plan.question_configs);
        const matrix = buildMatrix(map.nodes, configs);
        const current = await this.sources.inspect({
          ...input,
          source_index_id: state.index.id,
          source_profile_id: state.index.profile_id,
        });
        if (
          !(await this.repository.checkpoint(
            plan.created_by,
            plan.id,
            token,
            current,
          ))
        )
          continue;
        if (!current.ready) {
          await this.repository.finish(plan.id, token, plan.created_by, {
            status: 'WAITING_SOURCE',
          });
          continue;
        }
        await this.repository.finish(plan.id, token, plan.created_by, {
          status: 'REVIEW_REQUIRED',
          content_map: map,
          matrix,
          source_sha256: source.source_sha256,
          source_index_id: state.index.id,
          source_profile_id: state.index.profile_id,
        });
      } catch (error) {
        if (
          !(await this.repository.checkpoint(
            candidate.created_by,
            candidate.id,
            token,
          ))
        )
          continue;
        const retry =
          (error instanceof DocumentProcessingError && error.retryable) ||
          (error instanceof HttpException &&
            [503, 504].includes(error.getStatus()));
        const invalid =
          error instanceof PlanOutlineInvalidError ||
          error instanceof z.ZodError;
        await this.repository.finish(
          candidate.id,
          token,
          candidate.created_by,
          {
            status: retry ? 'WAITING_SOURCE' : 'FAILED',
            error_code: retry
              ? null
              : invalid
                ? 'PLAN_OUTLINE_INVALID'
                : 'PLAN_SOURCE_UNAVAILABLE',
          },
        );
      }
    }
  }

  /** Explicitly re-queue a FAILED plan; reading a plan never does this. */
  async retry(owner: string, id: string) {
    const plan = await this.repository.owned(owner, id);
    if (plan.status !== 'FAILED' || !plan.error_code?.startsWith('PLAN_'))
      throw new ConflictException('PLAN_NOT_RETRYABLE');
    if (plan.error_code === 'PLAN_SCOPE_REVOKED')
      throw new ConflictException('PLAN_NOT_RETRYABLE');
    if (!(await this.repository.retry(owner, id)).count)
      throw new ConflictException('PLAN_NOT_RETRYABLE');
    return this.get(owner, id);
  }
}
