using Microsoft.AspNetCore.SignalR;
using RemotePlay.Contracts.Services;
using RemotePlay.Models.WebRTC;
using RemotePlay.Services.WebRTC;
using RemotePlay.Services.Streaming;
using RemotePlay.Services.Streaming.Diagnostics;
using System.Security.Claims;

namespace RemotePlay.Hubs
{
    /// <summary>
    /// WebRTC/流媒体相关的 SignalR Hub
    /// </summary>
    public class StreamingHub : Hub
    {
        private const string UserGroupPrefix = "user:";
        private readonly WebRTCSignalingService _signalingService;
        private readonly IStreamingService _streamingService;
        private readonly IStreamingDiagnosticsCaptureService _diagnosticsCapture;
        private readonly ILogger<StreamingHub> _logger;

        public StreamingHub(
            WebRTCSignalingService signalingService,
            IStreamingService streamingService,
            IStreamingDiagnosticsCaptureService diagnosticsCapture,
            ILogger<StreamingHub> logger)
        {
            _signalingService = signalingService;
            _streamingService = streamingService;
            _diagnosticsCapture = diagnosticsCapture;
            _logger = logger;
        }

        public static string GetUserGroupName(string userId) => $"{UserGroupPrefix}{userId}";

        public override async Task OnConnectedAsync()
        {
            var userId = Context.User?.FindFirst(ClaimTypes.NameIdentifier)?.Value;
            if (!string.IsNullOrEmpty(userId))
            {
                var groupName = GetUserGroupName(userId);
                await Groups.AddToGroupAsync(Context.ConnectionId, groupName);
                _logger.LogDebug("StreamingHub connection {ConnectionId} joined {GroupName}", Context.ConnectionId, groupName);
            }
            else
            {
                _logger.LogWarning("StreamingHub unauthenticated connection {ConnectionId}", Context.ConnectionId);
            }

            await base.OnConnectedAsync();
        }

        public override async Task OnDisconnectedAsync(Exception? exception)
        {
            var userId = Context.User?.FindFirst(ClaimTypes.NameIdentifier)?.Value;
            if (!string.IsNullOrEmpty(userId))
            {
                await Groups.RemoveFromGroupAsync(Context.ConnectionId, GetUserGroupName(userId));
            }

            await base.OnDisconnectedAsync(exception);
        }

        /// <summary>
        /// 主动请求关键帧
        /// </summary>
        public async Task RequestKeyframe(string sessionId)
        {
            if (string.IsNullOrWhiteSpace(sessionId))
            {
                await Clients.Caller.SendAsync("KeyframeRequested", false);
                await Clients.Caller.SendAsync("Error", "SessionId 不能为空");
                return;
            }

            try
            {
                var session = _signalingService.GetSession(sessionId);
                if (session == null)
                {
                    await Clients.Caller.SendAsync("KeyframeRequested", false);
                    await Clients.Caller.SendAsync("Error", "WebRTC 会话不存在");
                    return;
                }

                if (!session.StreamingSessionId.HasValue)
                {
                    await Clients.Caller.SendAsync("KeyframeRequested", false);
                    await Clients.Caller.SendAsync("Error", "会话尚未绑定流，无法请求关键帧");
                    return;
                }

                var stream = await _streamingService.GetStreamAsync(session.StreamingSessionId.Value);
                if (stream == null)
                {
                    await Clients.Caller.SendAsync("KeyframeRequested", false);
                    await Clients.Caller.SendAsync("Error", "远程播放流不存在或已结束");
                    return;
                }

                // 解码已楔死时只需催主机发 IRAP；不要 EnterWaitForIdr 挡 P 帧，
                // 否则主机若靠改参考自愈、迟迟不给 CRA，画面会一直冻住。
                await stream.RequestKeyframeAsync();

                _logger.LogDebug("🎯 SignalR keyframe request succeeded: SessionId={SessionId}, StreamingSessionId={StreamingSessionId}, ConnectionId={ConnectionId}",
                    sessionId, session.StreamingSessionId, Context.ConnectionId);

                await Clients.Caller.SendAsync("KeyframeRequested", true);
            }
            catch (Exception ex)
            {
                _logger.LogError(ex, "❌ SignalR keyframe request failed: SessionId={SessionId}, ConnectionId={ConnectionId}", sessionId, Context.ConnectionId);
                await Clients.Caller.SendAsync("KeyframeRequested", false);
                await Clients.Caller.SendAsync("Error", "请求关键帧失败");
            }
        }
        
