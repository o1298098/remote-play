using System.Threading.Channels;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.Options;
using Newtonsoft.Json.Linq;
using RemotePlay.Models.Configuration;
using RemotePlay.Models.Context;
using RemotePlay.Models.DB.Base;
using RemotePlay.Models.DB.Streaming;
using RemotePlay.Models.WebRTC;

namespace RemotePlay.Services.Streaming.Diagnostics
{
    /// <summary>
    /// 诊断采样采集器：开关打开后把客户端/服务端指标异步写入数据库。
    /// </summary>
    public sealed class StreamingDiagnosticsCaptureService : IStreamingDiagnosticsCaptureService, IHostedService, IDisposable
    {
        public const string SettingsKey = "streaming.diagnostics.capture.enabled";
        private const string SettingsCategory = "streaming";

        private readonly IServiceScopeFactory _scopeFactory;
        private readonly IOptionsMonitor<RemotePlayConfig> _config;
        private readonly ILogger<StreamingDiagnosticsCaptureService> _logger;
        private readonly Channel<StreamingDiagnosticsSample> _channel;
        private readonly CancellationTokenSource _cts = new();

        private volatile bool _enabled;
        private Task? _writerTask;
        private Task? _retentionTask;
        private long _writtenSamples;
        private DateTime? _lastClientSampleAt;
        private DateTime? _lastServerSampleAt;
        private int _schemaReady; // 0/1

        public StreamingDiagnosticsCaptureService(
            IServiceScopeFactory scopeFactory,
            IOptionsMonitor<RemotePlayConfig> config,
            ILogger<StreamingDiagnosticsCaptureService> logger)
        {
            _scopeFactory = scopeFactory;
            _config = config;
            _logger = logger;
            _channel = Channel.CreateBounded<StreamingDiagnosticsSample>(new BoundedChannelOptions(2000)
            {
                FullMode = BoundedChannelFullMode.DropOldest,
                SingleReader = true,
                SingleWriter = false
            });
            _enabled = config.CurrentValue.Streaming.DiagnosticsCapture.Enabled;
        }

        public bool IsEnabled => _enabled;

        public DiagnosticsCaptureStatus GetStatus()
        {
            var opts = _config.CurrentValue.Streaming.DiagnosticsCapture;
            return new DiagnosticsCaptureStatus
            {
                Enabled = _enabled,
                SampleIntervalSeconds = opts.SampleIntervalSeconds,
                RetentionDays = opts.RetentionDays,
                BufferedSamples = _channel.Reader.Count,
                WrittenSamples = Interlocked.Read(ref _writtenSamples),
                LastClientSampleAt = _lastClientSampleAt,
                LastServerSampleAt = _lastServerSampleAt
            };
        }

        public async Task SetEnabledAsync(bool enabled, CancellationToken cancellationToken = default)
        {
            _enabled = enabled;
            await PersistEnabledAsync(enabled, cancellationToken);
            if (enabled)
            {
                await EnsureSchemaAsync(cancellationToken);
            }

            _logger.LogInformation("Streaming diagnostics capture {State}", enabled ? "ENABLED" : "DISABLED");
        }

        public void RecordServerSample(ServerSendDiagnosticsSnapshot snapshot)
        {
            if (!_enabled || snapshot == null || string.IsNullOrWhiteSpace(snapshot.SessionId))
            {
                return;
            }

            _lastServerSampleAt = DateTime.UtcNow;
            Enqueue(new StreamingDiagnosticsSample
            {
                Id = Guid.NewGuid().ToString("N"),
                SessionId = snapshot.SessionId,
                Source = StreamingDiagnosticsSources.Server,
                CapturedAt = snapshot.CapturedAt.Kind == DateTimeKind.Utc
                    ? snapshot.CapturedAt
                    : DateTime.SpecifyKind(snapshot.CapturedAt, DateTimeKind.Utc),
                QueueAgeAvgMs = snapshot.QueueAgeAvgMs,
                QueueAgeMaxMs = snapshot.QueueAgeMaxMs,
                QueueDepth = snapshot.QueueDepth,
                QueueDepthMax = snapshot.QueueDepthMax,
                SendVideoMaxMs = snapshot.SendVideoMaxMs,
                FramesWindow = snapshot.FramesWindow,
                BitrateKbps = snapshot.BitrateKbps,
                DroppedTotal = snapshot.DroppedTotal,
                WaitingForIdr = snapshot.WaitingForIdr,
                RtpClockMs = snapshot.RtpClockMs,
                WallClockMs = snapshot.WallClockMs,
                TimelineDriftMs = snapshot.TimelineDriftMs
            });
        }

