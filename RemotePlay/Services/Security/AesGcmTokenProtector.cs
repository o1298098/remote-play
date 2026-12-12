using System.Security.Cryptography;
using System.Text;

namespace RemotePlay.Services.Security
{
    /// <summary>
    /// AES-256-GCM implementation. The key is derived from configuration, so it works the same on any host
    /// (containers, multiple instances) as long as every instance is configured with the same secret.
    /// Configure <c>Security:TokenEncryptionKey</c>; when it is empty, <c>JWT:Secret</c> is used.
    /// </summary>
    public sealed class AesGcmTokenProtector : ITokenProtector
    {
        private const string Prefix = "v1:";
        private const int NonceSize = 12;
        private const int TagSize = 16;

        private readonly byte[] _key;
        private readonly ILogger<AesGcmTokenProtector> _logger;

        public AesGcmTokenProtector(IConfiguration configuration, ILogger<AesGcmTokenProtector> logger)
        {
            _logger = logger;

            var secret = configuration["Security:TokenEncryptionKey"];
            if (string.IsNullOrWhiteSpace(secret))
                secret = configuration["JWT:Secret"];
            if (string.IsNullOrWhiteSpace(secret))
                throw new InvalidOperationException(
                    "Neither Security:TokenEncryptionKey nor JWT:Secret is configured, cannot protect stored tokens");

            _key = SHA256.HashData(Encoding.UTF8.GetBytes(secret));
        }

        public string Protect(string plainText)
        {
            var plain = Encoding.UTF8.GetBytes(plainText);
            var nonce = RandomNumberGenerator.GetBytes(NonceSize);
            var cipher = new byte[plain.Length];
            var tag = new byte[TagSize];

            using var aes = new AesGcm(_key, TagSize);
            aes.Encrypt(nonce, plain, cipher, tag);

            var payload = new byte[NonceSize + TagSize + cipher.Length];
            nonce.CopyTo(payload, 0);
            tag.CopyTo(payload, NonceSize);
            cipher.CopyTo(payload, NonceSize + TagSize);
            return Prefix + Convert.ToBase64String(payload);
        }

        public string? Unprotect(string protectedText)
        {
            if (string.IsNullOrEmpty(protectedText) || !protectedText.StartsWith(Prefix, StringComparison.Ordinal))
                return null;

            try
            {
                var payload = Convert.FromBase64String(protectedText[Prefix.Length..]);
                if (payload.Length < NonceSize + TagSize)
                    return null;

                var nonce = payload.AsSpan(0, NonceSize);
                var tag = payload.AsSpan(NonceSize, TagSize);
                var cipher = payload.AsSpan(NonceSize + TagSize);
                var plain = new byte[cipher.Length];

                using var aes = new AesGcm(_key, TagSize);
                aes.Decrypt(nonce, cipher, tag, plain);
                return Encoding.UTF8.GetString(plain);
            }
            catch (Exception ex) when (ex is CryptographicException or FormatException)
            {
                _logger.LogWarning("Failed to decrypt a stored token (encryption key changed or data corrupted)");
                return null;
            }
        }
    }
}
