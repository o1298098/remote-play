/**
 * Dedicated Worker 低延迟视频呈现：
 * - 优先 OffscreenCanvas 在 Worker 内按 requestAnimationFrame 合成上屏，彻底避开主线程阻塞与跨线程传帧
 * - 无 OffscreenCanvas 时回退为向主线程传输最新 VideoFrame（latest-only + ready 背压）
 */

type InMessage =
  | { type: 'ping' }
  | { type: 'start'; track: MediaStreamTrack; canvas?: OffscreenCanvas }
  | { type: 'ready' }
  | { type: 'stop' }

type OutMessage =
  | { type: 'pong'; hasProcessor: boolean }
  | { type: 'started'; mode: 'offscreen' | 'transfer' }
  | { type: 'frame'; frame: VideoFrame }
  | { type: 'fps'; fps: number }
  | { type: 'error'; message: string }
  | { type: 'ended' }

type WorkerScope = typeof globalThis & {
  MediaStreamTrackProcessor?: new (init: { track: MediaStreamTrack }) => {
    readable: ReadableStream<VideoFrame>
  }
  requestAnimationFrame?: (cb: (now: number) => void) => number
  cancelAnimationFrame?: (handle: number) => void
  postMessage(message: unknown, transfer?: Transferable[]): void
}

const workerScope = self as unknown as WorkerScope
const Processor = workerScope.MediaStreamTrackProcessor

let stopped = false
let reader: ReadableStreamDefaultReader<VideoFrame> | null = null
let latest: VideoFrame | null = null
let waitingForReady = true

let offscreen: OffscreenCanvas | null = null
let offscreenCtx: OffscreenCanvasRenderingContext2D | null = null
let rafHandle = 0
let frameCount = 0
let windowStart = 0

function post(msg: OutMessage, transfer?: Transferable[]) {
  workerScope.postMessage(msg, transfer ?? [])
}

function closeFrame(frame: VideoFrame | null) {
  if (!frame) return
  try {
    frame.close()
  } catch {
    // ignore
  }
}

function paintOffscreen() {
  if (stopped || !offscreen || !offscreenCtx || !latest) {
    return
  }
  const frame = latest
  latest = null
  try {
    const w = frame.displayWidth || frame.codedWidth
    const h = frame.displayHeight || frame.codedHeight
    if (w > 0 && h > 0 && (offscreen.width !== w || offscreen.height !== h)) {
      offscreen.width = w
      offscreen.height = h
    }
    offscreenCtx.drawImage(frame, 0, 0, offscreen.width, offscreen.height)
    frameCount += 1
    const now = performance.now()
    if (windowStart === 0) {
      windowStart = now
    } else if (now - windowStart >= 1000) {
      const fps = (frameCount * 1000) / (now - windowStart)
      frameCount = 0
      windowStart = now
      post({ type: 'fps', fps })
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    post({ type: 'error', message })
  } finally {
    closeFrame(frame)
  }
}

function scheduleOffscreenPaint() {
  if (stopped || !offscreenCtx) return
  if (typeof workerScope.requestAnimationFrame === 'function') {
    if (rafHandle) return
    rafHandle = workerScope.requestAnimationFrame(() => {
      rafHandle = 0
      paintOffscreen()
    })
  } else {
    paintOffscreen()
  }
}

function sendLatestIfReady() {
  if (stopped || !waitingForReady || !latest) {
    return
  }
  waitingForReady = false
  const frame = latest
  latest = null
  post({ type: 'frame', frame }, [frame])
}

async function pump() {
  try {
    while (!stopped && reader) {
      const result = await reader.read()
      if (result.done || stopped) {
        break
      }
      closeFrame(latest)
      latest = result.value
      if (offscreenCtx) {
        scheduleOffscreenPaint()
      } else {
        sendLatestIfReady()
      }
    }
  } catch (error) {
    if (!stopped) {
      const message = error instanceof Error ? error.message : String(error)
      post({ type: 'error', message })
    }
  } finally {
    if (!stopped) {
      post({ type: 'ended' })
    }
  }
}

function stopInternal() {
  stopped = true
  waitingForReady = false
  if (rafHandle && typeof workerScope.cancelAnimationFrame === 'function') {
    workerScope.cancelAnimationFrame(rafHandle)
  }
  rafHandle = 0
  closeFrame(latest)
  latest = null
  offscreenCtx = null
  offscreen = null
  frameCount = 0
  windowStart = 0
  try {
    void reader?.cancel()
  } catch {
    // ignore
  }
  reader = null
}

self.onmessage = (event: MessageEvent<InMessage>) => {
  const data = event.data
  if (!data || typeof data !== 'object') {
    return
  }

  if (data.type === 'ping') {
    post({ type: 'pong', hasProcessor: typeof Processor === 'function' })
    return
  }

  if (data.type === 'stop') {
    stopInternal()
    return
  }

  if (data.type === 'ready') {
    waitingForReady = true
    sendLatestIfReady()
    return
  }

  if (data.type === 'start') {
    stopInternal()
    stopped = false
    waitingForReady = true

    if (typeof Processor !== 'function') {
      post({
        type: 'error',
        message: 'MediaStreamTrackProcessor is not available in this worker',
      })
      return
    }

    if (data.canvas) {
      try {
        const ctx = data.canvas.getContext('2d', { alpha: false })
        if (ctx) {
          offscreen = data.canvas
          offscreenCtx = ctx
        }
      } catch {
        offscreen = null
        offscreenCtx = null
      }
    }

    try {
      const processor = new Processor({ track: data.track })
      reader = processor.readable.getReader()
      post({ type: 'started', mode: offscreenCtx ? 'offscreen' : 'transfer' })
      void pump()
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      post({ type: 'error', message })
    }
  }
}
