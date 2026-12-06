<script lang="ts" setup>
import type { UnitDetailState } from '@/domain/translator';

const props = defineProps<{
  show: boolean;
  title: string;
  chapterState: UnitDetailState | null;
}>();

const emit = defineEmits<{
  (e: 'update:show', val: boolean): void;
}>();

// 增量更新会在数组前部插入/拆分范围，使用原文位置而不是数组索引保持选择。
const selectedSourceLine = ref(0);
const selectedSegmentIndex = computed(() => {
  const index = props.chapterState?.segments.findIndex(
    (segment) =>
      segment.start <= selectedSourceLine.value &&
      selectedSourceLine.value < segment.end,
  );
  return index !== undefined && index >= 0 ? index : 0;
});
const previewPage = ref(0);
const pageSize = 100;
const resetSelection = () => {
  selectedSourceLine.value = 0;
  previewPage.value = 0;
};
watch(() => props.chapterState, resetSelection);
watch(
  () => props.show,
  (show) => {
    if (!show) resetSelection();
  },
);
// 重试或范围拆分后，旧页码不再对应当前范围。
watch(
  [
    () => props.chapterState?.segments[selectedSegmentIndex.value]?.start,
    () => props.chapterState?.segments[selectedSegmentIndex.value]?.end,
  ],
  () => {
    previewPage.value = 0;
  },
);
const previewState = computed(() => {
  const state = props.chapterState;
  const seg = state?.segments[selectedSegmentIndex.value] ?? null;
  const paragraphs: { jp: string; zh: string }[] = [];
  const pageCount = Math.max(
    1,
    Math.ceil(
      Math.max(seg?.lines.length ?? 0, seg?.translatedLines.length ?? 0) /
        pageSize,
    ),
  );
  const page = Math.min(previewPage.value, pageCount - 1);
  if (seg) {
    const maxLen = Math.max(seg.lines.length, seg.translatedLines.length);
    // 一个范围可能覆盖整章，限制每次渲染的行数而不是把状态拆成逐行片段。
    for (
      let i = page * pageSize;
      i < Math.min(maxLen, (page + 1) * pageSize);
      i++
    ) {
      paragraphs.push({
        jp: seg.lines[i] ?? '',
        zh: seg.translatedLines[i] ?? '',
      });
    }
  }

  const errorMsg =
    seg && seg.status === 'error'
      ? state?.getSegmentError(selectedSegmentIndex.value)
      : undefined;

  return {
    page,
    pageCount,
    currentSegment: seg,
    previewParagraphs: paragraphs,
    currentSegmentError: errorMsg,
    segmentStatuses: state
      ? state.segments.map((s) => s?.status ?? 'pending')
      : [],
    previewProgressStatus: state?.ready
      ? {
          success: state.completedCount,
          failed: state.errorCount,
        }
      : null,
    segmentSizes: state?.segments.map((segment) => segment.lines.length) ?? [],
  };
});

const segmentBtnType = (
  status: string,
): 'neutral' | 'success' | 'warning' | 'error' | 'info' => {
  switch (status) {
    case 'done':
      return 'success';
    case 'error':
      return 'error';
    default:
      return 'neutral';
  }
};

const getSegmentError = (index: number): string | undefined => {
  return props.chapterState?.getSegmentError(index);
};

const selectSegment = (index: number) => {
  selectedSourceLine.value = props.chapterState?.segments[index]?.start ?? 0;
  previewPage.value = 0;
};

const onUpdateShow = (val: boolean) => {
  if (!val) resetSelection();
  emit('update:show', val);
};
</script>

