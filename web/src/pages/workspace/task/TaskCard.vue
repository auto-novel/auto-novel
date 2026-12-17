<script lang="ts" setup>
import { Toast } from '@novelia/web-kit';
import { getTaskView, type TaskViewState } from './taskView';
import ChapterGrid from './ChapterGrid.vue';
import ChapterPreviewDialog from './ChapterPreviewDialog.vue';
import TaskLink from './TaskLink.vue';
import TaskProgress from './TaskProgress.vue';
import WorkspaceActionButton from '../WorkspaceActionButton.vue';
import {
  VerticalAlignTopOutlined,
  VerticalAlignBottomOutlined,
  RefreshOutlined,
  DeleteOutlineOutlined,
} from '@vicons/material';
import type { UnitDetailState } from '@/domain/translator';
import type { TranslateJobRecord } from '@/model/Translator';

const props = defineProps<{
  job: TranslateJobRecord;
  view?: TaskViewState;
  canMoveTop: boolean;
  canMoveBottom: boolean;
}>();

const emit = defineEmits<{
  delete: [task: string];
  move: [task: string, direction: 'top' | 'bottom'];
  retry: [task: string];
}>();

const taskState = computed(() => props.view?.state);
const error = computed(() => props.view?.initializationError);
const hasVisibleChapters = computed(
  () => !!taskState.value?.visibleUnits.length,
);
const taskView = computed(() => getTaskView(props.job, props.view));

const showPreview = ref(false);
const previewData = ref<{
  title: string;
  chapterState: UnitDetailState | null;
} | null>(null);
const openPreview = (chapterId: string) => {
  const chapterState = taskState.value?.unitDetails.get(chapterId);
  if (!chapterState || (!chapterState.ready && !chapterState.errorMessage)) {
    Toast.info('章节已完成或预览已失效');
    return;
  }

  const meta = taskState.value?.getUnit(chapterId);
  previewData.value = { title: meta?.title ?? chapterId, chapterState };
  showPreview.value = true;
};

const closePreview = () => {
  showPreview.value = false;
  // 延迟清除数据，让 modal 关闭动画完成后再释放内容
  setTimeout(() => {
    if (!showPreview.value) {
      previewData.value = null;
    }
  }, 200);
};
</script>

<template>
  <UCard
    variant="soft"
    class="task-card @container divide-y-0 rounded-none bg-transparent text-sm leading-[1.6] text-default"
    :ui="{
      header: 'px-0 py-2.5 sm:px-0',
      body: hasVisibleChapters
        ? 'px-0 pt-0 pb-2.5 sm:px-0 sm:pt-0 sm:pb-2.5'
        : 'p-0 sm:p-0',
    }"
  >
    <template #header>
      <div
        :class="[
          'grid grid-cols-1 @min-[640px]:grid-cols-[56px_minmax(0,1fr)]',
          '@min-[640px]:items-center @min-[640px]:gap-x-3.5',
        ]"
      >
        <div
          class="flex min-w-0 flex-1 flex-col gap-1 @min-[640px]:col-start-2 @min-[640px]:row-start-1"
        >
          <div class="flex items-center gap-x-3">
            <div class="min-w-0 flex-1 truncate text-[14px]">
              {{ job.description }}
            </div>
            <div class="flex shrink-0 items-center gap-1.5" @click.stop>
              <WorkspaceActionButton
                v-if="canMoveTop || canMoveBottom"
                label="移至队首"
                tooltip="移至队首"
                :icon="VerticalAlignTopOutlined"
                icon-only
                :disabled="!canMoveTop"
                @action="canMoveTop && emit('move', job.task, 'top')"
              />
              <WorkspaceActionButton
                v-if="canMoveTop || canMoveBottom"
                label="移至队尾"
                tooltip="移至队尾"
                :icon="VerticalAlignBottomOutlined"
                icon-only
                :disabled="!canMoveBottom"
                @action="canMoveBottom && emit('move', job.task, 'bottom')"
              />
              <WorkspaceActionButton
                v-if="taskState?.hasFailedUnits() || error"
                label="重试"
                tooltip="重试失败的任务"
                :icon="RefreshOutlined"
                icon-only
                color="warning"
                @action="emit('retry', job.task)"
              />
              <WorkspaceActionButton
                label="删除任务"
                tooltip="删除"
                :icon="DeleteOutlineOutlined"
                icon-only
                color="error"
                @action="emit('delete', job.task)"
              />
            </div>
          </div>
          <task-link :task="job.task" />
          <span v-if="error" class="text-xs text-error">
            初始化失败：{{ error }}
          </span>
          <span v-if="taskState?.metadataUnit" class="text-xs text-muted">
            小说信息：{{
              {
                pending: '等待',
                translating: '处理中',
                done: '已完成',
                error: '失败，可重试',
              }[taskState.metadataUnit.status]
            }}
          </span>
        </div>
        <task-progress
          :status="taskView.status"
          :progress="taskView.progress"
        />
      </div>
    </template>

    <div v-if="hasVisibleChapters">
      <chapter-grid
        :task-state="taskState"
        @preview="(cid: string) => openPreview(cid)"
      />
    </div>
  </UCard>

  <ChapterPreviewDialog
    :show="showPreview"
    :title="previewData?.title ?? ''"
    :chapter-state="previewData?.chapterState ?? null"
    @update:show="
      (v: boolean) => {
        if (!v) closePreview();
      }
    "
  />
</template>
