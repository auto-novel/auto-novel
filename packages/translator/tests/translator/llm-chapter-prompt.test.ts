import { expect, it, vi } from 'vite-plus/test';
import { translateChapter } from '../../src/executor/chapter/translate';
import { createChapterBackend } from '../../src/translator/llm-chapter-prompt';

const source = ['甲', '<图片>cover.jpg', '乙'];
const json = (...ids: string[]) =>
  JSON.stringify({
    translations: ids.map((id) => ({ id, text: `译${id}` })),
  });

it('JSON 拒绝乱序、重复及缺少编号的译文，按原行号回填图片', async () => {
  const complete = vi
    .fn<Parameters<typeof createChapterBackend>[1]>()
    .mockResolvedValueOnce(json('p0002', 'p0000'))
    .mockResolvedValueOnce(json('p0000', 'p0000'))
    .mockResolvedValueOnce('{"translations":["甲","乙"]}')
    .mockResolvedValueOnce(json('p0000', 'p0002'));
  const backend = createChapterBackend(
    { rules: '翻译', outputFormat: 'json' },
    complete,
  );
  await expect(
    translateChapter({ source, glossary: {}, backend }),
  ).resolves.toEqual(['译p0000', '<图片>cover.jpg', '译p0002']);
  expect(complete).toHaveBeenCalledTimes(4);
  expect(complete.mock.calls[0][0][0].content).toContain('"id"');
  expect(complete.mock.calls[1][0][1].content).toContain(
    '上次翻译失败：段落 ID 不匹配',
  );
});

it('整章、已译及当前批次按原行号编号，过滤图片和空行', async () => {
  const complete = vi
    .fn<Parameters<typeof createChapterBackend>[1]>()
    .mockResolvedValueOnce('p0003#译乙');
  const backend = createChapterBackend(
    { rules: '翻译', outputFormat: 'paragraph-id' },
    complete,
  );
  const request = backend(['甲', '<图片>cover.jpg', '', '乙'], {});
  await expect(
    request({
      lines: [{ index: 3, text: '乙' }],
      previous: ['  译甲', '<图片>cover.jpg', ''],
    }),
  ).resolves.toEqual(['译乙']);
  const prompt = complete.mock.calls[0][0][1].content;
  expect(prompt).toContain(
    '<chapter_source>\np0000#甲\np0003#乙\n</chapter_source>',
  );
  expect(prompt).toContain(
    '<translated_so_far>\np0000#  译甲\n</translated_so_far>',
  );
  expect(prompt).toContain('<current_batch>\np0003#乙\n</current_batch>');
  expect(prompt).not.toContain('上次翻译失败');
});
