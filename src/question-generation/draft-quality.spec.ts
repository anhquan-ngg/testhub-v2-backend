import { draftQualityWarnings, qualityWarningsFor } from './draft-quality';

const option = (text: string, isCorrect = false) => ({ text, isCorrect });

describe('draftQualityWarnings', () => {
  it('flags a stem that needs the source document', () => {
    for (const stem of [
      'Theo phần Motivation trong tài liệu, chuẩn hóa là quá trình nào?',
      'Dựa vào slide 7, anomaly là gì?',
      'According to the document, what is normalization?',
      "According to the text editor's manual, what is X?",
      'Based on the text editor\u2019s manual, what is X?',
      'According to the document\u2014what is X?',
      'According to the document\u2013what is X?',
      'In the text-based case study, what is X?',
      'Based on the document-based scenario, what is X?',
    ])
      expect(
        draftQualityWarnings(stem, [
          option('A', true),
          option('B'),
          option('C'),
        ]),
      ).toContain('AI_STEM_REFERS_TO_SOURCE');
  });

  it('does not flag a stand-alone stem that merely contains common words', () => {
    expect(
      draftQualityWarnings('Chuẩn hóa cơ sở dữ liệu nhằm mục đích gì?', [
        option('Giảm dư thừa dữ liệu', true),
        option('Tăng số bảng'),
        option('Xóa khóa chính'),
      ]),
    ).toEqual([]);
  });

  it.each([
    'In document-oriented databases, what is a collection?',
    'Which shortcut works in the text editor?',
    'In text-based protocols, what delimits a message?',
  ])(
    'does not treat technical terminology as a source reference: %s',
    (stem) => {
      expect(qualityWarningsFor({ question_text: stem, options: [] })).toEqual(
        [],
      );
    },
  );

  it('flags a single correct option that is much longer than every distractor', () => {
    const warnings = draftQualityWarnings('Chuẩn hóa là gì?', [
      option(
        'Quá trình loại bỏ các bất thường và sự dư thừa dữ liệu khỏi cơ sở dữ liệu quan hệ.',
        true,
      ),
      option('Gộp mọi bảng.'),
      option('Tạo bản sao.'),
      option('Đổi khóa.'),
    ]);
    expect(warnings).toContain('AI_CORRECT_OPTION_STANDS_OUT');
  });

  it('does not flag comparable option lengths or multi-answer questions', () => {
    expect(
      draftQualityWarnings('Dạng chuẩn nào loại bỏ nhóm lặp?', [
        option('Dạng chuẩn thứ nhất', true),
        option('Dạng chuẩn thứ hai'),
        option('Dạng chuẩn thứ ba'),
        option('Dạng chuẩn BCNF'),
      ]),
    ).toEqual([]);
    expect(
      draftQualityWarnings('Chọn các phát biểu đúng', [
        option(
          'Một phát biểu rất dài và chi tiết về chuẩn hóa dữ liệu quan hệ.',
          true,
        ),
        option(
          'Một phát biểu dài tương tự về loại bỏ dư thừa dữ liệu quan hệ.',
          true,
        ),
        option('Sai.'),
        option('Sai.'),
      ]),
    ).not.toContain('AI_CORRECT_OPTION_STANDS_OUT');
  });

  it('flags repeated options ignoring case and spacing', () => {
    expect(
      draftQualityWarnings('Câu hỏi?', [
        option('Giảm dư thừa', true),
        option('giảm  dư thừa'),
        option('Khác'),
      ]),
    ).toContain('AI_OPTIONS_NOT_DISTINCT');
  });

  it('ignores malformed stored data instead of throwing', () => {
    expect(qualityWarningsFor(null)).toEqual([]);
    expect(qualityWarningsFor({ question_text: 3, options: 'x' })).toEqual([]);
    expect(
      qualityWarningsFor({
        question_text: 'Theo tài liệu, X là gì?',
        options: [{ text: 'A', isCorrect: true }, { bad: true }],
      }),
    ).toEqual(['AI_STEM_REFERS_TO_SOURCE']);
  });
});
