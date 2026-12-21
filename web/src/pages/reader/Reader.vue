<script lang="ts" setup>
import { LoadingBar } from '@novelia/web-kit';
import { createReusableTemplate, onKeyDown } from '@vueuse/core';

import { ReadHistoryApi } from '@/api';
import { GenericNovelId } from '@/model/Common';
import type { TranslatorId } from '@/model/Translator';
import { ReadPositionRepo } from '@/repos';
import {
  useLocalVolumeStore,
  useReaderSettingStore,
  useWhoamiStore,
} from '@/stores';
import { blockOnce, checkIsMobile } from '@/util';
import type { Result } from '@/util/result';
import type { ReaderChapter } from './ReaderStore';
import { useReaderStore } from './ReaderStore';
import ReaderLayoutDesktop from './components/ReaderLayoutDesktop.vue';
import ReaderLayoutMobile from './components/ReaderLayoutMobile.vue';
import ReaderSkeleton from './components/ReaderSkeleton.vue';
import { useScrollDetector } from './components/useScrollDetector';

const [DefineChapterLink, ReuseChapterLink] = createReusableTemplate<{
  label: string;
  id: string | undefined;
}>();

const [DefineReaderModals, ReuseReaderModals] = createReusableTemplate();

const route = useRoute();
const router = useRouter();
const isMobile = checkIsMobile();

const whoamiStore = useWhoamiStore();
const { whoami } = storeToRefs(whoamiStore);

const readerSettingStore = useReaderSettingStore();
const { readerSetting } = storeToRefs(readerSettingStore);

const gnid = ((): GenericNovelId => {
  const path = route.path;
  const params = route.params;
  if (path.startsWith('/novel')) {
    const providerId = params.providerId as string;
    const novelId = params.novelId as string;
    return GenericNovelId.web(providerId, novelId);
  } else {
    const volumeId = params.novelId as string;
    return GenericNovelId.local(volumeId);
  }
})();

const store = useReaderStore(gnid);

const targetChapterId = ref('');
const currentChapterId = ref('');
const chapterResult = shallowRef<Result<ReaderChapter>>();
const chapterList = ref<
  { chapterId: string; result?: Result<ReaderChapter> }[]
>([]);
const currentChapter = computed(() =>
  chapterResult.value?.ok ? chapterResult.value.value : undefined,
);
const loadedChapters = computed(() =>
  chapterList.value.map((item) => ({
    chapterId: item.chapterId,
    result: item.result,
    chapter: item.result?.ok ? item.result.value : undefined,
  })),
);

const novelUrl = (() => {
  if (gnid.type === 'web') {
    return `/novel/${gnid.providerId}/${gnid.novelId}`;
  }
})();

const updateChapter = (
  chapterId: string,
  result: Result<ReaderChapter>,
  replace = false,
) => {
  if (result.ok) {
    document.title = result.value.novelTitleJp
      ? `${result.value.titleJp} | ${result.value.novelTitleJp}`
      : result.value.titleJp;
    if (gnid.type === 'web' && whoami.value.isSignedIn) {
      ReadHistoryApi.updateReadHistoryWeb(
        gnid.providerId,
        gnid.novelId,
        chapterId,
      );
    } else if (gnid.type === 'local') {
      useLocalVolumeStore().then((it) => it.updateReadAt(gnid.volumeId));
    }
    if (result.value.nextId) {
      store.preloadChapter(result.value.nextId);
    }
  }

  let prefix: string;
  if (gnid.type === 'web') {
    prefix = `/novel/${gnid.providerId}/${gnid.novelId}`;
  } else if (gnid.type === 'wenku') {
    throw '不支持文库';
  } else {
    prefix = `/workspace/reader/${encodeURIComponent(gnid.volumeId)}`;
  }
  currentChapterId.value = chapterId;
  const path = `${prefix}/${gnid.type === 'local' ? encodeURIComponent(chapterId) : chapterId}`;

  if (replace) {
    router.replace(path);
  } else {
    router.push(path);
  }
};

let chapterLoadVersion = 0;
onScopeDispose(() => chapterLoadVersion++);

