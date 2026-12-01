namespace RemotePlay.Models.WebRTC
{
    /// <summary>
    /// 浏览器端 RTCPeerConnection.getStats() 中视频 inbound-rtp 的摘要，用于诊断
    /// </summary>
    public class ClientVideoStats
    {
        public double? PacketsReceived { get; set; }
        public double? PacketsLost { get; set; }
        public double? FramesReceived { get; set; }
        public double? FramesDecoded { get; set; }
        public double? KeyFramesDecoded { get; set; }
        public double? FramesDropped { get; set; }
        public double? PliCount { get; set; }
        public double? FirCount { get; set; }
        public double? NackCount { get; set; }
        public double? FreezeCount { get; set; }
        public double? TotalFreezesDuration { get; set; }
        public double? DecodeFps { get; set; }
        public double? BitrateKbps { get; set; }
        /// <summary>
        /// 采样区间内已输出样本的平均 jitter buffer 等待时间（ms），非瞬时队列深度、非会话累计平均。
        /// </summary>
        public double? JitterBufferDelayMs { get; set; }
        /// <summary>inbound-rtp.jitter（秒→毫秒），RTP 到达抖动，不是 jitter buffer 积压。</summary>
        public double? RtpJitterMs { get; set; }
        /// <summary>requestVideoFrameCallback 统计的呈现帧率。</summary>
        public double? PresentFps { get; set; }
        /// <summary>RTCRtpReceiver.jitterBufferTarget（ms），浏览器当前缓冲目标。</summary>
        public double? JitterBufferTargetMs { get; set; }
        /// <summary>RTCRtpReceiver.playoutDelayHint（秒→毫秒）。</summary>
        public double? PlayoutDelayHintMs { get; set; }
        /// <summary>采样时 video 是否处于 waiting（等帧）。</summary>
        public bool? VideoWaiting { get; set; }
        /// <summary>本采样间隔内 waiting 事件次数。</summary>
        public double? WaitingEventCount { get; set; }
        /// <summary>document.hidden / 页面不可见。</summary>
        public bool? DocumentHidden { get; set; }
        /// <summary>HTMLMediaElement.readyState</summary>
        public double? VideoReadyState { get; set; }
        /// <summary>video.paused</summary>
        public bool? VideoPaused { get; set; }
        public double? FrameWidth { get; set; }
        public double? FrameHeight { get; set; }
        public string? DecoderImplementation { get; set; }
        public string? Codec { get; set; }
        public string? ConnectionState { get; set; }
    }
}
