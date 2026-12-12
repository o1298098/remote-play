using System.Net.Http.Headers;
using System.Net.WebSockets;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using System.Text.RegularExpressions;
using System.Threading.Channels;

namespace RemotePlay.Services.PsnRemote
{
    public enum PsnNotificationType
    {
        Unknown,
        SessionCreated,
        MemberCreated,
        MemberDeleted,
        CustomData1Updated,
        SessionMessageCreated,
        SessionDeleted
    }

    /// <summary>
    /// A notification received over the PSN push channel (WebSocket)
    /// </summary>
    public sealed class PsnNotification
    {
        public PsnNotificationType Type { get; init; }
        public string DataType { get; init; } = string.Empty;
        public JsonNode? Json { get; init; }
    }

    /// <summary>
    /// A signaling message received/sent over the PSN session message channel (OFFER / RESULT / ACCEPT ...)
    /// </summary>
    public sealed class PsnSessionMessage
    {
        public string Action { get; init; } = string.Empty;
        public int ReqId { get; init; }
        public int Error { get; init; }

        /// <summary>connRequest object; an empty object for ACK-type messages</summary>
        public JsonObject? ConnRequest { get; init; }
    }

    public sealed class PsnRemoteException : Exception
    {
        public PsnRemoteException(string message, Exception? inner = null) : base(message, inner) { }
    }

    /// <summary>
    /// Session client for PSN Remote Connect: handles session creation and start on the PSN server, the push channel, and signaling message exchange.
    /// Only deals with the PSN server side; UDP hole punching with the console is not involved.
    /// </summary>
    public sealed class PsnRemoteSessionClient : IAsyncDisposable
    {
        private const string WsFqdnApiUrl = "https://mobile-pushcl.np.communication.playstation.net/np/serveraddr?version=2.1&fields=keepAliveStatus&keepAliveStatusType=3";
        private const string SessionCreateUrl = "https://web.np.playstation.com/api/sessionManager/v1/remotePlaySessions";
        private const string SessionCommandUrl = "https://web.np.playstation.com/api/cloudAssistedNavigation/v2/users/me/commands";
        private const string SessionMessageUrlFmt = "https://web.np.playstation.com/api/sessionManager/v1/remotePlaySessions/{0}/sessionMessage";
        private const string DeleteMemberUrlFmt = "https://web.np.playstation.com/api/sessionManager/v1/remotePlaySessions/{0}/members/me";

        private readonly HttpClient _http;
        private readonly ILogger _logger;
        private readonly string _accessToken;

        private readonly Channel<PsnNotification> _channel = Channel.CreateUnbounded<PsnNotification>(
            new UnboundedChannelOptions { SingleReader = true, SingleWriter = true });

        // Notifications read while waiting but not needed by the current condition are kept for later waits
        private readonly List<PsnNotification> _pending = new();

        private ClientWebSocket? _ws;
        private CancellationTokenSource? _wsCts;
        private Task? _receiveTask;
        private string? _wsClosedReason;

        public string PushContextId { get; } = Guid.NewGuid().ToString();
        public string? SessionId { get; private set; }
        public long AccountId { get; private set; }
        public string? OnlineId { get; set; }
        public byte[] Data1 { get; } = RandomNumberGenerator.GetBytes(16);
        public byte[] Data2 { get; } = RandomNumberGenerator.GetBytes(16);

        public PsnRemoteSessionClient(HttpClient http, ILogger logger, string accessToken)
        {
            _http = http;
            _logger = logger;
            _accessToken = accessToken;
        }

        // ---------------------------------------------------------------------
        // HTTP
        // ---------------------------------------------------------------------

        private HttpRequestMessage NewRequest(HttpMethod method, string url, string? json = null, string? userAgent = null)
        {
            var request = new HttpRequestMessage(method, url);
            request.Headers.Authorization = new AuthenticationHeaderValue("Bearer", _accessToken);
            if (userAgent != null)
                request.Headers.TryAddWithoutValidation("User-Agent", userAgent);
            if (json != null)
                request.Content = new StringContent(json, Encoding.UTF8, "application/json");
            return request;
        }

