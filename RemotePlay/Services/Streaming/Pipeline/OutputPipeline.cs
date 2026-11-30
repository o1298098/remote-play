using System;
using System.Threading;
using System.Threading.Channels;
using System.Threading.Tasks;
using Microsoft.Extensions.Logging;
using RemotePlay.Models.PlayStation;
using RemotePlay.Models.Streaming;
using RemotePlay.Services.Streaming.Receiver;
using RemotePlay.Services.Streaming.Protocol;

namespace RemotePlay.Services.Streaming.Pipeline
{
    /// <summary>
    /// Output Pipeline - 负责异步发送帧到 WebRTC Receiver
    /// 设计目标：
    /// 1. 完全异步（不阻塞上游 Pipeline）
    /// 2. 优先级队列（IDR 关键帧优先发送）
    /// 3. 背压保护（队列满时拒绝写入并 wait-for-IDR，禁止 GOP 中段静默丢帧）
    /// 4. 性能监控
    /// </summary>
    public sealed class OutputPipeline : IDisposable
    {
        private readonly ILogger<OutputPipeline> _logger;
        private volatile IAVReceiver _receiver;
        private readonly Channel<ProcessedFrame> _videoChannel;
        private readonly Channel<ProcessedFrame> _audioChannel;
        private readonly CancellationTokenSource _cts = new();
        private readonly Task _videoSendTask;
        private readonly Task _audioSendTask;

        // 统计
        private long _videoFramesSent;
        private long _audioFramesSent;
        private long _videoFramesDropped;
        private long _audioFramesDropped;
        private long _priorityFramesSent;

        public OutputPipeline(
            ILogger<OutputPipeline> logger,
            IAVReceiver receiver,
            int videoQueueCapacity = 12,
            int audioQueueCapacity = 24)
        {
            _logger = logger;
            _receiver = receiver;

            // 视频队列：DropWrite（满则拒绝写入），禁止 DropOldest。
            // DropOldest 会在 GOP 中段静默丢掉参考帧，后续 P 帧仍送出，Chrome 硬件解码器极易卡死
            // （有流量、音频正常、framesDecoded 不动），只能重建 WebRTC 才能恢复。
            _videoChannel = Channel.CreateBounded<ProcessedFrame>(new BoundedChannelOptions(videoQueueCapacity)
            {
                FullMode = BoundedChannelFullMode.DropWrite,
                SingleReader = true,
                SingleWriter = false
            });

            // 音频队列 - 容量更大，优先保证音频连续性
            _audioChannel = Channel.CreateBounded<ProcessedFrame>(new BoundedChannelOptions(audioQueueCapacity)
            {
                FullMode = BoundedChannelFullMode.DropOldest,
                SingleReader = true,
                SingleWriter = false
            });

            // 启动独立发送线程
            _videoSendTask = Task.Run(VideoSendLoop, _cts.Token);
            _audioSendTask = Task.Run(AudioSendLoop, _cts.Token);
        }

        #region Public API

        /// <summary>
        /// 推送视频帧（非阻塞）。
        /// 队列满时清空并进入 wait-for-IDR，绝不在 GOP 中段丢帧后继续送 P 帧。
        /// </summary>
        public bool TryPushVideoFrame(ProcessedFrame frame)
        {
            if (frame.IsKeyFrame)
            {
                DrainVideoQueue();
            }

            if (_videoChannel.Writer.TryWrite(frame))
            {
                return true;
            }

            // 队列仍满：丢掉积压的断链帧，等下一关键帧，避免 Chrome 解码器楔死
            int drained = DrainVideoQueue();
            Interlocked.Increment(ref _videoFramesDropped);
            try
            {
                _receiver?.EnterWaitForIdr();
            }
            catch (Exception ex)
            {
                _logger.LogDebug(ex, "EnterWaitForIdr after output video overflow failed");
            }

            _logger.LogWarning(
                "⚠️ Output video queue full, drop frame={Frame} key={Key}, drained={Drained}, waiting for IDR",
                frame.FrameIndex, frame.IsKeyFrame, drained);

            if (frame.IsKeyFrame && _videoChannel.Writer.TryWrite(frame))
            {
                return true;
            }

            return false;
        }

        private int DrainVideoQueue()
        {
            int cleared = 0;
            while (_videoChannel.Reader.TryRead(out _))
            {
                cleared++;
            }

            if (cleared > 0)
            {
                Interlocked.Add(ref _videoFramesDropped, cleared);
            }

            return cleared;
        }

        /// <summary>
        /// 推送音频帧（非阻塞）
        /// </summary>
        public bool TryPushAudioFrame(ProcessedFrame frame)
        {
            bool success = _audioChannel.Writer.TryWrite(frame);
            if (!success)
            {
                Interlocked.Increment(ref _audioFramesDropped);
                _logger.LogWarning("⚠️ Output audio queue full, dropping frame={Frame}", frame.FrameIndex);
            }
            return success;
        }

        /// <summary>
        /// 设置接收器（支持动态切换，例如从 DefaultReceiver 切换到 WebRTCReceiver）
        /// </summary>
        public void SetReceiver(IAVReceiver receiver)
        {
            if (receiver == null)
            {
                _logger.LogWarning("⚠️ SetReceiver: receiver is null");
                return;
            }
            
            var oldReceiver = _receiver?.GetType().Name ?? "null";
            _receiver = receiver;
            _logger.LogInformation("✅ OutputPipeline: Receiver switched from {Old} to {New}", 
                oldReceiver, receiver.GetType().Name);
        }

