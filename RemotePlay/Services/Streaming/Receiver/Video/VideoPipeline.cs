using System;
using System.Diagnostics;
using System.Threading;
using System.Threading.Channels;
using System.Threading.Tasks;
using Microsoft.Extensions.Logging;
using RemotePlay.Services.Streaming.Receiver.Rtp;
using SIPSorcery.Net;

namespace RemotePlay.Services.Streaming.Receiver.Video
{
    /// <summary>
    /// WebRTC 视频发送管道：短队列 + pacing + 可选 RTP 分包/RTX 缓存。
    /// </summary>
    internal sealed class VideoPipeline : IDisposable
    {
        // 留出瞬时抖动余量，且用 Wait 禁止 DropOldest 静默吞掉中间 P 帧破坏 HEVC 参考链
        private const int QUEUE_CAPACITY = 16;
        private static readonly TimeSpan SlowSendThreshold = TimeSpan.FromMilliseconds(50);
        private static readonly TimeSpan HighQueueAgeThreshold = TimeSpan.FromMilliseconds(40);
        private const uint VIDEO_CLOCK_RATE = 90000;
        private const uint DEFAULT_FRAME_DURATION = VIDEO_CLOCK_RATE / 60;
        private static readonly TimeSpan KeyframeRetryInterval = TimeSpan.FromSeconds(1);
        private static readonly TimeSpan MaxWaitForIdr = TimeSpan.FromSeconds(5);
        private static readonly TimeSpan StatsLogInterval = TimeSpan.FromSeconds(5);

        private readonly ILogger? _logger;
        private readonly RTCPeerConnection _peerConnection;
        private readonly Channel<VideoFrame> _channel;
        private readonly CancellationTokenSource _cts = new();
        private readonly Task _sendTask;
        private readonly object _stateLock = new();
        private readonly RtpPacketCache _rtpCache = new(256, TimeSpan.FromMilliseconds(150));
        private VideoRtpPacketizer? _packetizer;

        private volatile bool _isHevc;
        private volatile bool _waitingForIdr = true;
        private long _waitingSinceTicks;
        private long _lastKeyframeRequestTicks;

        private long _frameIndex;
        private long _sentCount;
        private long _failedCount;
        private long _droppedCount;
        private long _lastStatsLogTicks;
        private long _lastSlowSendLogTicks;
        private long _lastHighQueueAgeLogTicks;
        private long _pacingBudgetBytes;
        private long _lastPacingTicks;
        /// <summary>上一帧实际发出的墙钟；用于按实时推进 RTP 时间戳，避免固定 60fps cadence 在突发发送时把浏览器 JB 堆高。</summary>
        private long _lastRtpWallTicks;
        // 默认按局域网高码率预留；过低会在 4K/高码率 IDR 时把发送线程拖死 → 超时丢 P → HEVC 楔死
        private int _pacingBitrateBps = 80_000_000;
        private int _consecutiveDeadlineDrops;

        // 诊断窗口统计（除 _windowIdrReceived 外只在发送线程中读写）
        private long _windowIdrReceived;
        private int _windowFrames;
        private int _windowIdrSent;
        private long _windowBytes;
        private int _windowMaxFrameBytes;
        private uint _windowMinDuration = uint.MaxValue;
        private uint _windowMaxDuration;
        private double _windowMaxSendMs;
        private double _windowQueueAgeSumMs;
        private double _windowMaxQueueAgeMs;
        private int _windowMaxQueueDepth;
        private long _windowRtpDurationSum;

        private Action<long>? _onPacketSent;
        private Action? _onKeyframeRequest;
        private Func<string>? _diagnosticsSuffix;
        private Action<VideoSendWindowStats>? _onWindowStats;

