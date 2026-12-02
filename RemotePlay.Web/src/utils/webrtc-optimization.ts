/**
 * 优化 SDP：默认只做局域网 candidate 排序。
 * 激进的 low-latency / minBufferedPlaybackTime=0 已改为 opt-in（实测易把 present 压到 ~30fps）。
 */
const VIDEO_MIN_BUFFERED_PLAYBACK_TIME = 0
/** 音频也压到 0，避免 A/V 同步把视频一起拖慢（仅 aggressiveBufferedHints=true 时写入） */
const AUDIO_MIN_BUFFERED_PLAYBACK_TIME = 0

export function optimizeSdpForLowLatency(
  sdp: string,
  options?: {
    preferLanCandidates?: boolean
    /** 默认 false：不写入 x-google-flag:low-latency / minBufferedPlaybackTime=0 */
    aggressiveBufferedHints?: boolean
  }
): string {
  try {
    if (!sdp || typeof sdp !== 'string' || sdp.length < 10) {
      return sdp
    }

    const preferLan = options?.preferLanCandidates ?? true
    const aggressiveBufferedHints = options?.aggressiveBufferedHints ?? false

    // 保守档：只重排 candidate，不注入零缓冲提示
    if (!aggressiveBufferedHints) {
      const lines = sdp.split(/\r?\n/)
      const finalLines = preferLan ? reorderCandidatesForLan(lines) : lines
      const result = finalLines.join('\r\n')
      if (!result || result.length < sdp.length * 0.5 || !result.includes('v=0') || !result.includes('m=')) {
        return sdp
      }
      return result
    }

    const lines = sdp.split(/\r?\n/)
    const optimizedLines: string[] = []
    let foundVideoMedia = false
    let foundAudioMedia = false
    let videoOptimized = false
    let audioOptimized = false
    let hasLowLatencyFlag = sdp.includes('a=x-google-flag:low-latency')

    for (let i = 0; i < lines.length; i++) {
      const line = lines[i]
      const trimmed = line.trim()

      // 检测媒体行
      if (trimmed.startsWith('m=video ')) {
        foundVideoMedia = true
        foundAudioMedia = false
        videoOptimized = false
        optimizedLines.push(line)
        continue
      } else if (trimmed.startsWith('m=audio ')) {
        foundAudioMedia = true
        foundVideoMedia = false
        audioOptimized = false
        optimizedLines.push(line)
        continue
      } else if (trimmed.startsWith('m=')) {
        foundVideoMedia = false
        foundAudioMedia = false
        optimizedLines.push(line)
        continue
      }

      // 替换已有的缓冲提示，避免沿用错误/偏高的值
      if (trimmed.startsWith('a=minBufferedPlaybackTime')) {
        if (foundVideoMedia && !videoOptimized) {
          optimizedLines.push(`a=minBufferedPlaybackTime:${VIDEO_MIN_BUFFERED_PLAYBACK_TIME}`)
          if (!hasLowLatencyFlag) {
            optimizedLines.push('a=x-google-flag:low-latency')
            hasLowLatencyFlag = true
          }
          videoOptimized = true
          continue
        }
        if (foundAudioMedia && !audioOptimized) {
          optimizedLines.push(`a=minBufferedPlaybackTime:${AUDIO_MIN_BUFFERED_PLAYBACK_TIME}`)
          audioOptimized = true
          continue
        }
      }

      optimizedLines.push(line)

      // 在视频媒体部分的第一个属性行后添加优化
      if (
        foundVideoMedia &&
        !videoOptimized &&
        trimmed.startsWith('a=') &&
        !trimmed.startsWith('a=rtcp:') &&
        trimmed.length > 2
      ) {
        if (!hasLowLatencyFlag) {
          optimizedLines.push('a=x-google-flag:low-latency')
          hasLowLatencyFlag = true
        }
        optimizedLines.push(`a=minBufferedPlaybackTime:${VIDEO_MIN_BUFFERED_PLAYBACK_TIME}`)
        videoOptimized = true
      }

      // 在音频媒体部分的第一个属性行后添加优化
      if (
        foundAudioMedia &&
        !audioOptimized &&
        trimmed.startsWith('a=') &&
        !trimmed.startsWith('a=rtcp:') &&
        trimmed.length > 2
      ) {
        optimizedLines.push(`a=minBufferedPlaybackTime:${AUDIO_MIN_BUFFERED_PLAYBACK_TIME}`)
        audioOptimized = true
      }
    }

    const finalLines = preferLan ? reorderCandidatesForLan(optimizedLines) : optimizedLines
    const result = finalLines.join('\r\n')

    // 验证结果
    if (!result || result.length < sdp.length * 0.5) {
      return sdp
    }

    if (!result.includes('v=0') || !result.includes('m=')) {
      return sdp
    }

    return result
  } catch (error) {
    console.error('SDP 优化错误:', error)
    return sdp
  }
}

