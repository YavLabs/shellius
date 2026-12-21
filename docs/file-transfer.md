# File transfer

Shellius 2.2.0 adds file transfer to and from servers, so nobody needs a
static SSH key to copy a log file or deploy a build. You can do it three ways:

| Way | Where | Needs a downloaded key | Needs your machine on the server's network |
|---|---|---|---|
| **Files panel** | Web terminal, next to an SSH tab | No | No |
| **`shellius sftp` / `shellius scp`** | Shellius CLI | No (the CLI fetches and deletes it) | Yes |
| **sftp, scp, WinSCP** with downloaded credentials | Your own tools | Yes | Yes |

All three go through the same approval: you need an approved SSH access
request for the server, and transfers stop when the request expires or is
revoked.

## Files panel (web terminal)

Open an SSH tab in **Terminals**, then click **Files** in the tab toolbar. A
panel opens on the right, bound to that tab's session ("Files on
ubuntu@web-01").

- Browse with the breadcrumb bar. Folders are listed first. **Home** and
  **Refresh** are next to the path.
- **Download** a file. Downloads are streamed and resumable, so the browser
  or a download manager can pause and continue a large file.
- **Download as zip** for a folder. The zip is built on the fly, with ZIP64
  for archives over 4 GB. Symlinks are skipped, not followed. Files the server
  would not let you read are listed in `_shellius_skipped.txt` inside the zip.
  Zips have no known size in advance, so they cannot be resumed.
- **Upload** with the button or by dragging files onto the panel. Each file
  gets one progress bar with speed and time left, and can be paused, resumed or
  cancelled. If a file of the same name exists you are asked before it is
  overwritten.
- **New folder**, **Rename** and **Delete** (files, symlinks and empty
  folders), each with a confirmation.

The panel works for certificate sessions, Keystore-identity sessions and
Quick Connect. It runs as the terminal's Unix user over the terminal's own SSH
connection, so **the server's file permissions decide what you can read and
write**, and no key or certificate ever leaves Shellius. It works on
private-IP servers without a VPN, because Shellius connects to the server, not
your machine.

When the session ends (you close it, the request expires, or it is revoked),
running transfers stop and the panel closes.

### Limits and safety (Files panel and Files page)

- Opening the same server again on the Files page with the same access
  request and Unix user reuses the session that is already open. You can have
  at most 10 servers open on the Files page, and 2 sessions per access request
  ("Too many servers are open in Files").
- At most 3 transfers run at once per session and 6 across all your sessions.
  A download or zip that receives nothing for 5 minutes (a stalled client) is
  closed, so it can't keep the session open forever.
- Deleting a folder with everything in it stops if a folder inside is moved
  or replaced by a link while the delete runs (nothing outside the folder is
  touched), and is refused up front if a folder inside can be changed by
  other users of the server (group- or world-writable and owned by someone
  else). Deleting several folders at once counts all their files against one
  limit; over it, nothing is deleted.
- Files are not dragged out of the browser to the desktop; use **Download**.
- A change to your role or customer access ends your open sessions.
- Signing out removes the Files page's list of recent locations from the
  browser.

### Large files and Cloudflare

Cloudflare limits a single request body to 100 MB. Uploads are therefore sent
in chunks (16 MiB by default, never more than 90 MiB), each a separate request
with its own SHA-256 check. To you it is still one upload with one progress
bar:

- Up to three chunks are in flight at once. A failed chunk is retried on its
  own, up to five times.
- A dropped connection or a page reload resumes the upload while the terminal
  session is alive: the browser asks which chunks have arrived and sends the
  rest.
- The file is written as `.<name>.shellius-part-<id>` next to the target and
  renamed into place only when every chunk has arrived, so a failed upload
  never leaves a half-written file under the real name. Abandoned part files
  are removed when the upload is cancelled or the session ends; any left
  over (for example after a restart) are removed, and audited, the next time
  someone with upload rights lists the folder, once they are a day old.
- Each chunk is streamed to the server as it arrives and checked against
  its hash; a chunk that doesn't match is simply sent again. Once a chunk
  has arrived, it can't be replaced with different content.
- The audit record carries a manifest hash: SHA-256 over the ordered chunk
  hashes.

Downloads are streamed, so they are not affected by the 100 MB limit.

