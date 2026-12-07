START TRANSACTION;
DROP INDEX IF EXISTS "IX_t_device_config_device_id_config_key";

INSERT INTO "__EFMigrationsHistory" ("MigrationId", "ProductVersion")
VALUES ('20261207000000_DropLegacyDeviceConfigUniqueIndex', '10.0.14');

COMMIT;