export type LowLatencyVideoOptions = {
  /** Safari/WebKit 对 jitterBufferTarget 支持弱，用轻微加速追帧 */
  enablePlaybackRateCatchUp?: boolean
  /**
   * 默认 true：视频静音，声音走独立 Audio。
   * Safari 自动播放受限时设为 false，由 video 直接出声。
   */
  muteVideo?: boolean
}

/**
 * 优化视频元素以降低延迟（零缓冲模式）
 */
export function optimizeVideoForLowLatency(
  video: HTMLVideoElement,
  options?: LowLatencyVideoOptions
): () => void {
  video.preload = 'none'
  video.autoplay = true
  video.playsInline = true
  const muteVideo = options?.muteVideo ?? true
  if (muteVideo) {
    // 视频轨保持静音：音频走独立 Audio 元素，避免浏览器 A/V 同步把画面拖后数百毫秒
    video.muted = true
  }

  let lastBufferCheck = 0
  const bufferCheckInterval = 33
  const maxBufferTime = 0.03
  const keepBufferTime = 0.005
  const enableRateCatchUp = options?.enablePlaybackRateCatchUp ?? false
  let catchUpUntil = 0

  const checkBufferAndOptimize = () => {
    // WebRTC 的 MediaStream 不是可 seek 媒体；强改 currentTime 会在 Chrome 上造成黑屏/闪烁
    const isLiveStream = video.srcObject instanceof MediaStream
    if (!isLiveStream && video.buffered && video.buffered.length > 0) {
      const bufferedEnd = video.buffered.end(video.buffered.length - 1)
      const currentTime = video.currentTime
      const bufferAhead = bufferedEnd - currentTime

      if (bufferAhead > maxBufferTime && currentTime > 0.01) {
        const targetTime = bufferedEnd - keepBufferTime
        if (targetTime > currentTime && targetTime < bufferedEnd) {
          try {
            video.currentTime = targetTime
            if (lastBufferCheck % 30 === 0) {
              console.log(
                `⚡ 零缓冲优化: ${(bufferAhead * 1000).toFixed(0)}ms -> ${(keepBufferTime * 1000).toFixed(0)}ms`
              )
            }
          } catch {
            // ignore
          }
        }
      }

      if (lastBufferCheck % 60 === 0) {
        console.log(`📊 视频缓冲: ${(bufferAhead * 1000).toFixed(0)}ms`)
      }
    }

    if (enableRateCatchUp && performance.now() > catchUpUntil && video.playbackRate !== 1) {
      video.playbackRate = 1
      video.defaultPlaybackRate = 1
    }

    lastBufferCheck++
  }

  const bufferMonitor = setInterval(checkBufferAndOptimize, bufferCheckInterval)

  ;(video as any).__psrpCatchUpLatency = (jitterBufferMs: number | null) => {
    if (!enableRateCatchUp || jitterBufferMs == null || !Number.isFinite(jitterBufferMs)) {
      return
    }
    // Safari：缓冲偏高时短暂加速，把积压追上；阈值偏保守，避免音画撕裂感（音频已分离）
    if (jitterBufferMs >= 80) {
      const rate = jitterBufferMs >= 200 ? 1.12 : 1.06
      video.playbackRate = rate
      video.defaultPlaybackRate = rate
      catchUpUntil = performance.now() + Math.min(1500, jitterBufferMs * 2)
    } else if (jitterBufferMs < 40 && performance.now() > catchUpUntil) {
      video.playbackRate = 1
      video.defaultPlaybackRate = 1
    }
  }

  return () => {
    clearInterval(bufferMonitor)
    try {
      video.playbackRate = 1
      video.defaultPlaybackRate = 1
      delete (video as any).__psrpCatchUpLatency
    } catch {
      // ignore
    }
  }
}

/** 由统计循环调用：在 Safari 上用 playbackRate 消化过高的 jitter buffer */
export function catchUpVideoLatency(video: HTMLVideoElement | null, jitterBufferMs: number | null) {
  if (!video) return
  const fn = (video as any).__psrpCatchUpLatency
  if (typeof fn === 'function') {
    fn(jitterBufferMs)
  }
}

export type JitterBufferCounters = {
  delay: number | null
  emitted: number | null
}

