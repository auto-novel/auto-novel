import { describe, expect, it } from 'vite-plus/test';
import {
  isPassthroughLine,
  mergeTranslatedLines,
  splitPassthroughLines,
  validateTranslationLines,
  postprocessTranslationLines,
} from '../src/lines';

describe('翻译行预处理与格式恢复', () => {
  it('识别直通行并恢复原文布局，重复处理不改变结果', () => {
    const original = ['　原文', '  ', '<图片>https://example.test/a.jpg'];
    const translated = ['  译文', '多余内容', '图片'];
    expect(original.map(isPassthroughLine)).toEqual([false, true, true]);
    const result = postprocessTranslationLines(original, translated);
    expect(result).toEqual(['　译文', '  ', original[2]]);
    expect(postprocessTranslationLines(original, result)).toEqual(result);
    expect(translated).toEqual(['  译文', '多余内容', '图片']);
  });

  it.each([
    ['　「こんにちは」', '你好', '　「你好」'],
    ['『こんにちは』', '你好', '『你好』'],
    ['“こんにちは”', '你好', '“你好”'],
    ['‘こんにちは’', '你好', '‘你好’'],
    ['"こんにちは"', '你好', '"你好"'],
    ['「こんにちは」', '「你好', '「你好」'],
    ['「こんにちは」', '你好」', '「你好」'],
    ['「こんにちは」', '“你好”', '“你好”'],
    ['「こんにちは」', '“你好', '“你好”'],
    ['「こんにちは」', '你好”', '“你好”'],
    ['「こんにちは', '你好', '你好'],
    ['こんにちは」', '你好', '你好'],
    ['「こんにちは', '“你好', '“你好'],
    ['こんにちは」', '你好”', '你好”'],
    ['「こんにちは」', '"你好', '"你好"'],
    ['「こんにちは」', '你好"', '"你好"'],
    ['「はい」と彼は言った', '他说：“是的。”', '他说：“是的。”'],
    ['彼は言った。「はい」', '“是的。”他说。', '“是的。”他说。'],
    ['「好きな言葉は『希望』」', '最喜欢的词是“希望”', '最喜欢的词是“希望”'],
    [
      '「はい」と彼は言った。「いいえ」',
      '是的，他说。不。',
      '是的，他说。不。',
    ],
    ['「こんにちは」「さようなら」', '你好，再见', '你好，再见'],
    ['"はい"と彼は言った。"いいえ"', '是的，他说。不。', '是的，他说。不。'],
    ['「『こんにちは」', '你好', '你好'],
    ['「『こんにちは』」', '你好', '「你好」'],
    ['「こんにちは」', '“他说‘你好’”', '“他说‘你好’”'],
    ['「こんにちは」', '“他说‘你好’', '“他说‘你好’”'],
    ['「こんにちは」', '他说‘你好’”', '“他说‘你好’”'],
    ['「こんにちは」', '“他说‘你好”', '“他说‘你好”'],
    ['「こんにちは」', '“他说‘你好”’', '“他说‘你好”’'],
    ['「こんにちは」', '他说“你好', '他说“你好'],
    ['「こんにちは」', '你好”他说', '你好”他说'],
    ['「こんにちは」', '你好」「世界', '你好」「世界'],
    ['\t「こんにちは」　', '  你好 \t', '\t「你好」 \t'],
    ['（こんにちは）', '你好', '你好'],
    ['こんにちは', '“你好”', '“你好”'],
    ['彼は「こんにちは」と言った', '他说你好', '他说你好'],
  ])(
    '恢复缺失引号且重复处理不变：%s / %s',
    (original, translated, expected) => {
      const result = postprocessTranslationLines([original], [translated]);
      expect(result).toEqual([expected]);
      expect(postprocessTranslationLines([original], result)).toEqual(result);
    },
  );

  it('拒绝错行、行内换行及无效元素', () => {
    expect(() => validateTranslationLines(['原文'], [])).toThrow('行数');
    for (const line of ['译\n文', '译\r文', undefined]) {
      expect(() =>
        validateTranslationLines(['原文'], [line] as string[]),
      ).toThrow('无效内容');
    }
  });

  it('拆分透传行后回填，模型只看到内容行', () => {
    const lines = ['　「原文」', '  ', '<图片>https://example.test/a.jpg'];
    const { indexes, content } = splitPassthroughLines(lines);
    expect(content).toEqual(['　「原文」']);
    expect(indexes).toEqual([0]);
    expect(mergeTranslatedLines(lines, indexes, ['译文'])).toEqual([
      '　「译文」',
      '  ',
      lines[2],
    ]);
    expect(() => mergeTranslatedLines(lines, indexes, [])).toThrow('行数');
  });
});
