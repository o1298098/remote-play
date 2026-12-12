import { useCallback, useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { useGamepadInput, useGamepad } from '@/hooks/use-gamepad'
import { streamingService } from '@/service/streaming.service'
import { streamingHubService, type ClientVideoStats } from '@/service/streaming-hub.service'
import {
  DEFAULT_JITTER_BUFFER_PREFERENCE,
  isBrowserManagedJitterBuffer,
  normalizeJitterBufferPreference,
  resolveFixedClientTargetMs,
  type JitterBufferPreference,
} from '@/utils/jitter-buffer-preference'
import { controllerService } from '@/service/controller.service'
import {
  applyControllerRumbleToGamepads,
  getRumbleSettings,
  onRumbleSettingsChange,
  type RumbleSettings,
} from '@/service/rumble.service'
import { playStationService } from '@/service/playstation.service'
import {
  applyLightbar,
  applyTriggerEffects,
  autoConnectDualSense,
  onDualSenseMotion,
  onDualSenseTouchpad,
  resetDualSenseEffects,
  resetDualSenseMotion,
} from '@/service/dualsense-hid.service'
import { apiRequest } from '@/service/api-client'
import { resolveStreamingConnectError } from '@/utils/streaming-connect-error'
import {
  catchUpVideoLatency,
  computeJitterBufferIntervalAvgMs,
  createAdaptiveJitterTargetController,
  createPresentFpsTracker,
  optimizeSdpForLowLatency,
  optimizeVideoForLowLatency,
  type AdaptiveJitterTargetController,
  type PresentFpsTracker,
} from '@/utils/webrtc-optimization'
import { isChromiumLike, isSafariLike } from '@/utils/browser'
import { createRemoteAudioController, type RemoteAudioController } from '@/utils/remote-audio'
import { waitForMediaStreamFrame } from '@/utils/wait-for-video-frame'
import { createKeyboardHandler } from '@/utils/keyboard-mapping'
import { preferVideoCodecForSession } from '@/utils/hevc-capability'
import {
  canUseLowLatencyFramePresenter,
  startLowLatencyFramePresenter,
  type LowLatencyFramePresenter,
} from '@/utils/low-latency-frame-presenter'
import { GamepadButton, PS5_BUTTON_MAP, type GamepadInputEvent } from '@/service/gamepad.service'
import { AXIS_DEADZONE, MAX_HEARTBEAT_INTERVAL_MS, SEND_INTERVAL_MS, TRIGGER_DEADZONE } from './use-streaming-connection/constants'
import { useStickInputState } from './use-streaming-connection/stick-input-state'
import { virtualJoystickActiveState } from './use-streaming-connection/virtual-joystick-state'
import { useMouseRightStick } from './use-streaming-connection/use-mouse-right-stick'
import type { FrameCountDataPoint, StreamingMonitorStats } from './use-streaming-connection/monitor-stats'

export type { FrameCountDataPoint, StreamingMonitorStats } from './use-streaming-connection/monitor-stats'

type ToastFn = (props: { title?: string; description?: string; variant?: 'default' | 'destructive'; [key: string]: any }) => void

interface ConnectOptions {
  /** 复用已有的 PS5 会话，只重建 WebRTC 连接 */
  reuseRemotePlaySessionId?: string
}

// 解码器卡死恢复：有入站流量但 framesDecoded 长时间不涨。
// 重建过频会反复 EnterWaitForIdr，反而把偶发卡顿放大成持续冻结。
const WEBRTC_REBUILD_STALL_MS = 8000
/** 重建前要求累计收到的字节数，确认码流仍在 */
const WEBRTC_REBUILD_MIN_BYTES_RECEIVED = 40_000
/** 解码楔死重建冷却 */
const WEBRTC_REBUILD_COOLDOWN_MS = 20000
/** PS5 唤醒到可发现的最长等待 */
const DEVICE_READY_TIMEOUT_MS = 90000
const DEVICE_READY_CHECK_INTERVAL_MS = 1000

interface InboundVideoStatsLike {
  type?: string
  kind?: string
  framesDecoded?: number
  framesReceived?: number
  bytesReceived?: number
}

function retirePeerConnection(pc: RTCPeerConnection | null, webrtcSessionId: string | null) {
  if (pc) {
    // 先摘掉回调：旧连接的 closed 事件不能被当成整个会话断开
    pc.onconnectionstatechange = null
    pc.oniceconnectionstatechange = null
    pc.onicegatheringstatechange = null
    pc.onsignalingstatechange = null
    pc.onicecandidate = null
    pc.ontrack = null
    pc.ondatachannel = null
    try {
      pc.close()
    } catch {
      // ignore
    }
  }
  if (webrtcSessionId) {
    streamingService
      .deleteSession(webrtcSessionId)
      .catch((error) => console.warn('⚠️ 删除旧 WebRTC 会话失败:', error))
  }
}

interface UseStreamingConnectionParams {
  hostId: string | null
  deviceName: string
  isLikelyLan: boolean
  videoRef: React.RefObject<HTMLVideoElement>
  /** 自管低延迟 canvas；有 TrackProcessor 时启用 */
  canvasRef?: React.RefObject<HTMLCanvasElement | null>
  toast: ToastFn
  onConnectionError?: (reason: string, context?: { phase: 'connect' | 'stream' }) => void
}

export function useStreamingConnection({
  hostId,
  deviceName,
  isLikelyLan,
  videoRef,
  canvasRef,
  toast,
  onConnectionError,
}: UseStreamingConnectionParams) {
  const { t } = useTranslation()
  const [isConnected, setIsConnected] = useState(false)
  const [isConnecting, setIsConnecting] = useState(false)
  const [connectionState, setConnectionState] = useState<string>(() => t('streaming.connection.state.disconnected'))
  const [webrtcSessionId, setWebrtcSessionId] = useState<string | null>(null)
  const [remotePlaySessionId, setRemotePlaySessionId] = useState<string | null>(null)
  const [connectionStats, setConnectionStats] = useState<StreamingMonitorStats | null>(null)
  const [isStatsEnabled, setIsStatsEnabled] = useState(false)
  const [isStalling, setIsStalling] = useState(false)

  const peerConnectionRef = useRef<RTCPeerConnection | null>(null)
  const videoOptimizeCleanupRef = useRef<(() => void) | null>(null)
  const lowLatencyPresenterRef = useRef<LowLatencyFramePresenter | null>(null)
  /** WebRTC 设置：是否启用 Canvas 低延迟呈现，默认 true */
  const enableCanvasPresentRef = useRef(true)
  const remoteAudioControllerRef = useRef<RemoteAudioController | null>(null)
  const videoOnlyStreamRef = useRef<MediaStream | null>(null)
  const audioOnlyStreamRef = useRef<MediaStream | null>(null)
  /** 重建中：保留旧画面，等新流首帧再切换，避免黑屏一闪 */
  const seamlessRebuildRef = useRef(false)
  const pendingVideoSwapRef = useRef<Promise<void> | null>(null)
  const keyboardCleanupRef = useRef<(() => void) | null>(null)
  const gamepadEnabledRef = useRef<boolean>(false)
  /** 手柄按键：期望状态 vs 已成功发出的状态；断线期间发送失败的按键在重连后补发 */
  const gamepadButtonDesiredRef = useRef<Map<string, boolean>>(new Map())
  const gamepadButtonSentRef = useRef<Map<string, boolean>>(new Map())
  const isConnectedRef = useRef<boolean>(false)
  const hasAttemptedInitialConnectRef = useRef<boolean>(false)
  const isPsnDeviceRef = useRef<boolean>(false)
  const connectAbortRef = useRef<AbortController | null>(null)
  const rumbleSettingsRef = useRef<RumbleSettings>(getRumbleSettings())
  const hasTriggeredErrorCallbackRef = useRef<boolean>(false)
  
  // ✅ ICE Restart 相关状态
  const iceRestartTimeoutRef = useRef<number | null>(null)
  const iceDisconnectedTimeRef = useRef<number | null>(null)
  const qualityStatsBaselineRef = useRef<{
    packetsReceived: number | null
    packetsLost: number | null
    nackCount: number | null
    pliCount: number | null
    freezeCount: number | null
    framesDropped: number | null
  }>({
    packetsReceived: null,
    packetsLost: null,
    nackCount: null,
    pliCount: null,
    freezeCount: null,
    framesDropped: null,
  })

  const {
    getNormalizedState,
    snapshotGamepadAxes,
    handleGamepadAxis,
    setPointerLock,
    addMouseDelta,
    setKeyboardLeftStick,
    setTriggerPressure,
    isPointerLocked,
    reset: resetStickInput,
  } = useStickInputState()

  /** 摇杆发送循环的单次发送；静止后第一下鼠标移动立即调用，后续走 8ms 周期，避免高频原事件刷爆 WebSocket */
  const stickSendNowRef = useRef<(() => void) | null>(null)

  const handleMouseRightStickMove = useCallback((deltaX: number, deltaY: number) => {
    const wasIdle = addMouseDelta(deltaX, deltaY)
    if (wasIdle) {
      stickSendNowRef.current?.()
    }
  }, [addMouseDelta])

  const { setup: setupMouseRightStick, tearDown: tearDownMouseRightStick } = useMouseRightStick({
    videoRef,
    onPointerLockChange: setPointerLock,
    onMouseMove: handleMouseRightStickMove,
  })

  useEffect(() => {
    const unsubscribe = onRumbleSettingsChange((settings) => {
      rumbleSettingsRef.current = settings
    })
    return () => {
      unsubscribe()
    }
  }, [])

  const lastSentRef = useRef<{ leftX: number; leftY: number; rightX: number; rightY: number; l2: number; r2: number; timestamp: number }>({
    leftX: 0,
    leftY: 0,
    rightX: 0,
    rightY: 0,
    l2: 0,
    r2: 0,
    timestamp: 0,
  })

  const stickProcessingActiveRef = useRef<boolean>(false)
  const stickIntervalRef = useRef<number | null>(null)
  const { isEnabled: isGamepadEnabled } = useGamepad()
  const statsIntervalRef = useRef<number | null>(null)
  const isStatsEnabledRef = useRef<boolean>(false)
  const previousStatsRef = useRef<{
    timestamp: number
    bytesReceived: number
    bytesSent: number
    videoBytesReceived: number
    framesDecoded: number | null
    jitterBufferDelay: number | null
    jitterBufferEmittedCount: number | null
    audioJitterBufferDelay: number | null
    audioJitterBufferEmittedCount: number | null
    videoSsrc: number | null
  } | null>(null)
  const presentFpsTrackerRef = useRef<PresentFpsTracker | null>(null)
  const jitterBufferPreferenceRef = useRef<JitterBufferPreference>(DEFAULT_JITTER_BUFFER_PREFERENCE)
  const adaptiveJitterTargetRef = useRef<AdaptiveJitterTargetController>(
    createAdaptiveJitterTargetController({ initialMs: 120, minMs: 60, maxMs: 180 })
  )
  /** 本采样间隔内 video waiting 次数；采样后清零 */
  const waitingEventCountRef = useRef(0)
  const videoWaitingRef = useRef(false)
  const frameCountHistoryRef = useRef<FrameCountDataPoint[]>([])
  const streamingStartTimeRef = useRef<number | null>(null)
  const upstreamStatsRef = useRef<{ lossPct: number | null; lostPackets: number | null }>({
    lossPct: null,
    lostPackets: null,
  })
  const webrtcSessionIdRef = useRef<string | null>(null)
  const isStreamBoundRef = useRef<boolean>(false)
  const hasVideoTrackRef = useRef<boolean>(false)
  const keyframeMonitorIntervalRef = useRef<number | null>(null)
  const lastVideoActivityRef = useRef<number>(0)
  const lastDecodedFrameCountRef = useRef<number | null>(null)
  // 解码器卡死检测：解码不动但码流仍在涨 = Chrome 常见“有流量无画面”
  const decoderWatchRef = useRef<{
    decoded: number
    received: number
    bytes: number
    decodedAt: number
  } | null>(null)
  const rebuildInFlightRef = useRef(false)
  const lastRebuildAtRef = useRef(0)
  const rebuildWebRtcRef = useRef<((reason: string) => void) | null>(null)
  const forceResetReorderQueueRef = useRef<((options?: { silent?: boolean }) => Promise<boolean>) | null>(
    null
  )
  const lastPlaybackPositionRef = useRef<number | null>(null)
  const lastKeyframeRequestRef = useRef<number>(0)
  const pendingKeyframeRequestRef = useRef<boolean>(false)
  const initialKeyframeRequestedRef = useRef<boolean>(false)
  const remotePlaySessionIdRef = useRef<string | null>(null)
  const lastStreamHealthRef = useRef<{ frozen: number; recovered: number } | null>(null)
  const healthCheckInFlightRef = useRef<boolean>(false)
  const lastHealthCheckAtRef = useRef<number>(0)
  const lastNeutralHealthKeyframeRef = useRef<number>(0)

  const KEYFRAME_REQUEST_COOLDOWN_MS = 2000
  const HEALTH_CHECK_COOLDOWN_MS = 3000
  // 过去用于自动触发 neutral 关键帧的冷却时间（已不再使用）
  // const HEALTH_NEUTRAL_KEYFRAME_COOLDOWN_MS = 5000

  const requestKeyframe = useCallback(
    (reason: string) => {
      const now = Date.now()
      const sessionId = webrtcSessionIdRef.current || webrtcSessionId
      if (!sessionId) {
        console.debug('⚠️ 无法请求关键帧，缺少 SessionId', { reason })
        return false
      }

      if (!isStreamBoundRef.current) {
        console.debug('⚠️ 无法请求关键帧，会话尚未绑定远程流', { reason })
        return false
      }

      if (pendingKeyframeRequestRef.current) {
        console.debug('⚠️ 关键帧请求进行中，跳过', { reason })
        return false
      }

      if (now - lastKeyframeRequestRef.current < KEYFRAME_REQUEST_COOLDOWN_MS) {
        console.debug('⚠️ 关键帧请求冷却中', {
          reason,
          elapsed: now - lastKeyframeRequestRef.current,
        })
        return false
      }

      lastKeyframeRequestRef.current = now
      pendingKeyframeRequestRef.current = true

      console.debug('⚠️ 触发关键帧请求', {
        reason,
        sessionId,
      })

      const sendKeyframeRequest = async () => {
        try {
          const signalrResult = await streamingHubService.requestKeyframe(sessionId)
          if (!signalrResult) {
            console.warn('⚠️ SignalR 请求关键帧未成功，尝试使用 HTTP 备用方案', { reason })
            const response = await streamingService.requestKeyframe(sessionId)
            if (!response.success) {
              console.warn('⚠️ HTTP 关键帧请求失败', {
                reason,
                message: response.message,
                error: response.errorMessage,
              })
            } else {
              console.log('🎯 HTTP 关键帧请求已发送', { reason })
            }
          } else {
            console.debug('🎯 SignalR 关键帧请求已发送', { reason })
          }
        } catch (error) {
          console.error('❌ 请求关键帧失败，尝试使用 HTTP 备用方案', error, { reason })
          try {
            const response = await streamingService.requestKeyframe(sessionId)
            if (!response.success) {
              console.warn('⚠️ HTTP 关键帧请求失败', {
                reason,
                message: response.message,
                error: response.errorMessage,
              })
            } else {
              console.log('🎯 HTTP 关键帧请求已发送', { reason })
            }
          } catch (httpError) {
            console.error('❌ HTTP 请求关键帧异常:', httpError, { reason })
          }
        } finally {
          pendingKeyframeRequestRef.current = false
        }
      }

      void sendKeyframeRequest()

      return true
    },
    [KEYFRAME_REQUEST_COOLDOWN_MS, webrtcSessionId]
  )

  // 向外暴露的手动刷新方法（请求关键帧）
  const refreshStream = useCallback(() => {
    const ok = requestKeyframe('manual-refresh')
    // 在已连接状态下，减少提示干扰，只在失败时显示简短提示
    if (!ok) {
      try {
        // 只在失败时显示简短提示，使用较短的显示时间
        toast({
          title: t('streaming.refresh.unavailableTitle', '无法刷新'),
          description: t('streaming.refresh.unavailableDesc', '当前会话不可用或仍在冷却中'),
          variant: 'destructive',
          duration: 2000, // 2秒后自动消失
        })
      } catch {
        // ignore toast failure in environments without i18n/toast
      }
    } else {
      // 成功时，如果已连接则不显示提示（避免干扰游戏），只在控制台记录
      if (isConnectedRef.current) {
        console.log('✅ 刷新请求已发送')
      } else {
        // 未连接时显示提示
      try {
        toast({
          title: t('streaming.refresh.sentTitle', '已发送刷新请求'),
          description: t('streaming.refresh.sentDesc', '请稍候，尝试恢复画面'),
            duration: 2000, // 2秒后自动消失
        })
      } catch {
        // ignore
        }
      }
    }
    return ok
  }, [requestKeyframe, t, toast])

  // 强制重置 ReorderQueue（用户手动或自动软恢复）
  const forceResetReorderQueue = useCallback(async (options?: { silent?: boolean }) => {
    const silent = options?.silent === true
    const sessionId = webrtcSessionIdRef.current || webrtcSessionId
    if (!sessionId) {
      console.warn('⚠️ 无法重置队列，缺少 SessionId')
      if (!silent) {
        try {
          toast({
            title: '无法重置队列',
            description: '当前会话不可用',
            variant: 'destructive',
            duration: 2000,
          })
        } catch {
          // ignore toast failure
        }
      }
      return false
    }

    if (!isStreamBoundRef.current) {
      console.warn('⚠️ 无法重置队列，会话尚未绑定远程流')
      if (!silent) {
        try {
          toast({
            title: '无法重置队列',
            description: '会话尚未绑定远程流',
            variant: 'destructive',
            duration: 2000,
          })
        } catch {
          // ignore toast failure
        }
      }
      return false
    }

    console.warn(silent ? '🔄 自动软恢复：重置 ReorderQueue + 等待 IDR' : '🔄 用户手动触发重置 ReorderQueue', {
      sessionId,
    })

    try {
      const success = await streamingHubService.forceResetReorderQueue(sessionId)
      if (success) {
        console.log('✅ 重置队列成功')
        if (!silent) {
          try {
            toast({
              title: '已重置视频队列',
              description: '正在请求关键帧恢复画面...',
              duration: 2000,
            })
          } catch {
            // ignore toast failure
          }
        }
        return true
      } else {
        console.warn('⚠️ 重置队列未成功')
        if (!silent) {
          try {
            toast({
              title: '重置队列失败',
              description: '请稍后重试',
              variant: 'destructive',
              duration: 2000,
            })
          } catch {
            // ignore toast failure
          }
        }
        return false
      }
    } catch (error) {
      console.error('❌ 重置队列异常:', error)
      if (!silent) {
        try {
          toast({
            title: '重置队列失败',
            description: '发生异常，请稍后重试',
            variant: 'destructive',
            duration: 2000,
          })
        } catch {
          // ignore toast failure
        }
      }
      return false
    }
  }, [webrtcSessionId, toast])

  forceResetReorderQueueRef.current = forceResetReorderQueue

  const resolveWebrtcSessionId = useCallback(() => {
    if (webrtcSessionIdRef.current) {
      return webrtcSessionIdRef.current
    }

    if (webrtcSessionId) {
      webrtcSessionIdRef.current = webrtcSessionId
      return webrtcSessionId
    }

    return null
  }, [webrtcSessionId])

  const resolveRemotePlaySessionId = useCallback(() => {
    if (remotePlaySessionIdRef.current) {
      return remotePlaySessionIdRef.current
    }

    if (remotePlaySessionId) {
      remotePlaySessionIdRef.current = remotePlaySessionId
      return remotePlaySessionId
    }

    return null
  }, [remotePlaySessionId])

  const handleStreamHealthCheck = useCallback(
    async (reason: string, context?: { forceNeutral?: boolean }) => {
      const streamSessionId = resolveRemotePlaySessionId()
      if (!streamSessionId) {
        return
      }

      if (!resolveWebrtcSessionId()) {
        return
      }

      const now = Date.now()
      if (healthCheckInFlightRef.current) {
        return
      }

      const forceNeutral = context?.forceNeutral ?? false

      if (now - lastHealthCheckAtRef.current < HEALTH_CHECK_COOLDOWN_MS) {
        const snapshot = lastStreamHealthRef.current
        if (snapshot && snapshot.frozen > snapshot.recovered) {
          // 冻结时不再自动请求关键帧，只记录最后活动时间用于节流
          lastVideoActivityRef.current = now
          return
        }

        if (forceNeutral) {
          // 冷却期内的 neutral 不再自动请求关键帧
          // 仅更新最后活动时间，避免短时间内重复触发
          lastVideoActivityRef.current = now
        }
        return
      }

      healthCheckInFlightRef.current = true
      try {
        const response = await streamingService.getStreamHealth(streamSessionId)
        if (!response.success || !response.data) {
          throw new Error(response.errorMessage || response.message || 'Unavailable stream health data')
        }

        lastHealthCheckAtRef.current = Date.now()
        const health = response.data
        const previous = lastStreamHealthRef.current
        
        // 计算增量值（基于之前存储的值）
        const deltaFrozen = previous ? Math.max(0, health.totalFrozenFrames - previous.frozen) : 0
        const deltaRecovered = previous ? Math.max(0, health.totalRecoveredFrames - previous.recovered) : 0
        
        lastStreamHealthRef.current = {
          frozen: health.totalFrozenFrames,
          recovered: health.totalRecoveredFrames,
        }

        const hasNewFreeze = deltaFrozen > 0
        const hasNewRecovery = deltaRecovered > 0

        if (hasNewFreeze || health.totalFrozenFrames > health.totalRecoveredFrames) {
          console.warn('⚠️ 流健康检测到画面冻结（已禁用自动关键帧请求）', {
            reason,
            totalFrozenFrames: health.totalFrozenFrames,
            totalRecoveredFrames: health.totalRecoveredFrames,
            deltaFrozenFrames: deltaFrozen,
          })

          // 不再自动请求关键帧，仅更新活动时间
          lastVideoActivityRef.current = Date.now()
          return
        }

        let lastHandled = false
        if (hasNewRecovery || (previous && health.totalRecoveredFrames > previous.recovered)) {
          console.log('✅ 流媒体帧已恢复', {
            reason,
            totalRecoveredFrames: health.totalRecoveredFrames,
            totalFrozenFrames: health.totalFrozenFrames,
            deltaRecoveredFrames: deltaRecovered,
          })
          lastHandled = true
          lastVideoActivityRef.current = Date.now()
        }

        if (!lastHandled && (health.totalFrozenFrames > 0 || forceNeutral)) {
          // 不再自动请求 neutral 关键帧，仅更新时间与 neutral 时间戳
          lastVideoActivityRef.current = Date.now()
          lastNeutralHealthKeyframeRef.current = now
        }
      } catch (error) {
        lastHealthCheckAtRef.current = Date.now()
        console.warn('⚠️ 获取流健康状态失败（已禁用自动关键帧回退）', error)
        if (error instanceof Error && /不存在或已结束/.test(error.message)) {
          remotePlaySessionIdRef.current = null
        }
        // 不再自动回退请求关键帧，仅更新活动时间
        lastVideoActivityRef.current = Date.now()
      } finally {
        healthCheckInFlightRef.current = false
      }
    },
    [
      HEALTH_CHECK_COOLDOWN_MS,
      resolveRemotePlaySessionId,
      resolveWebrtcSessionId,
      requestKeyframe,
      t,
      toast,
    ]
  )

  const resolveConfiguredTargetMs = useCallback((): number | null => {
    const pref = jitterBufferPreferenceRef.current
    if (isBrowserManagedJitterBuffer(pref)) {
      return null
    }
    if (pref.mode === 'adaptive') {
      return adaptiveJitterTargetRef.current.getTargetMs()
    }
    return resolveFixedClientTargetMs(pref)
  }, [])

  const applyReceiverLatencyHints = useCallback((receiver: RTCRtpReceiver, targetMs?: number | null) => {
    const anyReceiver = receiver as any
    const preferredTargetMs =
      targetMs === undefined ? resolveConfiguredTargetMs() : targetMs
    if (preferredTargetMs == null) {
      return
    }
    const preferredDelaySec = preferredTargetMs / 1000
    try {
      if ('playoutDelayHint' in anyReceiver) {
        anyReceiver.playoutDelayHint = preferredDelaySec
      }
      if ('jitterBufferTarget' in anyReceiver) {
        anyReceiver.jitterBufferTarget = preferredTargetMs
      }
      if ('jitterBufferDelayHint' in anyReceiver) {
        anyReceiver.jitterBufferDelayHint = preferredDelaySec
      }
    } catch (error) {
      console.warn('⚠️ 设置接收器延迟提示失败:', error)
    }
  }, [resolveConfiguredTargetMs])

  const reinforceLatencyHints = useCallback(
    (pc: RTCPeerConnection | null, targetMs?: number | null) => {
      if (!pc) return
      try {
        const nextTarget = targetMs === undefined ? resolveConfiguredTargetMs() : targetMs
        if (nextTarget == null) {
          return
        }
        // 远程游玩：音频硬压到 ~20ms。Chrome 默认音频 JB 往往远大于视频，会表现为「声音延后」
        const audioTarget = 20
        pc.getReceivers().forEach((receiver) => {
          const kind = receiver.track?.kind
          applyReceiverLatencyHints(
            receiver,
            kind === 'audio' ? audioTarget : nextTarget
          )
        })
      } catch (error) {
        console.warn('⚠️ 刷新接收器延迟提示失败:', error)
      }
    },
    [applyReceiverLatencyHints, resolveConfiguredTargetMs]
  )

  const loadJitterBufferPreference = useCallback(async () => {
    try {
      const response = await streamingService.getJitterBufferPreference()
      if (!response.success || !response.data) {
        return
      }
      const pref = normalizeJitterBufferPreference(response.data)
      jitterBufferPreferenceRef.current = pref
      adaptiveJitterTargetRef.current = createAdaptiveJitterTargetController({
        minMs: pref.minMs,
        maxMs: pref.maxMs,
        initialMs: Math.round((pref.minMs + pref.maxMs) / 2),
      })
      console.log('✅ 已加载 jitter buffer 偏好', pref)
    } catch (error) {
      console.warn('加载 jitter buffer 偏好失败，使用默认值', error)
      jitterBufferPreferenceRef.current = DEFAULT_JITTER_BUFFER_PREFERENCE
    }
  }, [])

  const stopStickProcessing = useCallback(() => {
    if (stickIntervalRef.current !== null) {
      clearInterval(stickIntervalRef.current)
      stickIntervalRef.current = null
    }
    stickSendNowRef.current = null
    stickProcessingActiveRef.current = false
    resetStickInput()
    lastSentRef.current = { leftX: 0, leftY: 0, rightX: 0, rightY: 0, l2: 0, r2: 0, timestamp: 0 }
  }, [resetStickInput])

  const collectConnectionStats = useCallback(async () => {
    if (!isStatsEnabledRef.current) {
      return
    }

    const peerConnection = peerConnectionRef.current
    if (!peerConnection) {
      return
    }

    try {
      const statsReport = await peerConnection.getStats()

      let totalInboundBytes = 0
      let totalOutboundBytes = 0
      let videoInboundBytes = 0
      let frameWidth: number | null = null
      let frameHeight: number | null = null
      let latencyMs: number | null = null
      let framesDecoded: number | null = null
      let jitterBufferDelay: number | null = null
      let jitterBufferEmittedCount: number | null = null
      let audioJitterBufferDelay: number | null = null
      let audioJitterBufferEmittedCount: number | null = null
      let rtpJitterMs: number | null = null
      let videoSsrc: number | null = null
      let packetsReceived: number | null = null
      let packetsLost: number | null = null
      let nackCount: number | null = null
      let pliCount: number | null = null
      let freezeCount: number | null = null
      let framesDropped: number | null = null
      let codec: string | null = null
      let selectedCandidateType: string | null = null
      let selectedCandidateProtocol: string | null = null
      let selectedLocalCandidateId: string | null = null
      let selectedRemoteCandidateId: string | null = null
      const candidateById = new Map<string, { candidateType?: string; protocol?: string }>()

      statsReport.forEach((report) => {
        const anyReport = report as any

        if (report.type === 'local-candidate' || report.type === 'remote-candidate') {
          candidateById.set(report.id, {
            candidateType: anyReport.candidateType,
            protocol: anyReport.protocol,
          })
        }

        if (report.type === 'inbound-rtp' && !report.isRemote) {
          const bytesReceived = typeof anyReport.bytesReceived === 'number' ? anyReport.bytesReceived : 0
          totalInboundBytes += bytesReceived

          if (anyReport.kind === 'video') {
            videoInboundBytes += bytesReceived
            if (typeof anyReport.ssrc === 'number') {
              videoSsrc = anyReport.ssrc
            }
            if (typeof anyReport.frameWidth === 'number') {
              frameWidth = anyReport.frameWidth
            }
            if (typeof anyReport.frameHeight === 'number') {
              frameHeight = anyReport.frameHeight
            }
            if (typeof anyReport.framesDecoded === 'number') {
              framesDecoded = anyReport.framesDecoded
            }
            if (typeof anyReport.jitterBufferDelay === 'number') {
              jitterBufferDelay = anyReport.jitterBufferDelay
            }
            if (typeof anyReport.jitterBufferEmittedCount === 'number') {
              jitterBufferEmittedCount = anyReport.jitterBufferEmittedCount
            }
            if (typeof anyReport.jitter === 'number') {
              rtpJitterMs = anyReport.jitter * 1000
            }
            if (typeof anyReport.packetsReceived === 'number') {
              packetsReceived = anyReport.packetsReceived
            }
            if (typeof anyReport.packetsLost === 'number') {
              packetsLost = anyReport.packetsLost
            }
            if (typeof anyReport.nackCount === 'number') {
              nackCount = anyReport.nackCount
            }
            if (typeof anyReport.pliCount === 'number') {
              pliCount = anyReport.pliCount
            }
            if (typeof anyReport.freezeCount === 'number') {
              freezeCount = anyReport.freezeCount
            }
            if (typeof anyReport.framesDropped === 'number') {
              framesDropped = anyReport.framesDropped
            }
          }

          if (anyReport.kind === 'audio') {
            if (typeof anyReport.jitterBufferDelay === 'number') {
              audioJitterBufferDelay = anyReport.jitterBufferDelay
            }
            if (typeof anyReport.jitterBufferEmittedCount === 'number') {
              audioJitterBufferEmittedCount = anyReport.jitterBufferEmittedCount
            }
          }
        }

        if (report.type === 'codec' && typeof anyReport.mimeType === 'string') {
          if ((anyReport.mimeType as string).toLowerCase().includes('video')) {
            codec = anyReport.mimeType
          }
        }

        if (report.type === 'outbound-rtp' && !report.isRemote) {
          const bytesSent = typeof anyReport.bytesSent === 'number' ? anyReport.bytesSent : 0
          totalOutboundBytes += bytesSent
        }

        if (report.type === 'candidate-pair' && anyReport.state === 'succeeded' && anyReport.nominated) {
          if (typeof anyReport.currentRoundTripTime === 'number') {
            latencyMs = anyReport.currentRoundTripTime * 1000
          }
          selectedLocalCandidateId = anyReport.localCandidateId ?? null
          selectedRemoteCandidateId = anyReport.remoteCandidateId ?? null
        }
      })

      if (selectedRemoteCandidateId && candidateById.has(selectedRemoteCandidateId)) {
        const remote = candidateById.get(selectedRemoteCandidateId)!
        selectedCandidateType = remote.candidateType ?? null
        selectedCandidateProtocol = remote.protocol ?? null
      } else if (selectedLocalCandidateId && candidateById.has(selectedLocalCandidateId)) {
        const local = candidateById.get(selectedLocalCandidateId)!
        selectedCandidateType = local.candidateType ?? null
        selectedCandidateProtocol = local.protocol ?? null
      }

      let fps: number | null = null
      const now = performance.now()
      const previous = previousStatsRef.current
      const presentFps =
        lowLatencyPresenterRef.current?.getPresentFps() ??
        presentFpsTrackerRef.current?.getFps() ??
        null

      if (framesDecoded !== null && previous !== null && previous.framesDecoded !== null) {
        const elapsedSeconds = (now - previous.timestamp) / 1000
        if (elapsedSeconds > 0) {
          const framesDiff = Math.max(0, framesDecoded - previous.framesDecoded)
          fps = framesDiff / elapsedSeconds
          if (!Number.isFinite(fps) || fps < 0) {
            fps = null
          }
        }
      }

      const currentTime = Date.now()
      const tenMinutesAgo = currentTime - 10 * 60 * 1000

      frameCountHistoryRef.current = frameCountHistoryRef.current.filter(
        (point) => point.timestamp >= tenMinutesAgo
      )

      if (fps !== null && Number.isFinite(fps) && fps >= 0) {
        frameCountHistoryRef.current.push({
          timestamp: currentTime,
          frameCount: fps,
        })
      }

      let streamingDurationMs: number | null = null
      if (streamingStartTimeRef.current !== null) {
        streamingDurationMs = Date.now() - streamingStartTimeRef.current
      }

      // SSRC 变化视为新流：丢弃旧基线，避免假延迟
      const previousForJitter =
        previous &&
        (previous.videoSsrc == null || videoSsrc == null || previous.videoSsrc === videoSsrc)
          ? {
              delay: previous.jitterBufferDelay,
              emitted: previous.jitterBufferEmittedCount,
            }
          : null

      const jitterResult = computeJitterBufferIntervalAvgMs(
        { delay: jitterBufferDelay, emitted: jitterBufferEmittedCount },
        previousForJitter
      )
      const jitterBufferMs = jitterResult.avgMs

      const previousForAudioJitter = previous
        ? {
            delay: previous.audioJitterBufferDelay,
            emitted: previous.audioJitterBufferEmittedCount,
          }
        : null
      const audioJitterResult = computeJitterBufferIntervalAvgMs(
        { delay: audioJitterBufferDelay, emitted: audioJitterBufferEmittedCount },
        previousForAudioJitter
      )
      const audioJitterBufferMs = audioJitterResult.avgMs

      if (!previous) {
        previousStatsRef.current = {
          timestamp: now,
          bytesReceived: totalInboundBytes,
          bytesSent: totalOutboundBytes,
          videoBytesReceived: videoInboundBytes,
          framesDecoded: framesDecoded ?? null,
          jitterBufferDelay: jitterResult.nextBaseline.delay,
          jitterBufferEmittedCount: jitterResult.nextBaseline.emitted,
          audioJitterBufferDelay: audioJitterResult.nextBaseline.delay,
          audioJitterBufferEmittedCount: audioJitterResult.nextBaseline.emitted,
          videoSsrc,
        }

        setConnectionStats((prev) => ({
          downloadKbps: prev?.downloadKbps ?? null,
          uploadKbps: prev?.uploadKbps ?? null,
          videoBitrateKbps: prev?.videoBitrateKbps ?? null,
          resolution:
            frameWidth !== null && frameHeight !== null
              ? { width: frameWidth, height: frameHeight }
              : prev?.resolution ?? null,
          latencyMs: latencyMs ?? prev?.latencyMs ?? null,
          jitterBufferMs,
          rtpJitterMs,
          fps: fps ?? prev?.fps ?? null,
          presentFps,
          streamingDurationMs: streamingDurationMs,
          frameCountHistory: [...frameCountHistoryRef.current],
          packetLossPct: prev?.packetLossPct ?? null,
          packetsLostDelta: prev?.packetsLostDelta ?? null,
          upstreamLossPct: upstreamStatsRef.current.lossPct,
          upstreamLostPackets: upstreamStatsRef.current.lostPackets,
          nackCountDelta: prev?.nackCountDelta ?? null,
          pliCountDelta: prev?.pliCountDelta ?? null,
          freezeCountDelta: prev?.freezeCountDelta ?? null,
          framesDroppedDelta: prev?.framesDroppedDelta ?? null,
          selectedCandidateType,
          selectedCandidateProtocol,
          codec,
        }))

        qualityStatsBaselineRef.current = {
          packetsReceived,
          packetsLost,
          nackCount,
          pliCount,
          freezeCount,
          framesDropped,
        }
        return
      }

      const elapsedSeconds = (now - previous.timestamp) / 1000
      if (elapsedSeconds <= 0) {
        return
      }

      const downloadDiff = Math.max(0, totalInboundBytes - previous.bytesReceived)
      const uploadDiff = Math.max(0, totalOutboundBytes - previous.bytesSent)
      const videoDiff = Math.max(0, videoInboundBytes - previous.videoBytesReceived)

      const downloadKbps = downloadDiff > 0 ? (downloadDiff * 8) / elapsedSeconds / 1000 : 0
      const uploadKbps = uploadDiff > 0 ? (uploadDiff * 8) / elapsedSeconds / 1000 : 0
      const videoBitrateKbps = videoDiff > 0 ? (videoDiff * 8) / elapsedSeconds / 1000 : 0

      const baseline = qualityStatsBaselineRef.current
      const delta = (cur: number | null, prev: number | null) =>
        cur != null && prev != null && cur >= prev ? cur - prev : null
      const packetsLostDelta = delta(packetsLost, baseline.packetsLost)
      const packetsReceivedDelta = delta(packetsReceived, baseline.packetsReceived)
      const packetsTotalDelta =
        packetsLostDelta != null && packetsReceivedDelta != null
          ? packetsLostDelta + packetsReceivedDelta
          : null
      const packetLossPct =
        packetsTotalDelta != null && packetsTotalDelta > 0 && packetsLostDelta != null
          ? (packetsLostDelta / packetsTotalDelta) * 100
          : null
      const nackCountDelta = delta(nackCount, baseline.nackCount)
      const pliCountDelta = delta(pliCount, baseline.pliCount)
      const freezeCountDelta = delta(freezeCount, baseline.freezeCount)
      const framesDroppedDelta = delta(framesDropped, baseline.framesDropped)
      qualityStatsBaselineRef.current = {
        packetsReceived,
        packetsLost,
        nackCount,
        pliCount,
        freezeCount,
        framesDropped,
      }

      previousStatsRef.current = {
        timestamp: now,
        bytesReceived: totalInboundBytes,
        bytesSent: totalOutboundBytes,
        videoBytesReceived: videoInboundBytes,
        framesDecoded: framesDecoded ?? previous.framesDecoded ?? 0,
        jitterBufferDelay: jitterResult.nextBaseline.delay,
        jitterBufferEmittedCount: jitterResult.nextBaseline.emitted,
        audioJitterBufferDelay: audioJitterResult.nextBaseline.delay,
        audioJitterBufferEmittedCount: audioJitterResult.nextBaseline.emitted,
        videoSsrc,
      }

      setConnectionStats((prev) => ({
        downloadKbps: Number.isFinite(downloadKbps) ? downloadKbps : prev?.downloadKbps ?? null,
        uploadKbps: Number.isFinite(uploadKbps) ? uploadKbps : prev?.uploadKbps ?? null,
        videoBitrateKbps: Number.isFinite(videoBitrateKbps) ? videoBitrateKbps : prev?.videoBitrateKbps ?? null,
        resolution:
          frameWidth !== null && frameHeight !== null
            ? { width: frameWidth, height: frameHeight }
            : prev?.resolution ?? null,
        latencyMs: latencyMs ?? prev?.latencyMs ?? null,
        jitterBufferMs,
        rtpJitterMs,
        fps: fps ?? prev?.fps ?? null,
        presentFps,
        streamingDurationMs: streamingDurationMs,
        frameCountHistory: [...frameCountHistoryRef.current],
        packetLossPct,
        packetsLostDelta,
        upstreamLossPct: upstreamStatsRef.current.lossPct,
        upstreamLostPackets: upstreamStatsRef.current.lostPackets,
        nackCountDelta,
        pliCountDelta,
        freezeCountDelta,
        framesDroppedDelta,
        selectedCandidateType,
        selectedCandidateProtocol,
        codec,
      }))

      catchUpVideoLatency(videoRef.current, jitterBufferMs)
      // 独立 Audio 元素不会跟视频 A/V 同步；JB 堆高时轻微加速追回，避免玩久了声音越来越晚
      remoteAudioControllerRef.current?.catchUpLatency(audioJitterBufferMs)
    } catch (error) {
      console.warn('获取 WebRTC 统计信息失败:', error)
    }
  }, [videoRef])

  const prepareDevice = useCallback(async (): Promise<boolean> => {
    if (!hostId) {
      return false
    }

    try {
      setConnectionState(t('streaming.connection.state.fetchingDevice'))
      const devicesResponse = await playStationService.getMyDevices()
      if (!devicesResponse.success || !devicesResponse.result) {
        throw new Error(t('streaming.connection.errors.fetchDeviceFailed'))
      }

      const device = devicesResponse.result.find((d) => d.hostId === hostId)
      if (!device) {
        throw new Error(t('streaming.connection.errors.deviceNotFound'))
      }

      // PSN 异地设备没有可探测的 IP，也无法预先知道在线状态：唤醒与加入由后端在创建会话时完成
      const isPsnRemote =
        device.connectionMode === 'PSN' ||
        (!device.ipAddress && typeof device.hostId === 'string' && /^[0-9a-fA-F]{64}$/.test(device.hostId))
      if (isPsnRemote) {
        isPsnDeviceRef.current = true
        setConnectionState(t('streaming.connection.state.connectingPsn'))
        return true
      }
      isPsnDeviceRef.current = false

      if (!device.ipAddress) {
        throw new Error(t('streaming.connection.errors.ipNotSet'))
      }

      const deviceIp = device.ipAddress

      setConnectionState(t('streaming.connection.state.checkingStatus'))
      let firstStatusCheck = await playStationService.discoverDevice(deviceIp, 5000).catch(() => {
        console.warn('首次状态查询失败，将在等待循环中继续查询...')
        return { success: false, result: null }
      })

      if (!firstStatusCheck.success || !firstStatusCheck.result) {
        console.warn('首次状态查询失败，重试一次...')
        await new Promise((resolve) => setTimeout(resolve, 1000))
        firstStatusCheck = await playStationService.discoverDevice(deviceIp, 5000).catch(() => {
          console.warn('首次状态查询重试也失败，将在等待循环中继续查询...')
          return { success: false, result: null }
        })
      }

      let needWaitForReady = false
      if (firstStatusCheck.success && firstStatusCheck.result) {
        const deviceStatus = firstStatusCheck.result.status?.toUpperCase() || ''
        console.log('设备当前状态:', deviceStatus)

        if (deviceStatus.includes('STANDBY')) {
          setConnectionState(t('streaming.connection.state.wakingUp'))

          const wakeResponse = await playStationService.wakeUpConsole(hostId)
          if (!wakeResponse.success || !wakeResponse.result) {
            throw new Error(t('streaming.connection.errors.wakeDeviceFailed'))
          }

          console.log('✅ 设备唤醒命令已发送，等待设备就绪...')
          needWaitForReady = true
        } else if (deviceStatus === 'OK' || deviceStatus.includes('READY') || deviceStatus.includes('AVAILABLE')) {
          console.log('✅ 设备已就绪，状态:', deviceStatus)
          return true
        } else {
          console.log('⚠️ 设备状态:', deviceStatus, '，等待设备就绪...')
          needWaitForReady = true
        }
      } else {
        console.log('⚠️ 首次状态查询失败，等待设备就绪...')
        needWaitForReady = true
      }

      if (needWaitForReady) {
        setConnectionState(t('streaming.connection.state.waitingReady'))
        const timeout = DEVICE_READY_TIMEOUT_MS
        const checkInterval = DEVICE_READY_CHECK_INTERVAL_MS
        const startTime = Date.now()

        console.log(`🔄 开始主动查询设备状态（最长等待 ${Math.floor(timeout / 1000)} 秒）...`)

        while (Date.now() - startTime < timeout) {
          try {
            const elapsed = Math.floor((Date.now() - startTime) / 1000)
            console.log(`📡 主动查询设备状态... (${elapsed}s)`)
            const statusResponse = (await Promise.race([
              playStationService.discoverDevice(deviceIp, 5000),
              new Promise((_, reject) => setTimeout(() => reject(new Error('查询超时')), 6000)),
            ]).catch((error) => {
              console.log(`⚠️ 设备状态查询超时或失败 (${elapsed}s):`, error)
              return { success: false, result: null }
            })) as any

            if (statusResponse.success && statusResponse.result) {
              const currentStatus = statusResponse.result.status?.toUpperCase() || ''
              console.log(`✅ 设备状态检查 (${elapsed}s):`, currentStatus)

              if (currentStatus === 'OK' || currentStatus.includes('READY') || currentStatus.includes('AVAILABLE')) {
                console.log('✅ 设备已就绪，状态:', currentStatus)
                return true
              } else {
                console.log(`⏳ 设备尚未就绪，当前状态: ${currentStatus}，继续等待...`)
              }
            } else {
              console.log(`⚠️ 设备状态查询失败 (${elapsed}s)，继续尝试...`)
            }
          } catch (queryError) {
            const elapsed = Math.floor((Date.now() - startTime) / 1000)
            console.log(`⚠️ 设备状态查询异常 (${elapsed}s):`, queryError, '，继续尝试...')
          }

          const elapsed = Math.floor((Date.now() - startTime) / 1000)
          setConnectionState(t('streaming.connection.state.waitingReadyWithTime', { seconds: elapsed }))

          if (Date.now() - startTime >= timeout) {
            break
          }

          await new Promise((resolve) => setTimeout(resolve, checkInterval))
        }

        const finalElapsed = Math.floor((Date.now() - startTime) / 1000)
        console.error(`❌ 设备就绪超时（${finalElapsed}秒）`)
        throw new Error(t('streaming.connection.errors.deviceReadyTimeout', { seconds: finalElapsed }))
      }

      return false
    } catch (error) {
      console.error('设备准备失败:', error)
      const errorMessage = error instanceof Error ? error.message : t('streaming.connection.errors.unknown')
      const normalizedErrorMessage = errorMessage.toLowerCase()
      // 更新连接状态，不再显示弹出提示
      if (normalizedErrorMessage.includes('timeout') || errorMessage.includes('超时')) {
        setConnectionState(t('streaming.connection.state.failed'))
        console.warn('设备准备超时:', errorMessage)
      } else {
        console.warn('设备准备遇到错误，但继续等待:', errorMessage)
      }
      return false
    }
  }, [hostId, t, toast])

  const setupKeyboardControl = useCallback(() => {
    if (keyboardCleanupRef.current) {
      keyboardCleanupRef.current()
      keyboardCleanupRef.current = null
    }

    const cleanup = createKeyboardHandler(
      async (buttonName: string, action: 'press' | 'release') => {
        console.log('🎮 键盘控制触发:', buttonName, action, {
          isConnected: controllerService.isConnected(),
          buttonName,
          action,
        })

        try {
          let retries = 0
          const maxRetries = 10
          while (!controllerService.isConnected() && retries < maxRetries) {
            await new Promise((resolve) => setTimeout(resolve, 100))
            retries++
          }

          if (!controllerService.isConnected()) {
            console.warn('⚠️ 控制器未就绪，但尝试发送按键:', buttonName, action)
          }

          console.log('📤 发送按钮命令:', buttonName, action)
          if (action === 'press') {
            await controllerService.sendButton(buttonName, 'press')
            console.log('✅ 按钮命令发送成功:', buttonName, 'press')
          } else {
            await controllerService.sendButton(buttonName, 'release')
            console.log('✅ 按钮命令发送成功:', buttonName, 'release')
          }
        } catch (error) {
          console.error('❌ 键盘控制失败:', error, '按钮:', buttonName, '动作:', action)
        }
      },
      {
        onLeftStickChange: (x: number, y: number) => {
          setKeyboardLeftStick(x, y)
        },
      }
    )

    keyboardCleanupRef.current = cleanup
    console.log('✅ 键盘控制已启用')
  }, [])

  const connectController = useCallback(
    async (sessionId: string) => {
      try {
        const stateUnsubscribe = controllerService.onStateChange((state) => {
          if (state.isConnected && !state.isConnecting) {
            console.log('✅ 控制器状态：已连接且就绪')
            if (!keyboardCleanupRef.current) {
              setupKeyboardControl()
            }
            stateUnsubscribe()
          }
        })

        await controllerService.connect(sessionId)
        console.log('✅ 控制器连接成功')

        if (controllerService.isConnected()) {
          console.log('✅ 控制器已就绪，立即启用键盘控制')
          setupKeyboardControl()
          stateUnsubscribe()
        } else {
          let waitCount = 0
          const maxWait = 20
          while (!controllerService.isConnected() && waitCount < maxWait) {
            await new Promise((resolve) => setTimeout(resolve, 100))
            waitCount++
          }

          if (controllerService.isConnected()) {
            console.log('✅ 控制器已就绪，启用键盘控制')
            setupKeyboardControl()
            stateUnsubscribe()
          } else {
            console.warn('⚠️ 控制器未完全就绪，但仍启用键盘控制（将自动重试）')
            setupKeyboardControl()
          }
        }
      } catch (error) {
        console.error('❌ 控制器连接失败:', error)
        // 控制器连接失败不影响串流，仅记录日志，不再显示弹出提示
        setupKeyboardControl()
      }
    },
    [setupKeyboardControl, t, toast]
  )

  const startStickProcessing = useCallback(() => {
    if (stickProcessingActiveRef.current) {
      return
    }

    stickProcessingActiveRef.current = true
    lastSentRef.current.timestamp = 0

    const readGamepadAxes = () => {
      try {
        const gamepads = navigator.getGamepads?.()
        if (!gamepads) {
          return
        }

        for (let i = 0; i < gamepads.length; i++) {
          const gamepad = gamepads[i]
          if (!gamepad) {
            continue
          }

          snapshotGamepadAxes(gamepad)
          break
        }
      } catch (error) {
        console.warn('⚠️ 读取手柄状态失败:', error)
      }
    }

    const sendLatest = () => {
      if (!isConnectedRef.current || !controllerService.isConnected()) {
        return
      }

      // 检查是否有虚拟摇杆激活或鼠标已锁定（即使没有实体手柄，虚拟摇杆/键鼠也应该能工作）
      const hasVirtualJoystickActive = virtualJoystickActiveState.left || virtualJoystickActiveState.right
      const hasPointerLocked = isPointerLocked()
      
      if ((!gamepadEnabledRef.current || !isGamepadEnabled) && !hasVirtualJoystickActive && !hasPointerLocked) {
        return
      }

      readGamepadAxes()

      const now = performance.now()
      const normalized = getNormalizedState()
      const lastSent = lastSentRef.current
      const stickDiff =
        Math.abs(normalized.leftX - lastSent.leftX) +
        Math.abs(normalized.leftY - lastSent.leftY) +
        Math.abs(normalized.rightX - lastSent.rightX) +
        Math.abs(normalized.rightY - lastSent.rightY)
      const triggerDiff = Math.abs(normalized.l2 - lastSent.l2) + Math.abs(normalized.r2 - lastSent.r2)
      const shouldHeartbeat = now - lastSent.timestamp >= MAX_HEARTBEAT_INTERVAL_MS
      // 虚拟摇杆激活时，应该持续发送，即使值变化很小（模拟真实摇杆的行为）
      const shouldSendSticks = hasVirtualJoystickActive || stickDiff > AXIS_DEADZONE || shouldHeartbeat
      const shouldSendTriggers = triggerDiff > TRIGGER_DEADZONE || shouldHeartbeat

      if (shouldSendSticks) {
        controllerService.sendSticks(normalized.leftX, normalized.leftY, normalized.rightX, normalized.rightY).catch((error) => {
          console.error('❌ 发送摇杆输入失败:', error)
        })
      }

      if (shouldSendTriggers) {
        controllerService.sendTriggers(normalized.l2, normalized.r2).catch((error) => {
          console.error('❌ 发送扳机压力失败:', error)
        })
      }

      if (shouldSendSticks || shouldSendTriggers) {
        lastSentRef.current = { ...normalized, timestamp: now }
      }
    }

    sendLatest()
    stickSendNowRef.current = sendLatest
    // 使用统一的发送间隔（8ms），移动端和PC端对齐
    stickIntervalRef.current = window.setInterval(sendLatest, SEND_INTERVAL_MS)
  }, [getNormalizedState, isGamepadEnabled, isPointerLocked])

  /**
   * 把某个按键推向"期望状态"。sendButton 只在 SignalR 断线时失败，此时保留 desired≠sent，重连后由定时器补发。
   * 服务端 SetButton 幂等，重复发送无副作用。
   */
  const flushGamepadButton = useCallback((name: string) => {
    const desired = gamepadButtonDesiredRef.current.get(name) ?? false
    const sent = gamepadButtonSentRef.current.get(name) ?? false
    if (desired === sent) return

    controllerService
      .sendButton(name, desired ? 'press' : 'release')
      .then(() => {
        gamepadButtonSentRef.current.set(name, desired)
      })
      .catch(() => {
        // 保留 desired≠sent，由补发定时器重试
      })
  }, [])

  const setGamepadButton = useCallback(
    (name: string, pressed: boolean) => {
      gamepadButtonDesiredRef.current.set(name, pressed)
      flushGamepadButton(name)
    },
    [flushGamepadButton]
  )

  const handleGamepadInput = useCallback(
    async (event: GamepadInputEvent) => {
      // 只检查基本连接状态，不强制要求 controllerService.isConnected()
      // 因为 sendButton 内部会处理连接状态检查和重连
      if (!isConnectedRef.current || !gamepadEnabledRef.current || !isGamepadEnabled) {
        return
      }

      try {
        if (event.buttonIndex !== undefined && event.buttonState) {
          const buttonIndex = event.buttonIndex
          const buttonState = event.buttonState
          const isPressed = buttonState.pressed
          const psButtonName = PS5_BUTTON_MAP[buttonIndex as GamepadButton]

          // L2/R2 只走模拟扳机；再发 Button 会把数字键锁死满行程，并在拖动时刷爆 Hub 队列
          if (buttonIndex === GamepadButton.LeftTrigger) {
            setTriggerPressure('l2', buttonState.value ?? 0)
          } else if (buttonIndex === GamepadButton.RightTrigger) {
            setTriggerPressure('r2', buttonState.value ?? 0)
          } else if (psButtonName && psButtonName !== 'l2' && psButtonName !== 'r2') {
            // 不等待发送完成；失败由期望/已发送状态对账后自动补发
            setGamepadButton(psButtonName, isPressed)
          } else if (buttonIndex >= 12 && buttonIndex <= 15) {
            const dpadMap: Record<number, string> = {
              12: 'up',
              13: 'down',
              14: 'left',
              15: 'right',
            }
            const dpadButton = dpadMap[buttonIndex]
            if (dpadButton) {
              setGamepadButton(dpadButton, isPressed)
            }
          }
        }

        if (event.axisIndex !== undefined && event.axisValue !== undefined) {
          handleGamepadAxis(event.axisIndex, event.axisValue)

          const now = performance.now()
          const normalized = getNormalizedState()
          const lastSent = lastSentRef.current
          const stickDiff =
            Math.abs(normalized.leftX - lastSent.leftX) +
            Math.abs(normalized.leftY - lastSent.leftY) +
            Math.abs(normalized.rightX - lastSent.rightX) +
            Math.abs(normalized.rightY - lastSent.rightY)
          const triggerDiff = Math.abs(normalized.l2 - lastSent.l2) + Math.abs(normalized.r2 - lastSent.r2)
          // 使用与发送逻辑相同的心跳间隔（MAX_HEARTBEAT_INTERVAL_MS）
          const shouldHeartbeat = now - lastSent.timestamp >= MAX_HEARTBEAT_INTERVAL_MS
          const shouldSendSticks = stickDiff > AXIS_DEADZONE || shouldHeartbeat
          const shouldSendTriggers = triggerDiff > TRIGGER_DEADZONE || shouldHeartbeat

          if (shouldSendSticks) {
            controllerService.sendSticks(normalized.leftX, normalized.leftY, normalized.rightX, normalized.rightY).catch((error) => {
              console.error('❌ 发送摇杆输入失败:', error)
            })
          }

          if (shouldSendTriggers) {
            controllerService.sendTriggers(normalized.l2, normalized.r2).catch((error) => {
              console.error('❌ 发送扳机压力失败:', error)
            })
          }

          if (shouldSendSticks || shouldSendTriggers) {
            lastSentRef.current = { ...normalized, timestamp: now }
          }
        }
      } catch (error) {
        console.error('❌ 手柄输入处理失败:', error)
      }
    },
    [getNormalizedState, isGamepadEnabled, setTriggerPressure, setGamepadButton]
  )

  const disconnect = useCallback(() => {
    if (connectAbortRef.current) {
      connectAbortRef.current.abort()
      connectAbortRef.current = null
    }
    streamingHubService.onPsnConnectProgress = undefined

    stopStickProcessing()
    gamepadEnabledRef.current = false
    gamepadButtonDesiredRef.current.clear()
    gamepadButtonSentRef.current.clear()
    tearDownMouseRightStick()

    isStreamBoundRef.current = false
    hasVideoTrackRef.current = false

    if (videoOptimizeCleanupRef.current) {
      videoOptimizeCleanupRef.current()
      videoOptimizeCleanupRef.current = null
    }
    presentFpsTrackerRef.current?.stop()
    presentFpsTrackerRef.current = null

    if (remoteAudioControllerRef.current) {
      remoteAudioControllerRef.current.dispose()
      remoteAudioControllerRef.current = null
    }
    videoOnlyStreamRef.current = null
    audioOnlyStreamRef.current = null

    if (keyframeMonitorIntervalRef.current !== null) {
      window.clearInterval(keyframeMonitorIntervalRef.current)
      keyframeMonitorIntervalRef.current = null
    }
    lastVideoActivityRef.current = 0
    lastDecodedFrameCountRef.current = null
    lastPlaybackPositionRef.current = null
    lastKeyframeRequestRef.current = 0
    pendingKeyframeRequestRef.current = false
    initialKeyframeRequestedRef.current = false

    if (keyboardCleanupRef.current) {
      keyboardCleanupRef.current()
      keyboardCleanupRef.current = null
    }

    controllerService.disconnect().catch(() => {})
    // ✅ 清理 ICE Restart 相关资源
    if (typeof window !== 'undefined') {
      // 清理会在组件卸载时自动处理
    }
    
    // ✅ 清理 ICE Restart 相关资源
    if (iceRestartTimeoutRef.current !== null) {
      window.clearTimeout(iceRestartTimeoutRef.current)
      iceRestartTimeoutRef.current = null
    }
    
    // ✅ 清理 SignalR 事件监听（SessionDisconnected 由独立 useEffect 管理）
    streamingHubService.onIceRestartOffer = undefined
    streamingHubService.onIceRestartFailed = undefined
    
    streamingHubService.disconnect().catch(() => {})

    if (peerConnectionRef.current) {
      peerConnectionRef.current.close()
      peerConnectionRef.current = null
    }

    previousStatsRef.current = null
    frameCountHistoryRef.current = []
    streamingStartTimeRef.current = null
    upstreamStatsRef.current = { lossPct: null, lostPackets: null }
    setConnectionStats(null)

    lowLatencyPresenterRef.current?.stop()
    lowLatencyPresenterRef.current = null

    if (videoRef.current) {
      videoRef.current.srcObject = null
      videoRef.current.style.opacity = '0'
      videoRef.current.style.pointerEvents = 'none'
    }

    const currentWebrtcSessionId = webrtcSessionId
    if (currentWebrtcSessionId) {
      setWebrtcSessionId(null)
      webrtcSessionIdRef.current = null
      streamingService
        .deleteSession(currentWebrtcSessionId)
        .then(() => {
          console.log('✅ WebRTC Session 已关闭')
        })
        .catch((error) => {
          console.error('❌ 关闭 WebRTC Session 失败:', error)
        })
    }

    const currentRemotePlaySessionId = remotePlaySessionId
    if (currentRemotePlaySessionId) {
      setRemotePlaySessionId(null)
      apiRequest(`/playstation/stop-session?sessionId=${encodeURIComponent(currentRemotePlaySessionId)}`, {
        method: 'POST',
      })
        .then(() => {
          console.log('✅ Remote Play Session 已关闭')
        })
        .catch((error) => {
          console.error('❌ 关闭 Remote Play Session 失败:', error)
        })
    }

    setIsConnected(false)
    isConnectedRef.current = false
    setIsConnecting(false)
    setConnectionState(t('streaming.connection.state.disconnected'))
    // 断开连接时，重置错误回调标志和卡顿状态
    hasTriggeredErrorCallbackRef.current = false
    setIsStalling(false)
  }, [remotePlaySessionId, stopStickProcessing, t, videoRef, webrtcSessionId])

  const connect = useCallback(async (options?: ConnectOptions) => {
    // onClick 等处直接把 connect 当回调时，参数是事件对象，这里只认字符串
    const reuseRemotePlaySessionId =
      typeof options?.reuseRemotePlaySessionId === 'string' ? options.reuseRemotePlaySessionId : undefined
    const isRebuild = !!reuseRemotePlaySessionId

    if (!isRebuild) {
      if (!hostId) {
        toast({
          title: t('common.error'),
          description: t('streaming.connection.errors.missingDeviceInfo'),
          variant: 'destructive',
        })
        return
      }

      if (isConnecting || isConnected) {
        return
      }

      if (!hasAttemptedInitialConnectRef.current) {
        hasAttemptedInitialConnectRef.current = true
      }

      setIsConnecting(true)
      setConnectionState(t('streaming.connection.state.connecting'))
      connectAbortRef.current?.abort()
      connectAbortRef.current = new AbortController()
    }

    // Safari：必须在任何 await 之前同步触发 audio.play()，否则后续独立音轨会被自动播放策略静音
    if (!remoteAudioControllerRef.current) {
      remoteAudioControllerRef.current = createRemoteAudioController()
    }
    void remoteAudioControllerRef.current.unlock()
    // 先加载 JB 策略，避免首帧用 browser 默认
    await loadJitterBufferPreference()

    // 重建模式：保留 PS5 会话和旧连接，新连接绑定到串流后再关闭旧连接
    const previousPeerConnection = isRebuild ? peerConnectionRef.current : null
    const previousWebrtcSessionId = isRebuild ? webrtcSessionIdRef.current : null
    if (isRebuild) {
      isStreamBoundRef.current = false
      hasVideoTrackRef.current = false
      initialKeyframeRequestedRef.current = false
      // 无缝重建：先别清掉旧 srcObject，等新流有帧再切换
      seamlessRebuildRef.current = true
      pendingVideoSwapRef.current = null
    }

    try {
      let sessionId: string
      if (reuseRemotePlaySessionId) {
        sessionId = reuseRemotePlaySessionId
        remotePlaySessionIdRef.current = sessionId
      } else {
      const deviceReady = await prepareDevice()
      if (!deviceReady) {
        throw new Error(t('streaming.connection.errors.deviceNotReady'))
      }

      if (!hostId) {
        throw new Error(t('streaming.connection.errors.missingDeviceInfo'))
      }

      // PSN 建连步骤多：先连 StreamingHub，用进度推送更新状态，避免一直停在「创建会话」
      if (isPsnDeviceRef.current) {
        setConnectionState(t('streaming.connection.state.connectingPsn'))
        try {
          await streamingHubService.ensureConnected()
          streamingHubService.onPsnConnectProgress = (payload) => {
            const phase = typeof payload?.phase === 'string' ? payload.phase : ''
            const key = `streaming.connection.state.psnProgress.${phase}`
            const label = t(key)
            if (label && label !== key) {
              setConnectionState(label)
            }
          }
        } catch (hubError) {
          console.warn('⚠️ 提前连接 StreamingHub 失败，PSN 进度可能不可见:', hubError)
        }
      } else {
        setConnectionState(t('streaming.connection.state.creatingSession'))
      }

      let sessionResponse
      try {
        sessionResponse = await streamingService.startSession(
          hostId,
          connectAbortRef.current?.signal
        )
      } finally {
        streamingHubService.onPsnConnectProgress = undefined
      }
      console.log('会话创建响应:', sessionResponse)
      console.log('响应数据字段:', {
        success: sessionResponse.success,
        hasData: !!sessionResponse.data,
        hasResult: !!sessionResponse.result,
        data: sessionResponse.data,
        result: sessionResponse.result,
      })

      if (!sessionResponse.success) {
        throw new Error(
          resolveStreamingConnectError(t, {
            message: sessionResponse.errorMessage || sessionResponse.message,
            errorCode: sessionResponse.errorCode,
          })
        )
      }

      const sessionData = sessionResponse.data || sessionResponse.result
      if (!sessionData) {
        console.error('会话响应中没有 data 或 result 字段:', sessionResponse)
        throw new Error(t('streaming.connection.errors.sessionDataMissing'))
      }

      sessionId = sessionData.id || sessionData.Id || sessionData.sessionId || sessionData.session_id

      console.log('提取的 Session ID:', sessionId, '完整数据:', sessionData)

      setRemotePlaySessionId(sessionId)
      remotePlaySessionIdRef.current = sessionId

      if (!sessionId) {
        console.error('无法从响应中提取 Session ID，可用字段:', Object.keys(sessionData))
        throw new Error(t('streaming.connection.errors.sessionIdMissing'))
      }
      }

      // 尽早连上 StreamingHub，避免 PS5 断流通知因 Hub 未连接而丢失（PSN 已在 start-session 前连接）
      if (!isPsnDeviceRef.current) {
        void streamingHubService.ensureConnected().catch((error) => {
          console.warn('⚠️ 提前连接 StreamingHub 失败（可稍后重试）:', error)
        })
      }

      // 视频走 WebRTC RTP（浏览器硬解）；编码跟设备 streamType
      let configuredStreamType: string | undefined
      try {
        const devicesResponse = await playStationService.getMyDevices()
        const device = devicesResponse.result?.find((d) => d.hostId === hostId)
        const deviceId = device?.deviceId || device?.userDeviceId
        if (deviceId) {
          const settingsResponse = await playStationService.getDeviceSettings(deviceId)
          configuredStreamType = settingsResponse.data?.settings?.streamType
            ?? (device as { settings?: { streamType?: string } })?.settings?.streamType
        } else {
          configuredStreamType = (device as { settings?: { streamType?: string } })?.settings?.streamType
        }
      } catch (settingsError) {
        console.warn('⚠️ 读取设备编码配置失败，使用后端 LaunchOptions:', settingsError)
      }

      const preferredVideoCodec = await preferVideoCodecForSession(configuredStreamType)
      console.log('✅ 视频路径: RTP + canvas', {
        preferredVideoCodec,
      })

      const offerResponse = await streamingService.createOffer({
        remotePlaySessionId: sessionId,
        preferLanCandidates: isLikelyLan,
        ...(preferredVideoCodec ? { preferredVideoCodec } : {}),
      })
      console.log('Offer 响应:', offerResponse)

      if (!offerResponse.success) {
        throw new Error(
          offerResponse.errorMessage || offerResponse.message || t('streaming.connection.errors.offerCreateFailed')
        )
      }

      const offerData = offerResponse.data || offerResponse.result
      if (!offerData) {
        console.error('Offer 响应中没有 data 或 result 字段:', offerResponse)
        throw new Error(t('streaming.connection.errors.offerDataMissing'))
      }

      const { sessionId: webrtcSessionIdValue, sdp: offerSdp } = offerData
      setWebrtcSessionId(webrtcSessionIdValue)
      webrtcSessionIdRef.current = webrtcSessionIdValue

      // 默认的 STUN 服务器列表
      const defaultIceServers: RTCIceServer[] = [
        { urls: 'stun:stun.l.google.com:19302' },
      ]

      // 获取用户配置的 TURN 服务器 / Canvas 呈现开关
      let turnServers: RTCIceServer[] = []
      let forceUseTurn = false
      enableCanvasPresentRef.current = true
      try {
        const [turnConfigResponse, webrtcConfigResponse] = await Promise.all([
          streamingService.getTurnConfig(),
          streamingService.getWebRTCConfig(),
        ])
        if (turnConfigResponse.success && turnConfigResponse.data) {
          const turnConfig = turnConfigResponse.data
          
          // 调试：打印完整配置
          console.log('🛰️ 从后端获取到 TURN 配置原始数据:', {
            count: turnConfig.turnServers?.length || 0,
            servers: turnConfig.turnServers?.map((s: any) => ({
              url: s.url,
              hasUsername: !!s.username,
              hasCredential: !!s.credential,
            })) || [],
            forceUseTurn: turnConfig.forceUseTurn,
            hasForceUseTurn: 'forceUseTurn' in turnConfig,
          })
          
          if (turnConfig.turnServers && turnConfig.turnServers.length > 0) {
            turnServers = turnConfig.turnServers
              .filter((server) => server.url) // 过滤掉没有 URL 的服务器
              .map((server) => {
                const iceServer: RTCIceServer = {
                  urls: server.url!,
                }
                if (server.username) {
                  iceServer.username = server.username
                }
                if (server.credential) {
                  iceServer.credential = server.credential
                }
                return iceServer
              })
            console.log('✅ 加载了用户配置的 TURN 服务器:', turnServers.length, '个')
          }
          
          // 检查是否强制使用 TURN
          if (turnConfig.forceUseTurn === true) {
            forceUseTurn = true
            if (turnServers.length === 0) {
              console.warn('⚠️ 启用了强制使用 TURN，但未配置 TURN 服务器')
            } else {
              console.log('🔒 强制使用 TURN 服务器（仅 relay 候选地址）')
            }
          } else {
            console.log('ℹ️ 未启用强制使用 TURN，将使用所有候选地址类型 (forceUseTurn:', turnConfig.forceUseTurn, ')')
          }
        }

        if (webrtcConfigResponse.success && webrtcConfigResponse.data) {
          enableCanvasPresentRef.current = webrtcConfigResponse.data.enableCanvasPresent ?? true
          console.log('🎨 Canvas 低延迟呈现:', enableCanvasPresentRef.current ? '启用' : '关闭')
        }
      } catch (error) {
        console.warn('⚠️ 获取 TURN / WebRTC 配置失败，使用默认配置:', error)
      }

      // 合并 STUN 和 TURN 服务器配置
      // TURN 服务器优先，因为它们在 NAT 穿透方面更可靠
      const iceServers: RTCIceServer[] = [...turnServers, ...defaultIceServers]

      // 确定 ICE 传输策略
      const iceTransportPolicy: RTCIceTransportPolicy = forceUseTurn && turnServers.length > 0 ? 'relay' : 'all'

      console.log('🔧 RTCPeerConnection 配置:', {
        iceServers: iceServers.map((s) => ({
          urls: s.urls,
          username: s.username ? '***' : undefined,
          credential: s.credential ? '***' : undefined,
        })),
        iceCandidatePoolSize: isLikelyLan ? 1 : 4,
        bundlePolicy: 'max-bundle',
        rtcpMuxPolicy: 'require',
        iceTransportPolicy,
        forceUseTurn,
      })

      const peerConnection = new RTCPeerConnection({
        iceServers,
        iceCandidatePoolSize: isLikelyLan ? 1 : 4,
        bundlePolicy: 'max-bundle',
        rtcpMuxPolicy: 'require',
        iceTransportPolicy,
      })
      
      // DataChannel：keepalive ping/pong
      peerConnection.ondatachannel = (event) => {
        const channel = event.channel
        console.log('📡 收到 DataChannel:', {
          label: channel.label,
          id: channel.id,
          readyState: channel.readyState,
        })

        if (channel.label === 'keepalive') {
          channel.onopen = () => {
            console.log('✅ Keepalive DataChannel 已打开，准备接收 PING 并发送 PONG')
          }

          channel.onclose = () => {
            console.warn('⚠️ Keepalive DataChannel 已关闭')
          }

          channel.onerror = (error) => {
            console.warn('⚠️ Keepalive DataChannel 错误:', error)
          }

          channel.onmessage = (msgEvent) => {
            try {
              if (msgEvent.data instanceof ArrayBuffer) {
                const buffer = new Uint8Array(msgEvent.data)
                if (buffer.length > 0 && buffer[0] === 0x01) {
                  try {
                    channel.send(new Uint8Array([0x02]).buffer)
                  } catch (error) {
                    console.warn('⚠️ 发送 PONG 失败:', error)
                  }
                }
              }
            } catch (error) {
              console.warn('⚠️ 处理 keepalive DataChannel 消息时出错:', error)
            }
          }
          return
        }
      }

      console.log('✅ RTCPeerConnection 已创建:', {
        connectionState: peerConnection.connectionState,
        iceConnectionState: peerConnection.iceConnectionState,
        signalingState: peerConnection.signalingState,
        iceGatheringState: peerConnection.iceGatheringState,
      })

      try {
        const currentConfig = peerConnection.getConfiguration()
        peerConnection.setConfiguration({
          ...currentConfig,
          sdpSemantics: 'unified-plan',
        } as RTCConfiguration)
      } catch (configError) {
        console.debug('⚠️ 设置 sdpSemantics 失败，使用默认值', configError)
      }

      peerConnectionRef.current = peerConnection
      reinforceLatencyHints(peerConnection)

      const receivedTracks: { video?: MediaStreamTrack; audio?: MediaStreamTrack } = {}
      const safariLike = isSafariLike()

      if (!remoteAudioControllerRef.current) {
        remoteAudioControllerRef.current = createRemoteAudioController()
        void remoteAudioControllerRef.current.unlock()
      }

      peerConnection.ontrack = (event) => {
        console.log('📺 收到媒体轨道:', event.track.kind, event.streams)
        console.log('📺 轨道详情:', {
          kind: event.track.kind,
          id: event.track.id,
          enabled: event.track.enabled,
          readyState: event.track.readyState,
          streamsCount: event.streams?.length || 0,
          streamIds: event.streams?.map((s) => s.id) ?? [],
          receiver: event.receiver,
          safariLike,
        })

        // 音轨立刻用 20ms，避免先套上视频 JB 目标再被纠正
        applyReceiverLatencyHints(
          event.receiver,
          event.track.kind === 'audio' ? 20 : undefined
        )
        reinforceLatencyHints(peerConnection)

        // Safari 自动播放策略对独立 <audio> 很严；Safari 走 video 内嵌音频保底有声。
        // 其他浏览器：video 仅视频轨 + 独立 audio，打断 A/V 同步延迟。
        const useInlineAudioOnVideo = safariLike

        if (event.track.kind === 'video') {
          receivedTracks.video = event.track
          hasVideoTrackRef.current = true

          // 始终用“仅含当前 live 轨”的新 MediaStream，避免重建后旧 ended 轨占着第一条导致黑屏
          const freshVideoStream = new MediaStream([event.track])
          if (useInlineAudioOnVideo && audioOnlyStreamRef.current) {
            audioOnlyStreamRef.current.getAudioTracks().forEach((audioTrack) => {
              if (audioTrack.readyState === 'live') {
                freshVideoStream.addTrack(audioTrack)
              }
            })
          }

          const applyFreshVideoStream = () => {
            videoOnlyStreamRef.current = freshVideoStream
            const video = videoRef.current
            if (!video) return
            if (video.srcObject !== freshVideoStream) {
              video.srcObject = freshVideoStream
            }
            video.muted = !useInlineAudioOnVideo
            if (useInlineAudioOnVideo) {
              video.volume = 1
            }
            void video.play().catch(() => undefined)
          }

          if (seamlessRebuildRef.current && videoRef.current?.srcObject) {
            const swapPromise = waitForMediaStreamFrame(freshVideoStream, { timeoutMs: 4500 }).then((ok) => {
              applyFreshVideoStream()
              seamlessRebuildRef.current = false
              if (ok) {
                console.log('✅ 无缝重建：新视频首帧已就绪，已切换画面')
              } else {
                console.warn('⚠️ 等待新视频首帧超时，仍切换到新流')
              }
            })
            pendingVideoSwapRef.current = swapPromise
          } else {
            applyFreshVideoStream()
          }

          if (isStreamBoundRef.current) {
            if (!initialKeyframeRequestedRef.current) {
              if (requestKeyframe('initial-video-track')) {
                initialKeyframeRequestedRef.current = true
              }
            }
          } else {
            console.debug('⚠️ 已收到视频轨道，但会话尚未完成绑定，等待后续触发关键帧请求', {
              trackId: event.track.id,
            })
          }
        } else if (event.track.kind === 'audio') {
          receivedTracks.audio = event.track
          // 音频同样使用全新流，避免挂着旧 ended 轨
          audioOnlyStreamRef.current = new MediaStream([event.track])

          if (useInlineAudioOnVideo) {
            if (videoOnlyStreamRef.current) {
              // 去掉旧音频轨后并入新轨
              videoOnlyStreamRef.current.getAudioTracks().forEach((old) => {
                videoOnlyStreamRef.current!.removeTrack(old)
              })
              videoOnlyStreamRef.current.addTrack(event.track)
              const video = videoRef.current
              if (video) {
                video.srcObject = videoOnlyStreamRef.current
                video.muted = false
                video.volume = 1
                void video.play().catch((error) => {
                  console.warn('⚠️ Safari 刷新音轨后播放失败:', error)
                })
              }
            }
            console.log('🎵 Safari：音频并入 video 流，确保可播放')
          } else {
            remoteAudioControllerRef.current?.attachStream(audioOnlyStreamRef.current)
            console.log('🎵 音频已绑定到独立 Audio 元素（与视频解耦）')
          }
        }

        const setupVideoStream = () => {
          // 无缝重建等待首帧期间：不要用尚未切换的流覆盖当前画面
          if (seamlessRebuildRef.current && pendingVideoSwapRef.current) {
            return !!videoRef.current?.srcObject
          }
          const mediaStream = videoOnlyStreamRef.current
          if (videoRef.current && mediaStream && mediaStream.getVideoTracks().length > 0) {
            const video = videoRef.current

            console.log('🎥 设置视频流:', {
              videoElement: video,
              streamId: mediaStream.id,
              tracks: mediaStream.getTracks().map((t) => ({
                kind: t.kind,
                id: t.id,
                enabled: t.enabled,
                readyState: t.readyState,
              })),
              hasVideo: !!receivedTracks.video,
              hasAudio: !!receivedTracks.audio,
              useInlineAudioOnVideo,
            })

            if (video.srcObject !== mediaStream) {
              video.srcObject = mediaStream
              console.log(useInlineAudioOnVideo ? '✅ 视频源已设置（含音频）' : '✅ 视频源已设置（无音频轨）')
            }

            return true
          }
          return false
        }

        const processVideoStream = (video: HTMLVideoElement) => {
          const mediaStream = videoOnlyStreamRef.current
          if (!mediaStream || mediaStream.getVideoTracks().length === 0) {
            console.error('❌ 媒体流不存在')
            return
          }

          const videoTracks = mediaStream.getVideoTracks()
          const audioTracks = mediaStream.getAudioTracks()
          console.log('🎥 视频轨道:', videoTracks.length, videoTracks.map((t) => ({ id: t.id, enabled: t.enabled, readyState: t.readyState })))
          console.log('🎵 流内音频轨道:', audioTracks.length)

          videoTracks.forEach((track) => {
            if (!track.enabled) {
              track.enabled = true
              console.log('✅ 已启用视频轨道:', track.id)
            }
          })
          audioTracks.forEach((track) => {
            if (!track.enabled) {
              track.enabled = true
            }
          })

          video.style.backgroundColor = '#000000'
          video.style.background = '#000000'
          video.style.display = 'block'
          video.style.visibility = 'visible'

          // 非 Safari：视频静音，声音走独立 Audio。Safari：video 出声。
          const shouldMuteVideo = !useInlineAudioOnVideo
          video.muted = shouldMuteVideo
          video.volume = shouldMuteVideo ? 0 : 1
          video.autoplay = true
          video.playsInline = true

          const handleLoadedMetadata = () => {
            console.log('✅ 视频元数据已加载，开始播放')
            if (shouldMuteVideo) {
              video.muted = true
            }
            video
              .play()
              .then(() => {
                console.log(shouldMuteVideo ? '✅ 视频播放成功（静音，音频已解耦）' : '✅ 视频播放成功（Safari 内嵌音频）')
                if (!shouldMuteVideo) {
                  video.muted = false
                  video.volume = 1
                }
              })
              .catch((error) => {
                console.error('❌ 视频播放失败:', error)
              })
            video.removeEventListener('loadedmetadata', handleLoadedMetadata)
          }

          video.addEventListener('loadedmetadata', handleLoadedMetadata)

          if (video.readyState >= 1) {
            handleLoadedMetadata()
          }

          if (event.track.kind === 'video' && receivedTracks.video) {
            if (videoOptimizeCleanupRef.current) {
              videoOptimizeCleanupRef.current()
              videoOptimizeCleanupRef.current = null
            }
            lowLatencyPresenterRef.current?.stop()
            lowLatencyPresenterRef.current = null
            presentFpsTrackerRef.current?.stop()
            presentFpsTrackerRef.current = null
            previousStatsRef.current = null

            const canvas = canvasRef?.current ?? null
            const videoTrack = event.track
            const tryCanvasPresent =
              enableCanvasPresentRef.current &&
              !!canvas &&
              canUseLowLatencyFramePresenter() &&
              videoTrack.readyState === 'live'

            const enableVideoElementFallback = () => {
              video.style.opacity = '1'
              video.style.pointerEvents = 'auto'
              video.style.zIndex = '1'
              if (mediaStream && video.srcObject !== mediaStream) {
                video.srcObject = mediaStream
              }
              presentFpsTrackerRef.current?.stop()
              presentFpsTrackerRef.current = createPresentFpsTracker(video)
              if (videoOptimizeCleanupRef.current) {
                videoOptimizeCleanupRef.current()
              }
              videoOptimizeCleanupRef.current = optimizeVideoForLowLatency(video, {
                enablePlaybackRateCatchUp: true,
                muteVideo: !useInlineAudioOnVideo,
              })
              if (useInlineAudioOnVideo) {
                video.muted = false
                video.volume = 1
              }
              video.playbackRate = 1.0
              video.defaultPlaybackRate = 1.0
              console.log('✅ 视频轨道已连接（video 回退路径）', {
                safariLike,
                useInlineAudioOnVideo,
                hasCanvas: !!canvas,
                canProcessor: canUseLowLatencyFramePresenter(),
              })
            }

            if (tryCanvasPresent && canvas) {
              void (async () => {
                try {
                  const presenter = await startLowLatencyFramePresenter({
                    track: videoTrack,
                    canvas,
                    maxQueue: 1,
                  })
                  if (!presenter.active) {
                    enableVideoElementFallback()
                    return
                  }

                  lowLatencyPresenterRef.current = presenter
                  // Canvas 呈现时 <video> 不会触发 playing，这里补记串流开始时间
                  if (streamingStartTimeRef.current === null) {
                    streamingStartTimeRef.current = Date.now()
                  }
                  video.style.opacity = '0'
                  video.style.pointerEvents = 'none'
                  if (useInlineAudioOnVideo && audioTracks.length > 0) {
                    const audioOnly = new MediaStream(audioTracks)
                    if (video.srcObject !== audioOnly) {
                      video.srcObject = audioOnly
                    }
                  } else if (video.srcObject) {
                    video.srcObject = null
                  }
                  videoOptimizeCleanupRef.current = optimizeVideoForLowLatency(video, {
                    enablePlaybackRateCatchUp: false,
                    muteVideo: !useInlineAudioOnVideo,
                  })
                  reinforceLatencyHints(peerConnection)
                  console.log('✅ 视频轨道已连接（自管 canvas / Worker Processor）', {
                    safariLike,
                    useInlineAudioOnVideo,
                  })
                } catch (error) {
                  console.warn('自管 canvas 启动失败，回退 video:', error)
                  enableVideoElementFallback()
                }
              })()
            } else {
              enableVideoElementFallback()
            }
          }

          if (event.track.kind === 'audio' && receivedTracks.audio) {
            console.log(useInlineAudioOnVideo ? '🎵 音频轨道已并入 video' : '🎵 音频轨道已连接（独立播放）')
          }

          if (!video.dataset.listenersSetup) {
            video.dataset.listenersSetup = 'true'

            video.addEventListener('loadedmetadata', () => {
              console.log('✅ 视频元数据已加载，尺寸:', video.videoWidth, 'x', video.videoHeight)
              const computedStyle = window.getComputedStyle(video)
              console.log('✅ 视频状态:', {
                readyState: video.readyState,
                paused: video.paused,
                muted: video.muted,
                currentTime: video.currentTime,
                srcObject: !!video.srcObject,
                display: computedStyle.display,
                visibility: computedStyle.visibility,
                opacity: computedStyle.opacity,
                width: video.videoWidth,
                height: video.videoHeight,
              })

              if (computedStyle.display === 'none') {
                console.warn('⚠️ 视频元素被隐藏，强制显示')
                video.style.display = 'block'
              }
              if (computedStyle.visibility === 'hidden') {
                console.warn('⚠️ 视频元素不可见，强制显示')
                video.style.visibility = 'visible'
              }
            })

            video.addEventListener('loadeddata', () => {
              console.log('✅ 视频数据已加载')
            })

            video.addEventListener('canplay', () => {
              console.log('✅ 视频可以播放')
              if (video.paused) {
                console.log('⚠️ 视频暂停中，尝试播放')
                video
                  .play()
                  .then(() => {
                    console.log('✅ canplay 事件后播放成功')
                  })
                  .catch((err) => {
                    console.error('❌ 自动播放失败:', err)
                  })
              }
            })

            video.addEventListener('canplaythrough', () => {
              console.log('✅ 视频可以流畅播放')
              if (video.paused) {
                console.log('⚠️ 视频暂停中，尝试播放（canplaythrough）')
                video
                  .play()
                  .then(() => {
                    console.log('✅ canplaythrough 事件后播放成功')
                  })
                  .catch((err) => {
                    console.error('❌ canplaythrough 播放失败:', err)
                  })
              }
            })

            video.addEventListener('playing', () => {
              console.log('✅ 视频开始播放')
              console.log('✅ 播放状态:', {
                paused: video.paused,
                currentTime: video.currentTime,
                duration: video.duration,
                videoWidth: video.videoWidth,
                videoHeight: video.videoHeight,
                srcObject: !!video.srcObject,
                display: window.getComputedStyle(video).display,
                visibility: window.getComputedStyle(video).visibility,
                opacity: window.getComputedStyle(video).opacity,
              })
              setIsConnecting(false)
              setIsConnected(true)
              isConnectedRef.current = true
              setConnectionState(t('streaming.connection.state.connected'))
              // 记录串流开始时间
              if (streamingStartTimeRef.current === null) {
                streamingStartTimeRef.current = Date.now()
              }
              // 连接成功，顶栏已显示状态，不再显示弹出提示
            })

            video.addEventListener('pause', () => {
              console.warn('⚠️ 视频已暂停')
            })

            video.addEventListener('waiting', () => {
              // Chrome 在低 jitter buffer 时 waiting 很常见，不立刻当卡死要关键帧
              console.warn('⚠️ 视频等待缓冲')
              if (video.paused) {
                console.log('🔄 视频暂停中，尝试恢复播放')
                video.play().catch((err) => {
                  console.error('❌ 恢复播放失败:', err)
                })
              }
            })

            video.addEventListener('stalled', () => {
              console.warn('⚠️ 视频加载停滞')
              if (video.paused) {
                console.log('🔄 视频停滞，尝试恢复播放')
                video.play().catch((err) => {
                  console.error('❌ 恢复播放失败:', err)
                })
              }
            })

            video.addEventListener('playing', () => {
              // 视频开始播放时，清除卡顿状态
              setIsStalling(false)
            })

            video.addEventListener('progress', () => {
              if (video.paused && video.readyState >= 2) {
                console.log('🔄 检测到缓冲数据，尝试播放')
                video.play().catch((err) => {
                  console.error('❌ 播放失败:', err)
                })
              }
            })

            video.addEventListener('error', (e) => {
              console.error('❌ 视频播放错误:', e, video.error)
              if (video.error) {
                console.error('❌ 视频错误详情:', {
                  code: video.error.code,
                  message: video.error.message,
                })
              }
            })
          }
        }

        // 仅在收到视频轨时绑定播放器；纯音频事件只处理独立 Audio 元素
        if (event.track.kind === 'video') {
          if (setupVideoStream()) {
            const video = videoRef.current!
            processVideoStream(video)
          } else {
            console.warn('⚠️ 视频元素尚未渲染，等待渲染...')
            let attempts = 0
            const maxAttempts = 20
            const checkInterval = setInterval(() => {
              attempts++
              if (setupVideoStream()) {
                clearInterval(checkInterval)
                const video = videoRef.current!
                processVideoStream(video)
              } else if (attempts >= maxAttempts) {
                clearInterval(checkInterval)
                console.error('❌ 等待视频元素超时')
              }
            }, 100)
          }
        }
      }

      let receivedCandidateTypes = new Set<string>()
      let hasRelayCandidate = false
      let hasSrflxCandidate = false
      let hasHostCandidate = false
      
      peerConnection.onicecandidate = async (event) => {
        if (event.candidate && webrtcSessionIdValue) {
          const candidateType = event.candidate.type || 'unknown'
          const candidateStr = event.candidate.candidate || ''
          
          // 原始 candidate 日志（用于排查 TURN / relay 是否正常生成）
          console.log('🧊 原始 ICE Candidate:', candidateStr)
          
          // 统计候选地址类型
          receivedCandidateTypes.add(candidateType)
          if (candidateType === 'relay') {
            hasRelayCandidate = true
            console.log('🌐 收到 TURN relay 候选地址（最稳定）:', {
              full: candidateStr,
              protocol: event.candidate.protocol,
              address: event.candidate.address,
              port: event.candidate.port,
              priority: event.candidate.priority,
            })
          } else if (candidateType === 'srflx') {
            hasSrflxCandidate = true
            console.log('📡 收到 STUN 服务器反射候选地址')
          } else if (candidateType === 'host') {
            hasHostCandidate = true
          }
          
          console.log('🧊 ICE Candidate 收到:', {
            candidate: candidateStr.substring(0, 80) + (candidateStr.length > 80 ? '...' : ''),
            type: candidateType,
            protocol: event.candidate.protocol,
            address: event.candidate.address,
            port: event.candidate.port,
            priority: event.candidate.priority,
            sdpMid: event.candidate.sdpMid,
            sdpMLineIndex: event.candidate.sdpMLineIndex,
            summary: {
              hasRelay: hasRelayCandidate,
              hasSrflx: hasSrflxCandidate,
              hasHost: hasHostCandidate,
            },
          })
          
          try {
            await streamingService.sendICECandidate({
              sessionId: webrtcSessionIdValue,
              candidate: event.candidate.candidate,
              sdpMid: event.candidate.sdpMid,
              sdpMLineIndex: event.candidate.sdpMLineIndex,
            })
            console.log('✅ ICE Candidate 已发送')
          } catch (error) {
            console.error('❌ 发送 ICE Candidate 失败:', error)
          }
        } else if (!event.candidate) {
          console.log('🧊 ICE Candidate gathering 完成', {
            receivedTypes: Array.from(receivedCandidateTypes),
            hasRelay: hasRelayCandidate,
            hasSrflx: hasSrflxCandidate,
            hasHost: hasHostCandidate,
            recommendation: !hasRelayCandidate && !hasSrflxCandidate 
              ? '⚠️ 只有 host 候选地址，多层 NAT 环境下可能连接不稳定'
              : hasRelayCandidate 
              ? '✅ 有 TURN relay 候选地址，连接应该更稳定'
              : hasSrflxCandidate 
              ? '⚠️ 有 STUN 反射候选地址，但无 TURN，多层 NAT 可能有问题'
              : '✅ 候选地址收集完成',
          })
        }
      }

      peerConnection.onconnectionstatechange = () => {
        const state = peerConnection.connectionState
        const iceState = peerConnection.iceConnectionState
        const signalingState = peerConnection.signalingState
        const iceGatheringState = peerConnection.iceGatheringState
        
        console.log('🔌 WebRTC 连接状态变化:', {
          connectionState: state,
          iceConnectionState: iceState,
          signalingState: signalingState,
          iceGatheringState: iceGatheringState,
          timestamp: new Date().toISOString(),
        })
        
        const localizedState =
          state === 'connected'
            ? t('streaming.connection.state.connected')
            : state === 'connecting'
            ? t('streaming.connection.state.connecting')
            : state === 'disconnected' || state === 'closed'
            ? t('streaming.connection.state.disconnected')
            : state === 'failed'
            ? t('streaming.connection.state.failed')
            : state
        setConnectionState(localizedState)
        
        if (state === 'connected') {
          console.log('✅ WebRTC 连接已建立', {
            iceConnectionState: iceState,
            signalingState: signalingState,
          })
          reinforceLatencyHints(peerConnection)
          setIsConnecting(false)
          setIsConnected(true)
          isConnectedRef.current = true
          // 连接成功，重置错误回调标志
          hasTriggeredErrorCallbackRef.current = false

          const playCheckInterval = setInterval(() => {
            if (videoRef.current && videoRef.current.paused && videoRef.current.srcObject) {
              const video = videoRef.current
              const stream = video.srcObject as MediaStream
              if (stream && stream.getTracks().length > 0 && video.readyState >= 2) {
                console.log('🔄 定期检查：视频暂停，尝试播放')
                video.muted = true
                video
                  .play()
                  .then(() => {
                    console.log('✅ 定期检查播放成功')
                    clearInterval(playCheckInterval)
                    setTimeout(() => {
                      video.muted = false
                      console.log('🔊 已取消静音（定期检查）')
                    }, 300)
                  })
                  .catch((err) => {
                    console.warn('⚠️ 定期检查播放失败:', err)
                  })
              }
            } else if (videoRef.current && !videoRef.current.paused) {
              clearInterval(playCheckInterval)
            }
          }, 1000)

          setTimeout(() => {
            clearInterval(playCheckInterval)
          }, 10000)

          if (videoRef.current && videoRef.current.srcObject) {
            const video = videoRef.current
            const stream = video.srcObject as MediaStream
            console.log('📹 连接建立后检查视频状态:', {
              hasStream: !!stream,
              tracks: stream?.getTracks().length || 0,
              videoTracks: stream?.getVideoTracks().length || 0,
              audioTracks: stream?.getAudioTracks().length || 0,
              paused: video.paused,
              readyState: video.readyState,
            })

            if (video.paused && stream && stream.getTracks().length > 0) {
              console.log('⚠️ 视频暂停中，尝试播放')

              if (!video.muted) {
                video.muted = true
              }

              if (video.readyState >= 2) {
                video
                  .play()
                  .then(() => {
                    console.log('✅ 连接建立后播放成功')
                    setTimeout(() => {
                      video.muted = false
                      console.log('🔊 已取消静音')
                    }, 300)
                  })
                  .catch((err) => {
                    console.error('❌ 连接建立后播放失败:', err)
                  })
              } else {
                console.log('⚠️ 视频未准备好，等待 readyState >= 2 (当前:', video.readyState, ')')
              }
            }
          }
        } else if (state === 'disconnected') {
          // 短暂断线宽限期：留给 ICE Restart，不立刻宣告失败
          console.warn('⚠️ WebRTC temporarily disconnected; waiting for ICE recovery')
          if (!iceDisconnectedTimeRef.current) {
            iceDisconnectedTimeRef.current = Date.now()
          }
        } else if (state === 'failed' || state === 'closed') {
          if (peerConnectionRef.current !== peerConnection) {
            return
          }
          console.warn('⚠️ WebRTC 连接断开或失败:', {
            connectionState: state,
            iceConnectionState: iceState,
            signalingState: signalingState,
            iceGatheringState: iceGatheringState,
            timestamp: new Date().toISOString(),
          })
          
          let disconnectReason = ''
          if (iceState === 'failed' || state === 'failed') {
            disconnectReason = t('streaming.connection.errors.iceFailed', 'ICE 连接失败，可能是网络不可达或 TURN 服务器问题')
          } else if (state === 'closed') {
            disconnectReason = t('streaming.connection.errors.connectionClosed', '连接已关闭')
          }
          
          if (isConnectedRef.current && disconnectReason && onConnectionError && !hasTriggeredErrorCallbackRef.current) {
            hasTriggeredErrorCallbackRef.current = true
            onConnectionError(disconnectReason, { phase: 'stream' })
          }
          
          setIsConnected(false)
          isConnectedRef.current = false
          setIsConnecting(false)
        }
      }

      // ✅ ICE Restart 处理函数（使用 ref 存储状态，避免闭包问题）
      const handleIceRestart = async () => {
        if (!webrtcSessionIdRef.current) {
          console.warn('⚠️ 无法执行 ICE Restart：SessionId 为空')
          return
        }
        
        try {
          console.log('🔄 开始处理 ICE Restart...')
          
          // ✅ 方法1：尝试从后端获取待处理的 Offer
          const offer = await streamingHubService.getIceRestartOffer(webrtcSessionIdRef.current)
          
          if (offer) {
            console.log('✅ 收到 ICE Restart Offer，重新协商...')
            await handleIceRestartOffer(offer)
            return
          }
          
          // ✅ 方法2：如果后端没有待处理的 Offer，主动触发 ICE Restart
          const success = await streamingHubService.handleIceRestart(webrtcSessionIdRef.current)
          if (success) {
            // 等待后端创建新的 Offer
            setTimeout(async () => {
              const newOffer = await streamingHubService.getIceRestartOffer(webrtcSessionIdRef.current!)
              if (newOffer) {
                await handleIceRestartOffer(newOffer)
              }
            }, 1000)
          }
        } catch (error) {
          console.error('❌ ICE Restart 处理失败:', error)
        }
      }
      
      // ✅ 处理 ICE Restart Offer（在 PeerConnection 创建后定义，以便访问）
      const handleIceRestartOffer = async (offerSdp: string) => {
        const currentPeerConnection = peerConnectionRef.current
        if (!currentPeerConnection || !webrtcSessionIdRef.current) {
          console.warn('⚠️ 无法处理 ICE Restart Offer：PeerConnection 或 SessionId 为空')
          return
        }
        
        try {
          console.log('🔄 设置新的 ICE Restart Offer...')
          
          // ✅ 设置新的 remote description
          await currentPeerConnection.setRemoteDescription({
            type: 'offer',
            sdp: offerSdp,
          })
          
          // ✅ 创建新的 Answer
          const answer = await currentPeerConnection.createAnswer({
            offerToReceiveAudio: true,
            offerToReceiveVideo: true,
          })
          
          if (answer.sdp) {
            try {
              const optimizedSdp = optimizeSdpForLowLatency(answer.sdp, {
                preferLanCandidates: isLikelyLan,
              })
              if (optimizedSdp && optimizedSdp.length > 10) {
                answer.sdp = optimizedSdp
              }
            } catch (sdpError) {
              console.warn('SDP 优化出错，使用原始 SDP:', sdpError)
            }
          }
          
          await currentPeerConnection.setLocalDescription(answer)
          reinforceLatencyHints(currentPeerConnection)
          
          // ✅ 发送新的 Answer（使用浏览器规范化后的 localDescription）
          await streamingService.sendAnswer({
            sessionId: webrtcSessionIdRef.current,
            sdp: currentPeerConnection.localDescription?.sdp || answer.sdp || '',
            type: 'answer',
          })
          
          console.log('✅ ICE Restart Answer 已发送')
        } catch (error) {
          console.error('❌ 处理 ICE Restart Offer 失败:', error)
        }
      }
      
      // ✅ 更新 SignalR 事件监听，使用已定义的 handleIceRestartOffer
      streamingHubService.onIceRestartOffer = handleIceRestartOffer
      
      peerConnection.oniceconnectionstatechange = () => {
        const state = peerConnection.iceConnectionState
        const connectionState = peerConnection.connectionState
        const signalingState = peerConnection.signalingState
        const iceGatheringState = peerConnection.iceGatheringState
        
        console.log('🧊 ICE 连接状态变化:', {
          iceConnectionState: state,
          connectionState: connectionState,
          signalingState: signalingState,
          iceGatheringState: iceGatheringState,
        })
        
        if (state === 'connected' || state === 'completed') {
          console.log('✅ ICE 连接已建立:', state)
          reinforceLatencyHints(peerConnection)
          
          // ✅ 连接恢复，清除断开计时器和错误回调标志
          if (iceRestartTimeoutRef.current !== null) {
            window.clearTimeout(iceRestartTimeoutRef.current)
            iceRestartTimeoutRef.current = null
          }
          iceDisconnectedTimeRef.current = null
          hasTriggeredErrorCallbackRef.current = false
        } else if (state === 'failed') {
          console.error('❌ ICE 连接失败', {
            connectionState,
            signalingState,
            iceGatheringState,
          })
          
          // 如果之前已连接，现在失败，则触发错误回调（只触发一次）
          if (isConnectedRef.current && onConnectionError && !hasTriggeredErrorCallbackRef.current) {
            hasTriggeredErrorCallbackRef.current = true
            const reason = t('streaming.connection.errors.iceFailed', 'ICE 连接失败，可能是网络不可达或 TURN 服务器问题')
            onConnectionError(reason, { phase: 'stream' })
          }
          
          // ✅ 延迟后尝试 ICE Restart（避免短暂抖动）
          if (iceRestartTimeoutRef.current !== null) {
            window.clearTimeout(iceRestartTimeoutRef.current)
          }
          iceRestartTimeoutRef.current = window.setTimeout(() => {
            if (peerConnection.iceConnectionState === 'failed' || 
                peerConnection.iceConnectionState === 'disconnected') {
              console.log('🔄 ICE 连接持续失败，触发 ICE Restart')
              handleIceRestart()
            }
          }, 10000) // 10秒后触发
        } else if (state === 'disconnected') {
          console.warn('⚠️ ICE 连接已断开', {
            connectionState,
            signalingState,
            iceGatheringState,
            timestamp: new Date().toISOString(),
          })
          
          // ✅ 记录断开时间
          if (iceDisconnectedTimeRef.current === null) {
            iceDisconnectedTimeRef.current = Date.now()
          }
          
          // ✅ 如果连接刚建立就断开，可能是网络不稳定或 TURN 服务器问题
          if (connectionState === 'connected' || connectionState === 'connecting') {
            console.warn('⚠️ ICE 断开时连接仍处于活跃状态，可能是网络波动或 TURN 服务器不稳定')
          }
          
          // 如果之前已连接，现在断开，且持续超过一定时间，则触发错误回调（只触发一次）
          if (isConnectedRef.current && onConnectionError && !hasTriggeredErrorCallbackRef.current) {
            const disconnectedDuration = iceDisconnectedTimeRef.current ? Date.now() - iceDisconnectedTimeRef.current : 0
            // 如果断开超过 15 秒，认为连接异常
            if (disconnectedDuration >= 15000) {
              hasTriggeredErrorCallbackRef.current = true
              const reason = t('streaming.connection.errors.iceDisconnected', 'ICE 连接断开，可能是网络波动或 NAT 映射过期')
              onConnectionError(reason, { phase: 'stream' })
            }
          }
          
          // ✅ 延迟后尝试 ICE Restart（避免短暂抖动，disconnected 持续 > 10秒才触发）
          if (iceRestartTimeoutRef.current !== null) {
            window.clearTimeout(iceRestartTimeoutRef.current)
          }
          iceRestartTimeoutRef.current = window.setTimeout(() => {
            if (peerConnection.iceConnectionState === 'disconnected' || 
                peerConnection.iceConnectionState === 'failed') {
              const disconnectedDuration = iceDisconnectedTimeRef.current ? Date.now() - iceDisconnectedTimeRef.current : 0
              if (disconnectedDuration >= 10000) {
                console.log('🔄 ICE 连接持续断开超过 10 秒，触发 ICE Restart')
                handleIceRestart()
              }
            }
          }, 10000) // 10秒后触发
        } else if (state === 'checking') {
          console.log('🔄 ICE 连接检查中...', {
            connectionState,
            signalingState,
          })
          
          // ✅ 如果正在检查，清除断开计时器
          if (iceRestartTimeoutRef.current !== null) {
            window.clearTimeout(iceRestartTimeoutRef.current)
            iceRestartTimeoutRef.current = null
          }
          iceDisconnectedTimeRef.current = null
        }
      }

      peerConnection.onicegatheringstatechange = () => {
        const state = peerConnection.iceGatheringState
        console.log('🧊 ICE 收集状态变化:', {
          iceGatheringState: state,
          iceConnectionState: peerConnection.iceConnectionState,
        })
      }

      peerConnection.onsignalingstatechange = () => {
        const state = peerConnection.signalingState
        console.log('📡 信令状态变化:', {
          signalingState: state,
          connectionState: peerConnection.connectionState,
          iceConnectionState: peerConnection.iceConnectionState,
        })
      }

      await peerConnection.setRemoteDescription({
        type: 'offer',
        sdp: offerSdp,
      })

      const answer = await peerConnection.createAnswer({
        offerToReceiveAudio: true,
        offerToReceiveVideo: true,
      })

      if (answer.sdp) {
        try {
          const optimizedSdp = optimizeSdpForLowLatency(answer.sdp, {
            preferLanCandidates: isLikelyLan,
          })
          if (optimizedSdp && optimizedSdp.length > 10) {
            answer.sdp = optimizedSdp
          }
        } catch (sdpError) {
          console.warn('SDP 优化出错，使用原始 SDP:', sdpError)
        }
      }

      await peerConnection.setLocalDescription(answer)
      reinforceLatencyHints(peerConnection)

      const answerSdp =
        peerConnection.localDescription?.sdp || answer.sdp || ''
      await streamingService.sendAnswer({
        sessionId: webrtcSessionIdValue,
        sdp: answerSdp,
        type: 'answer',
      })

      // ✅ Answer 设置后，定期获取后端的 ICE candidate（特别是 TURN relay candidate）
      // 后端的 ICE gathering 可能在 Answer 设置后才完成
      let emptyResponseCount = 0
      const MAX_EMPTY_RESPONSES = 8 // trickle：允许更长的 TURN gathering
      const POLL_INTERVAL_MS = 1000 // 1 秒查询一次
      const MAX_POLL_DURATION_MS = 12000 // 最多查询 12 秒
      const seenCandidateKeys = new Set<string>()
      
      const checkBackendIceCandidates = async (): Promise<boolean> => {
        if (peerConnectionRef.current !== peerConnection) {
          return false
        }
        // 检查连接状态，如果已连接则无需继续查询
        if (peerConnection.iceConnectionState === 'connected' || peerConnection.iceConnectionState === 'completed') {
          console.log('✅ ICE 连接已建立，停止查询后端 Candidate')
          return false
        }
        
        if (peerConnection.connectionState === 'connected') {
          console.log('✅ WebRTC 连接已建立，停止查询后端 Candidate')
          return false
        }
        
        try {
          const response = await streamingService.getPendingIceCandidates(webrtcSessionIdValue)
          if (response.success && response.data) {
            const candidates = response.data.candidates || []
            if (candidates.length > 0) {
              emptyResponseCount = 0 // 重置空响应计数
              console.log('📥 收到后端 ICE Candidate:', candidates.length, '个', {
                candidates: candidates.map((c: { candidate: string; sdpMid: string | null; sdpMLineIndex: number | null }) => ({
                  candidate: c.candidate?.substring(0, 60) + '...',
                  sdpMid: c.sdpMid,
                  sdpMLineIndex: c.sdpMLineIndex,
                })),
              })
              // 使用 Set 去重，避免添加重复的 candidate
              const uniqueCandidates = new Map<string, typeof candidates[0]>()
              for (const candidate of candidates) {
                if (candidate.candidate) {
                  // 使用 candidate 字符串作为唯一键
                  const candidateKey = candidate.candidate.trim()
                  if (!uniqueCandidates.has(candidateKey)) {
                    uniqueCandidates.set(candidateKey, candidate)
                  } else {
                    console.debug('🔍 跳过重复的 candidate:', candidateKey.substring(0, 60) + '...')
                  }
                }
              }

              for (const [, candidate] of uniqueCandidates) {
                try {
                  if (candidate.candidate) {
                    const candidateStr = candidate.candidate.trim()
                    if (seenCandidateKeys.has(candidateStr)) {
                      continue
                    }
                    seenCandidateKeys.add(candidateStr)

                    const candidateObj: RTCIceCandidateInit = {
                      candidate: candidateStr,
                      sdpMid: candidate.sdpMid ?? null,
                      sdpMLineIndex: candidate.sdpMLineIndex ?? null,
                    }

                    await peerConnection.addIceCandidate(candidateObj)
                    console.log('✅ 已添加后端 ICE Candidate:', {
                      candidate: candidateStr.substring(0, 60) + '...',
                      type: candidateStr.includes('typ relay') ? 'relay' : 
                            candidateStr.includes('typ srflx') ? 'srflx' : 
                            candidateStr.includes('typ host') ? 'host' : 'unknown',
                      connectionState: peerConnection.connectionState,
                      iceConnectionState: peerConnection.iceConnectionState,
                    })
                  }
                } catch (error) {
                  // 检查错误是否是重复添加导致的（这是正常的）
                  const errorMessage = error instanceof Error ? error.message : String(error)
                  const isDuplicateError = errorMessage.includes('duplicate') || 
                                          errorMessage.includes('already been added') ||
                                          errorMessage.includes('already present')
                  
                  if (isDuplicateError) {
                    console.debug('ℹ️ Candidate 可能已存在（正常情况）:', candidate.candidate?.substring(0, 60) + '...')
                  } else {
                    console.warn('⚠️ 添加后端 ICE Candidate 失败:', {
                      candidate: candidate.candidate?.substring(0, 80) + '...',
                      error: errorMessage,
                      connectionState: peerConnection.connectionState,
                      iceConnectionState: peerConnection.iceConnectionState,
                      signalingState: peerConnection.signalingState,
                    })
                  }
                }
              }
              return true // 继续查询
            } else {
              emptyResponseCount++
              console.debug('📭 后端暂无待处理的 ICE Candidate', `(${emptyResponseCount}/${MAX_EMPTY_RESPONSES})`)
              
              // 如果连续多次空响应，停止查询
              if (emptyResponseCount >= MAX_EMPTY_RESPONSES) {
                console.log('✅ 连续空响应，停止查询后端 Candidate')
                return false
              }
              return true // 继续查询
            }
          } else {
            console.debug('⚠️ 获取后端 ICE Candidate API 调用失败:', response.errorMessage || response.message)
            return true // API 失败时继续查询
          }
        } catch (error) {
          console.warn('⚠️ 获取后端 ICE Candidate 异常:', error)
          return true // 异常时继续查询
        }
      }

      // 立即检查一次
      console.log('🔍 开始检查后端 ICE Candidate...')
      await checkBackendIceCandidates()

      // 然后每 1 秒检查一次，最多持续 8 秒（最多 8 次）
      let checkCount = 0
      const maxChecks = Math.floor(MAX_POLL_DURATION_MS / POLL_INTERVAL_MS)
      const startTime = Date.now()
      
      const backendCandidateCheckInterval = setInterval(async () => {
        // 检查是否超时
        if (Date.now() - startTime >= MAX_POLL_DURATION_MS) {
          clearInterval(backendCandidateCheckInterval)
          console.log('✅ 查询后端 ICE Candidate 超时，已检查', checkCount, '次')
          return
        }
        
        checkCount++
        console.debug(`🔍 检查后端 ICE Candidate (${checkCount}/${maxChecks})...`)
        const shouldContinue = await checkBackendIceCandidates()
        
        if (!shouldContinue) {
          clearInterval(backendCandidateCheckInterval)
          console.log('✅ 停止检查后端 ICE Candidate（已检查', checkCount, '次）')
        }
      }, POLL_INTERVAL_MS)

      setTimeout(() => {
        clearInterval(backendCandidateCheckInterval)
        console.log('✅ 查询后端 ICE Candidate 超时，已检查', checkCount, '次')
      }, MAX_POLL_DURATION_MS)

      const connectResponse = await streamingService.connectToRemotePlaySession(webrtcSessionIdValue, sessionId)
      if (!connectResponse.success) {
        throw new Error(
          connectResponse.errorMessage ||
            connectResponse.message ||
            t('streaming.connection.errors.connectRemotePlayFailed')
        )
      }

      isStreamBoundRef.current = true
      console.log('🔗 WebRTC 会话已绑定远程流')

      if (isRebuild) {
        // 等新画面切上去后再关旧连接，避免旧轨 ended 时黑一下
        if (pendingVideoSwapRef.current) {
          await pendingVideoSwapRef.current
          pendingVideoSwapRef.current = null
        }
        retirePeerConnection(previousPeerConnection, previousWebrtcSessionId)
        lastDecodedFrameCountRef.current = null
        lastPlaybackPositionRef.current = null
        lastVideoActivityRef.current = Date.now()
        seamlessRebuildRef.current = false
        console.log('✅ WebRTC 连接已重建（PS5 会话保持不变）')
        if (hasVideoTrackRef.current && !initialKeyframeRequestedRef.current) {
          if (requestKeyframe('post-rebuild-initial-video')) {
            initialKeyframeRequestedRef.current = true
          }
        }
        return
      }

      if (hasVideoTrackRef.current && !initialKeyframeRequestedRef.current) {
        console.log('📡 会话绑定完成，补发初始关键帧请求')
        if (requestKeyframe('post-bind-initial-video')) {
          initialKeyframeRequestedRef.current = true
        }
      }

      console.log('🎮 准备连接控制器，Session ID:', sessionId)
      await connectController(sessionId)

      gamepadEnabledRef.current = true
      console.log('✅ 手柄输入已启用')

      setIsConnected(true)
      isConnectedRef.current = true
      setIsConnecting(false)
      setConnectionState(t('streaming.connection.state.connected'))
      // 连接成功，重置错误回调标志
      hasTriggeredErrorCallbackRef.current = false
      console.log('✅ 连接状态已设置为已连接')

      startStickProcessing()
    } catch (error) {
      const aborted =
        (error instanceof DOMException && error.name === 'AbortError') ||
        (error instanceof Error && (error.name === 'AbortError' || /aborted|The user aborted/i.test(error.message)))
      if (aborted) {
        console.log('连接已取消（用户退出）')
        return
      }

      if (isRebuild) {
        // 重建失败：丢弃新连接，继续使用旧连接，稍后可再次尝试
        console.error('❌ WebRTC 连接重建失败，保留原连接:', error)
        const failedPeerConnection = peerConnectionRef.current
        const failedWebrtcSessionId = webrtcSessionIdRef.current
        if (failedPeerConnection !== previousPeerConnection) {
          retirePeerConnection(failedPeerConnection, failedWebrtcSessionId !== previousWebrtcSessionId ? failedWebrtcSessionId : null)
        }
        peerConnectionRef.current = previousPeerConnection
        webrtcSessionIdRef.current = previousWebrtcSessionId
        setWebrtcSessionId(previousWebrtcSessionId)
        isStreamBoundRef.current = true
        return
      }

      console.error('连接失败:', error)
      setConnectionState(t('streaming.connection.state.failed'))

      const rawMessage = error instanceof Error ? error.message : String(error ?? '')
      const errorReason = resolveStreamingConnectError(t, { message: rawMessage })

      // Skip toast/navigation for intentional cancel
      if (errorReason === t('streaming.connection.errors.psnCancelled')) {
        disconnect()
        return
      }

      if (onConnectionError && !hasTriggeredErrorCallbackRef.current) {
        hasTriggeredErrorCallbackRef.current = true
        onConnectionError(errorReason, { phase: 'connect' })
      }

      disconnect()
    } finally {
      setIsConnecting(false)
    }
  }, [
    connectController,
    deviceName,
    disconnect,
    hostId,
    isConnected,
    isConnecting,
    isLikelyLan,
    loadJitterBufferPreference,
    prepareDevice,
    requestKeyframe,
    reinforceLatencyHints,
    startStickProcessing,
    t,
    toast,
  ])

  useEffect(() => {
    if (!isConnected) {
      tearDownMouseRightStick()
      return
    }

    setupMouseRightStick()
    return () => {
      tearDownMouseRightStick()
    }
  }, [isConnected, setupMouseRightStick, tearDownMouseRightStick])

  useEffect(() => {
    const unsubscribe = controllerService.onRumble((event) => {
      if (!isConnectedRef.current || !gamepadEnabledRef.current || !isGamepadEnabled) {
        return
      }

      const settings = rumbleSettingsRef.current
      if (!settings.enabled || settings.strength <= 0) {
        return
      }

      applyControllerRumbleToGamepads(event, {
        settings,
      })
    })

    return () => {
      unsubscribe()
    }
  }, [isGamepadEnabled])

  // DualSense 自适应扳机、光条、体感和触摸板：通过 WebHID 使用之前在设置页授权过的手柄
  useEffect(() => {
    if (!isConnected) {
      return
    }

    let cancelled = false
    const unsubscribeTriggers = controllerService.onTriggerEffects((event) => {
      void applyTriggerEffects(event)
    })
    const unsubscribeLightbar = controllerService.onLightbar((event) => {
      void applyLightbar(event)
    })
    const unsubscribeMotion = onDualSenseMotion((motion) => {
      if (gamepadEnabledRef.current) {
        controllerService.sendMotion(motion)
      }
    })
    const unsubscribeTouchpad = onDualSenseTouchpad((slots) => {
      if (gamepadEnabledRef.current) {
        controllerService.sendTouchpad(slots)
      }
    })
    const unsubscribeMotionReset = controllerService.onMotionReset(() => {
      resetDualSenseMotion()
    })

    void autoConnectDualSense()
      .catch((error) => console.warn('⚠️ DualSense 自动连接失败:', error))
      .finally(() => {
        if (!cancelled) {
          void controllerService.requestDualSenseState()
        }
      })

    return () => {
      cancelled = true
      unsubscribeTriggers()
      unsubscribeLightbar()
      unsubscribeMotion()
      unsubscribeTouchpad()
      unsubscribeMotionReset()
      void resetDualSenseEffects()
    }
  }, [isConnected])

  // 始终启用 useGamepadInput，在 handleGamepadInput 内部进行检查
  // 这样可以确保即使 gamepadEnabledRef 变化，事件监听器也会更新
  useGamepadInput(handleGamepadInput, true)

  // 手柄按键补发与防卡键：
  // 1) 断线期间发送失败的按键（期望状态 ≠ 已发送状态）在重连后补发；
  // 2) 页面隐藏时 rAF 轮询停止，期间的松开边沿会丢，先松开所有按键避免主机卡键。
  useEffect(() => {
    if (!isConnected) {
      return
    }

    const retryPending = () => {
      gamepadButtonDesiredRef.current.forEach((_desired, name) => {
        flushGamepadButton(name)
      })
    }

    const onVisibility = () => {
      if (!document.hidden) return
      gamepadButtonDesiredRef.current.forEach((_desired, name) => {
        gamepadButtonDesiredRef.current.set(name, false)
      })
      retryPending()
    }

    const timer = window.setInterval(retryPending, 200)
    document.addEventListener('visibilitychange', onVisibility)

    return () => {
      window.clearInterval(timer)
      document.removeEventListener('visibilitychange', onVisibility)
    }
  }, [isConnected, flushGamepadButton])

  useEffect(() => {
    webrtcSessionIdRef.current = webrtcSessionId
  }, [webrtcSessionId])

  useEffect(() => {
    remotePlaySessionIdRef.current = remotePlaySessionId
  }, [remotePlaySessionId])

  // 保留 PS5 会话，只重建 WebRTC 连接
  rebuildWebRtcRef.current = (reason: string) => {
    if (rebuildInFlightRef.current || !isConnectedRef.current) {
      return
    }
    const now = Date.now()
    if (now - lastRebuildAtRef.current < WEBRTC_REBUILD_COOLDOWN_MS) {
      return
    }
    const rpSessionId = resolveRemotePlaySessionId()
    if (!rpSessionId) {
      return
    }

    rebuildInFlightRef.current = true
    lastRebuildAtRef.current = now
    console.warn('🔄 视频解码长时间停滞，重建 WebRTC 连接', { reason })
    void connect({ reuseRemotePlaySessionId: rpSessionId }).finally(() => {
      rebuildInFlightRef.current = false
      decoderWatchRef.current = null
    })
  }

  // 用 WebRTC 统计判断：码流仍在涨但 framesDecoded 不动 → 画面冻结（音视频分离时音频仍正常）
  const checkDecoderWedge = (pc: RTCPeerConnection) => {
    void pc
      .getStats()
      .then((report) => {
        let inbound: InboundVideoStatsLike | null = null
        report.forEach((entry) => {
          const stats = entry as InboundVideoStatsLike
          if (stats.type === 'inbound-rtp' && stats.kind === 'video') {
            inbound = stats
          }
        })
        const video = inbound as InboundVideoStatsLike | null
        if (!video || pc !== peerConnectionRef.current) {
          return
        }

        const decoded = video.framesDecoded ?? 0
        const received = video.framesReceived ?? 0
        const bytes = video.bytesReceived ?? 0
        const now = Date.now()
        const watch = decoderWatchRef.current

        // 解码有进展：恢复健康
        if (!watch || decoded > watch.decoded) {
          decoderWatchRef.current = {
            decoded,
            received,
            bytes,
            decodedAt: now,
          }
          setIsStalling(false)
          return
        }

        const stalledMs = now - watch.decodedAt
        const bytesArrived = Math.max(0, bytes - watch.bytes)
        // 有流量但无解码：先软恢复要关键帧（HEVC 楔死后浏览器常不发 PLI）
        if (stalledMs >= 1500 && bytesArrived >= 20_000) {
          setIsStalling(true)
          requestKeyframe('decoder-stall-soft')
        }
        if (stalledMs >= WEBRTC_REBUILD_STALL_MS && bytesArrived >= WEBRTC_REBUILD_MIN_BYTES_RECEIVED) {
          setIsStalling(true)
          rebuildWebRtcRef.current?.(
            `decoder-wedged ${Math.round(stalledMs / 1000)}s, +${bytesArrived}B without decode`
          )
        }
      })
      .catch(() => undefined)
  }

  useEffect(() => {
    if (keyframeMonitorIntervalRef.current !== null) {
      window.clearInterval(keyframeMonitorIntervalRef.current)
      keyframeMonitorIntervalRef.current = null
    }

    if (!isConnected) {
      return
    }

    if (!resolveWebrtcSessionId()) {
      return
    }

    // Chrome 零缓冲时短暂欠载很常见；阈值过低会误报卡顿并连环要关键帧/重建
    const STALL_THRESHOLD_MS = isChromiumLike() ? 3000 : 2000
    const POSITION_EPSILON = 0.03

    lastVideoActivityRef.current = Date.now()
    decoderWatchRef.current = null
    lastDecodedFrameCountRef.current = null
    lastPlaybackPositionRef.current = null

    const getDecodedFrameCount = (video: HTMLVideoElement): number | null => {
      try {
        if (typeof video.getVideoPlaybackQuality === 'function') {
          const quality = video.getVideoPlaybackQuality()
          if (quality && typeof quality.totalVideoFrames === 'number' && quality.totalVideoFrames >= 0) {
            return quality.totalVideoFrames
          }
          if (quality && typeof (quality as any).presentedFrames === 'number') {
            return (quality as any).presentedFrames
          }
        }
      } catch (error) {
        console.debug('⚠️ 读取视频播放质量失败:', error)
      }

      const videoAny = video as any
      if (typeof videoAny?.webkitDecodedFrameCount === 'number') {
        return videoAny.webkitDecodedFrameCount
      }
      if (typeof videoAny?.mozParsedFrames === 'number') {
        return videoAny.mozParsedFrames
      }

      return null
    }

    const checkStall = () => {
      const video = videoRef.current
      if (!video || !isConnectedRef.current) {
        setIsStalling(false)
        return
      }

      const now = Date.now()
      // 页面在后台时浏览器可能不渲染画面，不能据此判断卡顿或解码器卡死
      if (document.visibilityState !== 'visible') {
        lastVideoActivityRef.current = now
        decoderWatchRef.current = null
        lastDecodedFrameCountRef.current = null
        lastPlaybackPositionRef.current = null
        setIsStalling(false)
        return
      }

      // 重建切换画面期间不要误判卡顿
      if (seamlessRebuildRef.current || rebuildInFlightRef.current) {
        lastVideoActivityRef.current = now
        setIsStalling(false)
        return
      }

      // 自管 canvas：<video> 不挂视频轨，元素帧计数会假死；只用 getStats / presenter
      if (lowLatencyPresenterRef.current?.active) {
        const pc = peerConnectionRef.current
        if (pc) {
          checkDecoderWedge(pc)
        }
        const presentFps = lowLatencyPresenterRef.current.getPresentFps()
        if (presentFps != null && presentFps > 5) {
          lastVideoActivityRef.current = now
          setIsStalling(false)
        }
        // 真实卡死由 checkDecoderWedge（有流量无 framesDecoded）处理，禁止 monitor-stall 连环要关键帧
        return
      }

      if (!video.srcObject) {
        lastVideoActivityRef.current = now
        decoderWatchRef.current = null
        lastDecodedFrameCountRef.current = null
        lastPlaybackPositionRef.current = null
        setIsStalling(false)
        return
      }

      // Chrome 解码器卡死后 video 偶发 paused；直播流仍用 stats 检测并尝试恢复
      const isLiveStream = video.srcObject instanceof MediaStream
      if (video.paused && isLiveStream) {
        void video.play().catch(() => undefined)
        const pc = peerConnectionRef.current
        if (pc) {
          checkDecoderWedge(pc)
        }
        return
      }

      if (video.paused || video.readyState < 2) {
        lastVideoActivityRef.current = now
        decoderWatchRef.current = null
        lastDecodedFrameCountRef.current = null
        lastPlaybackPositionRef.current = null
        setIsStalling(false)
        return
      }

      const pc = peerConnectionRef.current
      if (pc) {
        checkDecoderWedge(pc)
      }

      const decodedFrames = getDecodedFrameCount(video)
      if (decodedFrames !== null) {
        if (lastDecodedFrameCountRef.current === null || decodedFrames > lastDecodedFrameCountRef.current) {
          lastDecodedFrameCountRef.current = decodedFrames
          lastVideoActivityRef.current = now
          setIsStalling(false)
          return
        }
      } else if (!(video.srcObject instanceof MediaStream)) {
        // 仅非直播 MediaStream 才用 currentTime；Chrome 直播流 currentTime 常不动，会误报
        const currentPosition = video.currentTime
        if (
          lastPlaybackPositionRef.current === null ||
          Math.abs(currentPosition - lastPlaybackPositionRef.current) > POSITION_EPSILON
        ) {
          lastPlaybackPositionRef.current = currentPosition
          lastVideoActivityRef.current = now
          setIsStalling(false)
          return
        }
      } else {
        // 直播流：画面卡死检测交给 checkDecoderWedge（有流量无解码 → 重建）
        return
      }

      const inactivity = now - lastVideoActivityRef.current
      if (inactivity < STALL_THRESHOLD_MS) {
        setIsStalling(false)
        return
      }

      // 元素侧解码帧数停滞：先要关键帧软恢复
      setIsStalling(true)
      requestKeyframe('monitor-stall')
      void handleStreamHealthCheck('monitor-stall', { forceNeutral: true })
    }

    keyframeMonitorIntervalRef.current = window.setInterval(checkStall, 1000)

    return () => {
      if (keyframeMonitorIntervalRef.current !== null) {
        window.clearInterval(keyframeMonitorIntervalRef.current)
        keyframeMonitorIntervalRef.current = null
      }
    }
  }, [handleStreamHealthCheck, isConnected, requestKeyframe, resolveWebrtcSessionId, videoRef])

  // 仅处理后端明确推送的 PS5 断流通知，不额外改动卡顿/恢复策略
  useEffect(() => {
    streamingHubService.onSessionDisconnected = (payload) => {
      const currentSessionId = remotePlaySessionIdRef.current
      const payloadSessionId = payload?.sessionId ? String(payload.sessionId) : ''
      if (currentSessionId && payloadSessionId && payloadSessionId.toLowerCase() !== currentSessionId.toLowerCase()) {
        return
      }
      if (!isConnectedRef.current || hasTriggeredErrorCallbackRef.current) {
        return
      }
      hasTriggeredErrorCallbackRef.current = true
      const reason =
        payload?.reason ||
        t('streaming.connection.errors.hostDisconnected', '主机已断开串流')
      console.warn('⚠️ PS5/主机端会话断开，结束串流 UI', payload)
      onConnectionError?.(reason, { phase: 'stream' })
    }

    streamingHubService.onUpstreamStats = (payload) => {
      upstreamStatsRef.current = {
        lossPct: typeof payload?.upstreamLossPct === 'number' ? payload.upstreamLossPct : null,
        lostPackets:
          typeof payload?.upstreamLostPackets === 'number' ? payload.upstreamLostPackets : null,
      }
    }

    return () => {
      streamingHubService.onSessionDisconnected = undefined
      streamingHubService.onUpstreamStats = undefined
    }
  }, [onConnectionError, t])

  // 诊断：每 2 秒把浏览器端视频接收统计回传给后端写日志
  useEffect(() => {
    if (!isConnected) {
      return
    }

    let previous: {
      framesDecoded: number
      bytesReceived: number
      jitterBufferDelay: number | null
      jitterBufferEmittedCount: number | null
      videoSsrc: number | null
      at: number
    } | null = null

    const onWaiting = () => {
      videoWaitingRef.current = true
      waitingEventCountRef.current += 1
    }
    const onPlaying = () => {
      videoWaitingRef.current = false
    }
    const bindVideoPlaybackEvents = (video: HTMLVideoElement | null) => {
      if (!video) return () => {}
      video.addEventListener('waiting', onWaiting)
      video.addEventListener('stalled', onWaiting)
      video.addEventListener('playing', onPlaying)
      video.addEventListener('canplay', onPlaying)
      return () => {
        video.removeEventListener('waiting', onWaiting)
        video.removeEventListener('stalled', onWaiting)
        video.removeEventListener('playing', onPlaying)
        video.removeEventListener('canplay', onPlaying)
      }
    }
    let unbindVideo = bindVideoPlaybackEvents(videoRef.current)
    const rebindTimer = window.setInterval(() => {
      // 重建/换轨后 video 元素可能还是同一个，但确保监听仍在
      unbindVideo()
      unbindVideo = bindVideoPlaybackEvents(videoRef.current)
    }, 5000)

    const readVideoReceiverHints = (pc: RTCPeerConnection) => {
      let jitterBufferTargetMs: number | null = null
      let playoutDelayHintMs: number | null = null
      try {
        for (const receiver of pc.getReceivers()) {
          if (receiver.track?.kind !== 'video') continue
          const anyReceiver = receiver as any
          if (typeof anyReceiver.jitterBufferTarget === 'number') {
            jitterBufferTargetMs = anyReceiver.jitterBufferTarget
          }
          if (typeof anyReceiver.playoutDelayHint === 'number') {
            playoutDelayHintMs = anyReceiver.playoutDelayHint * 1000
          } else if (typeof anyReceiver.jitterBufferDelayHint === 'number') {
            playoutDelayHintMs = anyReceiver.jitterBufferDelayHint * 1000
          }
          break
        }
      } catch {
        // ignore
      }
      return { jitterBufferTargetMs, playoutDelayHintMs }
    }

    const report = async () => {
      const pc = peerConnectionRef.current
      const sessionId = resolveWebrtcSessionId()
      if (!pc || !sessionId) {
        return
      }

      try {
        const statsReport = await pc.getStats()
        let inbound: any = null
        const codecs = new Map<string, string>()
        statsReport.forEach((report) => {
          const anyReport = report as any
          if (report.type === 'inbound-rtp' && anyReport.kind === 'video') {
            inbound = anyReport
          } else if (report.type === 'codec') {
            codecs.set(report.id, anyReport.mimeType)
          }
        })
        if (!inbound) {
          return
        }

        const now = performance.now()
        const framesDecoded = inbound.framesDecoded ?? 0
        const bytesReceived = inbound.bytesReceived ?? 0
        const videoSsrc = typeof inbound.ssrc === 'number' ? inbound.ssrc : null
        const jitterBufferDelay =
          typeof inbound.jitterBufferDelay === 'number' ? inbound.jitterBufferDelay : null
        const jitterBufferEmittedCount =
          typeof inbound.jitterBufferEmittedCount === 'number'
            ? inbound.jitterBufferEmittedCount
            : null
        const rtpJitterMs = typeof inbound.jitter === 'number' ? inbound.jitter * 1000 : null
        const video = videoRef.current
        const waitingEventCount = waitingEventCountRef.current
        waitingEventCountRef.current = 0

        let decodeFps: number | null = null
        let bitrateKbps: number | null = null

        if (previous) {
          const seconds = (now - previous.at) / 1000
          if (seconds > 0) {
            decodeFps = (framesDecoded - previous.framesDecoded) / seconds
            bitrateKbps = ((bytesReceived - previous.bytesReceived) * 8) / seconds / 1000
          }
        }

        const previousForJitter =
          previous &&
          (previous.videoSsrc == null || videoSsrc == null || previous.videoSsrc === videoSsrc)
            ? {
                delay: previous.jitterBufferDelay,
                emitted: previous.jitterBufferEmittedCount,
              }
            : null

        const jitterResult = computeJitterBufferIntervalAvgMs(
          { delay: jitterBufferDelay, emitted: jitterBufferEmittedCount },
          previousForJitter
        )

        previous = {
          framesDecoded,
          bytesReceived,
          jitterBufferDelay: jitterResult.nextBaseline.delay,
          jitterBufferEmittedCount: jitterResult.nextBaseline.emitted,
          videoSsrc,
          at: now,
        }

        const pref = jitterBufferPreferenceRef.current
        let reportedTargetMs = resolveConfiguredTargetMs()
        if (pref.mode === 'adaptive' && !isBrowserManagedJitterBuffer(pref)) {
          const adapted = adaptiveJitterTargetRef.current.update({
            jitterBufferMs: jitterResult.avgMs,
            rtpJitterMs,
            freezeCount: typeof inbound.freezeCount === 'number' ? inbound.freezeCount : null,
            waitingEventCount,
          })
          reportedTargetMs = adapted.targetMs
          if (adapted.changed) {
            reinforceLatencyHints(pc, adapted.targetMs)
            console.debug('自适应 jitterBufferTarget →', adapted.targetMs, 'ms')
          }
        }

        const hints = readVideoReceiverHints(pc)
        const jitterBufferTargetMs = hints.jitterBufferTargetMs ?? reportedTargetMs
        const playoutDelayHintMs = hints.playoutDelayHintMs ?? reportedTargetMs

        const stats: ClientVideoStats = {
          packetsReceived: inbound.packetsReceived ?? null,
          packetsLost: inbound.packetsLost ?? null,
          framesReceived: inbound.framesReceived ?? null,
          framesDecoded,
          keyFramesDecoded: inbound.keyFramesDecoded ?? null,
          framesDropped: inbound.framesDropped ?? null,
          pliCount: inbound.pliCount ?? null,
          firCount: inbound.firCount ?? null,
          nackCount: inbound.nackCount ?? null,
          freezeCount: inbound.freezeCount ?? null,
          totalFreezesDuration: inbound.totalFreezesDuration ?? null,
          decodeFps,
          bitrateKbps,
          jitterBufferDelayMs: jitterResult.avgMs,
          rtpJitterMs,
          presentFps:
            lowLatencyPresenterRef.current?.getPresentFps() ??
            presentFpsTrackerRef.current?.getFps() ??
            null,
          jitterBufferTargetMs,
          playoutDelayHintMs,
          videoWaiting: videoWaitingRef.current,
          waitingEventCount,
          documentHidden: typeof document !== 'undefined' ? document.hidden : null,
          videoReadyState: video ? video.readyState : null,
          videoPaused: video ? video.paused : null,
          frameWidth: inbound.frameWidth ?? null,
          frameHeight: inbound.frameHeight ?? null,
          decoderImplementation: inbound.decoderImplementation ?? null,
          codec: inbound.codecId ? codecs.get(inbound.codecId) ?? null : null,
          connectionState: pc.connectionState,
        }
        void streamingHubService.reportClientStats(sessionId, stats)
      } catch (error) {
        console.debug('采集浏览器视频统计失败:', error)
      }
    }

    const intervalId = window.setInterval(() => void report(), 2000)
    return () => {
      window.clearInterval(intervalId)
      window.clearInterval(rebindTimer)
      unbindVideo()
    }
  }, [isConnected, reinforceLatencyHints, resolveConfiguredTargetMs, resolveWebrtcSessionId, videoRef])

  useEffect(() => {
    isStatsEnabledRef.current = isStatsEnabled

    if (!isStatsEnabled) {
      if (statsIntervalRef.current !== null) {
        window.clearInterval(statsIntervalRef.current)
        statsIntervalRef.current = null
      }
      previousStatsRef.current = null
      return
    }

    const tick = () => {
      collectConnectionStats().catch((error) => {
        console.warn('更新 WebRTC 统计信息失败:', error)
      })
    }

    tick()
    statsIntervalRef.current = window.setInterval(tick, 1000)

    return () => {
      if (statsIntervalRef.current !== null) {
        window.clearInterval(statsIntervalRef.current)
        statsIntervalRef.current = null
      }
    }
  }, [collectConnectionStats, isStatsEnabled])

  const disconnectRef = useRef(disconnect)
  useEffect(() => {
    disconnectRef.current = disconnect
  }, [disconnect])

  useEffect(() => {
    hasAttemptedInitialConnectRef.current = false
  }, [hostId])

  useEffect(() => {
    if (hostId && !isConnected && !isConnecting && !hasAttemptedInitialConnectRef.current) {
      hasAttemptedInitialConnectRef.current = true
      const timer = setTimeout(() => {
        connect()
      }, 500)
      return () => clearTimeout(timer)
    }
    return undefined
  }, [connect, hostId, isConnected, isConnecting])

  useEffect(() => {
    return () => {
      disconnectRef.current()
    }
  }, [])

  const setStatsMonitoring = useCallback((enabled: boolean) => {
    setIsStatsEnabled(enabled)
  }, [])

  const setKeyboardCaptureEnabled = useCallback(
    (enabled: boolean) => {
      if (!enabled) {
        if (keyboardCleanupRef.current) {
          keyboardCleanupRef.current()
          keyboardCleanupRef.current = null
        }
        return
      }
      if (isConnectedRef.current) {
        setupKeyboardControl()
      }
    },
    [setupKeyboardControl]
  )

  return {
    isConnected,
    isConnecting,
    connectionState,
    connect,
    disconnect,
    connectionStats,
    isStatsMonitoringEnabled: isStatsEnabled,
    setStatsMonitoring,
    setKeyboardCaptureEnabled,
    refreshStream,
    forceResetReorderQueue,
    webrtcSessionId,
    stopStickProcessing,
    startStickProcessing,
    isStalling,
  }
}

