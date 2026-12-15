import { describe, expect, it } from 'vite-plus/test';

import { toTranslatorConfig } from '../src/model/Translator';
import { harnessPresets } from '@auto-novel/translator/metadata';

describe('workspace translator config', () => {
  it('resolves a Harness preset through the same translator config factory', () => {
    expect(
      toTranslatorConfig('gpt', {
        id: 'harness',
        endpoint: 'https://ignored.example.com',
        key: 'secret',
        model: 'deepseek-v4-flash',
        preset: 'deepseek',
        concurrency: 2,
      }),
    ).toEqual({
      kind: 'openai',
      strategy: 'chapter',
      preset: harnessPresets[0].models[0],
      key: 'secret',
      requestConcurrency: 2,
    });
  });

  it('uses Sakura segmentation and default request concurrency', () => {
    expect(
      toTranslatorConfig('sakura', { id: 'local', endpoint: 'http://local' }),
    ).toEqual({
      kind: 'sakura',
      endpoint: 'http://local',
      requestConcurrency: 1,
      segmentLength: 500,
      prevSegLength: 500,
    });
  });

  it('passes GPT request concurrency and preserves default segmentation', () => {
    expect(
      toTranslatorConfig('gpt', {
        id: 'gpt',
        endpoint: 'https://api.example.com',
        key: 'secret',
        model: 'model',
        concurrency: 3,
        profile: { id: 'deepseek' },
      }),
    ).toEqual({
      kind: 'openai',
      endpoint: 'https://api.example.com',
      key: 'secret',
      model: 'model',
      profile: { id: 'deepseek' },
      requestConcurrency: 3,
      segmentLength: undefined,
    });
  });
});
