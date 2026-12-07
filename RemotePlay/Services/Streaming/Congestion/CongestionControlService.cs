using System.Buffers.Binary;
using RemotePlay.Services.Streaming.Congestion;

namespace RemotePlay.Services.Streaming
{
    /// <summary>
    /// 拥塞控制服务 - 定期向主机报告网络统计信息
    /// 让主机能够动态调整码率和质量
    /// </summary>
    public class CongestionControlService : IDisposable
    {
        #region Constants
        
        // 上报间隔（固定 200ms）
        private const int CONGESTION_CONTROL_INTERVAL_MS = 200;
        
        // 拥塞控制包大小（15 字节 = 0x0f）
        private const int CONGESTION_PACKET_SIZE = 15;
        
        // 上报给主机的丢包率上限：主机对丢包反应激进，按真实值上报时码率和分辨率会降得过快
        public const double DEFAULT_PACKET_LOSS_MAX = 0.05; 
        
        #endregion

        #region Fields
        
        private readonly ILogger<CongestionControlService> _logger;
        private readonly Func<byte[], Task> _sendRawFunc;  // 发送原始包的回调
        private readonly Func<ulong> _getKeyPosFunc;       // 获取 key_pos 的回调
        private readonly Func<(ushort, ushort)>? _getPacketStatsFunc;  // 获取包统计的回调（可选，应该返回增量值并重置）
        private readonly Func<double>? _getDownstreamLossFunc;         // 获取下游（服务端→浏览器）丢包率的回调（可选，0~1）
        private DateTime _lastDownstreamLossLog = DateTime.MinValue;
        
        private CancellationTokenSource? _cts;
        private Task? _congestionLoop;
        
        private double _packetLossMax = DEFAULT_PACKET_LOSS_MAX; // 上报丢包率上限
        private double _packetLoss = 0; // 当前丢失率
        private readonly object _recentWindowLock = new();
        private readonly (ulong Received, ulong Lost)[] _recentWindows = new (ulong, ulong)[10]; // 最近 10 × 200ms = 2s
        private int _recentWindowCursor;
        private int _recentWindowCount;

        private bool _isRunning = false;
        
        #endregion

        #region Constructor & Lifecycle
        
        /// <summary>
        /// 创建拥塞控制服务
        /// </summary>
        /// <param name="logger">日志</param>
        /// <param name="sendRawFunc">发送原始包的回调函数</param>
        /// <param name="getKeyPosFunc">获取当前 key_pos 的回调函数</param>
        /// <param name="getPacketStatsFunc">获取包统计的回调函数（可选，应该返回增量值并重置统计）</param>
        /// <param name="packetLossMax">上报给主机的丢包率上限（默认 0.05），超过时按上限上报</param>
        /// <param name="getDownstreamLossFunc">获取下游丢包率的回调（可选），在主机段丢包截断之后合并，不受 packetLossMax 限制</param>
        public CongestionControlService(
            ILogger<CongestionControlService> logger,
            Func<byte[], Task> sendRawFunc,
            Func<ulong> getKeyPosFunc,
            Func<(ushort, ushort)>? getPacketStatsFunc = null,
            double packetLossMax = DEFAULT_PACKET_LOSS_MAX,
            Func<double>? getDownstreamLossFunc = null)
        {
            _logger = logger;
            _sendRawFunc = sendRawFunc;
            _getKeyPosFunc = getKeyPosFunc;
            _getPacketStatsFunc = getPacketStatsFunc;
            _packetLossMax = packetLossMax;
            _getDownstreamLossFunc = getDownstreamLossFunc;
        }
        
        /// <summary>
        /// 启动拥塞控制循环
        /// </summary>
        public void Start()
        {
            if (_isRunning)
            {
                _logger.LogWarning("CongestionControl already running");
                return;
            }
            
            _cts = new CancellationTokenSource();
            _congestionLoop = Task.Run(() => CongestionLoopAsync(_cts.Token), _cts.Token);
            _isRunning = true;
            
        }
        
        /// <summary>
        /// 停止拥塞控制循环
        /// </summary>
        public async Task StopAsync()
        {
            if (!_isRunning) return;
            
            _cts?.Cancel();
            
            if (_congestionLoop != null)
            {
                try
                {
                    await _congestionLoop;
                }
                catch (OperationCanceledException)
                {
                    // Expected
                }
            }
            
            _isRunning = false;
        }
        