        private async Task<string> SendAsync(HttpRequestMessage request, string what, CancellationToken ct)
        {
            using var timeoutCts = CancellationTokenSource.CreateLinkedTokenSource(ct);
            timeoutCts.CancelAfter(TimeSpan.FromSeconds(10));
            try
            {
                using var response = await _http.SendAsync(request, timeoutCts.Token);
                var body = await response.Content.ReadAsStringAsync(timeoutCts.Token);
                if (!response.IsSuccessStatusCode)
                {
                    _logger.LogWarning("PSN {What} failed: {Status}, body: {Body}", what, (int)response.StatusCode, body);
                    throw new PsnRemoteException($"{what} failed: HTTP {(int)response.StatusCode} {Truncate(body, 300)}");
                }
                return body;
            }
            catch (OperationCanceledException) when (!ct.IsCancellationRequested)
            {
                throw new PsnRemoteException($"{what} timed out");
            }
            catch (HttpRequestException ex)
            {
                throw new PsnRemoteException($"{what} failed: {ex.Message}", ex);
            }
        }

        public async Task<string> GetWebSocketFqdnAsync(CancellationToken ct)
        {
            var body = await SendAsync(NewRequest(HttpMethod.Get, WsFqdnApiUrl), "Get push server address", ct);
            var fqdn = JsonNode.Parse(body)?["fqdn"]?.GetValue<string>();
            if (string.IsNullOrEmpty(fqdn))
                throw new PsnRemoteException("Failed to get push server address: no fqdn in the response");
            return fqdn;
        }

        /// <summary>
        /// Creates a Remote Play session on PSN
        /// </summary>
        public async Task CreateSessionAsync(CancellationToken ct)
        {
            var json = new JsonObject
            {
                ["remotePlaySessions"] = new JsonArray(new JsonObject
                {
                    ["members"] = new JsonArray(new JsonObject
                    {
                        ["accountId"] = "me",
                        ["deviceUniqueId"] = "me",
                        ["platform"] = "me",
                        ["pushContexts"] = new JsonArray(new JsonObject { ["pushContextId"] = PushContextId })
                    })
                })
            }.ToJsonString();

            var body = await SendAsync(NewRequest(HttpMethod.Post, SessionCreateUrl, json), "Create PSN session", ct);
            var root = JsonNode.Parse(body);
            var session = root?["remotePlaySessions"]?[0];
            var sessionId = session?["sessionId"]?.GetValue<string>();
            var accountNode = session?["members"]?[0]?["accountId"];
            if (string.IsNullOrEmpty(sessionId) || sessionId.Length != 36 || accountNode == null)
                throw new PsnRemoteException($"Failed to create PSN session: unexpected response format {Truncate(body, 300)}");

            SessionId = sessionId;
            AccountId = accountNode.GetValueKind() == JsonValueKind.String
                ? long.Parse(accountNode.GetValue<string>())
                : accountNode.GetValue<long>();
        }

        /// <summary>
        /// Tells PSN to make the given console join the session (a console in standby will be woken up)
        /// </summary>
        public async Task StartSessionAsync(string duidHex, string platform, CancellationToken ct)
        {
            if (SessionId == null)
                throw new InvalidOperationException("The session has not been created yet");

            // initialParams is a JSON string embedded in escaped form
            var initialParams = new JsonObject
            {
                ["accountId"] = AccountId,
                ["roomId"] = 0,
                ["sessionId"] = SessionId,
                ["clientType"] = "Windows",
                ["data1"] = Convert.ToBase64String(Data1),
                ["data2"] = Convert.ToBase64String(Data2)
            }.ToJsonString();

            var envelope = new JsonObject
            {
                ["commandDetail"] = new JsonObject
                {
                    ["commandType"] = "remotePlay",
                    ["duid"] = duidHex.ToLowerInvariant(),
                    ["messageDestination"] = "SQS",
                    ["parameters"] = new JsonObject { ["initialParams"] = initialParams },
                    ["platform"] = platform.ToUpperInvariant()
                }
            }.ToJsonString();

            await SendAsync(NewRequest(HttpMethod.Post, SessionCommandUrl, envelope, "RpNetHttpUtilImpl"), "Start console session", ct);
        }

