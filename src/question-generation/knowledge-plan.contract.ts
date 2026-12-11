import { QuestionFormat } from '@prisma/client';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import {
  expandQuestionConfigs,
  GENERATION_QUESTION_TYPES,
} from './question-generation.contract';
import type { QuestionConfig } from './question-generation.contract';

export const sourceUnitSchema = z
  .object({
    kind: z.enum(['PAGE', 'SLIDE', 'NOTES']),
    position: z.number().int().min(1).max(500),
  })
  .strict();
const unitsSchema = z
  .array(sourceUnitSchema)
  .min(1)
  .max(1000)
  .refine(
    (units) =>
      new Set(units.map((unit) => `${unit.kind}:${unit.position}`)).size ===
      units.length,
  );
export const planNodeSchema = z
  .object({
    id: z.string().uuid(),
    parent_id: z.string().uuid().nullable(),
    name: z.string().trim().min(1).max(200),
    source_units: unitsSchema,
  })
  .strict();
const levels = ['KNOWLEDGE', 'UNDERSTANDING', 'APPLYING', 'ADVANCED'] as const;
export const matrixRowSchema = z
  .object({
    id: z.string().uuid(),
    node_id: z.string().uuid(),
    question_type: z.enum(GENERATION_QUESTION_TYPES),
    objective: z.string().trim().min(1).max(400),
    source_units: unitsSchema,
    counts: z
      .object({
        KNOWLEDGE: z.number().int().min(0).max(20),
        UNDERSTANDING: z.number().int().min(0).max(20),
        APPLYING: z.number().int().min(0).max(20),
        ADVANCED: z.number().int().min(0).max(20),
      })
      .strict(),
  })
  .strict();
export const planMatrixSchema = z
  .object({
    nodes: z.array(planNodeSchema).min(1).max(1000),
    rows: z.array(matrixRowSchema).min(1).max(20),
  })
  .strict()
  .superRefine((value, ctx) => {
    const ids = new Set(value.nodes.map((node) => node.id));
    const siblingNames = new Map<string | null, Set<string>>();
    value.nodes.forEach((node, index) => {
      const names = siblingNames.get(node.parent_id) ?? new Set<string>();
      const name = normalizedChapterName(node.name);
      if (names.has(name)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['nodes', index, 'name'],
          message: 'Duplicate sibling chapter name',
        });
      }
      names.add(name);
      siblingNames.set(node.parent_id, names);
    });
    const nodeUnits = new Map(
      value.nodes.map((node) => [
        node.id,
        new Set(
          node.source_units.map((unit) => `${unit.kind}:${unit.position}`),
        ),
      ]),
    );
    const total = value.rows.reduce(
      (sum, row) => sum + levels.reduce((n, level) => n + row.counts[level], 0),
      0,
    );
    if (
      ids.size !== value.nodes.length ||
      new Set(value.rows.map((row) => row.id)).size !== value.rows.length ||
      total < 1 ||
      total > 20 ||
      value.rows.some(
        (row) =>
          !ids.has(row.node_id) ||
          row.source_units.some(
            (unit) =>
              !nodeUnits.get(row.node_id)?.has(`${unit.kind}:${unit.position}`),
          ) ||
          levels.every((level) => row.counts[level] === 0),
      )
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'Invalid matrix IDs or total (1..20 questions)',
      });
    }
    try {
      topologicalNodes(value.nodes);
    } catch {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'Chapter tree contains cycles or missing parents',
      });
    }
  });
