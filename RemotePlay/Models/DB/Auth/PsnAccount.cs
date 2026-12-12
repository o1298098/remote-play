using System.ComponentModel.DataAnnotations;
using System.ComponentModel.DataAnnotations.Schema;

namespace RemotePlay.Models.DB.Auth
{
    /// <summary>
    /// A PSN account linked to a system user, holding the OAuth tokens used for PSN remote connections.
    /// Tokens are stored encrypted.
    /// </summary>
    public class PsnAccount
    {
        [Key]
        [Column("id")]
        [MaxLength(50)]
        public required string Id { get; set; }

        [Column("user_id")]
        [Required]
        [MaxLength(50)]
        public required string UserId { get; set; }

        /// <summary>PSN online ID</summary>
        [Column("psn_username")]
        [Required]
        [MaxLength(100)]
        public required string PsnUsername { get; set; }

        /// <summary>Encrypted access_token</summary>
        [Column("access_token")]
        [Required]
        public required string AccessToken { get; set; }

        /// <summary>Encrypted refresh_token</summary>
        [Column("refresh_token")]
        [Required]
        public required string RefreshToken { get; set; }

        /// <summary>access_token expiry time (UTC)</summary>
        [Column("token_expires_at")]
        public DateTime TokenExpiresAt { get; set; }

        [Column("created_at")]
        [Required]
        public DateTime CreatedAt { get; set; } = DateTime.UtcNow;

        [Column("updated_at")]
        public DateTime? UpdatedAt { get; set; }

        [ForeignKey("UserId")]
        public virtual Models.DB.User? User { get; set; }
    }
}