        public VideoPipeline(
            ILogger? logger,
            RTCPeerConnection peerConnection,
            string codec,
            uint videoSsrc = 0,
            int payloadType = 96,
            int? rtxPayloadType = null)
        {
            _logger = logger;
            _peerConnection = peerConnection ?? throw new ArgumentNullException(nameof(peerConnection));
            SetCodec(codec);

            _channel = Channel.CreateBounded<VideoFrame>(new BoundedChannelOptions(QUEUE_CAPACITY)
            {
                FullMode = BoundedChannelFullMode.Wait,
                SingleReader = true,
                SingleWriter = true
            });

            uint ssrc = videoSsrc != 0
                ? videoSsrc
                : (uint)Random.Shared.Next(1, int.MaxValue);
            _packetizer = new VideoRtpPacketizer(
                peerConnection,
                _rtpCache,
                ssrc,
                payloadType,
                _isHevc,
                rtxPayloadType);

            _waitingSinceTicks = Stopwatch.GetTimestamp();
            _lastPacingTicks = _waitingSinceTicks;
            _sendTask = Task.Run(SendLoopAsync);
        }

        public void SetOnPacketSent(Action<long> callback) => _onPacketSent = callback;

        public void SetOnKeyframeRequest(Action callback) => _onKeyframeRequest = callback;

        public void SetPacingBitrateBps(int bitrateBps)
        {
            if (bitrateBps > 0)
            {
                Interlocked.Exchange(ref _pacingBitrateBps, bitrateBps);
            }
        }

        public void ConfigureRtp(int payloadType, bool isHevc, int? rtxPayloadType = null)
        {
            _isHevc = isHevc;
            _packetizer?.SetCodec(isHevc);
            _packetizer?.SetPayloadType(payloadType);
            _packetizer?.SetRtxPayloadType(rtxPayloadType);
        }

        public bool TryRetransmit(ushort sequenceNumber) =>
            _packetizer?.TryRetransmit(sequenceNumber) ?? false;

        /// <summary>
        /// 附加到周期性诊断日志末尾的额外信息（例如 RTCP 统计）
        /// </summary>
        public void SetDiagnosticsSuffix(Func<string> suffix) => _diagnosticsSuffix = suffix;

        /// <summary>
        /// 每个诊断窗口结束时回调（用于落库采集）
        /// </summary>
        public void SetOnWindowStats(Action<VideoSendWindowStats>? callback) => _onWindowStats = callback;

        public void SetCodec(string? codec)
        {
            var normalized = codec?.Trim().ToLowerInvariant();
            _isHevc = normalized is "hevc" or "h265";
            _packetizer?.SetCodec(_isHevc);
        }

        /// <summary>
        /// 强制进入等待 IDR 状态（例如切换接收器后）。
        /// requestKeyframe=false 用于上层已在发送 IDRREQUEST 时，避免回调递归。
        /// </summary>
        public void EnterWaitForIdr(string reason, bool requestKeyframe = true)
        {
            lock (_stateLock)
            {
                if (!_waitingForIdr)
                {
                    _waitingForIdr = true;
                    _waitingSinceTicks = Stopwatch.GetTimestamp();
                }
            }
            if (requestKeyframe)
            {
                RequestKeyframe(reason, force: true);
            }
        }

