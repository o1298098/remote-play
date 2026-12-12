using RemotePlay.Models.PlayStation;

namespace RemotePlay.Contracts.Services
{
    /// <summary>
    /// OAuth Service for PSN Authentication
    /// </summary>
    public interface IPsnAuthService
    {
        /// <summary>
        /// Get PSN login URL for user authentication
        /// </summary>
        /// <param name="redirectUri">Optional custom redirect URI. If not provided, uses default PSN redirect URI.</param>
        /// <param name="includeRemoteScopes">Whether to request the extra scopes required by PSN Remote Connect (remote streaming)</param>
        /// <returns>Login URL</returns>
        string GetLoginUrl(string? redirectUri = null, bool includeRemoteScopes = true);

        /// <summary>
        /// Get user account information from redirect URL
        /// </summary>
        /// <param name="redirectUrl">URL from signing in with PSN account at the login url</param>
        /// <returns>User account data including user_rpid and online_id</returns>
        Task<Dictionary<string, string>?> GetUserAccountAsync(string redirectUrl);

        /// <summary>
        /// Exchanges a refresh_token for a new access_token (used by remote streaming)
        /// </summary>
        /// <returns>The new token set; null on failure (for example, the refresh_token is no longer valid and the user must sign in again)</returns>
        Task<PsnTokenSet?> RefreshTokenAsync(string refreshToken, CancellationToken cancellationToken = default);
    }
}
