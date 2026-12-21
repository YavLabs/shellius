import { describe, expect, it } from 'vitest';
import {
  transferCommands,
  shellQuote,
  winscpSteps,
  buildCredentialReadme,
  expiryNote,
  KEY_FILE,
  CERT_FILE,
} from './fileTransferHelp';

const target = { username: 'ubuntu', host: '203.0.113.10', port: 2222 };

describe('transferCommands', () => {
  it('builds sftp/scp like the connect command, with -P for the port', () => {
    const c = transferCommands(target);
    const auth = '-i id_ed25519 -o CertificateFile=id_ed25519-cert.pub -o StrictHostKeyChecking=accept-new';
    expect(c.sftp).toBe(`sftp ${auth} -P 2222 ubuntu@203.0.113.10`);
    expect(c.scpDownload).toBe(`scp ${auth} -P 2222 ubuntu@203.0.113.10:/path/to/file .`);
    expect(c.scpUpload).toBe(`scp ${auth} -P 2222 ./local-file ubuntu@203.0.113.10:/path/to/destination/`);
    expect(c.scpFolder).toBe(`scp -r ${auth} -P 2222 ubuntu@203.0.113.10:/path/to/folder .`);
    expect(c.sftp).not.toMatch(/ -p /);
  });

  it('defaults the port and brackets IPv6 addresses', () => {
    const c = transferCommands({ username: 'ops', host: 'fd00::5' });
    expect(c.sftp).toMatch(/-P 22 ops@\[fd00::5\]$/);
    expect(c.scpDownload).toContain('ops@[fd00::5]:/path/to/file');
  });
});

describe('winscpSteps', () => {
  it('walks New Site, SFTP, Advanced > SSH > Authentication, key and certificate', () => {
    const steps = winscpSteps(target).join('\n');
    for (const want of ['New Site', '`SFTP`', '`203.0.113.10`', '`2222`', '`ubuntu`', 'Authentication', '.ppk', 'Certificate to use with the private key', 'Login']) {
      expect(steps).toContain(want);
    }
    expect(steps).toContain(`\`${KEY_FILE}\``);
    expect(steps).toContain(`\`${CERT_FILE}\``);
  });
});

describe('buildCredentialReadme', () => {
  const base = {
    serverLabel: 'web-01 (10.0.0.5)',
    username: 'ubuntu',
    host: '10.0.0.5',
    port: 22,
    expiresAt: '2026-12-21T18:00:00.000Z',
    connectCommand: 'ssh -i id_ed25519 -o CertificateFile=id_ed25519-cert.pub ubuntu@10.0.0.5 -p 22',
  };

  it('keeps the connect help and adds the transfer help as plain text', () => {
    const text = buildCredentialReadme(base);
    expect(text).toContain('bash connect.sh');
    expect(text).toContain(base.connectCommand);
    expect(text).toContain('Transfer files');
    expect(text).toContain(transferCommands(base).sftp);
    expect(text).toContain('WinSCP (6.x)');
    expect(text).toContain('  4. Click Advanced..., then open SSH > Authentication.');
    expect(text).not.toContain('`');
    expect(text).toContain('FileZilla does not support SSH certificates');
    expect(text).toContain(expiryNote(base.expiresAt));
  });

  it('mentions the VPN only for private addresses', () => {
    expect(buildCredentialReadme(base)).not.toContain('VPN');
    expect(buildCredentialReadme({ ...base, privateAddress: true })).toContain('VPN');
  });
});

describe('shell quoting of copy-paste commands', () => {
  it('leaves ordinary user@host alone', () => {
    expect(shellQuote('ubuntu@203.0.113.10')).toBe('ubuntu@203.0.113.10');
    expect(shellQuote('ops@[fd00::5]')).toBe('ops@[fd00::5]');
  });

  it('quotes anything a shell would interpret, including quotes themselves', () => {
    expect(shellQuote('a b')).toBe("'a b'");
    expect(shellQuote('x;rm -rf ~')).toBe("'x;rm -rf ~'");
    expect(shellQuote('$(id)')).toBe("'$(id)'");
    expect(shellQuote("it's")).toBe("'it'\\''s'");
    expect(shellQuote('')).toBe("''");
  });

  it('a hostile username or host cannot break out of the sftp/scp command', () => {
    const c = transferCommands({ username: 'u$(touch /tmp/x)', host: 'h;id', port: 22 });
    expect(c.sftp.endsWith(" -P 22 'u$(touch /tmp/x)@h;id'")).toBe(true);
    expect(c.scpDownload).toContain("'u$(touch /tmp/x)@h;id':/path/to/file .");
    const q = transferCommands({ username: "o'brien", host: '10.0.0.1' });
    expect(q.sftp.endsWith(" 'o'\\''brien@10.0.0.1'")).toBe(true);
    // A port that isn't a number never reaches the command line.
    expect(transferCommands({ username: 'u', host: 'h', port: '22; id' }).sftp).toContain('-P 22 u@h');
  });
});
