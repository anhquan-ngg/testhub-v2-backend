import JSZip from 'jszip';

export type ExportQuestion = {
  number: number;
  text: string;
  options: { text: string; isCorrect: boolean }[];
  multiple: boolean;
  correct_answer?: string;
};
export type ExportSet = {
  title: string;
  includeAnswers: boolean;
  questions: ExportQuestion[];
};

const LETTERS = ['A', 'B', 'C', 'D'];
const ANSWER_LINE = '________________________________________';

function answerText(question: ExportQuestion): string {
  return (
    question.correct_answer ??
    question.options
      .flatMap((option, index) => (option.isCorrect ? [LETTERS[index]] : []))
      .join(', ')
  );
}

/** Escape text for both XML and HTML contexts. */
export function escapeMarkup(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

/** Characters XML 1.0 forbids would make Word reject the whole file. */
function xmlSafe(value: string): string {
  return escapeMarkup(
    // eslint-disable-next-line no-control-regex
    value.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\uFFFE\uFFFF]/g, ''),
  );
}

function paragraph(
  text: string,
  options: { bold?: boolean; size?: number } = {},
) {
  const run = `<w:r><w:rPr>${options.bold ? '<w:b/>' : ''}${
    options.size ? `<w:sz w:val="${options.size}"/>` : ''
  }</w:rPr><w:t xml:space="preserve">${xmlSafe(text)}</w:t></w:r>`;
  return `<w:p>${run}</w:p>`;
}

/** Build a plain .docx (title, numbered questions, lettered options, optional answer key). */
export async function buildDocx(set: ExportSet): Promise<Buffer> {
  const body: string[] = [paragraph(set.title, { bold: true, size: 32 })];
  for (const question of set.questions) {
    body.push(
      paragraph(`${question.number}. ${question.text}`, { bold: true }),
    );
    if (question.multiple) body.push(paragraph('(Chọn tất cả đáp án đúng)'));
    if (!question.options.length) body.push(paragraph(ANSWER_LINE));
    question.options.forEach((option, index) =>
      body.push(paragraph(`${LETTERS[index]}. ${option.text}`)),
    );
  }
  if (set.includeAnswers) {
    body.push(paragraph('Đáp án', { bold: true, size: 28 }));
    for (const question of set.questions)
      body.push(paragraph(`${question.number}. ${answerText(question)}`));
  }
  const zip = new JSZip();
  zip.file(
    '[Content_Types].xml',
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>',
  );
  zip.file(
    '_rels/.rels',
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>',
  );
  zip.file(
    'word/document.xml',
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>${body.join('')}</w:body></w:document>`,
  );
  return zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' });
}

/** Self-contained printable HTML with no external resources. */
export function buildHtml(set: ExportSet): string {
  const items = set.questions
    .map(
      (question) =>
        `<section><h2>${question.number}. ${escapeMarkup(question.text)}</h2>${
          question.multiple ? '<p class="hint">Chọn tất cả đáp án đúng</p>' : ''
        }${
          question.options.length
            ? `<ol type="A">${question.options
                .map((option) => `<li>${escapeMarkup(option.text)}</li>`)
                .join('')}</ol>`
            : `<p>${ANSWER_LINE}</p>`
        }</section>`,
    )
    .join('');
  const key = set.includeAnswers
    ? `<section class="key"><h2>Đáp án</h2><p>${set.questions
        .map(
          (question) =>
            `${question.number}. ${escapeMarkup(answerText(question))}`,
        )
        .join(' &nbsp; ')}</p></section>`
    : '';
  return `<!doctype html><html lang="vi"><head><meta charset="utf-8"><title>${escapeMarkup(
    set.title,
  )}</title><style>body{font-family:Arial,sans-serif;font-size:13px;line-height:1.5;margin:24px}h1{font-size:20px}h2{font-size:14px;margin:16px 0 4px}ol{margin:4px 0 0 20px}section h2,ol li,section.key p{white-space:pre-wrap}.hint{color:#555;font-style:italic;margin:0}section{break-inside:avoid}</style></head><body><h1>${escapeMarkup(
    set.title,
  )}</h1>${items}${key}</body></html>`;
}
