import {
  CreateKnowledgePlanDto,
  EditKnowledgePlanDto,
  PlanRevisionDto,
  PlanOcrDto,
  RetryPlanOcrDto,
  RebuildMatrixDto,
} from './dto/knowledge-plan.dto';
import {
  Body,
  Controller,
  Get,
  Headers,
  HttpCode,
  Param,
  ParseIntPipe,
  ParseUUIDPipe,
  Patch,
  Post,
  Query,
  Req,
  UseFilters,
  UseGuards,
} from '@nestjs/common';
import {
  ApiBody,
  ApiCookieAuth,
  ApiHeader,
  ApiOperation,
  ApiQuery,
  ApiResponse,
  ApiTags,
} from '@nestjs/swagger';
import type { Request } from 'express';
import { JwtGuard } from '../auth/guards/jwt.guard';
import { RolesGuard } from '../common/guards/roles.guard';
import { Roles } from '../common/decorators/roles.decorator';
import { UserRole } from '@prisma/client';
import { DocumentErrorFilter } from '../learning-documents/document.controller';
import { KnowledgePlanService } from './knowledge-plan.service';
import { GenerationBatchService } from './generation-batch.service';
import type { GenerationActor } from './question-generation.service';
type LecturerRequest = Request & { user: GenerationActor };

/** Lecturer-owned source plans; source processing and bank writes remain separate. */
@ApiTags('Question generation plans')
@ApiCookieAuth('access_token')
@UseGuards(JwtGuard, RolesGuard)
@Roles(UserRole.LECTURER)
@UseFilters(DocumentErrorFilter)
@Controller(['question-generation-plans', 'knowledge-plans'])
export class KnowledgePlanController {
  constructor(
    private readonly plans: KnowledgePlanService,
    private readonly batches: GenerationBatchService,
  ) {}

  @Post()
  @HttpCode(202)
  @ApiOperation({
    summary:
      'Prepare a source-wide content map and proposed topic × cognitive matrix',
  })
  @ApiHeader({ name: 'Idempotency-Key', required: true })
  @ApiBody({ type: CreateKnowledgePlanDto })
  @ApiResponse({
    status: 202,
    description: 'Durable plan with owner-scoped ID; no chapters created',
  })
  create(
    @Req() req: LecturerRequest,
    @Body() input: unknown,
    @Headers('idempotency-key') key?: string,
  ) {
    return this.plans.create(req.user.id, input, key);
  }

  @Get()
  @ApiOperation({ summary: 'List owned resumable plans' })
  @ApiResponse({ status: 200, description: '{data,total,page,limit}' })
  list(
    @Req() req: LecturerRequest,
    @Query('page', new ParseIntPipe({ optional: true })) page = 1,
    @Query('limit', new ParseIntPipe({ optional: true })) limit = 10,
  ) {
    return this.plans.list(req.user.id, page, limit);
  }

  @Get(':id')
  @ApiOperation({
    summary:
      'Read a plan, source evidence, proposed targets and current matches',
  })
  @ApiResponse({
    status: 200,
    description: 'Owner-scoped plan and chapter matches',
  })
  get(@Req() req: LecturerRequest, @Param('id', ParseUUIDPipe) id: string) {
    return this.plans.get(req.user.id, id);
  }

  @Get(':id/evidence-preview')
  @ApiOperation({
    summary: 'Check saved plan evidence without confirming or generating',
  })
  @ApiQuery({ name: 'revision', required: true, type: Number })
  @ApiResponse({
    status: 200,
    description:
      'Revision-scoped slot evidence and planning warnings; no writes',
  })
  @ApiResponse({
    status: 409,
    description: 'Plan revision changed or not ready for review',
  })
  @ApiResponse({
    status: 503,
    description: 'PLAN_EVIDENCE_CHECK_UNAVAILABLE; no approval',
  })
  evidencePreview(
    @Req() req: LecturerRequest,
    @Param('id', ParseUUIDPipe) id: string,
    @Query('revision', ParseIntPipe) revision: number,
  ) {
    return this.plans.evidencePreview(req.user.id, id, revision);
  }

