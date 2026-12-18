import { apiRequest, type ApiResponse } from './api-client'

// WebRTC Offer 请求
export interface WebRTCOfferRequest {
  remotePlaySessionId?: string
  preferLanCandidates?: boolean
  preferredVideoCodec?: 'h264' | 'h265' | string
}

// WebRTC Offer 响应
export interface WebRTCOfferResponse {
  sessionId: string
  sdp: string
}

// WebRTC Answer 请求
export interface WebRTCAnswerRequest {
  sessionId: string
  sdp: string
  type: string
}

// WebRTC ICE Candidate 请求
export interface WebRTCICECandidateRequest {
  sessionId: string
  candidate: string
  sdpMid: string | null
  sdpMLineIndex: number | null
}

// Remote Play Session 信息
export interface RemotePlaySession {
  id: string
  hostId: string
  status?: string
  [key: string]: any
}

// 延时统计信息
export interface LatencyStats {
  currentLatency?: number
  totalLatencyAvg?: number
  totalLatencyMin?: number
  totalLatencyMax?: number
  networkTransmitAvg?: number
  serverProcessingAvg?: number
  sampleCount?: number
}

export interface StreamHealth {
  timestamp: string
  status: string
  message?: string | null
  consecutiveFailures: number
  totalRecoveredFrames: number
  totalFrozenFrames: number
  videoReceived: number
  videoLost: number
  audioReceived: number
  audioLost: number
  frameOutputFps?: number
  recentFps?: number
}

// WebRTC 配置（包含 TURN 服务器配置）
export interface WebRTCConfig {
  publicIp?: string | null
  icePortMin?: number | null
  icePortMax?: number | null
  shufflePorts?: boolean
  turnServers: TurnServerConfig[]
  preferLanCandidates?: boolean
  forceUseTurn?: boolean
  /** Canvas 低延迟呈现；默认 true */
  enableCanvasPresent?: boolean
}

export interface TurnServerConfig {
  url?: string | null
  username?: string | null
  credential?: string | null
}

/**
 * 串流服务
 */
