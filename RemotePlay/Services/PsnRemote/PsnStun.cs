using System.Buffers.Binary;
using System.Net;
using System.Net.Sockets;
using System.Security.Cryptography;

namespace RemotePlay.Services.PsnRemote
{
    /// <summary>
    /// Minimal STUN client: sends only Binding requests, using an already-bound UDP socket to retrieve the public mapped address.
    /// Must use the same socket that will later be used for hole punching, so the result is the NAT mapping for that local port.
    /// </summary>
    internal static class PsnStun
    {
        private const uint MagicCookie = 0x2112A442;

        private static readonly (string Host, int Port)[] Servers =
        {
            ("stun.l.google.com", 19302),
            ("stun.cloudflare.com", 3478),
            ("stun1.l.google.com", 19302),
            ("stun.nextcloud.com", 3478),
        };

        public static async Task<IPEndPoint?> TryGetMappedAddressAsync(Socket socket, ILogger logger, CancellationToken ct)
        {
            foreach (var (host, port) in Servers)
            {
                ct.ThrowIfCancellationRequested();
                try
                {
                    var addresses = await Dns.GetHostAddressesAsync(host, AddressFamily.InterNetwork, ct);
                    if (addresses.Length == 0) continue;

                    var result = await QueryAsync(socket, new IPEndPoint(addresses[0], port), ct);
                    if (result != null)
                    {
                        logger.LogInformation("STUN {Host}: mapped address {Endpoint}", host, result);
                        return result;
                    }
                    logger.LogDebug("STUN {Host} returned no usable answer", host);
                }
                catch (Exception ex) when (ex is SocketException or OperationCanceledException && !ct.IsCancellationRequested)
                {
                    logger.LogDebug(ex, "STUN query to {Host} failed", host);
                }
            }
            return null;
        }

        private static async Task<IPEndPoint?> QueryAsync(Socket socket, IPEndPoint server, CancellationToken ct)
        {
            var txId = RandomNumberGenerator.GetBytes(12);
            var request = new byte[20];
            BinaryPrimitives.WriteUInt16BigEndian(request.AsSpan(0), 0x0001); // Binding Request
            BinaryPrimitives.WriteUInt16BigEndian(request.AsSpan(2), 0);       // no attributes
            BinaryPrimitives.WriteUInt32BigEndian(request.AsSpan(4), MagicCookie);
            txId.CopyTo(request.AsSpan(8));

            using var timeoutCts = CancellationTokenSource.CreateLinkedTokenSource(ct);
            timeoutCts.CancelAfter(TimeSpan.FromSeconds(1.5));

            await socket.SendToAsync(request, SocketFlags.None, server, timeoutCts.Token);

            var buffer = new byte[1024];
            EndPoint any = new IPEndPoint(IPAddress.Any, 0);
            try
            {
                while (true)
                {
                    var received = await socket.ReceiveFromAsync(buffer, SocketFlags.None, any, timeoutCts.Token);
                    var response = buffer.AsSpan(0, received.ReceivedBytes);
                    var parsed = ParseResponse(response, txId);
                    if (parsed != null) return parsed;
                }
            }
            catch (OperationCanceledException) when (!ct.IsCancellationRequested)
            {
                return null;
            }
        }

        private static IPEndPoint? ParseResponse(ReadOnlySpan<byte> data, byte[] txId)
        {
            if (data.Length < 20) return null;
            if (BinaryPrimitives.ReadUInt16BigEndian(data) != 0x0101) return null; // Binding Success Response
            if (BinaryPrimitives.ReadUInt32BigEndian(data[4..]) != MagicCookie) return null;
            if (!data.Slice(8, 12).SequenceEqual(txId)) return null;

            var length = BinaryPrimitives.ReadUInt16BigEndian(data[2..]);
            var end = Math.Min(data.Length, 20 + length);
            var pos = 20;
            IPEndPoint? mapped = null;
            while (pos + 4 <= end)
            {
                var type = BinaryPrimitives.ReadUInt16BigEndian(data[pos..]);
                var len = BinaryPrimitives.ReadUInt16BigEndian(data[(pos + 2)..]);
                var value = pos + 4;
                if (value + len > end) break;

                if ((type == 0x0020 || type == 0x0001) && len >= 8 && data[value + 1] == 0x01) // IPv4
                {
                    var port = BinaryPrimitives.ReadUInt16BigEndian(data[(value + 2)..]);
                    var addr = data.Slice(value + 4, 4).ToArray();
                    if (type == 0x0020)
                    {
                        port ^= (ushort)(MagicCookie >> 16);
                        Span<byte> cookie = stackalloc byte[4];
                        BinaryPrimitives.WriteUInt32BigEndian(cookie, MagicCookie);
                        for (var i = 0; i < 4; i++) addr[i] ^= cookie[i];
                        return new IPEndPoint(new IPAddress(addr), port); // prefer the XOR version
                    }
                    mapped = new IPEndPoint(new IPAddress(addr), port);
                }

                pos = value + ((len + 3) & ~3); // attributes are 4-byte aligned
            }
            return mapped;
        }
    }
}
