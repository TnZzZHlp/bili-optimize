import {
  httpUrl,
  isPlayUrl,
  logRoute,
  mediaCandidates,
  penalizeHost,
  recordCdn,
  rewritePlayInfo,
  rewriteText,
} from './cdn'
import { maxBufferedRange, minSpeedBytesPerSec, page, slowCheckMs, stallMs } from './config'
import { recordThroughput } from './throughput'

interface XhrRequestMeta {
  isPlayUrl: boolean
  media: URL | null
  headers: Array<[string, string]>
  stop?: () => void
  json?: unknown
  originalText?: string
  rewrittenText?: string
}

function combineAbortSignals(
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

// 返回原生 Response，确保 json、text、clone 和流式读取拿到同一份内容。
function copyResponse(original: Response, body: BodyInit | null, headers: Headers = original.headers): Response {
  const replacement = new page.Response(body, {
    headers,
    status: original.status,
    statusText: original.statusText,
  })
  function preserveMetadata(response: Response): Response {
    Object.defineProperties(response, {
      url: { value: original.url },
      type: { value: original.type },
      redirected: { value: original.redirected },
      clone: {
        value() {
          return preserveMetadata(page.Response.prototype.clone.call(this))
        },
      },
    })
    return response
  }
  return preserveMetadata(replacement)
}

function replacementResponse(original: Response, text: string): Response {
  const headers = new page.Headers(original.headers)
  for (const name of ['content-length', 'content-encoding', 'etag', 'digest', 'content-digest', 'content-md5']) {
    headers.delete(name)
  }
  return copyResponse(original, text, headers)
}

function isSmallRange(response: Response): boolean {
  const range = /^bytes (\d+)-(\d+)\/(?:\d+|\*)$/i.exec(response.headers.get('content-range') || '')
  const length = range ? Number(range[2]) - Number(range[1]) + 1 : Number(response.headers.get('content-length'))
  return response.status === 206 && length > 0 && length <= maxBufferedRange
}

function isSlowTransfer(bytes: number, elapsedMs: number): boolean {
  if (elapsedMs < slowCheckMs) return false
  return bytes / (elapsedMs / 1000) < minSpeedBytesPerSec
}

export function installNetworkInterceptors(onMenuRefresh: () => void): void {
  // 首屏可能直接读取 HTML 中赋值的 __playinfo__，不会请求 playurl。
  const playInfoProperty = Object.getOwnPropertyDescriptor(page, '__playinfo__')
  if (!playInfoProperty || (playInfoProperty.configurable && playInfoProperty.writable)) {
    let playInfo = playInfoProperty?.value
    const update = (value: unknown) => {
      try {
        rewritePlayInfo(value)
      } catch {
        // 页面提供不可写对象时仍交给原播放器。
      }
      playInfo = value
    }
    update(playInfo)
    Object.defineProperty(page, '__playinfo__', {
      configurable: true,
      enumerable: true,
      get: () => playInfo,
      set: update,
    })
  }

  const nativeFetch = page.fetch

  async function fetchMedia(receiver: unknown, request: Request, candidates: string[]): Promise<Response> {
    const pageUrl = page.location.href
    onMenuRefresh()

    for (let index = 0; index < candidates.length; index++) {
      const href = candidates[index]
      const attempt = href === request.url ? request : new page.Request(href, request)
      if (request.signal.aborted) return Reflect.apply(nativeFetch, receiver, [attempt])
      const attemptStartedAt = performance.now()
      const usingBackup = href !== request.url
      if (usingBackup) {
        logRoute(1, '尝试下一条线路', 'Fetch', href, { attempt: index + 1 })
      } else {
        logRoute(2, '发起分片请求', 'Fetch', href)
      }
      if (index === candidates.length - 1) {
        try {
          const response = await Reflect.apply(nativeFetch, receiver, [attempt])
          recordCdn(response.url || href, 'Fetch', response.status, usingBackup, pageUrl, onMenuRefresh)
          const contentLen = Number(response.headers.get('content-length'))
          if (response.ok && contentLen >= 1e4) {
            recordThroughput(candidates[0], contentLen, performance.now() - attemptStartedAt, pageUrl)
          }
          if (!response.ok && response.type !== 'opaque') {
            logRoute(1, '无更多候选线路', 'Fetch', href, { status: response.status })
          } else if (usingBackup) {
            logRoute(1, '备用线路已响应', 'Fetch', href, { status: response.status })
          }
          return response
        } catch (error) {
          if (!request.signal.aborted) logRoute(1, '无更多候选线路', 'Fetch', href, { reason: '网络错误' })
          throw error
        }
      }

      const watchdog = new AbortController()
      let abortReason: 'stall' | 'slow' | null = null
      let timer: ReturnType<typeof setTimeout> | undefined
      function resetTimer(): void {
        clearTimeout(timer)
        timer = setTimeout(() => {
          abortReason = 'stall'
          watchdog.abort()
        }, stallMs)
      }
      const { signal, cleanup } = combineAbortSignals(request.signal, watchdog.signal)
      try {
        resetTimer()
        const response = await Reflect.apply(nativeFetch, receiver, [attempt, { signal }])
        if (!response.ok && response.type !== 'opaque') {
          if (response.body) void response.body.cancel().catch(() => {})
          penalizeHost(href)
          logRoute(1, '当前线路返回错误', 'Fetch', href, { status: response.status })
          continue
        }
        if (!response.body || !isSmallRange(response)) {
          recordCdn(response.url || href, 'Fetch', response.status, usingBackup, pageUrl, onMenuRefresh)
          if (usingBackup) logRoute(1, '备用线路已响应', 'Fetch', href, { status: response.status })
          return response
        }

        // 小范围 Range 请求读完才交给播放器，无进展或低速卡顿均可切换下一个候选地址。
        const reader = response.body.getReader()
        const chunks: Uint8Array[] = []
        let totalBytes = 0
        resetTimer()
        while (true) {
          const { value, done } = await reader.read()
          if (done) break
          chunks.push(value)
          totalBytes += value.byteLength
          if (isSlowTransfer(totalBytes, performance.now() - attemptStartedAt)) {
            abortReason = 'slow'
            void reader.cancel().catch(() => {})
            watchdog.abort()
            throw new DOMException('Slow transfer', 'AbortError')
          }
          resetTimer()
        }
        const result = copyResponse(response, new Blob(chunks as BlobPart[]))
        recordThroughput(candidates[0], totalBytes, performance.now() - attemptStartedAt, pageUrl)
        recordCdn(response.url || href, 'Fetch', response.status, usingBackup, pageUrl, onMenuRefresh)
        if (usingBackup) logRoute(1, '备用线路已完成分片', 'Fetch', href, { status: response.status })
        return result
      } catch (error) {
        if (request.signal.aborted) throw error
        penalizeHost(href)
        logRoute(1, '当前线路请求失败', 'Fetch', href, {
          reason:
            abortReason === 'slow'
              ? '分片下载过慢'
              : watchdog.signal.aborted
                ? '分片请求无进展'
                : '网络或分片读取错误',
        })
      } finally {
        clearTimeout(timer)
        cleanup()
      }
    }
    throw new Error('No CDN candidates available')
  }

  page.fetch = function fetch(this: unknown, input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
    const rawUrl = input instanceof page.Request ? input.url : input
    const url = httpUrl(rawUrl)
    const candidates = mediaCandidates(url)
    if (candidates) {
      try {
        const request = new page.Request(input, init)
        if (request.method === 'GET' && !request.headers.has('authorization') && request.credentials !== 'include') {
          return fetchMedia(this, request, candidates)
        }
      } catch {
        // 交给原生 Fetch 处理非法参数。
      }
    }
    const pending = Reflect.apply(nativeFetch, this, init === undefined ? [input] : [input, init])
    if (!isPlayUrl(input)) return pending
    return pending.then(async response => {
      if (!response.ok || !response.body || (response.url && !isPlayUrl(response.url))) return response
      try {
        const original = await response.clone().text()
        const rewritten = rewriteText(original)
        if (rewritten !== original) {
          const replacement = replacementResponse(response, rewritten)
          void response.body.cancel().catch(() => {})
          return replacement
        }
      } catch {
        // 出错时保留浏览器的原响应及错误行为。
      }
      return response
    })
  }

  // 原生 XHR 继续派发事件。用 getter 在处理器首次读取结果时改写 JSON。
  const xhrPrototype = page.XMLHttpRequest.prototype
  const nativeOpen = xhrPrototype.open
  const nativeSend = xhrPrototype.send
  const nativeSetHeader = xhrPrototype.setRequestHeader
  const playRequests = new WeakMap<XMLHttpRequest, XhrRequestMeta>()

  xhrPrototype.open = function open(
    this: XMLHttpRequest,
    method: string,
    url: string | URL,
    async?: boolean,
    username?: string | null,
    password?: string | null,
  ): void {
    const previous = playRequests.get(this)
    const media =
      typeof method === 'string' &&
      method.toUpperCase() === 'GET' &&
      (async === undefined || async) &&
      username == null &&
      password == null
        ? httpUrl(url)
        : null
    const request: XhrRequestMeta = { isPlayUrl: isPlayUrl(url), media, headers: [] }
    playRequests.set(this, request)
    try {
      const openArgs: unknown[] = [method, url]
      if (async !== undefined) openArgs.push(async)
      if (username !== undefined) openArgs.push(username)
      if (password !== undefined) openArgs.push(password)
      Reflect.apply(nativeOpen, this, openArgs)
      previous?.stop?.()
    } catch (error) {
      if (previous) playRequests.set(this, previous)
      else playRequests.delete(this)
      throw error
    }
  }

  xhrPrototype.setRequestHeader = function setRequestHeader(this: XMLHttpRequest, name: string, value: string): void {
    Reflect.apply(nativeSetHeader, this, [name, value])
    const request = playRequests.get(this)
    if (request?.media && typeof name === 'string' && typeof value === 'string') {
      request.headers.push([name, value])
    }
  }

  function sendMediaXhr(
    xhr: XMLHttpRequest,
    request: XhrRequestMeta,
    candidates: string[],
    args: unknown[],
  ): void {
    let index = 0
    let timer: ReturnType<typeof setTimeout> | undefined
    let reopening = false
    const responseType = xhr.responseType
    const pageUrl = page.location.href
    let attemptStartedAt = performance.now()
    onMenuRefresh()

    function reopen(): void {
      reopening = true
      try {
        nativeOpen.call(xhr, 'GET', candidates[index], true)
        xhr.responseType = responseType
        for (const header of request.headers) nativeSetHeader.apply(xhr, header)
      } finally {
        reopening = false
      }
    }

    function switchToNext(reason: string, details: Record<string, unknown> = {}): boolean {
      if (index >= candidates.length - 1) return false
      clearTimeout(timer)
      const failedHref = candidates[index]
      penalizeHost(failedHref)
      logRoute(1, '当前线路请求失败', 'XHR', failedHref, { reason, ...details })
      index++
      attemptStartedAt = performance.now()
      try {
        reopen()
        logRoute(1, '尝试下一条线路', 'XHR', candidates[index], { attempt: index + 1 })
        resetTimer()
        Reflect.apply(nativeSend, xhr, args)
        return true
      } catch {
        logRoute(1, '备用线路启动失败', 'XHR', candidates[index])
        stop()
        xhr.abort()
        return false
      }
    }

    function resetTimer(): void {
      clearTimeout(timer)
      if (index < candidates.length - 1) {
        timer = setTimeout(() => {
          if (xhr.readyState === page.XMLHttpRequest.DONE) return
          switchToNext('分片请求无进展')
        }, stallMs)
      }
    }

    function onProgress(event: Event): void {
      if (reopening) {
        event.stopImmediatePropagation()
        return
      }
      const loaded = (event as ProgressEvent).loaded
      if (
        index < candidates.length - 1 &&
        typeof loaded === 'number' &&
        isSlowTransfer(loaded, performance.now() - attemptStartedAt)
      ) {
        event.stopImmediatePropagation()
        switchToNext('分片下载过慢')
        return
      }
      resetTimer()
    }

    function onReadyState(event: Event): void {
      if (reopening) {
        event.stopImmediatePropagation()
        return
      }
      if (xhr.readyState === page.XMLHttpRequest.HEADERS_RECEIVED) {
        resetTimer()
      } else if (xhr.readyState === page.XMLHttpRequest.DONE) {
        clearTimeout(timer)
        if (xhr.status >= 400 && index < candidates.length - 1) {
          event.stopImmediatePropagation()
          switchToNext('HTTP 响应错误', { status: xhr.status })
        }
      }
    }

    function onFailure(event: Event): void {
      if (reopening) {
        event.stopImmediatePropagation()
        return
      }
      const reason = event.type === 'timeout' ? 'XHR 请求超时' : '网络错误'
      if (index < candidates.length - 1) {
        event.stopImmediatePropagation()
        switchToNext(reason)
        return
      }
      penalizeHost(candidates[index])
      logRoute(1, '无更多候选线路', 'XHR', candidates[index], { reason })
    }

    function onAbort(event: Event): void {
      if (reopening) event.stopImmediatePropagation()
    }

    function onLoad(event: Event): void {
      if (reopening) {
        event.stopImmediatePropagation()
        return
      }
      const href = candidates[index]
      if (xhr.status >= 400 && index < candidates.length - 1) {
        event.stopImmediatePropagation()
        switchToNext('HTTP 响应错误', { status: xhr.status })
        return
      }
      recordCdn(xhr.responseURL || href, 'XHR', xhr.status, href !== request.media?.href, pageUrl, onMenuRefresh)
      if (xhr.status >= 200 && xhr.status < 300) {
        const bytes =
          xhr.response instanceof ArrayBuffer
            ? xhr.response.byteLength
            : xhr.response instanceof Blob
              ? xhr.response.size
              : 0
        if (bytes >= 1e4) recordThroughput(candidates[0], bytes, performance.now() - attemptStartedAt, pageUrl)
      }
      if (xhr.status >= 400) {
        penalizeHost(href)
        logRoute(1, '无更多候选线路', 'XHR', href, { status: xhr.status })
      } else if (xhr.status >= 200 && xhr.status < 300 && href !== request.media?.href) {
        logRoute(1, '备用线路已完成分片', 'XHR', href, { status: xhr.status })
      }
    }

    function onLoadEnd(event: Event): void {
      if (reopening) {
        event.stopImmediatePropagation()
        return
      }
      stop()
    }

    function stop(): void {
      clearTimeout(timer)
      xhr.removeEventListener('readystatechange', onReadyState, true)
      xhr.removeEventListener('progress', onProgress, true)
      xhr.removeEventListener('error', onFailure, true)
      xhr.removeEventListener('timeout', onFailure, true)
      xhr.removeEventListener('abort', onAbort, true)
      xhr.removeEventListener('load', onLoad, true)
      xhr.removeEventListener('loadend', onLoadEnd, true)
      request.stop = undefined
    }

    request.stop = stop
    xhr.addEventListener('readystatechange', onReadyState, true)
    xhr.addEventListener('progress', onProgress, true)
    xhr.addEventListener('error', onFailure, true)
    xhr.addEventListener('timeout', onFailure, true)
    xhr.addEventListener('abort', onAbort, true)
    xhr.addEventListener('load', onLoad, true)
    xhr.addEventListener('loadend', onLoadEnd, true)
    try {
      if (candidates[0] !== request.media?.href) {
        reopen()
        logRoute(1, '跳过近期卡顿线路', 'XHR', candidates[0])
      } else {
        logRoute(2, '发起分片请求', 'XHR', candidates[0])
      }
      resetTimer()
      Reflect.apply(nativeSend, xhr, args)
    } catch (error) {
      stop()
      throw error
    }
  }

  xhrPrototype.send = function send(this: XMLHttpRequest, body?: Document | XMLHttpRequestBodyInit | null): void {
    const request = playRequests.get(this)
    const candidates = mediaCandidates(request?.media ?? null)
    if (
      request &&
      candidates &&
      !request.stop &&
      !this.withCredentials &&
      this.readyState === page.XMLHttpRequest.OPENED &&
      !request.headers.some(([name]) => name.toLowerCase() === 'authorization') &&
      (this.responseType === 'arraybuffer' || this.responseType === 'blob')
    ) {
      sendMediaXhr(this, request, candidates, body === undefined ? [] : [body])
      return
    }
    Reflect.apply(nativeSend, this, body === undefined ? [] : [body])
  }

  function readXhr(xhr: XMLHttpRequest, field: 'response' | 'responseText', value: unknown): unknown {
    const request = playRequests.get(xhr)
    if (
      !request?.isPlayUrl ||
      xhr.readyState !== page.XMLHttpRequest.DONE ||
      xhr.status < 200 ||
      xhr.status >= 300 ||
      (xhr.responseURL && !isPlayUrl(xhr.responseURL))
    ) {
      return value
    }

    const type = xhr.responseType
    if (field === 'response' && type === 'json') {
      if (request.json !== value) {
        request.json = value
        try {
          rewritePlayInfo(value)
        } catch {
          // JSON 对象不可写时保留原生结果。
        }
      }
      return value
    }
    if ((type === '' || type === 'text') && typeof value === 'string' && value) {
      if (request.originalText !== value) {
        request.originalText = value
        request.rewrittenText = value
        try {
          request.rewrittenText = rewriteText(value)
        } catch {
          // 非 JSON 响应原样返回。
        }
      }
      return request.rewrittenText
    }
    return value
  }

  for (const field of ['response', 'responseText'] as const) {
    const descriptor = Object.getOwnPropertyDescriptor(xhrPrototype, field)
    if (!descriptor?.get) continue
    Object.defineProperty(xhrPrototype, field, {
      ...descriptor,
      get(this: XMLHttpRequest) {
        return readXhr(this, field, descriptor.get!.call(this))
      },
    })
  }
}
