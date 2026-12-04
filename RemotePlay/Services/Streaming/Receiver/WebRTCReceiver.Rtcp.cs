using SIPSorcery.Net;
using SIPSorcery.core;
using System;
using System.Linq;
using System.Net;
using System.Threading;
using RemotePlay.Services.Streaming.Quality;

namespace RemotePlay.Services.Streaming.Receiver
{
    /// <summary>
    /// 浏览器侧视频接收统计（来自 RTCP Receiver Report）
    /// </summary>
    public readonly record struct BrowserVideoReceptionStats(
        double FractionLost,
        int CumulativePacketsLost,
        uint ExtendedHighestSequenceNumber,
        uint JitterRtpUnits,
        DateTime ReceivedAtUtc);

    public sealed partial class WebRTCReceiver
    {
        private static readonly TimeSpan KEYFRAME_REQUEST_COOLDOWN = TimeSpan.FromSeconds(1);
        private static readonly TimeSpan RTCP_SUMMARY_INTERVAL = TimeSpan.FromSeconds(10);
        private readonly object _rtcpLock = new();
        private DateTime _lastKeyframeRequestTime = DateTime.MinValue;
        private BrowserVideoReceptionStats? _browserVideoStats;
        private bool _rtcpSubscribed;
        private long _rtcpReportCount;
        private long _rtcpKeyframeFeedbackCount;
        private long _rtcpLossKeyframeCount;
        private long _rtcpNackCount;
        private long _rtcpNackRetransmitted;
        private DateTime _lastRtcpSummaryTime = DateTime.UtcNow;
        private double _rrLossEwma;
        private int _rrLossHighWindows;
        private TWCCBitrateController? _twccController;
        private readonly StreamQualityController _qualityController = new();

        /// <summary>
        /// 最近一次浏览器回报的视频接收统计
        /// </summary>
        public BrowserVideoReceptionStats? BrowserVideoStats
        {
            get
            {
                lock (_rtcpLock)
                {
                    return _browserVideoStats;
                }
            }
        }

        public StreamQualityController QualityController => _qualityController;

        private void SubscribeRtcpFeedback()
        {
            if (_peerConnection == null || _rtcpSubscribed)
            {
                return;
            }

            _twccController ??= new TWCCBitrateController();
            _twccController.OnBitrateChange -= OnTwccBitrateChanged;
            _twccController.OnBitrateChange += OnTwccBitrateChanged;
            // LAN 默认上限贴近常见 1080p 目标；后续可由会话码率覆盖
            _twccController.CalculateMaxBitrate(1920, 1080, 60, SIPSorceryMedia.Abstractions.VideoCodecsEnum.H264);

            _peerConnection.OnReceiveReport += OnRtcpReportReceived;
            _rtcpSubscribed = true;
        }

        private void UnsubscribeRtcpFeedback()
        {
            if (_peerConnection == null || !_rtcpSubscribed)
            {
                return;
            }

            _peerConnection.OnReceiveReport -= OnRtcpReportReceived;
            if (_twccController != null)
            {
                _twccController.OnBitrateChange -= OnTwccBitrateChanged;
            }
            _rtcpSubscribed = false;
        }

        private void OnTwccBitrateChanged(object? sender, BitrateUpdateEventArgs e)
        {
            _qualityController.UpdateTwccBitrate(e.Bitrate);
            // TWCC 估计常远低于主机实际码率；pacing 地板过低会在高码率时堆积 → 超时丢帧 → HEVC 冻结
            int floorBps = Math.Max(_targetPacingBitrateBps, 40_000_000);
            _videoPipeline?.SetPacingBitrateBps(Math.Max(floorBps, e.Bitrate));
        }

