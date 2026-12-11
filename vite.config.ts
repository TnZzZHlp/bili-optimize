import { defineConfig } from 'vite'
import monkey from 'vite-plugin-monkey'

function getBuildVersion(): string {
  const now = new Date(Date.now() + 8 * 60 * 60 * 1000)
  const pad = (n: number) => String(n).padStart(2, '0')
  return [
    pad(now.getUTCFullYear() % 100),
    pad(now.getUTCMonth() + 1),
    pad(now.getUTCDate()),
    pad(now.getUTCHours()),
    pad(now.getUTCMinutes()),
  ].join('.')
}

export default defineConfig({
  plugins: [
    monkey({
      entry: 'src/main.ts',
      userscript: {
        name: 'B 站优化',
        namespace: 'bilibili-optimize',
        version: getBuildVersion(),
        description: 'B 站优化：CDN 选路回退、自定义向前缓冲、解除 30000 Kbps 测速上限、分片并发拉流',
        match: ['*://www.bilibili.com/*', '*://player.bilibili.com/*'],
        'run-at': 'document-start',
        sandbox: 'raw',
        'inject-into': 'page',
        updateURL: 'https://raw.githubusercontent.com/TnZzZHlp/bili-optimize/dist/bilibili-optimize.user.js',
        downloadURL: 'https://raw.githubusercontent.com/TnZzZHlp/bili-optimize/dist/bilibili-optimize.user.js',
        grant: [
          'unsafeWindow',
          'GM_getValue',
          'GM_setValue',
          'GM_registerMenuCommand',
          'GM_unregisterMenuCommand',
        ],
      },
      build: {
        fileName: 'bilibili-optimize.user.js',
      },
    }),
  ],
})
