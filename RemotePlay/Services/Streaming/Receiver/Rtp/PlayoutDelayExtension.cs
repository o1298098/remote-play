using SIPSorcery.Net;

namespace RemotePlay.Services.Streaming.Receiver.Rtp
{
    /// <summary>
    /// Chrome/WebRTC playout-delay 扩展：告知接收端允许的播放延迟范围。
    /// 默认使用 <see cref="PlayoutDelay.Balanced"/>（约 40/120ms）；
    /// 激进 <see cref="PlayoutDelay.LowLatency"/>（0/40）仅作对照，实测易欠缓冲。
    /// 规格：http://www.webrtc.org/experiments/rtp-hdrext/playout-delay
    /// </summary>
    public sealed class PlayoutDelayExtension : RTPHeaderExtension
    {
        public const string RTP_HEADER_EXTENSION_URI =
            "http://www.webrtc.org/experiments/rtp-hdrext/playout-delay";

        /// <summary>扩展负载 3 字节（不含 one-byte header）。</summary>
        private const int ExtensionPayloadSize = 3;

        private ushort _minUnits;
        private ushort _maxUnits;

        public PlayoutDelayExtension(int id)
            : base(
                id,
                RTP_HEADER_EXTENSION_URI,
                ExtensionPayloadSize,
                RTPHeaderExtensionType.OneByte,
                SDPMediaTypesEnum.video,
                SDPMediaTypesEnum.audio)
        {
        }

        /// <summary>
        /// 接受 <see cref="PlayoutDelay"/>，或 <c>(int minMs, int maxMs)</c>。
        /// 值按 10ms 粒度编码（规格单位）。
        /// </summary>
        public override void Set(object value)
        {
            switch (value)
            {
                case PlayoutDelay delay:
                    _minUnits = delay.MinUnits;
                    _maxUnits = delay.MaxUnits;
                    break;
                case ValueTuple<int, int> ms:
                    _minUnits = MsToUnits(ms.Item1);
                    _maxUnits = MsToUnits(ms.Item2);
                    break;
                default:
                    _minUnits = 0;
                    _maxUnits = 0;
                    break;
            }

            if (_maxUnits < _minUnits)
            {
                _maxUnits = _minUnits;
            }
        }

        public override byte[] Marshal()
        {
            // one-byte header: (id << 4) | (len - 1)，len=3 → 低 4 位为 2
            byte header = (byte)((Id << 4) | (ExtensionPayloadSize - 1));
            int min = _minUnits & 0xFFF;
            int max = _maxUnits & 0xFFF;
            return
            [
                header,
                (byte)((min >> 4) & 0xFF),
                (byte)(((min & 0x0F) << 4) | ((max >> 8) & 0x0F)),
                (byte)(max & 0xFF)
            ];
        }

        public override object Unmarshal(RTPHeader header, byte[] data)
        {
            if (data == null || data.Length < 3)
            {
                return new PlayoutDelay(0, 0);
            }

            // data 通常仅为 payload（无 id/len 头）
            int min = (data[0] << 4) | ((data[1] >> 4) & 0x0F);
            int max = ((data[1] & 0x0F) << 8) | data[2];
            return PlayoutDelay.FromUnits((ushort)(min & 0xFFF), (ushort)(max & 0xFFF));
        }

        private static ushort MsToUnits(int ms)
        {
            if (ms <= 0)
            {
                return 0;
            }

            return (ushort)Math.Clamp((ms + 9) / 10, 0, 4095);
        }

        public readonly struct PlayoutDelay
        {
            public ushort MinUnits { get; }
            public ushort MaxUnits { get; }

            public PlayoutDelay(int minMs, int maxMs)
            {
                MinUnits = MsToUnits(minMs);
                MaxUnits = MsToUnits(maxMs);
                if (MaxUnits < MinUnits)
                {
                    MaxUnits = MinUnits;
                }
            }

            private PlayoutDelay(ushort minUnits, ushort maxUnits)
            {
                MinUnits = minUnits;
                MaxUnits = maxUnits;
            }

            public static PlayoutDelay FromUnits(ushort minUnits, ushort maxUnits) =>
                new(minUnits, maxUnits);

            /// <summary>交互串流：尽快播放。</summary>
            public static PlayoutDelay Zero => new(0, 0);

            /// <summary>
            /// 激进低延迟：min=0 / max≈40ms。实测在帧间隔抖动时易欠缓冲、呈现半速，默认改用 <see cref="Balanced"/>。
            /// </summary>
            public static PlayoutDelay LowLatency => new(0, 40);

            /// <summary>
            /// 均衡包络：min≈40ms / max≈180ms。
            /// Chromium 前端可在 60–180 自适应；Safari 固定 120。max 不宜过大，避免弱实现按上界囤缓冲。
            /// </summary>
            public static PlayoutDelay Balanced => new(40, 180);
        }
    }
}
