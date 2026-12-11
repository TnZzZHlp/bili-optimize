import { cdnPriority, debugLevels, hostPenaltyMs, page, state, type MediaKind } from './config'

const mediaGroups = new Map<string, string[]>()
const mediaTypes = new Map<string, MediaKind>()
const penalizedHosts = new Map<string, number>()

export function penalizeHost(href: string): void {
  const url = httpUrl(href)
  if (!url) return
  penalizedHosts.set(url.host, Date.now() + hostPenaltyMs)
  if (penalizedHosts.size > 128) {
    const now = Date.now()
    for (const [host, until] of penalizedHosts) {
      if (until <= now) penalizedHosts.delete(host)
    }
  }
}

function isHostPenalized(href: string, now: number): boolean {
  const url = httpUrl(href)
  if (!url) return false
  const until = penalizedHosts.get(url.host)
  if (!until) return false
  if (until <= now) {
    penalizedHosts.delete(url.host)
    return false
  }
  return true
}

export function matchesHost(host: string, suffix: string): boolean {
  return host === suffix || host.endsWith('.' + suffix)
}

export function httpUrl(value: unknown, base: string = page.location.href): URL | null {
  if (typeof value !== 'string' && !(value instanceof URL)) return null
  try {
    const url = new URL(value, base)
    return url.protocol === 'https:' || url.protocol === 'http:' ? url : null
  } catch {
    return null
  }
}

export function cdnType(url: URL, host: string): string | null {
  const source = url.searchParams.get('os')?.toLowerCase()
  const bilivideo = matchesHost(host, 'bilivideo.com') || matchesHost(host, 'bilivideo.cn')
  if (matchesHost(host, 'akamaized.net') || matchesHost(host, 'akamaihd.net') ||
      matchesHost(host, 'akamai.net')) return 'akamai'
  if (source === 'mcdn' || /(?:^|[.-])mcdn(?:[.-]|$)/.test(host) ||
      matchesHost(host, 'edge.mountaintoys.cn')) return 'mcdn'
  if (source === 'bcache' || (bilivideo && host.startsWith('cn-'))) return 'bcache'
  if (source === 'pcdn' || matchesHost(host, 'szbdyd.com') ||
      /(?:^|[.-])pcdn(?:[.-]|$)/.test(host) ||
      ((/^\d+(?:\.\d+){3}$/.test(host) || host.startsWith('[')) &&
        (Boolean(url.port) || url.pathname.startsWith('/v1/resource')))) return 'other'
  if (bilivideo && /^upos-[^.]*-mirror/.test(host)) return 'mirror'
  if (source === 'upos' || (bilivideo && host.startsWith('upos-'))) return 'upos'
  return null
}

export function logRoute(
  level: number,
  message: string,
  transport: string,
  href: string,
  details: Record<string, unknown> = {},
): void {
  if ((debugLevels.get(state.debugMode) ?? 0) < level) return
  const url = httpUrl(href)
  console.info('[B站 CDN]', message, {
    transport,
    host: url?.host,
    type: url ? cdnType(url, url.hostname.replace(/\.$/, '')) ?? '未识别' : undefined,
    ...details,
  })
}

export function recordCdn(
  href: string,
  transport: string,
  status: number,
  backup: boolean,
  pageUrl: string,
  onUpdated?: () => void,
): void {
  if (status < 200 || status >= 300 || pageUrl !== page.location.href) return
  if (!backup && state.recentCdn?.pageUrl !== pageUrl) {
    logRoute(1, '已收到分片响应', transport, href, { status })
  }
  const url = new URL(href)
  state.recentCdn = {
    pageUrl,
    host: url.host,
    type: cdnType(url, url.hostname.replace(/\.$/, '')) ?? '未识别',
    transport,
    status,
    backup,
  }
  onUpdated?.()
}

export function mediaUrl(value: unknown): URL | null {
  const url = typeof value === 'string' && /^(?:https?:)?\/\//i.test(value) ? httpUrl(value) : null
  return url && !url.username && !url.password ? url : null
}

export function priority(url: URL | null): number {
  if (!url) return cdnPriority.length
  return cdnPriority.indexOf(cdnType(url, url.hostname.replace(/\.$/, '')))
}

export function storeMediaGroup(urls: URL[], mediaType: MediaKind | null): void {
  const group = [...new Set(urls.map(url => url.href))]
  for (const href of group) {
    mediaGroups.delete(href)
    mediaGroups.set(href, group)
    if (mediaType) {
      mediaTypes.delete(href)
      mediaTypes.set(href, mediaType)
    }
  }
  while (mediaGroups.size > 2048) {
    const oldest = mediaGroups.keys().next().value
    if (oldest === undefined) break
    mediaGroups.delete(oldest)
    mediaTypes.delete(oldest)
  }
}

