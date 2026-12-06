<script lang="ts" setup>
import { computed, nextTick, reactive, ref, watch } from 'vue';
import type { UnitStatus, TaskState } from '@/domain/translator';

const props = defineProps<{
  taskState?: TaskState;
}>();

const emit = defineEmits<{
  preview: [chapterId: string];
}>();

const root = ref<HTMLElement>();
type GroupStatus = 'translating' | 'paused' | 'error';
const expandedGroups = reactive({ paused: false, error: false });
const regionClass: Record<GroupStatus, string> = {
  translating: '[--region-color:var(--ui-info)]',
  paused: '[--region-color:var(--ui-warning)]',
  error: '[--region-color:var(--ui-error)]',
};
const previewLimit = 6;

const statusLabels: Record<UnitStatus | 'paused', string> = {
  pending: '等待',
  translating: '处理中',
  done: '成功',
  error: '失败',
  paused: '已暂停',
};

const phaseLabels = {
  queued: '排队中',
  translating: '翻译中',
  saving: '保存中',
};

const chapters = computed(() =>
  (props.taskState?.units ?? []).map((ch) => {
    const state = props.taskState?.unitDetails.get(ch.chapterId);
    const phase = state?.phase ?? 'queued';
    // 展示分区独立于原始任务状态；翻译单元需在分段准备好后显示。
    let region: GroupStatus | undefined;
    if (props.taskState?.isPausedUnit(ch)) region = 'paused';
    else if (ch.status === 'error') region = 'error';
    else if (ch.status === 'translating' && state?.ready)
      region = 'translating';
    return {
      ...ch,
      region,
      phase,
      compact: region === 'translating' && phase === 'queued',
      progress: state?.ready ? state.progress : undefined,
    };
  }),
);

type Chapter = (typeof chapters.value)[number];

const groups = computed(() => {
  const byStatus: Record<GroupStatus, Chapter[]> = {
    translating: [],
    paused: [],
    error: [],
  };
  for (const chapter of chapters.value) {
    if (chapter.region) byStatus[chapter.region].push(chapter);
  }
  return (['translating', 'paused', 'error'] as const).flatMap((status) => {
    const items = byStatus[status];
    if (!items.length) return [];
    const expanded = status === 'translating' || expandedGroups[status];
    return {
      status,
      expanded,
      label: statusLabels[status],
      items,
      visible: expanded ? items : items.slice(0, previewLimit),
    };
  });
});

