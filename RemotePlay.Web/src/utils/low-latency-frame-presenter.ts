/**
 * 自管呈现：MediaStreamTrack → VideoFrame → canvas，队列硬顶 1 帧。
 *
 * - 优先 Worker + OffscreenCanvas：Worker 内直接按 requestAnimationFrame 绘制，绕开主线程阻塞
 * - 次选 Worker 传帧回主线程 rAF 绘制（Safari 18+ 等不支持 transferControlToOffscreen 的环境）
 * - 最后回退主线程 MediaStreamTrackProcessor + rAF 绘制
 */

export type LowLatencyFramePresenter = {
  stop: () => void
  getPresentFps: () => number | null
  readonly active: boolean
}

type StartOptions = {
  track: MediaStreamTrack
  canvas: HTMLCanvasElement
  maxQueue?: number
}

type TrackProcessorCtor = new (init: { track: MediaStreamTrack }) => {
  readable: ReadableStream<VideoFrame>
}

type WorkerOutMessage =
  | { type: 'pong'; hasProcessor: boolean }
  | { type: 'started'; mode: 'offscreen' | 'transfer' }
  | { type: 'frame'; frame: VideoFrame }
  | { type: 'fps'; fps: number }
  | { type: 'error'; message: string }
  | { type: 'ended' }

function getMainThreadProcessorCtor(): TrackProcessorCtor | null {
  const w = window as Window & { MediaStreamTrackProcessor?: TrackProcessorCtor }
  return typeof w.MediaStreamTrackProcessor === 'function' ? w.MediaStreamTrackProcessor : null
}

/** 可尝试自管呈现（最终以 start 结果的 active 为准） */
export function canUseLowLatencyFramePresenter(): boolean {
  return typeof Worker !== 'undefined' || getMainThreadProcessorCtor() != null
}

/**
 * 为 OffscreenCanvas 创建一个覆盖在宿主 canvas 位置上的独立 <canvas>，
 * 避免对 React 持有的宿主 canvas 调用 transferControlToOffscreen 后重连无法复用。
 */
function mountOverlayCanvas(
  host: HTMLCanvasElement
): { element: HTMLCanvasElement; offscreen: OffscreenCanvas; cleanup: () => void } | null {
  if (typeof host.transferControlToOffscreen !== 'function' || !host.parentElement) {
    return null
  }
  const el = document.createElement('canvas')
  el.className = host.className
  el.style.cssText = host.style.cssText
  el.style.position = 'absolute'
  el.style.inset = '0'
  el.style.pointerEvents = 'none'
  try {
    const offscreen = el.transferControlToOffscreen()
    host.parentElement.insertBefore(el, host.nextSibling)
    const prevVisibility = host.style.visibility
    host.style.visibility = 'hidden'
    return {
      element: el,
      offscreen,
      cleanup: () => {
        host.style.visibility = prevVisibility
        try {
          el.remove()
        } catch {
          // ignore
        }
      },
    }
  } catch (error) {
    try {
      el.remove()
    } catch {
      // ignore
    }
    console.warn('transferControlToOffscreen failed:', error)
    return null
  }
}

