START TRANSACTION;
ALTER TABLE t_user_device ADD psn_username character varying(100);

ALTER TABLE t_playstation_device ADD connection_mode text NOT NULL DEFAULT '';

ALTER TABLE t_playstation_device ADD psn_duid text;

INSERT INTO "__EFMigrationsHistory" ("MigrationId", "ProductVersion")
VALUES ('20261211130730_AddPsnRemoteSupport', '10.0.14');

COMMIT;

