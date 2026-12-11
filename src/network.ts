import {
  httpUrl,
  isPlayUrl,
  logRoute,
  mediaCandidates,
  recordCdn,
  rewritePlayInfo,
  rewriteText,
} from './cdn'
import { maxBufferedRange, page, stallMs } from './config'
import {
  combineAbortSignals,
  downloadParallelRange,
  parseClosedRange,
  shouldSplitRange,
  type ByteRange,
} from './parallel'
import { recordThroughput } from './throughput'

interface XhrRequestMeta {
  isPlayUrl: boolean
  media: URL | null
  headers: Array<[string, string]>
  stop?: () => void
  abortParallel?: () => void
  json?: unknown
  originalText?: string
  rewrittenText?: string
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

function formatRawHeaders(headers: Headers): string {
  const lines: string[] = []
  headers.forEach((value, key) => {
    lines.push(`${key}: ${value}`)
  })
  return lines.join('\r\n') + (lines.length ? '\r\n' : '')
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
    const startedAt = performance.now()
    onMenuRefresh()

    const range = parseClosedRange(request.headers.get('range'))
    if (shouldSplitRange(range)) {
      try {
        const result = await downloadParallelRange({
          nativeFetch,
          candidates,
          range,
          baseHeaders: request.headers,
          credentials: request.credentials,
          signal: request.signal,
          transport: 'Fetch',
          pageUrl,
          onCdnUpdated: onMenuRefresh,
        })
        recordThroughput(candidates[0], range.length, performance.now() - startedAt, pageUrl)
        return copyResponse(result.response, result.buffer, result.headers)
      } catch (error) {
        if (request.signal.aborted) throw error
        const message = error instanceof Error ? error.message : String(error)
        logRoute(1, '并发分片失败，回退单连接', 'Fetch', candidates[0], { reason: message })
      }
    }

    for (let index = 0; index < candidates.length; index++) {
      const href = candidates[index]
      const attempt = href === request.url ? request : new page.Request(href, request)
      if (request.signal.aborted) return Reflect.apply(nativeFetch, receiver, [attempt])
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
            recordThroughput(candidates[0], contentLen, performance.now() - startedAt, pageUrl)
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
      let timer: ReturnType<typeof setTimeout> | undefined
      function resetTimer(): void {
        clearTimeout(timer)
        timer = setTimeout(() => watchdog.abort(), stallMs)
      }
      const { signal, cleanup } = combineAbortSignals(request.signal, watchdog.signal)
      try {
        resetTimer()
        const response = await Reflect.apply(nativeFetch, receiver, [attempt, { signal }])
        if (!response.ok && response.type !== 'opaque') {
          if (response.body) void response.body.cancel().catch(() => {})
          logRoute(1, '当前线路返回错误', 'Fetch', href, { status: response.status })
          continue
        }
        if (!response.body || !isSmallRange(response)) {
          recordCdn(response.url || href, 'Fetch', response.status, usingBackup, pageUrl, onMenuRefresh)
          if (usingBackup) logRoute(1, '备用线路已响应', 'Fetch', href, { status: response.status })
          return response
        }

        // 小范围 Range 请求读完才交给播放器，任意两次进度之间卡住都能重试。
        const reader = response.body.getReader()
        const chunks: Uint8Array[] = []
        let totalBytes = 0
        resetTimer()
        while (true) {
          const { value, done } = await reader.read()
          if (done) break
          chunks.push(value)
          totalBytes += value.byteLength
          resetTimer()
        }
        const result = copyResponse(response, new Blob(chunks as BlobPart[]))
        recordThroughput(candidates[0], totalBytes, performance.now() - startedAt, pageUrl)
        recordCdn(response.url || href, 'Fetch', response.status, usingBackup, pageUrl, onMenuRefresh)
        if (usingBackup) logRoute(1, '备用线路已完成分片', 'Fetch', href, { status: response.status })
        return result
      } catch (error) {
        if (request.signal.aborted) throw error
        logRoute(1, '当前线路请求失败', 'Fetch', href, {
          reason: watchdog.signal.aborted ? '分片请求无进展' : '网络或分片读取错误',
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
    if (candidates && (candidates.length === 1 || typeof AbortSignal.any === 'function')) {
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
  const nativeAbort = xhrPrototype.abort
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

  xhrPrototype.abort = function abort(this: XMLHttpRequest): void {
    const request = playRequests.get(this)
    if (request?.abortParallel) {
      request.abortParallel()
      return
    }
    Reflect.apply(nativeAbort, this, [])
  }

  function sendParallelMediaXhr(
    xhr: XMLHttpRequest,
    request: XhrRequestMeta,
    candidates: string[],
    range: ByteRange,
  ): void {
    const pageUrl = page.location.href
    const responseType = xhr.responseType
    const startedAt = performance.now()
    const controller = new AbortController()
    let finished = false
    const syntheticState = {
      readyState: page.XMLHttpRequest.OPENED as number,
      status: 0,
      statusText: '',
      responseURL: candidates[0],
      response: null as ArrayBuffer | Blob | null,
      headers: new page.Headers(),
      rawHeaders: '',
    }

    Object.defineProperties(xhr, {
      readyState: { configurable: true, get: () => syntheticState.readyState },
      status: { configurable: true, get: () => syntheticState.status },
      statusText: { configurable: true, get: () => syntheticState.statusText },
      responseURL: { configurable: true, get: () => syntheticState.responseURL },
      response: { configurable: true, get: () => syntheticState.response },
      getResponseHeader: {
        configurable: true,
        value: (name: string) => syntheticState.headers.get(name),
      },
      getAllResponseHeaders: {
        configurable: true,
        value: () => syntheticState.rawHeaders,
      },
    })

    // 动态兼容播放器运行期通过 xhr.timeout 延长超时（ProgressTimeout）。
    let timeoutChecker: ReturnType<typeof setTimeout> | undefined
    let timedOut = false
    function checkTimeout(): void {
      if (finished) return
      const currentTimeout = xhr.timeout
      if (currentTimeout > 0) {
        const elapsed = performance.now() - startedAt
        if (elapsed >= currentTimeout) {
          timedOut = true
          controller.abort()
          finishWith('timeout', 0)
          return
        }
        timeoutChecker = setTimeout(checkTimeout, Math.min(500, currentTimeout - elapsed + 10))
      } else {
        timeoutChecker = setTimeout(checkTimeout, 500)
      }
    }
    if (xhr.timeout > 0) timeoutChecker = setTimeout(checkTimeout, Math.min(500, xhr.timeout))

    function cleanup(): void {
      clearTimeout(timeoutChecker)
      request.stop = undefined
      request.abortParallel = undefined
    }

    function finishWith(eventName: 'load' | 'error' | 'abort' | 'timeout', loadedBytes: number): void {
      if (finished) return
      finished = true
      cleanup()
      if (eventName !== 'load') {
        syntheticState.status = 0
        syntheticState.statusText = ''
        syntheticState.response = null
      }
      syntheticState.readyState = page.XMLHttpRequest.DONE
      xhr.dispatchEvent(new page.Event('readystatechange'))
      xhr.dispatchEvent(
        new page.ProgressEvent(eventName, {
          lengthComputable: eventName === 'load',
          loaded: loadedBytes,
          total: eventName === 'load' ? range.length : 0,
        }),
      )
      xhr.dispatchEvent(
        new page.ProgressEvent('loadend', {
          lengthComputable: eventName === 'load',
          loaded: loadedBytes,
          total: eventName === 'load' ? range.length : 0,
        }),
      )
    }

    request.abortParallel = () => {
      if (finished) return
      controller.abort()
      finishWith('abort', 0)
    }
    request.stop = () => {
      if (!finished) {
        finished = true
        controller.abort()
        cleanup()
      }
    }

    const baseHeaders = new page.Headers()
    for (const [name, value] of request.headers) baseHeaders.append(name, value)
    onMenuRefresh()

    let headersDispatched = false
    let loadingDispatched = false

    downloadParallelRange({
      nativeFetch,
      candidates,
      range,
      baseHeaders,
      credentials: 'omit',
      signal: controller.signal,
      transport: 'XHR',
      pageUrl,
      onCdnUpdated: onMenuRefresh,
      onHeaders(response, mergedHeaders, url) {
        if (finished || headersDispatched) return
        headersDispatched = true
        syntheticState.status = response.status
        syntheticState.statusText = response.statusText || 'Partial Content'
        syntheticState.responseURL = url
        syntheticState.headers = mergedHeaders
        syntheticState.rawHeaders = formatRawHeaders(mergedHeaders)
        syntheticState.readyState = page.XMLHttpRequest.HEADERS_RECEIVED
        xhr.dispatchEvent(new page.Event('readystatechange'))
      },
      onProgress(loaded, total) {
        if (finished) return
        if (!loadingDispatched) {
          loadingDispatched = true
          syntheticState.readyState = page.XMLHttpRequest.LOADING
          xhr.dispatchEvent(new page.Event('readystatechange'))
        }
        xhr.dispatchEvent(
          new page.ProgressEvent('progress', {
            lengthComputable: true,
            loaded,
            total,
          }),
        )
      },
    })
      .then(result => {
        if (finished) return
        recordThroughput(candidates[0], range.length, performance.now() - startedAt, pageUrl)
        syntheticState.status = result.response.status
        syntheticState.statusText = result.response.statusText || 'Partial Content'
        syntheticState.responseURL = result.url
        syntheticState.headers = result.headers
        syntheticState.rawHeaders = formatRawHeaders(result.headers)
        syntheticState.response = responseType === 'blob' ? new Blob([result.buffer]) : result.buffer
        finishWith('load', range.length)
      })
      .catch(() => {
        if (finished || timedOut) return
        finishWith('error', 0)
      })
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
    const timeout = xhr.timeout
    const pageUrl = page.location.href
    const startedAt = performance.now()
    onMenuRefresh()

    function resetTimer(): void {
      clearTimeout(timer)
      if (index < candidates.length - 1 && (!timeout || timeout > stallMs)) {
        timer = setTimeout(() => {
          if (xhr.readyState === page.XMLHttpRequest.DONE) return
          logRoute(1, '当前线路请求失败', 'XHR', candidates[index], { reason: '分片请求无进展' })
          index++
          try {
            reopen()
            logRoute(1, '尝试下一条线路', 'XHR', candidates[index], { attempt: index + 1 })
            resetTimer()
            Reflect.apply(nativeSend, xhr, args)
          } catch {
            logRoute(1, '备用线路启动失败', 'XHR', candidates[index])
            stop()
            xhr.abort()
          }
        }, stallMs)
      }
    }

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

    function onReadyState(event: Event): void {
      if (reopening) event.stopImmediatePropagation()
      else if (xhr.readyState === page.XMLHttpRequest.HEADERS_RECEIVED) resetTimer()
      else if (xhr.readyState === page.XMLHttpRequest.DONE) clearTimeout(timer)
    }

    function onFailure(event: Event): void {
      logRoute(1, '当前线路请求失败', 'XHR', candidates[index], {
        reason: event.type === 'timeout' ? 'XHR 请求超时' : '网络错误',
      })
    }

    function onLoad(): void {
      const href = candidates[index]
      recordCdn(xhr.responseURL || href, 'XHR', xhr.status, href !== request.media?.href, pageUrl, onMenuRefresh)
      if (xhr.status >= 200 && xhr.status < 300) {
        const bytes =
          xhr.response instanceof ArrayBuffer
            ? xhr.response.byteLength
            : xhr.response instanceof Blob
              ? xhr.response.size
              : 0
        if (bytes >= 1e4) recordThroughput(candidates[0], bytes, performance.now() - startedAt, pageUrl)
      }
      if (xhr.status >= 400) {
        logRoute(1, '当前线路返回错误', 'XHR', href, { status: xhr.status })
      } else if (xhr.status >= 200 && xhr.status < 300 && href !== request.media?.href) {
        logRoute(1, '备用线路已完成分片', 'XHR', href, { status: xhr.status })
      }
    }

    function stop(): void {
      clearTimeout(timer)
      xhr.removeEventListener('readystatechange', onReadyState, true)
      xhr.removeEventListener('progress', resetTimer, true)
      xhr.removeEventListener('error', onFailure, true)
      xhr.removeEventListener('timeout', onFailure, true)
      xhr.removeEventListener('load', onLoad, true)
      xhr.removeEventListener('loadend', stop, true)
      request.stop = undefined
    }

    request.stop = stop
    xhr.addEventListener('readystatechange', onReadyState, true)
    xhr.addEventListener('progress', resetTimer, true)
    xhr.addEventListener('error', onFailure, true)
    xhr.addEventListener('timeout', onFailure, true)
    xhr.addEventListener('load', onLoad, true)
    xhr.addEventListener('loadend', stop, true)
    try {
      logRoute(2, '发起分片请求', 'XHR', candidates[0])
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
      const rangeHeader = request.headers.find(([name]) => name.toLowerCase() === 'range')?.[1]
      const range = parseClosedRange(rangeHeader)
      if (shouldSplitRange(range)) {
        sendParallelMediaXhr(this, request, candidates, range)
        return
      }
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
