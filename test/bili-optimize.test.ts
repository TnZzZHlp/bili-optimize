import fs from 'node:fs'
import path from 'node:path'
import vm from 'node:vm'
import { describe, expect, it } from 'vitest'

const bundlePath = path.resolve(import.meta.dirname, '../dist/bilibili-optimize.user.js')

function createMockEnv() {
  const totalSize = 2 * 1024 * 1024
  const fullData = new Uint8Array(totalSize)
  for (let i = 0; i < totalSize; i++) fullData[i] = (i * 31 + 7) & 0xff

  const primaryUrl = 'https://cn-sh-bcache-01.bilivideo.com/upgcxcode/video.m4s?os=bcache'
  const backupUrl = 'https://upos-sz-mirrorcos.bilivideo.com/upgcxcode/video.m4s?os=upos'
  const fetchCalls: Array<{ url: string; range: string | null }> = []
  let failChunkOnce = true

  class MockXHR extends EventTarget {
    static UNSENT = 0
    static OPENED = 1
    static HEADERS_RECEIVED = 2
    static LOADING = 3
    static DONE = 4

    _readyState = 0
    _status = 0
    _statusText = ''
    _responseURL = ''
    _response: unknown = null
    _responseText = ''
    responseType = ''
    withCredentials = false
    timeout = 0
    _headers: Record<string, string> = {}
    _method = ''
    _url = ''

    get readyState() {
      return this._readyState
    }
    get status() {
      return this._status
    }
    get statusText() {
      return this._statusText
    }
    get responseURL() {
      return this._responseURL
    }
    get response() {
      return this._response
    }
    get responseText() {
      return this._responseText
    }
    open(method: string, url: string) {
      this._readyState = 1
      this._method = method
      this._url = url
    }
    setRequestHeader(k: string, v: string) {
      this._headers[k] = v
    }
    send() {}
    abort() {}
    getResponseHeader() {
      return null
    }
    getAllResponseHeaders() {
      return ''
    }
  }

  const origDispatch = EventTarget.prototype.dispatchEvent
  MockXHR.prototype.dispatchEvent = function (ev: Event) {
    const handler = (this as unknown as Record<string, unknown>)['on' + ev.type]
    if (typeof handler === 'function') handler.call(this, ev)
    return origDispatch.call(this, ev)
  }

  class MockProgressEvent extends Event {
    lengthComputable: boolean
    loaded: number
    total: number
    constructor(type: string, init: ProgressEventInit = {}) {
      super(type)
      this.lengthComputable = Boolean(init.lengthComputable)
      this.loaded = init.loaded ?? 0
      this.total = init.total ?? 0
    }
  }

  const dashMock = {
    isDynamic: () => false,
    getStableBufferTime: () => 30,
    getBufferTimeAtTopQuality: () => 30,
    getBufferTimeAtTopQualityLongForm: () => 30,
    getAverageThroughput: (_type: string) => 30000,
  }
  const coreMock = {
    video: { seeking: false, readyState: 4 },
    getCorePlayer: () => dashMock,
    setStableBufferTime: () => {},
  }
  const apiMock = { __core: () => coreMock }

  const storage = new Map<string, string>()
  const gmStorage = new Map<string, unknown>()
  const sandbox: Record<string, unknown> = {
    GM_getValue: (k: string) => gmStorage.get(k),
    GM_setValue: (k: string, v: unknown) => gmStorage.set(k, v),
    console,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    performance,
    URL,
    Request,
    Response,
    Headers,
    AbortController,
    AbortSignal,
    Blob,
    Uint8Array,
    ArrayBuffer,
    DOMException,
    Event,
    ProgressEvent: MockProgressEvent,
    XMLHttpRequest: MockXHR,
    localStorage: {
      getItem: (k: string) => (storage.has(k) ? storage.get(k)! : null),
      setItem: (k: string, v: string) => storage.set(k, String(v)),
    },
    location: { href: 'https://www.bilibili.com/video/BV1test' },
    player: apiMock,
    nano: {
      valueOf: () => [
        {
          api: apiMock,
          kernelStore: {
            dashKernel: coreMock,
            state: { mseQuotaExceeded: 0 },
            kernelAtom: { getDynamicBuffer: () => [30], setBufferPolicy: () => {} },
          },
        },
      ],
    },
    fetch: async (input: RequestInfo | URL, init: RequestInit = {}) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
      const headers = new Headers(init.headers ?? (input instanceof Request ? input.headers : undefined))
      const rangeStr = headers.get('range')
      fetchCalls.push({ url, range: rangeStr })
      const m = /^bytes=(\d+)-(\d+)$/.exec(rangeStr ?? '')
      if (!m) return new Response(null, { status: 400 })
      const start = Number(m[1])
      const end = Number(m[2])
      if (url === primaryUrl && start > 0 && failChunkOnce) {
        failChunkOnce = false
        return new Response(null, { status: 503, statusText: 'Service Unavailable' })
      }
      const slice = fullData.subarray(start, end + 1)
      const stream = new ReadableStream({
        start(controller) {
          if (init.signal?.aborted) {
            controller.error(new DOMException('Aborted', 'AbortError'))
            return
          }
          controller.enqueue(new Uint8Array(slice))
          controller.close()
        },
      })
      const resp = new Response(stream, {
        status: 206,
        statusText: 'Partial Content',
        headers: {
          'content-range': `bytes ${start}-${end}/${totalSize}`,
          'content-length': String(slice.byteLength),
        },
      })
      Object.defineProperty(resp, 'url', { value: url })
      return resp
    },
  }
  sandbox.window = sandbox
  sandbox.unsafeWindow = sandbox

  const code = fs.readFileSync(bundlePath, 'utf8')
  vm.runInNewContext(code, sandbox)

  return { sandbox, dashMock, fullData, totalSize, primaryUrl, backupUrl, fetchCalls, gmStorage }
}

