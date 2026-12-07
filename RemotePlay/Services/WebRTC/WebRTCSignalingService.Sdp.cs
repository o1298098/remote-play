using System.Net;
using System.Text;
using SIPSorcery.Net;

namespace RemotePlay.Services.WebRTC
{
    /// <summary>
    /// WebRTCSignalingService SDP 处理部分
    /// </summary>
    public partial class WebRTCSignalingService
    {
        /// <summary>
        /// 优化 Offer SDP：
        /// 1) 音视频轨写入独立 a=msid，避免浏览器按默认流做 A/V 同步抬高视频缓冲；
        /// 2) 为 H264 补齐 generic NACK / PLI / FIR（SIPSorcery 只输出 transport-cc，不输出 nack/pli）；
        /// 3) 不新增 rtx 负载类型，避免与 SIPSorcery localDescription 的 MediaFormats 不一致导致 VideoIncompatible。
        /// </summary>
        private string OptimizeSdpForLowLatency(string sdp)
        {
            try
            {
                if (string.IsNullOrWhiteSpace(sdp) || sdp.Length < 10)
                    return sdp;

                var lines = sdp.Split(new[] { "\r\n", "\n" }, StringSplitOptions.None);
                var existingVideoFb = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
                bool scanInVideo = false;
                foreach (var raw in lines)
                {
                    var trimmed = raw.Trim();
                    if (trimmed.StartsWith("m=", StringComparison.Ordinal))
                    {
                        scanInVideo = trimmed.StartsWith("m=video ", StringComparison.Ordinal);
                        continue;
                    }
                    if (scanInVideo && trimmed.StartsWith("a=rtcp-fb:", StringComparison.OrdinalIgnoreCase))
                    {
                        existingVideoFb.Add(trimmed);
                    }
                }

                var optimizedLines = new List<string>(lines.Length + 8);
                string? mediaKind = null;
                bool msidPending = false;

                void FlushPendingMsid()
                {
                    if (!msidPending || mediaKind == null)
                        return;
                    int insertAt = optimizedLines.Count;
                    while (insertAt > 0 && string.IsNullOrWhiteSpace(optimizedLines[insertAt - 1]))
                        insertAt--;
                    optimizedLines.Insert(insertAt, BuildIndependentMsidLine(mediaKind));
                    msidPending = false;
                }

                foreach (var raw in lines)
                {
                    var line = raw.Trim();
                    if (line.StartsWith("m=", StringComparison.Ordinal))
                    {
                        FlushPendingMsid();
                        mediaKind = line.StartsWith("m=audio", StringComparison.Ordinal) ? "audio"
                            : line.StartsWith("m=video", StringComparison.Ordinal) ? "video"
                            : null;
                        msidPending = mediaKind != null;
                    }

                    if (IsUnsupportedRtcpFeedback(line))
                        continue;
                    if (line.StartsWith("a=x-google-flag:", StringComparison.OrdinalIgnoreCase) ||
                        line.StartsWith("a=minBufferedPlaybackTime", StringComparison.OrdinalIgnoreCase) ||
                        line.StartsWith("a=msid:", StringComparison.OrdinalIgnoreCase))
                        continue;
                    optimizedLines.Add(raw);

                    if (msidPending && mediaKind != null && line.StartsWith("a=mid:", StringComparison.Ordinal))
                    {
                        optimizedLines.Add(BuildIndependentMsidLine(mediaKind));
                        msidPending = false;
                    }

                    if (mediaKind == "video" && TryExtractVideoPayloadType(line, out var pt, out var isHevc))
                    {
                        // H264 补齐 nack + pli + fir；HEVC 仅补 generic nack（单包重传避免 Chrome 缺包楔死，
                        // 同时不加 pli/fir 以免触发 Safari HEVC 的 PLI 风暴）
                        var feedbackItems = isHevc
                            ? new[] { $"a=rtcp-fb:{pt} nack" }
                            : new[] { $"a=rtcp-fb:{pt} nack", $"a=rtcp-fb:{pt} nack pli", $"a=rtcp-fb:{pt} ccm fir" };
                        foreach (var fb in feedbackItems)
                        {
                            if (existingVideoFb.Add(fb))
                            {
                                optimizedLines.Add(fb);
                            }
                        }
                    }
                }
                FlushPendingMsid();

                var result = string.Join("\r\n", optimizedLines);
                if (!result.Contains("v=0") || !result.Contains("m="))
                {
                    _logger.LogWarning("⚠️ SDP incomplete after optimization, using original SDP");
                    return sdp;
                }

                return result;
            }
            catch (Exception ex)
            {
                _logger.LogWarning(ex, "⚠️ SDP optimization failed, using original SDP");
                return sdp;
            }
        }

