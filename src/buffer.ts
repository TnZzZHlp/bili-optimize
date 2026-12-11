import {
  page,
  state,
  type BiliCorePlayer,
  type BiliDashPlayer,
  type BiliKernelStore,
} from './config'
import { patchThroughput } from './throughput'

const bufferReaders = [
  'getStableBufferTime',
  'getBufferTimeAtTopQuality',
  'getBufferTimeAtTopQualityLongForm',
] as const

interface BufferPlayer {
  core: BiliCorePlayer
  dash: BiliDashPlayer
  store: BiliKernelStore
  video: HTMLVideoElement
}

let bufferTimer: ReturnType<typeof setInterval> | undefined
let bufferOwner: { dash: BiliDashPlayer; seconds: number } | undefined
let failedBufferDash: BiliDashPlayer | undefined

export function resetFailedBufferDash(): void {
  failedBufferDash = undefined
}

export function getBufferPlayer(): BufferPlayer | null {
  const api = page.player
  const core = api?.__core?.()
  const dash = core?.getCorePlayer?.()
  if (dash) patchThroughput(dash)
  const roots = page.nano?.valueOf?.()
  const root = Array.isArray(roots) ? roots.find(candidate => candidate?.api === api) : null
  const store = root?.kernelStore
  if (
    !dash ||
    !core?.video ||
    store?.dashKernel !== core ||
    dash.isDynamic?.() !== false ||
    typeof core.setStableBufferTime !== 'function' ||
    !bufferReaders.every(method => typeof dash[method] === 'function') ||
    typeof store.kernelAtom?.getDynamicBuffer !== 'function' ||
    typeof store.kernelAtom?.setBufferPolicy !== 'function' ||
    !Number.isInteger(store.state?.mseQuotaExceeded) ||
    (store.state?.mseQuotaExceeded ?? -1) < 0
  ) {
    return null
  }
  return { core, dash, store, video: core.video }
}

function bufferTargetMatches(dash: BiliDashPlayer, target: number | undefined): boolean {
  if (target === undefined || !Number.isFinite(target)) return false
  return bufferReaders.every(method => {
    const reader = dash[method] as (() => number) | undefined
    return typeof reader === 'function' && Math.abs(reader.call(dash) - target) < 0.01
  })
}

function restoreNativeBuffer(player: BufferPlayer | null): boolean {
  if (!player || player.store.state?.mseQuotaExceeded !== 0) return false
  const policy = player.store.kernelAtom
  const settings = policy?.getDynamicBuffer?.()
  if (!Array.isArray(settings) || !Number.isFinite(settings[0]) || settings[0] <= 0) return false
  // 先还原原生初始值，再由播放器按当前播放位置计算其缓冲目标。
  player.core.setStableBufferTime?.(settings[0])
  policy?.setBufferPolicy?.()
  return true
}

export function syncBuffer(): void {
  let player: BufferPlayer | null = null
  try {
    player = getBufferPlayer()
    if (!state.bufferMinutes && !bufferOwner) {
      state.bufferStatus = '播放器默认'
      return
    }
    if (player && bufferOwner?.dash !== player.dash) bufferOwner = undefined
    if (!state.bufferMinutes) {
      if (player && bufferTargetMatches(player.dash, bufferOwner?.seconds)) {
        state.bufferStatus = restoreNativeBuffer(player) ? '播放器默认' : '请刷新以恢复播放器默认'
      } else {
        state.bufferStatus = player ? '播放器默认' : '请刷新以恢复播放器默认'
      }
      bufferOwner = undefined
      return
    }
    state.bufferStatus = '等待兼容的 DASH 播放器'
    if (!player) return
    if ((player.store.state?.mseQuotaExceeded ?? 0) > 0) {
      state.bufferStatus = '播放器正在保护媒体缓冲配额'
      return
    }
    if (player.dash === failedBufferDash) {
      state.bufferStatus = '当前播放器未能应用目标'
      return
    }
    if (player.video.seeking || player.video.readyState < 1) {
      state.bufferStatus = '等待视频就绪'
      return
    }
    const seconds = Math.round(state.bufferMinutes * 60)
    if (!bufferTargetMatches(player.dash, seconds)) {
      player.core.setStableBufferTime?.(seconds)
      if (!bufferTargetMatches(player.dash, seconds)) throw new Error('Buffer target was not applied')
      bufferOwner = { dash: player.dash, seconds }
    }
    state.bufferStatus = '目标已应用'
  } catch {
    if (player && state.bufferMinutes) {
      failedBufferDash = player.dash
      try {
        restoreNativeBuffer(player)
      } catch {
        // 播放器切换或销毁时，原生策略可能暂不可用。
      }
      bufferOwner = undefined
    }
    state.bufferStatus = state.bufferMinutes ? '当前播放器未能应用目标' : '请刷新以恢复播放器默认'
  }
}

export function startBufferTimer(): void {
  clearInterval(bufferTimer)
  syncBuffer()
  // 始终保持定时检查，以便在 SPA 切页或播放器重建时及时解除 30000 Kbps 统计上限并应用缓冲目标。
  bufferTimer = setInterval(syncBuffer, 1500)
}

export function getBufferedAhead(): number | null {
  const video =
    (page.document?.querySelector('video.bpx-player-video-element, .bpx-player-video-wrap video') as HTMLVideoElement | null) ??
    (page.document?.querySelector('video') as HTMLVideoElement | null)
  const ranges = video?.buffered
  if (!ranges || !video) return null
  for (let i = 0; i < ranges.length; i++) {
    if (ranges.start(i) <= video.currentTime && video.currentTime <= ranges.end(i)) {
      return ranges.end(i) - video.currentTime
    }
  }
  return 0
}
