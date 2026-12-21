import { test, expect } from '@playwright/test';
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

/**
 * File transfer (2.2.0) in the web terminal's Files panel, driven in a real
 * browser against real sshd/SFTP.
 *
 * NOT YET RUN. This spec was written against the API contract
 * (docs/plans/2.2.0-file-transfer-contract.md) while the backend was being
 * built in parallel; it can only run once the backend file routes exist and
 * the stack is up (scripts/e2e-browser.sh, same fixtures as terminal.spec.js:
 * docker-compose.dev.yml profile `e2e`, backend/scripts/e2e-ssh-setup.mjs).
 * Expect to adjust selectors/fixtures on the first integration run.
 *
 * Fixture assumptions (beyond terminal.spec.js):
 * - ssh-alpha's policy is file transfer FULL (upload allowed).
 * - Optionally `auth.fileTransfer.downloadOnlyHost` names a host whose policy
 *   is DOWNLOAD_ONLY; the download-only test is skipped without it.
 * - Org file-transfer settings at their defaults (chunk 16 MiB).
 *
 * As in terminal.spec.js, assertions are on what a person sees, plus the
 * remote shell itself (sha256sum / ls) as the independent witness that the
 * bytes really arrived.
 */

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const auth = JSON.parse(fs.readFileSync(path.join(__dirname, '.auth.ssh.json'), 'utf8'));
const API = process.env.E2E_API_URL || 'http://localhost:3001';
const DOWNLOAD_ONLY_HOST = auth.fileTransfer?.downloadOnlyHost || null;
const HOME = `/home/${auth.sshUser}`;

// ---------------------------------------------------------------------------
// Signing in (one real sign-in per run — see terminal.spec.js for why)
// ---------------------------------------------------------------------------

let session = null;

async function captureSession(page) {
  session = await page.evaluate(() => ({
    accessToken: localStorage.getItem('accessToken'),
    refreshToken: localStorage.getItem('refreshToken'),
  }));
}

async function signIn(page) {
  if (session?.accessToken) {
    await page.addInitScript(
      ([a, r]) => {
        localStorage.setItem('accessToken', a);
        if (r) localStorage.setItem('refreshToken', r);
      },
      [session.accessToken, session.refreshToken]
    );
    await page.goto('/terminals');
    if (!/\/login/.test(page.url())) return;
  }
  for (let attempt = 1; attempt <= 2; attempt += 1) {
    await page.goto('/login');
    await page.locator('#email').fill(auth.email);
    await page.getByRole('button', { name: /^continue$/i }).click();
    const password = page.locator('#password');
    const limited = page.getByText(/too many requests/i);
    await expect(password.or(limited).first()).toBeVisible({ timeout: 20_000 });
    if (await limited.count()) {
      if (attempt === 2) throw new Error('rate limited twice while signing in');
      await page.waitForTimeout(61_000);
      continue;
    }
    await password.fill(auth.password);
    await page.getByRole('button', { name: /^sign in$/i }).click();
    await expect(page).not.toHaveURL(/\/login/, { timeout: 30_000 });
    break;
  }
  await captureSession(page);
}

const tokenOf = (page) => page.evaluate(() => localStorage.getItem('accessToken'));

async function api(page, method, url, body) {
  const token = await tokenOf(page);
  return page.request[method](`${API}${url}`, {
    headers: { Authorization: `Bearer ${token}` },
    ...(body ? { data: body } : {}),
  });
}

async function liveHubSessions(page) {
  const res = await api(page, 'get', '/api/terminal/sessions');
  const body = await res.json();
  return body?.data?.sessions ?? [];
}

async function endEverything(page) {
  for (const s of await liveHubSessions(page)) {
    await api(page, 'post', `/api/terminal/sessions/${s.id}/close`).catch(() => {});
  }
}

// ---------------------------------------------------------------------------
// Terminal + Files panel handles
// ---------------------------------------------------------------------------

function terminal(page, tabId) {
  const pane = page.locator(`[data-pane-tab-id="${tabId}"]`);
  return {
    pane,
    async text() {
      return pane.locator('.xterm-rows').innerText();
    },
    async expectScreen(re, opts = {}) {
      await expect
        .poll(async () => (await this.text()).replace(/ /g, ' '), {
          timeout: opts.timeout ?? 20_000,
          message: opts.message || `waiting for ${re} on screen`,
        })
        .toMatch(re);
    },
    async run(cmd) {
      await pane.locator('.xterm-screen').click({ position: { x: 40, y: 40 } });
      await page.keyboard.type(cmd);
      await page.keyboard.press('Enter');
    },
    async prompt(hostname) {
      await this.expectScreen(new RegExp(`${auth.sshUser}@${hostname}:[^$]*\\$`), { timeout: 45_000 });
    },
  };
}

