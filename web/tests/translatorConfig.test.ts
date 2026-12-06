import { describe, expect, it } from 'vite-plus/test';

import { toTranslatorConfig } from '../src/model/Translator';

describe('workspace translator config', () => {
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