<template>
  <UModal
    :ui="{ content: 'max-w-[95vw]' }"
    :open="show"
    @update:open="onUpdateShow"
    :title="title"
    class="w-[min(900px,95vw)]"
  >
    <template #body>
      <UAlert
        v-if="chapterState?.errorMessage"
        color="error"
        variant="soft"
        icon="i-lucide-circle-alert"
        title="章节处理失败"
        role="alert"
      >
        <template #description>
          <pre
            class="m-0 font-mono text-[13px]/[1.5] whitespace-pre-wrap break-all"
            >{{ chapterState.errorMessage }}</pre>
        </template>
      </UAlert>
      <div>
        <div v-if="previewState.previewProgressStatus" class="flex gap-2">
          <UBadge size="md" variant="soft" color="neutral" class="font-normal">
            翻译进度 {{ Math.round(chapterState?.progress ?? 0) }}%
          </UBadge>
          <UBadge size="md" variant="soft" color="success" class="font-normal">
            已接收 {{ previewState.previewProgressStatus.success }} 片段
          </UBadge>
          <UBadge size="md" variant="soft" color="error" class="font-normal">
            失败 {{ previewState.previewProgressStatus.failed }} 片段
          </UBadge>
        </div>
        <USeparator class="my-1" />
      </div>

      <div
        v-if="previewState.segmentSizes.length > 1"
        class="flex flex-wrap gap-1 px-0.5 py-2"
      >
        <UButton
          v-for="(size, i) of previewState.segmentSizes"
          :key="i"
          size="sm"
          variant="soft"
          :color="segmentBtnType(previewState.segmentStatuses[i])"
          :title="getSegmentError(i) ?? size + '行'"
          class="aspect-square min-w-0! justify-center px-0! text-sm/4"
          :class="{
            'outline-2! outline-offset-1 outline-primary!':
              selectedSegmentIndex === i,
          }"
          @click="selectSegment(i)"
        >
          {{ i + 1 }}
        </UButton>
      </div>
      <UAlert
        v-if="previewState.currentSegmentError"
        color="error"
        variant="soft"
        icon="i-lucide-circle-alert"
        title="翻译出错"
        role="alert"
      >
        <template #description>
          <pre
            class="m-0 font-mono text-[13px]/[1.5] whitespace-pre-wrap break-all"
            >{{ previewState.currentSegmentError }}</pre>
        </template>
      </UAlert>

      <div
        v-if="previewState.pageCount > 1"
        class="mt-2 flex items-center gap-2"
      >
        <UButton
          size="sm"
          variant="soft"
          :disabled="previewState.page === 0"
          @click="previewPage = previewState.page - 1"
          >上一页</UButton
        >
        <span class="text-sm"
          >{{ previewState.page + 1 }} / {{ previewState.pageCount }}</span
        >
        <UButton
          size="sm"
          variant="soft"
          :disabled="previewState.page + 1 >= previewState.pageCount"
          @click="previewPage = previewState.page + 1"
          >下一页</UButton
        >
      </div>
      <table class="content-table mt-2 table-fixed">
        <thead class="[@media(max-width:768px)]:hidden">
          <tr
            :class="[
              '[@media(max-width:768px)]:mb-2.5 [@media(max-width:768px)]:block',
              '[@media(max-width:768px)]:border-b [@media(max-width:768px)]:border-default',
              '[@media(max-width:768px)]:pb-2',
            ]"
          >
            <th class="w-1/2">原文</th>
            <th class="w-1/2">译文</th>
          </tr>
        </thead>
        <tbody>
          <tr
            v-for="(p, i) of previewState.previewParagraphs"
            :key="i"
            :class="[
              '[@media(max-width:768px)]:mb-2.5 [@media(max-width:768px)]:block',
              '[@media(max-width:768px)]:border-b [@media(max-width:768px)]:border-default',
              '[@media(max-width:768px)]:pb-2',
            ]"
          >
            <td
              :class="[
                'align-top leading-[1.7]',
                '[@media(max-width:768px)]:block [@media(max-width:768px)]:w-full!',
                '[@media(max-width:768px)]:border-0! [@media(max-width:768px)]:px-2!',
                '[@media(max-width:768px)]:py-0.75! [@media(max-width:768px)]:font-medium',
              ]"
            >
              {{ p.jp }}
            </td>
            <td
              :class="[
                'align-top leading-[1.7]',
                '[@media(max-width:768px)]:block [@media(max-width:768px)]:w-full!',
                '[@media(max-width:768px)]:border-0! [@media(max-width:768px)]:px-2!',
                '[@media(max-width:768px)]:py-0.75! [@media(max-width:768px)]:opacity-60',
              ]"
            >
              <template v-if="p.zh">{{ p.zh }}</template>
              <span v-else-if="p.jp" class="opacity-50">（无译文）</span>
            </td>
          </tr>
        </tbody>
      </table>
    </template>
  </UModal>
</template>