        /// <summary>
        /// 接收一帧（packet[0] 为 header 类型字节）。由单一生产者线程调用。
        /// </summary>
        public bool OnFrame(byte[] packet, bool isKeyFrameHint)
        {
            if (packet == null || packet.Length <= 1 || _cts.IsCancellationRequested)
            {
                return false;
            }

            var payload = packet.AsSpan(1);
            bool isIdr = isKeyFrameHint || (_waitingForIdr && ContainsIdrNal(payload, _isHevc));
            long now = Stopwatch.GetTimestamp();
            if (isIdr)
            {
                Interlocked.Increment(ref _windowIdrReceived);
            }

            lock (_stateLock)
            {
                if (_waitingForIdr && !isIdr)
                {
                    Interlocked.Increment(ref _droppedCount);
                    var waited = Stopwatch.GetElapsedTime(_waitingSinceTicks, now);
                    // H.264 超时后可尝试恢复；HEVC 解码器一旦吃到坏 P 帧会直接楔死到黑屏，必须等到 IRAP
                    if (!_isHevc && waited > MaxWaitForIdr)
                    {
                        _logger?.LogWarning("⚠️ No keyframe after waiting {Seconds}s for IDR, resuming non-key frames (H264)", MaxWaitForIdr.TotalSeconds);
                        _waitingForIdr = false;
                    }
                    else
                    {
                        if (_isHevc && waited > MaxWaitForIdr &&
                            Stopwatch.GetElapsedTime(_lastKeyframeRequestTicks == 0 ? _waitingSinceTicks : _lastKeyframeRequestTicks, now) > KeyframeRetryInterval)
                        {
                            _logger?.LogWarning(
                                "⚠️ Still waiting for HEVC IRAP after {Seconds:F0}s; keep dropping P-frames and retry keyframe",
                                waited.TotalSeconds);
                        }
                        RequestKeyframe("waiting-for-idr", force: false);
                        return false;
                    }
                }

                if (isIdr)
                {
                    // 关键帧之前排队的帧都已过时，直接丢弃以降低延迟
                    int cleared = 0;
                    while (_channel.Reader.TryRead(out _))
                    {
                        cleared++;
                    }
                    if (cleared > 0)
                    {
                        Interlocked.Add(ref _droppedCount, cleared);
                    }
                    _waitingForIdr = false;
                }

                var frame = new VideoFrame(payload.ToArray(), isIdr, ++_frameIndex, now);
                if (_channel.Writer.TryWrite(frame))
                {
                    return true;
                }

                // DropOldest 理论上 TryWrite 仍应成功；若失败则丢帧并等 IDR
                Interlocked.Increment(ref _droppedCount);
                _waitingForIdr = true;
                _waitingSinceTicks = now;
                _logger?.LogWarning("⚠️ WebRTC video send queue full ({Capacity} frames), waiting for keyframe", QUEUE_CAPACITY);
            }

            RequestKeyframe("send-queue-full", force: true);
            return false;
        }

        private void RequestKeyframe(string reason, bool force)
        {
            var callback = _onKeyframeRequest;
            if (callback == null)
            {
                return;
            }

            long now = Stopwatch.GetTimestamp();
            long last = Interlocked.Read(ref _lastKeyframeRequestTicks);
            if (!force && last != 0 && Stopwatch.GetElapsedTime(last, now) < KeyframeRetryInterval)
            {
                return;
            }
            Interlocked.Exchange(ref _lastKeyframeRequestTicks, now);

            _logger?.LogDebug("🎯 Video pipeline requesting keyframe: {Reason}", reason);
            try
            {
                callback();
            }
            catch (Exception ex)
            {
                _logger?.LogWarning(ex, "Error invoking keyframe request callback");
            }
        }

