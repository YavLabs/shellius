import { useState, useEffect, useCallback } from 'react';
import { Loader2 } from 'lucide-react';
import Modal from '@/components/shared/Modal';
import EnvironmentBadge from '@/components/shared/EnvironmentBadge';
import { createAccessRequest, getAccessIntent } from '@/services/accessRequestService';
import { listServers } from '@/services/serverService';
import { isServerOnboarded } from '@/lib/serverStatus';
import { useAuth } from '@/context/AuthContext';
import { LINUX_USER_RE, defaultPrincipal } from '@/utils/principal';
import PrivateIPWarning from '@/components/servers/PrivateIPWarning';
import SearchableSelect from '@/components/ui/SearchableSelect';
import { Checkbox } from '@/components/ui/checkbox';
import { uploadCheckboxState } from '@/lib/fileTransfer';

const DURATION_UNITS = [
  { label: 'minutes', value: 'minutes', factor: 60 },
  { label: 'hours', value: 'hours', factor: 3600 },
];

function toSeconds(amount, unit) {
  const u = DURATION_UNITS.find((u) => u.value === unit);
  return Math.floor(Number(amount) * (u?.factor ?? 60));
}

const inputCls =
  'w-full rounded-md border border-input bg-background px-3 py-2 text-sm text-foreground placeholder:text-muted-foreground focus:outline-none focus:ring-2 focus:ring-ring disabled:opacity-50';
const labelCls = 'block text-xs font-medium text-muted-foreground mb-1';

/**
 * Access types (2.2.0-files-page.md "Files-only access"). FILES_ONLY
 * certificates carry `force-command=internal-sftp`, so even native tools get
 * SFTP and nothing else.
 */
const ACCESS_TYPES = [
  { value: 'FILES_ONLY', label: 'Files only (no shell)', help: 'SFTP only: browse, download and (if granted) upload. No terminal.' },
  { value: 'SHELL', label: 'Shell and files', help: 'A full terminal session, plus file transfer as the policy allows.' },
];

/**
 * `filesPage`: opened from the Files page — SSH only, and the access-type
 * choice is shown with "Files only" selected by default. The choice is also
 * shown (locked to Files only) whenever the matched policy forces it
 * (intent `filesOnlyForced`).
 */