        /// <summary>
        /// Sends a session message (signaling) to the console via PSN
        /// </summary>
        public async Task SendSessionMessageAsync(string duidHex, string platform, string action, int reqId, int error, string connRequestJson, CancellationToken ct)
        {
            if (SessionId == null)
                throw new InvalidOperationException("The session has not been created yet");

            // Message body used by the official client: outer JSON, with a JSON text embedded in the payload field
            var body = $"{{\"action\":\"{action}\",\"reqId\":{reqId},\"error\":{error},\"connRequest\":{connRequestJson}}}";
            var envelope = new JsonObject
            {
                ["channel"] = "remote_play:1",
                ["payload"] = $"ver=1.0, type=text, body={body}",
                ["to"] = new JsonArray(new JsonObject
                {
                    ["accountId"] = AccountId.ToString(),
                    ["deviceUniqueId"] = duidHex.ToLowerInvariant(),
                    ["platform"] = platform.ToUpperInvariant()
                })
            }.ToJsonString();

            await SendAsync(
                NewRequest(HttpMethod.Post, string.Format(SessionMessageUrlFmt, SessionId), envelope),
                "Send session message", ct);
        }

        /// <summary>
        /// Leaves and deletes the session on PSN (best effort, does not throw)
        /// </summary>
        public async Task DeleteSessionAsync()
        {
            if (SessionId == null) return;
            try
            {
                using var cts = new CancellationTokenSource(TimeSpan.FromSeconds(5));
                using var request = NewRequest(HttpMethod.Delete, string.Format(DeleteMemberUrlFmt, SessionId));
                using var response = await _http.SendAsync(request, cts.Token);
                _logger.LogInformation("PSN session {SessionId} deleted: HTTP {Status}", SessionId, (int)response.StatusCode);
            }
            catch (Exception ex)
            {
                _logger.LogDebug(ex, "Failed to delete PSN session {SessionId}", SessionId);
            }
            finally
            {
                SessionId = null;
            }
        }

        // ---------------------------------------------------------------------
        // WebSocket push channel
        // ---------------------------------------------------------------------

        public async Task ConnectWebSocketAsync(string fqdn, CancellationToken ct)
        {
            var ws = new ClientWebSocket();
            ws.Options.SetRequestHeader("Authorization", $"Bearer {_accessToken}");
            ws.Options.SetRequestHeader("User-Agent", "WebSocket++/0.8.2");
            ws.Options.SetRequestHeader("X-PSN-APP-TYPE", "REMOTE_PLAY");
            ws.Options.SetRequestHeader("X-PSN-APP-VER", "RemotePlay/1.0");
            ws.Options.SetRequestHeader("X-PSN-KEEP-ALIVE-STATUS-TYPE", "3");
            ws.Options.SetRequestHeader("X-PSN-OS-VER", "Windows/10.0");
            ws.Options.SetRequestHeader("X-PSN-PROTOCOL-VERSION", "2.1");
            ws.Options.SetRequestHeader("X-PSN-RECONNECTION", "false");
            ws.Options.AddSubProtocol("np-pushpacket");
            ws.Options.CollectHttpResponseDetails = true;
            // PSN requires the client to send a ping every 5 seconds
            ws.Options.KeepAliveInterval = TimeSpan.FromSeconds(5);
            ws.Options.KeepAliveTimeout = TimeSpan.FromSeconds(15);

            using var timeoutCts = CancellationTokenSource.CreateLinkedTokenSource(ct);
            timeoutCts.CancelAfter(TimeSpan.FromSeconds(30));
            try
            {
                await ws.ConnectAsync(new Uri($"wss://{fqdn}/np/pushNotification"), timeoutCts.Token);
            }
            catch (OperationCanceledException) when (!ct.IsCancellationRequested)
            {
                ws.Dispose();
                throw new PsnRemoteException("Timed out connecting to the PSN push channel");
            }
            catch (Exception ex) when (ex is WebSocketException or HttpRequestException)
            {
                var status = ws.HttpStatusCode;
                ws.Dispose();
                var diagnostic = await DescribeUpgradeRejectionAsync(fqdn);
                _logger.LogWarning("PSN push websocket rejected: {Message}; {Diagnostic}", ex.Message, diagnostic);
                throw new PsnRemoteException(
                    $"Failed to connect to the PSN push channel: {ex.Message} (HTTP {(int)status}){diagnostic}", ex);
            }

            _ws = ws;
            _wsCts = new CancellationTokenSource();
            _receiveTask = Task.Run(() => ReceiveLoopAsync(ws, _wsCts.Token));
        }