        private async Task SendLoopAsync()
        {
            try
            {
                await foreach (var frame in _channel.Reader.ReadAllAsync(_cts.Token))
                {
                    if (_peerConnection.connectionState is RTCPeerConnectionState.closed or RTCPeerConnectionState.failed)
                    {
                        Interlocked.Increment(ref _failedCount);
                        continue;
                    }

                    try
                    {
                        long sendStart = Stopwatch.GetTimestamp();
                        double queueAgeMs = frame.ArrivalTicks > 0
                            ? Stopwatch.GetElapsedTime(frame.ArrivalTicks, sendStart).TotalMilliseconds
                            : 0;
                        int queueDepth = _channel.Reader.Count;

                        // 超时丢弃过期 P 帧；HEVC 丢任意 P 帧都会断参考链楔死，必须立即进 wait-IDR
                        const double deadlineMs = 150;
                        if (queueAgeMs > deadlineMs && !frame.IsIdr)
                        {
                            Interlocked.Increment(ref _droppedCount);
                            _consecutiveDeadlineDrops++;
                            if (_isHevc || _consecutiveDeadlineDrops >= 3)
                            {
                                EnterWaitForIdr("frame-deadline-exceeded");
                                _consecutiveDeadlineDrops = 0;
                            }
                            continue;
                        }

                        _consecutiveDeadlineDrops = 0;

                        uint duration = DEFAULT_FRAME_DURATION;

                        await PaceAsync(frame.Data.Length, _cts.Token);

                        // 按墙钟推进 RTP 时间戳，避免固定 60fps cadence 在突发发送时把浏览器 JB 堆高
                        long rtpNow = Stopwatch.GetTimestamp();
                        long lastRtpWall = Interlocked.Read(ref _lastRtpWallTicks);
                        if (lastRtpWall > 0)
                        {
                            double elapsedSec = Stopwatch.GetElapsedTime(lastRtpWall, rtpNow).TotalSeconds;
                            duration = (uint)Math.Clamp(
                                elapsedSec * VIDEO_CLOCK_RATE,
                                VIDEO_CLOCK_RATE / 120.0,  // ~8.3ms
                                VIDEO_CLOCK_RATE / 30.0); // ~33ms
                        }
                        Interlocked.Exchange(ref _lastRtpWallTicks, rtpNow);

                        if (_packetizer != null)
                        {
                            _packetizer.SendFrame(frame.Data, duration, frame.IsIdr);
                        }
                        else
                        {
                            _peerConnection.SendVideo(duration, frame.Data);
                        }

                        Interlocked.Increment(ref _sentCount);
                        _onPacketSent?.Invoke(frame.FrameIndex);

                        var sendTime = Stopwatch.GetElapsedTime(sendStart);
                        _windowFrames++;
                        if (frame.IsIdr) _windowIdrSent++;
                        _windowBytes += frame.Data.Length;
                        _windowMaxFrameBytes = Math.Max(_windowMaxFrameBytes, frame.Data.Length);
                        _windowMinDuration = Math.Min(_windowMinDuration, duration);
                        _windowMaxDuration = Math.Max(_windowMaxDuration, duration);
                        _windowMaxSendMs = Math.Max(_windowMaxSendMs, sendTime.TotalMilliseconds);
                        _windowQueueAgeSumMs += queueAgeMs;
                        _windowMaxQueueAgeMs = Math.Max(_windowMaxQueueAgeMs, queueAgeMs);
                        _windowMaxQueueDepth = Math.Max(_windowMaxQueueDepth, queueDepth + 1); // +1 含正在发送的本帧
                        _windowRtpDurationSum += duration;

                        if (sendTime > SlowSendThreshold && Stopwatch.GetElapsedTime(_lastSlowSendLogTicks) > StatsLogInterval)
                        {
                            _lastSlowSendLogTicks = Stopwatch.GetTimestamp();
                            _logger?.LogWarning("⚠️ SendVideo took {Ms:F0}ms (frame size {Size} bytes, IDR={Idr}); sender may be blocked",
                                sendTime.TotalMilliseconds, frame.Data.Length, frame.IsIdr);
                        }

                        if (queueAgeMs >= HighQueueAgeThreshold.TotalMilliseconds
                            && Stopwatch.GetElapsedTime(_lastHighQueueAgeLogTicks) > StatsLogInterval)
                        {
                            _lastHighQueueAgeLogTicks = Stopwatch.GetTimestamp();
                            _logger?.LogWarning(
                                "⚠️ Frame queue age high: {AgeMs:F0}ms (queueDepth≈{Depth}, IDR={Idr}, size={Size}B); server send backlog may inflate client jitter buffer",
                                queueAgeMs, queueDepth + 1, frame.IsIdr, frame.Data.Length);
                        }
                    }
                    catch (Exception ex)
                    {
                        Interlocked.Increment(ref _failedCount);
                        _logger?.LogWarning(ex, "SendVideo failed: FrameIndex={Index}", frame.FrameIndex);
                        EnterWaitForIdr("send-failed");
                    }

                    LogStatsIfDue();
                }
            }
            catch (OperationCanceledException) { }
            catch (Exception ex)
            {
                _logger?.LogError(ex, "WebRTC video send loop exited unexpectedly");
            }
        }

