-- CreateTable: every platform role, built-in or made by an administrator.
-- An account's platformRole names one by its slug.
CREATE TABLE "PlatformRole" (
    "slug" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "permissions" TEXT NOT NULL DEFAULT '',
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "PlatformRole_pkey" PRIMARY KEY ("slug")
);

-- The four built-in roles, as they were before roles became rows. Owner and
-- admin always hold every permission whatever is stored here.
INSERT INTO "PlatformRole" ("slug", "name", "permissions") VALUES
    ('owner', 'Owner', 'servers.create servers.all.view servers.all.manage servers.importDirectory nodes.view nodes.manage proxy.view proxy.manage accounts.view accounts.manage accounts.roles roles.manage system.view ports.outsideRange databases.expose notify.nodeEvents notify.privateWebhooks billing.admin'),
    ('admin', 'Admin', 'servers.create servers.all.view servers.all.manage servers.importDirectory nodes.view nodes.manage proxy.view proxy.manage accounts.view accounts.manage accounts.roles roles.manage system.view ports.outsideRange databases.expose notify.nodeEvents notify.privateWebhooks billing.admin'),
    ('observer', 'Observer', 'servers.all.view nodes.view accounts.view system.view notify.nodeEvents'),
    ('user', 'User', 'servers.create');
