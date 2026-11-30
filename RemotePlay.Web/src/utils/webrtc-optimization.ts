/**
 * 优化 SDP 以降低延迟
 */
const VIDEO_MIN_BUFFERED_PLAYBACK_TIME = 0
/** 音频也压到 0，避免 A/V 同步把视频一起拖慢 */
const AUDIO_MIN_BUFFERED_PLAYBACK_TIME = 0

export function optimizeSdpForLowLatency(
  sdp: string,
  options?: {
    preferLanCandidates?: boolean
  }
): string {
  try {
    if (!sdp || typeof sdp !== 'string' || sdp.length < 10) {
      return sdp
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

    const preferLan = options?.preferLanCandidates ?? true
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
