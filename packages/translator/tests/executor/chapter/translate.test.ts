import { afterEach, expect, it, vi } from 'vite-plus/test';
import { TranslationRejected } from '../../../src/errors';
import {
  translateChapter,
  type ChapterOptions,
} from '../../../src/executor/chapter/translate';

const complete = vi.fn<ChapterOptions['complete']>();
const chapter = {
  source: ['甲', '<图片>cover.jpg', '乙'],
  glossary: {},
  rules: '翻译',
  outputFormat: 'json' as const,
  complete,
};

afterEach(() => {
  vi.useRealTimers();
  complete.mockReset();
});

const json = (...ids: string[]) =>
  JSON.stringify({
    translations: ids.map((id) => ({ id, text: `译${id}` })),
  });

it('JSON 拒绝乱序、重复及缺少编号的译文，按原行号回填图片', async () => {
  complete
    .mockResolvedValueOnce(json('p0002', 'p0000'))
    .mockResolvedValueOnce(json('p0000', 'p0000'))
    .mockResolvedValueOnce('{"translations":["甲","乙"]}')
    .mockResolvedValueOnce(json('p0000', 'p0002'));
  await expect(translateChapter(chapter)).resolves.toEqual([
    '译p0000',
    '<图片>cover.jpg',
    '译p0002',
  ]);
  expect(complete).toHaveBeenCalledTimes(4);
  expect(complete.mock.calls[0][0][0].content).toContain('"id"');
});

it('图片和空行无需请求，鉴权失败不重试或拆批', async () => {
  const error = new Error('invalid key');
  complete.mockRejectedValue(error);
  const source = ['<图片>cover.jpg', '  '];
  await expect(translateChapter({ ...chapter, source })).resolves.toEqual(
    source,
  );
  expect(complete).not.toHaveBeenCalled();
  await expect(translateChapter(chapter)).rejects.toBe(error);
  expect(complete).toHaveBeenCalledOnce();
});

it('传输失败指数退避，耗尽后不二分，也不把传输错误写入提示词', async () => {
  vi.useFakeTimers();
  const error = new TranslationRejected('request', 'HTTP 429');
  complete.mockRejectedValue(error);
  const result = expect(translateChapter(chapter)).rejects.toBe(error);
  await vi.advanceTimersByTimeAsync(6999);
  expect(complete).toHaveBeenCalledTimes(3);
  await vi.advanceTimersByTimeAsync(1);
  await result;
  expect(complete).toHaveBeenCalledTimes(4);
  expect(complete.mock.calls[3][0]).toEqual(complete.mock.calls[0][0]);
});

it('退避期间取消立即结束，不再请求', async () => {
  vi.useFakeTimers();
  const controller = new AbortController();
  complete.mockRejectedValue(new TranslationRejected('request', 'timeout'));
  const result = translateChapter({ ...chapter, signal: controller.signal });
  await vi.advanceTimersByTimeAsync(0);
  controller.abort();
  await expect(result).rejects.toBe(controller.signal.reason);
  expect(vi.getTimerCount()).toBe(0);
  expect(complete).toHaveBeenCalledOnce();
});

it('输出截断直接二分，图片不进入整章、当前批或已译上下文', async () => {
  complete
    .mockRejectedValueOnce(new TranslationRejected('degraded', 'length'))
    .mockResolvedValueOnce(json('p0000'))
    .mockResolvedValueOnce(json('p0002'));
  await expect(translateChapter(chapter)).resolves.toEqual([
    '译p0000',
    '<图片>cover.jpg',
    '译p0002',
  ]);
  expect(complete).toHaveBeenCalledTimes(3);
  for (const [messages] of complete.mock.calls) {
    expect(messages[1].content).not.toContain('cover.jpg');
  }
});

it('keeps whole-chapter context, batch numbering, blank lines and indentation', async () => {
  const source = Array.from({ length: 22 }, (_, index) => `source-${index}`);
  source[0] = '  source-0';
  source[1] = '';
  complete.mockImplementation(async (messages) => {
    const prompt = messages[1].content;
    const batch = prompt.match(
      /<current_batch>\n([\s\S]*?)\n<\/current_batch>/,
    )![1];
    return batch
      .split('\n')
      .map((line) => {
        const id = line.split('#')[0];
        return `${id}#translation-${Number(id.slice(1))}`;
      })
      .join('\n');
  });
  const onBatchStart = vi.fn();
  const result = await translateChapter({
    ...chapter,
    source,
    outputFormat: 'paragraph-id',
    onBatchStart,
  });
  expect(result).toEqual(
    source.map((line, index) =>
      !line ? '' : `${index === 0 ? '  ' : ''}translation-${index}`,
    ),
  );
  expect(onBatchStart.mock.calls).toEqual([
    [{ index: 0, start: 0, end: 20 }],
    [{ index: 1, start: 20, end: 22 }],
  ]);
  expect(complete).toHaveBeenCalledTimes(2);
  expect(complete.mock.calls[0][0][1].content).toContain('p0021#source-21');
  expect(complete.mock.calls[1][0][1].content).toContain(
    'p0000#  translation-0',
  );
});

it('keeps the existing correction budget and binary split recovery', async () => {
  for (let index = 0; index < 4; index++) {
    complete.mockResolvedValueOnce('invalid');
  }
  complete.mockResolvedValueOnce('p0000#left');
  complete.mockResolvedValueOnce('p0001#right');
  const onBatchComplete = vi.fn();
  await expect(
    translateChapter({
      ...chapter,
      source: ['one', 'two'],
      outputFormat: 'paragraph-id',
      onBatchComplete,
    }),
  ).resolves.toEqual(['left', 'right']);
  expect(complete).toHaveBeenCalledTimes(6);
  expect(onBatchComplete).toHaveBeenCalledExactlyOnceWith(
    { index: 0, start: 0, end: 2 },
    ['left', 'right'],
  );
});

it('does not accept a response after cancellation', async () => {
  const controller = new AbortController();
  complete.mockImplementationOnce(async () => {
    controller.abort();
    return 'p0000#late';
  });
  const onBatchComplete = vi.fn();
  await expect(
    translateChapter({
      ...chapter,
      source: ['one'],
      outputFormat: 'paragraph-id',
      signal: controller.signal,
      onBatchComplete,
    }),
  ).rejects.toMatchObject({ name: 'AbortError' });
  expect(onBatchComplete).not.toHaveBeenCalled();
});
