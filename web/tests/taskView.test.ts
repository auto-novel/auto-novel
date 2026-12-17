import { expect, it } from 'vite-plus/test';
import { TaskState } from '../src/domain/translator/task-state';
import { getTaskView } from '../src/pages/workspace/task/taskView';

const job = { task: 'book', description: 'Book', createAt: 1 };

it('prefers completed history over a fresh preview and clamps counts', () => {
  const state = new TaskState();
  state.initialize([
    { kind: 'chapter', chapterId: '1', title: 'A', order: 0, completed: false },
  ]);
  expect(
    getTaskView(
      { ...job, finishAt: 2, progress: { total: 2, finished: 3, error: 1 } },
      { state },
    ),
  ).toEqual({
    status: 'done',
    progress: { total: 2, done: 2, error: 0, pending: 0, translating: 0 },
  });
});

it('tracks metadata execution separately from chapter counts', () => {
  const state = new TaskState();
  state.initialize([], { kind: 'metadata', title: 'Info' });
  const id = state.metadataUnit!.chapterId;
  state.updateStatus(id, 'translating');
  expect(getTaskView(job, { state })).toMatchObject({
    status: 'executing',
    progress: { translating: 0 },
  });
  state.updateStatus(id, 'error');
  expect(getTaskView(job, { state }).status).toBe('error');
});