The default maximum file size is 10 GB (see [Organization settings](#organization-settings)).
Each terminal session allows three transfers at a time (preparing a folder
zip counts as one). A download link works only for the browser that first
used it (same address) and only while the session lives.

## Download-only by default, upload by policy or request

Each access policy has a **File transfer** setting:

| Policy setting | Files panel |
|---|---|
| `DISABLED` | No Files panel |
| `DOWNLOAD_ONLY` (default) | Browse and download |
| `UPLOAD_ON_REQUEST` | Browse and download; upload only if the access request asked for it and it was approved with it |
| `FULL` | Browse, download, upload, new folder, rename, delete |

All policies that existed before 2.2.0 are `DOWNLOAD_ONLY` after the upgrade,
and requests approved before the upgrade get download-only.

**Asking for upload.** When the matched policy is `UPLOAD_ON_REQUEST`, the
access request form shows **I need to upload files**. Under `FULL` the box is
shown ticked and disabled ("upload is allowed by policy"). From the CLI, pass
`--upload`, or press `ctrl+t` on the request form.

**Approving.** Approvers see an **Upload requested** badge and choose
**Approve with upload** or **Approve without upload**. A request that is
auto-approved by an `UPLOAD_ON_REQUEST` policy gets upload if it asked for it.
The approval email and the chat message say when upload was requested;
approving from the email link's page or a chat button grants download only
unless the approver presses **Approve with upload**.

The resulting mode (`NONE`, `DOWNLOAD` or `FULL`) is fixed on the request at
approval time and enforced by the API on every file call. The UI only hides
what is not allowed. Quick Connect sessions use the organization's Quick
Connect mode, and requests with no matching policy use the organization's
default mode.

### What download-only does not do

Download-only is a guard rail with an audit trail, not a security boundary,
and it applies to the **Files panel only**:

- Anyone with a shell can still write files through it, for example with
  `curl`, `cat > file`, or by pasting.
- Anyone who downloads credentials, or uses `shellius sftp` / `shellius scp`,
  connects with native tools that never see the Files panel setting. The
  server's own file permissions decide what they can write.

The hard boundary is still whether the person gets access to the server at
all, as which Unix user, and for how long. If a server must not be written to,
use a read-only principal, or a policy that turns off key download (which also
blocks native sftp/scp) together with `DISABLED` or `DOWNLOAD_ONLY`.

**Files-only access is the exception.** A files-only request (no shell)
whose mode is download-only or none never gets a downloadable key or CLI
credentials: a key can do everything SFTP allows, uploads and deletes
included, so Shellius refuses it with "Use the Files page in Shellius — this
access is download-only" (`FILES_ONLY_READ_ONLY`) and the files stay on the
Files page, where the mode is enforced. Files-only access that allows upload
(`FULL`) can still download a key, as can ordinary shell access (subject to
the policy's **Allow SSH key download**).

## Shellius CLI

```bash
# Interactive sftp session
shellius sftp web-01

# Copy a file down, or a folder up (-r)
shellius scp web-01:/var/log/app.log .
shellius scp -r ./build web-01:/srv/app

# Pick the SSH user when you have more than one
shellius sftp deploy@web-01

# No access yet: request it without the form, and ask for upload too
shellius sftp web-01 --reason "collect logs for INC-1234" --duration 30m --upload
```

- The host is the name you see in Shellius (display name, hostname or id),
  matched like the TUI's host filter. If the name matches more than one host,
  the CLI lists them rather than guessing.
- In `shellius scp`, exactly one side is remote, written `[user@]host:path`.
  Windows paths such as `C:\Users\me\file` are always local.
- If you have an approved, unexpired SSH request for the host, it is used.
  Otherwise the CLI offers to request access with the same form as the TUI, or
  submits a request straight away when you pass `--reason` (and optionally
  `--duration`, default `1h`, and `--upload`). If a request for the host is
  already pending, it waits for that one instead of filing another. Ctrl-C
  stops waiting; the request stays open.
- The CLI fetches fresh short-lived credentials, writes them to a private temp
  folder, runs OpenSSH's `sftp` or `scp`, and deletes the folder when the
  command exits, including after Ctrl-C.
- The server's host key is checked. When Shellius has pinned the server's key
  (it does on the first web-terminal connection), the CLI reads the key the
  server presents, refuses to continue if its fingerprint is not the pinned
  one, and runs the client with `StrictHostKeyChecking=yes` against a
  known_hosts file in the temp folder. A server with no pin yet is trusted on
  first use for that one run. Your own `~/.ssh/known_hosts` is never read or
  written. If a server was rebuilt, an admin resets its pinned host key in
  Shellius. SSH and sftp launched from the TUI work the same way.
- In the TUI, press `f` on a host in `/servers` to open sftp to it.
- `shellius doctor` checks that `ssh`, `sftp` and `scp` are installed.

The CLI connects from your machine, so for a private-IP server you need to be
on its network (for example over VPN). If key download is disabled for the
server by policy, or the server connects with a stored Keystore identity, the
CLI refuses and prints the link to the web terminal, where the Files panel
works. For files-only access that is download-only it prints the API's
sentence ("Use the Files page in Shellius — this access is download-only") and
the link to the Files page. An RDP approval can't be used for sftp/scp
(`WRONG_PROTOCOL`): request SSH access.

## Your own tools (downloaded credentials)

After you click **Download SSH Key** on an approved request, the credential
card shows **Transfer files** with copy-ready commands and setup steps. The
zip's `README.txt` has the same instructions. The files in the zip are
`id_ed25519` (private key) and `id_ed25519-cert.pub` (certificate).

**Command line (OpenSSH).** Run from the unzipped folder:

```bash
sftp -i id_ed25519 -o CertificateFile=id_ed25519-cert.pub -P 22 ubuntu@203.0.113.10
scp  -i id_ed25519 -o CertificateFile=id_ed25519-cert.pub -P 22 ubuntu@203.0.113.10:/path/to/file .
```

sftp and scp spell the port flag `-P` (capital), unlike ssh's `-p`.

**WinSCP (6.x).**

1. In the Login dialog, select **New Site**.
2. File protocol: **SFTP**.
3. Enter the host name, port and user name shown on the credential card. Leave
   the password empty.
4. Click **Advanced...**, then open **SSH > Authentication**.
5. **Private key file**: choose `id_ed25519` (set the file dialog to show all
   files). When WinSCP offers to convert the key to PuTTY format, accept, and
   save the `.ppk` next to the original.
6. **Certificate to use with the private key**: choose `id_ed25519-cert.pub`.
7. Click **OK**, then **Login**. Accept the host key on the first connection.

**FileZilla** does not support SSH certificates, so it cannot log in with
Shellius credentials. Use the Files panel, WinSCP or the command line.

Downloaded credentials stop working when the access request expires (the
expiry is shown on the card and in `README.txt`). For a private-IP server your
machine needs to be on the server's network; the Files panel does not.

## Audit

Every transfer is recorded in the audit log, with resource type `Session` and
the terminal session id:

| Action | When |
|---|---|
| `session.file.download` | A file download (each whole download, plus the first resumed part of a download link) |
| `session.file.download_zip` | A folder downloaded as zip (with file count and total bytes) |
| `session.file.upload` | An upload completed (with size and manifest hash) |
| `session.file.mkdir` | A folder created |
| `session.file.rename` | A rename (`from` and `to`) |
| `session.file.delete` | A delete |
| `<action>.denied` | Any of the above refused: mode, size limit, hash mismatch, or by the server itself (permission denied, name taken, folder not empty) |

Metadata includes the server, path, size, duration and, for partial
downloads, the byte range. File contents are never logged. Listing folders is
rate limited but not audited; changes, uploads and download links are rate
limited too. Automatic removal of a stale part file is logged as
`session.file.delete` with reason `STALE_PART_FILE`.

Completed transfers also appear on the session in **Sessions**, and as markers
in the SSH recording, so replay shows when each transfer happened.

Transfers made with native tools (`shellius sftp/scp`, WinSCP, downloaded
keys) are not file-level audited by Shellius: the audit log shows the
credential download and the SSH connection, and the server's own logs show
the SFTP activity.

## Organization settings

**Administration > File transfer** (API: `GET` / `PUT
/api/org/file-transfer-settings`, same permission as the access settings):

| Setting | Default | Meaning |
|---|---|---|
| Enabled | On | Kill switch. Off turns off every Files panel immediately, including sessions already open |
| Max file size | 10 GB | Largest upload, and largest zip |
| Chunk size | 16 MiB | Upload chunk size, 1–90 MiB. Keep it under your proxy's request limit (Cloudflare: 100 MB) |
| Default mode | `DOWNLOAD_ONLY` | Used when a request matched no policy |
| Quick Connect mode | `DOWNLOAD_ONLY` | Mode for Quick Connect sessions |
| Zip max files | 50,000 | Largest folder that can be downloaded as zip |

`Default mode` and `Quick Connect mode` accept `DISABLED`, `DOWNLOAD_ONLY` or
`FULL`.

## Reverse proxy

If you run Shellius behind your own nginx, the chunk and download routes need
their own `location` blocks: a body limit at least as large as the chunk size
with request buffering off for
`/api/terminal/sessions/*/files/uploads/*/chunks/*`, and response buffering
off with a long read timeout for `/api/file-download`. The bundled nginx
configurations (`docker/nginx-deploy.conf`, `docker/nginx-allinone.conf`)
include them. Traefik and Cloudflare need no change: chunks
are under 100 MB, and downloads stream.
