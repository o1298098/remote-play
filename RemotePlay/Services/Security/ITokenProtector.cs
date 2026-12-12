namespace RemotePlay.Services.Security
{
    /// <summary>
    /// Encrypts secrets (such as PSN tokens) before they are stored in the database.
    /// </summary>
    public interface ITokenProtector
    {
        string Protect(string plainText);

        /// <summary>Returns null if the value cannot be decrypted (wrong key or corrupted data)</summary>
        string? Unprotect(string protectedText);
    }
}
