import { createHash, randomUUID } from 'node:crypto';
import { DocumentGenerationService } from './document-generation.service';
import { DocumentRepository } from '../learning-documents/document.repository';
import { RagRepository } from '../learning-documents/rag.repository';
import { RagService } from '../learning-documents/rag.service';
import { RagClient } from '../learning-documents/rag-client.service';
import { readContractFixture } from './fixtures/contract-fixture';
import { DocumentProcessingError } from '../learning-documents/document-client.service';
import { GenerationEvidenceDetails } from './generation-evidence.contract';

describe('Document generation authorization and preparation', () => {
  const fixture = readContractFixture();
  const version = randomUUID(),
    indexId = randomUUID(),
    document = randomUUID();
  const source = {
    id: version,
    document_id: document,
    source_sha256: 'a'.repeat(64),
    status: 'EXTRACTED',
    consented_at: new Date(),
    document: {
      topic_id: fixture.command.topic_id,
      chapter_id: fixture.command.chapter_id,
      title: 'Stack',
    },
  };
  const index = { id: indexId, profile_id: 'b'.repeat(64), status: 'READY' };
  const input = {
    created_by: 'owner',
    topic_id: fixture.command.topic_id,
    chapter_id: fixture.command.chapter_id,
    source_version_id: version,
    source_index_id: indexId,
    source_profile_id: index.profile_id,
    source_query: 'Stack',
    question_configs: fixture.command.question_configs,
  };
  let documents: { source: jest.Mock };
  let indexes: { forVersion: jest.Mock };
  let rag: { start: jest.Mock };
  let client: { enabled: boolean; generate: jest.Mock };
  let service: DocumentGenerationService;
  beforeEach(() => {
    documents = { source: jest.fn().mockResolvedValue(source) };
    indexes = { forVersion: jest.fn().mockResolvedValue(index) };
    rag = { start: jest.fn().mockResolvedValue(index) };
    const text = 'A stack uses LIFO.';
    const chunk = {
      index_id: indexId,
      version_id: version,
      document_id: document,
      source_sha256: source.source_sha256,
      text,
      text_sha256: createHash('sha256').update(text).digest('hex'),
    };
    client = {
      enabled: true,
      generate: jest.fn().mockResolvedValue({
        profile_id: index.profile_id,
        questions: [
          {
            ...fixture.internal_response.questions[0],
            citations: [{ chunk, quote: 'LIFO' }],
          },
        ],
      }),
    };
    service = new DocumentGenerationService(
      documents as unknown as DocumentRepository,
      indexes as unknown as RagRepository,
      rag as unknown as RagService,
      client as unknown as RagClient,
    );
  });
  it('rejects foreign sources, mismatched targets and OCR before model calls', async () => {
    for (const candidate of [
      null,
      { ...source, document: { ...source.document, chapter_id: randomUUID() } },
      { ...source, status: 'OCR_REQUIRED' },
      { ...source, status: 'PARTIAL', partial_confirmed_at: null },
      { ...source, status: 'UPLOADING' },
    ]) {
      documents.source.mockResolvedValue(candidate);
      await expect(
        service.authorize('owner', {
          ...fixture.command,
          source: { mode: 'document', version_id: version, query: '' },
        }),
      ).rejects.toBeDefined();
    }
    expect(client.generate).not.toHaveBeenCalled();
    expect(rag.start).not.toHaveBeenCalled();
  });
  it('accepts a PARTIAL source only after the lecturer confirmed it', async () => {
    documents.source.mockResolvedValue({
      ...source,
      status: 'PARTIAL',
      partial_confirmed_at: new Date(),
    });
    await expect(
      service.authorize('owner', {
        ...fixture.command,
        source: { mode: 'document', version_id: version, query: '' },
      }),
    ).resolves.toBeDefined();
  });
  it('waits for extraction without queueing embeddings or invoking generation', async () => {
    documents.source.mockResolvedValue({ ...source, status: 'PROCESSING' });
    expect((await service.prepare(input)).stage).toBe('EXTRACTING');
    expect(rag.start).not.toHaveBeenCalled();
    expect(client.generate).not.toHaveBeenCalled();
  });
  it('pins one index/profile and never silently replaces it while polling', async () => {
    expect(
      (await service.prepare({ ...input, source_index_id: null })).index?.id,
    ).toBe(indexId);
    expect(rag.start).toHaveBeenCalledTimes(1);
    rag.start.mockClear();
    expect((await service.prepare(input)).ready).toBe(true);
    expect(rag.start).not.toHaveBeenCalled();
  });
  it('inspects live pinned counters without starting work, including retryable index failures', async () => {
    expect(await service.inspect({ ...input, source_index_id: null })).toEqual({
      ready: false,
      stage: 'INDEXING',
      index: null,
    });
    indexes.forVersion.mockResolvedValue({
      ...index,
      status: 'FAILED',
      completed_chunks: 176,
      chunk_count: 349,
    });
    expect(await service.inspect(input)).toMatchObject({
      ready: false,
      stage: 'INDEXING',
      index: { completed_chunks: 176, chunk_count: 349 },
    });
    expect(rag.start).not.toHaveBeenCalled();
    expect(client.generate).not.toHaveBeenCalled();
  });
  it.each(['inspect', 'prepare'] as const)(
    'rejects a changed pinned profile in %s before any job or model call',
    async (method) => {
      indexes.forVersion.mockResolvedValue({ ...index, profile_id: 'other' });
      await expect(service[method](input)).rejects.toMatchObject({
        code: 'AI_DOCUMENT_SOURCE_INVALID',
      });
      expect(rag.start).not.toHaveBeenCalled();
      expect(client.generate).not.toHaveBeenCalled();
    },
  );
  it.each([
    ['RAG_INSUFFICIENT_EVIDENCE', 'AI_INSUFFICIENT_EVIDENCE'],
    ['RAG_PLAN_ITEM_INSUFFICIENT_CONTEXT', 'AI_INSUFFICIENT_EVIDENCE'],
    ['RAG_INSUFFICIENT_CONTEXT', 'AI_INSUFFICIENT_EVIDENCE'],
    ['RAG_OUTPUT_INVALID', 'AI_OUTPUT_INVALID'],
    ['RAG_DEADLINE', 'AI_SERVICE_TIMEOUT'],
    ['RAG_GENERATION_TIMEOUT', 'AI_SERVICE_TIMEOUT'],
    ['RAG_SERVICE_FAILED', 'AI_SERVICE_FAILED'],
    ['RAG_EMBEDDING_QUOTA_EXHAUSTED', 'AI_EMBEDDING_QUOTA_EXHAUSTED'],
  ])(
    'maps %s to %s without changing gateway status or invoking again',
    async (upstream, code) => {
      const details: GenerationEvidenceDetails = {
        issues: [{ slot: 1, reason: 'NO_RETRIEVED_CONTEXT' }],
      };
      client.generate.mockRejectedValue(
        new DocumentProcessingError(upstream, false, details),
      );
      await expect(service.generate(input, 'Data')).rejects.toMatchObject({
        code,
        status: 502,
        evidenceDetails:
          upstream === 'RAG_INSUFFICIENT_EVIDENCE' ? details : undefined,
      });
      expect(client.generate).toHaveBeenCalledTimes(1);
    },
  );

  it.each([true, false])(
    'preserves the upstream storage retry phase guarantee (%s)',
    async (retryable) => {
      client.generate.mockRejectedValue(
        new DocumentProcessingError('RAG_STORAGE_UNAVAILABLE', retryable),
      );
      await expect(service.generate(input, 'Data')).rejects.toMatchObject({
        code: 'AI_SERVICE_FAILED',
        retryable,
      });
      expect(client.generate).toHaveBeenCalledTimes(1);
    },
  );

  it('revalidates evidence slots against the actual command before propagation', async () => {
    const count = input.question_configs.reduce(
      (sum, row) => sum + row.count,
      0,
    );
    client.generate.mockRejectedValue(
      new DocumentProcessingError('RAG_INSUFFICIENT_EVIDENCE', false, {
        issues: [{ slot: count + 1, reason: 'INSUFFICIENT_EVIDENCE' }],
      }),
    );
    await expect(service.generate(input, 'Data')).rejects.toMatchObject({
      code: 'AI_INSUFFICIENT_EVIDENCE',
      evidenceDetails: undefined,
    });
  });

  it.each([false, true])(
    'forwards style options to RAG (planned=%s)',
    async (planned) => {
      const nodeId = randomUUID();
      const units = [{ kind: 'PAGE', position: 1 }];
      const planItem = {
        ...input.question_configs[0],
        id: 'item',
        knowledge_title: 'Stack',
        objective: 'Explain LIFO',
        source_units: units,
      };
      const options = {
        output_language: 'en',
        reading_level: 'BASIC',
      } as const;
      if (planned)
        client.generate.mockRejectedValueOnce(
          new Error('Captured RAG request'),
        );
      const result = service.generate(
        {
          ...input,
          generation_options: options,
          ...(planned
            ? {
                chapter_id: null,
                plan_snapshot: {
                  plan_id: randomUUID(),
                  revision: 1,
                  nodes: [
                    {
                      id: nodeId,
                      parent_id: null,
                      name: 'Stack',
                      source_units: units,
                    },
                  ],
                  items: [{ ...planItem, node_id: nodeId }],
                },
              }
            : {}),
        },
        'Stack',
      );
      if (planned) await expect(result).rejects.toThrow('Captured RAG request');
      else await expect(result).resolves.toBeDefined();
      expect(client.generate).toHaveBeenCalledWith(
        expect.objectContaining({
          generation_options: options,
          ...(planned ? { plan_items: [planItem] } : {}),
        }),
      );
      if (!planned) {
        const [body] = client.generate.mock.calls[0] as [unknown];
        expect(body).not.toHaveProperty('plan_items');
      }
    },
  );

  it('retains evidence separately from editable bank-shaped JSON', async () => {
    const result = await service.generate(input, 'Data structures');
    expect(result.questions[0]).toEqual(fixture.internal_response.questions[0]);
    expect(result.provenance[0].quality_status).toBe('UNASSESSED');
    expect(result.provenance[0].citations[0].quote).toBe('LIFO');
    expect(documents.source).toHaveBeenCalledTimes(2);
  });
  it('rejects late results after document revocation and modified evidence', async () => {
    documents.source.mockResolvedValueOnce(source).mockResolvedValueOnce(null);
    await expect(service.generate(input, 'Data')).rejects.toMatchObject({
      code: 'AI_DOCUMENT_SOURCE_INVALID',
    });
    documents.source.mockResolvedValue(source);
    const returned = (await client.generate()) as {
      questions: { citations: { chunk: { source_sha256: string } }[] }[];
    };
    returned.questions[0].citations[0].chunk.source_sha256 = 'c'.repeat(64);
    await expect(service.generate(input, 'Data')).rejects.toMatchObject({
      code: 'AI_OUTPUT_INVALID',
    });
  });
});