        /// <summary>
        /// 获取统计信息
        /// </summary>
        public OutputStats GetStats()
        {
            return new OutputStats
            {
                VideoFramesSent = Interlocked.Read(ref _videoFramesSent),
                AudioFramesSent = Interlocked.Read(ref _audioFramesSent),
                VideoFramesDropped = Interlocked.Read(ref _videoFramesDropped),
                AudioFramesDropped = Interlocked.Read(ref _audioFramesDropped),
                PriorityFramesSent = Interlocked.Read(ref _priorityFramesSent),
                VideoQueueSize = _videoChannel.Reader.Count,
                AudioQueueSize = _audioChannel.Reader.Count
            };
        }

        #endregion

        #region Send Loops

        private async Task VideoSendLoop()
        {
            _logger.LogInformation("✅ OutputPipeline video sender started");

            try
            {
                long receivedCount = 0;
                await foreach (var frame in _videoChannel.Reader.ReadAllAsync(_cts.Token))
                {
                    receivedCount++;
                    try
                    {
                        // 构建带 header 的包
                        var packetData = new byte[1 + frame.Data.Length];
                        packetData[0] = (byte)HeaderType.VIDEO;
                        Array.Copy(frame.Data, 0, packetData, 1, frame.Data.Length);

                        // ⚠️ 调试：记录发送的帧信息（使用 Information 级别，确保不会被过滤）
                        if (receivedCount % 100 == 0 || frame.IsKeyFrame)
                        {
                            _logger.LogDebug("🔍 OutputPipeline: Sending video frame={Frame}, isKeyFrame={Key}, dataLen={Len}, receiver={Receiver}, received={Received}",
                                frame.FrameIndex, frame.IsKeyFrame, packetData.Length, _receiver?.GetType().Name ?? "null", receivedCount);
                        }

                        // 根据是否为关键帧选择发送方式
                        if (frame.IsKeyFrame && _receiver is WebRTCReceiver webrtcReceiver)
                        {
                            webrtcReceiver.OnVideoPacketPriority(packetData);
                            Interlocked.Increment(ref _priorityFramesSent);
                        }
                        else
                        {
                            _receiver.OnVideoPacket(packetData);
                        }

                        Interlocked.Increment(ref _videoFramesSent);
                    }
                    catch (Exception ex)
                    {
                        _logger.LogError(ex, "❌ Video send error, frame={Frame}", frame.FrameIndex);
                    }
                }
                _logger.LogDebug("🔍 OutputPipeline VideoSendLoop: Total received {Count} frames, sent {Sent} frames", 
                    receivedCount, Interlocked.Read(ref _videoFramesSent));
            }
            catch (OperationCanceledException)
            {
                // 正常退出
            }
            catch (Exception ex)
            {
                _logger.LogError(ex, "❌ VideoSendLoop exception");
            }
            finally
            {
                _logger.LogInformation("✅ OutputPipeline video sender exited");
            }
        }

        private async Task AudioSendLoop()
        {
            _logger.LogInformation("✅ OutputPipeline audio sender started");

            try
            {
                await foreach (var frame in _audioChannel.Reader.ReadAllAsync(_cts.Token))
                {
                    try
                    {
                        // 构建带 header 的包
                        var packetData = new byte[1 + frame.Data.Length];
                        packetData[0] = (byte)HeaderType.AUDIO;
                        Array.Copy(frame.Data, 0, packetData, 1, frame.Data.Length);

                        _receiver.OnAudioPacket(packetData);
                        Interlocked.Increment(ref _audioFramesSent);
                    }
                    catch (Exception ex)
                    {
                        _logger.LogError(ex, "❌ Audio send error, frame={Frame}", frame.FrameIndex);
                    }
                }
            }
            catch (OperationCanceledException)
            {
                // 正常退出
            }
            catch (Exception ex)
            {
                _logger.LogError(ex, "❌ AudioSendLoop exception");
            }
            finally
            {
                _logger.LogInformation("✅ OutputPipeline audio sender exited");
            }
        }

        #endregion

        #region Dispose

        public void Dispose()
        {
            _videoChannel.Writer.Complete();
            _audioChannel.Writer.Complete();
            _cts.Cancel();

            try
            {
                Task.WaitAll(new[] { _videoSendTask, _audioSendTask }, TimeSpan.FromMilliseconds(500));
            }
            catch (Exception ex)
            {
                _logger.LogWarning(ex, "⚠️ OutputPipeline dispose error");
            }

            _cts.Dispose();
        }

        #endregion
    }

    /// <summary>
    /// Output Pipeline 统计信息
    /// </summary>
    public struct OutputStats
    {
        public long VideoFramesSent { get; set; }
        public long AudioFramesSent { get; set; }
        public long VideoFramesDropped { get; set; }
        public long AudioFramesDropped { get; set; }
        public long PriorityFramesSent { get; set; }
        public int VideoQueueSize { get; set; }
        public int AudioQueueSize { get; set; }
    }
}

