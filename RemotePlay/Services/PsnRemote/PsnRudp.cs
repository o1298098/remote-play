using System.Buffers.Binary;
using System.Net.Sockets;
using System.Security.Cryptography;

namespace RemotePlay.Services.PsnRemote
{
    internal enum PsnRudpType : ushort
    {
        InitRequest = 0x8030,
        InitResponse = 0xD000,
        CookieRequest = 0x9030,
        CookieResponse = 0xA030,
        SessionMessage = 0x2030,
        StreamConnectionSwitchAck = 0x242E,
        Ack = 0x2430,
        CtrlMessage = 0x0230,
        Finish = 0xC000,
    }

    /// <summary>
    /// A single RUDP message. One UDP datagram may carry several (the next one hangs off SubMessage).
    /// </summary>
    internal sealed class PsnRudpMessage
    {
        /// <summary>High byte of the type field, used to identify the message kind</summary>
        public byte Subtype { get; set; }
        public ushort Type { get; set; }
        public byte[] Data { get; set; } = Array.Empty<byte>();

        /// <summary>The first 2 bytes of the data are the peer's counter; reply with it +1 as the ACK</summary>
        public ushort RemoteCounter { get; set; }
        public PsnRudpMessage? SubMessage { get; set; }
    }

    /// <summary>
    /// Reliable UDP protocol the console uses in place of TCP for internet connections.
    /// This implements the handshake (INIT/COOKIE) and the parts needed for request/response style HTTP exchanges.
    /// </summary>
    internal sealed class PsnRudp
    {
        private const uint Constant = 0x244F244F;
        private const int ReceiveTimeoutMs = 1000;

        private readonly Socket _socket;
        private readonly ILogger _logger;
        private ushort _counter;
        private readonly uint _header;
        private readonly object _counterLock = new();

        public PsnRudp(Socket connectedSocket, ILogger logger)
        {
            _socket = connectedSocket;
            _logger = logger;
            _counter = (ushort)(RandomNumberGenerator.GetInt32(int.MaxValue) % 0x5E00 + 0x1FF);
            _header = (uint)RandomNumberGenerator.GetInt32(int.MaxValue) + 0x8000u;
        }

        private ushort NextCounter()
        {
            lock (_counterLock)
            {
                var value = _counter;
                _counter = value == ushort.MaxValue ? (ushort)0 : (ushort)(value + 1);
                return value;
            }
        }

        private ushort CurrentCounter()
        {
            lock (_counterLock) return _counter;
        }

        // ------------------------------------------------------------------
        // Serialization
        // ------------------------------------------------------------------

        private static byte[] Serialize(ushort type, byte[] data, byte[]? subSerialized = null)
        {
            var size = (ushort)((0xC << 12) | (8 + data.Length));
            var buffer = new byte[8 + data.Length + (subSerialized?.Length ?? 0)];
            BinaryPrimitives.WriteUInt16BigEndian(buffer.AsSpan(0), size);
            BinaryPrimitives.WriteUInt32BigEndian(buffer.AsSpan(2), Constant);
            BinaryPrimitives.WriteUInt16BigEndian(buffer.AsSpan(6), type);
            data.CopyTo(buffer, 8);
            subSerialized?.CopyTo(buffer, 8 + data.Length);
            return buffer;
        }

        /// <summary>Data part of an INIT / COOKIE request: counter + fixed bytes + random header + fixed bytes [+ cookie from the peer's INIT response]</summary>
        private byte[] BuildHandshakeData(ushort counter, ReadOnlySpan<byte> cookie)
        {
            var data = new byte[14 + cookie.Length];
            BinaryPrimitives.WriteUInt16BigEndian(data.AsSpan(0), counter);
            new byte[] { 0x0B, 0x01, 0x01, 0x00, 0x01, 0x00 }.CopyTo(data, 2);
            BinaryPrimitives.WriteUInt32BigEndian(data.AsSpan(8), _header);
            data[12] = 0x05;
            data[13] = 0x82;
            cookie.CopyTo(data.AsSpan(14));
            return data;
        }

