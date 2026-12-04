/**
 * 独立远端音频播放（与 video 解耦，避免 A/V 同步延迟）。
 * Safari 对非用户手势的 audio.play() 限制很严，需要在点击连接时解锁，并在失败后用下一次交互重试。
 */

export type RemoteAudioController = {
  element: HTMLAudioElement
  attachStream: (stream: MediaStream) => void
  unlock: () => Promise<void>
  resume: () => Promise<boolean>
  /**
   * 按音频 inbound-rtp 区间平均 JB 等待追赶积压。
   * 音视频分轨后 Chrome 音频缓冲会慢慢堆高，表现为「玩久了声音延后」。
   */
  catchUpLatency: (jitterBufferMs: number | null) => void
  dispose: () => void
}

export function createRemoteAudioController(): RemoteAudioController {
  const audio = document.createElement('audio')
  audio.autoplay = true
  audio.controls = false
  audio.preload = 'auto'
  audio.setAttribute('playsinline', 'true')
  audio.setAttribute('webkit-playsinline', 'true')
  // Safari 对 display:none 的媒体元素更苛刻，用离屏方式挂载
  audio.style.cssText =
    'position:fixed;width:1px;height:1px;left:-9999px;top:0;opacity:0;pointer-events:none;'
  document.body.appendChild(audio)

  let disposed = false
  let unlockPromise: Promise<void> | null = null
  let gestureCleanup: (() => void) | null = null

  const resume = async (): Promise<boolean> => {
    if (disposed) return false
    try {
      audio.muted = false
      if (audio.volume <= 0) {
        audio.volume = 1
      }
      await audio.play()
      return true
    } catch (error) {
      console.warn('⚠️ 远端音频 play() 失败，等待用户手势重试:', error)
      return false
    }
  }

  const armGestureResume = () => {
    if (gestureCleanup || disposed) return

    const tryResume = () => {
      void resume().then((ok) => {
        if (ok) {
          gestureCleanup?.()
          gestureCleanup = null
          console.log('🔊 用户手势后远端音频已恢复')
        }
      })
    }

    const events: Array<keyof DocumentEventMap> = ['pointerdown', 'touchstart', 'keydown', 'click']
    events.forEach((evt) => document.addEventListener(evt, tryResume, { capture: true }))
    gestureCleanup = () => {
      events.forEach((evt) => document.removeEventListener(evt, tryResume, { capture: true } as any))
    }
  }

  const unlock = async () => {
    if (disposed) return
    if (unlockPromise) {
      await unlockPromise
      return
    }

    unlockPromise = (async () => {
      // 在用户点击“连接”的同步调用栈里先 play 一次，占住 Safari 自动播放授权
      audio.muted = true
      try {
        await audio.play()
      } catch {
        // 无 src 时可能失败，仍继续；真正有流后再 play
      } finally {
        audio.muted = false
      }
      armGestureResume()
    })()

    await unlockPromise
  }

  const attachStream = (stream: MediaStream) => {
    if (disposed) return
    if (audio.srcObject !== stream) {
      audio.srcObject = stream
    }
    audio.muted = false
    audio.volume = 1
    void resume().then((ok) => {
      if (!ok) {
        armGestureResume()
      }
    })
  }

  let catchUpUntil = 0
  const catchUpLatency = (jitterBufferMs: number | null) => {
    if (disposed || jitterBufferMs == null || !Number.isFinite(jitterBufferMs)) {
      return
    }
    // 阈值高于视频：音频略超实时播放即可消化积压，音高变化不明显
    if (jitterBufferMs >= 60) {
      const rate = jitterBufferMs >= 160 ? 1.08 : 1.04
      audio.playbackRate = rate
      audio.defaultPlaybackRate = rate
      catchUpUntil = performance.now() + Math.min(2000, jitterBufferMs * 3)
    } else if (jitterBufferMs < 35 && performance.now() > catchUpUntil) {
      audio.playbackRate = 1
      audio.defaultPlaybackRate = 1
    }
  }

  const dispose = () => {
    if (disposed) return
    disposed = true
    gestureCleanup?.()
    gestureCleanup = null
    try {
      audio.playbackRate = 1
      audio.defaultPlaybackRate = 1
      audio.pause()
      audio.srcObject = null
      audio.remove()
    } catch {
      // ignore
    }
  }

  return { element: audio, attachStream, unlock, resume, catchUpLatency, dispose }
}
