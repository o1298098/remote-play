using System.Globalization;

namespace RemotePlay.Services.PsnRemote
{
    /// <summary>
    /// PS Remote Play <c>RP-Application-Reason</c> codes (same values as Chiaki).
    /// </summary>
    internal static class RpApplicationReason
    {
        public const uint RegistFailed = 0x80108b09;
        public const uint InvalidPsnId = 0x80108b02;
        public const uint InUse = 0x80108b10;
        public const uint Crash = 0x80108b15;
        public const uint RpVersion = 0x80108b11;

        public static bool TryParse(string? headersOrReason, out uint reason)
        {
            reason = 0;
            if (string.IsNullOrWhiteSpace(headersOrReason))
                return false;

            foreach (var line in headersOrReason.Split('\n', StringSplitOptions.RemoveEmptyEntries | StringSplitOptions.TrimEntries))
            {
                var text = line;
                const string prefix = "RP-Application-Reason:";
                var idx = text.IndexOf(prefix, StringComparison.OrdinalIgnoreCase);
                if (idx >= 0)
                    text = text[(idx + prefix.Length)..].Trim();

                if (text.StartsWith("0x", StringComparison.OrdinalIgnoreCase))
                    text = text[2..];

                if (uint.TryParse(text, NumberStyles.HexNumber, CultureInfo.InvariantCulture, out reason))
                    return true;
            }

            return false;
        }

        public static string Describe(uint reason) => reason switch
        {
            RegistFailed => "registration failed (invalid PIN?)",
            InvalidPsnId => "invalid PSN id",
            InUse => "remote play already in use",
            Crash => "remote play on console crashed",
            RpVersion => "RP-Version mismatch",
            _ => $"unknown (0x{reason:x8})"
        };

        /// <summary>User-facing Chinese message for init/session 403 responses.</summary>
        public static string ToUserMessage(uint reason) => reason switch
        {
            InUse => "当前主机已被远程连接占用",
            Crash => "主机端远程游玩服务已崩溃，请将主机进入待机后再唤醒，或重启主机后重试",
            RpVersion => "远程游玩协议版本不匹配，请更新客户端后重试",
            RegistFailed => "主机拒绝了注册请求，请重新绑定设备",
            InvalidPsnId => "PSN 账号无效，请重新登录 PSN 后重试",
            _ => $"主机拒绝了远程会话请求 (0x{reason:x8})"
        };
    }
}