        /// <summary>
        /// When the WebSocket handshake is rejected, replays it as a plain HTTP request to retrieve the response headers and body for diagnostics
        /// </summary>
        private async Task<string> DescribeUpgradeRejectionAsync(string fqdn)
        {
            try
            {
                using var cts = new CancellationTokenSource(TimeSpan.FromSeconds(10));
                using var request = new HttpRequestMessage(HttpMethod.Get, $"https://{fqdn}/np/pushNotification")
                {
                    Version = System.Net.HttpVersion.Version11,
                    VersionPolicy = HttpVersionPolicy.RequestVersionExact
                };
                request.Headers.TryAddWithoutValidation("Authorization", $"Bearer {_accessToken}");
                request.Headers.TryAddWithoutValidation("User-Agent", "WebSocket++/0.8.2");
                request.Headers.TryAddWithoutValidation("X-PSN-APP-TYPE", "REMOTE_PLAY");
                request.Headers.TryAddWithoutValidation("X-PSN-APP-VER", "RemotePlay/1.0");
                request.Headers.TryAddWithoutValidation("X-PSN-KEEP-ALIVE-STATUS-TYPE", "3");
                request.Headers.TryAddWithoutValidation("X-PSN-OS-VER", "Windows/10.0");
                request.Headers.TryAddWithoutValidation("X-PSN-PROTOCOL-VERSION", "2.1");
                request.Headers.TryAddWithoutValidation("X-PSN-RECONNECTION", "false");
                request.Headers.TryAddWithoutValidation("Connection", "Upgrade");
                request.Headers.TryAddWithoutValidation("Upgrade", "websocket");
                request.Headers.TryAddWithoutValidation("Sec-WebSocket-Version", "13");
                request.Headers.TryAddWithoutValidation("Sec-WebSocket-Key", Convert.ToBase64String(RandomNumberGenerator.GetBytes(16)));
                request.Headers.TryAddWithoutValidation("Sec-WebSocket-Protocol", "np-pushpacket");

                using var response = await _http.SendAsync(request, HttpCompletionOption.ResponseHeadersRead, cts.Token);
                var body = await response.Content.ReadAsStringAsync(cts.Token);
                var headers = string.Join("; ", response.Headers.Select(h => $"{h.Key}={string.Join(",", h.Value)}"));
                return $" Replayed handshake: HTTP {(int)response.StatusCode}, headers[{Truncate(headers, 300)}], body[{Truncate(body, 300)}]; token info[{await DescribeTokenAsync()}]";
            }
            catch (Exception ex)
            {
                return $" Handshake replay failed: {ex.Message}";
            }
        }

        /// <summary>
        /// Queries the authorization scope of the current access token (returns only scope-related fields, for diagnostics)
        /// </summary>
        private async Task<string> DescribeTokenAsync()
        {
            try
            {
                using var cts = new CancellationTokenSource(TimeSpan.FromSeconds(10));
                using var request = new HttpRequestMessage(HttpMethod.Get,
                    $"https://auth.api.sonyentertainmentnetwork.com/2.0/oauth/token/{_accessToken}");
                request.Headers.Authorization = new AuthenticationHeaderValue(
                    "Basic", global::RemotePlay.Services.Auth.PsnAuthService.BuildBasicAuthValue());
                using var response = await _http.SendAsync(request, cts.Token);
                var body = await response.Content.ReadAsStringAsync(cts.Token);
                if (!response.IsSuccessStatusCode)
                    return $"HTTP {(int)response.StatusCode}";

                // List all fields; for fields containing account identifiers, show only the name, not the value
                if (JsonNode.Parse(body) is not JsonObject obj)
                    return "Response is not a JSON object";
                var parts = obj.Select(kv =>
                {
                    var key = kv.Key;
                    var sensitive = key.Contains("user", StringComparison.OrdinalIgnoreCase)
                                    || key.Contains("online", StringComparison.OrdinalIgnoreCase)
                                    || key.Contains("token", StringComparison.OrdinalIgnoreCase);
                    return sensitive ? $"{key}=<hidden>" : $"{key}={Truncate(kv.Value?.ToJsonString() ?? "null", 120)}";
                });
                return string.Join(", ", parts);
            }
            catch (Exception ex)
            {
                return $"Query failed: {ex.Message}";
            }
        }

