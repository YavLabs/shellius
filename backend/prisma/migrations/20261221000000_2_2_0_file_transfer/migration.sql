-- 2.2.0 file transfer (SFTP over the live web-terminal session).
--
-- AccessPolicy.file_transfer says what the Files panel may do on sessions a
-- policy grants. Every existing policy becomes DOWNLOAD_ONLY through the
-- column default, which is the agreed default for 2.2.0: nothing an operator
-- configured before this release gains upload.
--
-- AccessRequest.file_transfer_mode is the effective mode, fixed when the
-- request is approved (policy narrowed by "I need to upload files"). It is
-- null while PENDING. Requests that are already APPROVED get DOWNLOAD here so
-- a session opened on one after the upgrade behaves exactly like one on a
-- request approved under DOWNLOAD_ONLY. Expired/denied/revoked rows stay null:
-- they can never open a session again, and leaving them untouched keeps the
-- update small on a large table.
--
-- Every new column is NOT NULL with a default or nullable, so this is safe to
-- run against a live database and safe to leave applied on rollback.

-- CreateEnum
CREATE TYPE "FileTransferPolicy" AS ENUM ('DISABLED', 'DOWNLOAD_ONLY', 'UPLOAD_ON_REQUEST', 'FULL');

-- CreateEnum
CREATE TYPE "FileTransferMode" AS ENUM ('NONE', 'DOWNLOAD', 'FULL');

-- AlterTable
ALTER TABLE "access_policies" ADD COLUMN "file_transfer" "FileTransferPolicy" NOT NULL DEFAULT 'DOWNLOAD_ONLY';

-- AlterTable
ALTER TABLE "access_requests"
  ADD COLUMN "file_transfer_mode" "FileTransferMode",
  ADD COLUMN "file_upload_requested" BOOLEAN NOT NULL DEFAULT false;

-- Data: requests approved before 2.2.0 keep download-only file access.
UPDATE "access_requests" SET "file_transfer_mode" = 'DOWNLOAD' WHERE "status" = 'APPROVED';