        /// <summary>
        /// 浏览器定期回传的视频接收统计：写入诊断，并驱动质量控制器 / CongestionReport
        /// </summary>
        public async Task ReportClientStats(string sessionId, ClientVideoStats stats)
        {
            if (stats == null)
            {
                return;
            }

            if (!string.IsNullOrWhiteSpace(sessionId))
            {
                _diagnosticsCapture.RecordClientSample(sessionId, stats);

                var session = _signalingService.GetSession(sessionId);
                session?.Receiver?.QualityController.UpdateClientStats(stats);

                if (session?.StreamingSessionId is Guid streamingSessionId)
                {
                    var stream = await _streamingService.GetStreamAsync(streamingSessionId);
                    var upstream = stream?.GetRecentUpstreamLossStats();
                    var sendStats = session.Receiver?.GetVideoSendStats();
                    await Clients.Caller.SendAsync("UpstreamStats", new
                    {
                        upstreamLossPct = upstream?.LossPct,
                        upstreamLostPackets = upstream.HasValue ? (long?)upstream.Value.LostPackets : null,
                        serverDroppedFrames = sendStats?.dropped,
                    });
                }
            }

            if (_diagnosticsCapture.IsEnabled)
            {
                return;
            }

            _logger.LogDebug(
                "Browser video stats [{Session}]: state={State} packetsRecv={PacketsReceived} packetsLost={PacketsLost} framesRecv={FramesReceived} decoded={FramesDecoded} " +
                "keyFramesDecoded={KeyFramesDecoded} dropped={FramesDropped} PLI={Pli} FIR={Fir} NACK={Nack} freezes={FreezeCount}x/{FreezeSeconds:F1}s " +
                "decodeFps={DecodeFps:F1} presentFps={PresentFps:F1} bitrate={Kbps:F0}kbps jitterBuffer={JitterBufferMs:F0}ms rtpJitter={RtpJitterMs:F1}ms " +
                "jbTarget={JitterBufferTargetMs:F0}ms playoutHint={PlayoutDelayHintMs:F0}ms waiting={VideoWaiting}/{WaitingEvents} hidden={Hidden} paused={Paused} readyState={ReadyState} " +
                "decoder={Decoder} codec={Codec} resolution={Width}x{Height}",
                sessionId.Length > 8 ? sessionId[..8] : sessionId,
                stats.ConnectionState, stats.PacketsReceived, stats.PacketsLost, stats.FramesReceived, stats.FramesDecoded,
                stats.KeyFramesDecoded, stats.FramesDropped, stats.PliCount, stats.FirCount, stats.NackCount,
                stats.FreezeCount, stats.TotalFreezesDuration, stats.DecodeFps, stats.PresentFps, stats.BitrateKbps,
                stats.JitterBufferDelayMs, stats.RtpJitterMs,
                stats.JitterBufferTargetMs, stats.PlayoutDelayHintMs, stats.VideoWaiting, stats.WaitingEventCount,
                stats.DocumentHidden, stats.VideoPaused, stats.VideoReadyState,
                stats.DecoderImplementation, stats.Codec, stats.FrameWidth, stats.FrameHeight);
        }