        private async Task PaceAsync(int frameBytes, CancellationToken ct)
        {
            long now = Stopwatch.GetTimestamp();
            long last = Interlocked.Read(ref _lastPacingTicks);
            double elapsedSec = last > 0 ? Stopwatch.GetElapsedTime(last, now).TotalSeconds : 0;
            Interlocked.Exchange(ref _lastPacingTicks, now);

            int bitrate = Math.Max(500_000, Volatile.Read(ref _pacingBitrateBps));
            long budget = Interlocked.Read(ref _pacingBudgetBytes);
            budget += (long)(bitrate / 8.0 * Math.Min(elapsedSec, 0.25));
            // 最多积 40ms 突发额度
            long maxBurst = bitrate / 8 / 25;
            if (budget > maxBurst)
            {
                budget = maxBurst;
            }

            budget -= frameBytes;
            Interlocked.Exchange(ref _pacingBudgetBytes, budget);
            if (budget >= 0)
            {
                return;
            }

            double waitSec = (-budget) * 8.0 / bitrate;
            double rawWaitMs = waitSec * 1000.0;
            // Windows 默认定时器粒度约 15.6ms，微小透支直接发送，避免 Task.Delay(1) 反而阻塞一整帧
            if (rawWaitMs < 12.0)
            {
                return;
            }
            int waitMs = (int)Math.Clamp(rawWaitMs, 12, 16);
            await Task.Delay(waitMs, ct);
            Interlocked.Exchange(ref _pacingBudgetBytes, 0);
        }

        private void LogStatsIfDue()
        {
            long now = Stopwatch.GetTimestamp();
            if (_lastStatsLogTicks == 0)
            {
                _lastStatsLogTicks = now;
                return;
            }

            var elapsed = Stopwatch.GetElapsedTime(_lastStatsLogTicks, now);
            if (elapsed < StatsLogInterval)
            {
                return;
            }
            _lastStatsLogTicks = now;

            string suffix = string.Empty;
            try
            {
                suffix = _diagnosticsSuffix?.Invoke() ?? string.Empty;
            }
            catch (Exception ex)
            {
                _logger?.LogDebug(ex, "Failed to get diagnostics suffix");
            }

            double avgQueueAgeMs = _windowFrames > 0 ? _windowQueueAgeSumMs / _windowFrames : 0;
            double bitrateKbps = _windowBytes * 8 / 1000.0 / elapsed.TotalSeconds;
            int queueNow = _channel.Reader.Count;
            long droppedTotal = Interlocked.Read(ref _droppedCount);
            bool waitingForIdr = _waitingForIdr;
            double wallClockMs = elapsed.TotalMilliseconds;
            // 窗口内累加的 RTP duration（90kHz）换算成毫秒；与墙钟对比可发现媒体时钟是否超前
            double rtpClockMs = _windowRtpDurationSum * 1000.0 / VIDEO_CLOCK_RATE;
            double timelineDriftMs = rtpClockMs - wallClockMs;

            _logger?.LogDebug(
                "WebRTC send diagnostics: frames={Frames} (IDR sent={IdrSent}, IDR received={IdrReceived}) bitrate={Kbps:F0}kbps maxFrame={MaxFrame}B " +
                "RTP frame interval={MinDur}-{MaxDur} SendVideo max={MaxSendMs:F1}ms " +
                "queueAge avg/max={QueueAgeAvgMs:F0}/{QueueAgeMaxMs:F0}ms queueDepth now/max={QueueNow}/{QueueMax} " +
                "rtpClock={RtpClockMs:F0}ms wall={WallMs:F0}ms drift={DriftMs:F0}ms " +
                "total sent/dropped/failed={Sent}/{Dropped}/{Failed} waitingForIdr={Waiting} {Suffix}",
                _windowFrames, _windowIdrSent, Interlocked.Exchange(ref _windowIdrReceived, 0),
                bitrateKbps, _windowMaxFrameBytes,
                _windowFrames > 0 ? _windowMinDuration : 0, _windowMaxDuration, _windowMaxSendMs,
                avgQueueAgeMs, _windowMaxQueueAgeMs, queueNow, _windowMaxQueueDepth,
                rtpClockMs, wallClockMs, timelineDriftMs,
                Interlocked.Read(ref _sentCount), droppedTotal, Interlocked.Read(ref _failedCount),
                waitingForIdr, suffix);

            try
            {
                _onWindowStats?.Invoke(new VideoSendWindowStats(
                    FramesWindow: _windowFrames,
                    BitrateKbps: bitrateKbps,
                    SendVideoMaxMs: _windowMaxSendMs,
                    QueueAgeAvgMs: avgQueueAgeMs,
                    QueueAgeMaxMs: _windowMaxQueueAgeMs,
                    QueueDepth: queueNow,
                    QueueDepthMax: _windowMaxQueueDepth,
                    DroppedTotal: droppedTotal,
                    WaitingForIdr: waitingForIdr,
                    RtpClockMs: rtpClockMs,
                    WallClockMs: wallClockMs,
                    TimelineDriftMs: timelineDriftMs));
            }
            catch (Exception ex)
            {
                _logger?.LogDebug(ex, "VideoPipeline window stats callback failed");
            }

            _windowFrames = 0;
            _windowIdrSent = 0;
            _windowBytes = 0;
            _windowMaxFrameBytes = 0;
            _windowMinDuration = uint.MaxValue;
            _windowMaxDuration = 0;
            _windowMaxSendMs = 0;
            _windowQueueAgeSumMs = 0;
            _windowMaxQueueAgeMs = 0;
            _windowMaxQueueDepth = 0;
            _windowRtpDurationSum = 0;
        }