        private void OnRtcpReportReceived(IPEndPoint remoteEndPoint, SDPMediaTypesEnum mediaType, RTCPCompoundPacket packet)
        {
            try
            {
                Interlocked.Increment(ref _rtcpReportCount);

                if (packet.TWCCFeedback != null && _twccController != null)
                {
                    _twccController.ProcessFeedback(packet.TWCCFeedback);
                }

                var feedback = packet.Feedback;
                if (feedback != null)
                {
                    if (feedback.Header.PacketType == RTCPReportTypesEnum.PSFB &&
                        (feedback.Header.PayloadFeedbackMessageType == PSFBFeedbackTypesEnum.PLI ||
                         feedback.Header.PayloadFeedbackMessageType == PSFBFeedbackTypesEnum.FIR))
                    {
                        Interlocked.Increment(ref _rtcpKeyframeFeedbackCount);
                        RequestKeyframeFromFeedback(feedback.Header.PayloadFeedbackMessageType.ToString());
                    }
                    else if (feedback.Header.PacketType == RTCPReportTypesEnum.RTPFB &&
                             feedback.Header.FeedbackMessageType == RTCPFeedbackTypesEnum.NACK)
                    {
                        HandleGenericNack(feedback);
                    }
                }

                if (mediaType == SDPMediaTypesEnum.video)
                {
                    var reports = packet.ReceiverReport?.ReceptionReports ?? packet.SenderReport?.ReceptionReports;
                    if (reports != null && reports.Count > 0)
                    {
                        var report = reports[0];
                        double fraction = report.FractionLost / 256.0;
                        lock (_rtcpLock)
                        {
                            _browserVideoStats = new BrowserVideoReceptionStats(
                                fraction,
                                report.PacketsLost,
                                report.ExtendedHighestSequenceNumber,
                                report.Jitter,
                                DateTime.UtcNow);
                        }

                        _qualityController.UpdateBrowserFractionLost(fraction);
                        MaybeRequestKeyframeFromLoss(fraction);
                    }
                }

                LogRtcpSummaryIfDue();
            }
            catch (Exception ex)
            {
                _logger.LogDebug(ex, "⚠️ Exception while processing RTCP report");
            }
        }

        private void HandleGenericNack(RTCPFeedback feedback)
        {
            Interlocked.Increment(ref _rtcpNackCount);
            // SIPSorcery 解析单个 PID+BLP；按 RFC4585 展开最多 17 个序号
            ushort pid = feedback.PID;
            ushort blp = feedback.BLP;
            bool anyRetransmitted = false;
            bool anyMissed = false;

            if (TryRetransmitSequence(pid))
            {
                anyRetransmitted = true;
            }
            else
            {
                anyMissed = true;
            }

            for (int i = 0; i < 16; i++)
            {
                if ((blp & (1 << i)) == 0)
                {
                    continue;
                }

                ushort seq = (ushort)(pid + i + 1);
                if (TryRetransmitSequence(seq))
                {
                    anyRetransmitted = true;
                }
                else
                {
                    anyMissed = true;
                }
            }

            if (anyRetransmitted)
            {
                Interlocked.Increment(ref _rtcpNackRetransmitted);
            }

            // 缓存未命中（过期）才升格为关键帧，避免任意丢包立刻打 IDR
            if (anyMissed && !anyRetransmitted)
            {
                RequestKeyframeFromFeedback("NACK-miss");
            }
        }

        private bool TryRetransmitSequence(ushort sequenceNumber)
        {
            return _videoPipeline?.TryRetransmit(sequenceNumber) ?? false;
        }

        private void MaybeRequestKeyframeFromLoss(double fractionLost)
        {
            // EWMA + 连续高丢包窗口，替代“任意丢 1 包就 IDR”
            const double alpha = 0.3;
            _rrLossEwma = (_rrLossEwma <= 0) ? fractionLost : (_rrLossEwma * (1 - alpha) + fractionLost * alpha);
            if (_rrLossEwma >= 0.08)
            {
                _rrLossHighWindows++;
            }
            else
            {
                _rrLossHighWindows = 0;
            }

            if (_rrLossHighWindows >= 3)
            {
                _rrLossHighWindows = 0;
                Interlocked.Increment(ref _rtcpLossKeyframeCount);
                RequestKeyframeFromFeedback("RR-loss-ewma");
            }
        }