async function openTab(page, hostname) {
  const before = await page.locator('[role="tab"][data-tab-id]').evaluateAll((els) => els.map((e) => e.dataset.tabId));
  await page.getByLabel('New connection').click();
  const dialog = page.getByRole('dialog');
  await dialog.getByPlaceholder('Search servers...').fill(hostname);
  const row = dialog.locator('li', { hasText: hostname }).first();
  await expect(row).toBeVisible({ timeout: 15_000 });
  const connect = row.getByRole('button', { name: /^connect$/i });
  if (!(await connect.count())) {
    throw new Error(`no active access to ${hostname} — re-run: (cd backend && node scripts/e2e-ssh-setup.mjs)`);
  }
  await connect.click();
  await expect(dialog).toBeHidden({ timeout: 15_000 });
  await expect
    .poll(async () => page.locator('[role="tab"][data-tab-id]').evaluateAll((els) => els.map((e) => e.dataset.tabId)), {
      timeout: 15_000,
    })
    .not.toEqual(before);
  const ids = await page.locator('[role="tab"][data-tab-id]').evaluateAll((els) => els.map((e) => e.dataset.tabId));
  const tabId = ids.find((id) => !before.includes(id));
  const term = terminal(page, tabId);
  await term.prompt(hostname);
  return { tabId, term };
}

function filesPanel(page) {
  const panel = page.getByRole('complementary', { name: 'Files' });
  return {
    panel,
    async open() {
      await page.getByLabel('Toggle files panel').click();
      await expect(panel).toBeVisible();
    },
    row(name) {
      return panel.getByRole('row').filter({ hasText: name }).first();
    },
    /** The folder listing (or its empty state) is on screen. */
    async ready() {
      await expect(panel.getByRole('table', { name: 'Files' }).or(panel.getByText('This folder is empty.'))).toBeVisible({
        timeout: 20_000,
      });
    },
    async expectListed(name) {
      await expect(this.row(name)).toBeVisible({ timeout: 20_000 });
    },
    async rowAction(name, action) {
      await this.row(name).hover();
      await panel.getByLabel(`Actions for ${name}`).click();
      await page.getByRole('menuitem', { name: action }).click();
    },
    async upload(files) {
      await panel.getByTestId('files-upload-input').setInputFiles(files);
    },
    upRow(name) {
      return panel.getByLabel(`Upload ${name}`);
    },
  };
}

const sha256 = (buf) => crypto.createHash('sha256').update(buf).digest('hex');
const unique = (prefix) => `${prefix}-${Date.now().toString(36)}`;

// ---------------------------------------------------------------------------

