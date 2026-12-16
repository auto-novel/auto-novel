import { describe, expect, it } from 'vite-plus/test';

import {
  migrateGptProfile,
  toTranslatorConfig,
  type GptPipelineWorker,
} from '../src/model/Translator';
import { chapterPresets } from '@auto-novel/translator/metadata';

describe('workspace translator config', () => {
  it('resolves a chapter preset through the same translator config factory', () => {
    expect(
      toTranslatorConfig('gpt', {
        id: 'chapter',
        endpoint: 'https://ignored.example.com',
        key: 'secret',
        model: 'deepseek-v4-flash',
        preset: 'deepseek',
        concurrency: 2,
      }),
    ).toEqual({
      kind: 'openai',
      strategy: 'chapter',
      preset: chapterPresets[0].models[0],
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
        profile: 'deepseek',
        reasoningEffort: 'none',
      }),
    ).toEqual({
      kind: 'openai',
      endpoint: 'https://api.example.com',
      key: 'secret',
      model: 'model',
      profile: 'deepseek',
      reasoningEffort: 'none',
      requestConcurrency: 3,
      segmentLength: undefined,
    });
  });

  it.each([
    ['high', 'high'],
    ['__default__', undefined],
    [null, undefined],
  ])('migrates legacy effort %s once', (value, expected) => {
    const worker: GptPipelineWorker = JSON.parse(
      JSON.stringify({
        profile: { id: 'anthropic', values: { reasoning_effort: value } },
      }),
    );
    migrateGptProfile(worker);
    migrateGptProfile(worker);
    expect(worker.profile).toBe('anthropic');
    expect(worker.reasoningEffort).toBe(expected);
  });
});