        /// <summary>
        /// 处理 ICE Restart：当 ICE 连接断开时，重新协商
        /// </summary>
        public async Task HandleIceRestart(string sessionId)
        {
            if (string.IsNullOrWhiteSpace(sessionId))
            {
                await Clients.Caller.SendAsync("IceRestartFailed", "SessionId 不能为空");
                return;
            }
            
            try
            {
                var session = _signalingService.GetSession(sessionId);
                if (session == null)
                {
                    await Clients.Caller.SendAsync("IceRestartFailed", "WebRTC 会话不存在");
                    return;
                }
                
                // 单一投递：只写入 pending offer，由 GetIceRestartOffer 拉取（不再额外 push，避免重复协商）
                var success = await _signalingService.TryIceRestartAsync(sessionId);
                if (success)
                {
                    _logger.LogInformation("✅ ICE restart offer ready for pull: SessionId={SessionId}", sessionId);
                }
                else
                {
                    await Clients.Caller.SendAsync("IceRestartFailed", "ICE Restart 失败");
                }
            }
            catch (Exception ex)
            {
                _logger.LogError(ex, "❌ ICE restart failed: SessionId={SessionId}", sessionId);
                await Clients.Caller.SendAsync("IceRestartFailed", "ICE Restart 异常");
            }
        }
        
        /// <summary>
        /// 获取待处理的 ICE Restart Offer
        /// </summary>
        public async Task<string?> GetIceRestartOffer(string sessionId)
        {
            if (string.IsNullOrWhiteSpace(sessionId))
            {
                return null;
            }
            
            try
            {
                var session = _signalingService.GetSession(sessionId);
                if (session == null)
                {
                    return null;
                }
                
                var offer = session.GetPendingIceRestartOffer();
                if (!string.IsNullOrWhiteSpace(offer))
                {
                    _logger.LogInformation("📤 Returning ICE restart offer: SessionId={SessionId}", sessionId);
                }
                return offer;
            }
            catch (Exception ex)
            {
                _logger.LogError(ex, "❌ Failed to get ICE restart offer: SessionId={SessionId}", sessionId);
                return null;
            }
        }

        /// <summary>
        /// 强制重置 ReorderQueue（用户主动触发，解决画面冻结）
        /// </summary>
        public async Task ForceResetReorderQueue(string sessionId)
        {
            if (string.IsNullOrWhiteSpace(sessionId))
            {
                await Clients.Caller.SendAsync("ReorderQueueResetResult", false);
                await Clients.Caller.SendAsync("Error", "SessionId 不能为空");
                return;
            }

            try
            {
                var session = _signalingService.GetSession(sessionId);
                if (session == null)
                {
                    await Clients.Caller.SendAsync("ReorderQueueResetResult", false);
                    await Clients.Caller.SendAsync("Error", "WebRTC 会话不存在");
                    return;
                }

                if (!session.StreamingSessionId.HasValue)
                {
                    await Clients.Caller.SendAsync("ReorderQueueResetResult", false);
                    await Clients.Caller.SendAsync("Error", "会话尚未绑定流，无法重置队列");
                    return;
                }

                var success = await _streamingService.ForceResetReorderQueueAsync(session.StreamingSessionId.Value);
                if (success)
                {
                    _logger.LogInformation("🔄 SignalR force-reset ReorderQueue succeeded: SessionId={SessionId}, StreamingSessionId={StreamingSessionId}, ConnectionId={ConnectionId}",
                        sessionId, session.StreamingSessionId, Context.ConnectionId);

                    await Clients.Caller.SendAsync("ReorderQueueResetResult", true);
                }
                else
                {
                    await Clients.Caller.SendAsync("ReorderQueueResetResult", false);
                    await Clients.Caller.SendAsync("Error", "流不存在或已结束");
                }
            }
            catch (Exception ex)
            {
                _logger.LogError(ex, "❌ SignalR force-reset ReorderQueue failed: SessionId={SessionId}, ConnectionId={ConnectionId}", sessionId, Context.ConnectionId);
                await Clients.Caller.SendAsync("ReorderQueueResetResult", false);
                await Clients.Caller.SendAsync("Error", "重置队列失败");
            }
        }
    }
}

