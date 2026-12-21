import { test, expect } from '@playwright/test';
import crypto from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { fileURLToPath } from 'url';

/**
 * The standalone Files page (2.2.0-files-page.md), driven in a real browser
 * against real sshd/SFTP.
 *
 * NOT YET RUN. Written against the "Contract additions" section of
 * docs/plans/2.2.0-files-page.md while the backend (Files sessions,
 * files-only access, batch mkdir, move, recursive delete, multi-path zip)
 * was being built in a separate workstream. It can only run after backend
 * integration, with the stack up (scripts/e2e-browser.sh, same fixtures as
 * terminal.spec.js / file-transfer.spec.js). Expect to adjust selectors and
 * fixtures on the first integration run.
 *
 * Fixture assumptions (beyond file-transfer.spec.js):
 * - ssh-alpha: active access for the e2e user, policy file transfer FULL.
 * - `auth.filesPage.requestHost` (optional): a host with no active access
 *   whose policy auto-approves, used for the request-access test (skipped
 *   without it).
 * - `auth.fileTransfer.downloadOnlyHost` (optional): DOWNLOAD_ONLY host
 *   (skipped without it).
 *
 * There is no shell in a Files session, so the independent witness that
 * bytes arrived is the file API itself (`GET …/files`) and, for downloads,
 * Playwright's download event.
 */

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const auth = JSON.parse(fs.readFileSync(path.join(__dirname, '.auth.ssh.json'), 'utf8'));
const API = process.env.E2E_API_URL || 'http://localhost:3001';
const HOST = 'ssh-alpha';
const REQUEST_HOST = auth.filesPage?.requestHost || null;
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
    await page.goto('/files');
    if (!/\/login/.test(page.url())) return;
  }
  await page.goto('/login');
  await page.locator('#email').fill(auth.email);
  await page.getByRole('button', { name: /^continue$/i }).click();
  await page.locator('#password').fill(auth.password);
  await page.getByRole('button', { name: /^sign in$/i }).click();
  await expect(page).not.toHaveURL(/\/login/, { timeout: 30_000 });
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

async function filesSessions(page) {
  const res = await api(page, 'get', '/api/files/sessions');
  return (await res.json())?.data?.sessions ?? [];
}

async function closeAll(page) {
  for (const s of await filesSessions(page)) await api(page, 'delete', `/api/files/sessions/${s.id}`).catch(() => {});
}

/** Witness: what the server really has in `dir`, through the file API. */
async function remoteNames(page, sessionId, dir) {
  const res = await api(page, 'get', `/api/terminal/sessions/${sessionId}/files?path=${encodeURIComponent(dir)}`);
  return ((await res.json())?.data?.entries ?? []).map((e) => e.name);
}

const unique = (prefix) => `${prefix}-${Date.now().toString(36)}`;

// ---------------------------------------------------------------------------
// Page handles
// ---------------------------------------------------------------------------

function filesPage(page) {
  const main = page.getByRole('region', { name: /^Files on / });
  return {
    main,
    rail: page.getByRole('navigation', { name: 'Servers' }),
    row: (name) => main.getByRole('row', { name: new RegExp(`^${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`) }),
    async open(hostname) {
      await page.getByRole('searchbox', { name: 'Search hosts' }).fill(hostname);
      // The rail labels servers by display name ("E2E ssh-alpha"), not hostname.
      const label = auth.servers.find((s) => s.hostname === hostname)?.displayName || hostname;
      const openBtn = page.getByRole('button', { name: `Open files on ${label}` });
      const connected = this.rail.getByRole('region', { name: 'Connected' }).getByRole('button', { name: new RegExp(label) });
      await expect(openBtn.or(connected).first()).toBeVisible({ timeout: 20_000 });
      if (await openBtn.count()) await openBtn.click();
      else await connected.first().click();
      await expect(main.getByRole('grid', { name: 'Files' }).or(main.getByText('This folder is empty'))).toBeVisible({ timeout: 30_000 });
      const sessions = await filesSessions(page);
      return sessions.find((s) => (s.server?.hostname || s.host || '').includes(hostname)) || sessions[0];
    },
    async goTo(dir) {
      await main.getByRole('button', { name: 'Type a path' }).click();
      await main.getByLabel('Go to path').fill(dir);
      await main.getByLabel('Go to path').press('Enter');
      await expect(main.getByRole('navigation', { name: 'Folder path' })).toContainText(path.posix.basename(dir));
    },
    async expectListed(name) {
      await expect(this.row(name)).toBeVisible({ timeout: 20_000 });
    },
    async newFolder(name) {
      await main.getByRole('button', { name: 'New', exact: true }).click();
      await page.getByRole('menuitem', { name: /New folder/ }).click();
      await page.getByLabel(/Folder name in/).fill(name);
      await page.getByRole('button', { name: 'Create' }).click();
      await this.expectListed(name);
    },
    tray: page.getByRole('region', { name: 'Uploads' }),
  };
}