        public void RecordClientSample(string sessionId, ClientVideoStats stats)
        {
            if (!_enabled || stats == null || string.IsNullOrWhiteSpace(sessionId))
            {
                return;
            }

            _lastClientSampleAt = DateTime.UtcNow;
            Enqueue(new StreamingDiagnosticsSample
            {
                Id = Guid.NewGuid().ToString("N"),
                SessionId = sessionId,
                Source = StreamingDiagnosticsSources.Client,
                CapturedAt = DateTime.UtcNow,
                JitterBufferMs = stats.JitterBufferDelayMs,
                RtpJitterMs = stats.RtpJitterMs,
                DecodeFps = stats.DecodeFps,
                PresentFps = stats.PresentFps,
                JitterBufferTargetMs = stats.JitterBufferTargetMs,
                PlayoutDelayHintMs = stats.PlayoutDelayHintMs,
                VideoWaiting = stats.VideoWaiting,
                WaitingEventCount = stats.WaitingEventCount,
                DocumentHidden = stats.DocumentHidden,
                VideoReadyState = stats.VideoReadyState,
                VideoPaused = stats.VideoPaused,
                BitrateKbps = stats.BitrateKbps,
                PacketsLost = stats.PacketsLost,
                FramesDropped = stats.FramesDropped,
                FreezeCount = stats.FreezeCount,
                NackCount = stats.NackCount,
                FrameWidth = stats.FrameWidth,
                FrameHeight = stats.FrameHeight,
                Decoder = Truncate(stats.DecoderImplementation, 120),
                Codec = Truncate(stats.Codec, 80),
                ConnectionState = Truncate(stats.ConnectionState, 40),
                Extra = BuildClientExtra(stats)
            });
        }

        public async Task EnsureSchemaAsync(CancellationToken cancellationToken = default)
        {
            if (Interlocked.CompareExchange(ref _schemaReady, 1, 1) == 1)
            {
                return;
            }

            try
            {
                await using var scope = _scopeFactory.CreateAsyncScope();
                var db = scope.ServiceProvider.GetRequiredService<RPContext>();
                await db.Database.ExecuteSqlRawAsync(
                    """
                    CREATE TABLE IF NOT EXISTS t_streaming_diagnostics_sample (
                        id character varying(50) NOT NULL,
                        session_id character varying(80) NOT NULL,
                        source character varying(20) NOT NULL,
                        captured_at timestamp with time zone NOT NULL,
                        queue_age_avg_ms double precision NULL,
                        queue_age_max_ms double precision NULL,
                        queue_depth integer NULL,
                        queue_depth_max integer NULL,
                        send_video_max_ms double precision NULL,
                        frames_window integer NULL,
                        bitrate_kbps double precision NULL,
                        dropped_total bigint NULL,
                        waiting_for_idr boolean NULL,
                        rtp_clock_ms double precision NULL,
                        wall_clock_ms double precision NULL,
                        timeline_drift_ms double precision NULL,
                        jitter_buffer_ms double precision NULL,
                        rtp_jitter_ms double precision NULL,
                        decode_fps double precision NULL,
                        present_fps double precision NULL,
                        jitter_buffer_target_ms double precision NULL,
                        playout_delay_hint_ms double precision NULL,
                        video_waiting boolean NULL,
                        waiting_event_count double precision NULL,
                        document_hidden boolean NULL,
                        video_ready_state double precision NULL,
                        video_paused boolean NULL,
                        packets_lost double precision NULL,
                        frames_dropped double precision NULL,
                        freeze_count double precision NULL,
                        nack_count double precision NULL,
                        frame_width double precision NULL,
                        frame_height double precision NULL,
                        decoder character varying(120) NULL,
                        codec character varying(80) NULL,
                        connection_state character varying(40) NULL,
                        extra jsonb NULL,
                        CONSTRAINT pk_t_streaming_diagnostics_sample PRIMARY KEY (id)
                    );
                    ALTER TABLE t_streaming_diagnostics_sample ADD COLUMN IF NOT EXISTS rtp_clock_ms double precision NULL;
                    ALTER TABLE t_streaming_diagnostics_sample ADD COLUMN IF NOT EXISTS wall_clock_ms double precision NULL;
                    ALTER TABLE t_streaming_diagnostics_sample ADD COLUMN IF NOT EXISTS timeline_drift_ms double precision NULL;
                    ALTER TABLE t_streaming_diagnostics_sample ADD COLUMN IF NOT EXISTS jitter_buffer_target_ms double precision NULL;
                    ALTER TABLE t_streaming_diagnostics_sample ADD COLUMN IF NOT EXISTS playout_delay_hint_ms double precision NULL;
                    ALTER TABLE t_streaming_diagnostics_sample ADD COLUMN IF NOT EXISTS video_waiting boolean NULL;
                    ALTER TABLE t_streaming_diagnostics_sample ADD COLUMN IF NOT EXISTS waiting_event_count double precision NULL;
                    ALTER TABLE t_streaming_diagnostics_sample ADD COLUMN IF NOT EXISTS document_hidden boolean NULL;
                    ALTER TABLE t_streaming_diagnostics_sample ADD COLUMN IF NOT EXISTS video_ready_state double precision NULL;
                    ALTER TABLE t_streaming_diagnostics_sample ADD COLUMN IF NOT EXISTS video_paused boolean NULL;
                    CREATE INDEX IF NOT EXISTS ix_stream_diag_session_time
                        ON t_streaming_diagnostics_sample (session_id, captured_at);
                    CREATE INDEX IF NOT EXISTS ix_stream_diag_captured_at
                        ON t_streaming_diagnostics_sample (captured_at);
                    CREATE INDEX IF NOT EXISTS ix_stream_diag_source_time
                        ON t_streaming_diagnostics_sample (source, captured_at);
                    """,
                    cancellationToken);

                Interlocked.Exchange(ref _schemaReady, 1);
                _logger.LogInformation("Streaming diagnostics sample table ready");
            }
            catch (Exception ex)
            {
                Interlocked.Exchange(ref _schemaReady, 0);
                _logger.LogWarning(ex, "Failed to ensure streaming diagnostics table");
                throw;
            }
        }