function createPresenterState(canvas: HTMLCanvasElement, skipContext = false) {
  const ctx = skipContext ? null : canvas.getContext('2d', { alpha: false })
  let stopped = false
  let active = false
  let frameCount = 0
  let windowStart = performance.now()
  let lastFps: number | null = null
  let lastFrameAt = 0
  let pending: VideoFrame | null = null
  let rafHandle = 0

  const ensureCanvasSize = (frame: VideoFrame) => {
    const w = frame.displayWidth || frame.codedWidth
    const h = frame.displayHeight || frame.codedHeight
    if (w > 0 && h > 0 && (canvas.width !== w || canvas.height !== h)) {
      canvas.width = w
      canvas.height = h
    }
  }

  const paint = () => {
    if (stopped || !ctx || !pending) {
      return
    }
    const frame = pending
    pending = null
    try {
      ensureCanvasSize(frame)
      ctx.drawImage(frame, 0, 0, canvas.width, canvas.height)
      frameCount += 1
      lastFrameAt = performance.now()
      const elapsed = lastFrameAt - windowStart
      if (elapsed >= 1000) {
        lastFps = (frameCount * 1000) / elapsed
        frameCount = 0
        windowStart = lastFrameAt
      }
    } catch (error) {
      console.warn('low-latency present draw failed:', error)
    } finally {
      try {
        frame.close()
      } catch {
        // ignore
      }
    }
  }

  /** 严格按 vsync 上屏，每个刷新周期取最新一帧，避免节拍抖动 */
  const enqueue = (frame: VideoFrame) => {
    if (stopped) {
      try {
        frame.close()
      } catch {
        // ignore
      }
      return
    }
    if (pending) {
      try {
        pending.close()
      } catch {
        // ignore
      }
    }
    pending = frame
    if (!rafHandle) {
      rafHandle = requestAnimationFrame(() => {
        rafHandle = 0
        paint()
      })
    }
  }

  const recordExternalFps = (fps: number) => {
    lastFps = fps
    lastFrameAt = performance.now()
  }

  const baseStop = () => {
    stopped = true
    active = false
    if (rafHandle) {
      cancelAnimationFrame(rafHandle)
      rafHandle = 0
    }
    if (pending) {
      try {
        pending.close()
      } catch {
        // ignore
      }
      pending = null
    }
  }

  return {
    ctx,
    get stopped() {
      return stopped
    },
    setActive: (v: boolean) => {
      active = v
    },
    enqueue,
    recordExternalFps,
    baseStop,
    getPresentFps: () => {
      if (!active) return null
      if (lastFrameAt > 0 && performance.now() - lastFrameAt > 1500) return null
      return lastFps
    },
    get active() {
      return active && !stopped
    },
  }
}

function inactivePresenter(): LowLatencyFramePresenter {
  return {
    stop: () => {},
    getPresentFps: () => null,
    get active() {
      return false
    },
  }
}

function startMainThreadPresenter(options: StartOptions): LowLatencyFramePresenter | null {
  const Processor = getMainThreadProcessorCtor()
  const state = createPresenterState(options.canvas)
  if (!Processor || !state.ctx) {
    return null
  }

  const maxQueue = Math.max(1, options.maxQueue ?? 1)
  let reader: ReadableStreamDefaultReader<VideoFrame> | null = null
  const queue: VideoFrame[] = []

  state.setActive(true)
  const processor = new Processor({ track: options.track })
  reader = processor.readable.getReader()

  const pump = async () => {
    try {
      while (!state.stopped && reader) {
        const result = await reader.read()
        if (result.done || state.stopped) break
        queue.push(result.value)
        while (queue.length > maxQueue) {
          const old = queue.shift()
          try {
            old?.close()
          } catch {
            // ignore
          }
        }
        const latest = queue.pop()
        while (queue.length > 0) {
          const stale = queue.shift()
          try {
            stale?.close()
          } catch {
            // ignore
          }
        }
        if (latest) state.enqueue(latest)
      }
    } catch (error) {
      if (!state.stopped) {
        console.warn('low-latency present (main) pump ended:', error)
      }
    }
  }

  void pump()

  return {
    stop: () => {
      state.baseStop()
      try {
        void reader?.cancel()
      } catch {
        // ignore
      }
      reader = null
      while (queue.length > 0) {
        const f = queue.shift()
        try {
          f?.close()
        } catch {
          // ignore
        }
      }
    },
    getPresentFps: state.getPresentFps,
    get active() {
      return state.active
    },
  }
}

function probeWorkerHasProcessor(worker: Worker, timeoutMs = 800): Promise<boolean> {
  return new Promise((resolve) => {
    const timer = window.setTimeout(() => {
      cleanup()
      resolve(false)
    }, timeoutMs)

    const onMessage = (event: MessageEvent<WorkerOutMessage>) => {
      if (event.data?.type === 'pong') {
        cleanup()
        resolve(!!event.data.hasProcessor)
      }
    }

    const cleanup = () => {
      window.clearTimeout(timer)
      worker.removeEventListener('message', onMessage)
    }

    worker.addEventListener('message', onMessage)
    try {
      worker.postMessage({ type: 'ping' })
    } catch {
      cleanup()
      resolve(false)
    }
  })
}

