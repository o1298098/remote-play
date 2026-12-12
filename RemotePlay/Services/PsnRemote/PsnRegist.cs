using System.Buffers.Binary;
using System.Security.Cryptography;
using System.Text;

namespace RemotePlay.Services.PsnRemote
{
    /// <summary>Information returned by the console after a successful PSN registration</summary>
    public sealed class PsnRegistResult
    {
        /// <summary>Registration key (hex), used in the RP-Registkey header of session requests</summary>
        public string RegistKey { get; init; } = string.Empty;

        /// <summary>RP-Key (hex, 16 bytes), used to derive the session encryption keys</summary>
        public string RpKey { get; init; } = string.Empty;

        public string RpKeyType { get; init; } = string.Empty;
        public string HostMac { get; init; } = string.Empty;
        public string Nickname { get; init; } = string.Empty;
    }

    /// <summary>
    /// Symmetric encryption used during registration: AES-128-CFB, with the IV derived from HMAC-SHA256(ambassador || counter).
    /// </summary>
    internal sealed class PsnRegistCrypto
    {
        private static readonly byte[] HmacKey =
        {
            0x46, 0x46, 0x87, 0xb3, 0x49, 0xca, 0x8c, 0xe8, 0x59, 0xc5, 0x27, 0x0f, 0x5d, 0x7a, 0x69, 0xd6
        };

        private readonly byte[] _ambassador;
        private readonly byte[] _bright;

        private PsnRegistCrypto(byte[] ambassador, byte[] bright)
        {
            _ambassador = ambassador;
            _bright = bright;
        }

        /// <summary>
        /// Key derivation for PSN registration: encrypt customData1 with data1/data2, then XOR with one column of the key table.
        /// </summary>
        public static PsnRegistCrypto ForPsnRegist(
            byte[] ambassador, int key0Offset, byte[] customData1, byte[] data1, byte[] data2)
        {
            var customCrypto = new PsnRegistCrypto(data2, data1);
            var encryptedCustomData = customCrypto.Crypt(0, customData1, encrypt: true);

            var bright = new byte[16];
            for (var i = 0; i < 16; i++)
                bright[i] = (byte)(PsnRegistKeys.Keys0[i * 0x20 + key0Offset] ^ encryptedCustomData[i]);
            return new PsnRegistCrypto(ambassador, bright);
        }

        /// <summary>Computes the aeropause (16 bytes) embedded in the request payload from the ambassador</summary>
        public static byte[] ComputeAeropause(byte[] ambassador, int key1Offset)
        {
            var result = new byte[16];
            for (var i = 0; i < 16; i++)
            {
                var k = PsnRegistKeys.Keys1[i * 0x20 + key1Offset];
                result[i] = (byte)((byte)(ambassador[i] - i + 0x2B) ^ k);
            }
            return result;
        }

        public byte[] Encrypt(ulong counter, byte[] data) => Crypt(counter, data, encrypt: true);
        public byte[] Decrypt(ulong counter, byte[] data) => Crypt(counter, data, encrypt: false);

        private byte[] Crypt(ulong counter, byte[] input, bool encrypt)
        {
            var material = new byte[24];
            _ambassador.CopyTo(material, 0);
            BinaryPrimitives.WriteUInt64BigEndian(material.AsSpan(16), counter);
            var iv = HMACSHA256.HashData(HmacKey, material).AsSpan(0, 16).ToArray();

            // CFB128: generate the keystream block by block with AES-ECB; the feedback for the next block is this block's ciphertext
            using var aes = Aes.Create();
            aes.Key = _bright;

            var output = new byte[input.Length];
            var feedback = iv;
            for (var offset = 0; offset < input.Length; offset += 16)
            {
                var keystream = aes.EncryptEcb(feedback, PaddingMode.None);
                var blockLen = Math.Min(16, input.Length - offset);
                for (var i = 0; i < blockLen; i++)
                    output[offset + i] = (byte)(input[offset + i] ^ keystream[i]);

                if (blockLen == 16)
                {
                    feedback = encrypt
                        ? output.AsSpan(offset, 16).ToArray()
                        : input.AsSpan(offset, 16).ToArray();
                }
            }
            return output;
        }
    }

    /// <summary>
    /// Performs a "PSN registration" with the console over the established control channel to obtain the registration key needed for this connection.
    /// </summary>
    internal static class PsnRegist
    {
        private const string ClientType = "dabfa2ec873de5839bee8d3f4c0239c4282c07c25c6077a2931afcf0adc0d34f";
        private const string RequestPath = "/sie/ps5/rp/sess/rgst";
        private const int InnerHeaderOffset = 0x1e0;