        public async Task StartAsync(CancellationToken cancellationToken)
        {
            try
            {
                _enabled = await LoadEnabledAsync(cancellationToken);
            }
            catch (Exception ex)
            {
                _logger.LogWarning(ex, "Failed to load diagnostics capture setting; using config default {Enabled}", _enabled);
            }

            if (_enabled)
            {
                try
                {
                    await EnsureSchemaAsync(cancellationToken);
                }
                catch
                {
                    // 表未就绪时仍启动 writer；首次写入前会再试
                }
            }

            _writerTask = Task.Run(() => WriterLoopAsync(_cts.Token), CancellationToken.None);
            _retentionTask = Task.Run(() => RetentionLoopAsync(_cts.Token), CancellationToken.None);
            _logger.LogInformation("Streaming diagnostics capture service started (enabled={Enabled})", _enabled);
        }

        public async Task StopAsync(CancellationToken cancellationToken)
        {
            _cts.Cancel();
            _channel.Writer.TryComplete();
            if (_writerTask != null)
            {
                await Task.WhenAny(_writerTask, Task.Delay(Timeout.Infinite, cancellationToken));
            }
            if (_retentionTask != null)
            {
                await Task.WhenAny(_retentionTask, Task.Delay(Timeout.Infinite, cancellationToken));
            }
        }

        public void Dispose()
        {
            _cts.Cancel();
            _cts.Dispose();
        }

        private void Enqueue(StreamingDiagnosticsSample sample)
        {
            if (!_channel.Writer.TryWrite(sample))
            {
                _logger.LogDebug("Diagnostics sample dropped (channel full): session={Session} source={Source}",
                    sample.SessionId, sample.Source);
            }
        }

        private async Task WriterLoopAsync(CancellationToken cancellationToken)
        {
            var batch = new List<StreamingDiagnosticsSample>(64);
            while (!cancellationToken.IsCancellationRequested)
            {
                try
                {
                    batch.Clear();
                    var first = await _channel.Reader.ReadAsync(cancellationToken);
                    batch.Add(first);

                    while (batch.Count < 64 && _channel.Reader.TryRead(out var more))
                    {
                        batch.Add(more);
                    }

                    if (!_enabled)
                    {
                        continue;
                    }

                    await EnsureSchemaAsync(cancellationToken);
                    await using var scope = _scopeFactory.CreateAsyncScope();
                    var db = scope.ServiceProvider.GetRequiredService<RPContext>();
                    db.StreamingDiagnosticsSamples.AddRange(batch);
                    await db.SaveChangesAsync(cancellationToken);
                    Interlocked.Add(ref _writtenSamples, batch.Count);
                }
                catch (OperationCanceledException) when (cancellationToken.IsCancellationRequested)
                {
                    break;
                }
                catch (Exception ex)
                {
                    _logger.LogWarning(ex, "Failed to persist streaming diagnostics batch");
                    try
                    {
                        await Task.Delay(1000, cancellationToken);
                    }
                    catch (OperationCanceledException)
                    {
                        break;
                    }
                }
            }
        }

