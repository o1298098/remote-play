using System;
using Microsoft.EntityFrameworkCore.Migrations;
using Newtonsoft.Json.Linq;

#nullable disable

namespace RemotePlay.DBTool.Migrations.RemotePlay
{
    /// <inheritdoc />
    public partial class AddStreamingDiagnosticsSample : Migration
    {
        /// <inheritdoc />
        protected override void Up(MigrationBuilder migrationBuilder)
        {
            migrationBuilder.CreateTable(
                name: "t_streaming_diagnostics_sample",
                columns: table => new
                {
                    id = table.Column<string>(type: "character varying(50)", maxLength: 50, nullable: false),
                    session_id = table.Column<string>(type: "character varying(80)", maxLength: 80, nullable: false),
                    source = table.Column<string>(type: "character varying(20)", maxLength: 20, nullable: false),
                    captured_at = table.Column<DateTime>(type: "timestamp with time zone", nullable: false),
                    queue_age_avg_ms = table.Column<double>(type: "double precision", nullable: true),
                    queue_age_max_ms = table.Column<double>(type: "double precision", nullable: true),
                    queue_depth = table.Column<int>(type: "integer", nullable: true),
                    queue_depth_max = table.Column<int>(type: "integer", nullable: true),
                    send_video_max_ms = table.Column<double>(type: "double precision", nullable: true),
                    frames_window = table.Column<int>(type: "integer", nullable: true),
                    bitrate_kbps = table.Column<double>(type: "double precision", nullable: true),
                    dropped_total = table.Column<long>(type: "bigint", nullable: true),
                    waiting_for_idr = table.Column<bool>(type: "boolean", nullable: true),
                    rtp_clock_ms = table.Column<double>(type: "double precision", nullable: true),
                    wall_clock_ms = table.Column<double>(type: "double precision", nullable: true),
                    timeline_drift_ms = table.Column<double>(type: "double precision", nullable: true),
                    jitter_buffer_ms = table.Column<double>(type: "double precision", nullable: true),
                    rtp_jitter_ms = table.Column<double>(type: "double precision", nullable: true),
                    decode_fps = table.Column<double>(type: "double precision", nullable: true),
                    present_fps = table.Column<double>(type: "double precision", nullable: true),
                    jitter_buffer_target_ms = table.Column<double>(type: "double precision", nullable: true),
                    playout_delay_hint_ms = table.Column<double>(type: "double precision", nullable: true),
                    video_waiting = table.Column<bool>(type: "boolean", nullable: true),
                    waiting_event_count = table.Column<double>(type: "double precision", nullable: true),
                    document_hidden = table.Column<bool>(type: "boolean", nullable: true),
                    video_ready_state = table.Column<double>(type: "double precision", nullable: true),
                    video_paused = table.Column<bool>(type: "boolean", nullable: true),
                    packets_lost = table.Column<double>(type: "double precision", nullable: true),
                    frames_dropped = table.Column<double>(type: "double precision", nullable: true),
                    freeze_count = table.Column<double>(type: "double precision", nullable: true),
                    nack_count = table.Column<double>(type: "double precision", nullable: true),
                    frame_width = table.Column<double>(type: "double precision", nullable: true),
                    frame_height = table.Column<double>(type: "double precision", nullable: true),
                    decoder = table.Column<string>(type: "character varying(120)", maxLength: 120, nullable: true),
                    codec = table.Column<string>(type: "character varying(80)", maxLength: 80, nullable: true),
                    connection_state = table.Column<string>(type: "character varying(40)", maxLength: 40, nullable: true),
                    extra = table.Column<JObject>(type: "jsonb", nullable: true)
                },
                constraints: table =>
                {
                    table.PrimaryKey("PK_t_streaming_diagnostics_sample", x => x.id);
                });

            migrationBuilder.CreateIndex(
                name: "IX_t_streaming_diagnostics_sample_captured_at",
                table: "t_streaming_diagnostics_sample",
                column: "captured_at");

            migrationBuilder.CreateIndex(
                name: "IX_t_streaming_diagnostics_sample_session_id_captured_at",
                table: "t_streaming_diagnostics_sample",
                columns: new[] { "session_id", "captured_at" });

            migrationBuilder.CreateIndex(
                name: "IX_t_streaming_diagnostics_sample_source_captured_at",
                table: "t_streaming_diagnostics_sample",
                columns: new[] { "source", "captured_at" });
        }

        /// <inheritdoc />
        protected override void Down(MigrationBuilder migrationBuilder)
        {
            migrationBuilder.DropTable(
                name: "t_streaming_diagnostics_sample");
        }
    }
}
