using Microsoft.EntityFrameworkCore.Migrations;

#nullable disable

namespace RemotePlay.DBTool.Migrations.RemotePlay
{
    /// <inheritdoc />
    public partial class AddPsnRemoteSupport : Migration
    {
        /// <inheritdoc />
        protected override void Up(MigrationBuilder migrationBuilder)
        {
            migrationBuilder.AddColumn<string>(
                name: "psn_username",
                table: "t_user_device",
                type: "character varying(100)",
                maxLength: 100,
                nullable: true);

            migrationBuilder.AddColumn<string>(
                name: "connection_mode",
                table: "t_playstation_device",
                type: "text",
                nullable: false,
                defaultValue: "");

            migrationBuilder.AddColumn<string>(
                name: "psn_duid",
                table: "t_playstation_device",
                type: "text",
                nullable: true);
        }

        /// <inheritdoc />
        protected override void Down(MigrationBuilder migrationBuilder)
        {
            migrationBuilder.DropColumn(
                name: "psn_username",
                table: "t_user_device");

            migrationBuilder.DropColumn(
                name: "connection_mode",
                table: "t_playstation_device");

            migrationBuilder.DropColumn(
                name: "psn_duid",
                table: "t_playstation_device");
        }
    }
}
