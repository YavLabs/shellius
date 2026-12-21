-- 2.2.0 Files page: SFTP-only ("files only") access and Files sessions.
--
-- AccessRequest.access_type: SHELL (every existing row, through the default)
-- or FILES_ONLY — certificates for it carry force-command=internal-sftp and
-- no extensions, and the web terminal refuses it.
-- AccessPolicy.files_only: a policy that forces FILES_ONLY on every request
-- it matches. Existing policies keep giving a shell (default false).
-- SessionType SFTP: a Files page session (SSH connection, SFTP channel, no
-- shell, no recording).
--
-- Additive only: safe against a live database and safe to leave applied on
-- rollback.

-- CreateEnum
CREATE TYPE "AccessType" AS ENUM ('SHELL', 'FILES_ONLY');

-- AlterEnum
ALTER TYPE "SessionType" ADD VALUE 'SFTP';

-- AlterTable
ALTER TABLE "access_requests" ADD COLUMN "access_type" "AccessType" NOT NULL DEFAULT 'SHELL';

-- AlterTable
ALTER TABLE "access_policies" ADD COLUMN "files_only" BOOLEAN NOT NULL DEFAULT false;
