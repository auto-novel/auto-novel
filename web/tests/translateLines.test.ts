import { beforeEach, describe, expect, it, vi } from 'vite-plus/test';

import { translateLines } from '../src/domain/translator/translate-lines';

const mocks = vi.hoisted(() => ({
  createTranslator: vi.fn(),
  translate: vi.fn(),
}));

vi.mock('@auto-novel/translator', () => ({
  createTranslator: mocks.createTranslator,
}));

const config = { id: 'sakura' as const, endpoint: 'http://localhost:8080' };

beforeEach(() => {
  vi.resetAllMocks();
  mocks.createTranslator.mockResolvedValue({ translate: mocks.translate });
});

describe('translateLines', () => {
  it('translates directly with configured segmentation and no implicit cache', async () => {
    const result = Object.freeze(['译文']);
    mocks.translate.mockResolvedValue(result);
    const signal = new AbortController().signal;

    await expect(
      translateLines(['原文'], { ...config, segLength: 1000 }, signal),
    ).resolves.toEqual(['译文']);
    expect(mocks.createTranslator).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: 'sakura',
        segmentLength: 1000,
        cache: undefined,
      }),
    );
    expect(mocks.translate).toHaveBeenCalledWith(
      { lines: ['原文'] },
      { signal, onProgress: expect.any(Function) },
    );
  });

  it('skips translator creation for empty input and rejects pre-aborted input', async () => {
    await expect(translateLines([], config)).resolves.toEqual([]);
    const controller = new AbortController();
    controller.abort();
    await expect(
      translateLines([], config, controller.signal),
    ).rejects.toMatchObject({
      name: 'AbortError',
    });
    expect(mocks.createTranslator).not.toHaveBeenCalled();
  });
});
