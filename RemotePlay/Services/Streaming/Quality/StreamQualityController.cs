using System;
using RemotePlay.Models.WebRTC;

namespace RemotePlay.Services.Streaming.Quality
{
    /// <summary>
    /// 聚合 TWCC BWE、浏览器 RR/ClientStats，输出给 CongestionReport 的下游丢包与目标码率。
    /// </summary>
    public sealed class StreamQualityController
    {
        private readonly object _lock = new();
        private double _twccBitrateBps;
        private double _targetBitrateBps;
        private double _browserFractionLost;
        private DateTime _lastBrowserRrUtc = DateTime.MinValue;
        private double _clientImpliedLoss;
        private DateTime _lastClientStatsUtc = DateTime.MinValue;
        private DateTime _lastTwccUtc = DateTime.MinValue;
        private ClientVideoStats? _lastClientStats;
        private double _prevPacketsReceived = -1;
        private double _prevPacketsLost = -1;

        public void SetTargetBitrateBps(double bps)
        {
            lock (_lock)
            {
                _targetBitrateBps = Math.Max(0, bps);
            }
        }

        public void UpdateTwccBitrate(int bitrateBps)
        {
            lock (_lock)
            {
                _twccBitrateBps = Math.Max(0, bitrateBps);
                _lastTwccUtc = DateTime.UtcNow;
            }
        }

        public void UpdateBrowserFractionLost(double fractionLost)
        {
            lock (_lock)
            {
                _browserFractionLost = Math.Clamp(fractionLost, 0, 1);
                _lastBrowserRrUtc = DateTime.UtcNow;
            }
        }

        public void UpdateClientStats(ClientVideoStats stats)
        {
            if (stats == null)
            {
                return;
            }

            lock (_lock)
            {
                _lastClientStats = stats;
                _lastClientStatsUtc = DateTime.UtcNow;

                // 只把「明确的接收侧恶化」映射成丢包。不要用 PresentFps：
                // 60 解码 / 30 呈现在很多显示器/浏览器上是常态，会把假 3~4% 丢包钉死整场，
                // 再经 BrowserPacketLossReportedMax 封顶后，PS5 ABR 一直压在亚 Mbps。
                double implied = 0;
                bool decoderAlive = stats.DecodeFps is > 1;

                if (decoderAlive && stats.JitterBufferDelayMs is > 250)
                {
                    implied = Math.Max(implied, 0.02);
                }

                // WebRTC packetsLost/Received 是累计值，必须用采样差分，否则早期一次丢包会粘住整场。
                if (stats.PacketsReceived is double recv && stats.PacketsLost is double lost)
                {
                    if (_prevPacketsReceived >= 0 && recv >= _prevPacketsReceived && lost >= _prevPacketsLost)
                    {
                        double dRecv = recv - _prevPacketsReceived;
                        double dLost = lost - _prevPacketsLost;
                        double dTotal = dRecv + dLost;
                        if (dTotal >= 20 && dLost > 0)
                        {
                            double intervalLoss = dLost / dTotal;
                            if (intervalLoss >= 0.02)
                            {
                                implied = Math.Max(implied, Math.Clamp(intervalLoss, 0.02, 0.25));
                            }
                        }
                    }

                    _prevPacketsReceived = recv;
                    _prevPacketsLost = lost;
                }

                _clientImpliedLoss = implied;
            }
        }

        /// <summary>
        /// 供 CongestionControl 合并的下游丢包率（0~1）。
        /// </summary>
        public double GetDownstreamLossRatio()
        {
            lock (_lock)
            {
                double loss = 0;

                // RR FractionLost 只保留短窗口，避免旧区间粘住
                if (_browserFractionLost > 0 &&
                    DateTime.UtcNow - _lastBrowserRrUtc < TimeSpan.FromSeconds(2))
                {
                    loss = _browserFractionLost;
                }

                if (_clientImpliedLoss > 0 &&
                    DateTime.UtcNow - _lastClientStatsUtc < TimeSpan.FromSeconds(3))
                {
                    loss = Math.Max(loss, _clientImpliedLoss);
                }

                // 故意不用 TWCC→假丢包：码率已被 ABR 压低后，估计码率/目标比会长期 <0.7，
                // 再报丢包会形成「低码率 → 假丢包 → 更低码率」的死锁。

                return Math.Clamp(loss, 0, 1);
            }
        }

        public int? GetEstimatedBitrateKbps()
        {
            lock (_lock)
            {
                if (_twccBitrateBps <= 0 || DateTime.UtcNow - _lastTwccUtc > TimeSpan.FromSeconds(3))
                {
                    return null;
                }

                return (int)Math.Round(_twccBitrateBps / 1000.0);
            }
        }

        public ClientVideoStats? LastClientStats
        {
            get
            {
                lock (_lock)
                {
                    return _lastClientStats;
                }
            }
        }
    }
}