export const streamingService = {
  /**
   * 创建 WebRTC Offer
   */
  createOffer: async (
    payload?: WebRTCOfferRequest
  ): Promise<ApiResponse<WebRTCOfferResponse>> => {
    const hasPayload = payload && Object.keys(payload).length > 0
    return apiRequest<WebRTCOfferResponse>('/webrtc/offer', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
      },
      body: hasPayload ? JSON.stringify(payload) : undefined,
    })
  },

  /**
   * 发送 WebRTC Answer
   */
  sendAnswer: async (data: WebRTCAnswerRequest): Promise<ApiResponse<any>> => {
    return apiRequest('/webrtc/answer', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(data),
    })
  },

  /**
   * 发送 ICE Candidate
   */
  sendICECandidate: async (data: WebRTCICECandidateRequest): Promise<ApiResponse<any>> => {
    return apiRequest('/webrtc/ice', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(data),
    })
  },

  /**
   * 获取后端生成的待处理 ICE Candidate
   */
  getPendingIceCandidates: async (sessionId: string): Promise<ApiResponse<{ candidates: Array<{ candidate: string; sdpMid: string | null; sdpMLineIndex: number | null }> }>> => {
    return apiRequest<{ candidates: Array<{ candidate: string; sdpMid: string | null; sdpMLineIndex: number | null }> }>(`/webrtc/ice/${encodeURIComponent(sessionId)}`, {
      method: 'GET',
    })
  },

  /**
   * 从 Host ID 创建或获取 Remote Play Session
   */
  startSession: async (hostId: string, signal?: AbortSignal): Promise<ApiResponse<RemotePlaySession>> => {
    return apiRequest<RemotePlaySession>(`/playstation/start-session?hostId=${encodeURIComponent(hostId)}`, {
      method: 'POST',
      signal,
    })
  },

  /**
   * 连接 WebRTC Session 到 Remote Play Session
   */
  connectToRemotePlaySession: async (
    webrtcSessionId: string,
    remotePlaySessionId: string
  ): Promise<ApiResponse<any>> => {
    return apiRequest(`/webrtc/connect/${webrtcSessionId}/${remotePlaySessionId}`, {
      method: 'POST',
    })
  },

  /**
   * 获取延时统计
   */
  getLatencyStats: async (sessionId: string): Promise<ApiResponse<LatencyStats>> => {
    return apiRequest<LatencyStats>(`/webrtc/latency/${sessionId}`, {
      method: 'GET',
    })
  },

  /**
   * 删除 WebRTC Session
   */
  deleteSession: async (sessionId: string): Promise<ApiResponse<any>> => {
    return apiRequest(`/webrtc/session/${sessionId}`, {
      method: 'DELETE',
    })
  },

  /**
   * 主动请求关键帧
   */
  requestKeyframe: async (sessionId: string): Promise<ApiResponse<boolean>> => {
    return apiRequest<boolean>(`/webrtc/session/${encodeURIComponent(sessionId)}/keyframe`, {
      method: 'POST',
    })
  },

  /**
   * 获取流健康状态
   */
  getStreamHealth: async (sessionId: string): Promise<ApiResponse<StreamHealth>> => {
    return apiRequest<StreamHealth>(`/streaming/session/${encodeURIComponent(sessionId)}/health`, {
      method: 'GET',
    })
  },

  /**
   * 获取用户的 WebRTC TURN 服务器配置
   */
  getTurnConfig: async (): Promise<ApiResponse<WebRTCConfig>> => {
    return apiRequest<WebRTCConfig>('/streaming/webrtc/turn-config', {
      method: 'GET',
    })
  },

  /**
   * 保存 WebRTC TURN 服务器配置到 Settings 表
   */
  saveTurnConfig: async (config: WebRTCConfig): Promise<ApiResponse<boolean>> => {
    return apiRequest<boolean>('/streaming/webrtc/turn-config', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(config),
    })
  },

  /**
   * 获取完整的 WebRTC 配置（包括 PublicIp, IcePortMin, IcePortMax, TurnServers）
   */
  getWebRTCConfig: async (): Promise<ApiResponse<WebRTCConfig>> => {
    return apiRequest<WebRTCConfig>('/streaming/webrtc/config', {
      method: 'GET',
    })
  },

  /**
   * 保存完整的 WebRTC 配置到 Settings 表
   */
  saveWebRTCConfig: async (config: WebRTCConfig): Promise<ApiResponse<boolean>> => {
    return apiRequest<boolean>('/streaming/webrtc/config', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(config),
    })
  },

  /**
   * 获取串流诊断自动采集开关状态
   */
  getDiagnosticsCaptureStatus: async (): Promise<ApiResponse<DiagnosticsCaptureStatus>> => {
    return apiRequest<DiagnosticsCaptureStatus>('/streaming/diagnostics/capture', {
      method: 'GET',
    })
  },

  /**
   * 开启/关闭串流诊断自动采集（立即生效并持久化）
   */
  setDiagnosticsCaptureEnabled: async (
    enabled: boolean
  ): Promise<ApiResponse<DiagnosticsCaptureStatus>> => {
    return apiRequest<DiagnosticsCaptureStatus>('/streaming/diagnostics/capture', {
      method: 'PUT',
      headers: {
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ enabled }),
    })
  },

  /**
   * 查询串流诊断采样（默认最近 15 分钟）
   */
  getDiagnosticsSamples: async (
    params: DiagnosticsSamplesQuery = {}
  ): Promise<ApiResponse<DiagnosticsSamplesResponse>> => {
    const search = new URLSearchParams()
    if (params.sessionId) search.set('sessionId', params.sessionId)
    if (params.source) search.set('source', params.source)
    if (params.from) search.set('from', params.from)
    if (params.to) search.set('to', params.to)
    if (params.take != null) search.set('take', String(params.take))
    const qs = search.toString()
    return apiRequest<DiagnosticsSamplesResponse>(
      `/streaming/diagnostics/samples${qs ? `?${qs}` : ''}`,
      { method: 'GET' }
    )
  },

  /**
   * 获取 jitter buffer / playout-delay 偏好
   */
  getJitterBufferPreference: async (): Promise<ApiResponse<JitterBufferPreferenceDto>> => {
    return apiRequest<JitterBufferPreferenceDto>('/streaming/webrtc/jitter-buffer', {
      method: 'GET',
    })
  },

  /**
   * 保存 jitter buffer / playout-delay 偏好（新会话生效）
   */
  setJitterBufferPreference: async (
    preference: JitterBufferPreferenceDto
  ): Promise<ApiResponse<JitterBufferPreferenceDto>> => {
    return apiRequest<JitterBufferPreferenceDto>('/streaming/webrtc/jitter-buffer', {
      method: 'PUT',
      headers: {
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(preference),
    })
  },

}

export interface JitterBufferPreferenceDto {
  mode: string
  fixedMs: number
  minMs: number
  maxMs: number
}

export interface DiagnosticsCaptureStatus {
  enabled: boolean
  sampleIntervalSeconds: number
  retentionDays: number
  bufferedSamples: number
  writtenSamples: number
  lastClientSampleAt?: string | null
  lastServerSampleAt?: string | null
}

export interface DiagnosticsSamplesQuery {
  sessionId?: string
  source?: 'client' | 'server' | string
  from?: string
  to?: string
  take?: number
}

export interface DiagnosticsSample {
  id: string
  sessionId: string
  source: string
  capturedAt: string
  queueAgeAvgMs?: number | null
  queueAgeMaxMs?: number | null
  queueDepth?: number | null
  queueDepthMax?: number | null
  sendVideoMaxMs?: number | null
  framesWindow?: number | null
  bitrateKbps?: number | null
  droppedTotal?: number | null
  waitingForIdr?: boolean | null
  rtpClockMs?: number | null
  wallClockMs?: number | null
  timelineDriftMs?: number | null
  jitterBufferMs?: number | null
  rtpJitterMs?: number | null
  decodeFps?: number | null
  presentFps?: number | null
  jitterBufferTargetMs?: number | null
  playoutDelayHintMs?: number | null
  videoWaiting?: boolean | null
  waitingEventCount?: number | null
  documentHidden?: boolean | null
  videoReadyState?: number | null
  videoPaused?: boolean | null
  packetsLost?: number | null
  framesDropped?: number | null
  freezeCount?: number | null
  nackCount?: number | null
  frameWidth?: number | null
  frameHeight?: number | null
  decoder?: string | null
  codec?: string | null
  connectionState?: string | null
  extra?: Record<string, unknown> | null
}

export interface DiagnosticsSamplesResponse {
  from: string
  to: string
  count: number
  samples: DiagnosticsSample[]
}