        private async Task ReceiveLoopAsync(ClientWebSocket ws, CancellationToken ct)
        {
            var buffer = new byte[16 * 1024];
            try
            {
                while (!ct.IsCancellationRequested && ws.State == WebSocketState.Open)
                {
                    using var ms = new MemoryStream();
                    WebSocketReceiveResult result;
                    do
                    {
                        result = await ws.ReceiveAsync(new ArraySegment<byte>(buffer), ct);
                        if (result.MessageType == WebSocketMessageType.Close)
                        {
                            _wsClosedReason = $"The server closed the push channel: {result.CloseStatus} {result.CloseStatusDescription}";
                            return;
                        }
                        ms.Write(buffer, 0, result.Count);
                    } while (!result.EndOfMessage);

                    var text = Encoding.UTF8.GetString(ms.GetBuffer(), 0, (int)ms.Length);
                    _logger.LogDebug("PSN push notification: {Text}", text);

                    JsonNode? json;
                    try { json = JsonNode.Parse(text); }
                    catch (JsonException)
                    {
                        _logger.LogWarning("Failed to parse PSN notification: {Text}", Truncate(text, 300));
                        continue;
                    }

                    var dataType = json?["dataType"]?.GetValue<string>() ?? string.Empty;
                    var notification = new PsnNotification { Type = ParseType(dataType), DataType = dataType, Json = json };
                    _logger.LogInformation("PSN notification: {DataType}", dataType);
                    _channel.Writer.TryWrite(notification);
                }
            }
            catch (OperationCanceledException)
            {
                // Closed on purpose
            }
            catch (Exception ex)
            {
                _wsClosedReason = $"Push channel error: {ex.Message}";
                _logger.LogWarning(ex, "PSN websocket receive loop failed");
            }
            finally
            {
                _channel.Writer.TryComplete();
            }
        }

        private static PsnNotificationType ParseType(string dataType) => dataType switch
        {
            "psn:sessionManager:sys:remotePlaySession:created" => PsnNotificationType.SessionCreated,
            "psn:sessionManager:sys:rps:members:created" => PsnNotificationType.MemberCreated,
            "psn:sessionManager:sys:rps:members:deleted" => PsnNotificationType.MemberDeleted,
            "psn:sessionManager:sys:rps:customData1:updated" => PsnNotificationType.CustomData1Updated,
            "psn:sessionManager:sys:rps:sessionMessage:created" => PsnNotificationType.SessionMessageCreated,
            "psn:sessionManager:sys:remotePlaySession:deleted" => PsnNotificationType.SessionDeleted,
            _ => PsnNotificationType.Unknown
        };

        /// <summary>
        /// Waits for a notification matching the condition. Non-matching notifications are kept for later waits.
        /// </summary>
        public async Task<PsnNotification> WaitForNotificationAsync(
            Func<PsnNotification, bool> predicate, TimeSpan timeout, string what, CancellationToken ct)
        {
            for (var i = 0; i < _pending.Count; i++)
            {
                if (predicate(_pending[i]))
                {
                    var found = _pending[i];
                    _pending.RemoveAt(i);
                    return found;
                }
            }

            using var timeoutCts = CancellationTokenSource.CreateLinkedTokenSource(ct);
            timeoutCts.CancelAfter(timeout);
            try
            {
                while (true)
                {
                    var notification = await _channel.Reader.ReadAsync(timeoutCts.Token);
                    if (predicate(notification))
                        return notification;
                    _pending.Add(notification);
                }
            }
            catch (OperationCanceledException) when (!ct.IsCancellationRequested)
            {
                throw new PsnRemoteException($"Timed out waiting for {what} ({timeout.TotalSeconds:0} s)");
            }
            catch (ChannelClosedException)
            {
                throw new PsnRemoteException(_wsClosedReason ?? "The PSN push channel is closed");
            }
        }

