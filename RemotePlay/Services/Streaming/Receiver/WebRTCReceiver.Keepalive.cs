using SIPSorcery.Net;

namespace RemotePlay.Services.Streaming.Receiver
{
    public sealed partial class WebRTCReceiver
    {
        private void StartKeepalive()
        {
            if (_keepaliveTask != null && !_keepaliveTask.IsCompleted)
            {
                return;
            }
            
            StopKeepalive();
            
            CheckKeepaliveDataChannel();
            
            _keepaliveCts = new CancellationTokenSource();
            _keepaliveTask = Task.Run(async () => await KeepaliveLoopAsync(_keepaliveCts.Token));
        }
        
        public void SetKeepaliveDataChannel(RTCDataChannel dataChannel)
        {
            if (dataChannel == null)
            {
                return;
            }
            
            lock (_dataChannelLock)
            {
                if (_keepaliveDataChannel != null)
                {
                    try
                    {
                        _keepaliveDataChannel.close();
                    }
                    catch { }
                }
                
                _keepaliveDataChannel = dataChannel;
                _dataChannelOpen = false;
                
                dataChannel.onopen += () =>
                {
                    lock (_dataChannelLock)
                    {
                        _dataChannelOpen = true;
                        _logger.LogInformation("✅ Keepalive DataChannel opened");
                    }
                };
                
                dataChannel.onclose += () =>
                {
                    lock (_dataChannelLock)
                    {
                        _dataChannelOpen = false;
                        _keepaliveDataChannel = null;
                        _logger.LogInformation("⚠️ Keepalive DataChannel closed");
                    }
                };
                
                dataChannel.onerror += (error) =>
                {
                    _logger.LogWarning("Keepalive DataChannel error: {Error}", error);
                };
                
                // ✅ 接收前端的 pong 响应 (0x02)
                dataChannel.onmessage += (_,__,data) =>
                {
                    try
                    {
                        if (data != null && data.Length > 0)
                        {
                            byte messageType = data[0];
                            if (messageType == 0x02) // PONG
                            {
                                _logger.LogDebug("📥 Received PONG from client");
                                _lastKeepaliveTime = DateTime.UtcNow;
                            }
                            else
                            {
                                _logger.LogDebug("📥 Received unknown DataChannel message type: 0x{Type:X2}", messageType);
                            }
                        }
                    }
                    catch (Exception ex)
                    {
                        _logger.LogDebug(ex, "Error handling DataChannel message");
                    }
                };
                
            }
        }
        
        private void CheckKeepaliveDataChannel()
        {
            lock (_dataChannelLock)
            {
                if (_keepaliveDataChannel != null)
                {
                    return;
                }
            }
            
            try
            {
                if (_peerConnection == null || _disposed)
                {
                    return;
                }
                
                _peerConnection.ondatachannel += (channel) =>
                {
                    if (channel.label == "keepalive")
                    {
                        SetKeepaliveDataChannel(channel);
                    }
                };
            }
            catch (Exception ex)
            {
                _logger.LogWarning(ex, "Error checking keepalive DataChannel");
            }
        }
        
        public void StopKeepalive()
        {
            try
            {
                _keepaliveCts?.Cancel();
                if (_keepaliveTask != null)
                {
                    try
                    {
                        _keepaliveTask.Wait(TimeSpan.FromMilliseconds(500));
                    }
                    catch { }
                }
                _keepaliveCts?.Dispose();
                _keepaliveCts = null;
                _keepaliveTask = null;
            }
            catch (Exception ex)
            {
                _logger.LogWarning(ex, "Error stopping keepalive");
            }
        }
        
