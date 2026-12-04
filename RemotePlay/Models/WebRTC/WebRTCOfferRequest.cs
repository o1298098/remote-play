using System;

namespace RemotePlay.Models.WebRTC
{
    public class WebRTCOfferRequest
    {
        public Guid? RemotePlaySessionId { get; set; }
        public bool? PreferLanCandidates { get; set; }
        /// <summary>客户端探测到的首选编码：h264 / h265</summary>
        public string? PreferredVideoCodec { get; set; }
    }
}

