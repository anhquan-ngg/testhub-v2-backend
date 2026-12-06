/** Local, deterministic exam-readiness hints for AI drafts; they never reject a draft or change its content. */
export const DRAFT_QUALITY_WARNINGS = [
  'AI_STEM_REFERS_TO_SOURCE',
  'AI_CORRECT_OPTION_STANDS_OUT',
  'AI_OPTIONS_NOT_DISTINCT',
] as const;
export type DraftQualityWarning = (typeof DRAFT_QUALITY_WARNINGS)[number];

type DraftOption = { text: string; isCorrect: boolean };

// A student sitting an exam has no slide, page or "the document" to consult.
const SOURCE_REFERENCE =
  /\b(?:theo|trong|dựa\s+(?:vào|trên)|căn\s+cứ)\s+(?:phần|mục|tài\s+liệu|slide|trang|bài\s+giảng|nội\s+dung|đoạn|văn\s+bản)\b|\b(?:according\s+to|based\s+on|in)\s+(?:the\s+)?(?:(?:document|text)[-\u2010\u2011]based\s+(?:case\s+stud(?:y|ies)|scenarios?|examples?|exercises?|passages?|excerpts?|readings?|materials?)\b|(?:document|text(?:\s+editor['\u2019]s\s+manual|(?!\s+editor\b))|slide|passage|excerpt|section|page)\b(?![-\u2010\u2011]))|\b(?:slide|trang|page)\s*\d+\b|\bexcerpt\b/i;

const MIN_OPTIONS_FOR_LENGTH_CHECK = 3;
const LENGTH_RATIO = 1.8;
const MIN_LENGTH_GAP = 25;

const normalize = (value: string) =>
  value.toLowerCase().replace(/\s+/g, ' ').trim();

/** Flag stems that need the source, correct options that stand out by length, and repeated options. */
export function draftQualityWarnings(
  questionText: string,
  options: DraftOption[],
): DraftQualityWarning[] {
  const warnings: DraftQualityWarning[] = [];
  if (SOURCE_REFERENCE.test(questionText))
    warnings.push('AI_STEM_REFERS_TO_SOURCE');
  const texts = options.map((option) => normalize(option.text));
  if (new Set(texts).size !== texts.length)
    warnings.push('AI_OPTIONS_NOT_DISTINCT');
  const correct = options.filter((option) => option.isCorrect);
  const wrong = options.filter((option) => !option.isCorrect);
  if (
    options.length >= MIN_OPTIONS_FOR_LENGTH_CHECK &&
    correct.length === 1 &&
    wrong.length >= 2
  ) {
    const own = normalize(correct[0].text).length;
    const longestWrong = Math.max(
      ...wrong.map((option) => normalize(option.text).length),
    );
    const average =
      wrong.reduce((sum, option) => sum + normalize(option.text).length, 0) /
      wrong.length;
    // Only a correct option that is both the longest and clearly longer than the typical distractor.
    if (
      own > longestWrong &&
      own > average * LENGTH_RATIO &&
      own - average >= MIN_LENGTH_GAP
    )
      warnings.push('AI_CORRECT_OPTION_STANDS_OUT');
  }
  return warnings;
}

/** Narrow unknown stored question data safely before computing hints. */
export function qualityWarningsFor(data: unknown): DraftQualityWarning[] {
  if (!data || typeof data !== 'object') return [];
  const value = data as { question_text?: unknown; options?: unknown };
  if (typeof value.question_text !== 'string' || !Array.isArray(value.options))
    return [];
  const options = value.options.flatMap((option: unknown) => {
    if (!option || typeof option !== 'object') return [];
    const item = option as { text?: unknown; isCorrect?: unknown };
    return typeof item.text === 'string' && typeof item.isCorrect === 'boolean'
      ? [{ text: item.text, isCorrect: item.isCorrect }]
      : [];
  });
  return draftQualityWarnings(value.question_text, options);
}
