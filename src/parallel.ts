import { logRoute, recordCdn } from './cdn'
import { minChunkBytes, minSplitBytes, maxSplitBytes, page, stallMs, state } from './config'

export interface ByteRange {
  start: number
  end: number
  length: number
}

export interface ParallelDownloadOptions {
  nativeFetch: typeof page.fetch
  candidates: string[]
  range: ByteRange
  baseHeaders: Headers
  credentials?: RequestCredentials
  signal?: AbortSignal
  transport: string
  pageUrl: string
  onHeaders?: (response: Response, mergedHeaders: Headers, url: string) => void
  onProgress?: (loaded: number, total: number) => void
  onCdnUpdated?: () => void
}

export interface ParallelDownloadResult {
  buffer: ArrayBuffer
  response: Response
  headers: Headers
  url: string
  usedBackup: boolean
}

export function parseClosedRange(rangeValue: string | null | undefined): ByteRange | null {
  if (typeof rangeValue !== 'string') return null
  const match = /^bytes=(\d+)-(\d+)$/i.exec(rangeValue.trim())
  if (!match) return null
  const start = Number(match[1])
  const end = Number(match[2])
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || end <= start) return null
  return { start, end, length: end - start + 1 }
}

export function shouldSplitRange(range: ByteRange | null): range is ByteRange {
  return Boolean(
    range &&
    state.concurrency > 1 &&
    range.length >= minSplitBytes &&
    range.length <= maxSplitBytes,
  )
}

export function combineAbortSignals(
  parentSignal: AbortSignal,
  childSignal: AbortSignal,
): { signal: AbortSignal; cleanup: () => void } {
  if (typeof AbortSignal.any === 'function') {
    return { signal: AbortSignal.any([parentSignal, childSignal]), cleanup() {} }
  }
  const combined = new AbortController()
  const abort = () => combined.abort()
  if (parentSignal.aborted || childSignal.aborted) {
    combined.abort()
    return { signal: combined.signal, cleanup() {} }
  }
  parentSignal.addEventListener('abort', abort, { once: true })
  childSignal.addEventListener('abort', abort, { once: true })
  return {
    signal: combined.signal,
    cleanup() {
      parentSignal.removeEventListener('abort', abort)
      childSignal.removeEventListener('abort', abort)
    },
  }
}

