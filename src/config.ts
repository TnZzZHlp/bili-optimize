import { GM_getValue, GM_setValue, unsafeWindow } from '$'

export type DebugMode = 'off' | 'info' | 'verbose'
export type MediaKind = 'video' | 'audio'

export interface RecentCdnRecord {
  pageUrl: string
  host: string
  type: string
  transport: string
  status: number
  backup: boolean
}

export type PageWindow = Window &
  typeof globalThis & {
    biliCdnDebug?: (mode?: DebugMode) => DebugMode
    __playinfo__?: unknown
    player?: {
      __core?: () => BiliCorePlayer | null | undefined
    }
    nano?: {
      valueOf?: () => Array<{
        api?: unknown
        kernelStore?: BiliKernelStore
      }>
    }
  }

export interface BiliQuotaExceededEvent {
  criticalBufferLevel?: number
  mediaType?: string
}

export interface BiliDashPlayer {
  isDynamic?: () => boolean
  getStableBufferTime?: () => number
  getBufferTimeAtTopQuality?: () => number
  getBufferTimeAtTopQualityLongForm?: () => number
  getAverageThroughput?: (type: string) => number
  setBufferToKeep?: (seconds: number) => void
  on?: (event: string, listener: (payload?: BiliQuotaExceededEvent) => void) => void
  [key: string]: unknown
}

export interface BiliCorePlayer {
  video?: HTMLVideoElement
  getCorePlayer?: () => BiliDashPlayer | null | undefined
  setStableBufferTime?: (seconds: number) => void
}

export interface BiliKernelStore {
  dashKernel?: BiliCorePlayer
  state?: {
    mseQuotaExceeded?: number
  }
  kernelAtom?: {
    getDynamicBuffer?: () => number[]
    setBufferPolicy?: () => void
  }
}

export const page = (typeof unsafeWindow === 'undefined' ? window : unsafeWindow) as PageWindow

// 从左到右为选路顺序。other 是其他已知 PCDN，null 代表未识别节点。
export const cdnPriority: ReadonlyArray<string | null> = [
  'bcache',
  'mirror',
  'upos',
  'other',
  'mcdn',
  null,
  'akamai',
]

export const stallMs = 4500
export const maxBufferedRange = 8 * 1024 * 1024
export const minSplitBytes = 512 * 1024
export const minChunkBytes = 256 * 1024
export const maxSplitBytes = 32 * 1024 * 1024
export const maxConcurrency = 16

export const debugKey = 'bili-cdn-blacklist:debug'
export const bufferKey = 'bili-cdn-priority:forward-buffer-minutes'
export const concurrencyKey = 'bili-cdn-priority:concurrency'

export const debugLevels = new Map<DebugMode, number>([
  ['off', 0],
  ['info', 1],
  ['verbose', 2],
])

export const debugLabels: Record<DebugMode, string> = {
  info: '常规',
  verbose: '详细',
  off: '关闭',
}

export const nextDebugMode: Record<DebugMode, DebugMode> = {
  info: 'verbose',
  verbose: 'off',
  off: 'info',
}

export const state = {
  debugMode: 'info' as DebugMode,
  bufferMinutes: 0,
  concurrency: 8,
  bufferStatus: '播放器默认',
  recentCdn: null as RecentCdnRecord | null,
}

function readStoredSetting(key: string): string | null {
  try {
    if (typeof GM_getValue === 'function') {
      const value = GM_getValue<unknown>(key)
      if (value !== undefined && value !== null) return String(value)
    }
  } catch {
    // 忽略 GM 存储异常，尝试回退 localStorage。
  }
  try {
    return page.localStorage.getItem(key)
  } catch {
    return null
  }
}

export function loadSavedSettings(): void {
  const saved = readStoredSetting(debugKey) as DebugMode | null
  if (saved && debugLevels.has(saved)) state.debugMode = saved
  const minutesRaw = readStoredSetting(bufferKey)
  if (minutesRaw !== null) {
    const minutes = Number(minutesRaw)
    if (minutes > 0 && Number.isFinite(minutes * 60)) state.bufferMinutes = minutes
  }
  const savedConcurrency = readStoredSetting(concurrencyKey)
  if (savedConcurrency !== null) {
    const parsed = Number(savedConcurrency)
    if (Number.isInteger(parsed) && parsed >= 1 && parsed <= maxConcurrency) {
      state.concurrency = parsed
    }
  }
}

export function saveSetting(key: string, value: string): void {
  let savedToGm = false
  try {
    if (typeof GM_setValue === 'function') {
      GM_setValue(key, value)
      savedToGm = true
    }
  } catch {
    // 忽略 GM 写入异常，回退 localStorage。
  }
  if (!savedToGm) {
    try {
      page.localStorage.setItem(key, value)
    } catch {
      // 保留当前页面设置。
    }
  }
}
