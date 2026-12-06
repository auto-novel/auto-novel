// @vitest-environment jsdom

import { enableAutoUnmount, mount } from '@vue/test-utils';
import { afterEach, describe, expect, it } from 'vite-plus/test';
import { nextTick } from 'vue';

import { UnitDetailState } from '../src/domain/translator/task-state';
import ChapterPreviewDialog from '../src/pages/workspace/task/ChapterPreviewDialog.vue';

enableAutoUnmount(afterEach);

function createPreview() {
  const detail = new UnitDetailState('1');
  detail.initialize(['a', 'b', 'c', 'd']);
  detail.onUpdate({ start: 2, end: 3, status: 'completed', lines: ['丙'] });
  const wrapper = mount(ChapterPreviewDialog, {
    props: { show: true, title: '章节', chapterState: detail },
    global: {
      stubs: {
        Modal: { template: '<div><slot name="body" /></div>' },
        Button: { template: '<button><slot /></button>' },
        Alert: true,
        Badge: { template: '<span><slot /></span>' },
        Separator: true,
      },
    },
  });
  return { detail, wrapper };
}

describe('chapter preview selection', () => {
  it('keeps the selected source range when earlier ranges split out of order', async () => {
    const { detail, wrapper } = createPreview();
    await wrapper.findAll('button')[1]!.trigger('click');
    expect(wrapper.get('tbody').text()).toBe('c丙');

    detail.onUpdate({ start: 0, end: 1, status: 'completed', lines: ['甲'] });
    await nextTick();

    expect(wrapper.get('tbody').text()).toBe('c丙');
    expect(wrapper.findAll('button')[2]!.classes()).toContain('outline-2!');
  });

  it('shows a valid range after resume and follows the source position as updates arrive', async () => {
    const { detail, wrapper } = createPreview();
    await wrapper.findAll('button')[2]!.trigger('click');
    detail.onAbort();
    detail.initialize(['a', 'b', 'c', 'd']);
    await nextTick();
    expect(wrapper.findAll('tbody tr')).toHaveLength(4);

    detail.onUpdate({
      start: 0,
      end: 3,
      status: 'completed',
      lines: ['甲', '乙', '丙'],
    });
    await nextTick();
    expect(wrapper.get('tbody').text()).toBe('d（无译文）');

    // 原文变短时，原来的行位置失效也不能出现空白预览。
    detail.initialize(['新原文']);
    await nextTick();
    expect(wrapper.get('tbody').text()).toBe('新原文（无译文）');
  });

  it('resets selection when switching chapters or reopening the dialog', async () => {
    const { wrapper } = createPreview();
    await wrapper.findAll('button')[1]!.trigger('click');
    await wrapper.setProps({ show: false });
    await wrapper.setProps({ show: true });
    expect(wrapper.get('tbody').text()).toBe('a（无译文）b（无译文）');

    await wrapper.findAll('button')[1]!.trigger('click');
    const other = new UnitDetailState('2');
    other.initialize(['e', 'f', 'g']);
    other.onUpdate({ start: 0, end: 1, status: 'completed', lines: ['戊'] });
    await wrapper.setProps({ chapterState: other });
    expect(wrapper.get('tbody').text()).toBe('e戊');
  });
});
