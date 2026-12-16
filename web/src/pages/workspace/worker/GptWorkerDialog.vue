<script lang="ts" setup>
import { Toast } from '@novelia/web-kit';
import type { Form, FormSchema } from '@nuxt/ui';

import {
  parseWorkerLines,
  validateGptWorker,
  validateGptWorkerBatch,
} from './gptWorkerForm';

import type { GptPipelineWorker, TranslatorPresetId } from '@/model/Translator';
import { useGptPipelineWorkspaceStore } from '@/stores';
import {
  chapterPresets,
  findChapterPresetGroup,
  llmProfiles,
  type LlmProfileId,
  type ReasoningEffort,
} from '@auto-novel/translator/metadata';

const props = defineProps<{
  show: boolean;
  worker?: GptPipelineWorker;
}>();
const emit = defineEmits<{
  'update:show': [boolean];
}>();

const workspace = useGptPipelineWorkspaceStore();
const workspaceRef = workspace.ref;
// ── 编辑模式表单（单翻译器）─────────────────────────────────

const DEEPSEEK_ENDPOINT = 'https://api.deepseek.com';
const DEEPSEEK_ANTHROPIC_ENDPOINT = 'https://api.deepseek.com/anthropic';
const GEMINI_ENDPOINT =
  'https://generativelanguage.googleapis.com/v1beta/openai';

/** 新建翻译器时默认使用的接口格式 */
const DEFAULT_PROFILE_ID: LlmProfileId = 'deepseek';

/**
 * 按接口格式自动填入默认端点：
 * Gemini 用谷歌兼容端点，Anthropic 用 DeepSeek 的 /anthropic，默认 DeepSeek。
 */
const defaultEndpoint = (profileId: LlmProfileId) => {
  if (profileId === 'gemini') return GEMINI_ENDPOINT;
  if (profileId === 'anthropic') return DEEPSEEK_ANTHROPIC_ENDPOINT;
  return DEEPSEEK_ENDPOINT;
};

type EffortChoice = ReasoningEffort | 'default';

const defaultPreset = chapterPresets[0];
const presetOptions: { label: string; value: TranslatorPresetId }[] = [
  { label: '通用', value: 'general' },
  ...chapterPresets.map(({ id, label }) => ({ label, value: id })),
];

const initFormValue = (worker?: GptPipelineWorker) => {
  const { preset = 'general' } = worker ?? { preset: defaultPreset.id };
  const group = findChapterPresetGroup(preset);
  // 旧通用 Worker 未指定 profile 时，执行器使用 OpenAI。
  const defaultProfile =
    worker && preset === 'general' ? 'openai' : DEFAULT_PROFILE_ID;
  const profile = llmProfiles.find(
    (p) => p.id === (worker?.profile ?? defaultProfile),
  );
  const effort = profile?.efforts.find((e) => e === worker?.reasoningEffort);
  if (
    props.show &&
    preset === 'general' &&
    (!profile || effort !== worker?.reasoningEffort)
  ) {
    Toast.warning('已保存的模型配置参数无效，已恢复默认参数，请确认后保存');
  }
  const profileId = profile?.id ?? DEFAULT_PROFILE_ID;
  const reasoningEffort: EffortChoice = effort ?? 'default';
  return {
    preset,
    chapterModel:
      worker && group ? worker.model : defaultPreset.models[0].model,
    id: worker?.id ?? '',
    model: worker?.model ?? '',
    endpoint: worker?.endpoint ?? defaultEndpoint(profileId),
    key: worker?.key ?? '',
    concurrency: worker?.concurrency ?? 1,
    batchConcurrency: { general: 1, chapter: 10 },
    profileId,
    reasoningEffort,
  };
};

const formRef = useTemplateRef<Form<FormSchema>>('form');

const formValue = ref(initFormValue(props.worker));
const isGeneral = computed(() => formValue.value.preset === 'general');
const chapterGroup = computed(() =>
  findChapterPresetGroup(formValue.value.preset),
);
const chapterModel = computed(() =>
  chapterGroup.value?.models.find(
    (m) => m.model === formValue.value.chapterModel,
  ),
);
const presetError = computed(() => {
  if (isGeneral.value) return;
  if (!chapterGroup.value) {
    return { name: 'preset', message: '翻译模式已失效，请重新选择翻译模式' };
  }
  if (!chapterModel.value) {
    return { name: 'chapterModel', message: '模型已失效，请重新选择模型' };
  }
});

/** 已保存或手动输入的 API 端点不随接口格式切换而覆盖。 */
const preserveEndpoint = ref(Boolean(props.worker?.endpoint.trim()));

const onEndpointInput = (value: string) => {
  formValue.value.endpoint = value;
  preserveEndpoint.value = true;
};