/**
 * 用两次 getStats 采样的差分估算区间平均 jitter buffer 等待时间（ms）。
 * 这是已输出样本的平均等待，不是瞬时队列深度。
 * 计数器重置 / 无输出时返回 null，并由 nextBaseline 重建采样基线。
 */
export function computeJitterBufferIntervalAvgMs(
  current: JitterBufferCounters,
  previous: JitterBufferCounters | null
): { avgMs: number | null; nextBaseline: JitterBufferCounters } {
  if (current.delay == null || current.emitted == null) {
    return { avgMs: null, nextBaseline: { delay: null, emitted: null } }
  }

  if (!previous || previous.delay == null || previous.emitted == null) {
    return { avgMs: null, nextBaseline: current }
  }

  const delayDiff = current.delay - previous.delay
  const emittedDiff = current.emitted - previous.emitted

  // SSRC/track 切换或统计重置时计数器会回落
  if (emittedDiff < 0 || delayDiff < 0) {
    return { avgMs: null, nextBaseline: current }
  }

  // 本区间没有输出样本：样本无效，保留原基线
  if (emittedDiff === 0) {
    return { avgMs: null, nextBaseline: previous }
  }

  return {
    avgMs: (delayDiff / emittedDiff) * 1000,
    nextBaseline: current,
  }
}

/** 自适应 jitterBufferTarget：稳则慢降，卡顿/抖动则快升（单位 ms） */
export type AdaptiveJitterTargetInput = {
  jitterBufferMs: number | null
  rtpJitterMs: number | null
  freezeCount: number | null
  waitingEventCount: number | null
}

export type AdaptiveJitterTargetController = {
  getTargetMs: () => number
  /** @returns 是否相对上次对外应用值发生了变化（≥5ms） */
  update: (input: AdaptiveJitterTargetInput) => { targetMs: number; changed: boolean }
  reset: () => void
}

export function createAdaptiveJitterTargetController(options?: {
  minMs?: number
  maxMs?: number
  initialMs?: number
}): AdaptiveJitterTargetController {
  const minMs = options?.minMs ?? 60
  const maxMs = options?.maxMs ?? 180
  const initialMs = Math.min(maxMs, Math.max(minMs, options?.initialMs ?? 120))
  let targetMs = initialMs
  let lastAppliedMs = initialMs
  let stableTicks = 0
  let lastFreezeCount: number | null = null

  const clamp = (v: number) => Math.min(maxMs, Math.max(minMs, v))
  const quantize = (v: number) => Math.round(v / 5) * 5

  return {
    getTargetMs: () => targetMs,
    update: (input) => {
      let next = targetMs
      const freezeCount =
        typeof input.freezeCount === 'number' && Number.isFinite(input.freezeCount)
          ? input.freezeCount
          : null
      const freezeDelta =
        freezeCount != null && lastFreezeCount != null
          ? Math.max(0, freezeCount - lastFreezeCount)
          : 0
      if (freezeCount != null) {
        lastFreezeCount = freezeCount
      }

      const jb = input.jitterBufferMs
      const rtpJitter = input.rtpJitterMs
      const waitingEvents = input.waitingEventCount ?? 0

      // 快升：有卡顿 / waiting / 实测 JB 远超目标 / RTP 抖动偏大
      if (freezeDelta > 0) {
        next += 30 * Math.min(freezeDelta, 3)
        stableTicks = 0
      }
      if (waitingEvents > 0) {
        next += 20
        stableTicks = 0
      }
      if (typeof jb === 'number' && Number.isFinite(jb) && jb > Math.max(300, targetMs * 2)) {
        next += 20
        stableTicks = 0
      }
      if (typeof rtpJitter === 'number' && Number.isFinite(rtpJitter) && rtpJitter >= 20) {
        next += 15
        stableTicks = 0
      }

      // 慢降：连续平稳才下调，避免在临界来回抖
      const jbOk =
        typeof jb === 'number' &&
        Number.isFinite(jb) &&
        jb <= targetMs * 1.4 &&
        jb >= Math.min(40, targetMs * 0.35)
      const rtpOk =
        rtpJitter == null || !Number.isFinite(rtpJitter) || rtpJitter < 10
      if (freezeDelta === 0 && waitingEvents <= 0 && jbOk && rtpOk) {
        stableTicks += 1
        if (stableTicks >= 3) {
          next -= 5
          stableTicks = 0
        }
      } else if (freezeDelta === 0 && waitingEvents <= 0) {
        // 未达升降条件时保持计数，但不清零太狠——仅在明确异常时已清零
      }

      next = quantize(clamp(next))
      targetMs = next
      const changed = Math.abs(next - lastAppliedMs) >= 5
      if (changed) {
        lastAppliedMs = next
      }
      return { targetMs: next, changed }
    },
    reset: () => {
      targetMs = initialMs
      lastAppliedMs = initialMs
      stableTicks = 0
      lastFreezeCount = null
    },
  }
}

