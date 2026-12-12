using RemotePlay.Models.PlayStation;

namespace RemotePlay.Contracts.Services
{
    /// <summary>
    /// PSN server API for PSN Remote Connect (remote streaming)
    /// </summary>
    public interface IPsnRemoteService
    {
        /// <summary>
        /// Stores (creates or replaces) the encrypted PSN tokens of a PSN account for a system user
        /// </summary>
        Task SaveTokensAsync(string userId, string username, PsnTokenSet tokens, CancellationToken cancellationToken = default);

        /// <summary>
        /// Gets a valid access_token for a PSN account of a system user, refreshing it with the refresh_token and persisting it when necessary
        /// </summary>
        /// <exception cref="PsnRemoteAuthException">The PSN account is not linked to the user, has no usable refresh_token, or the refresh_token is no longer valid</exception>
        Task<string> GetValidAccessTokenAsync(string userId, string username, CancellationToken cancellationToken = default);

        /// <summary>
        /// Lists the consoles under this PSN account that can be used for remote streaming
        /// </summary>
        Task<IReadOnlyList<PsnRemoteDevice>> ListDevicesAsync(string userId, string username, string platform = "PS5", CancellationToken cancellationToken = default);
    }

    /// <summary>
    /// Error indicating the user must sign in to PSN again to continue
    /// </summary>
    public class PsnRemoteAuthException : Exception
    {
        public PsnRemoteAuthException(string message) : base(message) { }
    }
}
