using Microsoft.EntityFrameworkCore;
using RemotePlay.Contracts.Services;
using RemotePlay.Models.Context;
using RemotePlay.Models.DB.Auth;
using RemotePlay.Models.PlayStation;
using RemotePlay.Services.Security;
using System.Net.Http.Headers;
using System.Text.Json;

namespace RemotePlay.Services.RemotePlay
{
    /// <summary>
    /// Wrapper around the PSN server API for PSN Remote Connect (token management, console list).
    /// </summary>
    public class PsnRemoteService : IPsnRemoteService
    {
        private const string DEVICE_LIST_URL_FMT =
            "https://web.np.playstation.com/api/cloudAssistedNavigation/v2/users/me/clients?platform={0}&includeFields=device&limit=10&offset=0";

        // Refresh the access_token first if its remaining lifetime is below this value
        private static readonly TimeSpan RefreshMargin = TimeSpan.FromMinutes(2);

        // The refresh_token may be rotated; refresh serially within the process so concurrent refreshes don't invalidate each other
        private static readonly SemaphoreSlim RefreshLock = new(1, 1);

        private readonly ILogger<PsnRemoteService> _logger;
        private readonly RPContext _db;
        private readonly ITokenProtector _tokenProtector;
        private readonly IPsnAuthService _psnAuthService;
        private readonly HttpClient _httpClient;

        public PsnRemoteService(
            ILogger<PsnRemoteService> logger,
            RPContext db,
            ITokenProtector tokenProtector,
            IPsnAuthService psnAuthService,
            HttpClient httpClient)
        {
            _logger = logger;
            _db = db;
            _tokenProtector = tokenProtector;
            _psnAuthService = psnAuthService;
            _httpClient = httpClient;
        }

        public async Task SaveTokensAsync(
            string userId, string username, PsnTokenSet tokens, CancellationToken cancellationToken = default)
        {
            if (string.IsNullOrWhiteSpace(userId))
                throw new ArgumentException("userId must not be empty", nameof(userId));
            if (string.IsNullOrWhiteSpace(username))
                throw new ArgumentException("username must not be empty", nameof(username));

            await RefreshLock.WaitAsync(cancellationToken);
            try
            {
                await UpsertAsync(userId, username, tokens, cancellationToken);
            }
            finally
            {
                RefreshLock.Release();
            }
        }

        public async Task<string> GetValidAccessTokenAsync(
            string userId, string username, CancellationToken cancellationToken = default)
        {
            if (string.IsNullOrWhiteSpace(userId))
                throw new ArgumentException("userId must not be empty", nameof(userId));
            if (string.IsNullOrWhiteSpace(username))
                throw new ArgumentException("username must not be empty", nameof(username));

            await RefreshLock.WaitAsync(cancellationToken);
            try
            {
                var account = await _db.PsnAccounts
                    .FirstOrDefaultAsync(a => a.UserId == userId && a.PsnUsername == username, cancellationToken)
                    ?? throw new PsnRemoteAuthException(
                        $"PSN account '{username}' is not linked to this user, please sign in to PSN first");

                var accessToken = _tokenProtector.Unprotect(account.AccessToken);
                if (!string.IsNullOrEmpty(accessToken)
                    && account.TokenExpiresAt - DateTime.UtcNow > RefreshMargin)
                {
                    return accessToken;
                }

                var refreshToken = _tokenProtector.Unprotect(account.RefreshToken);
                if (string.IsNullOrEmpty(refreshToken))
                    throw new PsnRemoteAuthException("Stored PSN credentials are unusable, please sign in to PSN again");

                _logger.LogInformation("PSN access token for {Username} missing or expiring, refreshing", username);
                var tokenSet = await _psnAuthService.RefreshTokenAsync(refreshToken, cancellationToken)
                    ?? throw new PsnRemoteAuthException("PSN sign-in has expired, please sign in to PSN again");

                await UpsertAsync(userId, username, tokenSet, cancellationToken);
                return tokenSet.AccessToken;
            }
            finally
            {
                RefreshLock.Release();
            }
        }