        private static bool TryExtractVideoPayloadType(string line, out string payloadType, out bool isHevc)
        {
            payloadType = string.Empty;
            isHevc = false;
            if (!line.StartsWith("a=rtpmap:", StringComparison.OrdinalIgnoreCase))
                return false;

            var parts = line.Substring("a=rtpmap:".Length).Split(' ', 2, StringSplitOptions.RemoveEmptyEntries);
            if (parts.Length < 2)
                return false;

            var codec = parts[1].Split('/')[0];
            if (codec.Equals("H264", StringComparison.OrdinalIgnoreCase))
            {
                payloadType = parts[0];
                return true;
            }

            if (codec.Equals("H265", StringComparison.OrdinalIgnoreCase) ||
                codec.Equals("HEVC", StringComparison.OrdinalIgnoreCase))
            {
                payloadType = parts[0];
                isHevc = true;
                return true;
            }

            return false;
        }

        /// <summary>
        /// SIPSorcery 不输出 a=msid；Chrome 会把无 msid 的音视频轨放进同一个 "default" 流，
        /// 并按 RTCP SR 做 A/V 同步，把视频 jitter buffer 拉高去对齐音频。
        /// 音视频各用独立 stream id，使其不在同一同步组。
        /// </summary>
        private static string BuildIndependentMsidLine(string mediaKind) =>
            $"a=msid:psrp-{mediaKind} psrp-{mediaKind}-track";

        private static bool IsUnsupportedRtcpFeedback(string line)
        {
            if (!line.StartsWith("a=rtcp-fb:", StringComparison.OrdinalIgnoreCase))
                return false;

            var parts = line.Substring("a=rtcp-fb:".Length).Split(' ', StringSplitOptions.RemoveEmptyEntries);
            if (parts.Length < 2)
                return false;

            var type = parts[1].ToLowerInvariant();
            // 使用 TWCC，不再声明 goog-remb，避免双 BWE 冲突
            return type == "goog-remb";
        }

        /// <summary>
        /// 将 Answer 中的 HEVC rtpmap 规范为 H265，以匹配本地 Offer（SIPSorcery 按 rtpmap 精确匹配）。
        /// </summary>
        private static string NormalizeAnswerVideoCodecNames(string answerSdp)
        {
            if (string.IsNullOrWhiteSpace(answerSdp) ||
                !answerSdp.Contains("HEVC", StringComparison.OrdinalIgnoreCase))
            {
                return answerSdp;
            }

            var lines = answerSdp.Split(new[] { "\r\n", "\n" }, StringSplitOptions.None);
            bool changed = false;
            for (int i = 0; i < lines.Length; i++)
            {
                var trimmed = lines[i].Trim();
                if (!trimmed.StartsWith("a=rtpmap:", StringComparison.OrdinalIgnoreCase))
                    continue;

                // a=rtpmap:97 HEVC/90000 → H265/90000
                var payload = trimmed.Substring("a=rtpmap:".Length);
                var parts = payload.Split(' ', 2);
                if (parts.Length < 2)
                    continue;

                var codecAndClock = parts[1];
                if (codecAndClock.StartsWith("HEVC/", StringComparison.OrdinalIgnoreCase))
                {
                    var rest = codecAndClock.Substring("HEVC".Length); // /90000...
                    lines[i] = $"a=rtpmap:{parts[0]} H265{rest}";
                    changed = true;
                }
            }

            return changed ? string.Join("\r\n", lines) : answerSdp;
        }

        private string ApplyPublicIpToSdp(string sdp, string? publicIp = null)
        {
            // 优先使用传入的 publicIp，否则使用 _config 中的值
            publicIp = publicIp?.Trim() ?? _config.PublicIp?.Trim();
            if (string.IsNullOrWhiteSpace(publicIp))
            {
                return sdp;
            }

            try
            {
                var lines = sdp.Split(new[] { "\r\n", "\n" }, StringSplitOptions.None);
                var updated = false;

                for (int i = 0; i < lines.Length; i++)
                {
                    var line = lines[i];
                    if (line.StartsWith("c=IN IP", StringComparison.Ordinal))
                    {
                        var parts = line.Split(' ');
                        if (parts.Length >= 3)
                        {
                            parts[2] = publicIp;
                            lines[i] = string.Join(" ", parts);
                            updated = true;
                        }
                    }
                    else if (line.StartsWith("a=candidate:", StringComparison.Ordinal))
                    {
                        var segments = line.Split(new[] { ' ' }, StringSplitOptions.RemoveEmptyEntries);
                        if (segments.Length > 7 && string.Equals(segments[6], "typ", StringComparison.OrdinalIgnoreCase))
                        {
                            var candidateType = segments[7];
                            if (string.Equals(candidateType, "host", StringComparison.OrdinalIgnoreCase))
                            {
                                segments[4] = publicIp;
                                lines[i] = string.Join(" ", segments);
                                updated = true;
                            }
                        }
                    }
                }

                if (updated)
                {
                    _logger.LogInformation("🌐 Applied WebRTC PublicIp: {PublicIp}", publicIp);
                    return string.Join("\r\n", lines);
                }

                return sdp;
            }
            catch (Exception ex)
            {
                _logger.LogWarning(ex, "⚠️ Failed to apply PublicIp to SDP, using original SDP");
                return sdp;
            }
        }

