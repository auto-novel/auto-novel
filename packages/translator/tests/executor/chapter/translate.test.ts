import { afterEach, expect, it, vi } from 'vite-plus/test';
import { TranslationRejected } from '../../../src/errors';
import {
  translateChapter,
  type ChapterBackend,
} from '../../../src/executor/chapter/translate';

const request = vi.fn<ReturnType<ChapterBackend>>();
const backend = vi.fn<ChapterBackend>(() => request);
const chapter = {
  source: ['甲', '<图片>cover.jpg', '乙'],
  glossary: {},
  backend,
};

afterEach(() => {
  vi.useRealTimers();
  request.mockReset();
  backend.mockClear();
});

it('图片和空行无需请求，鉴权失败不重试或拆批', async () => {
  const error = new Error('invalid key');
  request.mockRejectedValue(error);
  const source = ['<图片>cover.jpg', '  '];
  await expect(translateChapter({ ...chapter, source })).resolves.toEqual(
    source,
  );
  expect(request).not.toHaveBeenCalled();
  await expect(translateChapter(chapter)).rejects.toBe(error);
  expect(request).toHaveBeenCalledOnce();
});

it('传输失败指数退避，耗尽后不二分，也不传递纠错信息', async () => {
  vi.useFakeTimers();
  const error = new TranslationRejected('request', 'HTTP 429');
  request.mockRejectedValue(error);
  const result = expect(translateChapter(chapter)).rejects.toBe(error);
  await vi.advanceTimersByTimeAsync(6999);
  expect(request).toHaveBeenCalledTimes(3);
  await vi.advanceTimersByTimeAsync(1);
  await result;
  expect(request).toHaveBeenCalledTimes(4);
  for (const [batch] of request.mock.calls) {
    expect(batch.correction).toBeUndefined();
  }
});

it('退避期间取消立即结束，不再请求', async () => {
  vi.useFakeTimers();
  const controller = new AbortController();
  request.mockRejectedValue(new TranslationRejected('request', 'timeout'));
  const result = translateChapter({ ...chapter, signal: controller.signal });
  await vi.advanceTimersByTimeAsync(0);
  controller.abort();
  await expect(result).rejects.toBe(controller.signal.reason);
  expect(vi.getTimerCount()).toBe(0);
  expect(request).toHaveBeenCalledOnce();
});

it('输出截断直接二分，右半批沿用原行号及含图片的已译上下文', async () => {
  request
    .mockRejectedValueOnce(new TranslationRejected('degraded', 'length'))
    .mockResolvedValueOnce(['译甲'])
    .mockResolvedValueOnce(['译乙']);
  await expect(translateChapter(chapter)).resolves.toEqual([
    '译甲',
    '<图片>cover.jpg',
    '译乙',
  ]);
  expect(request).toHaveBeenCalledTimes(3);
  expect(request.mock.calls[2][0]).toMatchObject({
    lines: [{ index: 2, text: '乙' }],
    previous: ['译甲', '<图片>cover.jpg'],
  });
});

it('每章只初始化一次，按原文分批并保留空行和缩进', async () => {
  const source = Array.from({ length: 22 }, (_, index) => `source-${index}`);
  source[0] = '  source-0';
  source[1] = '';
  request.mockImplementation(async ({ lines, previous }) => {
    expect(previous).toHaveLength(lines[0].index);
    return lines.map(({ index }) => `translation-${index}`);
  });
  const onBatchStart = vi.fn();
  const result = await translateChapter({ ...chapter, source, onBatchStart });
  expect(backend).toHaveBeenCalledExactlyOnceWith(source, chapter.glossary);
  expect(request).toHaveBeenCalledTimes(2);
  expect(result).toEqual(
    source.map((line, index) =>
      !line ? '' : `${index === 0 ? '  ' : ''}translation-${index}`,
    ),
  );
  expect(onBatchStart.mock.calls).toEqual([
    [{ index: 0, start: 0, end: 20 }],
    [{ index: 1, start: 20, end: 22 }],
  ]);
});

it('内容纠错三次后拆批，子批不继承纠错信息，整批只完成一次', async () => {
  for (let index = 0; index < 4; index++) {
    request.mockRejectedValueOnce(new TranslationRejected('lines', '漏段'));
  }
  request.mockResolvedValueOnce(['left']).mockResolvedValueOnce(['right']);
  const onBatchComplete = vi.fn();
  await expect(
    translateChapter({ ...chapter, source: ['one', 'two'], onBatchComplete }),
  ).resolves.toEqual(['left', 'right']);
  expect(request.mock.calls.map(([batch]) => batch.correction)).toEqual([
    undefined,
    '漏段',
    '漏段',
    '漏段',
    undefined,
    undefined,
  ]);
  expect(onBatchComplete).toHaveBeenCalledExactlyOnceWith(
    { index: 0, start: 0, end: 2 },
    ['left', 'right'],
  );
});

it('取消后不接收迟到的译文', async () => {
  const controller = new AbortController();
  request.mockImplementationOnce(async ({ signal }) => {
    expect(signal).toBe(controller.signal);
    controller.abort();
    return ['late'];
  });
  const onBatchComplete = vi.fn();
  await expect(
    translateChapter({
      ...chapter,
      source: ['one'],
      signal: controller.signal,
      onBatchComplete,
    }),
  ).rejects.toMatchObject({ name: 'AbortError' });
  expect(onBatchComplete).not.toHaveBeenCalled();
});
