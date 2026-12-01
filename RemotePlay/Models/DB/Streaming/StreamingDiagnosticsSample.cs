using System.ComponentModel.DataAnnotations;
using System.ComponentModel.DataAnnotations.Schema;
using Newtonsoft.Json.Linq;

namespace RemotePlay.Models.DB.Streaming
{
    /// <summary>
    /// 串流诊断采样：客户端 getStats / 服务端发送队列同一时间轴落库，便于对照周期性延迟。
    /// </summary>
    public class StreamingDiagnosticsSample
    {
        [Key]
        [Column("id")]
        [MaxLength(50)]
        public required string Id { get; set; }

        [Column("session_id")]
        [Required]
        [MaxLength(80)]
        public required string SessionId { get; set; }

        /// <summary>client | server</summary>
        [Column("source")]
        [Required]
        [MaxLength(20)]
        public required string Source { get; set; }

        [Column("captured_at")]
        [Required]
        public DateTime CapturedAt { get; set; } = DateTime.UtcNow;

        // —— 服务端发送 ——
        [Column("queue_age_avg_ms")]
        public double? QueueAgeAvgMs { get; set; }

        [Column("queue_age_max_ms")]
        public double? QueueAgeMaxMs { get; set; }

        [Column("queue_depth")]
        public int? QueueDepth { get; set; }

        [Column("queue_depth_max")]
        public int? QueueDepthMax { get; set; }

        [Column("send_video_max_ms")]
        public double? SendVideoMaxMs { get; set; }

        [Column("frames_window")]
        public int? FramesWindow { get; set; }

        [Column("bitrate_kbps")]
        public double? BitrateKbps { get; set; }

        [Column("dropped_total")]
        public long? DroppedTotal { get; set; }

        [Column("waiting_for_idr")]
        public bool? WaitingForIdr { get; set; }

        /// <summary>窗口内 RTP duration 累加换算的媒体时间（ms）</summary>
        [Column("rtp_clock_ms")]
        public double? RtpClockMs { get; set; }

        /// <summary>诊断窗口墙钟时长（ms）</summary>
        [Column("wall_clock_ms")]
        public double? WallClockMs { get; set; }

        /// <summary>rtpClockMs - wallClockMs；为正表示媒体时钟超前墙钟，可能抬高客户端缓冲</summary>
        [Column("timeline_drift_ms")]
        public double? TimelineDriftMs { get; set; }

        // —— 浏览器接收 ——
        [Column("jitter_buffer_ms")]
        public double? JitterBufferMs { get; set; }

        [Column("rtp_jitter_ms")]
        public double? RtpJitterMs { get; set; }

        [Column("decode_fps")]
        public double? DecodeFps { get; set; }

        [Column("present_fps")]
        public double? PresentFps { get; set; }

        [Column("jitter_buffer_target_ms")]
        public double? JitterBufferTargetMs { get; set; }

        [Column("playout_delay_hint_ms")]
        public double? PlayoutDelayHintMs { get; set; }

        [Column("video_waiting")]
        public bool? VideoWaiting { get; set; }

        [Column("waiting_event_count")]
        public double? WaitingEventCount { get; set; }

        [Column("document_hidden")]
        public bool? DocumentHidden { get; set; }

        [Column("video_ready_state")]
        public double? VideoReadyState { get; set; }

        [Column("video_paused")]
        public bool? VideoPaused { get; set; }

        [Column("packets_lost")]
        public double? PacketsLost { get; set; }

        [Column("frames_dropped")]
        public double? FramesDropped { get; set; }

        [Column("freeze_count")]
        public double? FreezeCount { get; set; }

        [Column("nack_count")]
        public double? NackCount { get; set; }

        [Column("frame_width")]
        public double? FrameWidth { get; set; }

        [Column("frame_height")]
        public double? FrameHeight { get; set; }

        [Column("decoder")]
        [MaxLength(120)]
        public string? Decoder { get; set; }

        [Column("codec")]
        [MaxLength(80)]
        public string? Codec { get; set; }

        [Column("connection_state")]
        [MaxLength(40)]
        public string? ConnectionState { get; set; }

        [Column("extra", TypeName = "jsonb")]
        public JObject? Extra { get; set; }
    }
}