const currentProfile = computed(() =>
  llmProfiles.find((p) => p.id === formValue.value.profileId),
);

const effortOptions = computed(() => [
  { label: '默认', value: 'default' as const },
  ...(currentProfile.value?.efforts ?? []).map((value) => ({
    label: value,
    value,
  })),
]);

const onProfileChange = (value: string) => {
  const profile = llmProfiles.find((profile) => profile.id === value);
  if (!profile) return;
  const id = profile.id;
  formValue.value.profileId = id;
  formValue.value.reasoningEffort = 'default';
  if (!preserveEndpoint.value) {
    formValue.value.endpoint = defaultEndpoint(id);
  }
};

const otherWorkers = computed(() =>
  workspaceRef.value.workers.filter((worker) => worker.id !== props.worker?.id),
);
const duplicateKeyWarning = computed(() =>
  formValue.value.key.trim() &&
  otherWorkers.value.some((worker) => worker.key === formValue.value.key)
    ? '有重复的Key，请确保使用的API支持并发'
    : undefined,
);

const doValidate = async () =>
  Boolean(await formRef.value?.validate({ silent: true }));

const addFormValue = computed(() => ({
  endpoint: chapterModel.value?.endpoint ?? formValue.value.endpoint,
  models: isGeneral.value ? modelText.value : (chapterModel.value?.model ?? ''),
  keys: keyText.value,
}));

const validateForm = () => {
  if (presetError.value) return [presetError.value];
  if (!props.worker) return validateGptWorkerBatch(addFormValue.value);
  return validateGptWorker(
    { ...formValue.value, ...modelConfig(formValue.value.model) },
    otherWorkers.value,
  );
};

const modelText = ref('');
const keyText = ref('');
const batchMode = computed(() => (isGeneral.value ? 'general' : 'chapter'));
const defaultConcurrency = computed(
  () => formValue.value.batchConcurrency[batchMode.value],
);
const keyIds = new Map<string, number>();
const workerNames = reactive<Record<string, string>>({});
const workerConcurrencies = reactive<Record<string, number>>({});

watch(
  () => props.show,
  (show) => {
    if (!show) return;
    formValue.value = initFormValue(props.worker);
    preserveEndpoint.value = Boolean(props.worker?.endpoint.trim());
    if (props.worker === undefined) {
      keyIds.clear();
      modelText.value = '';
      keyText.value = '';
      for (const uid of Object.keys(workerNames)) delete workerNames[uid];
      for (const uid of Object.keys(workerConcurrencies))
        delete workerConcurrencies[uid];
    }
  },
);

const models = computed(() => [
  ...new Set(parseWorkerLines(addFormValue.value.models)),
]);
const keys = computed(() => parseWorkerLines(keyText.value));

interface GeneratedWorker {
  uid: string;
  id: string;
  model: string;
  key: string;
}

const generatedWorkers = computed<GeneratedWorker[]>(() => {
  const ms = models.value;
  const ks = keys.value;
  if (ms.length === 0 || ks.length === 0) return [];

  const usedIds = new Set(workspaceRef.value.workers.map((w) => w.id));
  const result: GeneratedWorker[] = [];
  for (const model of ms) {
    let suffix = 2;
    for (const key of ks) {
      let id = model;
      while (usedIds.has(id)) {
        id = `${model} (${suffix++})`;
      }
      usedIds.add(id);
      let keyId = keyIds.get(key);
      if (keyId === undefined) {
        keyId = keyIds.size;
        keyIds.set(key, keyId);
      }
      // 整章模式每个 Key 只有一行，切换模型不丢弃该行手填的名称和并发。
      const uid = JSON.stringify([
        formValue.value.preset,
        isGeneral.value ? model : null,
        keyId,
      ]);
      result.push({ uid, id, model, key });
    }
  }
  return result;
});

const maskKey = (key: string) =>
  key.length > 8 ? `••••${key.slice(-4)}` : '••••';

const workerName = (worker: GeneratedWorker) =>
  (workerNames[worker.uid] ?? worker.id).trim();

const validateIds = (): string | null => {
  const existingIds = new Set(workspaceRef.value.workers.map((w) => w.id));
  const generatedIds = new Set<string>();
  for (const w of generatedWorkers.value) {
    const id = workerName(w);
    if (!id) return '翻译器名字不能为空';
    if (existingIds.has(id)) return `翻译器「${id}」已存在`;
    if (generatedIds.has(id)) return `翻译器名字「${id}」重复`;
    generatedIds.add(id);
  }
  return null;
};

const modelConfig = (model: string) => {
  const { preset, endpoint, profileId, reasoningEffort } = formValue.value;
  if (chapterModel.value) {
    return {
      preset,
      model: chapterModel.value.model,
      endpoint: chapterModel.value.endpoint,
    };
  }
  return {
    preset,
    model: model.trim(),
    endpoint: endpoint.trim(),
    profile: profileId,
    reasoningEffort:
      reasoningEffort === 'default' ? undefined : reasoningEffort,
  };
};