        private async Task KeepaliveLoopAsync(CancellationToken ct)
        {
            DateTime lastDataChannelKeepalive = DateTime.MinValue;
            DateTime lastSilentAudioPacket = DateTime.MinValue;
            
            try
            {
                // ✅ 如果有 audio track，必须每 20ms 持续发送静音包（音频流的必需数据）
                bool hasAudioTrack = _audioTrack != null;
                const int SILENT_AUDIO_INTERVAL_MS = 20; // 20ms = 50fps，音频流的必需频率
                
                while (!ct.IsCancellationRequested)
                {
                    var delayMs = hasAudioTrack ? SILENT_AUDIO_INTERVAL_MS : 500;
                    await Task.Delay(delayMs, ct);
                    
                    if (ct.IsCancellationRequested)
                        break;
                    
                    try
                    {
                        if (_peerConnection == null || _disposed)
                        {
                            break;
                        }
                        
                        var (connectionState, iceState, signalingState) = GetCachedConnectionState();
                        
                        if (connectionState != RTCPeerConnectionState.connected ||
                            iceState != RTCIceConnectionState.connected)
                        {
                            continue;
                        }
                        
                        var now = DateTime.UtcNow;
                        LogAudioSendSummaryIfDue(now);
                        
                        // 无真实音频时才补静音。超时必须明显大于主机帧间隔（常见 10ms），
                        // 否则轻微抖动就会插入静音，和迟到的真包叠在一起 → 声音断续。
                        if (hasAudioTrack)
                        {
                            var timeSinceLastRealAudio = (now - _lastRealAudioPacketTime).TotalMilliseconds;
                            int frameMs = _audioFrameSize > 0
                                ? Math.Max(10, (_audioFrameSize * 1000) / Math.Max(1, _audioSampleRate))
                                : 10;
                            // 主机音频持续时不要补静音；插入静音会把后续真包时间轴整体推后
                            int realAudioTimeoutMs = Math.Max(1000, frameMs * 50);
                            int silentIntervalMs = Math.Max(frameMs, 10);

                            if (timeSinceLastRealAudio >= realAudioTimeoutMs)
                            {
                                var timeSinceLastSilentAudio = (now - lastSilentAudioPacket).TotalMilliseconds;
                                if (timeSinceLastSilentAudio >= silentIntervalMs - 2)
                                {
                                    try
                                    {
                                        SendSilentAudioPacket();
                                        lastSilentAudioPacket = now;
                                        _lastKeepaliveTime = now;
                                    }
                                    catch (Exception ex)
                                    {
                                        _logger.LogDebug(ex, "Failed to send silent audio packet");
                                    }
                                }
                            }
                        }
                        
                        // ✅ DataChannel keepalive（如果有 DataChannel，每 5 秒发送，单向）
                        bool dataChannelKeepaliveNeeded = false;
                        bool dataChannelAvailable = false;
                        lock (_dataChannelLock)
                        {
                            dataChannelAvailable = _keepaliveDataChannel != null && _dataChannelOpen;
                            if (dataChannelAvailable)
                            {
                                var timeSinceLastDcKeepalive = (now - lastDataChannelKeepalive).TotalMilliseconds;
                                dataChannelKeepaliveNeeded = timeSinceLastDcKeepalive >= DATACHANNEL_KEEPALIVE_INTERVAL_MS;
                            }
                        }
                        
                        if (dataChannelKeepaliveNeeded && dataChannelAvailable)
                        {
                            bool sent = false;
                            lock (_dataChannelLock)
                            {
                                if (_keepaliveDataChannel != null && _dataChannelOpen)
                                {
                                    try
                                    {
                                        // ✅ 发送 PING (0x01)，等待前端返回 PONG (0x02)
                                        _keepaliveDataChannel.send(new byte[] { 0x01 });
                                        sent = true;
                                        lastDataChannelKeepalive = now;
                                        _lastKeepaliveTime = now;
                                        _logger.LogDebug("📤 Sending DataChannel PING");
                                    }
                                    catch (Exception ex)
                                    {
                                        _logger.LogDebug(ex, "Failed to send DataChannel PING");
                                        lock (_dataChannelLock)
                                        {
                                            _dataChannelOpen = false;
                                        }
                                    }
                                }
                            }
                        }
                    }
                    catch (OperationCanceledException)
                    {
                        break;
                    }
                    catch (Exception ex)
                    {
                        _logger.LogWarning(ex, "Error sending keepalive packet");
                    }
                }
            }
            catch (OperationCanceledException)
            {
            }
            catch (Exception ex)
            {
                _logger.LogError(ex, "Keepalive loop error");
            }
        }
        
        /// <summary>
        /// 发送静音音频包：帧长必须与主机 Opus（常见 10ms/480 samples）一致，
        /// 否则 RTP 时间戳步进与真包交错，浏览器会爆音/断续。
        /// </summary>
        private void SendSilentAudioPacket()
        {
            try
            {
                if (_peerConnection == null || _disposed || _audioTrack == null)
                {
                    return;
                }

                int samples = _audioFrameSize > 0 ? _audioFrameSize : 480;
                // RFC6716 CELT-only @48kHz：config26=10ms(0xD0), config27=20ms(0xD8)
                byte toc = samples <= 480 ? (byte)0xD0 : (byte)0xD8;
                var silentOpus = new byte[] { toc, 0xFF, 0xFE };
                Interlocked.Increment(ref _silentAudioPacketsWindow);
                SendAudioOpusDirect(silentOpus, samples, isKeepaliveSilence: true);
            }
            catch (Exception ex)
            {
                if (_videoPacketCount % 1000 == 0)
                {
                    _logger.LogDebug(ex, "Failed to send silent audio packet");
                }
            }
        }
    }
}