export type PresentFpsTracker = {
  getFps: () => number | null
  stop: () => void
}

/** 用 requestVideoFrameCallback 统计实际呈现帧率（区分于 framesDecoded） */
export function createPresentFpsTracker(video: HTMLVideoElement): PresentFpsTracker {
  let frameCount = 0
  let windowStart = performance.now()
  let lastFps: number | null = null
  let lastFrameAt = 0
  let stopped = false
  let handle: number | null = null
  /** 超过该时间没有新呈现帧，则视为无效，避免沿用旧 FPS */
  const STALE_MS = 1500
  const anyVideo = video as HTMLVideoElement & {
    requestVideoFrameCallback?: (cb: (now: number) => void) => number
    cancelVideoFrameCallback?: (handle: number) => void
  }

  const schedule = () => {
    if (stopped || typeof anyVideo.requestVideoFrameCallback !== 'function') {
      return
    }
    handle = anyVideo.requestVideoFrameCallback(() => {
      if (stopped) return
      frameCount++
      const now = performance.now()
      lastFrameAt = now
      const elapsed = now - windowStart
      if (elapsed >= 1000) {
        lastFps = (frameCount * 1000) / elapsed
        frameCount = 0
        windowStart = now
      }
      schedule()
    })
  }

  schedule()

  return {
    getFps: () => {
      if (lastFrameAt <= 0 || performance.now() - lastFrameAt > STALE_MS) {
        return null
      }
      return lastFps
    },
    stop: () => {
      stopped = true
      if (handle != null && typeof anyVideo.cancelVideoFrameCallback === 'function') {
        try {
          anyVideo.cancelVideoFrameCallback(handle)
        } catch {
          // ignore
        }
      }
      handle = null
    },
  }
}

function reorderCandidatesForLan(lines: string[]): string[] {
  const optimizedLines: string[] = []
  let candidateBuffer: string[] = []
  let collectingCandidates = false

  const flushBuffer = () => {
    if (candidateBuffer.length === 0) return
    candidateBuffer = candidateBuffer.sort((a, b) => scoreCandidate(b) - scoreCandidate(a))
    optimizedLines.push(...candidateBuffer)
    candidateBuffer = []
  }

  for (const line of lines) {
    const trimmed = line.trim()

    if (trimmed.startsWith('m=')) {
      flushBuffer()
      optimizedLines.push(line)
      collectingCandidates = false
      continue
    }

    if (trimmed.startsWith('a=candidate:')) {
      collectingCandidates = true
      candidateBuffer.push(line)
      continue
    }

    if (collectingCandidates && !trimmed.startsWith('a=candidate:')) {
      flushBuffer()
      collectingCandidates = false
    }

    optimizedLines.push(line)
  }

  flushBuffer()
  return optimizedLines
}

function scoreCandidate(candidateLine: string): number {
  const parts = candidateLine.split(/\s+/)
  const protocol = (parts[2] || '').toLowerCase()
  const address = parts[4] || ''
  const component = parts[1] || ''
  const typeIndex = parts.findIndex((part) => part === 'typ')
  const candidateType = typeIndex >= 0 ? (parts[typeIndex + 1] || '').toLowerCase() : ''

  let score = 0

  if (candidateType === 'host' && isPrivateAddress(address)) {
    score += 400
  } else if (candidateType === 'host') {
    score += 320
  } else if (candidateType === 'srflx') {
    score += 200
  } else if (candidateType === 'prflx') {
    score += 150
  } else if (candidateType === 'relay') {
    score += 50
  }

  if (protocol === 'udp') {
    score += 40
  }

  if (component === '1') {
    score += 10
  }

  return score
}

function isPrivateAddress(address: string): boolean {
  if (!address) {
    return false
  }

  if (address.includes(':')) {
    const lower = address.toLowerCase()
    return (
      lower.startsWith('fe80') ||
      lower.startsWith('fd') ||
      lower.startsWith('fc')
    )
  }

  if (address.startsWith('10.')) return true
  if (address.startsWith('192.168.')) return true
  if (address.startsWith('169.254.')) return true

  if (address.startsWith('172.')) {
    const second = parseInt(address.split('.')[1], 10)
    if (!Number.isNaN(second) && second >= 16 && second <= 31) {
      return true
    }
  }

  return false
}