// 将单个较大的 Range 分片切分为 N 个子 Range 并发拉取，每块独立具备卡死重试和 CDN 回退能力。
export async function downloadParallelRange(options: ParallelDownloadOptions): Promise<ParallelDownloadResult> {
  const {
    nativeFetch,
    candidates,
    range,
    baseHeaders,
    credentials = 'omit',
    signal,
    transport,
    pageUrl,
    onHeaders,
    onProgress,
    onCdnUpdated,
  } = options

  const chunkCount = Math.min(state.concurrency, Math.floor(range.length / minChunkBytes))
  const chunkSize = Math.ceil(range.length / chunkCount)
  const merged = new Uint8Array(range.length)
  const loadedPerChunk = new Array<number>(chunkCount).fill(0)
  const groupController = new AbortController()
  const onParentAbort = () => groupController.abort()
  if (signal) {
    if (signal.aborted) groupController.abort()
    else signal.addEventListener('abort', onParentAbort, { once: true })
  }

  let firstResponse: Response | null = null
  let firstHeaders: Headers | null = null
  let firstUrl = candidates[0]
  let usedBackup = false
  let lastProgressAt = 0

  function emitProgress(force = false): void {
    if (typeof onProgress !== 'function') return
    const now = performance.now()
    if (!force && now - lastProgressAt < 80) return
    lastProgressAt = now
    const loaded = loadedPerChunk.reduce((sum, n) => sum + n, 0)
    onProgress(loaded, range.length)
  }

  function buildMergedHeaders(response: Response): Headers {
    const headers = new page.Headers(response.headers)
    const contentRange = response.headers.get('content-range') || ''
    const totalMatch = /\/(\d+|\*)$/.exec(contentRange)
    const totalSuffix = totalMatch ? totalMatch[1] : '*'
    headers.set('content-range', `bytes ${range.start}-${range.end}/${totalSuffix}`)
    headers.set('content-length', String(range.length))
    return headers
  }

  async function fetchChunk(chunkIndex: number, chunkStart: number, chunkEnd: number): Promise<void> {
    const expectedLength = chunkEnd - chunkStart + 1
    const offset = chunkStart - range.start
    let lastError: unknown

    for (let candidateIndex = 0; candidateIndex < candidates.length; candidateIndex++) {
      if (groupController.signal.aborted) throw new DOMException('Aborted', 'AbortError')
      const href = candidates[candidateIndex]
      const headers = new page.Headers(baseHeaders)
      headers.set('Range', `bytes=${chunkStart}-${chunkEnd}`)
      const isLast = candidateIndex === candidates.length - 1
      const watchdog = new AbortController()
      let timer: ReturnType<typeof setTimeout> | undefined
      const resetTimer = () => {
        clearTimeout(timer)
        if (!isLast) timer = setTimeout(() => watchdog.abort(), stallMs)
      }
      const { signal: attemptSignal, cleanup } = combineAbortSignals(groupController.signal, watchdog.signal)
      loadedPerChunk[chunkIndex] = 0

      try {
        resetTimer()
        const response = await Reflect.apply(nativeFetch, page, [
          href,
          {
            method: 'GET',
            headers,
            credentials,
            signal: attemptSignal,
          },
        ])
        if (response.status !== 206 || !response.body) {
          if (response.body) void response.body.cancel().catch(() => {})
          logRoute(1, '并发子分片响应异常', transport, href, {
            chunk: chunkIndex + 1,
            status: response.status,
          })
          lastError = new Error('Unexpected chunk status ' + response.status)
          continue
        }

        if (!firstResponse) {
          firstResponse = response
          firstHeaders = buildMergedHeaders(response)
          firstUrl = response.url || href
          onHeaders?.(response, firstHeaders, firstUrl)
        }

        const reader = response.body.getReader()
        let received = 0
        resetTimer()
        while (true) {
          const { value, done } = await reader.read()
          if (done) break
          if (received + value.byteLength > expectedLength) {
            void reader.cancel().catch(() => {})
            throw new Error('Chunk length overflow')
          }
          merged.set(value, offset + received)
          received += value.byteLength
          loadedPerChunk[chunkIndex] = received
          emitProgress()
          resetTimer()
        }
        if (received !== expectedLength) {
          throw new Error(`Incomplete chunk: ${received}/${expectedLength}`)
        }
        if (href !== candidates[0]) usedBackup = true
        return
      } catch (error) {
        if (groupController.signal.aborted) throw error
        lastError = error
        const message = error instanceof Error ? error.message : '网络错误'
        logRoute(1, '并发子分片拉取失败', transport, href, {
          chunk: chunkIndex + 1,
          reason: watchdog.signal.aborted ? '子分片无进展' : message,
        })
      } finally {
        clearTimeout(timer)
        cleanup()
      }
    }
    throw lastError || new Error('All CDN candidates failed for chunk ' + (chunkIndex + 1))
  }

  try {
    logRoute(2, `发起 ${chunkCount} 线程并发分片请求`, transport, candidates[0], {
      range: `${range.start}-${range.end}`,
      bytes: range.length,
    })
    const tasks: Promise<void>[] = []
    for (let i = 0; i < chunkCount; i++) {
      const chunkStart = range.start + i * chunkSize
      const chunkEnd = Math.min(range.end, chunkStart + chunkSize - 1)
      if (chunkStart > chunkEnd) break
      tasks.push(fetchChunk(i, chunkStart, chunkEnd))
    }
    await Promise.all(tasks)
    emitProgress(true)
    recordCdn(firstUrl, `${transport}×${tasks.length}`, 206, usedBackup, pageUrl, onCdnUpdated)
    if (!firstResponse || !firstHeaders) throw new Error('Missing chunk response metadata')
    return {
      buffer: merged.buffer,
      response: firstResponse,
      headers: firstHeaders,
      url: firstUrl,
      usedBackup,
    }
  } catch (error) {
    groupController.abort()
    throw error
  } finally {
    if (signal) signal.removeEventListener('abort', onParentAbort)
  }
}
