/**
 * 自管呈现：MediaStreamTrack → VideoFrame → canvas，队列硬顶 1 帧。
 *
 * - Safari 18+：MediaStreamTrackProcessor 仅在 Dedicated Worker
 * - Chrome：Worker / 主线程均可；优先 Worker，失败回退主线程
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
  | { type: 'started' }
  | { type: 'frame'; frame: VideoFrame }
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

function createPresenterState(canvas: HTMLCanvasElement) {
  const ctx = canvas.getContext('2d', { alpha: false, desynchronized: true })
  let stopped = false
  let active = false
  let frameCount = 0
  let windowStart = performance.now()
  let lastFps: number | null = null
  let lastFrameAt = 0
  let drawScheduled = false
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
    drawScheduled = false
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

  const schedulePaint = () => {
    if (stopped || drawScheduled) return
    drawScheduled = true
    rafHandle = requestAnimationFrame(paint)
  }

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
    schedulePaint()
  }

  const baseStop = () => {
    stopped = true
    active = false
    cancelAnimationFrame(rafHandle)
    drawScheduled = false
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

  const state = createPresenterState(options.canvas)
  if (!state.ctx) {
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

  let started = false
  let failed = false

  const requestNext = () => {
    if (state.stopped || failed) return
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
        started = true
        state.setActive(true)
        window.clearTimeout(timer)
        resolve(true)
        requestNext()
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
      }
    }

    worker.onerror = (event) => {
      failed = true
      console.warn('low-latency present worker crashed:', event.message)
      state.baseStop()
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
    try {
      worker.terminate()
    } catch {
      // ignore
    }
    return null
  }

  try {
    worker.postMessage({ type: 'start', track: workerTrack }, [workerTrack])
  } catch (error) {
    console.warn('low-latency present transfer track failed:', error)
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

  return {
    stop: () => {
      state.baseStop()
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
      console.log('✅ low-latency present: worker MediaStreamTrackProcessor')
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