const navToChapter = async (chapterId: string) => {
  const loadVersion = ++chapterLoadVersion;
  targetChapterId.value = chapterId;

  const { type, promiseOrValue } = store.loadChapter(chapterId);

  const task = type === 'async' ? LoadingBar.start() : undefined;

  let result: Result<ReaderChapter>;
  try {
    result = await promiseOrValue;
  } catch (error) {
    task?.error();
    throw error;
  }
  if (loadVersion !== chapterLoadVersion) {
    task?.finish();
    return;
  }

  if (result.ok) {
    task?.finish();
  } else {
    task?.error();
  }

  chapterResult.value = result;
  chapterList.value = [{ chapterId, result }];

  window.scrollTo({ top: 0, left: 0, behavior: 'auto' });

  if (currentChapterId.value !== chapterId) {
    updateChapter(chapterId, result);
  }
};

const scrollToReadPosition = async () => {
  const readPosition = ReadPositionRepo.getPosition(gnid);
  if (readPosition && readPosition.chapterId === route.params.chapterId) {
    // hacky: 等待段落显示完成
    await nextTick();
    await nextTick();
    window.scrollTo({ top: readPosition.scrollY });
  }
};

watch(chapterResult, scrollToReadPosition, { once: true });
watch(
  () => readerSetting.value.pageTurnMode,
  async () => {
    await navToChapter(currentChapterId.value);
    scrollToReadPosition();
  },
);

watch(
  route,
  (route) => {
    const urlChapterId = route.params.chapterId as string;
    if (urlChapterId !== targetChapterId.value) {
      chapterResult.value = undefined;
      navToChapter(urlChapterId);
    }
  },
  {
    immediate: true,
  },
);

useScrollDetector((payload) => {
  ReadPositionRepo.addPosition(gnid, {
    chapterId: payload.chapterId,
    scrollY: payload.y,
  });

  if (readerSetting.value.pageTurnMode === 'scroll') {
    // 预加载下一章
    if (
      payload.percent > 0.8 &&
      chapterResult.value?.ok &&
      chapterResult.value.value.nextId
    ) {
      const id = chapterResult.value.value.nextId;
      if (chapterList.value.every((it) => it.chapterId !== id)) {
        chapterList.value.push({ chapterId: id });

        const loadVersion = chapterLoadVersion;
        (async () => {
          const result = await store.loadChapter(id).promiseOrValue;
          if (
            loadVersion !== chapterLoadVersion ||
            readerSetting.value.pageTurnMode !== 'scroll'
          ) {
            return;
          }
          const chapter = chapterList.value.find((it) => it.chapterId === id);
          if (chapter) chapter.result = result;
        })();
      }
    }

    if (payload.chapterId !== route.params.chapterId) {
      // 更新标题/章节/链接
      const chapter = chapterList.value.find(
        (it) => it.chapterId === payload.chapterId,
      );
      if (!chapter || !chapter.result) return;

      const chapterId = payload.chapterId;
      currentChapterId.value = chapterId;
      targetChapterId.value = chapterId;
      chapterResult.value = chapter.result;
      // WebkitLayout 会在路由变化时自动触发 scrollTo，因此这里阻止一次滚动
      blockOnce(window, 'scrollTo', 100);
      updateChapter(chapterId, chapter.result, true);
    }
  }
});

onKeyDown(['ArrowLeft'], (e) => {
  if (e.altKey || e.ctrlKey || e.shiftKey || e.metaKey) {
    return;
  }
  if (showSettingModal.value || showCatalogModal.value) {
    return;
  }
  if (chapterResult.value?.ok && chapterResult.value.value.prevId) {
    navToChapter(chapterResult.value.value.prevId);
    e.preventDefault();
  }
});
onKeyDown(['ArrowRight'], (e) => {
  if (e.altKey || e.ctrlKey || e.shiftKey || e.metaKey) {
    return;
  }
  if (showSettingModal.value || showCatalogModal.value) {
    return;
  }
  if (chapterResult.value?.ok && chapterResult.value.value.nextId) {
    navToChapter(chapterResult.value.value.nextId);
    e.preventDefault();
  }
});

onKeyDown(['1', '2', '3'], (e) => {
  if (e.altKey || e.ctrlKey || e.shiftKey || e.metaKey) {
    return;
  }
  if (showSettingModal.value || showCatalogModal.value) {
    return;
  }
  const setting = readerSetting.value;
  const translatorIds = <TranslatorId[]>['youdao', 'gpt', 'sakura'];
  const translatorId = translatorIds[parseInt(e.key, 10) - 1];
  if (setting.translationsMode === 'parallel') {
    if (setting.translations.includes(translatorId)) {
      setting.translations = setting.translations.filter(
        (it) => it !== translatorId,
      );
    } else {
      setting.translations.push(translatorId);
    }
  } else {
    setting.translations = [translatorId];
  }
  e.preventDefault();
});

