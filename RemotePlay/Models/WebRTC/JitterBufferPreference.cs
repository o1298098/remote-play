namespace RemotePlay.Models.WebRTC
{
    /// <summary>
    /// 前端可配置的 jitter buffer / playout-delay 策略。
    /// </summary>
    public class JitterBufferPreference
    {
        public const string SettingsKey = "webrtc.jitter_buffer";
        public const string SettingsCategory = "webrtc";

        /// <summary>browser | fixed | range | adaptive</summary>
        public string Mode { get; set; } = JitterBufferModes.Browser;

        /// <summary>fixed 模式的目标毫秒。</summary>
        public int FixedMs { get; set; } = 120;

        /// <summary>range / adaptive 下限（ms），同时用于服务端 playout-delay min。</summary>
        public int MinMs { get; set; } = 40;

        /// <summary>range / adaptive 上限（ms）；range 模式也作为客户端 target。</summary>
        public int MaxMs { get; set; } = 180;

        public static JitterBufferPreference Default => new();

        public bool IsBrowserManaged =>
            string.Equals(Normalize().Mode, JitterBufferModes.Browser, StringComparison.Ordinal);

        public JitterBufferPreference Normalize()
        {
            var mode = (Mode ?? JitterBufferModes.Browser).Trim().ToLowerInvariant();
            if (mode is not (
                JitterBufferModes.Browser or
                JitterBufferModes.Fixed or
                JitterBufferModes.Range or
                JitterBufferModes.Adaptive))
            {
                mode = JitterBufferModes.Browser;
            }

            var fixedMs = Clamp(FixedMs, 20, 500);
            var minMs = Clamp(MinMs, 0, 500);
            var maxMs = Clamp(MaxMs, 20, 500);
            if (maxMs < minMs)
            {
                (minMs, maxMs) = (maxMs, minMs);
            }

            if (mode == JitterBufferModes.Fixed)
            {
                // 固定值时用 target 推导服务端包络，避免 max 过宽
                minMs = Math.Max(0, fixedMs / 2);
                maxMs = Math.Max(fixedMs, minMs + 20);
            }

            return new JitterBufferPreference
            {
                Mode = mode,
                FixedMs = fixedMs,
                MinMs = minMs,
                MaxMs = maxMs
            };
        }

        public int? ResolveClientTargetMs()
        {
            var n = Normalize();
            return n.Mode switch
            {
                JitterBufferModes.Browser => null,
                JitterBufferModes.Fixed => n.FixedMs,
                JitterBufferModes.Range => n.MaxMs,
                _ => Clamp((n.MinMs + n.MaxMs) / 2, n.MinMs, n.MaxMs)
            };
        }

        private static int Clamp(int value, int min, int max) =>
            value < min ? min : value > max ? max : value;
    }

    public static class JitterBufferModes
    {
        public const string Browser = "browser";
        public const string Fixed = "fixed";
        public const string Range = "range";
        public const string Adaptive = "adaptive";
    }
}
