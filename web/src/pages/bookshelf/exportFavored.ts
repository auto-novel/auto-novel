import { FavoredApi } from '@/api/FavoredApi';
import type { FavoredExportScope } from '@/api/FavoredApi';
import { downloadFile } from '@/util';

export async function exportFavored({
  format,
  ...scope
}: FavoredExportScope & { format: 'txt' | 'json' }) {
  const data = await FavoredApi.exportFavored(scope);
  const folders = data.folders.map((folder) => ({
    ...folder,
    novels: folder.novels.map((novel) => ({
      ...novel,
      url: new URL(
        folder.type === 'web'
          ? `/novel/${encodeURIComponent(novel.providerId!)}/${encodeURIComponent(novel.novelId)}`
          : `/wenku/${encodeURIComponent(novel.novelId)}`,
        window.location.origin,
      ).href,
    })),
  }));
  const typeTitle = { web: '网络', wenku: '文库' };
  const text =
    format === 'json'
      ? JSON.stringify({ ...data, folders }, null, 2)
      : [
          '收藏夹备份',
          `导出时间：${data.exportedAt}`,
          ...folders.map((folder) =>
            [
              '',
              `【${typeTitle[folder.type]} / ${folder.title}】`,
              ...(folder.novels.length
                ? folder.novels.map((novel, index) =>
                    [
                      `${index + 1}. ${novel.titleZh || novel.title}`,
                      ...(novel.titleZh ? [`   原名：${novel.title}`] : []),
                      `   链接：${novel.url}`,
                    ].join('\n'),
                  )
                : ['（空）']),
            ].join('\n'),
          ),
        ].join('\n');
  const folder = scope.favoredId ? folders[0] : undefined;
  const name = folder
    ? `${typeTitle[folder.type]}-${folder.title}`
    : '收藏夹备份';
  const filename = `${name}-${data.exportedAt.slice(0, 10)}.${format}`.replace(
    // eslint-disable-next-line no-control-regex -- 文件名必须过滤控制字符。
    /[<>:"/\\|?*\u0000-\u001f]/g,
    '_',
  );
  downloadFile(
    filename,
    new Blob([text], {
      type: `${format === 'json' ? 'application/json' : 'text/plain'};charset=utf-8`,
    }),
  );
}
