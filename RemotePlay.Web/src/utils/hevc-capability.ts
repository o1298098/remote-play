/**
 * 探测浏览器是否可能稳定解码 WebRTC H.265/HEVC。
 * 能力不足时会话应优先协商 H.264，避免先开 HEVC 主机流再楔死解码器。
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

    // MediaCapabilities 进一步确认（若可用）
    const mc = (navigator as Navigator & { mediaCapabilities?: MediaCapabilities }).mediaCapabilities
    if (!mc?.decodingInfo) {
      return { supported: true, reason: 'codec listed in RTCRtpReceiver capabilities' }
    }

    return { supported: true, reason: 'HEVC listed; prefer probing with decodingInfo when starting session' }
  } catch (error) {
    return {
      supported: false,
      reason: error instanceof Error ? error.message : 'HEVC probe failed',
    }
  }
}

/** 将设备设置里的 streamType 映射为 WebRTC 侧编码偏好 */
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
 * 按前端设备配置的 streamType 选择 WebRTC 编码。
 * - 配置为 H264 → h264
 * - 配置为 HEVC → 浏览器支持则 h265，否则回退 h264
 * - 未配置 → undefined（交给后端 LaunchOptions）
 */
export async function preferVideoCodecForSession(
  configuredStreamType?: string | null
): Promise<'h264' | 'h265' | undefined> {
  const configured = mapStreamTypeToVideoCodec(configuredStreamType)

  if (configured === 'h264') {
    return 'h264'
  }

  if (configured === 'h265') {
    const probe = probeHevcWebRtcSupport()
    if (!probe.supported) {
      console.warn('设备配置为 HEVC，但浏览器 WebRTC 不支持，回退 H.264:', probe.reason)
      return 'h264'
    }

    try {
      const mc = (navigator as Navigator & { mediaCapabilities?: MediaCapabilities }).mediaCapabilities
      if (mc?.decodingInfo) {
        const result = await mc.decodingInfo({
          type: 'webrtc',
          video: {
            contentType: 'video/H265',
            width: 1920,
            height: 1080,
            bitrate: 8_000_000,
            framerate: 60,
          },
        } as MediaDecodingConfiguration)

        if (result.supported === false) {
          console.warn('设备配置为 HEVC，但 decodingInfo 不支持，回退 H.264')
          return 'h264'
        }
      }
    } catch {
      // 探测失败时仍按配置尝试 HEVC
    }

    return 'h265'
  }

  return undefined
}
