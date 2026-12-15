import { describe, expect, it } from 'vite-plus/test';
import {
  assembleSegments,
  segmentLines,
} from '../../../src/executor/segment/split';
import type { TranslationHistory } from '../../../src/types';

describe('segmentLines', () => {
  it('空输入无分段，默认合并全部行', () => {
    expect(segmentLines([])).toEqual([]);
    expect(segmentLines(['a', 'b', 'c'])).toEqual([{ start: 0, end: 3 }]);
  });

  it('按行数上限分段', () => {
    expect(segmentLines(['a', 'b', 'c'], undefined, 2)).toEqual([
      { start: 0, end: 2 },
      { start: 2, end: 3 },
    ]);
  });

  it('字符数上限优先，超长单行独立成段后仍可合并后续行', () => {
    const ranges = [
      { start: 0, end: 1 },
      { start: 1, end: 3 },
    ];
    expect(segmentLines(['12345', '67890', 'abc'], 10, 100)).toEqual(ranges);
    expect(segmentLines(['helloo', 'a', 'b'], 5)).toEqual(ranges);
  });

  it.each([
    [11, [{ start: 0, end: 3 }]],
    [
      10,
      [
        { start: 0, end: 2 },
        { start: 2, end: 3 },
      ],
    ],
  ])('按包含行间换行的字符上限 %s 分段', (limit, expected) => {
    expect(segmentLines(['abc', 'abc', 'abc'], limit)).toEqual(expected);
  });
});

describe('assembleSegments', () => {
  const lines = ['cat', 'dog', 'bird'];
  const ranges = [
    { start: 0, end: 2 },
    { start: 2, end: 3 },
  ];
  const glossary = { cat: '猫', dog: '狗', bird: '鸟', missing: '无关' };
  const history: TranslationHistory = {
    lines,
    translatedLines: ['猫', '狗', '鸟'],
    glossary: { ...glossary, old: '历史无关词条' },
  };

  it('分段独立筛选术语、携带前文，没有历史时不提供复用译文', () => {
    expect(assembleSegments(lines, ranges, glossary)).toEqual([
      {
        range: ranges[0],
        lines: ['cat', 'dog'],
        context: { glossary: { cat: '猫', dog: '狗' }, previousSource: '' },
        reusableLines: undefined,
      },
      {
        range: ranges[1],
        lines: ['bird'],
        context: { glossary: { bird: '鸟' }, previousSource: 'cat\ndog' },
        reusableLines: undefined,
      },
    ]);
  });

  it('按范围复用原文与术语一致的历史，忽略无关词条', () => {
    expect(
      assembleSegments(lines, ranges, glossary, history).map(
        (segment) => segment.reusableLines,
      ),
    ).toEqual([['猫', '狗'], ['鸟']]);
  });

  it.each([
    {
      reason: '当前段原文变化',
      oldLines: ['cat', 'dog', 'changed'],
      oldGlossary: glossary,
    },
    {
      reason: '仅前文变化',
      oldLines: ['changed', 'dog', 'bird'],
      oldGlossary: glossary,
    },
    {
      reason: '术语缺失',
      oldLines: lines,
      oldGlossary: { cat: '猫', dog: '狗' },
    },
    {
      reason: '术语译文变化',
      oldLines: lines,
      oldGlossary: { ...glossary, bird: '旧译文' },
    },
  ])('$reason 时不复用该段历史', ({ oldLines, oldGlossary }) => {
    const [segment] = assembleSegments(lines, [ranges[1]], glossary, {
      ...history,
      lines: oldLines,
      glossary: oldGlossary,
    });
    expect(segment.context?.previousSource).toBe('cat\ndog');
    expect(segment.reusableLines).toBeUndefined();
  });
});