        /// <summary>
        /// Waits for a signaling message matching the condition. Receiving TERMINATE from the console throws immediately.
        /// </summary>
        public async Task<PsnSessionMessage> WaitForSessionMessageAsync(
            Func<PsnSessionMessage, bool> predicate, TimeSpan timeout, string what, CancellationToken ct)
        {
            PsnSessionMessage? matched = null;
            await WaitForNotificationAsync(n =>
            {
                if (n.Type != PsnNotificationType.SessionMessageCreated) return false;
                var message = ParseSessionMessage(n);
                if (message == null) return false;
                if (message.Action == "TERMINATE")
                    throw new PsnRemoteException("The console terminated connection negotiation (TERMINATE)");
                if (!predicate(message)) return false;
                matched = message;
                return true;
            }, timeout, what, ct);
            return matched!;
        }

        // ---------------------------------------------------------------------
        // Notification content parsing
        // ---------------------------------------------------------------------

        /// <summary>
        /// Parses the signaling message in a sessionMessage notification.
        /// The JSON sent by the official client is malformed when there is no localPeerAddr ("localPeerAddr":,), so it is repaired before parsing.
        /// </summary>
        public static PsnSessionMessage? ParseSessionMessage(PsnNotification notification)
        {
            var payload = notification.Json?["body"]?["data"]?["sessionMessage"]?["payload"]?.GetValue<string>();
            if (payload == null) return null;

            var idx = payload.IndexOf("body=", StringComparison.Ordinal);
            if (idx < 0) return null;

            var bodyJson = Regex.Replace(payload[(idx + 5)..], "\"localPeerAddr\":(?=\\s*[,}])", "\"localPeerAddr\":{}");
            try
            {
                var node = JsonNode.Parse(bodyJson);
                if (node == null) return null;
                return new PsnSessionMessage
                {
                    Action = node["action"]?.GetValue<string>() ?? string.Empty,
                    ReqId = node["reqId"]?.GetValue<int>() ?? 0,
                    Error = node["error"]?.GetValue<int>() ?? 0,
                    ConnRequest = node["connRequest"] as JsonObject
                };
            }
            catch (Exception ex) when (ex is JsonException or InvalidOperationException or FormatException)
            {
                return null;
            }
        }

        /// <summary>
        /// Decodes customData1: base64 nested two levels deep, yielding at least 16 bytes
        /// </summary>
        public static byte[]? DecodeCustomData1(string customData1)
        {
            try
            {
                var round1 = Convert.FromBase64String(customData1);
                var round2 = Convert.FromBase64String(Encoding.ASCII.GetString(round1));
                return round2.Length >= 16 ? round2[..16] : null;
            }
            catch (FormatException)
            {
                return null;
            }
        }

        public static string Truncate(string text, int max) =>
            text.Length <= max ? text : text[..max] + "…";

        // ---------------------------------------------------------------------

        public async ValueTask DisposeAsync()
        {
            await DeleteSessionAsync();

            try { _wsCts?.Cancel(); } catch (ObjectDisposedException) { }
            if (_ws != null)
            {
                try
                {
                    if (_ws.State == WebSocketState.Open)
                    {
                        using var cts = new CancellationTokenSource(TimeSpan.FromSeconds(2));
                        await _ws.CloseOutputAsync(WebSocketCloseStatus.NormalClosure, "bye", cts.Token);
                    }
                }
                catch (Exception ex)
                {
                    _logger.LogDebug(ex, "Failed to close PSN websocket gracefully");
                }
                _ws.Dispose();
            }

            if (_receiveTask != null)
            {
                try { await _receiveTask.WaitAsync(TimeSpan.FromSeconds(2)); }
                catch (Exception) { /* ignore */ }
            }
            _wsCts?.Dispose();
        }
    }
}
