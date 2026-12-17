import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Query,
  Req,
  UseGuards,
  UseInterceptors,
  ForbiddenException,
} from '@nestjs/common';
import { SubmissionService } from './submission.service';
import { JwtGuard } from '@/auth/guards/jwt.guard';
import {
  ApiBearerAuth,
  ApiOperation,
  ApiResponse,
  ApiTags,
} from '@nestjs/swagger';
import { StartExamDto } from './dto/start-exam.dto';
import { SubmitQuestionDto } from './dto/submit-question.dto';
import { SubmitExamDto } from './dto/submit-exam.dto';
import { CreateSubmissionDto } from './dto/create-submission.dto';
import { QuerySubmissionDto } from './dto/query-submission.dto';
import { UpdateSubmissionDto } from './dto/update-submission.dto';
import { Request } from 'express';
import { StudentSessionInterceptor } from '@/auth/student-session.interceptor';
import { Roles } from '@/common/decorators/roles.decorator';
import { RolesGuard } from '@/common/guards/roles.guard';
import {
  AuthorizedExamId,
  RequireExamOwner,
} from '@/common/guards/exam-owner.guard';
import { UserRole } from '@prisma/client';

interface AuthenticatedRequest extends Request {
  user: {
    id: string;
    role: UserRole;
    [key: string]: unknown;
  };
}

@ApiTags('Submissions')
@ApiBearerAuth()
@UseGuards(JwtGuard, RolesGuard)
@UseInterceptors(StudentSessionInterceptor)
@Controller('submission')
export class SubmissionController {
  constructor(private readonly submissionService: SubmissionService) {}

  @Post()
  @Roles(UserRole.ADMIN, UserRole.LECTURER)
  @ApiOperation({ summary: 'Create a submission' })
  @ApiResponse({ status: 201, description: 'Submission created successfully.' })
  create(@Body() dto: CreateSubmissionDto) {
    return this.submissionService.create(dto);
  }

  @Get()
  @ApiOperation({ summary: 'Get submissions with pagination and filters' })
  findAll(@Query() query: QuerySubmissionDto) {
    return this.submissionService.findAll(query);
  }

  @Get('exams/:examId/session')
  @ApiOperation({ summary: 'Get active exam session for current student' })
  getExamSession(
    @Param('examId', new ParseUUIDPipe()) examId: string,
    @Req() req: AuthenticatedRequest,
  ) {
    return this.submissionService.getExamSession(examId, req.user.id);
  }

  @HttpCode(HttpStatus.OK)
  @Post('exams/:examId/start')
  @ApiOperation({ summary: 'Start an exam for current student' })
  startExamForUser(
    @Param('examId', new ParseUUIDPipe()) examId: string,
    @Req() req: AuthenticatedRequest,
  ) {
    return this.submissionService.startExamForUser(examId, req.user.id);
  }

  @Get(':id')
  @ApiOperation({ summary: 'Get a submission by ID' })
  @ApiResponse({ status: 404, description: 'Submission not found.' })
  findOne(
    @Param('id', new ParseUUIDPipe()) id: string,
    @Req() req: AuthenticatedRequest,
  ) {
    return this.submissionService.findForViewer(id, req.user);
  }

  @Patch(':id')
  @RequireExamOwner({
    resource: 'submission',
    param: 'id',
    destination: 'exam_id',
  })
  @ApiOperation({ summary: 'Update a submission' })
  update(
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body() dto: UpdateSubmissionDto,
    @AuthorizedExamId() authorizedExamId: string,
  ) {
    return this.submissionService.update(id, dto, authorizedExamId);
  }

  @Delete(':id')
  @RequireExamOwner({ resource: 'submission', param: 'id' })
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Soft-delete a submission' })
  remove(
    @Param('id', new ParseUUIDPipe()) id: string,
    @AuthorizedExamId() authorizedExamId: string,
  ) {
    return this.submissionService.remove(id, authorizedExamId);
  }

  @HttpCode(HttpStatus.OK)
  @Post('/start-exam')
  @ApiOperation({ summary: 'Start an exam' })
  @ApiResponse({ status: 200, description: 'Exam started successfully.' })
  @ApiResponse({ status: 401, description: 'Unauthorized - No valid token' })
  async startExam(
    @Body() startExamDto: StartExamDto,
    @Req() req: AuthenticatedRequest,
  ) {
    if (startExamDto.studentId !== req.user.id) throw new ForbiddenException();
    return this.submissionService.startExam(startExamDto);
  }

  @HttpCode(HttpStatus.OK)
  @Post('/submit-by-question')
  @ApiOperation({ summary: 'Submit a question of exam' })
  @ApiResponse({ status: 200, description: 'Question submitted successfully.' })
  @ApiResponse({ status: 401, description: 'Unauthorized - No valid token' })
  async submitQuestion(
    @Body() submitQuestionDto: SubmitQuestionDto,
    @Req() req: AuthenticatedRequest,
  ) {
    return this.submissionService.submitByQuestion(
      submitQuestionDto,
      req.user.id,
    );
  }

  @HttpCode(HttpStatus.OK)
  @Post('/submit-exam')
  @ApiOperation({ summary: 'Submit an exam' })
  @ApiResponse({ status: 200, description: 'Exam submitted successfully.' })
  @ApiResponse({ status: 401, description: 'Unauthorized - No valid token' })
  async submitExam(
    @Body() submitExamDto: SubmitExamDto,
    @Req() req: AuthenticatedRequest,
  ) {
    return this.submissionService.submitByExam(submitExamDto, req.user.id);
  }
}