describe('bilibili-optimize.user.js bundle', () => {
  it('reorders CDN priority, downloads parallel XHR/Fetch ranges with fallback, and uncaps throughput', async () => {
    const { sandbox, dashMock, fullData, totalSize, primaryUrl, backupUrl, fetchCalls, gmStorage } = createMockEnv()

    sandbox.__playinfo__ = {
      code: 0,
      data: {
        dash: {
          video: [{ baseUrl: backupUrl, backupUrl: [primaryUrl] }],
          audio: [],
        },
      },
    }
    const playInfo = sandbox.__playinfo__ as { data: { dash: { video: Array<{ baseUrl: string }> } } }
    expect(playInfo.data.dash.video[0].baseUrl).toBe(primaryUrl)

    // XHR parallel Range + per-chunk CDN fallback
    const XHR = sandbox.XMLHttpRequest as typeof XMLHttpRequest
    const xhr = new XHR()
    xhr.open('GET', primaryUrl, true)
    xhr.responseType = 'arraybuffer'
    xhr.setRequestHeader('Range', `bytes=0-${totalSize - 1}`)

    const events: string[] = []
    let maxLoaded = 0
    await new Promise<void>((resolve, reject) => {
      xhr.onreadystatechange = () => events.push('rs:' + xhr.readyState)
      xhr.onprogress = e => {
        maxLoaded = Math.max(maxLoaded, e.loaded)
      }
      xhr.onload = () => events.push('load')
      xhr.onloadend = () => {
        events.push('loadend')
        resolve()
      }
      xhr.onerror = () => reject(new Error('XHR error'))
      xhr.send()
    })

    expect(xhr.status).toBe(206)
    expect(xhr.readyState).toBe(4)
    expect(events).toEqual(['rs:2', 'rs:3', 'rs:4', 'load', 'loadend'])
    expect(new Uint8Array(xhr.response as ArrayBuffer)).toEqual(fullData)
    expect(xhr.getResponseHeader('content-range')).toBe(`bytes 0-${totalSize - 1}/${totalSize}`)
    expect(maxLoaded).toBe(totalSize)
    expect(fetchCalls).toHaveLength(9)
    expect(fetchCalls.some(c => c.url === backupUrl)).toBe(true)

    // Uncapped throughput (> 30000 Kbps)
    expect(dashMock.getAverageThroughput('video')).toBeGreaterThan(30000)

    // Fetch parallel Range (2MB / 256KB = 8 parallel chunks)
    fetchCalls.length = 0
    const fetchFn = sandbox.fetch as typeof fetch
    const resp = await fetchFn(primaryUrl, { headers: { Range: `bytes=0-${totalSize - 1}` } })
    expect(resp.status).toBe(206)
    expect(new Uint8Array(await resp.arrayBuffer())).toEqual(fullData)
    expect(fetchCalls).toHaveLength(8)

    // GM_setValue persistence via biliCdnDebug
    ;(sandbox.biliCdnDebug as (m: string) => string)('verbose')
    expect(gmStorage.get('bili-cdn-blacklist:debug')).toBe('verbose')
  })

  it('applies forward buffer despite stale mseQuotaExceeded and adapts safely on live quotaExceeded', () => {
    let stableBuffer = 30
    let bufferToKeep = 20
    const quotaListeners: Array<(payload?: { criticalBufferLevel?: number; mediaType?: string }) => void> = []
    const menuCallbacks = new Map<string, () => void>()
    const alerts: string[] = []
    let nextPrompt: string | null = null
    const intervals: Array<ReturnType<typeof setInterval>> = []

    const dashMock = {
      isDynamic: () => false,
      getStableBufferTime: () => stableBuffer,
      getBufferTimeAtTopQuality: () => stableBuffer,
      getBufferTimeAtTopQualityLongForm: () => stableBuffer,
      getAverageThroughput: (_type: string) => 30000,
      setBufferToKeep: (s: number) => {
        bufferToKeep = s
      },
      on: (event: string, listener: (payload?: { criticalBufferLevel?: number; mediaType?: string }) => void) => {
        if (event === 'quotaExceeded') quotaListeners.push(listener)
      },
    }
    const coreMock = {
      video: { seeking: false, readyState: 4 },
      getCorePlayer: () => dashMock,
      setStableBufferTime: (s: number) => {
        stableBuffer = s
      },
    }
    const apiMock = { __core: () => coreMock }
    const kernelState = { mseQuotaExceeded: 1 }
    const kernelAtom = {
      getDynamicBuffer: () => (kernelState.mseQuotaExceeded ? [20, 5, 25, 20, 30, 10] : [20, 5, 40, 20, 70, 20]),
      setBufferPolicy() {
        if (kernelState.mseQuotaExceeded) {
          coreMock.setStableBufferTime(30)
          dashMock.setBufferToKeep(10)
        }
      },
    }

    const gmStorage = new Map<string, unknown>([['bili-cdn-priority:forward-buffer-minutes', '5']])
    const storage = new Map<string, string>()
    const sandbox: Record<string, unknown> = {
      GM_getValue: (k: string) => gmStorage.get(k),
      GM_setValue: (k: string, v: unknown) => gmStorage.set(k, v),
      GM_registerMenuCommand: (_caption: string, cb: () => void, opts?: { id?: string }) => {
        if (opts?.id) menuCallbacks.set(opts.id, cb)
        return opts?.id ?? _caption
      },
      GM_unregisterMenuCommand: () => {},
      console,
      setTimeout,
      clearTimeout,
      setInterval: (fn: () => void, ms: number) => {
        const id = setInterval(fn, ms)
        intervals.push(id)
        return id
      },
      clearInterval,
      performance,
      URL,
      Request,
      Response,
      Headers,
      AbortController,
      AbortSignal,
      Blob,
      Uint8Array,
      ArrayBuffer,
      DOMException,
      Event,
      XMLHttpRequest: class {},
      localStorage: {
        getItem: (k: string) => (storage.has(k) ? storage.get(k)! : null),
        setItem: (k: string, v: string) => storage.set(k, String(v)),
      },
      location: { href: 'https://www.bilibili.com/video/BV1quota' },
      prompt: () => nextPrompt,
      alert: (msg: string) => alerts.push(msg),
      player: apiMock,
      nano: {
        valueOf: () => [
          {
            api: apiMock,
            kernelStore: {
              dashKernel: coreMock,
              state: kernelState,
              kernelAtom,
            },
          },
        ],
      },
      fetch: async () => new Response(null, { status: 404 }),
    }
    sandbox.window = sandbox
    sandbox.unsafeWindow = sandbox

    try {
      const code = fs.readFileSync(bundlePath, 'utf8')
      vm.runInNewContext(code, sandbox)

      // 1. Stale mseQuotaExceeded=1 should not block applying 5 min (300s) target
      expect(stableBuffer).toBe(300)
      expect(bufferToKeep).toBe(5)

      // 2. Bilibili MEDIA_PROGRESS calling setBufferPolicy() must not clobber back to 30s
      kernelAtom.setBufferPolicy()
      expect(stableBuffer).toBe(300)

      // 3. Live quotaExceeded on current dash: Bilibili drops to 30s, script adapts to floor(120 * 0.85) = 102s
      kernelState.mseQuotaExceeded += 1
      coreMock.setStableBufferTime(30)
      for (const listener of quotaListeners) listener({ criticalBufferLevel: 120, mediaType: 'video' })
      expect(stableBuffer).toBe(102)
      menuCallbacks.get('bili-cdn-status')?.()
      expect(alerts.at(-1)).toContain('状态：受浏览器配额限制，已自适应为 102 秒')

      // 4. Setting buffer target to 0 restores native policy (30s / bufferToKeep=10)
      nextPrompt = '0'
      menuCallbacks.get('bili-cdn-buffer')?.()
      expect(stableBuffer).toBe(30)
      expect(bufferToKeep).toBe(10)
    } finally {
      for (const id of intervals) clearInterval(id)
    }
  })
})
