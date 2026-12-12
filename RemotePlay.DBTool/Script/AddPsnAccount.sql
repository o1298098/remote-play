START TRANSACTION;
CREATE TABLE t_psn_account (
    id character varying(50) NOT NULL,
    user_id character varying(50) NOT NULL,
    psn_username character varying(100) NOT NULL,
    access_token text NOT NULL,
    refresh_token text NOT NULL,
    token_expires_at timestamp with time zone NOT NULL,
    created_at timestamp with time zone NOT NULL,
    updated_at timestamp with time zone,
    CONSTRAINT "PK_t_psn_account" PRIMARY KEY (id),
    CONSTRAINT "FK_t_psn_account_t_user_user_id" FOREIGN KEY (user_id) REFERENCES t_user (id) ON DELETE CASCADE
);

CREATE UNIQUE INDEX "IX_t_psn_account_user_id_psn_username" ON t_psn_account (user_id, psn_username);

INSERT INTO "__EFMigrationsHistory" ("MigrationId", "ProductVersion")
VALUES ('20261211135051_AddPsnAccount', '10.0.14');

COMMIT;

