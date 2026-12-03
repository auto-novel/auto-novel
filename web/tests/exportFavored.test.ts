// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from 'vite-plus/test';

import type { FavoredExport } from '../src/api/FavoredApi';
import { exportFavored } from '../src/pages/bookshelf/exportFavored';

const { fetchExport, downloadFile } = vi.hoisted(() => ({
  fetchExport: vi.fn(),
  downloadFile: vi.fn(),
}));
vi.mock('@/api/FavoredApi', () => ({
  FavoredApi: { exportFavored: fetchExport },
}));
vi.mock('@/util', () => ({ downloadFile }));

const data: FavoredExport = {
  version: 1,
  exportedAt: '2026-12-04T02:00:00Z',
  folders: [
    {
      type: 'web',
      id: 'default',
      title: '默认收藏夹',
      novels: [
        {
          providerId: 'syosetu',
          novelId: 'n1234',
          title: '原名',
          titleZh: '中文书名',
        },
      ],
    },
    {
      type: 'wenku',
      id: 'custom',
      title: '文库/收藏',
      novels: [{ novelId: 'abc', title: '文库书名' }],
    },
    { type: 'wenku', id: 'default', title: '默认收藏夹', novels: [] },
  ],
};

beforeEach(() => {
  fetchExport.mockReset().mockResolvedValue(structuredClone(data));
  downloadFile.mockReset();
});

async function downloadedText() {
  const blob = downloadFile.mock.calls[0]![1] as Blob;
  return new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result as string);
    reader.onerror = () => reject(reader.error);
    reader.readAsText(blob);
  });
}

describe('exportFavored', () => {
  it('exports all folders into one JSON file with frontend links', async () => {
    await exportFavored({ format: 'json' });
    expect(fetchExport).toHaveBeenCalledWith({});
    expect(downloadFile).toHaveBeenCalledTimes(1);
    expect(downloadFile.mock.calls[0]![0]).toBe('收藏夹备份-2026-12-04.json');
    const result = JSON.parse(await downloadedText()) as FavoredExport;
    expect(result.folders).toHaveLength(3);
    expect(result.folders[0]!.novels[0]).toMatchObject({
      titleZh: '中文书名',
      url: `${window.location.origin}/novel/syosetu/n1234`,
    });
    expect(result.folders[1]!.novels[0]).toMatchObject({
      url: `${window.location.origin}/wenku/abc`,
    });
    expect(result.folders[2]!.novels).toEqual([]);
  });

  it('exports a selected folder as TXT and sanitizes its filename', async () => {
    fetchExport.mockResolvedValue({ ...data, folders: [data.folders[1]] });
    await exportFavored({ type: 'wenku', favoredId: 'custom', format: 'txt' });
    expect(fetchExport).toHaveBeenCalledWith({
      type: 'wenku',
      favoredId: 'custom',
    });
    expect(downloadFile.mock.calls[0]![0]).toBe(
      '文库-文库_收藏-2026-12-04.txt',
    );
    const text = await downloadedText();
    expect(text).toContain('【文库 / 文库/收藏】');
    expect(text).toContain('1. 文库书名');
    expect(text).toContain(`${window.location.origin}/wenku/abc`);
    expect(text).not.toContain('中文书名');
  });

  it('includes empty folders in TXT and does not download on request failure', async () => {
    fetchExport.mockResolvedValueOnce({ ...data, folders: [data.folders[2]] });
    await exportFavored({ type: 'wenku', favoredId: 'default', format: 'txt' });
    expect(await downloadedText()).toContain('（空）');
    downloadFile.mockClear();
    fetchExport.mockRejectedValueOnce(new Error('请求失败'));
    await expect(exportFavored({ format: 'json' })).rejects.toThrow('请求失败');
    expect(downloadFile).not.toHaveBeenCalled();
  });
});
