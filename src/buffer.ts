import {
  page,
  state,
  type BiliCorePlayer,
  type BiliDashPlayer,
  type BiliKernelStore,
  type BiliQuotaExceededEvent,
} from './config'
import { patchThroughput } from './throughput'

const bufferReaders = [
  'getStableBufferTime',
  'getBufferTimeAtTopQuality',
  'getBufferTimeAtTopQualityLongForm',
] as const

const minQuotaBufferSeconds = 20
const customBufferToKeepSeconds = 5

interface BufferPlayer {
  core: BiliCorePlayer
  dash: BiliDashPlayer
  store: BiliKernelStore
  video: HTMLVideoElement
}

type BufferPolicyHost = NonNullable<BiliKernelStore['kernelAtom']>

interface DashQuotaTracker {
  cap: number | null
  handledEvents: number
  lastStoreQuota: number
}

let bufferTimer: ReturnType<typeof setInterval> | undefined
let bufferOwner: { dash: BiliDashPlayer; seconds: number } | undefined
let failedBufferDash: BiliDashPlayer | undefined
const nativeBufferPolicies = new WeakMap<BufferPolicyHost, () => void>()
const dashQuotaTrackers = new WeakMap<BiliDashPlayer, DashQuotaTracker>()
const quotaListenerAttached = new WeakSet<BiliDashPlayer>()

export function resetFailedBufferDash(): void {
  failedBufferDash = undefined
}

function patchBufferPolicy(store: BiliKernelStore): void {
  const policy = store.kernelAtom
  if (!policy || typeof policy.setBufferPolicy !== 'function' || nativeBufferPolicies.has(policy)) return
  const nativeSetBufferPolicy = policy.setBufferPolicy
  nativeBufferPolicies.set(policy, nativeSetBufferPolicy)
  policy.setBufferPolicy = function patchedSetBufferPolicy(this: BufferPolicyHost) {
    // 自定义向前缓冲开启时，阻止播放器在 MEDIA_PROGRESS 中反复将缓冲目标重置回 30s/20s。
    if (state.bufferMinutes > 0) return
    return nativeSetBufferPolicy.call(this)
  }
}

function handleQuotaExceeded(dash: BiliDashPlayer, criticalBufferLevel?: number): void {
  if (!state.bufferMinutes) return
  const tracker = dashQuotaTrackers.get(dash)
  if (!tracker) return
  const requested = Math.round(state.bufferMinutes * 60)
  let measuredCap: number
  if (typeof criticalBufferLevel === 'number' && Number.isFinite(criticalBufferLevel) && criticalBufferLevel > 0) {
    measuredCap = Math.floor(criticalBufferLevel * 0.85)
  } else {
    const ahead = getBufferedAhead()
    const baseline = tracker.cap ?? (ahead !== null && ahead > 0 ? ahead : requested)
    measuredCap = Math.floor(baseline * 0.75)
  }
  const nextCap =
    tracker.cap !== null
      ? Math.min(measuredCap, Math.floor(tracker.cap * 0.75), tracker.cap - 10)
      : Math.min(measuredCap, requested > minQuotaBufferSeconds ? requested - 10 : requested)
  tracker.cap = Math.max(minQuotaBufferSeconds, nextCap)
}

function ensureQuotaTracker(player: BufferPlayer): DashQuotaTracker {
  let tracker = dashQuotaTrackers.get(player.dash)
  if (!tracker) {
    tracker = {
      cap: null,
      handledEvents: 0,
      lastStoreQuota: player.store.state?.mseQuotaExceeded ?? 0,
    }
    dashQuotaTrackers.set(player.dash, tracker)
  }
  if (!quotaListenerAttached.has(player.dash) && typeof player.dash.on === 'function') {
    quotaListenerAttached.add(player.dash)
    const dash = player.dash
    dash.on?.('quotaExceeded', (payload?: BiliQuotaExceededEvent) => {
      const activeTracker = dashQuotaTrackers.get(dash)
      if (!activeTracker) return
      activeTracker.handledEvents += 1
      handleQuotaExceeded(dash, payload?.criticalBufferLevel)
      if (state.bufferMinutes > 0) syncBuffer()
    })
  }
  return tracker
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
  if (!player) return false
  const policy = player.store.kernelAtom
  const settings = policy?.getDynamicBuffer?.()
  if (!Array.isArray(settings) || !Number.isFinite(settings[0]) || settings[0] <= 0) return false
  const nativePolicy = policy ? (nativeBufferPolicies.get(policy) ?? policy.setBufferPolicy) : undefined
  if ((player.store.state?.mseQuotaExceeded ?? 0) === 0) {
    // 先还原原生初始值，再由播放器按当前播放位置计算其缓冲目标。
    player.core.setStableBufferTime?.(settings[0])
  }
  nativePolicy?.call(policy)
  return true
}

export function syncBuffer(): void {
  let player: BufferPlayer | null = null
  try {
    player = getBufferPlayer()
    if (player) {
      patchBufferPolicy(player.store)
      ensureQuotaTracker(player)
    }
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
    if (player.dash === failedBufferDash) {
      state.bufferStatus = '当前播放器未能应用目标'
      return
    }
    if (player.video.seeking || player.video.readyState < 1) {
      state.bufferStatus = '等待视频就绪'
      return
    }
    const tracker = ensureQuotaTracker(player)
    const currentStoreQuota = player.store.state?.mseQuotaExceeded ?? 0
    const quotaDelta = currentStoreQuota - tracker.lastStoreQuota
    if (quotaDelta > 0) {
      const unhandled = quotaDelta - tracker.handledEvents
      tracker.lastStoreQuota = currentStoreQuota
      tracker.handledEvents = Math.max(0, tracker.handledEvents - quotaDelta)
      if (unhandled > 0) handleQuotaExceeded(player.dash)
    }
    const requestedSeconds = Math.round(state.bufferMinutes * 60)
    const effectiveTarget = tracker.cap !== null ? Math.min(requestedSeconds, tracker.cap) : requestedSeconds
    if (!bufferTargetMatches(player.dash, effectiveTarget)) {
      player.dash.setBufferToKeep?.(customBufferToKeepSeconds)
      player.core.setStableBufferTime?.(effectiveTarget)
      if (!bufferTargetMatches(player.dash, effectiveTarget)) throw new Error('Buffer target was not applied')
      bufferOwner = { dash: player.dash, seconds: effectiveTarget }
    }
    state.bufferStatus =
      effectiveTarget < requestedSeconds
        ? `受浏览器配额限制，已自适应为 ${effectiveTarget} 秒`
        : '目标已应用'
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