        public static async Task<PsnRegistResult> RunAsync(
            PsnRudp rudp,
            long accountId,
            string clientLocalIp,
            byte[] customData1,
            byte[] data1,
            byte[] data2,
            CancellationToken ct)
        {
            var ambassador = RandomNumberGenerator.GetBytes(16);

            // Payload: the first 0x1e0 bytes are padding that carries two aeropause segments; the encrypted account info follows
            var payloadHead = new byte[InnerHeaderOffset];
            Array.Fill(payloadHead, (byte)'A');

            var key0Offset = payloadHead[0x18D] & 0x1F;
            var key1Offset = payloadHead[0] >> 3;
            var crypto = PsnRegistCrypto.ForPsnRegist(ambassador, key0Offset, customData1, data1, data2);

            var aeropause = PsnRegistCrypto.ComputeAeropause(ambassador, key1Offset);
            Array.Copy(aeropause, 8, payloadHead, 0xc7, 8);
            Array.Copy(aeropause, 0, payloadHead, 0x191, 8);

            var accountIdBytes = new byte[8];
            BinaryPrimitives.WriteInt64LittleEndian(accountIdBytes, accountId);
            var inner = Encoding.ASCII.GetBytes(
                $"Client-Type: {ClientType}\r\nNp-AccountId: {Convert.ToBase64String(accountIdBytes)}\r\n");
            var encryptedInner = crypto.Encrypt(0, inner);

            var payload = new byte[InnerHeaderOffset + encryptedInner.Length];
            payloadHead.CopyTo(payload, 0);
            encryptedInner.CopyTo(payload, InnerHeaderOffset);

            var head = $"POST {RequestPath} HTTP/1.1\r\n HTTP/1.1\r\n"
                       + $"HOST: {clientLocalIp}\r\n"
                       + "User-Agent: remoteplay Windows\r\n"
                       + "Connection: close\r\n"
                       + $"Content-Length: {payload.Length}\r\n"
                       + "RP-Version: 1.0\r\n\r\n";
            var headBytes = Encoding.ASCII.GetBytes(head);

            var request = new byte[headBytes.Length + payload.Length];
            headBytes.CopyTo(request, 0);
            payload.CopyTo(request, headBytes.Length);

            // A new handshake is required before every HTTP exchange
            var remoteCounter = await rudp.HandshakeAsync(ct);
            var (header, body, responseCounter) = await rudp.SendHttpRequestAsync(remoteCounter, request, ct);
            await rudp.FinishAsync(responseCounter, ct);

            var lines = header.Split("\r\n", StringSplitOptions.RemoveEmptyEntries);
            var statusLine = lines.Length > 0 ? lines[0] : string.Empty;
            if (!statusLine.Contains(" 200", StringComparison.Ordinal))
            {
                var reason = lines
                    .FirstOrDefault(l => l.StartsWith("RP-Application-Reason", StringComparison.OrdinalIgnoreCase));
                throw new PsnRemoteException($"Console rejected the registration request: {statusLine}" + (reason != null ? $"; {reason}" : ""));
            }

            var contentLength = lines
                .Where(l => l.StartsWith("Content-Length:", StringComparison.OrdinalIgnoreCase))
                .Select(l => int.TryParse(l["Content-Length:".Length..].Trim(), out var n) ? n : 0)
                .FirstOrDefault();
            if (contentLength <= 0 || body.Length < contentLength)
                throw new PsnRemoteException($"Registration response is incomplete (Content-Length={contentLength}, actual {body.Length} bytes)");

            var decrypted = crypto.Decrypt(0, body.AsSpan(0, contentLength).ToArray());
            return ParseResponse(Encoding.ASCII.GetString(decrypted));
        }

        private static PsnRegistResult ParseResponse(string text)
        {
            var values = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
            foreach (var line in text.Split(new[] { "\r\n", "\n" }, StringSplitOptions.RemoveEmptyEntries))
            {
                var index = line.IndexOf(':');
                if (index <= 0) continue;
                values[line[..index].Trim()] = line[(index + 1)..].Trim();
            }

            if (!values.TryGetValue("PS5-RegistKey", out var registKey) || registKey.Length == 0)
                throw new PsnRemoteException("Registration response is missing PS5-RegistKey");
            if (!values.TryGetValue("RP-Key", out var rpKey) || rpKey.Length != 32)
                throw new PsnRemoteException("Registration response is missing a valid RP-Key");

            return new PsnRegistResult
            {
                RegistKey = registKey,
                RpKey = rpKey,
                RpKeyType = values.GetValueOrDefault("RP-KeyType", string.Empty),
                HostMac = values.GetValueOrDefault("PS5-Mac", string.Empty),
                Nickname = values.GetValueOrDefault("PS5-Nickname", string.Empty)
            };
        }
    }
}
