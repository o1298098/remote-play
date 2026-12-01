using RemotePlay.Models.WebRTC;

namespace RemotePlay.Services.Streaming.Diagnostics
{
    public sealed class ServerSendDiagnosticsSnapshot
    {
        public string SessionId { get; init; } = string.Empty;
        public DateTime CapturedAt { get; init; } = DateTime.UtcNow;
        public int FramesWindow { get; init; }
        public double BitrateKbps { get; init; }
        public double SendVideoMaxMs { get; init; }
        public double QueueAgeAvgMs { get; init; }
        public double QueueAgeMaxMs { get; init; }
        public int QueueDepth { get; init; }
        public int QueueDepthMax { get; init; }
        public long DroppedTotal { get; init; }
        public bool WaitingForIdr { get; init; }
        /// <summary>窗口内累加 RTP duration 对应的媒体时间（ms）</summary>
        public double RtpClockMs { get; init; }
        /// <summary>窗口墙钟时长（ms）</summary>
        public double WallClockMs { get; init; }
        /// <summary>rtpClockMs - wallClockMs；为正表示媒体时钟超前墙钟</summary>
        public double TimelineDriftMs { get; init; }
    }

    public sealed class DiagnosticsCaptureStatus
    {
        public bool Enabled { get; init; }
        public int SampleIntervalSeconds { get; init; }
        public int RetentionDays { get; init; }
        public long BufferedSamples { get; init; }
        public long WrittenSamples { get; init; }
        public DateTime? LastClientSampleAt { get; init; }
        public DateTime? LastServerSampleAt { get; init; }
    }

    public static class StreamingDiagnosticsSources
    {
        public const string Client = "client";
        public const string Server = "server";
    }

    public interface IStreamingDiagnosticsCaptureService
    {
        bool IsEnabled { get; }
        DiagnosticsCaptureStatus GetStatus();
        Task SetEnabledAsync(bool enabled, CancellationToken cancellationToken = default);
        void RecordServerSample(ServerSendDiagnosticsSnapshot snapshot);
        void RecordClientSample(string sessionId, ClientVideoStats stats);
        Task EnsureSchemaAsync(CancellationToken cancellationToken = default);
    }
}
