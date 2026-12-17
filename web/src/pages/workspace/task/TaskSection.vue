<script lang="ts" setup>
import CEmpty from '@/components/CEmpty.vue';
import { XConfirmDialog } from '@novelia/web-kit';
import {
  DeleteOutlineOutlined,
  MoreVertOutlined,
  RefreshOutlined,
} from '@vicons/material';
import type { TaskViewState } from './taskView';
import type { TranslateJobRecord } from '@/model/Translator';
import WorkspaceActionButton from '../WorkspaceActionButton.vue';
import TaskCard from './TaskCard.vue';

const props = defineProps<{
  jobs: TranslateJobRecord[];
  taskViews: ReadonlyMap<string, TaskViewState>;
}>();

const emit = defineEmits<{
  delete: [task: string];
  deleteJobs: [mode: 'completed' | 'all'];
  retry: [task?: string];
  move: [task: string, direction: 'top' | 'bottom'];
}>();

const movedTask = ref<string | null>(null);
let highlightTimer: ReturnType<typeof setTimeout> | undefined;

function moveTask(task: string, direction: 'top' | 'bottom') {
  const index = props.jobs.findIndex((job) => job.task === task);
  if (
    index < 0 ||
    (direction === 'top' ? index === 0 : index === props.jobs.length - 1)
  ) {
    return;
  }

  emit('move', task, direction);

  movedTask.value = task;
  clearTimeout(highlightTimer);
  highlightTimer = setTimeout(() => {
    movedTask.value = null;
  }, 1200);
}

onBeforeUnmount(() => clearTimeout(highlightTimer));

const deleteMode = ref<'completed' | 'all' | null>(null);
const completedCount = computed(() =>
  props.jobs.reduce((count, job) => (job.finishAt ? count + 1 : count), 0),
);

function deleteJobs() {
  if (deleteMode.value) emit('deleteJobs', deleteMode.value);
  deleteMode.value = null;
}

const hasFailedTasks = computed(() => {
  for (const view of props.taskViews.values()) {
    if (view.initializationError || view.state?.hasFailedUnits()) return true;
  }
  return false;
});
</script>

<template>
  <div class="mt-6 mb-3 flex flex-wrap items-center justify-between gap-3">
    <h2 class="m-0 flex items-center gap-2 text-base font-medium">
      <span
        class="w-1 self-stretch rounded-full bg-primary"
        aria-hidden="true"
      />
      任务队列
    </h2>
    <div class="flex flex-wrap items-center gap-1.5 whitespace-nowrap">
      <WorkspaceActionButton
        v-if="hasFailedTasks"
        label="重试失败"
        :icon="RefreshOutlined"
        @action="emit('retry')"
      />
      <WorkspaceActionButton
        v-if="jobs.length"
        label="清理已完成"
        :icon="DeleteOutlineOutlined"
        :disabled="!completedCount"
        @action="deleteMode = 'completed'"
      />
      <UDropdownMenu
        v-if="jobs.length"
        :content="{ align: 'end' }"
        :items="[
          {
            label: '清空队列',
            onSelect: () => {
              deleteMode = 'all';
            },
          },
        ]"
      >
        <WorkspaceActionButton
          label="更多任务操作"
          :icon="MoreVertOutlined"
          icon-only
          title="更多任务操作"
        />
      </UDropdownMenu>
    </div>
  </div>

  <CEmpty v-if="jobs.length === 0" title="没有任务" />
  <TransitionGroup v-else name="task-reorder" tag="div" class="flex flex-col">
    <div
      v-for="(job, index) of jobs"
      :key="job.task"
      class="task-item [&+.task-item]:border-t! [&+.task-item]:border-default!"
      :class="{ 'task-moved': movedTask === job.task }"
    >
      <TaskCard
        :job="job"
        :view="taskViews.get(job.task)"
        :can-move-top="index > 0"
        :can-move-bottom="index < jobs.length - 1"
        @delete="emit('delete', $event)"
        @retry="emit('retry', $event)"
        @move="moveTask"
      />
    </div>
  </TransitionGroup>

  <XConfirmDialog
    :open="deleteMode !== null"
    :title="deleteMode === 'completed' ? '清理已完成任务' : '清空队列'"
    :description="
      deleteMode === 'completed'
        ? `确定删除 ${completedCount} 个已完成任务吗？`
        : `确定清空队列中的 ${jobs.length} 个任务吗？正在翻译或保存的任务将保留。`
    "
    :confirm-label="deleteMode === 'completed' ? '清理' : '清空'"
    danger
    @update:open="!$event && (deleteMode = null)"
    @confirm="deleteJobs"
  />
</template>

<style scoped>
.task-moved {
  animation: task-move-flash 600ms ease-in-out 2;
}

@keyframes task-move-flash {
  0%,
  100% {
    background-color: transparent;
  }
  50% {
    background-color: color-mix(in oklab, var(--ui-primary) 10%, transparent);
  }
}

.task-reorder-move {
  transition: transform 250ms ease;
}

@media (prefers-reduced-motion: reduce) {
  .task-item {
    transition: none;
  }

  .task-moved {
    animation: none;
    background-color: color-mix(in oklab, var(--ui-primary) 10%, transparent);
  }
}
</style>