        private byte[] BuildInit() =>
            Serialize((ushort)PsnRudpType.InitRequest, BuildHandshakeData(NextCounter(), ReadOnlySpan<byte>.Empty));

        private byte[] BuildCookie(byte[] initResponse) =>
            Serialize((ushort)PsnRudpType.CookieRequest, BuildHandshakeData(NextCounter(), initResponse));

        /// <summary>Session message: the outer layer carries two counters, the inner layer is the control message carrying the payload</summary>
        private byte[] BuildSessionMessage(ushort remoteCounter, byte[] payload)
        {
            var localCounter = NextCounter();

            var subData = new byte[2 + payload.Length];
            BinaryPrimitives.WriteUInt16BigEndian(subData.AsSpan(0), localCounter);
            payload.CopyTo(subData, 2);
            var sub = Serialize((ushort)PsnRudpType.CtrlMessage, subData);

            var data = new byte[4];
            BinaryPrimitives.WriteUInt16BigEndian(data.AsSpan(0), localCounter);
            BinaryPrimitives.WriteUInt16BigEndian(data.AsSpan(2), remoteCounter);
            return Serialize((ushort)PsnRudpType.SessionMessage, data, sub);
        }

        private byte[] BuildAck(ushort remoteCounter)
        {
            var data = new byte[6];
            BinaryPrimitives.WriteUInt16BigEndian(data.AsSpan(0), CurrentCounter());
            BinaryPrimitives.WriteUInt16BigEndian(data.AsSpan(2), remoteCounter);
            data[4] = 0x00;
            data[5] = 0x92;
            return Serialize((ushort)PsnRudpType.Ack, data);
        }

        // ------------------------------------------------------------------
        // Parsing
        // ------------------------------------------------------------------

        internal static PsnRudpMessage? Parse(ReadOnlySpan<byte> raw)
        {
            if (raw.Length < 8) return null;

            var message = new PsnRudpMessage
            {
                Type = BinaryPrimitives.ReadUInt16BigEndian(raw[6..]),
                Subtype = raw[6]
            };

            // the high 4 bits of the length field are 0xC and are not part of the length
            var length = BinaryPrimitives.ReadUInt16BigEndian(raw) & 0x0FFF;
            var remaining = raw.Length - 8;
            var dataSize = 0;
            if (length > 8)
            {
                dataSize = Math.Min(length - 8, remaining);
                message.Data = raw.Slice(8, dataSize).ToArray();
                if (dataSize >= 2)
                    message.RemoteCounter = (ushort)(BinaryPrimitives.ReadUInt16BigEndian(message.Data) + 1);
            }

            remaining -= dataSize;
            if (remaining >= 8)
                message.SubMessage = Parse(raw[(8 + dataSize)..]);
            return message;
        }

        // ------------------------------------------------------------------
        // Send/receive
        // ------------------------------------------------------------------

        private async Task SendRawAsync(byte[] buffer, CancellationToken ct)
        {
            await _socket.SendAsync(buffer, SocketFlags.None, ct);
        }

        private async Task<PsnRudpMessage?> ReceiveAsync(CancellationToken ct)
        {
            using var timeoutCts = CancellationTokenSource.CreateLinkedTokenSource(ct);
            timeoutCts.CancelAfter(ReceiveTimeoutMs);

            var buffer = new byte[1500];
            try
            {
                var received = await _socket.ReceiveAsync(buffer, SocketFlags.None, timeoutCts.Token);
                if (received <= 8) return null;
                return Parse(buffer.AsSpan(0, received));
            }
            catch (OperationCanceledException) when (!ct.IsCancellationRequested)
            {
                return null;
            }
        }