test.describe('file transfer in the Files panel', () => {
  test.beforeEach(async ({ page }) => {
    await signIn(page);
    await endEverything(page);
    await page.goto('/terminals');
  });

  test.afterEach(async ({ page }) => {
    await endEverything(page).catch(() => {});
    await captureSession(page).catch(() => {});
  });

  test('opens on the home folder of the active tab, as user@host', async ({ page }) => {
    const { term } = await openTab(page, 'ssh-alpha');
    const marker = unique('listed');
    await term.run(`touch ~/${marker}.txt && echo made-$?`);
    await term.expectScreen(/made-0/);

    const files = filesPanel(page);
    await files.open();
    await expect(files.panel).toContainText(`${auth.sshUser}@`);
    await expect(files.panel.getByRole('button', { name: 'home', exact: true })).toBeVisible();
    await files.expectListed(`${marker}.txt`);
  });

  test('uploads a small file and the shell sees the same bytes', async ({ page }) => {
    const { term } = await openTab(page, 'ssh-alpha');
    const files = filesPanel(page);
    await files.open();
    await files.ready();

    const name = `${unique('small')}.txt`;
    const content = Buffer.from(`hello from the Files panel ${Date.now()}\n`);
    await files.upload({ name, mimeType: 'text/plain', buffer: content });
    await expect(files.upRow(name)).toHaveAttribute('data-upload-state', 'done', { timeout: 30_000 });
    await files.expectListed(name);

    await term.run(`sha256sum ~/${name}`);
    await term.expectScreen(new RegExp(sha256(content)));
  });

  test('a multi-chunk upload arrives intact (manifest and sha256 match)', async ({ page }) => {
    test.setTimeout(240_000);
    const { term } = await openTab(page, 'ssh-alpha');
    const files = filesPanel(page);
    await files.open();

    // 2 full 16 MiB chunks + a remainder, so ordering and the short last chunk are exercised.
    const content = crypto.randomBytes(16 * 1024 * 1024 * 2 + 12345);
    const name = `${unique('big')}.bin`;
    await files.upload({ name, mimeType: 'application/octet-stream', buffer: content });
    await expect(files.upRow(name)).toHaveAttribute('data-upload-state', 'done', { timeout: 180_000 });

    await term.run(`sha256sum ~/${name}; echo "parts=$(ls -a ~ | grep -c shellius-part)"`);
    await term.expectScreen(new RegExp(sha256(content)));
    // No half-written part file left behind under the real name or beside it.
    await term.expectScreen(/parts=0/);
  });

  test('uploading over an existing file asks before replacing it', async ({ page }) => {
    const { term } = await openTab(page, 'ssh-alpha');
    const name = `${unique('exists')}.txt`;
    await term.run(`echo old > ~/${name} && echo ok-$?`);
    await term.expectScreen(/ok-0/);

    const files = filesPanel(page);
    await files.open();
    await files.expectListed(name);
    await files.upload({ name, mimeType: 'text/plain', buffer: Buffer.from('new\n') });
    await expect(files.upRow(name)).toHaveAttribute('data-upload-state', 'conflict', { timeout: 20_000 });
    await files.upRow(name).getByRole('button', { name: 'Replace' }).click();
    await expect(files.upRow(name)).toHaveAttribute('data-upload-state', 'done', { timeout: 20_000 });

    await term.run(`cat ~/${name}`);
    await term.expectScreen(/^new$/m);
  });

  test('downloads a file through the browser', async ({ page }) => {
    const { term } = await openTab(page, 'ssh-alpha');
    const name = `${unique('dl')}.txt`;
    await term.run(`printf 'download me\\n' > ~/${name} && echo ok-$?`);
    await term.expectScreen(/ok-0/);

    const files = filesPanel(page);
    await files.open();
    await files.expectListed(name);
    const downloadP = page.waitForEvent('download');
    await files.row(name).dblclick();
    const download = await downloadP;
    expect(download.suggestedFilename()).toBe(name);
    const saved = fs.readFileSync(await download.path());
    expect(saved.toString()).toBe('download me\n');
  });

  test('downloads a folder as a zip', async ({ page }) => {
    const { term } = await openTab(page, 'ssh-alpha');
    const dir = unique('zipme');
    await term.run(`mkdir -p ~/${dir}/sub && echo a > ~/${dir}/a.txt && echo b > ~/${dir}/sub/b.txt && echo ok-$?`);
    await term.expectScreen(/ok-0/);

    const files = filesPanel(page);
    await files.open();
    await files.expectListed(dir);
    const downloadP = page.waitForEvent('download');
    await files.rowAction(dir, 'Download as zip');
    const download = await downloadP;
    expect(download.suggestedFilename()).toBe(`${dir}.zip`);
    const zip = fs.readFileSync(await download.path());
    expect(zip.subarray(0, 2).toString()).toBe('PK');
  });

  test('new folder, rename and delete', async ({ page }) => {
    const { term } = await openTab(page, 'ssh-alpha');
    const files = filesPanel(page);
    await files.open();
    const folder = unique('folder');

    await files.panel.getByLabel('New folder').click();
    await page.getByLabel(/Folder name/).fill(folder);
    await page.getByRole('button', { name: 'Create' }).click();
    await files.expectListed(folder);

    await files.rowAction(folder, 'Rename');
    await page.getByLabel('New name').fill(`${folder}-renamed`);
    await page.getByRole('button', { name: 'Rename' }).click();
    await files.expectListed(`${folder}-renamed`);

    await files.rowAction(`${folder}-renamed`, 'Delete');
    await page.getByRole('alertdialog').getByRole('button', { name: 'Delete' }).click();
    await expect(files.row(`${folder}-renamed`)).toHaveCount(0, { timeout: 20_000 });

    await term.run(`test -e ~/${folder}-renamed; echo exists-$?`);
    await term.expectScreen(/exists-1/);
  });

  test('download-only policy: upload is disabled with the reason', async ({ page }) => {
    test.skip(!DOWNLOAD_ONLY_HOST, 'no auth.fileTransfer.downloadOnlyHost fixture');
    await openTab(page, DOWNLOAD_ONLY_HOST);
    const files = filesPanel(page);
    await files.open();
    await expect(files.panel.getByLabel('Upload files')).toBeDisabled();
    await expect(files.panel).toContainText('Upload not granted on this access request');

    // And the API agrees: the UI is not the only guard.
    const [live] = await liveHubSessions(page);
    const res = await api(page, 'post', `/api/terminal/sessions/${live.id}/files/uploads`, {
      path: `${HOME}/nope.txt`,
      size: 1,
    });
    expect(res.status()).toBe(403);
    expect((await res.json())?.error?.code).toBe('UPLOAD_NOT_ALLOWED');
  });

  test('ending the session closes the panel down to a clear state', async ({ page }) => {
    await openTab(page, 'ssh-alpha');
    const files = filesPanel(page);
    await files.open();
    await files.ready();
    const [live] = await liveHubSessions(page);
    await api(page, 'post', `/api/terminal/sessions/${live.id}/close`);
    await expect(files.panel.getByText('Session ended')).toBeVisible({ timeout: 30_000 });
  });
});
