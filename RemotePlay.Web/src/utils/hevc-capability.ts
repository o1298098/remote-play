/**
 * 探测浏览器是否可能通过 WebRTC 解码 H.265/HEVC。
 * 能力不足时会话应优先协商 H.264。
 */
export function probeHevcWebRtcSupport(): {
  supported: boolean
  reason: string
} {
  try {
    const RTCRtpReceiverAny = RTCRtpReceiver as typeof RTCRtpReceiver & {
      getCapabilities?: (kind: string) => { codecs?: Array<{ mimeType?: string }> } | null
    }
    const caps = RTCRtpReceiverAny.getCapabilities?.('video')
    const codecs = caps?.codecs ?? []
    const hasHevc = codecs.some((c) => {
      const mime = (c.mimeType || '').toLowerCase()
      return mime.includes('h265') || mime.includes('hevc')
    })
    if (!hasHevc) {
      return { supported: false, reason: 'RTCRtpReceiver capabilities lack H265/HEVC' }
    }

    return { supported: true, reason: 'codec listed in RTCRtpReceiver capabilities' }
  } catch (error) {
    return {
      supported: false,
      reason: error instanceof Error ? error.message : 'HEVC probe failed',
    }
  }
}

/** 将设备设置里的 streamType 映射为编码偏好 */
export function mapStreamTypeToVideoCodec(
  streamType?: string | null
): 'h264' | 'h265' | undefined {
  if (!streamType || !String(streamType).trim()) {
    return undefined
  }

  const normalized = String(streamType).trim().toUpperCase()
  if (normalized === '1' || normalized === 'H264' || normalized === 'AVC') {
    return 'h264'
  }
  if (
    normalized === '2' ||
    normalized === '3' ||
    normalized === 'HEVC' ||
    normalized === 'H265' ||
    normalized === 'HEVC_HDR' ||
    normalized === 'HDR'
  ) {
    return 'h265'
  }

  return undefined
}

/**
 * 按设备 streamType 选择会话编码；HEVC 无 WebRTC 能力时回退 H264。
 */
export async function preferVideoCodecForSession(
  configuredStreamType?: string | null
): Promise<'h264' | 'h265' | undefined> {
  const configured = mapStreamTypeToVideoCodec(configuredStreamType)
  if (!configured) {
    return undefined
  }
  if (configured === 'h264') {
    return 'h264'
  }

  const hevc = probeHevcWebRtcSupport()
  if (hevc.supported) {
    return 'h265'
  }

  console.warn('HEVC WebRTC 不可用，preferVideoCodecForSession 回退 H264:', hevc.reason)
  return 'h264'
}
