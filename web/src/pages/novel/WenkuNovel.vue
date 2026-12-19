<script lang="ts" setup>
import CEmpty from '@/components/CEmpty.vue';
import { vHorizontalDrag } from '@/util/dragScroll';
import {
  getApiErrorMessage,
  Toast,
  XImage,
  XImageGroup,
  XPage,
  XTime,
} from '@novelia/web-kit';
import { EditNoteOutlined, LanguageOutlined } from '@vicons/material';
import { createReusableTemplate } from '@vueuse/core';

import { externalImageUrls } from '@/config';
import { subjectKeys } from '@/api/commentSubject';
import { GenericNovelId } from '@/model/Common';
import type { VolumeJpDto } from '@/model/WenkuNovel';
import NovelGlossaryButton from './components/NovelGlossaryButton.vue';
import { useIsWideScreen } from '@/pages/util';
import { WenkuNovelRepo } from '@/repos';
import { useSettingStore, useWhoamiStore } from '@/stores';
import NovelDetailSkeleton from './components/NovelDetailSkeleton.vue';

const { novelId } = defineProps<{ novelId: string }>();

const [DefineTagGroup, ReuseTagGroup] = createReusableTemplate<{
  label: string;
  tags: string[];
}>();

const isWideScreen = useIsWideScreen(600);

const settingStore = useSettingStore();
const { setting } = storeToRefs(settingStore);

const whoamiStore = useWhoamiStore();
const { whoami } = storeToRefs(whoamiStore);

const { data: novel, error } = WenkuNovelRepo.useWenkuNovel(novelId);

watch(novel, (novel) => {
  if (novel) {
    document.title = novel.title;
  }
});

const translateOptions = useTemplateRef('translateOptions');

const deleteVolume = (volumeId: string) =>
  Toast.promise(WenkuNovelRepo.deleteVolume(novelId, volumeId), {
    success: '删除成功',
    error: (reason) => getApiErrorMessage(reason, '删除失败'),
  }).catch(() => {});

const buildSearchLink = (tag: string) => `/wenku?query="${tag}"`;

const showWebNovelsModal = ref(false);

const romanNumeralRegex = /(?<![A-Za-z0-9_])[IVXLC]+(?![A-Za-z0-9_])/giu;

function romanToNumber(roman: string) {
  const romanMap: Record<string, number> = { I: 1, V: 5, X: 10, L: 50, C: 100 };

  const str = roman.toUpperCase();

  // 限制在 1～399
  if (!/^(?=.+)C{0,3}(XC|XL|L?X{0,3})(IX|IV|V?I{0,3})$/.test(str)) {
    return NaN;
  }

  let result = 0;

  for (let i = 0; i < str.length; i++) {
    const current = romanMap[str[i]];
    const next = romanMap[str[i + 1]] || 0;

    result += current < next ? -current : current;
  }

  return result;
}

function extractRomanNumber(str: string) {
  for (const match of str.normalize('NFKC').matchAll(romanNumeralRegex)) {
    const result = romanToNumber(match[0]);

    if (!Number.isNaN(result)) {
      return result;
    }
  }

  return null;
}

function replaceRomanNumerals(str: string) {
  return str.normalize('NFKC').replace(romanNumeralRegex, (match) => {
    const result = romanToNumber(match);

    return Number.isNaN(result) ? match : String(result);
  });
}

function normalize(title: string) {
  return title
    .normalize('NFKC') // 归一化、全角转半角
    .replace(/\((\d+)\)/g, (_, p1: string) => p1.padStart(2, '0')) // (\d+) -> \d+
    .replace(/\[(\d+)\]/g, (_, p1: string) => p1.padStart(2, '0')) // [\d+] -> \d+
    .replace(/\d+/g, (m) => m.padStart(2, '0')) // \d+ -> \d+
    .replace(/\[[^\]]*\]/g, '') // 移除 [..]
    .replace(/【[^】]*】/g, '') // 移除 【..】
    .replace(/\([^)]*\)/g, '') // 移除 (..)
    .replace(/\s+/g, ''); // 去除空格
}
function sortJpVolumes(volumeJp: VolumeJpDto[]) {
  const hasRoman =
    volumeJp.filter((v) => extractRomanNumber(v.volumeId) !== null).length > 1;

  return volumeJp.slice().sort((a, b) => {
    const na = normalize(
      hasRoman ? replaceRomanNumerals(a.volumeId) : a.volumeId,
    );
    const nb = normalize(
      hasRoman ? replaceRomanNumerals(b.volumeId) : b.volumeId,
    );
    return na.localeCompare(nb, 'ja', { numeric: true, sensitivity: 'base' });
  });
}
</script>

