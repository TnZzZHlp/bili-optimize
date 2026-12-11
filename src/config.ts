import { unsafeWindow } from '$'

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

export interface BiliDashPlayer {
  isDynamic?: () => boolean
  getStableBufferTime?: () => number
  getBufferTimeAtTopQuality?: () => number
  getBufferTimeAtTopQualityLongForm?: () => number
  getAverageThroughput?: (type: string) => number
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
export const maxConcurrency = 8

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
  concurrency: 4,
  bufferStatus: '播放器默认',
  recentCdn: null as RecentCdnRecord | null,
}

export function loadSavedSettings(): void {
  try {
    const saved = page.localStorage.getItem(debugKey) as DebugMode | null
    if (saved && debugLevels.has(saved)) state.debugMode = saved
    const minutes = Number(page.localStorage.getItem(bufferKey))
    if (minutes > 0 && Number.isFinite(minutes * 60)) state.bufferMinutes = minutes
    const savedConcurrency = page.localStorage.getItem(concurrencyKey)
    if (savedConcurrency !== null) {
      const parsed = Number(savedConcurrency)
      if (Number.isInteger(parsed) && parsed >= 1 && parsed <= maxConcurrency) {
        state.concurrency = parsed
      }
    }
  } catch {
    // 页面禁止本地存储时仍可对当前页面使用内存设置。
  }
}

export function saveSetting(key: string, value: string): void {
  try {
    page.localStorage.setItem(key, value)
  } catch {
    // 保留当前页面设置。
  }
}