export function mediaCandidates(url: URL | null): string[] | null {
  const group = url && mediaGroups.get(url.href)
  if (!group) return null
  const ordered = group[0] === url.href ? group : [url.href, ...group.filter(href => href !== url.href)]
  if (!penalizedHosts.size) return ordered
  const now = Date.now()
  const healthy: string[] = []
  const penalized: string[] = []
  for (const href of ordered) {
    if (isHostPenalized(href, now)) penalized.push(href)
    else healthy.push(href)
  }
  // 近期发生卡顿或失败的节点排到队尾，优先尝试其余健康线路。
  return healthy.length ? [...healthy, ...penalized] : ordered
}

export function getMediaType(href: string): MediaKind | undefined {
  return mediaTypes.get(href)
}

export function sortTrack(
  track: unknown,
  primaryKeys: string[],
  backupKeys: string[],
  registerMedia = false,
  mediaType: MediaKind | null = null,
): boolean {
  if (!track || typeof track !== 'object') return false
  const record = track as Record<string, unknown>

  const primaryFields = primaryKeys.filter(key => typeof record[key] === 'string' && Boolean(record[key]))
  if (!primaryFields.length) return false
  const backupFields = backupKeys.filter(key => Array.isArray(record[key]))
  const candidates = [...new Set([
    ...primaryFields.map(key => record[key] as string),
    ...backupFields.flatMap(key => record[key] as string[]),
  ])]
  const ranked = candidates.map(value => ({ value, url: mediaUrl(value) }))
  ranked.sort((left, right) => priority(left.url) - priority(right.url))
  if (registerMedia) {
    storeMediaGroup(ranked.flatMap(entry => (entry.url ? [entry.url] : [])), mediaType)
  }
  if (ranked[0]?.url && state.debugMode === 'verbose') {
    logRoute(2, '播放地址已排序', registerMedia ? 'DASH' : 'durl', ranked[0].url.href, {
      backups: ranked.slice(1).flatMap(entry => (entry.url ? [entry.url.host] : [])),
    })
  }
  if (ranked.length < 2) return false
  const [primary, ...backups] = ranked.map(entry => entry.value)
  const alreadySorted = primaryFields.every(key => record[key] === primary) &&
    backupFields.every(key => {
      const list = record[key] as string[]
      return list.length === backups.length && list.every((url, index) => url === backups[index])
    })
  if (alreadySorted) return false

  for (const key of primaryFields) record[key] = primary
  for (const key of backupFields) record[key] = backups.slice()
  // 有多个主地址别名但没有备份字段时，也保留原地址以供回退。
  if (!backupFields.length) record[backupKeys[0]] = backups
  return true
}

export function rewritePlayInfo(payload: unknown): boolean {
  if (!payload || typeof payload !== 'object') return false
  const root = payload as Record<string, unknown>
  if (typeof root.code === 'number' && root.code !== 0) return false

  const pending: unknown[] = [payload]
  const visited = new WeakSet<object>()
  let changed = false
  while (pending.length) {
    const info = pending.pop()
    if (!info || typeof info !== 'object' || visited.has(info)) continue
    visited.add(info)
    const obj = info as Record<string, unknown>
    pending.push(obj.data, obj.result, obj.video_info, obj.videoInfo, obj.playurl)

    const dash = obj.dash as Record<string, unknown> | undefined
    const dolby = dash?.dolby as Record<string, unknown> | undefined
    const flac = dash?.flac as Record<string, unknown> | undefined
    const trackGroups: Array<[unknown, MediaKind]> = [
      [dash?.video, 'video'],
      [dash?.audio, 'audio'],
      [dolby?.audio, 'audio'],
      [flac?.audio, 'audio'],
    ]
    for (const [tracks, mediaType] of trackGroups) {
      for (const track of Array.isArray(tracks) ? tracks : [tracks]) {
        if (sortTrack(track, ['baseUrl', 'base_url'], ['backupUrl', 'backup_url'], true, mediaType)) {
          changed = true
        }
      }
    }
    if (Array.isArray(obj.durl)) {
      for (const segment of obj.durl) {
        if (sortTrack(segment, ['url'], ['backup_url', 'backupUrl'])) changed = true
      }
    }
  }
  return changed
}

export function rewriteText(text: string): string {
  const payload = JSON.parse(text)
  return rewritePlayInfo(payload) ? JSON.stringify(payload) : text
}

export function isPlayUrl(input: unknown): boolean {
  const raw = input instanceof page.Request ? input.url : input
  const url = httpUrl(raw)
  return Boolean(
    url &&
    matchesHost(url.hostname, 'bilibili.com') &&
    /^\/(?:x\/player\/(?:wbi\/)?playurl|(?:pgc|pugv)\/player\/web\/(?:v2\/)?playurl)\/?$/.test(url.pathname),
  )
}