        private static bool Matches(PsnRudpMessage message, PsnRudpType expected) => expected switch
        {
            PsnRudpType.InitResponse => message.Subtype == 0xD0,
            PsnRudpType.CookieResponse => message.Subtype == 0xA0,
            PsnRudpType.CtrlMessage => (message.Subtype & 0x0F) == 0x2 || (message.Subtype & 0x0F) == 0x6,
            PsnRudpType.Finish => message.Subtype == 0xC0,
            _ => false
        };

        /// <summary>
        /// Sends a message and waits for a reply of the given type. Retries at most <paramref name="tries"/> times.
        /// The reply may be merged into the latter part of the same datagram, so sub-messages are checked layer by layer.
        /// </summary>
        private async Task<PsnRudpMessage> SendReceiveAsync(
            Func<byte[]> buildRequest, PsnRudpType expected, int minDataSize, int tries, CancellationToken ct)
        {
            for (var attempt = 0; attempt < tries; attempt++)
            {
                await SendRawAsync(buildRequest(), ct);

                var message = await ReceiveAsync(ct);
                if (message == null) continue;

                // walk inward layer by layer to find the one with the matching type
                PsnRudpMessage? found = message;
                while (found != null && !Matches(found, expected))
                    found = found.SubMessage;

                if (found == null)
                {
                    _logger.LogDebug("RUDP: unexpected message type 0x{Type:X4} while waiting for {Expected}", message.Type, expected);
                    continue;
                }
                if (found.Data.Length < minDataSize)
                {
                    _logger.LogDebug("RUDP: {Expected} message too short ({Size} bytes)", expected, found.Data.Length);
                    continue;
                }
                return found;
            }
            throw new PsnRemoteException($"RUDP communication failed: no {expected} reply after {tries} tries");
        }

        // ------------------------------------------------------------------
        // High-level public operations
        // ------------------------------------------------------------------

        /// <summary>
        /// Handshake: INIT → COOKIE. Returns the peer counter at handshake completion (needed by later session messages).
        /// </summary>
        public async Task<ushort> HandshakeAsync(CancellationToken ct)
        {
            var init = await SendReceiveAsync(BuildInit, PsnRudpType.InitResponse, 8, 3, ct);
            var cookie = init.Data[8..];
            var cookieResponse = await SendReceiveAsync(() => BuildCookie(cookie), PsnRudpType.CookieResponse, 2, 3, ct);
            return cookieResponse.RemoteCounter;
        }

        /// <summary>
        /// Sends an HTTP request over RUDP and reads the response headers.
        /// </summary>
        /// <returns>The response header text, the response body (may be empty), and the peer counter used to acknowledge this reply</returns>
        public async Task<(string Header, byte[] Body, ushort RemoteCounter)> SendHttpRequestAsync(
            ushort remoteCounter, byte[] request, CancellationToken ct)
        {
            var response = await SendReceiveAsync(
                () => BuildSessionMessage(remoteCounter, request), PsnRudpType.CtrlMessage, 2, 3, ct);

            if (response.Data.Length <= 2)
                throw new PsnRemoteException("RUDP received an empty HTTP response (the console closed the connection)");

            var content = response.Data.AsSpan(2);
            var headerEnd = content.IndexOf("\r\n\r\n"u8);
            if (headerEnd < 0)
                throw new PsnRemoteException("The HTTP response received over RUDP does not contain complete headers");

            var header = System.Text.Encoding.ASCII.GetString(content[..headerEnd]);
            var body = content[(headerEnd + 4)..].ToArray();
            return (header, body, response.RemoteCounter);
        }

        // ------------------------------------------------------------------
        // Post-handshake "control message stream": continuous send/receive with retransmission
        // ------------------------------------------------------------------

        private sealed class PendingSend
        {
            public required ushort CounterAck { get; init; }
            public required byte[] Packet { get; init; }
            public long LastSentMs { get; set; }
            public int Tries { get; set; }
        }

        private const int ResendIntervalMs = 400;
        private const int MaxResendTries = 15;
        private readonly List<PendingSend> _pendingSends = new();

        /// <summary>Underlying socket (the receive loop reads from it directly)</summary>
        public Socket Socket => _socket;

