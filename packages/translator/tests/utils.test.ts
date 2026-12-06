import { describe, expect, it } from 'vite-plus/test';
import { filterGlossaryForLines, getPreviousSource } from '../src/utils';

describe('getPreviousSource', () => {
  it('截取前文时不拆开代理对，也不超过长度上限', () => {
    const tail = 'あ'.repeat(499);
    expect(getPreviousSource(['🎟' + tail], 1)).toBe(tail);
    expect(getPreviousSource(['前🎟' + tail], 1, 501)).toBe('🎟' + tail);
    expect(getPreviousSource(['前🎟'], 1, 1)).toBe('');
    expect(getPreviousSource(['前文', '当前行'], 1, 0)).toBe('');
    expect(getPreviousSource(['前文', '当前行'], 1)).toBe('前文');
  });
});

describe('filterGlossaryForLines', () => {
  it('筛选当前原文出现的术语且不改变输入', () => {
    const glossary = { 太郎: '小太郎', 花子: '小花' };
    expect(filterGlossaryForLines(glossary, ['太郎です'])).toEqual({
      太郎: '小太郎',
    });
    expect(glossary).toEqual({ 太郎: '小太郎', 花子: '小花' });
  });
});
