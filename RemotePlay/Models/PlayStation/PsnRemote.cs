namespace RemotePlay.Models.PlayStation
{
    /// <summary>
    /// PSN OAuth token set (used for remote Remote Connect)
    /// </summary>
    public class PsnTokenSet
    {
        public string AccessToken { get; set; } = string.Empty;

        public string RefreshToken { get; set; } = string.Empty;

        /// <summary>
        /// access_token expiry time (UTC)
        /// </summary>
        public DateTime ExpiresAtUtc { get; set; }
    }

    /// <summary>
    /// A console under a PSN account that can be used for Remote Connect
    /// </summary>
    public class PsnRemoteDevice
    {
        /// <summary>
        /// Unique device ID (64-character hex string); not the same value as the local DDP host-id
        /// </summary>
        public string Duid { get; set; } = string.Empty;

        public string Name { get; set; } = string.Empty;

        /// <summary>
        /// Whether Remote Play is enabled on the console
        /// </summary>
        public bool RemotePlayEnabled { get; set; }

        /// <summary>
        /// PS4 / PS5
        /// </summary>
        public string Platform { get; set; } = "PS5";
    }
}