        /// <summary>Acknowledges receipt of the peer's message</summary>
        public Task SendAckAsync(ushort remoteCounter, CancellationToken ct) =>
            SendRawAsync(BuildAck(remoteCounter), ct);

        /// <summary>Sends a control message (8-byte header + payload); it is resent periodically until acknowledged</summary>
        public async Task SendCtrlMessageAsync(byte[] ctrlMessage, CancellationToken ct)
        {
            var counter = NextCounter();
            var counterAck = CurrentCounter();
            var data = new byte[2 + ctrlMessage.Length];
            BinaryPrimitives.WriteUInt16BigEndian(data.AsSpan(0), counter);
            ctrlMessage.CopyTo(data, 2);
            await SendReliableAsync(Serialize((ushort)PsnRudpType.CtrlMessage, data), counterAck, ct);
        }

        /// <summary>Tells the console to switch from the control connection to the streaming connection (data channel)</summary>
        public async Task SendSwitchToStreamConnectionAsync(CancellationToken ct)
        {
            var counter = NextCounter();
            var counterAck = CurrentCounter();
            var data = new byte[26];
            BinaryPrimitives.WriteUInt16BigEndian(data.AsSpan(0), counter);
            new byte[] { 0x00, 0x00, 0x00, 0x10, 0x00, 0x0D, 0x00, 0x00 }.CopyTo(data, 2);
            RandomNumberGenerator.GetBytes(16).CopyTo(data, 10);
            await SendReliableAsync(Serialize((ushort)PsnRudpType.CtrlMessage, data), counterAck, ct);
        }

        private async Task SendReliableAsync(byte[] packet, ushort counterAck, CancellationToken ct)
        {
            await SendRawAsync(packet, ct);
            lock (_pendingSends)
            {
                _pendingSends.Add(new PendingSend
                {
                    CounterAck = counterAck,
                    Packet = packet,
                    LastSentMs = Environment.TickCount64
                });
            }
        }

        /// <summary>The peer has acknowledged all messages we sent with a counter not exceeding <paramref name="ackCounter"/></summary>
        public void AcknowledgeUpTo(ushort ackCounter)
        {
            lock (_pendingSends)
                _pendingSends.RemoveAll(p => (short)(ackCounter - p.CounterAck) >= 0);
        }

        /// <summary>Resends messages that timed out without acknowledgement; returns false if a message has run out of retries and the connection is unusable</summary>
        public async Task<bool> ResendPendingAsync(CancellationToken ct)
        {
            List<PendingSend> due;
            var now = Environment.TickCount64;
            lock (_pendingSends)
                due = _pendingSends.Where(p => now - p.LastSentMs >= ResendIntervalMs).ToList();

            foreach (var pending in due)
            {
                if (pending.Tries >= MaxResendTries)
                    return false;
                pending.Tries++;
                pending.LastSentMs = now;
                try { await SendRawAsync(pending.Packet, ct); }
                catch (SocketException) { /* try again next round */ }
            }
            return true;
        }

        /// <summary>Blocks to receive one datagram and parse it; throws OperationCanceledException when <paramref name="ct"/> is cancelled</summary>
        public async Task<PsnRudpMessage?> ReceiveBlockingAsync(CancellationToken ct)
        {
            var buffer = new byte[2048];
            var received = await _socket.ReceiveAsync(buffer, SocketFlags.None, ct);
            if (received <= 8) return null;
            return Parse(buffer.AsSpan(0, received));
        }

        /// <summary>
        /// Acknowledges the peer's reply and waits for its FINISH. Failure is not fatal.
        /// </summary>
        public async Task<bool> FinishAsync(ushort remoteCounter, CancellationToken ct)
        {
            try
            {
                await SendReceiveAsync(() => BuildAck(remoteCounter), PsnRudpType.Finish, 0, 3, ct);
                return true;
            }
            catch (PsnRemoteException)
            {
                return false;
            }
        }
    }
}