const showSettingModal = ref(false);
const showCatalogModal = ref(false);

onKeyDown(['Enter'], (e) => {
  // 不拦截目录分卷按钮、章节链接等控件的原生键盘操作。
  if (
    showSettingModal.value ||
    e.defaultPrevented ||
    (e.target instanceof Element &&
      e.target.closest(
        'button, a, input, select, textarea, [contenteditable="true"]',
      ))
  ) {
    return;
  }
  showCatalogModal.value = !showCatalogModal.value;
  e.preventDefault();
});
</script>

<template>
  <DefineChapterLink v-slot="{ id, label }">
    <UButton
      :disabled="id === undefined"
      :tabindex="-1"
      :color="id ? 'primary' : 'neutral'"
      variant="ghost"
      @click.stop="
        () => {
          navToChapter(id!);
        }
      "
    >
      {{ label }}
    </UButton>
  </DefineChapterLink>

  <DefineReaderModals>
    <reader-setting-modal v-model:open="showSettingModal" />
    <catalog-modal
      v-model:show="showCatalogModal"
      :gnid="gnid"
      :chapter-id="currentChapterId"
    />
  </DefineReaderModals>

  <div class="content">
    <template v-if="!chapterResult">
      <ReaderSkeleton v-if="chapterList.length === 0" />
      <div v-else role="status" class="py-6 text-center text-sm text-muted">
        <span class="sr-only">正在加载章节…</span>
        <span aria-hidden="true">正在加载章节…</span>
      </div>
    </template>
    <UAlert
      color="error"
      variant="soft"
      v-else-if="!chapterResult.ok"
      title="加载错误"
      :description="chapterResult.error.message"
    />
    <component
      v-else-if="currentChapter"
      :is="isMobile ? ReaderLayoutMobile : ReaderLayoutDesktop"
      :novel-url="novelUrl"
      :chapter="currentChapter"
      v-bind="
        isMobile ? { modalOpen: showSettingModal || showCatalogModal } : {}
      "
      @nav="navToChapter"
      @require-catalog-modal="showCatalogModal = true"
      @require-setting-modal="showSettingModal = true"
    >
      <template v-if="isMobile" #modals>
        <ReuseReaderModals />
      </template>
      <template v-if="readerSetting.pageTurnMode === 'page'">
        <reader-content
          :gnid="gnid"
          :chapter-id="currentChapter.chapterId"
          :chapter="currentChapter"
        />
        <USeparator class="my-6" />
        <div
          class="flex w-full flex-wrap justify-between items-center gap-x-3 gap-y-2"
        >
          <ReuseChapterLink :id="currentChapter.prevId" label="上一章" />
          <ReuseChapterLink :id="currentChapter.nextId" label="下一章" />
        </div>
      </template>
      <template
        v-else
        v-for="(item, idx) in loadedChapters"
        :key="item.chapterId"
      >
        <template v-if="!item.result">
          <div role="status" class="py-6 text-center text-sm text-muted">
            <span class="sr-only">正在加载下一章…</span>
            <span aria-hidden="true">正在加载下一章…</span>
          </div>
        </template>
        <UAlert
          color="error"
          variant="soft"
          v-else-if="!item.result.ok"
          title="加载错误"
          :description="item.result.error.message"
        />
        <template v-else-if="item.chapter">
          <USeparator
            v-if="idx > 0 && loadedChapters.length > 0"
            class="my-6"
          />
          <reader-content
            :gnid="gnid"
            :chapter-id="item.chapter.chapterId"
            :chapter="item.chapter"
          />

          <template v-if="!item.chapter.nextId">
            <div class="mx-0 my-12 text-center">暂无更多章节</div>
          </template>
        </template>
      </template>
    </component>

    <ReuseReaderModals v-if="!isMobile || !currentChapter" />
  </div>
</template>

<style scoped>
.content {
  max-width: v-bind('`${readerSetting.pageWidth}px`');
  margin: 0 auto;
  padding-left: v-bind("isMobile? '12px' : '24px'");
  padding-right: v-bind("isMobile? '12px' : '84px'");
  padding-bottom: 92px;
}
</style>
