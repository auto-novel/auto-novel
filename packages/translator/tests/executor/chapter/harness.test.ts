import { afterEach, expect, it, vi } from 'vite-plus/test';
import { TranslationRejected } from '../../../src/errors';
import { translateChapter } from '../../../src/executor/chapter/harness';
import { harnessPresets } from '../../../src/metadata';
import {
  createPiAiCompletion,
  PiAiRequestError,
} from '../../../src/translator/llm-client';

vi.mock(import('../../../src/translator/llm-client'), async (original) => ({
  ...(await original()),
  createPiAiCompletion: vi.fn(),
}));

const preset = {
  ...harnessPresets[0].models[0],
  outputFormat: 'paragraph-id' as const,
};

afterEach(() => {
  vi.useRealTimers();
  vi.resetAllMocks();
});

const chapter = {
  source: ['甲', '<图片>cover.jpg', '乙'],
  glossary: {},
  preset: harnessPresets[0].models[0],
  apiKey: 'key',
};
const json = (...ids: string[]) => ({
  text: JSON.stringify({
    translations: ids.map((id) => ({ id, text: `译${id}` })),
  }),
});

it('DeepSeek JSON 拒绝乱序、重复及缺少编号的译文，按原行号回填图片', async () => {
  const completion = vi
    .mocked(createPiAiCompletion)
    .mockResolvedValueOnce(json('p0002', 'p0000'))
    .mockResolvedValueOnce(json('p0000', 'p0000'))
    .mockResolvedValueOnce({ text: '{"translations":["甲","乙"]}' })
    .mockResolvedValueOnce(json('p0000', 'p0002'));
  await expect(translateChapter(chapter)).resolves.toEqual([
    '译p0000',
    '<图片>cover.jpg',
    '译p0002',
  ]);
  expect(completion).toHaveBeenCalledTimes(4);
  expect(completion.mock.calls[0][0].messages[0].content).toContain('"id"');
});

it('图片和空行无需请求，鉴权失败不重试或拆批', async () => {
  const error = new PiAiRequestError('openai-responses', 401, 'invalid key');
  const completion = vi.mocked(createPiAiCompletion).mockRejectedValue(error);
  const source = ['<图片>cover.jpg', '  '];
  await expect(translateChapter({ ...chapter, source })).resolves.toEqual(
    source,
  );
  expect(completion).not.toHaveBeenCalled();
  await expect(translateChapter(chapter)).rejects.toBe(error);
  expect(completion).toHaveBeenCalledOnce();
});

it('传输失败指数退避，耗尽后不二分，也不把传输错误写入提示词', async () => {
  vi.useFakeTimers();
  const error = new TranslationRejected('request', 'HTTP 429');
  const completion = vi.mocked(createPiAiCompletion).mockRejectedValue(error);
  const result = expect(translateChapter(chapter)).rejects.toBe(error);
  await vi.advanceTimersByTimeAsync(6999);
  expect(completion).toHaveBeenCalledTimes(3);
  await vi.advanceTimersByTimeAsync(1);
  await result;
  expect(completion).toHaveBeenCalledTimes(4);
  expect(completion.mock.calls[3][0].messages).toEqual(
    completion.mock.calls[0][0].messages,
  );
});

it('退避期间取消立即结束，不再请求', async () => {
  vi.useFakeTimers();
  const controller = new AbortController();
  const completion = vi
    .mocked(createPiAiCompletion)
    .mockRejectedValue(new TranslationRejected('request', 'timeout'));
  const result = translateChapter({ ...chapter, signal: controller.signal });
  await vi.advanceTimersByTimeAsync(0);
  controller.abort();
  await expect(result).rejects.toBe(controller.signal.reason);
  expect(vi.getTimerCount()).toBe(0);
  expect(completion).toHaveBeenCalledOnce();
});

it('输出截断直接二分，图片不进入整章、当前批或已译上下文', async () => {
  const completion = vi
    .mocked(createPiAiCompletion)
    .mockRejectedValueOnce(new TranslationRejected('degraded', 'length'))
    .mockResolvedValueOnce(json('p0000'))
    .mockResolvedValueOnce(json('p0002'));
  await expect(translateChapter(chapter)).resolves.toEqual([
    '译p0000',
    '<图片>cover.jpg',
    '译p0002',
  ]);
  expect(completion).toHaveBeenCalledTimes(3);
  for (const [request] of completion.mock.calls) {
    expect(request.messages[1].content).not.toContain('cover.jpg');
  }
});

it('keeps whole-chapter context, batch numbering, blank lines and indentation', async () => {
  const source = Array.from({ length: 22 }, (_, index) => `source-${index}`);
  source[0] = '  source-0';
  source[1] = '';
  vi.mocked(createPiAiCompletion).mockImplementation(async (request) => {
    const prompt = request.messages[1].content;
    const batch = prompt.match(
      /<current_batch>\n([\s\S]*?)\n<\/current_batch>/,
    )![1];
    return {
      text: batch
        .split('\n')
        .map((line) => {
          const id = line.split('#')[0];
          return `${id}#translation-${Number(id.slice(1))}`;
        })
        .join('\n'),
    };
  });
  const onBatchStart = vi.fn();
  const result = await translateChapter({
    source,
    glossary: {},
    preset,
    apiKey: 'key',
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
  expect(createPiAiCompletion).toHaveBeenCalledTimes(2);
  expect(
    vi.mocked(createPiAiCompletion).mock.calls[0][0].messages[1].content,
  ).toContain('p0021#source-21');
  expect(
    vi.mocked(createPiAiCompletion).mock.calls[1][0].messages[1].content,
  ).toContain('p0000#  translation-0');
});

it('keeps the existing correction budget and binary split recovery', async () => {
  const completion = vi.mocked(createPiAiCompletion);
  for (let index = 0; index < 4; index++) {
    completion.mockResolvedValueOnce({ text: 'invalid' });
  }
  completion.mockResolvedValueOnce({ text: 'p0000#left' });
  completion.mockResolvedValueOnce({ text: 'p0001#right' });
  const onBatchComplete = vi.fn();
  await expect(
    translateChapter({
      source: ['one', 'two'],
      glossary: {},
      preset,
      apiKey: 'key',
      onBatchComplete,
    }),
  ).resolves.toEqual(['left', 'right']);
  expect(completion).toHaveBeenCalledTimes(6);
  expect(onBatchComplete).toHaveBeenCalledExactlyOnceWith(
    { index: 0, start: 0, end: 2 },
    ['left', 'right'],
  );
});

it('does not accept a response after cancellation', async () => {
  const controller = new AbortController();
  vi.mocked(createPiAiCompletion).mockImplementationOnce(async () => {
    controller.abort();
    return { text: 'p0000#late' };
  });
  const onBatchComplete = vi.fn();
  await expect(
    translateChapter({
      source: ['one'],
      glossary: {},
      preset,
      apiKey: 'key',
      signal: controller.signal,
      onBatchComplete,
    }),
  ).rejects.toMatchObject({ name: 'AbortError' });
  expect(onBatchComplete).not.toHaveBeenCalled();
});
