import type { FormError } from '@nuxt/ui';

interface WorkerFormState {
  id: string;
  endpoint: string;
  concurrency: number;
}

export interface GptWorkerFormState extends WorkerFormState {
  model: string;
  key: string;
}

export interface GptWorkerBatchFormState {
  endpoint: string;
  models: string;
  keys: string;
}

export const parseWorkerLines = (text: string) =>
  text
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean);

function validateEndpoint(endpoint: string): FormError[] {
  if (!endpoint.trim()) {
    return [{ name: 'endpoint', message: 'API端点不能为空' }];
  }
  try {
    const { protocol } = new URL(endpoint);
    if (protocol === 'http:' || protocol === 'https:') return [];
  } catch {
    // Fall through to the same error for malformed URLs and unsupported protocols.
  }
  return [{ name: 'endpoint', message: 'API端点不合法' }];
}

export function validateWorker(
  state: WorkerFormState,
  otherWorkers: readonly { id: string }[],
): FormError[] {
  const errors = validateEndpoint(state.endpoint);
  const id = state.id.trim();
  if (!id) errors.push({ name: 'id', message: '名字不能为空' });
  else if (otherWorkers.some((worker) => worker.id === id)) {
    errors.push({ name: 'id', message: '名字不能重复' });
  }
  if (
    !Number.isInteger(state.concurrency) ||
    state.concurrency < 1 ||
    state.concurrency > 100
  ) {
    errors.push({ name: 'concurrency', message: '并发数需为 1~100 的整数' });
  }
  return errors;
}

export function validateGptWorker(
  state: GptWorkerFormState,
  otherWorkers: readonly { id: string }[],
): FormError[] {
  const errors = validateWorker(state, otherWorkers);
  if (!state.model.trim())
    errors.push({ name: 'model', message: '模型不能为空' });
  if (!state.key.trim()) errors.push({ name: 'key', message: 'Key不能为空' });
  return errors;
}

export function validateGptWorkerBatch(
  state: GptWorkerBatchFormState,
): FormError[] {
  const errors = validateEndpoint(state.endpoint);
  for (const [name, label] of [
    ['models', '模型'],
    ['keys', 'Key'],
  ] as const) {
    const items = parseWorkerLines(state[name]);
    if (!items.length) {
      errors.push({ name, message: `请至少输入一个${label}` });
    } else if (new Set(items).size !== items.length) {
      errors.push({
        name,
        message: `存在重复的${label}${name === 'models' ? '名' : ''}`,
      });
    }
  }
  return errors;
}
