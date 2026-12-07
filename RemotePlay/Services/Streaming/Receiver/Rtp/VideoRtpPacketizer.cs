using System;
using System.Collections.Generic;
using SIPSorcery.Net;

namespace RemotePlay.Services.Streaming.Receiver.Rtp
{
    /// <summary>
    /// H.264 / H.265 Annex-B → RTP 分包，并通过 SendRtpRaw 发送以便缓存原始包做 RTX。
    /// </summary>
    internal sealed class VideoRtpPacketizer
    {
        private const int DefaultMtu = 1200;
        private readonly RTCPeerConnection _peerConnection;
        private readonly RtpPacketCache _cache;
        private bool _isHevc;
        private ushort _sequenceNumber;
        private uint _timestamp;
        private readonly uint _ssrc;
        private int _payloadType;
        private int? _rtxPayloadType;
        private ushort _rtxSequenceNumber;
        private uint _rtxSsrc;

        public VideoRtpPacketizer(
            RTCPeerConnection peerConnection,
            RtpPacketCache cache,
            uint ssrc,
            int payloadType,
            bool isHevc,
            int? rtxPayloadType = null,
            uint? rtxSsrc = null)
        {
            _peerConnection = peerConnection;
            _cache = cache;
            _ssrc = ssrc;
            _payloadType = payloadType;
            _isHevc = isHevc;
            _rtxPayloadType = rtxPayloadType;
            _rtxSsrc = rtxSsrc ?? (ssrc + 1);
            _sequenceNumber = (ushort)Random.Shared.Next(0, ushort.MaxValue);
            _rtxSequenceNumber = (ushort)Random.Shared.Next(0, ushort.MaxValue);
            _timestamp = (uint)Random.Shared.Next(0, int.MaxValue);
        }

        private bool _sentParameterSets;

        public void SetPayloadType(int payloadType) => _payloadType = payloadType;

        public void SetRtxPayloadType(int? rtxPayloadType) => _rtxPayloadType = rtxPayloadType;

        public void SetCodec(bool isHevc)
        {
            if (_isHevc != isHevc)
            {
                _isHevc = isHevc;
                _sentParameterSets = false;
            }
        }

        public int SendFrame(ReadOnlySpan<byte> annexB, uint durationRtpTicks, bool isIdr = false)
        {
            var nals = ExtractNals(annexB);
            if (nals.Count == 0)
            {
                return 0;
            }

            // HEVC P 帧不再每帧重复附带带内 VPS/SPS/PPS，避免 Chromium/D3D11 硬解在高频重激活参数集时楔死
            bool includeParamSets = !_isHevc || isIdr || !_sentParameterSets;
            if (!includeParamSets)
            {
                bool hasNonParamNal = false;
                for (int i = 0; i < nals.Count; i++)
                {
                    if (!IsHevcParameterSetNal(nals[i]))
                    {
                        hasNonParamNal = true;
                        break;
                    }
                }

                if (hasNonParamNal)
                {
                    nals.RemoveAll(IsHevcParameterSetNal);
                }
            }
            else if (_isHevc)
            {
                for (int i = 0; i < nals.Count; i++)
                {
                    if (IsHevcParameterSetNal(nals[i]))
                    {
                        _sentParameterSets = true;
                        break;
                    }
                }
            }

            int sent = 0;
            for (int i = 0; i < nals.Count; i++)
            {
                bool marker = i == nals.Count - 1;
                sent += SendNal(nals[i], marker);
            }

            _timestamp += durationRtpTicks == 0 ? 90000u / 60u : durationRtpTicks;
            return sent;
        }

        private static bool IsHevcParameterSetNal(byte[] nal)
        {
            if (nal.Length < 2)
            {
                return false;
            }
            int nalType = (nal[0] >> 1) & 0x3F;
            return nalType is 32 or 33 or 34; // VPS / SPS / PPS
        }

        public bool TryRetransmit(ushort originalSequence)
        {
            if (!_cache.TryGet(originalSequence, out var packet))
            {
                return false;
            }

            if (_rtxPayloadType is int rtxPt)
            {
                // RFC 4588：RTX payload = OSN (2 bytes) + original payload
                var rtxPayload = new byte[2 + packet.Payload.Length];
                rtxPayload[0] = (byte)(packet.SequenceNumber >> 8);
                rtxPayload[1] = (byte)(packet.SequenceNumber);
                System.Buffer.BlockCopy(packet.Payload, 0, rtxPayload, 2, packet.Payload.Length);
                _peerConnection.SendRtpRaw(
                    SDPMediaTypesEnum.video,
                    rtxPayload,
                    packet.Timestamp,
                    packet.Marker ? 1 : 0,
                    rtxPt,
                    _rtxSequenceNumber++);
                return true;
            }

            // 未协商 RTX 时，用原 PT 重发（仍可满足部分浏览器 NACK）
            _peerConnection.SendRtpRaw(
                SDPMediaTypesEnum.video,
                packet.Payload,
                packet.Timestamp,
                packet.Marker ? 1 : 0,
                packet.PayloadType,
                packet.SequenceNumber);
            return true;
        }