        private string PrioritizeLanCandidates(string sdp, bool? preferLanCandidatesOverride = null)
        {
            var preferLanCandidates = preferLanCandidatesOverride ?? _config.PreferLanCandidates;

            if (!preferLanCandidates || string.IsNullOrWhiteSpace(sdp))
            {
                return sdp;
            }

            try
            {
                var lines = sdp.Split(new[] { "\r\n", "\n" }, StringSplitOptions.None);
                var optimizedLines = new List<string>(lines.Length);
                var candidateBuffer = new List<(string line, int index)>();
                var collectingCandidates = false;
                var order = 0;

                void FlushBuffer()
                {
                    if (candidateBuffer.Count == 0) return;

                    var sorted = candidateBuffer
                        .Select(entry => new { entry.line, entry.index, score = ScoreCandidate(entry.line) })
                        .OrderByDescending(x => x.score)
                        .ThenBy(x => x.index)
                        .Select(x => x.line);

                    optimizedLines.AddRange(sorted);
                    candidateBuffer.Clear();
                }

                foreach (var line in lines)
                {
                    var trimmed = line.Trim();

                    if (trimmed.StartsWith("m=", StringComparison.Ordinal))
                    {
                        FlushBuffer();
                        optimizedLines.Add(line);
                        collectingCandidates = false;
                        continue;
                    }

                    if (trimmed.StartsWith("a=candidate", StringComparison.Ordinal))
                    {
                        collectingCandidates = true;
                        candidateBuffer.Add((line, order++));
                        continue;
                    }

                    if (collectingCandidates && !trimmed.StartsWith("a=candidate", StringComparison.Ordinal))
                    {
                        FlushBuffer();
                        collectingCandidates = false;
                    }

                    optimizedLines.Add(line);
                }

                FlushBuffer();

                return string.Join("\r\n", optimizedLines);
            }
            catch (Exception ex)
            {
                _logger.LogWarning(ex, "⚠️ Failed to reorder candidates, using original SDP");
                return sdp;
            }
        }

        private int ScoreCandidate(string candidateLine)
        {
            if (string.IsNullOrWhiteSpace(candidateLine))
            {
                return 0;
            }

            var parts = candidateLine.Split(new[] { ' ' }, StringSplitOptions.RemoveEmptyEntries);
            if (parts.Length < 8)
            {
                return 0;
            }

            var protocol = parts[2].ToLowerInvariant();
            var address = parts[4];
            var component = parts[1];

            var typeIndex = Array.IndexOf(parts, "typ");
            var candidateType = typeIndex >= 0 && typeIndex + 1 < parts.Length
                ? parts[typeIndex + 1].ToLowerInvariant()
                : string.Empty;

            var score = 0;

            if (candidateType == "host" && IsPrivateAddress(address))
            {
                score += 400;
            }
            else if (candidateType == "host")
            {
                score += 320;
            }
            else if (candidateType == "srflx")
            {
                score += 200;
            }
            else if (candidateType == "prflx")
            {
                score += 150;
            }
            else if (candidateType == "relay")
            {
                score += 50;
            }

            if (protocol == "udp")
            {
                score += 40;
            }

            if (component == "1")
            {
                score += 10;
            }

            return score;
        }

        private static bool IsPrivateAddress(string? address)
        {
            if (string.IsNullOrWhiteSpace(address))
            {
                return false;
            }

            if (IPAddress.TryParse(address, out var ip))
            {
                if (IPAddress.IsLoopback(ip))
                {
                    return true;
                }

                if (ip.AddressFamily == System.Net.Sockets.AddressFamily.InterNetwork)
                {
                    var bytes = ip.GetAddressBytes();
                    return bytes[0] switch
                    {
                        10 => true,
                        172 when bytes.Length > 1 && bytes[1] >= 16 && bytes[1] <= 31 => true,
                        192 when bytes.Length > 1 && bytes[1] == 168 => true,
                        169 when bytes.Length > 1 && bytes[1] == 254 => true,
                        _ => false
                    };
                }

                if (ip.AddressFamily == System.Net.Sockets.AddressFamily.InterNetworkV6)
                {
                    var lower = ip.ToString().ToLowerInvariant();
                    return lower.StartsWith("fe80") || lower.StartsWith("fd") || lower.StartsWith("fc");
                }
            }
            else
            {
                var lowerAddress = address.ToLowerInvariant();
                if (lowerAddress.StartsWith("fe80") || lowerAddress.StartsWith("fd") || lowerAddress.StartsWith("fc"))
                {
                    return true;
                }
            }

            if (address.EndsWith(".local", StringComparison.OrdinalIgnoreCase))
            {
                return true;
            }

            return false;
        }

