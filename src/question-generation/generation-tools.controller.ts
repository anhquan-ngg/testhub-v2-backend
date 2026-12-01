import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Post,
  Query,
  Req,
  Header,
  StreamableFile,
  UseGuards,
} from '@nestjs/common';
import {
  ApiCookieAuth,
  ApiOperation,
  ApiResponse,
  ApiTags,
} from '@nestjs/swagger';
import type { Request } from 'express';
import { UserRole } from '@prisma/client';
import { JwtGuard } from '../auth/guards/jwt.guard';
import { Roles } from '../common/decorators/roles.decorator';
import { RolesGuard } from '../common/guards/roles.guard';
import { GenerationToolsService } from './generation-tools.service';
import type { GenerationActor } from './question-generation.service';

type AuthenticatedRequest = Request & { user: GenerationActor };

function download(file: {
  body: Buffer;
  contentType: string;
  fileName: string;
}) {
  return new StreamableFile(file.body, {
    type: file.contentType,
    disposition: `attachment; filename="${file.fileName}"`,
  });
}
/** Lecturer-owned rewrite, export and sharing of staged drafts. */
@ApiTags('Question generation')
@ApiCookieAuth('access_token')
@UseGuards(JwtGuard, RolesGuard)
@Roles(UserRole.LECTURER)
@Controller('question-generation-batches')
export class GenerationToolsController {
  constructor(private readonly tools: GenerationToolsService) {}

  @Post(':id/items/:itemId/revise')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary:
      'Rewrite one draft with AI (easier, harder, new distractors, standalone); saved as an unapproved edit',
  })
  @ApiResponse({
    status: 200,
    description: 'Updated draft at the next revision',
  })
  @ApiResponse({ status: 409, description: 'Stale revision or not editable' })
  @ApiResponse({ status: 502, description: 'AI returned an invalid question' })
  @ApiResponse({ status: 503, description: 'AI service unavailable' })
  revise(
    @Req() req: AuthenticatedRequest,
    @Param('id', ParseUUIDPipe) id: string,
    @Param('itemId', ParseUUIDPipe) itemId: string,
    @Body() input: unknown,
  ) {
    return this.tools.revise(req.user, id, itemId, input);
  }

  @Get(':id/export')
  @Header('Cache-Control', 'no-store')
  @Header('X-Content-Type-Options', 'nosniff')
  @ApiOperation({ summary: 'Download the non-rejected drafts as .docx or PDF' })
  async export(
    @Req() req: AuthenticatedRequest,
    @Param('id', ParseUUIDPipe) id: string,
    @Query('format') format: string,
    @Query('answers') answers?: string,
  ) {
    return download(
      await this.tools.export(req.user, id, format, answers === 'true'),
    );
  }

  @Post(':id/shares')
  @ApiOperation({
    summary: 'Create a revocable read-only link; token shown once',
  })
  createShare(
    @Req() req: AuthenticatedRequest,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() input: unknown,
  ) {
    return this.tools.createShare(req.user, id, input);
  }

  @Get(':id/shares')
  @ApiOperation({ summary: 'List active share links (no tokens)' })
  listShares(
    @Req() req: AuthenticatedRequest,
    @Param('id', ParseUUIDPipe) id: string,
  ) {
    return this.tools.listShares(req.user, id);
  }

  @Delete(':id/shares/:shareId')
  @HttpCode(HttpStatus.NO_CONTENT)
  @ApiOperation({ summary: 'Revoke a share link' })
  revokeShare(
    @Req() req: AuthenticatedRequest,
    @Param('id', ParseUUIDPipe) id: string,
    @Param('shareId', ParseUUIDPipe) shareId: string,
  ) {
    return this.tools.revokeShare(req.user, id, shareId);
  }
}

/** Unauthenticated, token-gated, read-only view of one shared question set. */
@ApiTags('Question generation')
@Controller('shared-question-sets')
export class SharedQuestionSetController {
  constructor(private readonly tools: GenerationToolsService) {}

  @Get(':token')
  @Header('Cache-Control', 'no-store')
  @Header('Referrer-Policy', 'no-referrer')
  @ApiOperation({ summary: 'Read a shared question set (questions only)' })
  @ApiResponse({ status: 404, description: 'Unknown, expired or revoked link' })
  view(@Param('token') token: string) {
    return this.tools.publicSet(token);
  }

  @Get(':token/export')
  @Header('Cache-Control', 'no-store')
  @Header('X-Content-Type-Options', 'nosniff')
  @ApiOperation({ summary: 'Download a shared question set' })
  async export(@Param('token') token: string, @Query('format') format: string) {
    return download(await this.tools.publicExport(token, format));
  }
}