        private int SendNal(byte[] nal, bool marker)
        {
            if (nal.Length == 0)
            {
                return 0;
            }

            if (nal.Length <= DefaultMtu)
            {
                SendPayload(nal, marker);
                return 1;
            }

            if (_isHevc)
            {
                return SendHevcFragmented(nal, marker);
            }

            return SendH264Fragmented(nal, marker);
        }

        private int SendH264Fragmented(byte[] nal, bool marker)
        {
            byte nalHeader = nal[0];
            byte type = (byte)(nalHeader & 0x1F);
            byte nri = (byte)(nalHeader & 0x60);
            int offset = 1;
            int packets = 0;
            bool first = true;

            while (offset < nal.Length)
            {
                int len = Math.Min(DefaultMtu - 2, nal.Length - offset);
                bool last = offset + len >= nal.Length;
                var fu = new byte[2 + len];
                fu[0] = (byte)(nri | 28); // FU-A
                fu[1] = (byte)((first ? 0x80 : 0) | (last ? 0x40 : 0) | type);
                System.Buffer.BlockCopy(nal, offset, fu, 2, len);
                SendPayload(fu, marker && last);
                offset += len;
                first = false;
                packets++;
            }

            return packets;
        }

        private int SendHevcFragmented(byte[] nal, bool marker)
        {
            if (nal.Length < 2)
            {
                return 0;
            }

            ushort nalHeader = (ushort)((nal[0] << 8) | nal[1]);
            int nalType = (nalHeader >> 9) & 0x3F;
            byte layerId = (byte)((nalHeader >> 3) & 0x3F);
            byte tid = (byte)(nalHeader & 0x07);

            int offset = 2;
            int packets = 0;
            bool first = true;

            while (offset < nal.Length)
            {
                int len = Math.Min(DefaultMtu - 3, nal.Length - offset);
                bool last = offset + len >= nal.Length;
                var fu = new byte[3 + len];
                // PayloadHdr: type=49 (FU), layerId, tid
                ushort payloadHdr = (ushort)((49 << 9) | (layerId << 3) | tid);
                fu[0] = (byte)(payloadHdr >> 8);
                fu[1] = (byte)payloadHdr;
                fu[2] = (byte)((first ? 0x80 : 0) | (last ? 0x40 : 0) | nalType);
                System.Buffer.BlockCopy(nal, offset, fu, 3, len);
                SendPayload(fu, marker && last);
                offset += len;
                first = false;
                packets++;
            }

            return packets;
        }

        private void SendPayload(byte[] payload, bool marker)
        {
            ushort seq = _sequenceNumber++;
            _cache.Store(seq, _timestamp, _payloadType, marker, payload);
            _peerConnection.SendRtpRaw(
                SDPMediaTypesEnum.video,
                payload,
                _timestamp,
                marker ? 1 : 0,
                _payloadType,
                seq);
        }

        private static List<byte[]> ExtractNals(ReadOnlySpan<byte> data)
        {
            var nals = new List<byte[]>();
            int i = 0;
            while (i + 3 < data.Length)
            {
                int startCodeLen = 0;
                if (data[i] == 0 && data[i + 1] == 0 && data[i + 2] == 1)
                {
                    startCodeLen = 3;
                }
                else if (i + 4 < data.Length && data[i] == 0 && data[i + 1] == 0 && data[i + 2] == 0 && data[i + 3] == 1)
                {
                    startCodeLen = 4;
                }

                if (startCodeLen == 0)
                {
                    i++;
                    continue;
                }

                int nalStart = i + startCodeLen;
                int next = nalStart;
                while (next + 3 < data.Length)
                {
                    if (data[next] == 0 && data[next + 1] == 0 &&
                        (data[next + 2] == 1 || (next + 4 <= data.Length && data[next + 2] == 0 && data[next + 3] == 1)))
                    {
                        break;
                    }
                    next++;
                }

                if (next > data.Length)
                {
                    next = data.Length;
                }

                // 找到下一个起始码
                int search = nalStart;
                int nalEnd = data.Length;
                while (search + 3 < data.Length)
                {
                    if (data[search] == 0 && data[search + 1] == 0 && data[search + 2] == 1)
                    {
                        nalEnd = search;
                        break;
                    }
                    if (search + 4 <= data.Length && data[search] == 0 && data[search + 1] == 0 && data[search + 2] == 0 && data[search + 3] == 1)
                    {
                        nalEnd = search;
                        break;
                    }
                    search++;
                }

                int nextStartCode = nalEnd;
                // 剥离 Annex B trailing_zero_8bits 以及 HeaderWithPadding 混入的 64 字节 0 填充（RFC 7798 §1.1.4）
                while (nalEnd > nalStart && data[nalEnd - 1] == 0)
                {
                    nalEnd--;
                }

                if (nalEnd > nalStart)
                {
                    var nal = data.Slice(nalStart, nalEnd - nalStart).ToArray();
                    if (nal.Length > 0)
                    {
                        nals.Add(nal);
                    }
                }

                i = nextStartCode;
            }

            if (nals.Count == 0 && data.Length > 0)
            {
                nals.Add(data.ToArray());
            }

            return nals;
        }
    }
}