async function startWorkerPresenter(options: StartOptions): Promise<LowLatencyFramePresenter | null> {
  if (typeof Worker === 'undefined') {
    return null
  }

  let worker: Worker
  try {
    worker = new Worker(new URL('./low-latency-frame-presenter.worker.ts', import.meta.url), {
      type: 'module',
    })
  } catch (error) {
    console.warn('low-latency present worker create failed:', error)
    return null
  }

  const hasProcessor = await probeWorkerHasProcessor(worker)
  if (!hasProcessor) {
    try {
      worker.terminate()
    } catch {
      // ignore
    }
    return null
  }

  const overlay = mountOverlayCanvas(options.canvas)
  const state = createPresenterState(options.canvas, !!overlay)
  if (!overlay && !state.ctx) {
    try {
      worker.terminate()
    } catch {
      // ignore
    }
    return null
  }

  let started = false
  let failed = false
  let mode: 'offscreen' | 'transfer' = 'transfer'

  const requestNext = () => {
    if (state.stopped || failed || mode === 'offscreen') return
    try {
      worker.postMessage({ type: 'ready' })
    } catch {
      // ignore
    }
  }

  const startedPromise = new Promise<boolean>((resolve) => {
    const timer = window.setTimeout(() => resolve(false), 1500)

    worker.onmessage = (event: MessageEvent<WorkerOutMessage>) => {
      const data = event.data
      if (!data || typeof data !== 'object') return

      if (data.type === 'started') {
        mode = data.mode
        started = true
        state.setActive(true)
        window.clearTimeout(timer)
        resolve(true)
        if (mode === 'transfer') {
          requestNext()
        }
        return
      }

      if (data.type === 'fps') {
        state.recordExternalFps(data.fps)
        return
      }

      if (data.type === 'frame') {
        state.enqueue(data.frame)
        requestNext()
        return
      }

      if (data.type === 'error') {
        failed = true
        console.warn('low-latency present worker error:', data.message)
        state.baseStop()
        overlay?.cleanup()
        window.clearTimeout(timer)
        resolve(false)
        try {
          worker.terminate()
        } catch {
          // ignore
        }
        return
      }

      if (data.type === 'ended' && !state.stopped) {
        state.baseStop()
        overlay?.cleanup()
      }
    }

    worker.onerror = (event) => {
      failed = true
      console.warn('low-latency present worker crashed:', event.message)
      state.baseStop()
      overlay?.cleanup()
      window.clearTimeout(timer)
      resolve(false)
    }
  })

  // clone 再 transfer：失败时主线程仍保有原 track，可回退 <video>
  let workerTrack: MediaStreamTrack
  try {
    workerTrack = options.track.clone()
  } catch (error) {
    console.warn('low-latency present track.clone failed:', error)
    overlay?.cleanup()
    try {
      worker.terminate()
    } catch {
      // ignore
    }
    return null
  }

  try {
    if (overlay) {
      worker.postMessage(
        { type: 'start', track: workerTrack, canvas: overlay.offscreen },
        [workerTrack, overlay.offscreen]
      )
    } else {
      worker.postMessage({ type: 'start', track: workerTrack }, [workerTrack])
    }
  } catch (error) {
    console.warn('low-latency present transfer track/canvas failed:', error)
    overlay?.cleanup()
    try {
      workerTrack.stop()
    } catch {
      // ignore
    }
    try {
      worker.terminate()
    } catch {
      // ignore
    }
    return null
  }

  const ok = await startedPromise
  if (!ok) {
    overlay?.cleanup()
    try {
      worker.postMessage({ type: 'stop' })
    } catch {
      // ignore
    }
    try {
      worker.terminate()
    } catch {
      // ignore
    }
    return null
  }

  console.log(`✅ low-latency present: worker (${mode})`)

  return {
    stop: () => {
      state.baseStop()
      overlay?.cleanup()
      try {
        worker.postMessage({ type: 'stop' })
      } catch {
        // ignore
      }
      try {
        worker.terminate()
      } catch {
        // ignore
      }
    },
    getPresentFps: state.getPresentFps,
    get active() {
      return state.active && started && !failed
    },
  }
}

/** 异步启动；Safari 会走 Worker 探测。失败时 active=false，调用方应回退 <video>。 */
export async function startLowLatencyFramePresenter(
  options: StartOptions
): Promise<LowLatencyFramePresenter> {
  try {
    const workerPresenter = await startWorkerPresenter(options)
    if (workerPresenter?.active) {
      return workerPresenter
    }
  } catch (error) {
    console.warn('low-latency present worker path failed:', error)
  }

  const mainPresenter = startMainThreadPresenter(options)
  if (mainPresenter?.active) {
    console.log('✅ low-latency present: main-thread MediaStreamTrackProcessor')
    return mainPresenter
  }

  console.warn('⚠️ low-latency present unavailable')
  return inactivePresenter()
}
