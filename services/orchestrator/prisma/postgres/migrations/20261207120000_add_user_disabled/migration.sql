-- AlterTable: an account an administrator has locked out (sign-in, API tokens, SFTP).
ALTER TABLE "User" ADD COLUMN "disabledAt" TIMESTAMP(3);