function description(ch: Chapter): string {
  const statusLabel =
    ch.region === 'translating'
      ? phaseLabels[ch.phase]
      : statusLabels[ch.region ?? ch.status];
  return `${ch.kind === 'metadata' ? '小说信息' : `任务内编号 #${ch.order}`} · ${ch.title} · ${statusLabel}${
    ch.progress !== undefined ? ` · 翻译进度 ${Math.round(ch.progress)}%` : ''
  } · 点击查看预览`;
}

function chapterElement(chapterId: string): HTMLElement | undefined {
  return Array.from(
    root.value?.querySelectorAll<HTMLElement>('[data-chapter-id]') ?? [],
  ).find((element) => element.dataset.chapterId === chapterId);
}

// 章节移出或跨分区时仅恢复键盘焦点，不播放进出动画。
watch(
  () => chapters.value.map((ch) => [ch.chapterId, ch.region] as const),
  async (current, previous) => {
    if (!root.value || !previous) return;
    if (
      current.length === previous.length &&
      current.every(
        ([id, status], index) =>
          id === previous[index]?.[0] && status === previous[index]?.[1],
      )
    ) {
      return;
    }
    const focused = document.activeElement;
    const focusedChapterId =
      focused instanceof HTMLElement && root.value.contains(focused)
        ? focused.dataset.chapterId
        : undefined;
    if (!focusedChapterId) return;

    await nextTick();
    if (!root.value) return;
    // 跨分区会重建按钮；仅在焦点确实丢失时恢复，避免抢走预览弹窗的焦点。
    if (
      focusedChapterId &&
      !focused?.isConnected &&
      (!document.activeElement || document.activeElement === document.body)
    ) {
      const status = current.find(([id]) => id === focusedChapterId)?.[1];
      const target =
        chapterElement(focusedChapterId) ??
        (status
          ? root.value.querySelector<HTMLElement>(`[data-region="${status}"]`)
          : undefined) ??
        root.value;
      target?.focus({ preventScroll: true });
    }
  },
  { flush: 'pre' },
);
</script>

<template>
  <div ref="root" class="relative text-default tabular-nums" tabindex="-1">
    <div
      v-if="groups.length"
      class="grid grid-cols-1 items-stretch gap-2.5 [@media(max-width:480px)]:gap-2"
    >
      <section
        v-for="group of groups"
        :key="group.status"
        :data-region="group.status"
        class="relative min-w-0 border-0 bg-transparent p-0"
        :class="regionClass[group.status]"
        :aria-label="`${group.label}章节`"
        tabindex="-1"
      >
        <div
          v-if="group.visible.length"
          class="flex flex-wrap content-start gap-1.25 overflow-y-auto p-0.75"
          :class="
            group.status === 'translating' ? 'max-h-75 items-start' : 'max-h-60'
          "
        >
          <button
            v-for="ch of group.visible"
            :key="ch.chapterId"
            type="button"
            :data-chapter-id="ch.chapterId"
            :class="[
              'box-border inline-flex h-10 w-14 flex-[0_0_56px] cursor-pointer whitespace-nowrap',
              'flex-col items-center justify-center gap-0.75 overflow-hidden',
              'rounded-[5px] border border-default bg-transparent p-0.75 text-[11px]',
              'transition-[border-color,background-color] duration-150 ease-[ease]',
              'hover:border-(--region-color) hover:bg-hover',
              'focus-visible:outline-2 focus-visible:outline-offset-1',
              'focus-visible:outline-(--region-color) motion-reduce:transition-none',
              group.status === 'translating' && ch.compact
                ? 'text-muted'
                : 'text-(--region-color)',
              {
                'chapter-progress-fill relative isolate':
                  group.status !== 'error' && !ch.compact,
              },
            ]"
            :style="{ '--chapter-progress': `${ch.progress ?? 0}%` }"
            :title="description(ch)"
            :aria-label="description(ch)"
            @click="emit('preview', ch.chapterId)"
          >
            <template v-if="group.status !== 'error' && !ch.compact">
              <span>
                {{ ch.kind === 'metadata' ? '信息' : `#${ch.order}` }}
              </span>
              <span
                v-if="ch.progress !== undefined"
                class="text-[10px]/none whitespace-nowrap"
              >
                {{ Math.round(ch.progress) }}%
              </span>
            </template>
            <template v-else>
              {{ ch.kind === 'metadata' ? '信息' : `#${ch.order}` }}
            </template>
          </button>
        </div>

        <button
          v-if="
            group.status !== 'translating' && group.items.length > previewLimit
          "
          type="button"
          :class="[
            'mt-2 block w-full cursor-pointer border-0 bg-transparent py-1.25',
            'text-[11px] text-(--region-color) hover:underline',
            'focus-visible:outline-2 focus-visible:outline-offset-1',
            'focus-visible:outline-(--region-color)',
          ]"
          :aria-expanded="group.expanded"
          @click="expandedGroups[group.status] = !group.expanded"
        >
          {{ group.expanded ? '收起' : `查看全部 ${group.items.length} 项` }}
        </button>
      </section>
    </div>
    <div
      v-else-if="!chapters.length"
      class="py-3 text-center text-[11px] text-muted"
    >
      暂无章节
    </div>
  </div>
</template>

<style scoped>
/* 动态进度底色集中保留，避免将伪元素定位、层叠和过渡规则堆进模板。 */
.chapter-progress-fill::before {
  position: absolute;
  z-index: -1;
  inset: 0 auto 0 0;
  width: var(--chapter-progress, 0%);
  background: var(--region-color);
  opacity: 0.14;
  content: '';
  pointer-events: none;
  transition: width 250ms ease;
}
@media (prefers-reduced-motion: reduce) {
  .chapter-progress-fill::before {
    transition: none;
  }
}
</style>
