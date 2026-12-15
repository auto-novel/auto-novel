// @vitest-environment jsdom

import { mount } from '@vue/test-utils';
import { afterEach, expect, it, vi } from 'vite-plus/test';
import type { Translator } from '@auto-novel/translator';
import TrialTranslationDialog from '../src/pages/workspace/worker/TrialTranslationDialog.vue';

const translate = vi.hoisted(() => vi.fn<Translator['translate']>());
vi.mock('@auto-novel/translator', () => ({
  createTranslator: async () => ({ trusted: true, translate }),
}));
vi.mock('@novelia/web-kit', () => ({
  useWebKitViewport: () => ({ isMobile: false }),
}));
vi.mock('@/util', () => ({ downloadFile: vi.fn() }));

const key = 'interactive-translate:sakura:test';
const openDialog = () =>
  mount(TrialTranslationDialog, {
    props: {
      show: true,
      running: false,
      translatorId: 'sakura',
      worker: { id: 'test', endpoint: 'http://localhost' },
    },
    global: {
      stubs: {
        Modal: { template: '<div><slot name="footer" /></div>' },
        Button: { template: '<button><slot /></button>' },
        Icon: true,
        Progress: true,
      },
    },
  });

afterEach(() => {
  vi.useRealTimers();
  sessionStorage.removeItem(key);
});

it('marks restored previews incomplete until translation settles, even if the text stays unchanged', async () => {
  vi.useFakeTimers();
  sessionStorage.setItem(key, JSON.stringify({ source: 'a\nb' }));
  let finish!: (lines: string[]) => void;
  translate.mockImplementationOnce((_, { onUpdate }) => {
    onUpdate?.({ start: 0, end: 1, status: 'completed', lines: ['甲'] });
    return new Promise<string[]>((resolve) => {
      finish = resolve;
    });
  });
  const dialog = openDialog();
  await dialog.vm.$nextTick();
  await dialog.findAll('button').at(-1)!.trigger('click');
  await vi.advanceTimersByTimeAsync(500);
  const preview = sessionStorage.getItem(key)!;
  expect(JSON.parse(preview).result).toBe('甲\nb');

  finish(['甲', 'b']);
  await vi.advanceTimersByTimeAsync(500);
  expect(JSON.parse(sessionStorage.getItem(key)!).warning).toBeUndefined();
  dialog.unmount();

  sessionStorage.setItem(key, preview);
  const restored = openDialog();
  await vi.advanceTimersByTimeAsync(0);
  expect(restored.get('[role="status"]').text()).toBe('结果不完整');
  restored.unmount();
});