        /// <summary>
        /// 记录浏览器 Answer 中协商到的 RTCP 反馈类型
        /// </summary>
        private void LogNegotiatedRtcpFeedback()
        {
            try
            {
                var sdp = _peerConnection?.remoteDescription?.sdp?.ToString();
                if (string.IsNullOrEmpty(sdp))
                {
                    return;
                }

                var feedbackLines = sdp.Split('\n')
                    .Select(l => l.Trim())
                    .Where(l => l.StartsWith("a=rtcp-fb:", StringComparison.OrdinalIgnoreCase))
                    .ToList();
                _logger.LogDebug("Browser-negotiated RTCP feedback: {Lines}",
                    feedbackLines.Count > 0 ? string.Join(" | ", feedbackLines) : "(none)");

                // 解析 RTX apt → PT
                int? rtxPt = null;
                foreach (var line in feedbackLines)
                {
                    // no-op; RTX 在 rtpmap/fmtp
                }

                foreach (var raw in sdp.Split('\n'))
                {
                    var line = raw.Trim();
                    if (!line.StartsWith("a=fmtp:", StringComparison.OrdinalIgnoreCase) ||
                        !line.Contains("apt=", StringComparison.OrdinalIgnoreCase))
                    {
                        continue;
                    }

                    var pt = line.Substring("a=fmtp:".Length).Split(' ', 2)[0];
                    if (int.TryParse(pt, out var parsed))
                    {
                        rtxPt = parsed;
                        break;
                    }
                }

                bool isHevc = _detectedVideoFormat.Contains("265", StringComparison.OrdinalIgnoreCase) ||
                              _detectedVideoFormat.Contains("hevc", StringComparison.OrdinalIgnoreCase);
                int mediaPt = isHevc ? _negotiatedPtHevc : _negotiatedPtH264;
                _videoPipeline?.ConfigureRtp(mediaPt, isHevc, rtxPt);
            }
            catch (Exception ex)
            {
                _logger.LogDebug(ex, "Failed to read negotiated RTCP feedback");
            }
        }

        private string GetRtcpDiagnostics()
        {
            BrowserVideoReceptionStats? stats;
            lock (_rtcpLock)
            {
                stats = _browserVideoStats;
            }

            return $"| RTCPReports={Interlocked.Read(ref _rtcpReportCount)} PLI/FIR={Interlocked.Read(ref _rtcpKeyframeFeedbackCount)} " +
                $"NACK={Interlocked.Read(ref _rtcpNackCount)}/{Interlocked.Read(ref _rtcpNackRetransmitted)} " +
                $"RRLossTriggers={Interlocked.Read(ref _rtcpLossKeyframeCount)} BrowserTotalLost={stats?.CumulativePacketsLost.ToString() ?? "noRR"} " +
                $"BWE={_qualityController.GetEstimatedBitrateKbps()?.ToString() ?? "-"}kbps";
        }

        private void LogRtcpSummaryIfDue()
        {
            var now = DateTime.UtcNow;
            BrowserVideoReceptionStats? stats;
            lock (_rtcpLock)
            {
                if (now - _lastRtcpSummaryTime < RTCP_SUMMARY_INTERVAL)
                {
                    return;
                }
                _lastRtcpSummaryTime = now;
                stats = _browserVideoStats;
            }

            _logger.LogDebug(
                "RTCP stats: reports={Reports}, PLI/FIR={Pli}, NACK={Nack}/{Rtx}, loss-triggered keyframes={LossKeyframes}, browser total lost={Lost}, recent loss rate={Fraction:P1}, BWE={Bwe}kbps",
                Interlocked.Read(ref _rtcpReportCount),
                Interlocked.Read(ref _rtcpKeyframeFeedbackCount),
                Interlocked.Read(ref _rtcpNackCount),
                Interlocked.Read(ref _rtcpNackRetransmitted),
                Interlocked.Read(ref _rtcpLossKeyframeCount),
                stats?.CumulativePacketsLost ?? 0,
                stats?.FractionLost ?? 0,
                _qualityController.GetEstimatedBitrateKbps());
        }

        private void RequestKeyframeFromFeedback(string source)
        {
            lock (_rtcpLock)
            {
                var now = DateTime.UtcNow;
                if (_lastKeyframeRequestTime != DateTime.MinValue &&
                    (now - _lastKeyframeRequestTime) < KEYFRAME_REQUEST_COOLDOWN)
                {
                    return;
                }

                _lastKeyframeRequestTime = now;
            }

            _logger.LogDebug("🎯 Received browser RTCP {Source}, requesting keyframe", source);
            OnKeyframeRequested?.Invoke(this, EventArgs.Empty);
        }
    }
}