const addWorkers = () => {
  for (const w of generatedWorkers.value) {
    workspace.addWorker({
      id: workerName(w),
      key: w.key,
      concurrency: workerConcurrencies[w.uid] ?? defaultConcurrency.value,
      ...modelConfig(w.model),
    });
  }
};

const save = () => {
  if (props.worker === undefined) {
    const idError = validateIds();
    if (idError) {
      Toast.warning(idError);
      return;
    }
    addWorkers();
    Toast.success(`已添加 ${generatedWorkers.value.length} 个翻译器`);
    emit('update:show', false);
  } else {
    const { id, model, key, concurrency } = formValue.value;
    const worker = {
      id: id.trim(),
      key: key.trim(),
      concurrency,
      ...modelConfig(model),
    };
    const index = workspaceRef.value.workers.findIndex(
      (w) => w.id === props.worker?.id,
    );
    workspaceRef.value.workers[index] = worker;
    Toast.success(`已更新翻译器「${worker.id}」`);
    emit('update:show', false);
  }
};

const submit = async () => {
  if (await doValidate()) save();
};

const submitAndContinue = async () => {
  if (!(await doValidate())) return;
  const idError = validateIds();
  if (idError) {
    Toast.warning(idError);
    return;
  }
  addWorkers();
  Toast.success(`已添加 ${generatedWorkers.value.length} 个翻译器`);
};

const verb = computed(() => (props.worker === undefined ? '添加' : '更新'));
const fieldUi = {
  root: 'max-sm:flex-col max-sm:gap-1 sm:gap-3',
  wrapper: 'shrink-0 sm:w-16',
  container: 'min-w-0 max-sm:w-full sm:flex-1',
  help: 'text-warning',
};
</script>