        public (long sent, long failed, long dropped, int queueSize) GetStats()
        {
            return (Interlocked.Read(ref _sentCount), Interlocked.Read(ref _failedCount),
                Interlocked.Read(ref _droppedCount), _channel.Reader.Count);
        }

        /// <summary>
        /// 扫描 Annex-B 码流判断是否包含 IDR/IRAP NAL。
        /// </summary>
        internal static bool ContainsIdrNal(ReadOnlySpan<byte> data, bool isHevc)
        {
            for (int i = 0; i + 3 < data.Length; i++)
            {
                if (data[i] != 0x00 || data[i + 1] != 0x00)
                {
                    continue;
                }

                int nalStart;
                if (data[i + 2] == 0x01)
                {
                    nalStart = i + 3;
                }
                else if (data[i + 2] == 0x00 && data[i + 3] == 0x01)
                {
                    nalStart = i + 4;
                }
                else
                {
                    continue;
                }

                if (nalStart >= data.Length)
                {
                    return false;
                }

                byte header = data[nalStart];
                if (isHevc)
                {
                    int type = (header >> 1) & 0x3F;
                    if (type is >= 16 and <= 21)
                    {
                        return true;
                    }
                }
                else if ((header & 0x1F) == 5)
                {
                    return true;
                }

                i = nalStart;
            }

            return false;
        }

        public void Dispose()
        {
            if (_cts.IsCancellationRequested)
            {
                return;
            }

            _cts.Cancel();
            _channel.Writer.TryComplete();
            try
            {
                _sendTask.Wait(TimeSpan.FromMilliseconds(500));
            }
            catch (Exception ex)
            {
                _logger?.LogDebug(ex, "VideoPipeline: exception while waiting for send task to exit");
            }
            _cts.Dispose();
        }
    }

    internal readonly record struct VideoSendWindowStats(
        int FramesWindow,
        double BitrateKbps,
        double SendVideoMaxMs,
        double QueueAgeAvgMs,
        double QueueAgeMaxMs,
        int QueueDepth,
        int QueueDepthMax,
        long DroppedTotal,
        bool WaitingForIdr,
        double RtpClockMs,
        double WallClockMs,
        double TimelineDriftMs);
}
