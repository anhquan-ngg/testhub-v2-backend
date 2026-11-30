import { Test } from '@nestjs/testing';
import { ServiceUnavailableException } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { KnowledgePlanService } from './knowledge-plan.service';
import { KnowledgePlanRepository } from './knowledge-plan.repository';
import { DocumentRepository } from '../learning-documents/document.repository';
import { DocumentGenerationService } from './document-generation.service';
import { RagClient } from '../learning-documents/rag-client.service';
import type { ContentMap, PlanMatrix } from './knowledge-plan.contract';
import {
  observePlanSource,
  planSourceTimeout,
  PlanSourceState,
} from './knowledge-plan-progress';

describe('Knowledge plan source preparation and explicit confirmation', () => {
  const owner = randomUUID(),
    id = randomUUID(),
    topic = randomUUID(),
    version = randomUUID(),
    document = randomUUID(),
    index = randomUUID(),
    profile = 'f'.repeat(64);
  const units = [
    { kind: 'PAGE' as const, position: 1 },
    { kind: 'PAGE' as const, position: 2 },
  ];
  const map: ContentMap = {
    contract_version: 'knowledge-outline.v1',
    index_id: index,
    document_id: document,
    version_id: version,
    source_sha256: 'a'.repeat(64),
    source_units: units,
    warnings: ['REVIEW_CONTENT_MAP'],
    nodes: units.map((unit, i) => ({
      id: randomUUID(),
      parent_id: null,
      name: `Topic ${i}`,
      source_units: [unit],
      origin: 'HEADING',
      evidence: `Chapter ${i}`,
    })),
  };
  let service: KnowledgePlanService;
  let plan: {
    id: string;
    created_by: string;
    topic_id: string;
    source_version_id: string;
    created_at: Date;
    preparation_started_at: Date;
    source_progress_at: Date;
    source_checkpoint: unknown;
    status: string;
    revision: number;
    question_configs: object[];
    content_map: ContentMap | null;
    matrix: PlanMatrix | null;
    error_code?: string | null;
  };
  const repository = {
    due: jest.fn(),
    claim: jest.fn(),
    finish: jest.fn(),
    owned: jest.fn(),
    get: jest.fn(),
    matches: jest.fn(),
    edit: jest.fn(),
    create: jest.fn(),
    retry: jest.fn(),
    checkpoint: jest.fn(),
  };
  const documents = { source: jest.fn() },
    sources = { prepare: jest.fn(), inspect: jest.fn() },
    client = { enabled: true, outline: jest.fn(), evidenceCheck: jest.fn() };
  beforeEach(async () => {
    jest.resetAllMocks();
    client.enabled = true;
    plan = {
      id,
      created_by: owner,
      topic_id: topic,
      source_version_id: version,
      created_at: new Date(),
      preparation_started_at: new Date(),
      source_progress_at: new Date(),
      source_checkpoint: null,
      status: 'WAITING_SOURCE',
      revision: 1,
      question_configs: [
        {
          question_type: 'SINGLE_CHOICE',
          question_format: 'KNOWLEDGE',
          count: 3,
        },
      ],
      content_map: null,
      matrix: null,
    };
    repository.due.mockResolvedValue([{ id, created_by: owner }]);
    repository.claim.mockResolvedValue(randomUUID());
    repository.owned.mockImplementation(() => Promise.resolve(plan));
    repository.get.mockImplementation(() => Promise.resolve(plan));
    repository.matches.mockResolvedValue([]);
    repository.checkpoint.mockImplementation(
      (_owner, _id, _token, state?: PlanSourceState) => {
        const observed = state
          ? observePlanSource(plan.source_checkpoint, state)
          : null;
        const now = new Date(Date.now());
        const progressAt = observed?.advanced ? now : plan.source_progress_at;
        const code = planSourceTimeout({
          ...plan,
          source_progress_at: progressAt,
        });
        if (code) {
          plan.status = 'FAILED';
          plan.error_code = code;
          return Promise.resolve(false);
        }
        if (observed) {
          plan.source_checkpoint = observed.checkpoint;
          plan.source_progress_at = progressAt;
        }
        return Promise.resolve(true);
      },
    );
    repository.finish.mockImplementation(
      (_id, _token, _owner, data: object) => {
        Object.assign(plan, data);
        return Promise.resolve({ count: 1 });
      },
    );
    repository.edit.mockImplementation(
      (_owner, _id, _revision, matrix: PlanMatrix, approve = false) => {
        plan.matrix = matrix;
        plan.status = approve ? 'APPROVED' : 'REVIEW_REQUIRED';
        plan.revision++;
        return Promise.resolve(plan);
      },
    );
    documents.source.mockResolvedValue({
      id: version,
      document_id: document,
      source_sha256: 'a'.repeat(64),
      quality: {
        total_units: 2,
        text_units: 2,
        ocr_suspected_units: [],
        blank_units: [],
        ocr_units: [],
        ocr_candidate_units: [2],
        ocr_pages: [{ position: 2, status: 'COMPLETED', reason: null }],
      },
      document: { topic_id: topic, chapter_id: null, title: 'Book' },
    });
    const readyState = {
      ready: true,
      stage: 'READY',
      index: {
        id: index,
        profile_id: profile,
        status: 'READY',
        completed_chunks: 10,
        chunk_count: 10,
        error_code: null,
      },
    };
    sources.inspect.mockResolvedValue(readyState);
    sources.prepare.mockResolvedValue(readyState);
    client.outline.mockResolvedValue(map);
    client.evidenceCheck.mockImplementation(
      (body: { index_id: string; items: Array<{ id: string }> }) =>
        Promise.resolve({
          contract_version: 'knowledge-evidence-check.v1',
          index_id: body.index_id,
          items: body.items.map((item) => ({
            id: item.id,
            status: 'OK',
            body_chars: 900,
            unit_count: 1,
            substantive_chars: 850,
            fact_count: 5,
          })),
        }),
    );
    const module = await Test.createTestingModule({
      providers: [
        KnowledgePlanService,
        { provide: KnowledgePlanRepository, useValue: repository },
        { provide: DocumentRepository, useValue: documents },
        { provide: DocumentGenerationService, useValue: sources },
        { provide: RagClient, useValue: client },
      ],
    }).compile();
    service = module.get(KnowledgePlanService);
  });
  it('creates a source-wide editable proposal and pins source identity before any generation', async () => {
    await service.prepareDue();
    expect(plan.status).toBe('REVIEW_REQUIRED');
    expect(plan.content_map?.source_units).toEqual(units);
    expect(plan.matrix?.nodes).toHaveLength(2);
    expect(
      plan.matrix?.rows.reduce((sum, row) => sum + row.counts.KNOWLEDGE, 0),
    ).toBe(3);
    expect(client.outline).toHaveBeenCalledWith({
      owner_id: owner,
      index_id: index,
      profile_id: profile,
      title: 'Book',
    });
    expect(repository.finish).toHaveBeenCalledWith(
      id,
      expect.any(String),
      owner,
      expect.objectContaining({
        source_index_id: index,
        source_profile_id: profile,
        source_sha256: 'a'.repeat(64),
      }),
    );
    expect(repository.edit).not.toHaveBeenCalled();
  });
  it('rejects missing consent, raw string revisions, cycles and sources outside the document', async () => {
    await expect(
      service.create(
        owner,
        {
          topic_id: topic,
          version_id: version,
          question_configs: plan.question_configs,
          external_processing_consent: false,
        },
        randomUUID(),
      ),
    ).rejects.toThrow();
    expect(repository.create).not.toHaveBeenCalled();
    await service.prepareDue();
    await expect(
      service.approve(owner, id, { revision: '1' }),
    ).rejects.toThrow();
    const matrix = structuredClone(plan.matrix);
    if (!matrix) throw new Error('Fixture matrix missing');
    matrix.nodes[0].parent_id = matrix.nodes[0].id;
    await expect(
      service.edit(owner, id, { revision: 1, matrix }),
    ).rejects.toThrow();
    matrix.nodes[0].parent_id = null;
    matrix.nodes[0].source_units = [{ kind: 'PAGE', position: 99 }];
    matrix.rows[0].source_units = matrix.nodes[0].source_units;
    await expect(
      service.edit(owner, id, { revision: 1, matrix }),
    ).rejects.toThrow();
    expect(repository.edit).not.toHaveBeenCalled();
  });
  it('requires confirmation then freezes the saved revision without bank chapter IDs', async () => {
    await service.prepareDue();
    await expect(
      service.generation(owner, id, { revision: 1 }),
    ).rejects.toThrow();
    const approved = await service.approve(owner, id, { revision: 1 });
    expect(approved.status).toBe('APPROVED');
    const result = await service.generation(owner, id, { revision: 2 });
    expect(result.command.chapter_id).toBeNull();
    expect(result.command.plan_id).toBe(id);
    expect(
      result.snapshot.items.every((item) =>
        map.nodes.some((node) => node.id === item.node_id),
      ),
    ).toBe(true);
    await expect(
      service.generation(owner, id, { revision: 1 }),
    ).rejects.toThrow();
    if (plan.matrix) plan.matrix.nodes[0].name = 'Later change';
    expect(result.snapshot.nodes[0].name).toBe('Topic 0');
    expect(repository.edit).toHaveBeenCalledTimes(1);
  });
  it.each([
    'NO_TEXT',
    'THIN_TEXT',
    'TITLE_ONLY',
    'OCR_INCOMPLETE',
    'INSUFFICIENT_DEPTH',
    'SOURCE_MISSING',
  ])('blocks approval for every non-OK evidence status: %s', async (status) => {
    await service.prepareDue();
    const rowId = plan.matrix?.rows[0].id;
    client.evidenceCheck.mockImplementationOnce(
      (body: { index_id: string; items: Array<{ id: string }> }) =>
        Promise.resolve({
          contract_version: 'knowledge-evidence-check.v1',
          index_id: body.index_id,
          items: body.items.map((item, position) => ({
            id: item.id,
            status: position === 0 ? status : 'OK',
            body_chars: 12,
            unit_count: 1,
            substantive_chars: 0,
            fact_count: 0,
          })),
        }),
    );
    await expect(
      service.approve(owner, id, { revision: 1 }),
    ).rejects.toMatchObject({
      response: {
        code: 'PLAN_EVIDENCE_INSUFFICIENT',
        details: [
          expect.objectContaining({ row_id: rowId, status, fact_count: 0 }),
        ],
      },
    });
    expect(repository.edit).not.toHaveBeenCalled();
  });
  it('checks legacy null-quality evidence with empty OCR metadata before approval', async () => {
    await service.prepareDue();
    const source = (await documents.source()) as Record<string, unknown>;
    documents.source.mockResolvedValueOnce({ ...source, quality: null });
    await expect(
      service.approve(owner, id, { revision: 1 }),
    ).resolves.toMatchObject({
      status: 'APPROVED',
    });
    expect(client.evidenceCheck).toHaveBeenCalledWith(
      expect.objectContaining({
        ocr_candidate_units: [],
        ocr_pages: [],
      }),
    );
    expect(repository.edit).toHaveBeenCalledTimes(1);
  });
  it('still rejects insufficient evidence when legacy quality is null', async () => {
    await service.prepareDue();
    const source = (await documents.source()) as Record<string, unknown>;
    documents.source.mockResolvedValueOnce({ ...source, quality: null });
    client.evidenceCheck.mockImplementationOnce(
      (body: { index_id: string; items: Array<{ id: string }> }) =>
        Promise.resolve({
          contract_version: 'knowledge-evidence-check.v1',
          index_id: body.index_id,
          items: body.items.map((item) => ({
            id: item.id,
            status: 'NO_TEXT',
            body_chars: 0,
            unit_count: 0,
          })),
        }),
    );
    await expect(
      service.approve(owner, id, { revision: 1 }),
    ).rejects.toMatchObject({
      response: { code: 'PLAN_EVIDENCE_INSUFFICIENT' },
    });
    expect(repository.edit).not.toHaveBeenCalled();
  });
  it('fails closed when the checker or pinned extraction is unavailable, without changing the plan', async () => {
    await service.prepareDue();
    client.evidenceCheck.mockRejectedValueOnce(new Error('down'));
    await expect(
      service.approve(owner, id, { revision: 1 }),
    ).rejects.toMatchObject({
      response: { code: 'PLAN_EVIDENCE_CHECK_UNAVAILABLE', retryable: true },
    });
    documents.source.mockResolvedValueOnce(null);
    await expect(
      service.approve(owner, id, { revision: 1 }),
    ).rejects.toMatchObject({
      response: { code: 'PLAN_EVIDENCE_CHECK_UNAVAILABLE' },
    });
    expect(repository.edit).not.toHaveBeenCalled();
    expect(plan.revision).toBe(1);
  });
  it('checks the highest requested cognition and owned pinned OCR metadata before approval', async () => {
    await service.prepareDue();
    if (!plan.matrix) throw new Error('Fixture matrix missing');
    const row = plan.matrix.rows[0];
    for (const each of plan.matrix.rows) {
      each.question_type = 'MULTIPLE_CHOICE';
      each.counts.APPLYING = each.counts.KNOWLEDGE;
      each.counts.KNOWLEDGE = 0;
    }
    plan.question_configs = [
      {
        question_type: 'MULTIPLE_CHOICE',
        question_format: 'APPLYING',
        count: 3,
      },
    ];
    await service.approve(owner, id, { revision: 1 });
    expect(documents.source).toHaveBeenLastCalledWith(owner, version);
    expect(client.evidenceCheck).toHaveBeenCalledWith(
      expect.objectContaining({
        ocr_candidate_units: [2],
        ocr_pages: [{ position: 2, status: 'COMPLETED', reason: null }],
      }),
    );
    const [request] = client.evidenceCheck.mock.lastCall as unknown as [
      Record<string, unknown>,
    ];
    expect(request.items).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: expect.stringContaining(row.id),
          question_type: 'MULTIPLE_CHOICE',
          question_format: 'APPLYING',
          objective: expect.any(String),
          knowledge_title: expect.any(String),
        }),
      ]),
    );
  });
  const total = (matrix: PlanMatrix | null) =>
    matrix?.rows.reduce(
      (sum, row) =>
        sum +
        row.counts.KNOWLEDGE +
        row.counts.UNDERSTANDING +
        row.counts.APPLYING +
        row.counts.ADVANCED,
      0,
    );
  it('rebuilds the matrix to the batch size after chapters were deleted or added, and clears approval', async () => {
    await service.prepareDue();
    await service.approve(owner, id, { revision: 1 });
    const nodes = [
      ...map.nodes.slice(0, 1),
      {
        id: randomUUID(),
        parent_id: null,
        name: 'New chapter',
        source_units: [units[1]],
      },
    ].map(({ id, parent_id, name, source_units }) => ({
      id,
      parent_id,
      name,
      source_units,
    }));
    const kept = nodes.slice(0, 1);
    const result = await service.rebuildMatrix(owner, id, {
      revision: plan.revision,
      nodes: kept,
    });
    expect(result.status).toBe('REVIEW_REQUIRED');
    expect(result.target_total).toBe(3);
    expect(plan.matrix?.nodes).toHaveLength(1);
    expect(total(plan.matrix)).toBe(3);
    expect(plan.matrix?.rows.every((row) => row.node_id === kept[0].id)).toBe(
      true,
    );
    await service.rebuildMatrix(owner, id, {
      revision: plan.revision,
      nodes,
    });
    expect(total(plan.matrix)).toBe(3);
    expect(plan.matrix?.nodes).toHaveLength(2);
  });
  it('rejects rebuilds from invalid trees, foreign sources or non-editable plans', async () => {
    await service.prepareDue();
    const [a, b] = map.nodes.map(({ id, parent_id, name, source_units }) => ({
      id,
      parent_id,
      name,
      source_units,
    }));
    const revision = plan.revision;
    await expect(
      service.rebuildMatrix(owner, id, {
        revision,
        nodes: [{ ...a, parent_id: a.id }],
      }),
    ).rejects.toThrow();
    await expect(
      service.rebuildMatrix(owner, id, {
        revision,
        nodes: [a, { ...b, name: a.name }],
      }),
    ).rejects.toThrow();
    await expect(
      service.rebuildMatrix(owner, id, {
        revision,
        nodes: [{ ...a, source_units: [{ kind: 'PAGE', position: 99 }] }],
      }),
    ).rejects.toThrow();
    await expect(
      service.rebuildMatrix(owner, id, { revision, nodes: [] }),
    ).rejects.toThrow();
    plan.status = 'GENERATING';
    await expect(
      service.rebuildMatrix(owner, id, { revision, nodes: [a] }),
    ).rejects.toThrow();
    expect(repository.edit).not.toHaveBeenCalled();
  });
  it('refuses to approve or generate a matrix that no longer adds up to the batch', async () => {
    await service.prepareDue();
    if (!plan.matrix) throw new Error('Fixture matrix missing');
    plan.matrix.rows[0].counts.KNOWLEDGE += 1;
    await expect(
      service.approve(owner, id, { revision: plan.revision }),
    ).rejects.toThrow('PLAN_MATRIX_TOTAL_MISMATCH');
    expect(repository.edit).not.toHaveBeenCalled();
    plan.status = 'APPROVED';
    await expect(
      service.generation(owner, id, { revision: plan.revision }),
    ).rejects.toThrow('PLAN_MATRIX_TOTAL_MISMATCH');
  });
  it('defers retryable source failures and fails an outline for a different immutable version', async () => {
    sources.prepare.mockRejectedValueOnce(
      new ServiceUnavailableException('Temporary dependency outage'),
    );
    await service.prepareDue();
    expect(plan.status).toBe('WAITING_SOURCE');
    client.outline.mockResolvedValue({ ...map, version_id: randomUUID() });
    await service.prepareDue();
    expect(plan.status).toBe('FAILED');
    expect(plan.matrix).toBeNull();
  });
  it('rejects an outline from a different index even for the same immutable source', async () => {
    client.outline.mockResolvedValue({ ...map, index_id: randomUUID() });
    await service.prepareDue();
    expect(plan.status).toBe('FAILED');
    expect(plan.matrix).toBeNull();
  });
  it('releases preparation when the authorized index stops being ready during outlining', async () => {
    client.outline.mockImplementation(() => {
      sources.inspect.mockResolvedValue({
        ready: false,
        stage: 'INDEXING',
        index: {
          id: index,
          profile_id: profile,
          status: 'QUEUED',
          completed_chunks: 16,
          chunk_count: 349,
        },
      });
      return Promise.resolve(map);
    });
    await service.prepareDue();
    expect(plan.status).toBe('WAITING_SOURCE');
    expect(plan.matrix).toBeNull();
  });
  it('disambiguates duplicate sibling names instead of failing the plan', async () => {
    client.outline.mockResolvedValue({
      ...map,
      nodes: map.nodes.map((node) => ({ ...node, name: 'Normalization' })),
    });
    await service.prepareDue();
    expect(plan.status).toBe('REVIEW_REQUIRED');
    const names = plan.matrix?.nodes.map((node) => node.name.toLowerCase());
    expect(new Set(names).size).toBe(2);
    expect(names?.every((name) => name.startsWith('normalization'))).toBe(true);
  });
  it('reports an unusable outline as PLAN_OUTLINE_INVALID, not a source failure', async () => {
    client.outline.mockResolvedValue({
      ...map,
      nodes: map.nodes.map((node) => ({ ...node, parent_id: randomUUID() })),
    });
    await service.prepareDue();
    expect(plan.status).toBe('FAILED');
    expect(plan.error_code).toBe('PLAN_OUTLINE_INVALID');
  });
  it('re-queues only a FAILED plan on an explicit retry', async () => {
    repository.retry.mockResolvedValue({ count: 1 });
    plan.status = 'FAILED';
    plan.error_code = 'PLAN_OUTLINE_INVALID';
    await service.retry(owner, id);
    expect(repository.retry).toHaveBeenCalledWith(owner, id);
    plan.status = 'REVIEW_REQUIRED';
    await expect(service.retry(owner, id)).rejects.toThrow(
      'PLAN_NOT_RETRYABLE',
    );
    plan.status = 'FAILED';
    plan.error_code = 'PLAN_SCOPE_REVOKED';
    await expect(service.retry(owner, id)).rejects.toThrow(
      'PLAN_NOT_RETRYABLE',
    );
    expect(repository.retry).toHaveBeenCalledTimes(1);
  });
  afterEach(() => jest.restoreAllMocks());

  function waitingIndex(completed = 16) {
    const state = {
      ready: false,
      stage: 'INDEXING' as const,
      index: {
        id: index,
        profile_id: profile,
        status: 'QUEUED',
        completed_chunks: completed,
        chunk_count: 500,
        error_code: null,
      },
    };
    sources.inspect.mockResolvedValue(state);
    sources.prepare.mockResolvedValue(state);
    return state;
  }

  it('survives more than twenty total minutes while completed chunks measurably increase', async () => {
    let time = Date.now();
    jest.spyOn(Date, 'now').mockImplementation(() => time);
    waitingIndex(16);
    await service.prepareDue();
    for (const completed of [32, 48, 64]) {
      time += 10 * 60_000;
      waitingIndex(completed);
      await service.prepareDue();
      expect(plan.status).toBe('WAITING_SOURCE');
    }
    expect(plan.source_progress_at.getTime()).toBe(time);
    expect(client.outline).not.toHaveBeenCalled();
  });

  it('fails after twenty minutes without measurable progress despite successful polls and retries', async () => {
    let time = Date.now();
    jest.spyOn(Date, 'now').mockImplementation(() => time);
    const state = waitingIndex();
    await service.prepareDue();
    const lastProgress = plan.source_progress_at.getTime();
    for (let minute = 1; minute <= 19; minute++) {
      time += 60_000;
      state.index.error_code = null;
      await service.prepareDue();
    }
    expect(plan.source_progress_at.getTime()).toBe(lastProgress);
    sources.prepare.mockRejectedValue(new ServiceUnavailableException('retry'));
    sources.inspect.mockRejectedValue(new ServiceUnavailableException('retry'));
    time += 60_000;
    await service.prepareDue();
    expect(plan.error_code).toBe('PLAN_SOURCE_TIMEOUT');
    expect(client.outline).not.toHaveBeenCalled();
  });

  it('enforces sixty minutes even when the index is still advancing or dependencies keep failing', async () => {
    let time = Date.now();
    jest.spyOn(Date, 'now').mockImplementation(() => time);
    for (let minute = 0; minute <= 60; minute += 10) {
      waitingIndex(minute + 1);
      await service.prepareDue();
      if (minute < 60) time += 10 * 60_000;
    }
    expect(plan.status).toBe('FAILED');
    expect(plan.error_code).toBe('PLAN_SOURCE_TOTAL_TIMEOUT');
    sources.inspect.mockRejectedValue(
      new ServiceUnavailableException('outage'),
    );
    await service.prepareDue();
    expect(plan.error_code).toBe('PLAN_SOURCE_TOTAL_TIMEOUT');
  });

  it('checks the hard cap again after a successful outline and never publishes late results', async () => {
    let time = Date.now();
    plan.preparation_started_at = new Date(time - 59 * 60_000);
    jest.spyOn(Date, 'now').mockImplementation(() => time);
    client.outline.mockImplementation(() => {
      time += 2 * 60_000;
      return Promise.resolve(map);
    });
    await service.prepareDue();
    expect(plan.error_code).toBe('PLAN_SOURCE_TOTAL_TIMEOUT');
    expect(plan.matrix).toBeNull();
  });

  it('does not start preparation when a durable execution checkpoint rejects the worker', async () => {
    repository.checkpoint.mockResolvedValue(false);
    await service.prepareDue();
    expect(sources.prepare).not.toHaveBeenCalled();
    expect(client.outline).not.toHaveBeenCalled();
    expect(repository.finish).not.toHaveBeenCalled();
  });
});