        private string EnsureCandidateHasUfrag(string? candidate, RTCPeerConnection peerConnection)
        {
            if (string.IsNullOrWhiteSpace(candidate))
            {
                return candidate ?? string.Empty;
            }

            var candidateStr = candidate?.Trim() ?? string.Empty;
            if (string.IsNullOrWhiteSpace(candidateStr))
            {
                return candidateStr;
            }
            
            if (!candidateStr.StartsWith("candidate:", StringComparison.OrdinalIgnoreCase))
            {
                candidateStr = "candidate:" + candidateStr;
            }

            var candidateLower = candidateStr.ToLowerInvariant();
            if (candidateLower.Contains("ufrag"))
            {
                try
                {
                    var localDescription = peerConnection.localDescription;
                    if (localDescription?.sdp != null)
                    {
                        var localSdp = localDescription.sdp.ToString();
                        var backendUfrag = ExtractIceUfragFromSdp(localSdp);
                        if (!string.IsNullOrWhiteSpace(backendUfrag))
                        {
                            var currentUfragMatch = System.Text.RegularExpressions.Regex.Match(candidateStr, @"ufrag\s+(\w+)", System.Text.RegularExpressions.RegexOptions.IgnoreCase);
                            if (currentUfragMatch.Success)
                            {
                                var currentUfrag = currentUfragMatch.Groups[1].Value;
                                if (currentUfrag != backendUfrag)
                                {
                                    candidateStr = System.Text.RegularExpressions.Regex.Replace(candidateStr, @"ufrag\s+\w+", $"ufrag {backendUfrag}", System.Text.RegularExpressions.RegexOptions.IgnoreCase);
                                }
                            }
                        }
                    }
                }
                catch { }
                
                return candidateStr;
            }

            string? ufrag = null;
            try
            {
                var localDescription = peerConnection.localDescription;
                if (localDescription?.sdp != null)
                {
                    var localSdp = localDescription.sdp.ToString();
                    ufrag = ExtractIceUfragFromSdp(localSdp);
                }

                if (string.IsNullOrWhiteSpace(ufrag))
                {
                    var remoteDescription = peerConnection.remoteDescription;
                    if (remoteDescription?.sdp != null)
                    {
                        var remoteSdp = remoteDescription.sdp.ToString();
                        ufrag = ExtractIceUfragFromSdp(remoteSdp);
                    }
                }

                if (!string.IsNullOrWhiteSpace(ufrag))
                {
                    candidateStr = candidateStr.TrimEnd();
                    if (!candidateStr.EndsWith("generation 0", StringComparison.OrdinalIgnoreCase) &&
                        !candidateStr.EndsWith("generation", StringComparison.OrdinalIgnoreCase))
                    {
                        if (!candidateLower.Contains("generation"))
                        {
                            candidateStr += " generation 0";
                        }
                    }
                    candidateStr += " ufrag " + ufrag;
                }
                else
                {
                    _logger.LogWarning("⚠️ Unable to extract ice-ufrag from SDP; candidate will lack ufrag");
                }
            }
            catch (Exception ex)
            {
                _logger.LogWarning(ex, "⚠️ Failed to extract ice-ufrag, using original candidate");
            }

            return candidateStr;
        }

        private string? ExtractIceUfragFromSdp(string sdp)
        {
            if (string.IsNullOrWhiteSpace(sdp))
            {
                return null;
            }

            var lines = sdp.Split(new[] { "\r\n", "\n" }, StringSplitOptions.None);
            foreach (var line in lines)
            {
                if (line.StartsWith("a=ice-ufrag:", StringComparison.OrdinalIgnoreCase))
                {
                    var ufrag = line.Substring("a=ice-ufrag:".Length).Trim();
                    if (!string.IsNullOrWhiteSpace(ufrag))
                    {
                        return ufrag;
                    }
                }
                else if (line.StartsWith("a=ice-ufrag ", StringComparison.OrdinalIgnoreCase))
                {
                    var ufrag = line.Substring("a=ice-ufrag ".Length).Trim();
                    if (!string.IsNullOrWhiteSpace(ufrag))
                    {
                        return ufrag;
                    }
                }
            }

            return null;
        }
    }
}