<template>
  <UModal
    :ui="{ content: 'max-w-[calc(100vw-2rem)]', footer: 'justify-end' }"
    :open="show"
    @update:open="$emit('update:show', $event)"
    :title="verb + '翻译器'"
    class="w-150"
  >
    <template #body>
      <UForm
        ref="form"
        :state="props.worker === undefined ? addFormValue : formValue"
        :validate="validateForm"
        :validate-on="['input', 'change']"
        :validate-on-input-delay="0"
        class="space-y-4"
        @submit="save"
      >
        <UFormField
          orientation="horizontal"
          :ui="fieldUi"
          name="preset"
          label="翻译模式"
          :error="presetError?.name === 'preset' && presetError.message"
        >
          <USelect
            v-model="formValue.preset"
            :items="presetOptions"
            aria-label="翻译模式"
            placeholder="请选择翻译模式"
            class="w-full"
            @update:model-value="formRef?.clear()"
          />
        </UFormField>
        <UFormField
          v-if="chapterGroup"
          orientation="horizontal"
          :ui="fieldUi"
          name="chapterModel"
          label="模型"
          :error="presetError?.name === 'chapterModel' && presetError.message"
        >
          <USelect
            v-model="formValue.chapterModel"
            :items="chapterGroup.models.map(({ model }) => model)"
            aria-label="模型"
            placeholder="请选择模型"
            class="w-full"
          />
        </UFormField>
        <UFormField
          v-if="isGeneral"
          orientation="horizontal"
          :ui="fieldUi"
          eager-validation
          label="接口格式"
        >
          <USelect
            :model-value="formValue.profileId"
            :items="llmProfiles.map((p) => ({ label: p.label, value: p.id }))"
            aria-label="接口格式"
            class="w-full"
            @update:model-value="onProfileChange"
          />
        </UFormField>

        <UFormField
          v-if="isGeneral"
          orientation="horizontal"
          :ui="fieldUi"
          label="思考强度"
        >
          <USelect
            v-model="formValue.reasoningEffort"
            :items="effortOptions"
            aria-label="思考强度"
            class="w-full"
          />
        </UFormField>
        <!-- 添加模式：批量 -->
        <template v-if="props.worker === undefined">
          <UFormField
            v-if="isGeneral"
            orientation="horizontal"
            :ui="fieldUi"
            eager-validation
            name="endpoint"
            label="API 端点"
          >
            <UInput
              class="w-full"
              :model-value="formValue.endpoint"
              :placeholder="defaultEndpoint(formValue.profileId)"
              @update:model-value="onEndpointInput"
            />
          </UFormField>

          <UFormField
            v-if="isGeneral"
            orientation="horizontal"
            :ui="fieldUi"
            eager-validation
            name="models"
            label="模型"
          >
            <UTextarea
              class="w-full"
              v-model="modelText"
              placeholder="每行一个模型名"
              autoresize
              :rows="2"
              :maxrows="5"
            />
          </UFormField>

          <UFormField
            orientation="horizontal"
            :ui="fieldUi"
            eager-validation
            name="keys"
            label="API Key"
          >
            <UTextarea
              class="w-full"
              v-model="keyText"
              placeholder="每行一个 API Key"
              autoresize
              :rows="2"
              :maxrows="5"
            />
          </UFormField>

          <UFormField
            orientation="horizontal"
            :ui="fieldUi"
            eager-validation
            label="默认并发"
          >
            <UInputNumber
              class="w-36"
              v-model="formValue.batchConcurrency[batchMode]"
              :min="1"
              :max="100"
            />
          </UFormField>

          <UFormField
            v-if="generatedWorkers.length > 0"
            :ui="{ container: 'mt-2 overflow-x-auto' }"
            label="预览"
          >
            <table
              class="content-table min-w-120 rounded-[3px] border border-default [&>tbody>tr:last-child>td]:border-b-0 [&_tr>:not(:last-child)]:border-r"
            >
              <thead>
                <tr>
                  <th>显示名称</th>
                  <th>模型</th>
                  <th>Key</th>
                  <th class="w-20">并发</th>
                </tr>
              </thead>
              <tbody>
                <tr v-for="w in generatedWorkers" :key="w.uid">
                  <td>
                    <UInput
                      class="w-full"
                      :model-value="workerNames[w.uid] ?? w.id"
                      :placeholder="w.id"
                      size="sm"
                      aria-label="翻译器显示名称"
                      @update:model-value="workerNames[w.uid] = $event"
                    />
                  </td>
                  <td class="max-w-48 wrap-anywhere">{{ w.model }}</td>
                  <td class="text-[12px] font-[monospace]">
                    {{ maskKey(w.key) }}
                  </td>
                  <td>
                    <input
                      type="number"
                      :class="[
                        'w-15 rounded-sm border border-default px-1 py-0.5 text-center',
                        'text-[13px] outline-none transition-[border-color] duration-200',
                        'focus:border-primary [&::-webkit-inner-spin-button]:m-0',
                        '[&::-webkit-inner-spin-button]:appearance-none',
                        '[&::-webkit-outer-spin-button]:m-0',
                        '[&::-webkit-outer-spin-button]:appearance-none',
                      ]"
                      :value="workerConcurrencies[w.uid] ?? defaultConcurrency"
                      min="1"
                      max="100"
                      @input="
                        workerConcurrencies[w.uid] = Number(
                          ($event.target as HTMLInputElement).value,
                        )
                      "
                    />
                  </td>
                </tr>
              </tbody>
            </table>
          </UFormField>
        </template>

        <!-- 编辑模式：单个 -->
        <template v-else>
          <UFormField
            orientation="horizontal"
            :ui="fieldUi"
            eager-validation
            name="id"
            label="显示名称"
          >
            <UInput
              class="w-full"
              v-model="formValue.id"
              placeholder="给你的翻译器起个名字"
            />
          </UFormField>
          <UFormField
            v-if="isGeneral"
            orientation="horizontal"
            :ui="fieldUi"
            eager-validation
            name="model"
            label="模型"
          >
            <UInput
              class="w-full"
              v-model="formValue.model"
              placeholder="deepseek-v4-pro"
            />
          </UFormField>
          <UFormField
            v-if="isGeneral"
            orientation="horizontal"
            :ui="fieldUi"
            eager-validation
            name="endpoint"
            label="API 端点"
          >
            <UInput
              class="w-full"
              :model-value="formValue.endpoint"
              :placeholder="defaultEndpoint(formValue.profileId)"
              @update:model-value="onEndpointInput"
            />
          </UFormField>
          <UFormField
            orientation="horizontal"
            eager-validation
            name="key"
            label="API Key"
            :help="duplicateKeyWarning"
            :ui="fieldUi"
          >
            <UInput
              class="w-full"
              v-model="formValue.key"
              placeholder="API Key"
            />
          </UFormField>
          <UFormField
            orientation="horizontal"
            :ui="fieldUi"
            eager-validation
            name="concurrency"
            label="并发数"
          >
            <UInputNumber
              class="w-36"
              v-model="formValue.concurrency"
              :min="1"
              :max="100"
            />
          </UFormField>
        </template>
      </UForm>
    </template>
    <template #footer>
      <div class="flex flex-wrap gap-3" v-if="props.worker === undefined">
        <ActionButton :action="submitAndContinue">添加并继续</ActionButton>
        <ActionButton color="primary" :action="submit" variant="solid">
          添加
        </ActionButton>
      </div>
      <ActionButton v-else color="primary" :action="submit" variant="solid">
        更新
      </ActionButton>
    </template>
  </UModal>
</template>
