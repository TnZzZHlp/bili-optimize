import { getMediaType } from './cdn'
import { page, type BiliDashPlayer, type MediaKind } from './config'

const patchedDash = new WeakSet<BiliDashPlayer>()
const throughputSamples: Record<MediaKind, number[]> = { video: [], audio: [] }
let throughputPageUrl = page.location.href

function resetThroughputIfNavigated(): void {
  if (throughputPageUrl !== page.location.href) {
    throughputPageUrl = page.location.href
    throughputSamples.video.length = 0
    throughputSamples.audio.length = 0
  }
}

export function recordThroughput(href: string, bytes: number, durationMs: number, pageUrl: string): void {
  if (pageUrl !== page.location.href || !Number.isFinite(bytes) || bytes < 1e4) return
  resetThroughputIfNavigated()
  const type = getMediaType(href)
  if (type !== 'video' && type !== 'audio') return
  const ms = Math.max(1, durationMs)
  const kbps = Math.round((8 * bytes) / ms)
  if (!Number.isFinite(kbps) || kbps <= 0) return
  const list = throughputSamples[type]
  list.push(kbps)
  if (list.length > 5) list.shift()
}

export function getUncappedThroughput(type: string): number | null {
  resetThroughputIfNavigated()
  if (type !== 'video' && type !== 'audio') return null
  const list = throughputSamples[type]
  if (!list.length) return null
  return Math.round(list.reduce((sum, value) => sum + value, 0) / list.length)
}

export function patchThroughput(dash: BiliDashPlayer | null | undefined): void {
  if (!dash || patchedDash.has(dash) || typeof dash.getAverageThroughput !== 'function') return
  const nativeGetAverageThroughput = dash.getAverageThroughput
  dash.getAverageThroughput = function getAverageThroughput(type: string) {
    const uncapped = getUncappedThroughput(type)
    if (uncapped !== null) return uncapped
    return nativeGetAverageThroughput.call(this, type)
  }
  patchedDash.add(dash)
}