  @ApiBody({ type: EditKnowledgePlanDto })
  @Patch(':id')
  @ApiOperation({
    summary:
      'Edit tree, objectives, source pages and cognitive counts at an expected revision',
  })
  @ApiResponse({
    status: 200,
    description: 'Saved revision; still no bank changes',
  })
  edit(
    @Req() req: LecturerRequest,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() input: unknown,
  ) {
    return this.plans.edit(req.user.id, id, input);
  }

  @ApiBody({ type: RebuildMatrixDto })
  @Post(':id/rebuild-matrix')
  @HttpCode(200)
  @ApiOperation({
    summary:
      'Save the edited chapter list and regenerate the matrix to the batch size',
  })
  @ApiResponse({ status: 200, description: 'Plan with a rebuilt matrix' })
  @ApiResponse({ status: 400, description: 'Invalid chapter list' })
  @ApiResponse({ status: 409, description: 'Plan changed or not editable' })
  rebuildMatrix(
    @Req() req: LecturerRequest,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() input: unknown,
  ) {
    return this.plans.rebuildMatrix(req.user.id, id, input);
  }

  @ApiBody({ type: PlanRevisionDto })
  @Post(':id/approve')
  @HttpCode(200)
  @ApiOperation({
    summary: 'Freeze a matrix revision without creating bank chapters',
  })
  @ApiResponse({ status: 200, description: 'Approved plan' })
  approve(
    @Req() req: LecturerRequest,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() input: unknown,
  ) {
    return this.plans.approve(req.user.id, id, input);
  }

  @Post(':id/ocr')
  @HttpCode(202)
  @ApiBody({ type: PlanOcrDto })
  @ApiOperation({
    summary:
      'Explicitly supplement saved plan pages in a new immutable source version',
  })
  @ApiResponse({
    status: 202,
    description:
      '{version_id}; repeated plan revision returns the same version',
  })
  @ApiResponse({
    status: 409,
    description: 'Plan revision changed or source unavailable',
  })
  requestOcr(
    @Req() req: LecturerRequest,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() input: unknown,
  ) {
    return this.plans.requestOcr(req.user.id, id, input);
  }

  @Post(':id/ocr/retry')
  @HttpCode(202)
  @ApiBody({ type: RetryPlanOcrDto })
  @ApiOperation({
    summary:
      'Explicitly retry unresolved OCR pages in another immutable child version',
  })
  @ApiResponse({
    status: 202,
    description: '{version_id}; idempotent per failed child version',
  })
  @ApiResponse({
    status: 409,
    description: 'OCR child not retryable or plan revision changed',
  })
  retryOcr(
    @Req() req: LecturerRequest,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() input: unknown,
  ) {
    return this.plans.retryOcr(req.user.id, id, input);
  }

  @Post(':id/retry')
  @HttpCode(200)
  @ApiOperation({
    summary:
      'Re-queue a FAILED plan after the cause was fixed; reloading never retries',
  })
  @ApiResponse({ status: 200, description: 'Plan back in WAITING_SOURCE' })
  @ApiResponse({ status: 409, description: 'PLAN_NOT_RETRYABLE' })
  retry(@Req() req: LecturerRequest, @Param('id', ParseUUIDPipe) id: string) {
    return this.plans.retry(req.user.id, id);
  }

  @ApiBody({ type: PlanRevisionDto })
  @Post(':id/generate')
  @HttpCode(202)
  @ApiOperation({
    summary:
      'Generate from one approved matrix; bank writes still require draft approval/commit',
  })
  @ApiHeader({ name: 'Idempotency-Key', required: true })
  @ApiResponse({
    status: 202,
    description: '{batch_id,status,status_url}; immutable matrix snapshot',
  })
  async generate(
    @Req() req: LecturerRequest,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() input: unknown,
    @Headers('idempotency-key') key?: string,
  ) {
    const { command, snapshot } = await this.plans.generation(
      req.user.id,
      id,
      input,
    );
    return this.batches.create(req.user, command, key, snapshot);
  }
}
