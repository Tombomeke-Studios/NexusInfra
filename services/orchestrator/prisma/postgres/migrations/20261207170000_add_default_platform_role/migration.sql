-- CreateTable: which platform role every new account gets. One row, id 1;
-- the foreign key refuses deleting the role that is the default.
CREATE TABLE "PlatformRoleDefault" (
    "id" INTEGER NOT NULL,
    "slug" TEXT NOT NULL,

    CONSTRAINT "PlatformRoleDefault_pkey" PRIMARY KEY ("id")
);

-- AddForeignKey
ALTER TABLE "PlatformRoleDefault" ADD CONSTRAINT "PlatformRoleDefault_slug_fkey" FOREIGN KEY ("slug") REFERENCES "PlatformRole"("slug") ON DELETE RESTRICT ON UPDATE CASCADE;

-- New accounts got the user role before the default could be chosen.
INSERT INTO "PlatformRoleDefault" ("id", "slug") VALUES (1, 'user');