        /// <summary>
        /// 获取最近约 2 秒（10 个 200ms 窗口）PS5→后端上游收包与丢包统计
        /// </summary>
        public (double LossPct, ulong LostPackets, ulong ReceivedPackets) GetRecentUpstreamStats()
        {
            ulong recvSum = 0;
            ulong lostSum = 0;
            lock (_recentWindowLock)
            {
                for (int i = 0; i < _recentWindowCount; i++)
                {
                    recvSum += _recentWindows[i].Received;
                    lostSum += _recentWindows[i].Lost;
                }
            }

            ulong total = recvSum + lostSum;
            double pct = total > 0 ? (double)lostSum * 100.0 / total : 0.0;
            return (pct, lostSum, recvSum);
        }

        public void Dispose()
        {
            // 使用超时机制，避免 Dispose 阻塞太久
            try
            {
                var stopTask = StopAsync();
                var timeoutTask = Task.Delay(1000); // 最多等待 1 秒
                var completedTask = Task.WhenAny(stopTask, timeoutTask).GetAwaiter().GetResult();
                
                if (completedTask == timeoutTask)
                {
                    _logger.LogWarning("CongestionControl StopAsync timed out (1s), continuing dispose");
                }
            }
            catch (Exception ex)
            {
                _logger.LogWarning(ex, "CongestionControl dispose error, continuing");
            }
            
            _cts?.Dispose();
        }
        
        #endregion

        #region Congestion Loop
        
        /// <summary>
        /// 拥塞控制主循环
        /// 每 200ms 发送一次拥塞控制包，报告网络统计信息
        /// </summary>
        private async Task CongestionLoopAsync(CancellationToken ct)
        {
            
            int packetCount = 0;
            
            while (!ct.IsCancellationRequested)
            {
                try
                {
                    // 固定间隔（200ms）
                    await Task.Delay(CONGESTION_CONTROL_INTERVAL_MS, ct);
                    
                    // 获取包统计信息（应该返回增量值并重置）
                    ulong received;
                    ulong lost;
                    
                    if (_getPacketStatsFunc != null)
                    {
                        var (received16, lost16) = _getPacketStatsFunc();
                        received = received16;
                        lost = lost16;
                    }
                    else
                    {
                        // 如果没有回调函数，使用默认值
                        received = 0;
                        lost = 0;
                    }
                    
                    // 计算丢失率
                    ulong total = received + lost;
                    _packetLoss = total > 0 ? (double)lost / total : 0;
                    lock (_recentWindowLock)
                    {
                        _recentWindows[_recentWindowCursor] = (received, lost);
                        _recentWindowCursor = (_recentWindowCursor + 1) % _recentWindows.Length;
                        if (_recentWindowCount < _recentWindows.Length)
                        {
                            _recentWindowCount++;
                        }
                    }
                    
                    // 周期统计仅 Debug；有可感知丢包时升到 Information
                    if (total > 0)
                    {
                        var statsLevel = _packetLoss >= 0.005 ? LogLevel.Information : LogLevel.Debug;
                        if (statsLevel == LogLevel.Information || packetCount % 25 == 0)
                        {
                            _logger.Log(
                                statsLevel,
                                "Congestion control stats: received={Received}, lost={Lost}, total={Total}, loss_rate={LossRate:P2}",
                                received, lost, total, _packetLoss);
                        }
                    }
                    
                    if (_packetLoss > _packetLossMax)
                    {
                        _logger.LogDebug(
                            "Clamping reported packet loss: measured={LossRate:P2} reported_max={Threshold:P2}",
                            _packetLoss, _packetLossMax);
                        lost = (ulong)(total * _packetLossMax);
                        received = total - lost;
                    }

                    (received, lost) = MergeDownstreamLoss(received, lost);
                    
                    var packet = BuildCongestionPacket((ushort)received, (ushort)lost);
                    await _sendRawFunc(packet);
                    
                    // 记录发送确认（仅在调试模式下）
                    _logger.LogTrace("Sent congestion control packet: received={Received}, lost={Lost}", received, lost);
                    
                    packetCount++;
                }
                catch (OperationCanceledException)
                {
                    break;
                }
                catch (Exception ex)
                {
                    _logger.LogError(ex, "Error in CongestionControl loop");
                    await Task.Delay(100, ct);  // 短暂延迟后继续
                }
            }
            
        }