function RequestForm({ open, onClose, onSuccess, initialServerId = '', filesPage = false }) {
  const { user } = useAuth();

  const [servers, setServers] = useState([]);
  const [loadingServers, setLoadingServers] = useState(false);
  const [loadingIntent, setLoadingIntent] = useState(false);

  const [serverId, setServerId] = useState('');
  const [reason, setReason] = useState('');
  const [durationAmount, setDurationAmount] = useState('1');
  const [durationUnit, setDurationUnit] = useState('hours');
  const [principal, setPrincipal] = useState('');
  const [protocol, setProtocol] = useState('SSH');
  // The matched policy's FileTransferPolicy (from the intent) decides whether
  // "I need to upload files" is offered — see uploadCheckboxState().
  const [intentFileTransfer, setIntentFileTransfer] = useState(null);
  const [uploadRequested, setUploadRequested] = useState(false);
  const [accessType, setAccessType] = useState(filesPage ? 'FILES_ONLY' : 'SHELL');
  const [filesOnlyForced, setFilesOnlyForced] = useState(false);

  const [submitting, setSubmitting] = useState(false);

  const selectedServer = servers.find((s) => s.id === serverId);
  const isRdp = protocol === 'RDP';
  const [error, setError] = useState('');

  const fetchServers = useCallback(async () => {
    setLoadingServers(true);
    try {
      const data = await listServers({ pageSize: 100 });
      const items = data?.items || data || [];
      // Only onboarded servers can be requested — hide the rest.
      setServers(items.filter(isServerOnboarded));
    } catch {
      setServers([]);
    } finally {
      setLoadingServers(false);
    }
  }, []);

  useEffect(() => {
    if (open) {
      fetchServers();
      setServerId(initialServerId || '');
      setReason('');
      setDurationAmount('1');
      setDurationUnit('hours');
      setPrincipal(defaultPrincipal(user));
      setProtocol('SSH');
      setIntentFileTransfer(null);
      setUploadRequested(false);
      setAccessType(filesPage ? 'FILES_ONLY' : 'SHELL');
      setFilesOnlyForced(false);
      setError('');
    }
  }, [open, fetchServers, user, initialServerId, filesPage]);

  // Whenever the selected server changes, fetch the access-intent so we
  // can preload a JIT-aware principal and the right protocol. This is
  // what makes the Request Access button on the Servers page behave
  // intelligently (pre-selects the server + the JIT principal if any).
  useEffect(() => {
    if (!open || !serverId) return undefined;
    let cancelled = false;
    setLoadingIntent(true);
    setIntentFileTransfer(null);
    setUploadRequested(false);
    setFilesOnlyForced(false);
    getAccessIntent(serverId)
      .then((intent) => {
        if (cancelled || !intent) return;
        setIntentFileTransfer(intent.fileTransfer ?? null);
        if (intent.filesOnlyForced) {
          setFilesOnlyForced(true);
          setAccessType('FILES_ONLY');
        }
        if (intent.preferredPrincipal) setPrincipal(intent.preferredPrincipal);
        if (intent.protocol === 'SSH' || (intent.protocol === 'RDP' && !filesPage)) {
          setProtocol(intent.protocol);
        }
      })
      .catch(() => {
        // Non-fatal — fall back to the static default already set.
      })
      .finally(() => {
        if (!cancelled) setLoadingIntent(false);
      });
    return () => {
      cancelled = true;
    };
  }, [open, serverId, filesPage]);

  // RDP uses the server's configured RDP account (injected by the gateway), not
  // an SSH/Linux principal — prefill it and don't apply Linux-username rules.
  useEffect(() => {
    if (isRdp) setPrincipal(selectedServer?.rdpUsername || 'Administrator');
  }, [isRdp, serverId]); // eslint-disable-line react-hooks/exhaustive-deps

  // File transfer is SSH only (no RDP file transfer in 2.2.0).
  const uploadOption = isRdp ? uploadCheckboxState(null) : uploadCheckboxState(intentFileTransfer);
  // Files only is an SSH (SFTP) concept; offered from the Files page, or locked on by policy.
  const showAccessType = !isRdp && (filesPage || filesOnlyForced);

  const handleSubmit = async (e) => {
    e.preventDefault();
    setError('');

    if (!serverId) {
      setError('Please select a server.');
      return;
    }
    if (!reason || reason.trim().length < 10) {
      setError('Reason must be at least 10 characters.');
      return;
    }
    const trimmedPrincipal = principal.trim();
    // SSH principals must be valid Linux usernames; RDP uses the server's RDP
    // account (Windows usernames allow different characters), so skip that rule.
    if (!isRdp && !LINUX_USER_RE.test(trimmedPrincipal)) {
      setError(
        'Principal must be a valid Linux username: lowercase letters, digits, underscore, or hyphen (1-32 chars, must start with a letter or underscore).'
      );
      return;
    }
    if (isRdp && !trimmedPrincipal) {
      setError('An RDP account is required.');
      return;
    }
    if (isRdp && filesOnlyForced) {
      setError('The policy for this server allows files-only access, so RDP is not available on it.');
      return;
    }
    const requestedDuration = toSeconds(durationAmount, durationUnit);
    if (!requestedDuration || requestedDuration <= 0) {
      setError('Enter a valid duration.');
      return;
    }

    setSubmitting(true);
    try {
      const created = await createAccessRequest({
        serverId,
        reason: reason.trim(),
        requestedDuration,
        requestedPrincipal: trimmedPrincipal,
        protocol,
        // Only sent when the option is on screen, so a backend that predates
        // file transfer never sees an unknown field.
        ...(uploadOption.send ? { fileUploadRequested: uploadOption.locked ? !!uploadOption.checked : uploadRequested } : {}),
        // Only sent when the choice is on screen (same reason as above).
        ...(showAccessType ? { accessType: filesOnlyForced ? 'FILES_ONLY' : accessType } : {}),
      });
      // Pass the created row (includes id/status/server) so callers — e.g.
      // the Terminals workspace — can open a request-status tab without a
      // second round trip.
      onSuccess?.(created);
      onClose();
    } catch (err) {
      setError(err.response?.data?.error?.message || err.message || 'Failed to submit request.');
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <Modal open={open} onClose={onClose} title="New Access Request" size="md">
      <form onSubmit={handleSubmit} className="space-y-4">
        {/* Server */}
        <div>
          <label className={labelCls}>Server <span className="text-destructive">*</span></label>
          <SearchableSelect
            value={serverId}
            onChange={(v) => setServerId(v)}
            options={servers.map((s) => ({
              value: s.id,
              label: s.displayName || s.hostname || s.name,
              sublabel: s.hostname,
              environment: s.environment,
            }))}
            placeholder={loadingServers ? 'Loading servers...' : 'Select a server'}
            disabled={loadingServers}
            clearable={false}
          />
          {serverId && (() => {
            const sel = servers.find((s) => s.id === serverId);
            return sel ? (
              <div className="mt-2">
                <PrivateIPWarning ipAddress={sel.ipAddress} />
              </div>
            ) : null;
          })()}
        </div>

        {serverId && loadingIntent ? (
          <div className="flex items-center justify-center gap-2 py-12 text-sm text-muted-foreground">
            <Loader2 className="h-4 w-4 animate-spin" /> Loading access details…
          </div>
        ) : (
          <>
        {/* Protocol (the Files page is SFTP, so SSH only there) */}
        <div className={filesPage ? 'hidden' : undefined}>
          <label className={labelCls}>Protocol</label>
          <div className="flex gap-4">
            {['SSH', 'RDP'].map((p) => (
              <label key={p} className="flex items-center gap-2 cursor-pointer">
                <input
                  type="radio"
                  name="protocol"
                  value={p}
                  checked={protocol === p}
                  onChange={() => setProtocol(p)}
                  className="h-4 w-4 accent-primary"
                />
                <span className="text-sm text-foreground">{p}</span>
              </label>
            ))}
          </div>
        </div>

        {/* Reason */}
        <div>
          <label className={labelCls}>Reason <span className="text-destructive">*</span></label>
          <textarea
            className={`${inputCls} min-h-20 resize-none`}
            value={reason}
            onChange={(e) => setReason(e.target.value)}
            placeholder="Describe why you need access (min 10 characters)..."
            rows={3}
          />
        </div>

        {/* Duration */}
        <div>
          <label className={labelCls}>Duration <span className="text-destructive">*</span></label>
          <div className="flex gap-2">
            <input
              type="number"
              className={`${inputCls} w-24`}
              min="1"
              value={durationAmount}
              onChange={(e) => setDurationAmount(e.target.value)}
            />
            <SearchableSelect
              value={durationUnit}
              onChange={(v) => setDurationUnit(v)}
              options={DURATION_UNITS.map((u) => ({ value: u.value, label: u.label }))}
              searchable={false}
              clearable={false}
            />
          </div>
        </div>

        {/* Principal */}
        <div>
          <label className={labelCls}>
            {isRdp ? 'RDP Account' : 'Requested Principal (SSH username)'}{' '}
            <span className="text-destructive">*</span>
          </label>
          <input
            type="text"
            className={`${inputCls} ${
              !isRdp && principal && !LINUX_USER_RE.test(principal.trim())
                ? 'border-destructive focus:ring-destructive'
                : ''
            }`}
            value={principal}
            onChange={(e) => setPrincipal(e.target.value)}
            placeholder={isRdp ? 'Administrator' : 'ubuntu'}
            autoComplete="off"
            spellCheck={false}
          />
          {isRdp ? (
            <p className="mt-1 text-[11px] text-muted-foreground">
              The Windows/RDP account used to sign in. The gateway injects this
              account&apos;s credentials at connect time.
            </p>
          ) : (
            <p className="mt-1 text-[11px] text-muted-foreground">
              Must match an existing Linux user on the target host. Lowercase
              letters, digits, underscore, or hyphen (1-32 chars).
            </p>
          )}
          {!isRdp && principal && !LINUX_USER_RE.test(principal.trim()) && (
            <p className="mt-1 text-[11px] text-destructive">
              Invalid Linux username — example valid values:{' '}
              <code className="font-mono">ubuntu</code>,{' '}
              <code className="font-mono">ec2-user</code>,{' '}
              <code className="font-mono">yavadmin</code>.
            </p>
          )}
        </div>

        {isRdp && filesOnlyForced && (
          <p className="rounded-md border border-amber-500/30 bg-amber-500/5 px-3 py-2 text-[11px] text-amber-700 dark:text-amber-400">
            The policy for this server allows files-only (SFTP) access. Switch to SSH to request it.
          </p>
        )}

        {showAccessType && (
          <fieldset>
            <legend className={labelCls}>Access type</legend>
            <div className="space-y-2">
              {ACCESS_TYPES.map((t) => {
                const disabled = filesOnlyForced && t.value !== 'FILES_ONLY';
                return (
                  <label key={t.value} className={`flex items-start gap-2 ${disabled ? 'cursor-not-allowed opacity-50' : 'cursor-pointer'}`}>
                    <input
                      type="radio"
                      name="accessType"
                      value={t.value}
                      checked={(filesOnlyForced ? 'FILES_ONLY' : accessType) === t.value}
                      disabled={disabled}
                      onChange={() => setAccessType(t.value)}
                      className="mt-0.5 h-4 w-4 accent-primary"
                    />
                    <span>
                      <span className="block text-sm text-foreground">{t.label}</span>
                      <span className="block text-[11px] text-muted-foreground">{t.help}</span>
                    </span>
                  </label>
                );
              })}
            </div>
            {filesOnlyForced && (
              <p id="access-type-help" className="mt-1 text-[11px] text-muted-foreground">
                The policy for this server allows files-only access.
              </p>
            )}
          </fieldset>
        )}

        {uploadOption.visible && (
          <div>
            <label className={`flex items-start gap-2 ${uploadOption.locked ? 'cursor-not-allowed' : 'cursor-pointer'}`}>
              <Checkbox
                className="mt-0.5"
                checked={uploadOption.locked ? !!uploadOption.checked : uploadRequested}
                disabled={uploadOption.locked}
                onChange={(e) => setUploadRequested(e.target.checked)}
                aria-describedby="upload-requested-help"
              />
              <span className={`text-sm ${uploadOption.locked && !uploadOption.checked ? 'text-muted-foreground' : 'text-foreground'}`}>
                I need to upload files
              </span>
            </label>
            <p id="upload-requested-help" className="mt-1 pl-6 text-[11px] text-muted-foreground">
              {uploadOption.note ||
                'Downloading is always allowed. Tick this to also upload files, from the Files page or the terminal’s Files panel.'}
            </p>
          </div>
        )}
          </>
        )}

        {error && (
          <div className="rounded-md border border-destructive/50 bg-destructive/10 px-3 py-2 text-sm text-destructive">
            {error}
          </div>
        )}

        <div data-sheet-footer className="flex justify-end gap-2 pt-2">
          <button
            type="button"
            onClick={onClose}
            className="rounded-md border border-input bg-background px-4 py-2 text-sm font-medium text-foreground hover:bg-accent"
          >
            Cancel
          </button>
          <button
            type="submit"
            disabled={submitting || (serverId && loadingIntent)}
            className="rounded-md bg-primary px-4 py-2 text-sm font-medium text-primary-foreground hover:bg-primary/90 disabled:opacity-50"
          >
            {submitting ? 'Submitting...' : 'Submit Request'}
          </button>
        </div>
      </form>
    </Modal>
  );
}

export default RequestForm;
