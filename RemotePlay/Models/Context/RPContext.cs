using Microsoft.EntityFrameworkCore;

namespace RemotePlay.Models.Context
{
    public partial class RPContext : DbContext
    {
        public RPContext(DbContextOptions<RPContext> options)
            : base(options)
        {
        }
        protected override void OnConfiguring(DbContextOptionsBuilder optionsBuilder)
        {
        }

        public virtual DbSet<Models.DB.PlayStation.Device> PSDevices { get; set; } = null!;
        public virtual DbSet<Models.DB.PlayStation.DeviceConfig> DeviceConfigs { get; set; } = null!;
        public virtual DbSet<Models.DB.User> Users { get; set; } = null!;
        public virtual DbSet<Models.DB.Auth.UserDevice> UserDevices { get; set; } = null!;
        public virtual DbSet<Models.DB.Auth.PsnAccount> PsnAccounts { get; set; } = null!;
        public virtual DbSet<Models.DB.Base.Settings> Settings { get; set; } = null!;
        public virtual DbSet<Models.DB.Base.Log> Logs { get; set; } = null!;
        public virtual DbSet<Models.DB.Base.Enum> Enums { get; set; } = null!;
        public virtual DbSet<Models.DB.Streaming.StreamingDiagnosticsSample> StreamingDiagnosticsSamples { get; set; } = null!;
        
        protected override void OnModelCreating(ModelBuilder modelBuilder)
        {
            #region playstation
            modelBuilder.Entity<Models.DB.PlayStation.Device>(entity =>
            {
                entity.ToTable("t_playstation_device");
            });

            modelBuilder.Entity<Models.DB.PlayStation.DeviceConfig>(entity =>
            {
                entity.ToTable("t_device_config");
                entity.HasIndex(e => new { e.UserId, e.DeviceId, e.ConfigKey }).IsUnique();
                entity.HasOne(d => d.Device)
                    .WithMany()
                    .HasForeignKey(d => d.DeviceId)
                    .OnDelete(DeleteBehavior.Cascade);
            });
            #endregion

            #region user
            modelBuilder.Entity<Models.DB.User>(entity =>
            {
                entity.ToTable("t_user");
                entity.HasIndex(e => e.Username).IsUnique();
                entity.HasIndex(e => e.Email).IsUnique();
            });

            modelBuilder.Entity<Models.DB.Auth.UserDevice>(entity =>
            {
                entity.ToTable("t_user_device");
                entity.HasIndex(e => new { e.UserId, e.DeviceId }).IsUnique();
                entity.HasOne(d => d.User)
                    .WithMany()
                    .HasForeignKey(d => d.UserId)
                    .OnDelete(DeleteBehavior.Cascade);
                entity.HasOne(d => d.Device)
                    .WithMany()
                    .HasForeignKey(d => d.DeviceId)
                    .HasConstraintName("foreign_k_userdevice_k")
                    .OnDelete(DeleteBehavior.Cascade);
            });

            modelBuilder.Entity<Models.DB.Auth.PsnAccount>(entity =>
            {
                entity.ToTable("t_psn_account");
                entity.HasIndex(e => new { e.UserId, e.PsnUsername }).IsUnique();
                entity.HasOne(d => d.User)
                    .WithMany()
                    .HasForeignKey(d => d.UserId)
                    .OnDelete(DeleteBehavior.Cascade);
            });
            #endregion

            #region base
            modelBuilder.Entity<Models.DB.Base.Settings>(entity =>
            {
                entity.ToTable("t_settings");
                entity.HasIndex(e => e.Key).IsUnique();
            });

            modelBuilder.Entity<Models.DB.Base.Log>(entity =>
            {
                entity.ToTable("t_base_log");
                entity.HasIndex(e => e.CreatedAt);
                entity.HasIndex(e => new { e.Level, e.CreatedAt });
                entity.HasIndex(e => e.UserId);
                entity.HasIndex(e => e.DeviceId);
            });

            modelBuilder.Entity<Models.DB.Base.Enum>(entity =>
            {
                entity.ToTable("t_base_enum");
                entity.HasIndex(e => new { e.EnumType, e.EnumKey }).IsUnique();
                entity.HasIndex(e => e.EnumType);
                entity.HasIndex(e => e.SortOrder);
            });
            #endregion

            #region streaming diagnostics
            modelBuilder.Entity<Models.DB.Streaming.StreamingDiagnosticsSample>(entity =>
            {
                entity.ToTable("t_streaming_diagnostics_sample");
                entity.HasIndex(e => new { e.SessionId, e.CapturedAt });
                entity.HasIndex(e => e.CapturedAt);
                entity.HasIndex(e => new { e.Source, e.CapturedAt });
            });
            #endregion

            OnModelCreatingPartial(modelBuilder);
        }

        partial void OnModelCreatingPartial(ModelBuilder modelBuilder);
    }
}
