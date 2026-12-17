import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  Patch,
  Post,
  Query,
  Req,
  UseGuards,
} from '@nestjs/common';
import {
  ApiBearerAuth,
  ApiOperation,
  ApiResponse,
  ApiTags,
} from '@nestjs/swagger';
import { ExamsService } from './exams.service';
import { CreateExamDto } from './dto/create-exam.dto';
import { UpdateExamDto } from './dto/update-exam.dto';
import { QueryExamDto } from './dto/query-exam.dto';
import { AddExamQuestionDto } from './dto/add-exam-question.dto';
import { CheckDistributionDeltaDto } from './dto/check-distribution-delta.dto';
import { JwtGuard } from '../auth/guards/jwt.guard';
import { RequireExamOwner } from '../common/guards/exam-owner.guard';
import type { Request } from 'express';

@ApiTags('Exams')
@ApiBearerAuth()
@UseGuards(JwtGuard)
@Controller('exams')
export class ExamsController {
  constructor(private readonly examsService: ExamsService) {}

  @Post()
  @ApiOperation({ summary: 'Create a new exam (lecturer_id from JWT)' })
  @ApiResponse({ status: 201, description: 'Exam created successfully.' })
  create(@Req() req: any, @Body() dto: CreateExamDto) {
    return this.examsService.create(req.user.id, dto);
  }

  @Post('distribution-delta/check')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary:
      'Estimate whether a distribution delta is feasible (warning only, does not block saving)',
  })
  @ApiResponse({ status: 200, description: 'Feasibility estimate.' })
  checkDistributionDelta(@Body() dto: CheckDistributionDeltaDto) {
    return this.examsService.checkDistributionDelta(dto);
  }

  @Get()
  @ApiOperation({ summary: 'Get exams with pagination and filters' })
  findAll(@Query() query: QueryExamDto) {
    return this.examsService.findAll(query);
  }

  @Get(':id')
  @ApiOperation({
    summary: 'Get an exam by ID (includes questions, topic, lecturer)',
  })
  @ApiResponse({ status: 404, description: 'Exam not found.' })
  findOne(@Param('id') id: string, @Req() req: Request) {
    return this.examsService.findForViewer(id, req.user);
  }

  @Patch(':id')
  @RequireExamOwner({ resource: 'exam', param: 'id' })
  @ApiOperation({ summary: 'Update an exam' })
  update(@Param('id') id: string, @Body() dto: UpdateExamDto) {
    return this.examsService.update(id, dto);
  }

  @Delete(':id')
  @RequireExamOwner({ resource: 'exam', param: 'id' })
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Soft-delete an exam' })
  remove(@Param('id') id: string) {
    return this.examsService.remove(id);
  }

  // ── Question management ────────────────────────────────────────────────────

  @Post(':id/questions')
  @RequireExamOwner({ resource: 'exam', param: 'id' })
  @ApiOperation({ summary: 'Add a question to the exam' })
  @ApiResponse({ status: 409, description: 'Question already in exam.' })
  addQuestion(@Param('id') id: string, @Body() dto: AddExamQuestionDto) {
    return this.examsService.addQuestion(id, dto.question_id);
  }

  @Delete(':id/questions/:questionId')
  @RequireExamOwner({ resource: 'exam', param: 'id' })
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Remove a question from the exam' })
  @ApiResponse({ status: 404, description: 'Question not found in exam.' })
  removeQuestion(
    @Param('id') id: string,
    @Param('questionId') questionId: string,
  ) {
    return this.examsService.removeQuestion(id, questionId);
  }
}
