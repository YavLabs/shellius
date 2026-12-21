import { useState } from 'react';
import { ArrowLeftRight, Wifi, Clock, Info } from 'lucide-react';
import { isPrivateIP } from '@/utils/network';
import {
  transferCommands,
  winscpSteps,
  FILEZILLA_NOTE,
  VPN_NOTE,
  PANEL_NOTE,
  expiryNote,
} from '@/lib/fileTransferHelp';

const TABS = [
  { id: 'cli', label: 'Command line' },
  { id: 'winscp', label: 'WinSCP' },
  { id: 'filezilla', label: 'FileZilla' },
];

/** Renders `literal` segments of a step as inline code. */
function StepText({ text }) {
  const parts = text.split('`');
  return (
    <>
      {parts.map((part, i) =>
        i % 2 === 1 ? (
          <code key={i} className="rounded bg-muted px-1 py-0.5 font-mono text-[11px] text-foreground">
            {part}
          </code>
        ) : (
          <span key={i}>{part}</span>
        )
      )}
    </>
  );
}

function CommandRow({ label, command, CopyButton }) {
  return (
    <div className="space-y-1">
      <p className="text-[11px] text-muted-foreground">{label}</p>
      <div className="flex items-center gap-2 rounded-md border border-border bg-muted/30 px-3 py-2">
        <code className="flex-1 break-all font-mono text-xs text-foreground">{command}</code>
        <CopyButton text={command} />
      </div>
    </div>
  );
}

/**
 * TransferFilesHelp — how to use downloaded SSH credentials for file
 * transfer: copy-ready sftp/scp commands, WinSCP steps, and why FileZilla
 * will not work. Shown once the key has been downloaded, because the
 * commands need the granted user and the address the backend resolved.
 */
function TransferFilesHelp({ username, host, port, expiresAt, CopyButton }) {
  const [tab, setTab] = useState('cli');
  const cmds = transferCommands({ username, host, port });
  const steps = winscpSteps({ username, host, port });
  const privateAddress = isPrivateIP(host);

  return (
    <section aria-labelledby="transfer-files-heading" className="space-y-3 rounded-md border border-border p-3">
      <div className="flex items-center gap-2">
        <ArrowLeftRight className="h-4 w-4 text-muted-foreground" />
        <h5 id="transfer-files-heading" className="text-sm font-medium text-foreground">
          Transfer files
        </h5>
      </div>
      <p className="text-xs text-muted-foreground">
        Use the downloaded key and certificate with sftp, scp or WinSCP. Run commands from the unzipped
        folder. The Files panel in the web terminal works without them.
      </p>

      <div role="tablist" aria-label="File transfer tools" className="flex gap-1 border-b border-border">
        {TABS.map((t) => (
          <button
            key={t.id}
            type="button"
            role="tab"
            id={`transfer-tab-${t.id}`}
            aria-selected={tab === t.id}
            aria-controls={`transfer-panel-${t.id}`}
            onClick={() => setTab(t.id)}
            className={`-mb-px border-b-2 px-3 py-1.5 text-xs font-medium transition-colors ${
              tab === t.id
                ? 'border-primary text-foreground'
                : 'border-transparent text-muted-foreground hover:text-foreground'
            }`}
          >
            {t.label}
          </button>
        ))}
      </div>

      <div role="tabpanel" id={`transfer-panel-${tab}`} aria-labelledby={`transfer-tab-${tab}`}>
        {tab === 'cli' && (
          <div className="space-y-2">
            <CommandRow label="Interactive session (sftp)" command={cmds.sftp} CopyButton={CopyButton} />
            <CommandRow label="Download a file" command={cmds.scpDownload} CopyButton={CopyButton} />
            <CommandRow label="Upload a file" command={cmds.scpUpload} CopyButton={CopyButton} />
            <CommandRow label="Download a folder" command={cmds.scpFolder} CopyButton={CopyButton} />
            <p className="text-[11px] text-muted-foreground">
              With the Shellius CLI, <code className="font-mono">shellius sftp</code> and{' '}
              <code className="font-mono">shellius scp</code> fetch fresh credentials for you.
            </p>
          </div>
        )}

        {tab === 'winscp' && (
          <ol className="list-decimal space-y-1.5 pl-5 text-xs text-muted-foreground">
            {steps.map((s, i) => (
              <li key={i}>
                <StepText text={s} />
              </li>
            ))}
          </ol>
        )}

        {tab === 'filezilla' && <p className="text-xs text-muted-foreground">{FILEZILLA_NOTE}</p>}
      </div>

      <div className="space-y-1.5 text-[11px] text-muted-foreground">
        {privateAddress && (
          <p className="flex items-start gap-1.5 text-amber-700 dark:text-amber-400">
            <Wifi className="mt-0.5 h-3 w-3 shrink-0" />
            <span>{VPN_NOTE}</span>
          </p>
        )}
        <p className="flex items-start gap-1.5">
          <Clock className="mt-0.5 h-3 w-3 shrink-0" />
          <span>{expiryNote(expiresAt)}</span>
        </p>
        <p className="flex items-start gap-1.5">
          <Info className="mt-0.5 h-3 w-3 shrink-0" />
          <span>{PANEL_NOTE}</span>
        </p>
      </div>
    </section>
  );
}

export default TransferFilesHelp;
