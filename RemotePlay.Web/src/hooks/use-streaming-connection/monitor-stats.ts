export interface FrameCountDataPoint {
  timestamp: number
  frameCount: number
}

export interface StreamingMonitorStats {
  downloadKbps: number | null
  uploadKbps: number | null
  videoBitrateKbps: number | null
  resolution: { width: number; height: number } | null
  latencyMs: number | null
  /**
   * 采样区间内已输出样本的平均 jitter buffer 等待（ms）。
   * 不是瞬时队列深度；无效采样为 null，不会沿用旧值。
   */
  jitterBufferMs: number | null
  /** inbound-rtp.jitter（ms），RTP 到达抖动 */
  rtpJitterMs: number | null
  /** framesDecoded 区间帧率 */
  fps: number | null
  /** requestVideoFrameCallback / canvas 呈现帧率 */
  presentFps: number | null
  streamingDurationMs: number | null
  frameCountHistory: FrameCountDataPoint[]
  /** 区间丢包率 %（后端→浏览器 WebRTC 段） */
  packetLossPct: number | null
  packetsLostDelta: number | null
  /** PS5→后端上游丢包率 %（最近 ~2s 窗口） */
  upstreamLossPct: number | null
  upstreamLostPackets: number | null
  nackCountDelta: number | null
  pliCountDelta: number | null
  freezeCountDelta: number | null
  framesDroppedDelta: number | null
  selectedCandidateType: string | null
  selectedCandidateProtocol: string | null
  codec: string | null
}
