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
  const xhrCalls: string[] = []
  const fetchCalls: Array<{ url: string; range: string | null }> = []
  const intervals: Array<ReturnType<typeof setInterval>> = []
  let stallPrimaryXhr = true
  let failPrimaryFetch = true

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
    _aborted = false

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
      this._aborted = false
      this._readyState = 1
      this._method = method
      this._url = url
    }
    setRequestHeader(k: string, v: string) {
      this._headers[k] = v
    }
    send() {
      const targetUrl = this._url
      xhrCalls.push(targetUrl)
      if (targetUrl === primaryUrl && stallPrimaryXhr) {
        // 模拟主线路卡死无响应，等待 watchdog 触发切换下一条线路。
        return
      }
      queueMicrotask(() => {
        if (this._aborted || this._url !== targetUrl) return
        this._status = 206
        this._statusText = 'Partial Content'
        this._responseURL = targetUrl
        this._response = fullData.buffer.slice(0)
        this._readyState = 2
        this.dispatchEvent(new Event('readystatechange'))
        this._readyState = 3
        this.dispatchEvent(new Event('readystatechange'))
        this.dispatchEvent(new MockProgressEvent('progress', { lengthComputable: true, loaded: totalSize, total: totalSize }))
        this._readyState = 4
        this.dispatchEvent(new Event('readystatechange'))
        this.dispatchEvent(new MockProgressEvent('load', { lengthComputable: true, loaded: totalSize, total: totalSize }))
        this.dispatchEvent(new MockProgressEvent('loadend', { lengthComputable: true, loaded: totalSize, total: totalSize }))
      })
    }
    abort() {
      this._aborted = true
    }
    getResponseHeader() {
      return null
    }
    getAllResponseHeaders() {
      return ''
    }
  }

  const origDispatch = EventTarget.prototype.dispatchEvent
  MockXHR.prototype.dispatchEvent = function (ev: Event) {
    const allowed = origDispatch.call(this, ev)
    if (!ev.cancelBubble) {
      const handler = (this as unknown as Record<string, unknown>)['on' + ev.type]
      if (typeof handler === 'function') handler.call(this, ev)
    }
    return allowed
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
    // 加速 stallMs 定时器以便测试快速验证卡顿切换路径。
    setTimeout: (fn: (...args: unknown[]) => void, ms?: number, ...args: unknown[]) =>
      setTimeout(fn, typeof ms === 'number' && ms >= 1000 ? 25 : ms, ...args),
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
      if (url === primaryUrl && failPrimaryFetch) {
        failPrimaryFetch = false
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

  return {
    sandbox,
    dashMock,
    fullData,
    totalSize,
    primaryUrl,
    backupUrl,
    xhrCalls,
    fetchCalls,
    gmStorage,
    setStallPrimaryXhr: (v: boolean) => {
      stallPrimaryXhr = v
    },
    cleanup: () => {
      for (const id of intervals) clearInterval(id)
    },
  }
}

describe('bilibili-optimize.user.js bundle', () => {
  it('reorders CDN priority, switches to next candidate on stall/error, penalizes stalled host, and uncaps throughput', async () => {
    const env = createMockEnv()
    const { sandbox, dashMock, fullData, totalSize, primaryUrl, backupUrl, xhrCalls, fetchCalls, gmStorage } = env

    try {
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

      // 1. XHR 主线路卡顿 -> 自动切换备用线路并完成单连接下载
      const XHR = sandbox.XMLHttpRequest as typeof XMLHttpRequest
      const xhr1 = new XHR()
      xhr1.open('GET', primaryUrl, true)
      xhr1.responseType = 'arraybuffer'
      xhr1.setRequestHeader('Range', `bytes=0-${totalSize - 1}`)

      await new Promise<void>((resolve, reject) => {
        xhr1.onloadend = () => resolve()
        xhr1.onerror = () => reject(new Error('XHR error'))
        xhr1.send()
      })

      expect(xhr1.status).toBe(206)
      expect(xhr1.responseURL).toBe(backupUrl)
      expect(new Uint8Array(xhr1.response as ArrayBuffer)).toEqual(fullData)
      expect(xhrCalls).toEqual([primaryUrl, backupUrl])

      // 2. 后续 XHR 直接跳过刚卡顿的主线路，优先走健康的备用线路
      xhrCalls.length = 0
      const xhr2 = new XHR()
      xhr2.open('GET', primaryUrl, true)
      xhr2.responseType = 'arraybuffer'
      xhr2.setRequestHeader('Range', `bytes=0-${totalSize - 1}`)
      await new Promise<void>((resolve, reject) => {
        xhr2.onloadend = () => resolve()
        xhr2.onerror = () => reject(new Error('XHR error'))
        xhr2.send()
      })
      expect(xhrCalls).toEqual([backupUrl])

      // 3. Uncapped throughput (> 30000 Kbps)
      expect(dashMock.getAverageThroughput('video')).toBeGreaterThan(30000)

      // 4. Fetch 单连接请求（无并发切分），命中健康线路仅发 1 次请求
      fetchCalls.length = 0
      const fetchFn = sandbox.fetch as typeof fetch
      const resp = await fetchFn(primaryUrl, { headers: { Range: `bytes=0-${totalSize - 1}` } })
      expect(resp.status).toBe(206)
      expect(resp.url).toBe(backupUrl)
      expect(new Uint8Array(await resp.arrayBuffer())).toEqual(fullData)
      expect(fetchCalls).toHaveLength(1)

      // 5. GM_setValue persistence via biliCdnDebug
      ;(sandbox.biliCdnDebug as (m: string) => string)('verbose')
      expect(gmStorage.get('bili-cdn-blacklist:debug')).toBe('verbose')
    } finally {
      env.cleanup()
    }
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
