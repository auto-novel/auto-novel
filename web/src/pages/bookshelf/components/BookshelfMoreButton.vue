<script lang="ts" setup>
import { getApiErrorMessage, Toast } from '@novelia/web-kit';
import { MoreVertOutlined } from '@vicons/material';

import { useRequireLogin } from '@/util/useRequireLogin';
import { exportFavored } from '../exportFavored';

const exporting = ref(false);
const requireLogin = useRequireLogin();

const onExport = requireLogin(async (format: 'txt' | 'json') => {
  if (exporting.value) return;
  exporting.value = true;
  try {
    await Toast.promise(exportFavored({ format }), {
      success: '全部收藏夹导出成功',
      error: (reason) => getApiErrorMessage(reason, '收藏夹导出失败'),
    });
  } catch {
    // 错误由 Toast 展示。
  } finally {
    exporting.value = false;
  }
});

const items = computed(() =>
  (['txt', 'json'] as const).map((format) => ({
    label: `导出全部 ${format.toUpperCase()}`,
    disabled: exporting.value,
    onSelect: () => void onExport(format),
  })),
);
</script>

<template>
  <UDropdownMenu :items="items">
    <UButton
      :icon="MoreVertOutlined"
      color="neutral"
      variant="ghost"
      square
      :loading="exporting"
      :disabled="exporting"
      aria-label="收藏夹更多操作"
      title="收藏夹更多操作"
    />
  </UDropdownMenu>
</template>
