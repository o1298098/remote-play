/**
 * 等 MediaStream 真正产出可显示帧后再切换，避免重置/重建时黑屏一闪。
 */
export function waitForMediaStreamFrame(
  stream: MediaStream,
  options?: { timeoutMs?: number }
): Promise<boolean> {
  const timeoutMs = options?.timeoutMs ?? 4000
  const videoTracks = stream.getVideoTracks()
  if (videoTracks.length === 0) {
    return Promise.resolve(false)
  }

  const probe = document.createElement('video')
  probe.muted = true
  probe.defaultMuted = true
  probe.playsInline = true
  probe.autoplay = true
  probe.setAttribute('playsinline', 'true')
  probe.style.cssText =
    'position:fixed;width:1px;height:1px;left:-9999px;top:0;opacity:0;pointer-events:none;'
  document.body.appendChild(probe)
  probe.srcObject = stream

  return new Promise((resolve) => {
    let settled = false
    const finish = (ok: boolean) => {
      if (settled) return
      settled = true
      window.clearTimeout(timer)
      try {
        probe.pause()
        probe.srcObject = null
        probe.remove()
      } catch {
        // ignore
      }
      resolve(ok)
    }

    const timer = window.setTimeout(() => finish(false), timeoutMs)

    const onFrame = () => finish(true)

    void probe.play().catch(() => {
      // 自动播放失败时仍等 loadeddata / rVFC
    })

    if (typeof (probe as any).requestVideoFrameCallback === 'function') {
      ;(probe as any).requestVideoFrameCallback(() => onFrame())
    } else {
      probe.addEventListener('loadeddata', onFrame, { once: true })
      probe.addEventListener('playing', onFrame, { once: true })
    }
  })
}
