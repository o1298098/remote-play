/**
 * Safari 18+：MediaStreamTrackProcessor 仅在 Dedicated Worker 可用。
 * 协议：ping 探测 → start(transfer track) → latest-only + ready 背压。
 */

type InMessage =
  | { type: 'ping' }
  | { type: 'start'; track: MediaStreamTrack }
  | { type: 'ready' }
  | { type: 'stop' }

type OutMessage =
  | { type: 'pong'; hasProcessor: boolean }
  | { type: 'started' }
  | { type: 'frame'; frame: VideoFrame }
  | { type: 'error'; message: string }
  | { type: 'ended' }

type WorkerScope = typeof globalThis & {
  MediaStreamTrackProcessor?: new (init: { track: MediaStreamTrack }) => {
    readable: ReadableStream<VideoFrame>
  }
  postMessage(message: unknown, transfer?: Transferable[]): void
}

const workerScope = self as unknown as WorkerScope
const Processor = workerScope.MediaStreamTrackProcessor

let stopped = false
let reader: ReadableStreamDefaultReader<VideoFrame> | null = null
let latest: VideoFrame | null = null
let waitingForReady = true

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
      sendLatestIfReady()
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
  closeFrame(latest)
  latest = null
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

    try {
      const processor = new Processor({ track: data.track })
      reader = processor.readable.getReader()
      post({ type: 'started' })
      void pump()
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      post({ type: 'error', message })
    }
  }
}
