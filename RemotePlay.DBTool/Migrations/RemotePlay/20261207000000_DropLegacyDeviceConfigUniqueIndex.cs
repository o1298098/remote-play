using Microsoft.EntityFrameworkCore.Infrastructure;
using Microsoft.EntityFrameworkCore.Migrations;
using RemotePlay.Models.Context;

#nullable disable

namespace RemotePlay.DBTool.Migrations.RemotePlay
{
    /// <summary>
    /// 早期 init 脚本创建过 (device_id, config_key) 唯一索引，没有包含 user_id，
    /// 导致同一设备被多个用户配置时，第二个用户保存设置会触发 23505。
    /// 当前模型使用 (user_id, device_id, config_key)，旧索引需要删除；全新库上该索引不存在，故使用 IF EXISTS。
    /// </summary>
    [DbContext(typeof(RPContext))]
    [Migration("20261207000000_DropLegacyDeviceConfigUniqueIndex")]
    public partial class DropLegacyDeviceConfigUniqueIndex : Migration
    {
        protected override void Up(MigrationBuilder migrationBuilder)
        {
            migrationBuilder.Sql("DROP INDEX IF EXISTS \"IX_t_device_config_device_id_config_key\";");
        }

        protected override void Down(MigrationBuilder migrationBuilder)
        {
            // 旧索引是缺陷，不恢复。
        }
    }
}
