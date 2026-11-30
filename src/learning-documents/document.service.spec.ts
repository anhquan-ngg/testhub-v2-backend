import { ConflictException, NotFoundException } from '@nestjs/common';
import { createHash } from 'node:crypto';
import { DocumentService } from './document.service';
import { DocumentRepository } from './document.repository';
import { S3Service } from '../s3/s3.service';
import { DocumentClient } from './document-client.service';
import { extractionSchema, uploadDocumentSchema } from './document.contract';

describe('Document upload and source boundaries', () => {
  const bytes = Buffer.from('%PDF-1.7 fixture');
  const hash = createHash('sha256').update(bytes).digest('hex');
  let repository: { version: jest.Mock; complete: jest.Mock };
  let storage: { getBoundedObject: jest.Mock; putBoundedObject: jest.Mock };
  let service: DocumentService;
  beforeEach(() => {
    repository = {
      version: jest.fn().mockResolvedValue({
        status: 'UPLOADING',
        declared_size: bytes.length,
        upload_expires_at: new Date(Date.now() + 60_000),
        source_type: 'PDF',
        upload_key: 'quarantine',
        mime_type: 'application/pdf',
      }),
      complete: jest.fn().mockResolvedValue({ count: 1 }),
    };
    storage = {
      getBoundedObject: jest.fn().mockResolvedValue(bytes),
      putBoundedObject: jest.fn(),
    };
    service = new DocumentService(
      repository as unknown as DocumentRepository,
      storage as unknown as S3Service,
      { enabled: true } as DocumentClient,
    );
  });
  it('freezes checked bytes before queuing, never uses a client object key', async () => {
    expect(await service.complete('owner', 'doc', 'version')).toMatchObject({
      status: 'QUEUED',
    });
    expect(storage.putBoundedObject).toHaveBeenCalledWith(
      `learning-documents/doc/version/source/${hash}`,
      bytes,
      'application/pdf',
    );
    expect(repository.complete).toHaveBeenCalledWith(
      'owner',
      'version',
      expect.any(String),
      hash,
    );
  });
  it('does not enqueue incomplete or size-mismatched uploads', async () => {
    storage.getBoundedObject.mockRejectedValueOnce(new Error('not uploaded'));
    await expect(
      service.complete('owner', 'doc', 'version'),
    ).rejects.toBeInstanceOf(ConflictException);
    storage.getBoundedObject.mockResolvedValue(Buffer.from('short'));
    await expect(
      service.complete('owner', 'doc', 'version'),
    ).rejects.toBeInstanceOf(ConflictException);
    expect(repository.complete).not.toHaveBeenCalled();
  });
  it('checks ownership before source access', async () => {
    repository.version.mockResolvedValue(null);
    await expect(
      service.complete('foreign', 'doc', 'version'),
    ).rejects.toBeInstanceOf(NotFoundException);
    expect(storage.getBoundedObject).not.toHaveBeenCalled();
  });
  it('replays completion without another storage call', async () => {
    repository.version.mockResolvedValue({ status: 'PROCESSING' });
    expect(await service.complete('owner', 'doc', 'version')).toMatchObject({
      status: 'PROCESSING',
    });
    expect(storage.getBoundedObject).not.toHaveBeenCalled();
  });
  it('rejects expired uploads', async () => {
    repository.version.mockResolvedValue({
      status: 'UPLOADING',
      upload_expires_at: new Date(0),
    });
    await expect(
      service.complete('owner', 'doc', 'version'),
    ).rejects.toBeInstanceOf(ConflictException);
    expect(repository.complete).not.toHaveBeenCalled();
  });
  it('previews retained oversized OCR checkpoints without relaxing ordinary extraction reuse', async () => {
    const artifact = Buffer.from(
      JSON.stringify({
        contract_version: 'document-extraction.v1',
        parser_version: 'pdf/fixture;text/v4',
        source_type: 'PDF',
        source_sha256: hash,
        include_notes: false,
        status: 'OCR_REQUIRED',
        unit_count: 2,
        warnings: ['OCR_REQUIRED', 'TEXT_LIMIT'],
        spans: [
          { kind: 'PAGE', position: 1, text: '\u0001'.repeat(900_000) },
          { kind: 'PAGE', position: 2, text: '\u0002'.repeat(900_000) },
        ],
      }),
    );
    repository.version.mockResolvedValue({
      status: 'OCR_REQUIRED',
      artifact_key: 'retained',
      artifact_sha256: createHash('sha256').update(artifact).digest('hex'),
      ocr_request: {},
    });
    storage.getBoundedObject.mockResolvedValue(artifact);
    expect(
      await service.content('owner', 'doc', 'version', 1, 1),
    ).toMatchObject({ status: 'OCR_REQUIRED', total: 2 });
    expect(storage.getBoundedObject).toHaveBeenCalledWith(
      'retained',
      16 * 1024 * 1024,
    );
    expect(
      extractionSchema.safeParse(JSON.parse(artifact.toString('utf8'))).success,
    ).toBe(false);
  });
  describe('library management', () => {
    let lib: Record<string, jest.Mock>;
    let removeOrThrow: jest.Mock;
    let manager: DocumentService;
    beforeEach(() => {
      lib = {
        purgeTarget: jest.fn(),
        activeWork: jest.fn().mockResolvedValue(0),
        purge: jest.fn().mockResolvedValue(undefined),
        rename: jest.fn().mockResolvedValue({ count: 1 }),
        detail: jest.fn().mockResolvedValue({ id: 'doc' }),
        quota: jest.fn().mockResolvedValue({ documents: 1, bytes: 10 }),
      };
      removeOrThrow = jest.fn().mockResolvedValue(undefined);
      manager = new DocumentService(
        lib as unknown as DocumentRepository,
        { removeOrThrow } as unknown as S3Service,
        { enabled: true } as DocumentClient,
      );
    });
    it('purges archived documents: removes every stored key, then the rows', async () => {
      lib.purgeTarget.mockResolvedValue({
        id: 'doc',
        is_deleted: false,
        archived_at: new Date(),
        purged_at: null,
        versions: [
          { id: 'v1', upload_key: 'u1', source_key: 's1', artifact_key: null },
          { id: 'v2', upload_key: 'u2', source_key: null, artifact_key: 'a2' },
        ],
      });
      await manager.purge('owner', 'doc');
      expect(
        removeOrThrow.mock.calls.map(([key]) => key as string).sort(),
      ).toEqual(['a2', 's1', 'u1', 'u2']);
      expect(lib.purge).toHaveBeenCalledWith('doc');
    });
    it('does not purge DB metadata after a partial storage deletion failure; retries safely', async () => {
      const failure = new Error('storage unavailable');
      lib.purgeTarget.mockResolvedValue({
        id: 'doc',
        is_deleted: false,
        archived_at: new Date(),
        purged_at: null,
        versions: [
          {
            id: 'v1',
            upload_key: 'u1',
            source_key: 's1',
            artifact_key: 'a1',
            superseded_artifact_keys: ['old-a1', 'old-a2'],
          },
        ],
      });
      removeOrThrow
        .mockResolvedValueOnce(undefined)
        .mockResolvedValueOnce(undefined)
        .mockResolvedValueOnce(undefined)
        .mockResolvedValueOnce(undefined)
        .mockRejectedValueOnce(failure);
      await expect(manager.purge('owner', 'doc')).rejects.toBe(failure);
      expect(removeOrThrow.mock.calls).toEqual([
        ['u1'],
        ['s1'],
        ['a1'],
        ['old-a1'],
        ['old-a2'],
      ]);
      expect(lib.purge).not.toHaveBeenCalled();
      await manager.purge('owner', 'doc');
      expect(removeOrThrow.mock.calls.slice(5)).toEqual([
        ['u1'],
        ['s1'],
        ['a1'],
        ['old-a1'],
        ['old-a2'],
      ]);
      expect(lib.purge).toHaveBeenCalledTimes(1);
      expect(lib.purge.mock.invocationCallOrder[0]).toBeGreaterThan(
        removeOrThrow.mock.invocationCallOrder.at(-1) ?? 0,
      );
    });
    it('rejects purge unless archived/revoked and idle; replays when purged', async () => {
      lib.purgeTarget.mockResolvedValue({
        id: 'doc',
        is_deleted: false,
        archived_at: null,
        purged_at: null,
        versions: [],
      });
      await expect(manager.purge('owner', 'doc')).rejects.toBeInstanceOf(
        ConflictException,
      );
      lib.purgeTarget.mockResolvedValue({
        id: 'doc',
        is_deleted: true,
        archived_at: null,
        purged_at: null,
        versions: [],
      });
      lib.activeWork.mockResolvedValue(2);
      await expect(manager.purge('owner', 'doc')).rejects.toBeInstanceOf(
        ConflictException,
      );
      lib.purgeTarget.mockResolvedValue({ id: 'doc', purged_at: new Date() });
      await manager.purge('owner', 'doc');
      lib.purgeTarget.mockResolvedValue(null);
      await expect(manager.purge('owner', 'doc')).rejects.toBeInstanceOf(
        NotFoundException,
      );
      expect(lib.purge).not.toHaveBeenCalled();
      expect(removeOrThrow).not.toHaveBeenCalled();
    });
    it('validates rename and hides foreign documents', async () => {
      await expect(
        manager.rename('owner', 'doc', { title: '  ' }),
      ).rejects.toThrow();
      await expect(
        manager.rename('owner', 'doc', { title: 'x', extra: 1 }),
      ).rejects.toThrow();
      lib.rename.mockResolvedValue({ count: 0 });
      await expect(
        manager.rename('foreign', 'doc', { title: 'New' }),
      ).rejects.toBeInstanceOf(NotFoundException);
    });
    it('reports quota usage against limits', async () => {
      expect(await manager.quota('owner')).toMatchObject({
        documents: { used: 1 },
        bytes: { used: 10 },
      });
    });
  });
  describe('duplicate detection and extraction reuse', () => {
    const artifact = Buffer.from(
      JSON.stringify({
        contract_version: 'document-extraction.v1',
        parser_version: 'pdf/fixture;text/v4',
        source_type: 'PDF',
        source_sha256: hash,
        include_notes: false,
        status: 'EXTRACTED',
        unit_count: 1,
        spans: [{ kind: 'PAGE', position: 1, text: 'valid' }],
        warnings: [],
      }),
    );
    const artifactHash = createHash('sha256').update(artifact).digest('hex');
    const donor = {
      status: 'EXTRACTED',
      artifact_key: 'donor-artifact',
      artifact_sha256: artifactHash,
      parser_version: 'pdf/fixture;text/v4',
      unit_count: 1,
      warnings: [],
    };
    type Repo = typeof repository & {
      reusable: jest.Mock;
      completeReused: jest.Mock;
      duplicates: jest.Mock;
    };
    let repo: Repo;
    let store: {
      getBoundedObject: jest.Mock;
      putBoundedObject: jest.Mock;
      remove: jest.Mock;
    };
    let reuse: DocumentService;
    beforeEach(() => {
      store = {
        getBoundedObject: jest.fn((key: string) =>
          Promise.resolve(key === 'donor-artifact' ? artifact : bytes),
        ),
        putBoundedObject: jest.fn(),
        remove: jest.fn(),
      };
      repo = {
        ...repository,
        version: jest.fn().mockResolvedValue({
          id: 'version',
          status: 'UPLOADING',
          declared_size: bytes.length,
          upload_expires_at: new Date(Date.now() + 60_000),
          source_type: 'PDF',
          include_notes: false,
          upload_key: 'quarantine',
          mime_type: 'application/pdf',
        }),
        reusable: jest.fn().mockResolvedValue(donor),
        completeReused: jest.fn().mockResolvedValue({ count: 1 }),
        duplicates: jest.fn().mockResolvedValue([]),
      };
      reuse = new DocumentService(
        repo as unknown as DocumentRepository,
        store as unknown as S3Service,
        { enabled: true } as DocumentClient,
      );
    });
    it('publishes a copied artifact and skips the queue when identical bytes were extracted', async () => {
      const result = await reuse.complete('owner', 'doc', 'version');
      expect(result).toMatchObject({
        status: 'EXTRACTED',
        reused_extraction: true,
      });
      expect(repo.reusable).toHaveBeenCalledWith(
        'owner',
        hash,
        'PDF',
        false,
        'version',
      );
      expect(repo.completeReused).toHaveBeenCalledWith(
        'owner',
        'version',
        expect.objectContaining({
          source_sha256: hash,
          artifact_sha256: artifactHash,
          status: 'EXTRACTED',
        }),
      );
      expect(repo.complete).not.toHaveBeenCalled();
    });
    it.each(['text/v1', 'text/v2'])(
      'does not reuse an artifact produced by older parser rules %s',
      async (rules) => {
        const parserVersion = `pdf/fixture;${rules}`;
        const legacyArtifact = Buffer.from(
          artifact
            .toString('utf8')
            .replace(donor.parser_version, parserVersion),
        );
        repo.reusable.mockResolvedValue({
          ...donor,
          parser_version: parserVersion,
          artifact_sha256: createHash('sha256')
            .update(legacyArtifact)
            .digest('hex'),
        });
        store.getBoundedObject.mockImplementation((key: string) =>
          Promise.resolve(key === 'donor-artifact' ? legacyArtifact : bytes),
        );
        const result = await reuse.complete('owner', 'doc', 'version');
        expect(result).toMatchObject({ status: 'QUEUED' });
        expect(repo.completeReused).not.toHaveBeenCalled();
      },
    );
    it('falls back to the queue without a donor, with a tampered artifact, or after a lost race', async () => {
      repo.reusable.mockResolvedValueOnce(null);
      expect(await reuse.complete('owner', 'doc', 'version')).toMatchObject({
        status: 'QUEUED',
      });
      repo.reusable.mockResolvedValueOnce({ ...donor, artifact_sha256: 'x' });
      expect(await reuse.complete('owner', 'doc', 'version')).toMatchObject({
        status: 'QUEUED',
      });
      repo.completeReused.mockResolvedValueOnce({ count: 0 });
      expect(await reuse.complete('owner', 'doc', 'version')).toMatchObject({
        status: 'QUEUED',
      });
      expect(store.remove).toHaveBeenCalledTimes(1);
      expect(repo.complete).toHaveBeenCalledTimes(3);
    });
    it('falls back to the queue when storage copy fails and cleans up', async () => {
      store.putBoundedObject
        .mockResolvedValueOnce(undefined)
        .mockRejectedValueOnce(new Error('s3 down'));
      expect(await reuse.complete('owner', 'doc', 'version')).toMatchObject({
        status: 'QUEUED',
      });
      expect(repo.completeReused).not.toHaveBeenCalled();
    });
    it('confirms a PARTIAL version once and rejects other statuses', async () => {
      const confirmed = new Date();
      const versionMock = repo.version;
      versionMock.mockResolvedValueOnce({ id: 'version', status: 'EXTRACTED' });
      await expect(
        reuse.confirmPartial('owner', 'doc', 'version'),
      ).rejects.toBeInstanceOf(ConflictException);
      const confirmPartial = jest.fn().mockResolvedValue({ count: 1 });
      (repo as unknown as { confirmPartial: jest.Mock }).confirmPartial =
        confirmPartial;
      versionMock
        .mockResolvedValueOnce({
          id: 'version',
          status: 'PARTIAL',
          partial_confirmed_at: null,
        })
        .mockResolvedValueOnce({
          id: 'version',
          status: 'PARTIAL',
          partial_confirmed_at: confirmed,
        });
      expect(await reuse.confirmPartial('owner', 'doc', 'version')).toEqual({
        document_id: 'doc',
        version_id: 'version',
        status: 'PARTIAL',
        partial_confirmed_at: confirmed,
      });
      expect(confirmPartial).toHaveBeenCalledTimes(1);
    });
    it('validates the hash and returns only owner-scoped match metadata', async () => {
      await expect(
        reuse.checkDuplicate('owner', { sha256: 'abc', source_type: 'PDF' }),
      ).rejects.toThrow();
      repo.duplicates.mockResolvedValue([
        {
          id: 'v1',
          version: 2,
          file_name: 'a.pdf',
          status: 'EXTRACTED',
          include_notes: false,
          created_at: new Date(0),
          document: {
            id: 'd1',
            title: 'T',
            topic_id: 't',
            chapter_id: null,
            archived_at: null,
          },
        },
      ]);
      const out = await reuse.checkDuplicate('owner', {
        sha256: hash,
        source_type: 'PDF',
      });
      expect(out.data).toEqual([
        expect.objectContaining({ document_id: 'd1', version_id: 'v1' }),
      ]);
      expect(repo.duplicates).toHaveBeenCalledWith('owner', hash, 'PDF');
    });
  });
  it('requires explicit consent and matching file/MIME types without coercion', () => {
    const input = {
      file_name: 'a.pdf',
      source_type: 'PDF',
      mime_type: 'application/pdf',
      size: 100,
      consent: true,
    };
    expect(uploadDocumentSchema.safeParse(input).success).toBe(true);
    for (const patch of [
      { consent: false },
      { consent: 'true' },
      { size: '100' },
      { file_name: 'a.pptx' },
      { mime_type: 'text/plain' },
      { include_notes: true },
    ])
      expect(
        uploadDocumentSchema.safeParse({ ...input, ...patch }).success,
      ).toBe(false);
  });
  it('requires PARTIAL extractions to describe the pages that lack text', () => {
    const partial = {
      contract_version: 'document-extraction.v1',
      parser_version: 'pdf/fixture;text/v2',
      source_type: 'PDF',
      source_sha256: hash,
      include_notes: false,
      status: 'PARTIAL',
      unit_count: 2,
      spans: [
        { kind: 'PAGE', position: 1, text: '' },
        { kind: 'PAGE', position: 2, text: 'valid' },
      ],
      warnings: ['EMPTY_UNITS', 'PARTIAL_EXTRACTION'],
      quality: {
        total_units: 2,
        text_units: 1,
        ocr_suspected_units: [1],
        blank_units: [],
      },
    };
    expect(extractionSchema.safeParse(partial).success).toBe(true);
    expect(
      extractionSchema.safeParse({
        ...partial,
        quality: { ...partial.quality, ocr_suspected_units: [] },
      }).success,
    ).toBe(false);
    expect(
      extractionSchema.safeParse({
        ...partial,
        quality: { ...partial.quality, total_units: 5 },
      }).success,
    ).toBe(false);
  });
  it('rejects fabricated page manifests and empty successful extractions', () => {
    const result = {
      contract_version: 'document-extraction.v1',
      parser_version: 'pdf/fixture;text/v2',
      source_type: 'PDF',
      source_sha256: hash,
      include_notes: false,
      status: 'EXTRACTED',
      unit_count: 1,
      spans: [{ kind: 'PAGE', position: 1, text: 'valid' }],
      warnings: [],
    };
    expect(extractionSchema.safeParse(result).success).toBe(true);
    expect(
      extractionSchema.safeParse({
        ...result,
        spans: [{ kind: 'PAGE', position: 2, text: 'fake' }],
      }).success,
    ).toBe(false);
    expect(
      extractionSchema.safeParse({
        ...result,
        spans: [{ kind: 'PAGE', position: 1, text: ' ' }],
      }).success,
    ).toBe(false);
  });
});