export type SourceUnit = z.infer<typeof sourceUnitSchema>;
export type PlanNode = z.infer<typeof planNodeSchema>;
export type PlanMatrix = z.infer<typeof planMatrixSchema>;
export const outlineSchema = z
  .object({
    contract_version: z.literal('knowledge-outline.v1'),
    index_id: z.string().uuid(),
    document_id: z.string().uuid(),
    version_id: z.string().uuid(),
    source_sha256: z.string().regex(/^[a-f0-9]{64}$/),
    nodes: z
      .array(
        planNodeSchema
          .extend({
            origin: z.enum(['HEADING', 'INFERRED']),
            evidence: z.string().min(1).max(200),
          })
          .strict(),
      )
      .min(1)
      .max(1000),
    source_units: unitsSchema,
    warnings: z.array(z.string().max(100)).max(10),
  })
  .strict();
export type ContentMap = z.infer<typeof outlineSchema>;
export const evidenceCheckSchema = z
  .object({
    contract_version: z.literal('knowledge-evidence-check.v1'),
    index_id: z.string().uuid(),
    items: z
      .array(
        z
          .object({
            id: z.string().min(1).max(100),
            status: z.enum([
              'OK',
              'THIN_TEXT',
              'NO_TEXT',
              'TITLE_ONLY',
              'OCR_INCOMPLETE',
              'INSUFFICIENT_DEPTH',
              'SOURCE_MISSING',
              'OBJECTIVE_MISMATCH',
            ]),
            body_chars: z.number().int().min(0),
            unit_count: z.number().int().min(0),
            substantive_chars: z.number().int().min(0),
            fact_count: z.number().int().min(0),
            excerpt: z.string().max(600).nullable().optional(),
            reason: z.string().max(80).nullable().optional(),
          })
          .strict(),
      )
      .max(200),
  })
  .strict();
export type EvidenceCheck = z.infer<typeof evidenceCheckSchema>;
export const frozenPlanItemSchema = z
  .object({
    id: z.string().min(1).max(100),
    node_id: z.string().uuid(),
    knowledge_title: z.string().min(1).max(200),
    objective: z.string().min(1).max(400),
    source_units: unitsSchema,
    question_type: z.enum(GENERATION_QUESTION_TYPES),
    question_format: z.nativeEnum(QuestionFormat),
    count: z.number().int().min(1).max(20),
  })
  .strict();
export const frozenPlanSchema = z
  .object({
    plan_id: z.string().uuid(),
    revision: z.number().int().positive(),
    nodes: z.array(planNodeSchema).min(1).max(1000),
    items: z.array(frozenPlanItemSchema).min(1).max(20),
  })
  .strict()
  .superRefine((value, ctx) => {
    const ids = new Set(value.nodes.map((node) => node.id));
    if (
      ids.size !== value.nodes.length ||
      new Set(value.items.map((item) => item.id)).size !== value.items.length ||
      value.items.some((item) => !ids.has(item.node_id)) ||
      value.items.reduce((sum, item) => sum + item.count, 0) > 20
    )
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'Invalid frozen plan',
      });
    try {
      topologicalNodes(value.nodes);
    } catch {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'Invalid frozen tree',
      });
    }
  });
export type FrozenPlan = z.infer<typeof frozenPlanSchema>;

/** Sort an arbitrary-depth flat tree without recursion; reject cycles and orphan references. */
export function topologicalNodes(nodes: PlanNode[]): PlanNode[] {
  const children = new Map<string | null, PlanNode[]>();
  const ids = new Set(nodes.map((node) => node.id));
  for (const node of nodes) {
    if (node.parent_id && !ids.has(node.parent_id))
      throw new Error('Missing parent');
    const siblings = children.get(node.parent_id) ?? [];
    siblings.push(node);
    children.set(node.parent_id, siblings);
  }
  const queue = [...(children.get(null) ?? [])];
  const result: PlanNode[] = [];
  const visited = new Set<string>();
  for (let index = 0; index < queue.length; index++) {
    const node = queue[index];
    if (visited.has(node.id)) continue;
    visited.add(node.id);
    result.push(node);
    queue.push(...(children.get(node.id) ?? []));
  }
  if (result.length !== nodes.length) throw new Error('Cycle');
  return result;
}

