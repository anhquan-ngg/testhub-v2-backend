import { randomUUID } from 'node:crypto';
import {
  buildMatrix,
  disambiguateSiblings,
  freezeMatrix,
  expandPlanItems,
  matrixWarnings,
  matchesMatrixConfigs,
  normalizedChapterName,
  PlanOutlineInvalidError,
  planMatrixSchema,
  PlanMatrix,
  topologicalNodes,
} from './knowledge-plan.contract';

const units = [{ kind: 'PAGE' as const, position: 1 }];
function matrix(): PlanMatrix {
  const node = {
    id: randomUUID(),
    parent_id: null,
    name: 'Stacks',
    source_units: units,
  };
  return {
    nodes: [node],
    rows: [
      {
        id: randomUUID(),
        node_id: node.id,
        objective: 'Explain LIFO',
        question_type: 'SINGLE_CHOICE',
        source_units: units,
        counts: { KNOWLEDGE: 1, UNDERSTANDING: 2, APPLYING: 0, ADVANCED: 0 },
      },
    ],
  };
}
describe('Knowledge matrix invariants', () => {
  it('freezes separate cognitive cells and server-side chapter assignments', () => {
    const value = matrix();
    const frozen = freezeMatrix(randomUUID(), 3, value);
    expect(
      frozen.items.map((item) => [
        item.node_id,
        item.question_format,
        item.count,
      ]),
    ).toEqual([
      [value.nodes[0].id, 'KNOWLEDGE', 1],
      [value.nodes[0].id, 'UNDERSTANDING', 2],
    ]);
  });
  it('preserves short-answer slots in the approved matrix snapshot', () => {
    const configs = [
      { question_type: 'ESSAY', question_format: 'KNOWLEDGE', count: 2 },
      {
        question_type: 'SINGLE_CHOICE',
        question_format: 'UNDERSTANDING',
        count: 1,
      },
    ] as const;
    const value = buildMatrix(matrix().nodes, [...configs]);
    expect(matchesMatrixConfigs(value, [...configs])).toBe(true);
    const slots = expandPlanItems(freezeMatrix(randomUUID(), 1, value));
    expect(
      slots.map(({ question_type, question_format }) => [
        question_type,
        question_format,
      ]),
    ).toEqual([
      ['ESSAY', 'KNOWLEDGE'],
      ['ESSAY', 'KNOWLEDGE'],
      ['SINGLE_CHOICE', 'UNDERSTANDING'],
    ]);
  });
  it('rejects cycles, orphan nodes, duplicate sibling names and excess counts', () => {
    const value = matrix();
    value.nodes[0].parent_id = value.nodes[0].id;
    expect(planMatrixSchema.safeParse(value).success).toBe(false);
    value.nodes[0].parent_id = randomUUID();
    expect(planMatrixSchema.safeParse(value).success).toBe(false);
    value.nodes[0].parent_id = null;
    value.nodes.push({ ...value.nodes[0], id: randomUUID(), name: ' STACKS ' });
    expect(planMatrixSchema.safeParse(value).success).toBe(false);
    value.nodes.pop();
    value.rows[0].counts.ADVANCED = 20;
    expect(planMatrixSchema.safeParse(value).success).toBe(false);
  });
  it.each([null, 'child'])(
    'rejects normalized sibling names with distinct IDs under %s',
    (parent) => {
      const value = matrix();
      const parentId = parent ? value.nodes[0].id : null;
      if (!parent) value.nodes[0].name = 'Khái niệm cơ bản';
      else
        value.nodes.push({
          ...value.nodes[0],
          id: randomUUID(),
          parent_id: parentId,
          name: 'Khái niệm cơ bản',
        });
      value.nodes.push({
        ...value.nodes[0],
        id: randomUUID(),
        parent_id: parentId,
        name: '  KHÁI   NIỆM CƠ BẢN  '.normalize('NFD'),
      });
      const result = planMatrixSchema.safeParse(value);
      expect(result.success).toBe(false);
      if (!result.success)
        expect(result.error.issues).toEqual([
          expect.objectContaining({
            message: 'Duplicate sibling chapter name',
            path: ['nodes', value.nodes.length - 1, 'name'],
          }),
        ]);
    },
  );
  it('allows equal normalized names under different parents and preserves accents', () => {
    const value = matrix();
    const otherParent = { ...value.nodes[0], id: randomUUID(), name: 'Queues' };
    value.nodes.push(otherParent);
    value.nodes.push(
      {
        ...value.nodes[0],
        id: randomUUID(),
        parent_id: value.nodes[0].id,
        name: 'Cơ bản',
      },
      {
        ...value.nodes[0],
        id: randomUUID(),
        parent_id: otherParent.id,
        name: ' CƠ BẢN ',
      },
      {
        ...value.nodes[0],
        id: randomUUID(),
        parent_id: otherParent.id,
        name: 'Co ban',
      },
    );
    expect(planMatrixSchema.safeParse(value).success).toBe(true);
  });
  it.each([false, true])(
    'rejects duplicate IDs without looping (reachable cycle: %s)',
    (cyclic) => {
      const root = matrix().nodes[0];
      const nodes = [
        root,
        { ...root, name: 'Repeated', parent_id: cyclic ? root.id : null },
        { ...root, id: randomUUID(), name: 'Leaf', parent_id: root.id },
      ];
      expect(() => topologicalNodes(nodes)).toThrow();
      expect(() =>
        buildMatrix(nodes, [
          {
            question_type: 'SINGLE_CHOICE',
            question_format: 'KNOWLEDGE',
            count: 1,
          },
        ]),
      ).toThrow(PlanOutlineInvalidError);
      expect(planMatrixSchema.safeParse({ ...matrix(), nodes }).success).toBe(
        false,
      );
    },
  );
  it.each([false, true])(
    'reserves unique original sibling names (numeric collision: %s)',
    (numericCollision) => {
      const names = ['A', 'A', 'A (x)', ...(numericCollision ? ['A (2)'] : [])];
      const nodes = names.map((name, index) => ({
        id: randomUUID(),
        parent_id: null,
        name,
        evidence: index === 1 ? 'x' : '',
        source_units: units,
      }));
      const renamed = disambiguateSiblings(nodes, (node) => node.evidence);
      expect(renamed.map((node) => node.name)).toEqual([
        'A',
        numericCollision ? 'A (3)' : 'A (2)',
        'A (x)',
        ...(numericCollision ? ['A (2)'] : []),
      ]);
      expect(
        new Set(renamed.map((node) => normalizedChapterName(node.name))).size,
      ).toBe(nodes.length);
      expect(() =>
        buildMatrix(renamed, [
          {
            question_type: 'SINGLE_CHOICE',
            question_format: 'KNOWLEDGE',
            count: nodes.length,
          },
        ]),
      ).not.toThrow();
      expect(nodes[1].name).toBe('A');
    },
  );
  const config = (count: number) => [
    {
      question_type: 'SINGLE_CHOICE' as const,
      question_format: 'KNOWLEDGE' as const,
      count,
    },
  ];
  const node = (
    name: string,
    parent_id: string | null = null,
    position = 1,
  ) => ({
    id: randomUUID(),
    name,
    parent_id,
    source_units: [{ kind: 'PAGE' as const, position }],
  });

  it.each([false, true])(
    'covers unequal top-level groups before repeating leaves (wrapper: %s)',
    (wrapper) => {
      const root = node('Document');
      const a = node('Large group', wrapper ? root.id : null);
      const b = node('Small group', wrapper ? root.id : null, 2);
      const children = Array.from({ length: 10 }, (_, index) =>
        node(`Leaf ${index}`, a.id, index + 3),
      );
      const nodes = [...(wrapper ? [root] : []), a, ...children, b];
      const value = buildMatrix(nodes, config(2));
      expect(value.rows.map((row) => row.node_id)).toEqual([
        children[0].id,
        b.id,
      ]);
      expect(matrixWarnings(value, config(2))).toContain(
        'PLAN_LEAF_COVERAGE_INCOMPLETE',
      );
      expect(matrixWarnings(value, config(2))).not.toContain(
        'PLAN_TOP_LEVEL_COVERAGE_INCOMPLETE',
      );
    },
  );

  it('warns on uncovered groups without increasing a small question budget or dropping outline nodes', () => {
    const nodes = Array.from({ length: 5 }, (_, index) =>
      node(`Group ${index}`, null, index + 1),
    );
    const value = buildMatrix(nodes, config(2));
    expect(value.nodes).toEqual(nodes);
    expect(value.rows).toHaveLength(2);
    expect(matrixWarnings(value, config(2))).toContain(
      'PLAN_TOP_LEVEL_COVERAGE_INCOMPLETE',
    );
    expect(matchesMatrixConfigs(value, config(2))).toBe(true);
  });

  it('preserves exact ordered slots and creates concrete objectives for each cognition, even for repeated config rows', () => {
    const nodes = [node('Stacks')];
    const configs = [
      ...config(2),
      {
        question_type: 'MULTIPLE_CHOICE' as const,
        question_format: 'APPLYING' as const,
        count: 1,
      },
      ...config(1),
      {
        question_type: 'SINGLE_CHOICE' as const,
        question_format: 'UNDERSTANDING' as const,
        count: 1,
      },
      {
        question_type: 'MULTIPLE_CHOICE' as const,
        question_format: 'ADVANCED' as const,
        count: 1,
      },
    ];
    const before = structuredClone({ nodes, configs });
    const value = buildMatrix(nodes, configs);
    const slots = expandPlanItems(freezeMatrix(randomUUID(), 1, value));
    expect(
      slots.map(({ question_type, question_format }) => ({
        question_type,
        question_format,
      })),
    ).toEqual(
      configs.flatMap(({ count, ...shape }) =>
        Array.from({ length: count }, () => shape),
      ),
    );
    expect(new Set(slots.map((slot) => slot.objective)).size).toBe(4);
    expect(
      slots.every(
        (slot) =>
          slot.objective.includes('Stacks') && slot.objective.length <= 400,
      ),
    ).toBe(true);
    expect(
      slots.find((slot) => slot.question_format === 'APPLYING')?.objective,
    ).toContain('tình huống');
    expect(
      slots.find((slot) => slot.question_format === 'ADVANCED')?.objective,
    ).toContain('Phân tích');
    expect(matchesMatrixConfigs(value, configs)).toBe(true);
    expect({ nodes, configs }).toEqual(before);
    expect(matrixWarnings(value, configs)).toEqual(
      expect.arrayContaining([
        'PLAN_SHARED_SOURCE_SCOPE',
        'PLAN_HIGHER_COGNITION_REQUIRES_EVIDENCE',
      ]),
    );
  });

  it('prefers an equally unused leaf with distinct source units without widening or inventing evidence', () => {
    const a = node('A');
    const b = node('B');
    const aLeaf = node('A leaf', a.id, 1);
    const shared = node('B shared', b.id, 1);
    const distinct = node('B distinct', b.id, 2);
    const value = buildMatrix([a, b, aLeaf, shared, distinct], config(2));
    expect(value.rows.map((row) => [row.node_id, row.source_units])).toEqual([
      [aLeaf.id, aLeaf.source_units],
      [distinct.id, distinct.source_units],
    ]);
  });

  it.each(['orphan', 'cycle', 'empty-scope'])(
    'rejects invalid unallocated nodes rather than silently ignoring them: %s',
    (invalid) => {
      const valid = node('Valid');
      const bad = node('Bad');
      if (invalid === 'empty-scope') bad.source_units = [];
      else bad.parent_id = invalid === 'cycle' ? bad.id : randomUUID();
      expect(() => buildMatrix([valid, bad], config(1))).toThrow(
        PlanOutlineInvalidError,
      );
    },
  );

  it('detects same-total type/cognition substitutions without changing a saved matrix', () => {
    const value = buildMatrix([node('Stacks')], config(2));
    value.rows[0].counts = {
      KNOWLEDGE: 0,
      UNDERSTANDING: 0,
      APPLYING: 2,
      ADVANCED: 0,
    };
    const before = structuredClone(value);
    expect(matrixWarnings(value, config(2))).toContain(
      'PLAN_MATRIX_CONFIG_MISMATCH',
    );
    expect(matchesMatrixConfigs(value, config(2))).toBe(false);
    expect(value).toEqual(before);
  });

  it('sorts deep trees iteratively without a depth limit', () => {
    const nodes = Array.from({ length: 1000 }, (_, index) => ({
      id: randomUUID(),
      name: `Node ${index}`,
      parent_id: null as string | null,
      source_units: units,
    }));
    nodes.forEach((node, index) => {
      node.parent_id = index ? nodes[index - 1].id : null;
    });
    expect(topologicalNodes(nodes.reverse())).toHaveLength(1000);
  });
});
