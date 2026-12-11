import { GM_registerMenuCommand, GM_unregisterMenuCommand } from '$'
import { getBufferedAhead, resetFailedBufferDash, startBufferTimer } from './buffer'
import {
  bufferKey,
  concurrencyKey,
  debugKey,
  debugLabels,
  debugLevels,
  maxConcurrency,
  minSplitBytes,
  nextDebugMode,
  page,
  saveSetting,
  state,
  type DebugMode,
} from './config'
import { getUncappedThroughput } from './throughput'

interface MenuEntry {
  caption: string
  token: string | number
}

const menuCommands = new Map<string, MenuEntry>()

function setMenuCommand(id: string, caption: string, callback: () => void): void {
  if (typeof GM_registerMenuCommand !== 'function') return
  const previous = menuCommands.get(id)
  if (previous?.caption === caption) return
  try {
    if (previous && previous.token !== id && typeof GM_unregisterMenuCommand === 'function') {
      GM_unregisterMenuCommand(previous.token)
    }
    const token = GM_registerMenuCommand(caption, callback, { id })
    menuCommands.set(id, { caption, token: token ?? caption })
  } catch {
    // 菜单不可用时继续播放及输出控制台日志。
  }
}

export function showStatus(): void {
  const cdn = state.recentCdn?.pageUrl === page.location.href ? state.recentCdn : null
  const lines = ['日志：' + debugLabels[state.debugMode]]
  if (cdn) {
    lines.push(
      '最近 CDN：' + cdn.host,
      '类型：' + cdn.type,
      '请求：' + cdn.transport + ' · HTTP ' + cdn.status,
      '备用线路：' + (cdn.backup ? '是' : '否'),
    )
  } else {
    lines.push('当前页面尚未记录 DASH 分片响应')
  }
  const videoKbps = getUncappedThroughput('video')
  const audioKbps = getUncappedThroughput('audio')
  lines.push(
    '并发分片：' +
      (state.concurrency > 1
        ? `${state.concurrency} 线程（≥${Math.round(minSplitBytes / 1024)} KB 启用）`
        : '关闭'),
    '实测视频速度：' +
      (videoKbps === null ? '等待分片' : `${videoKbps} Kbps (${(videoKbps / 8000).toFixed(2)} MB/s)`),
    '实测音频速度：' + (audioKbps === null ? '等待分片' : `${audioKbps} Kbps`),
  )
  const ahead = getBufferedAhead()
  lines.push(
    '向前缓冲目标：' + (state.bufferMinutes ? state.bufferMinutes + ' 分钟' : '播放器默认'),
    '状态：' + state.bufferStatus,
    '实际连续缓冲：' + (ahead === null ? '等待视频' : ahead.toFixed(1) + ' 秒'),
  )
  page.alert(lines.join('\n'))
}

function configureBuffer(): void {
  const input = page.prompt('向前缓冲目标（分钟，可填小数）。输入 0 恢复播放器默认。', String(state.bufferMinutes))
  if (input === null || !input.trim()) return
  const minutes = Number(input)
  if (minutes < 0 || !Number.isFinite(minutes * 60) || (minutes > 0 && minutes * 60 < 1)) {
    page.alert('请输入至少 1 秒对应的分钟数，或输入 0 恢复默认。')
    return
  }
  state.bufferMinutes = minutes
  resetFailedBufferDash()
  saveSetting(bufferKey, String(minutes))
  startBufferTimer()
  refreshMenu()
}

function configureConcurrency(): void {
  const input = page.prompt(
    `单分片并发线程数（1 ~ ${maxConcurrency}）。输入 1 关闭并发，推荐 3 或 4。`,
    String(state.concurrency),
  )
  if (input === null || !input.trim()) return
  const value = Number(input)
  if (!Number.isInteger(value) || value < 1 || value > maxConcurrency) {
    page.alert(`请输入 1 到 ${maxConcurrency} 之间的整数。`)
    return
  }
  state.concurrency = value
  saveSetting(concurrencyKey, String(value))
  refreshMenu()
}

export function setDebugMode(mode?: DebugMode): DebugMode {
  if (mode === undefined) return state.debugMode
  if (!debugLevels.has(mode)) throw new TypeError('日志级别可选 off、info 或 verbose')
  state.debugMode = mode
  saveSetting(debugKey, mode)
  refreshMenu()
  return mode
}

export function refreshMenu(): void {
  const cdn = state.recentCdn?.pageUrl === page.location.href ? state.recentCdn : null
  setMenuCommand('bili-cdn-status', cdn ? '最近 CDN：' + cdn.host : '最近 CDN：等待分片响应', showStatus)
  const next = nextDebugMode[state.debugMode]
  const caption = '日志：' + debugLabels[state.debugMode] + ' → ' + debugLabels[next]
  setMenuCommand('bili-cdn-logging', caption, () => setDebugMode(nextDebugMode[state.debugMode]))
  const target = state.bufferMinutes ? state.bufferMinutes + ' 分钟' : '播放器默认'
  setMenuCommand('bili-cdn-buffer', '向前缓冲：' + target, configureBuffer)
  const concLabel = state.concurrency > 1 ? state.concurrency + ' 线程' : '关闭（单连接）'
  setMenuCommand('bili-cdn-concurrency', '并发分片：' + concLabel, configureConcurrency)
}