/** Synthetic desktop drop of plain files (Chromium cannot synthesise folder entries). */
async function dropFiles(page, target, files) {
  const dt = await page.evaluateHandle((list) => {
    const d = new DataTransfer();
    for (const f of list) d.items.add(new File([f.content], f.name, { type: 'application/octet-stream' }));
    return d;
  }, files);
  await target.dispatchEvent('dragenter', { dataTransfer: dt });
  await target.dispatchEvent('dragover', { dataTransfer: dt });
  await target.dispatchEvent('drop', { dataTransfer: dt });
}

// ---------------------------------------------------------------------------

test.describe('Files page', () => {
  test.beforeEach(async ({ page }) => {
    await signIn(page);
    await closeAll(page);
    await page.goto('/files');
  });

  test.afterEach(async ({ page }) => {
    await closeAll(page).catch(() => {});
    await captureSession(page).catch(() => {});
  });

  test('connects to a server and lists the home folder, without a shell', async ({ page }) => {
    const ui = filesPage(page);
    const s = await ui.open(HOST);
    expect(s.kind).toBe('files');
    await expect(ui.main.getByRole('navigation', { name: 'Folder path' })).toContainText(auth.sshUser);
    // Files sessions never show up as terminals.
    const terms = await (await api(page, 'get', '/api/terminal/sessions')).json();
    expect((terms?.data?.sessions ?? []).some((t) => t.id === s.id)).toBe(false);
  });

  test('requests files-only access from the page', async ({ page }) => {
    test.skip(!REQUEST_HOST, 'needs auth.filesPage.requestHost (an auto-approving host without access)');
    // A previous run left this host approved; revoke that so the page offers
    // "Request" again and the test can run back to back without re-seeding.
    const found = await (await api(page, 'get', `/api/servers?page=1&pageSize=5&search=${REQUEST_HOST}`)).json();
    const delta = (found?.data?.items ?? []).find((x) => x.hostname === REQUEST_HOST);
    if (delta) {
      const mine = await (await api(page, 'get', '/api/access-requests?tab=mine&status=APPROVED&limit=100')).json();
      const items = mine?.data?.items ?? mine?.data?.accessRequests ?? [];
      for (const r of items.filter((x) => x.serverId === delta.id)) {
        await api(page, 'post', `/api/access-requests/${r.id}/revoke`, { reason: 'files-page.spec.js reset' });
      }
      if (items.some((x) => x.serverId === delta.id)) await page.reload();
    }
    await page.getByRole('searchbox', { name: 'Search hosts' }).fill(REQUEST_HOST);
    await page.getByRole('button', { name: new RegExp(`^Request access to (E2E )?${REQUEST_HOST}$`) }).click();
    await expect(page.getByRole('radio', { name: /Files only \(no shell\)/ })).toBeChecked();
    await page.getByPlaceholder(/Describe why/).fill('e2e: files-only access from the Files page');
    await page.getByRole('button', { name: 'Submit Request' }).click();
    const ui = filesPage(page);
    await expect(ui.main).toBeVisible({ timeout: 30_000 });
    await expect(ui.main.getByText('Files only')).toBeVisible();
    await expect(ui.main.getByRole('button', { name: 'Open in terminal' })).toHaveCount(0);
  });

  test('uploads files by drop and a folder by the picker', async ({ page }) => {
    const ui = filesPage(page);
    const s = await ui.open(HOST);
    const dir = unique('drop');
    await ui.newFolder(dir);
    await ui.row(dir).dblclick();

    await dropFiles(page, ui.main, [
      { name: 'a.txt', content: 'alpha\n' },
      { name: 'b.txt', content: 'bravo\n' },
    ]);
    await expect(ui.tray).toContainText(/upload/i);
    await ui.expectListed('a.txt');
    await ui.expectListed('b.txt');

    // A folder with a nested folder, through the "Upload folder" picker.
    const local = fs.mkdtempSync(path.join(os.tmpdir(), 'shellius-files-'));
    const root = path.join(local, 'site');
    fs.mkdirSync(path.join(root, 'css'), { recursive: true });
    fs.writeFileSync(path.join(root, 'index.html'), '<h1>hi</h1>\n');
    fs.writeFileSync(path.join(root, 'css', 'a.css'), 'body{}\n');
    await ui.main.getByTestId('files-page-folder-input').setInputFiles(root);
    await expect(ui.tray.getByRole('listitem', { name: 'Upload folder site' })).toHaveAttribute('data-upload-state', 'done', {
      timeout: 60_000,
    });
    await ui.expectListed('site');
    expect(await remoteNames(page, s.id, `${HOME}/${dir}/site`)).toEqual(expect.arrayContaining(['index.html', 'css']));
    expect(await remoteNames(page, s.id, `${HOME}/${dir}/site/css`)).toContain('a.css');
  });

  test('downloads a file, and a selection as one zip', async ({ page }) => {
    const ui = filesPage(page);
    await ui.open(HOST);
    const dir = unique('dl');
    await ui.newFolder(dir);
    await ui.row(dir).dblclick();
    await dropFiles(page, ui.main, [
      { name: 'one.txt', content: crypto.randomBytes(64).toString('hex') },
      { name: 'two.txt', content: 'two\n' },
    ]);
    await ui.expectListed('one.txt');
    await ui.expectListed('two.txt');

    const [file] = await Promise.all([page.waitForEvent('download'), ui.row('one.txt').dblclick()]);
    expect(file.suggestedFilename()).toBe('one.txt');

    await ui.row('one.txt').click();
    await ui.row('two.txt').click({ modifiers: ['Shift'] });
    const [zip] = await Promise.all([
      page.waitForEvent('download'),
      ui.main.getByRole('button', { name: 'Download as zip' }).click(),
    ]);
    expect(zip.suggestedFilename()).toMatch(/-2-items\.zip$/);
  });

  test('moves an item by dragging it onto a folder, then undoes it', async ({ page }) => {
    const ui = filesPage(page);
    const s = await ui.open(HOST);
    const dir = unique('mv');
    await ui.newFolder(dir);
    await ui.row(dir).dblclick();
    await ui.newFolder('target');
    await dropFiles(page, ui.main, [{ name: 'move-me.txt', content: 'm\n' }]);
    await ui.expectListed('move-me.txt');

    await ui.row('move-me.txt').dragTo(ui.row('target'));
    await expect(page.getByText(/Moved move-me\.txt to target/)).toBeVisible({ timeout: 15_000 });
    expect(await remoteNames(page, s.id, `${HOME}/${dir}/target`)).toContain('move-me.txt');

    await page.getByRole('button', { name: 'Undo' }).click();
    await ui.expectListed('move-me.txt');
    expect(await remoteNames(page, s.id, `${HOME}/${dir}/target`)).not.toContain('move-me.txt');
  });

  test('renames with F2 and deletes a non-empty folder', async ({ page }) => {
    const ui = filesPage(page);
    const s = await ui.open(HOST);
    const dir = unique('rn');
    await ui.newFolder(dir);
    await ui.row(dir).dblclick();
    await dropFiles(page, ui.main, [{ name: 'old.txt', content: 'x\n' }]);
    await ui.expectListed('old.txt');

    await ui.row('old.txt').click();
    await page.keyboard.press('F2');
    await page.getByLabel('New name').fill('new.txt');
    await page.getByRole('button', { name: 'Rename' }).click();
    await ui.expectListed('new.txt');

    // Up, then delete the (non-empty) folder recursively.
    await page.keyboard.press('Backspace');
    await ui.row(dir).click();
    await page.keyboard.press('Delete');
    await expect(page.getByText(/Folders are deleted with everything inside them/)).toBeVisible();
    await page.getByRole('button', { name: 'Delete' }).last().click();
    await expect(ui.row(dir)).toHaveCount(0, { timeout: 15_000 });
    expect(await remoteNames(page, s.id, HOME)).not.toContain(dir);
  });

  test('download-only host: changes and drops are refused with the reason', async ({ page }) => {
    test.skip(!DOWNLOAD_ONLY_HOST, 'needs auth.fileTransfer.downloadOnlyHost');
    const ui = filesPage(page);
    await ui.open(DOWNLOAD_ONLY_HOST);
    await expect(ui.main.getByText('Download only')).toBeVisible();
    await ui.main.getByRole('button', { name: /^New/ }).click();
    await expect(page.getByRole('menuitem', { name: /Upload files/ })).toHaveAttribute('data-disabled', '');
    await page.keyboard.press('Escape');

    const dt = await page.evaluateHandle(() => {
      const d = new DataTransfer();
      d.items.add(new File(['x'], 'nope.txt'));
      return d;
    });
    await ui.main.dispatchEvent('dragenter', { dataTransfer: dt });
    await ui.main.dispatchEvent('dragover', { dataTransfer: dt });
    await expect(ui.main.getByText(/^Uploading is not allowed/)).toBeVisible();
  });
});