<template>
  <DefineTagGroup v-slot="{ label, tags }">
    <div class="flex gap-x-3" v-if="tags.length > 0">
      <UBadge
        color="neutral"
        variant="soft"
        size="md"
        class="shrink-0 self-start font-normal"
      >
        {{ label }}
      </UBadge>
      <div class="flex flex-wrap gap-1">
        <router-link v-for="tag of tags" :key="tag" :to="buildSearchLink(tag)">
          <novel-tag :tag="tag" />
        </router-link>
      </div>
    </div>
  </DefineTagGroup>

  <div
    v-if="novel"
    :style="{
      backgroundImage: `url(${novel.cover})`,
    }"
    class="w-full bg-cover bg-position-[center_15%]"
  >
    <div class="relative isolate h-full w-full backdrop-blur-sm">
      <!-- 渐变遮罩固定透明度，背景色沿用全局主题过渡。 -->
      <div
        aria-hidden="true"
        class="pointer-events-none absolute inset-0 -z-10 bg-default mask-linear-180 mask-linear-from-black/50 mask-linear-to-black"
      />
      <div class="mx-auto w-full max-w-5xl px-3 sm:px-8">
        <div class="flex gap-x-3 pt-5 pb-5.25">
          <div class="flex-[0_0_160px]">
            <XImage
              width="160"
              :src="
                novel.cover
                  ? novel.cover
                  : externalImageUrls.wenkuCoverPlaceholder
              "
              alt="cover"
              class="rounded-[2px]"
            />
          </div>
          <div class="flex min-w-0 flex-1 flex-col gap-y-2">
            <h2
              class="heading-bar mx-0 my-2"
              :class="isWideScreen ? 'text-[22px]' : 'text-[18px]'"
            >
              <b>
                {{ novel.titleZh ? novel.titleZh : novel.title }}
              </b>
            </h2>

            <ReuseTagGroup label="作者" :tags="novel.authors" />
            <ReuseTagGroup label="画师" :tags="novel.artists" />
            <ReuseTagGroup
              label="出版"
              :tags="[
                novel.publisher ?? '未知出版商',
                novel.imprint ?? '未知文库',
              ]"
            />
          </div>
        </div>
      </div>
    </div>
  </div>

  <XPage>
    <NovelDetailSkeleton wenku v-if="!novel && !error" />
    <UAlert
      color="error"
      variant="soft"
      v-else-if="!novel && error"
      title="加载错误"
      :description="error.message"
    />
    <template v-else-if="novel">
      <div class="flex flex-wrap gap-x-3 gap-y-2">
        <UButton
          :icon="EditNoteOutlined"
          v-if="whoami.hasNovelAccess"
          :to="`/wenku-edit/${novelId}`"
          color="neutral"
          variant="outline"
        >
          编辑
        </UButton>

        <favorite-button
          :favored="novel.favored"
          :novel="{ type: 'wenku', novelId }"
        />

        <UButton
          :icon="LanguageOutlined"
          color="neutral"
          variant="outline"
          v-if="novel.webIds.length > 0"
          @click="showWebNovelsModal = true"
        >
          网络
        </UButton>

        <UModal
          :ui="{ content: 'max-w-[calc(100vw-2rem)]' }"
          title="相关网络小说"
          v-model:open="showWebNovelsModal"
          class="w-150"
        >
          <template #body>
            <ul class="content-list">
              <li v-for="webId of novel.webIds" :key="webId">
                <ULink :to="`/novel/${webId}`">
                  {{ webId }}
                </ULink>
              </li>
            </ul>
          </template>
        </UModal>
      </div>

      <p class="my-4 text-sm leading-[1.6] text-default first:mt-0 last:mb-0">
        原名：{{ novel.title }}
      </p>
      <p
        class="my-4 text-sm leading-[1.6] text-default first:mt-0 last:mb-0"
        v-if="novel.latestPublishAt"
      >
        最新出版于
        <XTime :time="novel.latestPublishAt * 1000" format="yyyy-MM-dd" />
      </p>
      <p
        class="my-4 text-sm leading-[1.6] text-default first:mt-0 last:mb-0"
        v-html="novel.introduction.replace(/\n/g, '<br />')"
      />

      <div class="flex flex-wrap gap-1">
        <router-link
          v-for="keyword of novel.keywords"
          :key="keyword"
          :to="`/wenku?query=${keyword}\$`"
        >
          <novel-tag :tag="keyword" />
        </router-link>
      </div>

      <template v-if="novel.volumes.length">
        <UScrollArea orientation="horizontal" v-horizontal-drag class="mt-4">
          <XImageGroup>
            <div class="mb-4 flex gap-1">
              <XImage
                v-for="volume of novel.volumes"
                :key="volume.asin"
                width="104"
                :src="volume.cover"
                :preview-src="volume.coverHires ?? volume.cover"
                :alt="volume.asin"
                lazy
                class="w-[104px] flex-[0_0_104px] rounded-[2px]"
              />
            </div>
          </XImageGroup>
        </UScrollArea>
      </template>

      <section class="mt-6">
        <div class="flex flex-wrap items-center gap-x-3 gap-y-2">
          <NovelGlossaryButton
            :gnid="GenericNovelId.wenku(novelId)"
            :glossary="novel.glossary"
          />
          <DownloadOptionsButton v-if="whoami.isSignedIn" />
          <upload-button
            v-if="whoami.isSignedIn"
            :allow-zh="whoami.isAdmin"
            :novel-id="novelId"
          />
        </div>

        <template v-if="whoami.isSignedIn">
          <TranslateOptions
            ref="translateOptions"
            :gnid="GenericNovelId.wenku(novelId)"
            class="mt-4"
          />
          <USeparator class="mx-0 mt-4 mb-0" />

          <div
            class="divide-y divide-default leading-[1.6] text-default text-sm"
          >
            <div
              class="relative min-w-0 py-3"
              v-for="volume of sortJpVolumes(novel.volumeJp)"
              :key="volume.volumeId"
            >
              <WenkuVolume
                :novel-id="novelId"
                :volume="volume"
                :get-params="() => translateOptions!.getTranslateTaskParams()"
                @delete="deleteVolume(volume.volumeId)"
              />
            </div>
          </div>

          <template v-if="whoami.isAdmin">
            <USeparator class="m-0" />

            <ul class="content-list">
              <li v-for="volumeId in novel.volumeZh" :key="volumeId">
                <ULink
                  :href="`/files-wenku/${novelId}/${encodeURIComponent(volumeId)}`"
                  target="_blank"
                  :download="volumeId"
                  external
                >
                  {{ volumeId }}
                </ULink>

                <ConfirmActionButton
                  v-if="whoami.asAdmin"
                  :hint="`真的要删除《${volumeId}》吗？`"
                  color="error"
                  variant="link"
                  class="ml-4 p-0 leading-none"
                  label="删除"
                  :action="() => deleteVolume(volumeId)"
                />
              </li>
            </ul>
          </template>

          <CEmpty
            inline
            v-if="novel.volumeJp.length === 0 && novel.volumeZh.length === 0"
            title="请不要创建一个空页面"
          />

          <CEmpty
            inline
            v-if="
              !whoami.isAdmin &&
              novel.volumeJp.length === 0 &&
              novel.volumeZh.length > 0
            "
            title="网站已撤下中文小说板块，请上传日文生成翻译"
          />
        </template>
        <p
          class="my-4 text-sm leading-[1.6] text-default first:mt-0 last:mb-0"
          v-else
        >
          游客无法查看内容，请先登录。
        </p>
      </section>

      <section v-if="!setting.hideCommmentWenkuNovel" class="mt-6">
        <comment-list
          :site="subjectKeys.novel.wenku(novelId)"
          warning="请勿相信任何自称上传者的言论"
        />
      </section>
    </template>
  </XPage>
</template>
