import { describe, expect, it } from 'vite-plus/test';

import { buildChapterList } from '../src/domain/translator/tasks/chapter-preparation';

describe('buildChapterList', () => {
  it.each([
    ['normal', ['new'], [3]],
    ['expire', ['new', 'expired'], [3, 5]],
    ['all', ['new', 'current', 'expired'], [3, 4, 5]],
    ['sync', ['new', 'current', 'expired'], [3, 4, 5]],
  ] as const)(
    'selects %s chapters with their original order and pending completion',
    (level, expectedIds, expectedOrders) => {
      const items = [
        { chapterId: 'new', done: false, expired: false },
        { chapterId: 'current', done: true, expired: false },
        { chapterId: 'expired', done: true, expired: true },
      ];
      const chapters = buildChapterList(
        items,
        3,
        level,
        (item) => item.done,
        (item) => item.expired,
        (item) => ({ chapterId: item.chapterId, title: item.chapterId }),
      );
      expect(chapters.map((chapter) => chapter.chapterId)).toEqual(expectedIds);
      expect(chapters.map((chapter) => chapter.order)).toEqual(expectedOrders);
      expect(chapters.every((chapter) => !chapter.completed)).toBe(true);
      expect(chapters.every((chapter) => chapter.kind === 'chapter')).toBe(
        true,
      );
    },
  );
});