/** Match sibling names conservatively; preserve Vietnamese accents. */
export function normalizedChapterName(name: string): string {
  return name
    .normalize('NFKC')
    .trim()
    .replace(/\s+/gu, ' ')
    .toLocaleLowerCase('vi');
}

/**
 * Make sibling names unique without merging topics: a repeated name is
 * qualified with its own evidence text, then with an "(n)" suffix. Nodes with
 * unique names are returned unchanged.
 */
export function disambiguateSiblings<
  T extends { id: string; parent_id: string | null; name: string },
>(nodes: T[], evidence: (node: T) => string = () => ''): T[] {
  const taken = new Map<string | null, Set<string>>();
  const counts = new Map<string, number>();
  for (const node of nodes) {
    const key = `${node.parent_id}|${normalizedChapterName(node.name)}`;
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  for (const node of nodes) {
    if (
      counts.get(`${node.parent_id}|${normalizedChapterName(node.name)}`) !== 1
    )
      continue;
    const names = taken.get(node.parent_id) ?? new Set<string>();
    names.add(normalizedChapterName(node.name));
    taken.set(node.parent_id, names);
  }
  const fit = (value: string) => value.slice(0, 200).trim();
  return nodes.map((node) => {
    const names = taken.get(node.parent_id) ?? new Set<string>();
    taken.set(node.parent_id, names);
    let name = node.name;
    const duplicated =
      (counts.get(`${node.parent_id}|${normalizedChapterName(node.name)}`) ??
        0) > 1;
    if (duplicated && names.has(normalizedChapterName(name))) {
      const hint = evidence(node).trim();
      const qualified = hint ? fit(`${node.name} (${hint.slice(0, 60)})`) : '';
      name = qualified;
      for (let n = 2; !name || names.has(normalizedChapterName(name)); n++)
        name = fit(`${node.name.slice(0, 190)} (${n})`);
    }
    names.add(normalizedChapterName(name));
    return name === node.name ? node : { ...node, name };
  });
}

/** Number of questions a matrix asks for across every row and cognitive level. */
export function matrixTotal(rows: PlanMatrix['rows']): number {
  return rows.reduce(
    (sum, row) => sum + levels.reduce((n, level) => n + row.counts[level], 0),
    0,
  );
}

function leafGroups(nodes: PlanNode[]): PlanNode[][] {
  const ordered = topologicalNodes(nodes);
  const children = new Map<string | null, PlanNode[]>();
  for (const node of ordered) {
    const siblings = children.get(node.parent_id) ?? [];
    siblings.push(node);
    children.set(node.parent_id, siblings);
  }
  let roots = children.get(null) ?? [];
  // A document wrapper (including a unary chain) is not a coverage group.
  while (roots.length === 1 && children.has(roots[0].id))
    roots = children.get(roots[0].id) ?? [];
  const groupByNode = new Map(roots.map((node, index) => [node.id, index]));
  const groups = roots.map(() => [] as PlanNode[]);
  for (const node of ordered) {
    const group =
      groupByNode.get(node.id) ??
      (node.parent_id ? groupByNode.get(node.parent_id) : undefined);
    if (group === undefined) continue;
    groupByNode.set(node.id, group);
    if (!children.has(node.id)) groups[group].push(node);
  }
  return groups;
}

/** Derive an actionable task for one cognitive level, without inventing source facts. */
export function cognitiveObjective(
  name: string,
  level: QuestionFormat,
): string {
  const tasks: Record<QuestionFormat, string> = {
    KNOWLEDGE: `Nhận diện định nghĩa, thuật ngữ hoặc đặc điểm của ${name} được nêu trực tiếp trong tài liệu.`,
    UNDERSTANDING: `Giải thích ý nghĩa, phân biệt các khái niệm hoặc xác định quan hệ nguyên nhân - kết quả của ${name} dựa trên tài liệu.`,
    APPLYING: `Vận dụng quy tắc hoặc quy trình của ${name} trong tài liệu để giải quyết một tình huống cụ thể và xác định kết quả.`,
    ADVANCED: `Phân tích và kết hợp các dữ kiện của ${name} trong tài liệu để so sánh phương án, đánh giá điều kiện áp dụng và chọn kết luận có căn cứ.`,
  };
  return tasks[level];
}

/** Balance top-level coverage first, then leaf/source diversity, preserving every requested type and level. */
export function buildMatrix(
  nodes: Array<Pick<PlanNode, 'id' | 'parent_id' | 'name' | 'source_units'>>,
  configs: QuestionConfig[],
): PlanMatrix {
  const plain = nodes.map(({ id, parent_id, name, source_units }) => ({
    id,
    parent_id,
    name,
    source_units,
  }));
  let groups: PlanNode[][];
  try {
    if (new Set(plain.map((node) => node.id)).size !== plain.length)
      throw new PlanOutlineInvalidError();
    plain.forEach((node) => planNodeSchema.parse(node));
    groups = leafGroups(plain);
  } catch {
    throw new PlanOutlineInvalidError();
  }
  const slots = expandQuestionConfigs(configs);
  const used = Math.min(groups.length, slots.length);
  if (!used) throw new PlanOutlineInvalidError();
  const selected = Array.from(
    { length: used },
    (_, index) => groups[Math.floor((index * groups.length) / used)],
  );
  const nodeUses = new Map<string, number>();
  const unitUses = new Map<string, number>();
  const overlap = (node: PlanNode) =>
    node.source_units.reduce(
      (sum, unit) => sum + (unitUses.get(`${unit.kind}:${unit.position}`) ?? 0),
      0,
    ) / node.source_units.length;
  const rows: PlanMatrix['rows'] = [];
  let previousKey = '';
  for (const [index, slot] of slots.entries()) {
    const group = selected[index % selected.length];
    const node = group.reduce((best, candidate) => {
      const difference =
        (nodeUses.get(candidate.id) ?? 0) - (nodeUses.get(best.id) ?? 0);
      return difference < 0 ||
        (difference === 0 && overlap(candidate) < overlap(best))
        ? candidate
        : best;
    });
    nodeUses.set(node.id, (nodeUses.get(node.id) ?? 0) + 1);
    for (const unit of node.source_units) {
      const key = `${unit.kind}:${unit.position}`;
      unitUses.set(key, (unitUses.get(key) ?? 0) + 1);
    }
    // Only merge adjacent identical cells: freezing must preserve the requested slot order.
    const key = `${node.id}/${slot.question_type}/${slot.question_format}`;
    const row =
      key === previousKey
        ? rows[rows.length - 1]
        : {
            id: randomUUID(),
            node_id: node.id,
            question_type: slot.question_type,
            objective: cognitiveObjective(node.name, slot.question_format),
            source_units: node.source_units,
            counts: {
              KNOWLEDGE: 0,
              UNDERSTANDING: 0,
              APPLYING: 0,
              ADVANCED: 0,
            },
          };
    if (key !== previousKey) rows.push(row);
    row.counts[slot.question_format]++;
    previousKey = key;
  }
  const parsed = planMatrixSchema.safeParse({ nodes: plain, rows });
  if (!parsed.success) throw new PlanOutlineInvalidError();
  return parsed.data;
}

/** Compare exact type/cognitive quotas; never silently lower a requested level or change its type. */
export function matchesMatrixConfigs(
  matrix: PlanMatrix,
  configs: QuestionConfig[],
): boolean {
  const expected = new Map<string, number>();
  for (const config of configs) {
    const key = `${config.question_type}/${config.question_format}`;
    expected.set(key, (expected.get(key) ?? 0) + config.count);
  }
  const actual = new Map<string, number>();
  for (const row of matrix.rows) {
    for (const level of levels) {
      if (!row.counts[level]) continue;
      const key = `${row.question_type}/${level}`;
      actual.set(key, (actual.get(key) ?? 0) + row.counts[level]);
    }
  }
  return (
    expected.size === actual.size &&
    [...expected].every(([key, count]) => actual.get(key) === count)
  );
}

/** Surface coverage, repeated scopes and changed requests without modifying a saved proposal. */
export function matrixWarnings(
  matrix: PlanMatrix,
  configs: QuestionConfig[],
): string[] {
  const warnings: string[] = [];
  const selected = new Set(matrix.rows.map((row) => row.node_id));
  const groups = leafGroups(matrix.nodes);
  // Edited matrices may deliberately allocate a non-leaf; count its ancestor group too.
  const parents = new Map(
    matrix.nodes.map((node) => [node.id, node.parent_id]),
  );
  const ancestors = (id: string) => {
    const result = new Set<string>();
    let current: string | null | undefined = id;
    while (current) {
      result.add(current);
      current = parents.get(current);
    }
    return result;
  };
  const selectedPaths = [...selected].map(ancestors);
  if (
    groups.some(
      (group) =>
        !group.some((node) => {
          const path = ancestors(node.id);
          return selectedPaths.some(
            (selectedPath) =>
              selectedPath.has(node.id) ||
              [...selected].some((id) => path.has(id)),
          );
        }),
    )
  )
    warnings.push('PLAN_TOP_LEVEL_COVERAGE_INCOMPLETE');
  if (groups.flat().some((node) => !selected.has(node.id)))
    warnings.push('PLAN_LEAF_COVERAGE_INCOMPLETE');
  const scopes = new Set<string>();
  for (const row of matrix.rows) {
    const scope = row.source_units
      .map((unit) => `${unit.kind}:${unit.position}`)
      .sort()
      .join('|');
    if (
      scopes.has(scope) ||
      levels.reduce((sum, level) => sum + row.counts[level], 0) > 1
    ) {
      if (!warnings.includes('PLAN_SHARED_SOURCE_SCOPE'))
        warnings.push('PLAN_SHARED_SOURCE_SCOPE');
    }
    scopes.add(scope);
  }
  if (!matchesMatrixConfigs(matrix, configs))
    warnings.push('PLAN_MATRIX_CONFIG_MISMATCH');
  if (
    matrix.rows.some(
      (row) => row.counts.APPLYING > 0 || row.counts.ADVANCED > 0,
    )
  )
    warnings.push('PLAN_HIGHER_COGNITION_REQUIRES_EVIDENCE');
  return warnings;
}

/** Raised when the AI outline cannot become a valid plan matrix; maps to PLAN_OUTLINE_INVALID. */
export class PlanOutlineInvalidError extends Error {
  constructor() {
    super('Outline cannot be converted into a valid plan matrix');
    this.name = 'PlanOutlineInvalidError';
  }
}

/** Freeze the exact cognitive cells and their target nodes in deterministic row/level order. */
export function freezeMatrix(
  planId: string,
  revision: number,
  matrix: PlanMatrix,
): FrozenPlan {
  const nodes = new Map(matrix.nodes.map((node) => [node.id, node]));
  return frozenPlanSchema.parse({
    plan_id: planId,
    revision,
    nodes: matrix.nodes,
    items: matrix.rows.flatMap((row) =>
      levels
        .filter((level) => row.counts[level] > 0)
        .map((level) => ({
          id: `${row.id}/${level}`,
          node_id: row.node_id,
          knowledge_title: nodes.get(row.node_id)?.name,
          objective: row.objective,
          source_units: row.source_units,
          question_type: row.question_type,
          question_format: level,
          count: row.counts[level],
        })),
    ),
  });
}

/** Pin every generated position to one matrix item; never infer a target from model text. */
export function expandPlanItems(plan: FrozenPlan) {
  return plan.items.flatMap((item) =>
    Array.from({ length: item.count }, () => item),
  );
}