        private async Task RetentionLoopAsync(CancellationToken cancellationToken)
        {
            while (!cancellationToken.IsCancellationRequested)
            {
                try
                {
                    await Task.Delay(TimeSpan.FromHours(1), cancellationToken);
                    if (!_enabled)
                    {
                        continue;
                    }

                    var days = Math.Max(1, _config.CurrentValue.Streaming.DiagnosticsCapture.RetentionDays);
                    var cutoff = DateTime.UtcNow.AddDays(-days);
                    await using var scope = _scopeFactory.CreateAsyncScope();
                    var db = scope.ServiceProvider.GetRequiredService<RPContext>();
                    var deleted = await db.StreamingDiagnosticsSamples
                        .Where(x => x.CapturedAt < cutoff)
                        .ExecuteDeleteAsync(cancellationToken);
                    if (deleted > 0)
                    {
                        _logger.LogInformation("Purged {Count} streaming diagnostics samples older than {Days} days", deleted, days);
                    }
                }
                catch (OperationCanceledException) when (cancellationToken.IsCancellationRequested)
                {
                    break;
                }
                catch (Exception ex)
                {
                    _logger.LogDebug(ex, "Diagnostics retention cleanup failed");
                }
            }
        }

        private async Task<bool> LoadEnabledAsync(CancellationToken cancellationToken)
        {
            await using var scope = _scopeFactory.CreateAsyncScope();
            var db = scope.ServiceProvider.GetRequiredService<RPContext>();
            var setting = await db.Settings.AsNoTracking()
                .FirstOrDefaultAsync(s => s.Key == SettingsKey, cancellationToken);
            if (setting?.Value != null && bool.TryParse(setting.Value, out var persisted))
            {
                return persisted;
            }

            return _config.CurrentValue.Streaming.DiagnosticsCapture.Enabled;
        }

        private async Task PersistEnabledAsync(bool enabled, CancellationToken cancellationToken)
        {
            await using var scope = _scopeFactory.CreateAsyncScope();
            var db = scope.ServiceProvider.GetRequiredService<RPContext>();
            var setting = await db.Settings.FirstOrDefaultAsync(s => s.Key == SettingsKey, cancellationToken);
            if (setting == null)
            {
                setting = new Settings
                {
                    Id = Guid.NewGuid().ToString("N"),
                    Key = SettingsKey,
                    Category = SettingsCategory,
                    Description = "串流诊断自动采集开关",
                    Value = enabled ? "true" : "false",
                    CreatedAt = DateTime.UtcNow
                };
                db.Settings.Add(setting);
            }
            else
            {
                setting.Value = enabled ? "true" : "false";
                setting.UpdatedAt = DateTime.UtcNow;
            }

            await db.SaveChangesAsync(cancellationToken);
        }

        private static JObject? BuildClientExtra(ClientVideoStats stats)
        {
            var obj = new JObject();
            if (stats.PacketsReceived.HasValue) obj["packetsReceived"] = stats.PacketsReceived;
            if (stats.FramesReceived.HasValue) obj["framesReceived"] = stats.FramesReceived;
            if (stats.FramesDecoded.HasValue) obj["framesDecoded"] = stats.FramesDecoded;
            if (stats.KeyFramesDecoded.HasValue) obj["keyFramesDecoded"] = stats.KeyFramesDecoded;
            if (stats.PliCount.HasValue) obj["pli"] = stats.PliCount;
            if (stats.FirCount.HasValue) obj["fir"] = stats.FirCount;
            if (stats.TotalFreezesDuration.HasValue) obj["totalFreezesDuration"] = stats.TotalFreezesDuration;
            return obj.Count > 0 ? obj : null;
        }

        private static string? Truncate(string? value, int max)
        {
            if (string.IsNullOrEmpty(value) || value.Length <= max)
            {
                return value;
            }

            return value[..max];
        }
    }
}