        /// <summary>
        /// 合并下游丢包率：combined = 1 - (1 - 主机段丢包率) × (1 - 下游丢包率)。
        /// 上游窗口无样本时仍合成样本量，确保浏览器丢包能驱动主机 ABR。
        /// </summary>
        private (ulong received, ulong lost) MergeDownstreamLoss(ulong received, ulong lost)
        {
            if (_getDownstreamLossFunc == null)
            {
                return (received, lost);
            }

            double downstreamLoss = Math.Clamp(_getDownstreamLossFunc(), 0.0, 1.0);
            if (downstreamLoss <= 0)
            {
                return (received, lost);
            }

            ulong total = received + lost;
            if (total == 0)
            {
                // 本窗口没有主机段统计时，用合成样本把浏览器丢包传给 PS
                const ulong syntheticTotal = 1000;
                ulong syntheticLost = Math.Min(
                    syntheticTotal,
                    (ulong)Math.Round(syntheticTotal * downstreamLoss));

                if (downstreamLoss >= 0.02 && DateTime.UtcNow - _lastDownstreamLossLog > TimeSpan.FromSeconds(5))
                {
                    _lastDownstreamLossLog = DateTime.UtcNow;
                    _logger.LogInformation(
                        "📉 Browser-side loss {BrowserLoss:P1} reported without host samples: synthetic {Lost}/{Total}",
                        downstreamLoss, syntheticLost, syntheticTotal);
                }

                return (syntheticTotal - syntheticLost, syntheticLost);
            }

            double hostLoss = (double)lost / total;
            double combined = 1 - (1 - hostLoss) * (1 - downstreamLoss);
            ulong combinedLost = Math.Min(total, Math.Max(lost, (ulong)Math.Round(total * combined)));

            if (downstreamLoss >= 0.02 && DateTime.UtcNow - _lastDownstreamLossLog > TimeSpan.FromSeconds(5))
            {
                _lastDownstreamLossLog = DateTime.UtcNow;
                _logger.LogInformation(
                    "📉 Browser-side loss {BrowserLoss:P1} merged into congestion report: host loss {HostLoss:P1} -> reported {Combined:P1} ({Lost}/{Total})",
                    downstreamLoss, hostLoss, (double)combinedLost / total, combinedLost, total);
            }

            return (total - combinedLost, combinedLost);
        }
        
        #endregion

        #region Packet Building
        
        /// <summary>
        /// 构造拥塞控制包
        /// 
        /// 格式（15 字节 = 0x0f）：
        /// [0x00] Packet Type = 0x05 (TAKION_PACKET_TYPE_CONGESTION)
        /// [0x01-0x02] word_0 = 0x0000 (固定值，总是 0)
        /// [0x03-0x04] Packets Received (uint16, big-endian)
        /// [0x05-0x06] Packets Lost (uint16, big-endian)
        /// [0x07-0x0a] GMAC (4 bytes, 稍后由加密层填充)
        /// [0x0b-0x0e] Key Position (uint32, big-endian)
        /// </summary>
        private byte[] BuildCongestionPacket(ushort received, ushort lost)
        {
            var buffer = new byte[CONGESTION_PACKET_SIZE];
            int offset = 0;
            
            // [0x00] Packet Type
            buffer[offset++] = 0x05;  // TAKION_PACKET_TYPE_CONGESTION
            
            // [0x01-0x02] word_0 = 0 (固定值，总是 0)
            BinaryPrimitives.WriteUInt16BigEndian(buffer.AsSpan(offset), 0);
            offset += 2;
            
            // [0x03-0x04] Packets Received (big-endian)
            BinaryPrimitives.WriteUInt16BigEndian(buffer.AsSpan(offset), received);
            offset += 2;
            
            // [0x05-0x06] Packets Lost (big-endian)
            BinaryPrimitives.WriteUInt16BigEndian(buffer.AsSpan(offset), lost);
            offset += 2;
            
            // [0x07-0x0a] GMAC (4 bytes, 稍后由加密层填充)
            BinaryPrimitives.WriteUInt32BigEndian(buffer.AsSpan(offset), 0);
            offset += 4;
            
            // [0x0b-0x0e] Key Position (big-endian)
            // 注意：key_pos 会在发送时由 SendCongestionControlPacket 更新
            // 这里先写入 0 作为占位符，发送时会先推进 key_pos 然后更新
            BinaryPrimitives.WriteUInt32BigEndian(buffer.AsSpan(offset), 0);
            offset += 4;
            
            return buffer;
        }
        
        #endregion

    }
}