        private async Task UpsertAsync(
            string userId, string username, PsnTokenSet tokens, CancellationToken cancellationToken)
        {
            var account = await _db.PsnAccounts
                .FirstOrDefaultAsync(a => a.UserId == userId && a.PsnUsername == username, cancellationToken);

            var protectedAccess = _tokenProtector.Protect(tokens.AccessToken);
            var protectedRefresh = _tokenProtector.Protect(tokens.RefreshToken);

            if (account == null)
            {
                _db.PsnAccounts.Add(new PsnAccount
                {
                    Id = Guid.NewGuid().ToString("N"),
                    UserId = userId,
                    PsnUsername = username,
                    AccessToken = protectedAccess,
                    RefreshToken = protectedRefresh,
                    TokenExpiresAt = tokens.ExpiresAtUtc
                });
            }
            else
            {
                account.AccessToken = protectedAccess;
                account.RefreshToken = protectedRefresh;
                account.TokenExpiresAt = tokens.ExpiresAtUtc;
                account.UpdatedAt = DateTime.UtcNow;
            }

            await _db.SaveChangesAsync(cancellationToken);
        }
        public async Task<IReadOnlyList<PsnRemoteDevice>> ListDevicesAsync(
            string userId, string username, string platform = "PS5", CancellationToken cancellationToken = default)
        {
            // Device listing is only available for PS5 for now (PS4 has no duid and needs a different wake-up flow)
            if (!string.Equals(platform, "PS5", StringComparison.OrdinalIgnoreCase))
                throw new NotSupportedException("Only listing PS5 consoles is supported for now");

            var accessToken = await GetValidAccessTokenAsync(userId, username, cancellationToken);

            var request = new HttpRequestMessage(HttpMethod.Get, string.Format(DEVICE_LIST_URL_FMT, "PS5"));
            request.Headers.Authorization = new AuthenticationHeaderValue("Bearer", accessToken);
            request.Headers.TryAddWithoutValidation("Accept-Language", "jp");

            using var timeoutCts = CancellationTokenSource.CreateLinkedTokenSource(cancellationToken);
            timeoutCts.CancelAfter(TimeSpan.FromSeconds(10));

            using var response = await _httpClient.SendAsync(request, timeoutCts.Token);
            var body = await response.Content.ReadAsStringAsync(timeoutCts.Token);

            if (response.StatusCode == System.Net.HttpStatusCode.Unauthorized)
                throw new PsnRemoteAuthException("PSN rejected the current credentials, please sign in to PSN again");

            if (!response.IsSuccessStatusCode)
            {
                _logger.LogWarning("PSN device list failed: {StatusCode}, Body: {Body}", response.StatusCode, body);
                throw new HttpRequestException($"Failed to get PSN console list: HTTP {(int)response.StatusCode}");
            }

            var devices = ParseDeviceList(body);
            _logger.LogInformation("PSN device list for {Username}: {Count} device(s)", username, devices.Count);
            return devices;
        }

        internal static List<PsnRemoteDevice> ParseDeviceList(string json)
        {
            var result = new List<PsnRemoteDevice>();
            using var doc = JsonDocument.Parse(json);

            if (!doc.RootElement.TryGetProperty("clients", out var clients) || clients.ValueKind != JsonValueKind.Array)
                return result;

            foreach (var client in clients.EnumerateArray())
            {
                if (!client.TryGetProperty("duid", out var duidEl) || duidEl.ValueKind != JsonValueKind.String)
                    continue;

                var device = new PsnRemoteDevice
                {
                    Duid = duidEl.GetString() ?? string.Empty,
                    Platform = "PS5"
                };

                if (client.TryGetProperty("device", out var deviceEl) && deviceEl.ValueKind == JsonValueKind.Object)
                {
                    if (deviceEl.TryGetProperty("name", out var nameEl) && nameEl.ValueKind == JsonValueKind.String)
                        device.Name = nameEl.GetString() ?? string.Empty;

                    if (deviceEl.TryGetProperty("enabledFeatures", out var featuresEl) && featuresEl.ValueKind == JsonValueKind.Array)
                    {
                        device.RemotePlayEnabled = featuresEl.EnumerateArray().Any(f =>
                            f.ValueKind == JsonValueKind.String && f.GetString() == "remotePlay");
                    }
                }

                result.Add(device);
            }

            return result;
        }
    }
}
