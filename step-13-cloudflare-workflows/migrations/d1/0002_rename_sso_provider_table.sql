-- Custom SQL migration file, put your code below! --

-- Rename sso_provider to ssoProvider to match Better Auth's expected model name
-- SQLite doesn't support RENAME TABLE with foreign key constraints directly,
-- so we create a new table, copy data, and drop the old one

-- Disable foreign key checks temporarily
PRAGMA foreign_keys = OFF;

-- Create new table with correct name
CREATE TABLE `ssoProvider` (
    `id` text PRIMARY KEY NOT NULL,
    `issuer` text NOT NULL,
    `oidc_config` text,
    `saml_config` text,
    `user_id` text NOT NULL,
    `provider_id` text NOT NULL,
    `organization_id` text,
    `domain` text NOT NULL,
    `domain_verified` integer DEFAULT false,
    `created_at` integer DEFAULT (unixepoch()) NOT NULL,
    `updated_at` integer DEFAULT (unixepoch()) NOT NULL,
    FOREIGN KEY (`user_id`) REFERENCES `user`(`id`) ON UPDATE no action ON DELETE cascade,
    FOREIGN KEY (`organization_id`) REFERENCES `organization`(`id`) ON UPDATE no action ON DELETE set null
);

-- Copy data from old table
INSERT INTO `ssoProvider` (`id`, `issuer`, `oidc_config`, `saml_config`, `user_id`, `provider_id`, `organization_id`, `domain`, `domain_verified`, `created_at`, `updated_at`)
SELECT `id`, `issuer`, `oidc_config`, `saml_config`, `user_id`, `provider_id`, `organization_id`, `domain`, `domain_verified`, `created_at`, `updated_at` FROM `sso_provider`;

-- Recreate unique index
CREATE UNIQUE INDEX `ssoProvider_provider_id_unique` ON `ssoProvider` (`provider_id`);

-- Drop old table
DROP TABLE `sso_provider`;

-- Re-enable foreign key checks
PRAGMA foreign_keys = ON;