import { useEffect, useMemo, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { ChevronDown, ChevronRight, Clock, Loader2, AlertTriangle, Lock, Building2 } from 'lucide-react';
import Modal from '@/components/shared/Modal';
import { Button } from '@/components/ui/button';
import PasswordInput from '@/components/ui/PasswordInput';
import SearchableSelect from '@/components/ui/SearchableSelect';
import { SwitchField } from '@/components/ui/switch';
import PrivateKeyInput from '@/components/keystore/PrivateKeyInput';
import SaveServerFields from './SaveServerFields';
import { createQuickConnectTicket, saveQuickConnectServer, getHistory } from '@/services/quickConnectService';
import { listCredentials } from '@/services/keystoreService';
import { createVaultHost } from '@/services/vaultService';
import { useAuth } from '@/context/AuthContext';
import { useTerminalWorkspace } from '@/context/TerminalWorkspaceContext';
import { useQuickConnect } from '@/context/QuickConnectContext';

const AUTH_TABS = [
  { value: 'password', label: 'Password' },
  { value: 'key', label: 'Private key' },
  { value: 'credential', label: 'Saved identity' },
];

const inputCls =
  'h-9 w-full rounded-md border border-input bg-background px-3 text-sm text-foreground placeholder:text-muted-foreground focus:outline-none focus:ring-2 focus:ring-ring';
const labelCls = 'mb-1.5 block text-sm font-medium text-foreground';

// Splits a pasted "user@host:port" string into its parts. Returns null
// pieces for anything not present so callers can merge with existing state.
function parseHostPaste(raw) {
  let rest = raw.trim();
  let user = null;
  let port = null;
  const atIdx = rest.lastIndexOf('@');
  if (atIdx > -1) {
    user = rest.slice(0, atIdx);
    rest = rest.slice(atIdx + 1);
  }
  const colonIdx = rest.lastIndexOf(':');
  if (colonIdx > -1 && /^\d+$/.test(rest.slice(colonIdx + 1))) {
    port = rest.slice(colonIdx + 1);
    rest = rest.slice(0, colonIdx);
  }
  return { host: rest || null, user, port };
}

function QuickConnectModal({ open, onClose, prefill }) {
  const navigate = useNavigate();
  const { can, user } = useAuth();
  const { canUseStoredIdentity, canUsePersonalIdentity } = useQuickConnect();
  const { openTab, reconnectTab, tabs } = useTerminalWorkspace();
  // What this role may do here (the API enforces the same rules):
  const canBindIdentity = can('servers.manage_credentials');
  const canCreateIdentity = canBindIdentity && can('keystore.manage');
  const canSaveServer = can('quick_connect.save_server');
  // "Save to My hosts" — separate permission + org switch from Quick
  // Connect's own settings (docs/personal-vault.md).
  const vaultFeatureOn = user?.features?.personalVault !== false;
  const canSaveHost = can('vault.hosts') && vaultFeatureOn;
  const authTabs = AUTH_TABS.filter((t) => t.value !== 'credential' || canUseStoredIdentity || canUsePersonalIdentity);
  const defaultIdentityMode = canBindIdentity ? 'existing' : 'none';

  const [host, setHost] = useState('');
  const [port, setPort] = useState('22');
  const [username, setUsername] = useState('');
  const [authTab, setAuthTab] = useState('password');

  const [password, setPassword] = useState('');
  const [privateKey, setPrivateKey] = useState('');
  const [keyPassphrase, setKeyPassphrase] = useState('');
  const [keyAlsoPassword, setKeyAlsoPassword] = useState('');
  const [credentialId, setCredentialId] = useState('');
  const [identities, setIdentities] = useState([]); // org identities — also used by "save as server"
  const [personalIdentities, setPersonalIdentities] = useState([]); // caller's own — "Mine"

  const [advancedOpen, setAdvancedOpen] = useState(false);
  const [expectedHostKey, setExpectedHostKey] = useState('');

  const [saveOn, setSaveOn] = useState(false);
  const [saveValues, setSaveValues] = useState({ identityMode: defaultIdentityMode, environment: 'dev' });

  // "Save to My hosts" — separate from "Save as server"; the two are
  // mutually exclusive (one credential, one destination at a time).
  const [saveHostOn, setSaveHostOn] = useState(false);
  const [hostName, setHostName] = useState('');
  const [hostAlsoSaveIdentity, setHostAlsoSaveIdentity] = useState(false);
  const [hostIdentityName, setHostIdentityName] = useState('');

  const [recent, setRecent] = useState([]);
  const [connecting, setConnecting] = useState(false);
  const [saving, setSaving] = useState(false);
  const [savingHost, setSavingHost] = useState(false);
  const [error, setError] = useState(null); // { message, serverId? }

  useEffect(() => {
    if (!open) return;
    setHost(prefill?.host || '');
    setPort(prefill?.port ? String(prefill.port) : '22');
    setUsername(prefill?.username || '');
    setAuthTab(prefill?.authTab || 'password');
    setPassword('');
    setPrivateKey('');
    setKeyPassphrase('');
    setKeyAlsoPassword('');
    setCredentialId(prefill?.credentialId || '');
    setAdvancedOpen(false);
    setExpectedHostKey('');
    setSaveOn(false);
    setSaveValues({ identityMode: defaultIdentityMode, environment: 'dev' });
    setSaveHostOn(false);
    setHostName('');
    setHostAlsoSaveIdentity(false);
    setHostIdentityName('');
    setError(null);
    getHistory({ limit: 8 })
      .then(setRecent)
      .catch(() => setRecent([]));
    if (can('keystore.view')) {
      listCredentials({ scope: 'org' })
        .then(setIdentities)
        .catch(() => setIdentities([]));
    }
    if (can('vault.use')) {
      listCredentials({ scope: 'personal' })
        .then(setPersonalIdentities)
        .catch(() => setPersonalIdentities([]));
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, prefill]);

  const handleHostPaste = (e) => {
    const text = e.clipboardData?.getData('text');
    if (!text || (!text.includes('@') && !text.includes(':'))) return;
    const parsed = parseHostPaste(text);
    if (parsed.host && (parsed.user || parsed.port)) {
      e.preventDefault();
      setHost(parsed.host);
      if (parsed.user) setUsername(parsed.user);
      if (parsed.port) setPort(parsed.port);
    }
  };

  const applyRecent = (r) => {
    setHost(r.host);
    setPort(String(r.port || 22));
    setUsername(r.username || '');
    if (r.authType === 'credential' && r.credential) {
      setAuthTab('credential');
      setCredentialId(r.credential.id);
    } else if (r.authType === 'key') {
      setAuthTab('key');
    } else {
      setAuthTab('password');
    }
  };

  const buildAuth = () => {
    if (authTab === 'password') return { type: 'password', password };
    if (authTab === 'key') {
      return {
        type: 'key',
        privateKey: privateKey.trim(),
        passphrase: keyPassphrase || undefined,
        password: keyAlsoPassword || undefined,
      };
    }
    return { type: 'credential', credentialId };
  };

  const canConnect = useMemo(() => {
    if (!host.trim()) return false;
    if (authTab === 'password') return !!username.trim() && !!password;
    if (authTab === 'key') return !!username.trim() && !!privateKey.trim();
    return !!credentialId; // username may be inferred from identity
  }, [host, authTab, username, password, privateKey, credentialId]);

  // Axios timeouts carry no server message — say what happened instead.
  const errorMessage = (err, fallback) =>
    err.code === 'ECONNABORTED'
      ? 'The server took too long to respond. Check that the host is reachable, then try again.'
      : err.response?.data?.error?.message || err.message || fallback;

  const doConnect = async () => {
    setError(null);
    setConnecting(true);
    try {
      const resp = await createQuickConnectTicket({
        host: host.trim(),
        port: Number(port) || 22,
        username: username.trim() || undefined,
        auth: buildAuth(),
        expectedHostKey: expectedHostKey.trim() || undefined,
      });
      const label = `${username.trim() || 'user'}@${host.trim()}`;
      // Opened from the Files page: hand the ticket back instead of opening a
      // terminal tab (it becomes a Files session there).
      if (typeof prefill?.onTicket === 'function') {
        onClose();
        prefill.onTicket({ ticket: resp.ticket, label, host: host.trim(), username: username.trim() });
        return;
      }
      // Opened from a tab's recovery card ("Quick Connect again"): reconnect in
      // that same tab so it keeps its place and split.
      const replaceTabId = prefill?.replaceTabId;
      if (replaceTabId && tabs.some((t) => t.id === replaceTabId)) {
        reconnectTab(replaceTabId, { ticket: resp.ticket }, { label, host: host.trim(), username: username.trim() });
        navigate('/terminals');
      } else {
        openTab({ ticket: resp.ticket }, { label, host: host.trim(), username: username.trim(), focus: true });
      }
      onClose();
    } catch (err) {
      const code = err.response?.data?.error?.code;
      if (code === 'PROD_HOST_REQUIRES_APPROVAL') {
        setError({
          message:
            err.response?.data?.error?.message ||
            'This host matches a production server and requires the access-request flow.',
          serverId:
            err.response?.data?.error?.serverId || err.response?.data?.error?.details?.serverId,
        });
      } else if (code === 'TARGET_NOT_ALLOWED') {
        setError({
          message:
            err.response?.data?.error?.message ||
            "This address can't be targeted — loopback, link-local and cloud metadata addresses are blocked.",
        });
      } else {
        setError({ message: errorMessage(err, 'Failed to connect') });
      }
    } finally {
      setConnecting(false);
    }
  };

  const doSave = async (thenConnect) => {
    setError(null);
    setSaving(true);
    try {
      const payload = {
        host: host.trim(),
        port: Number(port) || 22,
        username: username.trim(),
        hostname: saveValues.hostname?.trim() || host.trim(),
        displayName: saveValues.displayName?.trim() || undefined,
        customerId: saveValues.customerId,
        environment: saveValues.environment || 'dev',
        description: saveValues.description?.trim() || undefined,
        hostKeyFingerprint: expectedHostKey.trim() || undefined,
      };
      if (saveValues.identityMode === 'existing') {
        payload.identity = { mode: 'existing', credentialId: saveValues.identityId };
      } else if (saveValues.identityMode === 'new' && canCreateIdentity) {
        payload.identity = { mode: 'new', name: saveValues.newIdentityName?.trim(), auth: buildAuth() };
      } else {
        payload.identity = { mode: 'none' };
      }
      await saveQuickConnectServer(payload);
      if (thenConnect) {
        await doConnect();
      } else {
        onClose();
      }
    } catch (err) {
      setError({ message: errorMessage(err, 'Failed to save server') });
    } finally {
      setSaving(false);
    }
  };

  const doSaveHost = async (thenConnect) => {
    setError(null);
    setSavingHost(true);
    try {
      const payload = {
        name: hostName.trim(),
        host: host.trim(),
        port: Number(port) || 22,
        username: username.trim() || undefined,
      };
      if (authTab === 'credential') {
        payload.credentialId = credentialId;
      } else if (hostAlsoSaveIdentity) {
        payload.newIdentity = { name: hostIdentityName.trim(), auth: buildAuth() };
      }
      await createVaultHost(payload);
      if (thenConnect) {
        await doConnect();
      } else {
        onClose();
      }
    } catch (err) {
      setError({ message: errorMessage(err, 'Failed to save to My hosts') });
    } finally {
      setSavingHost(false);
    }
  };

  const busy = connecting || saving || savingHost;

  // "Mine" first, then organization identities — used by the "Saved
  // identity" auth tab (docs/personal-vault.md: personal identities need
  // vault.use, org identities need quick_connect.use_stored_identity).
  const combinedIdentityOptions = [
    ...personalIdentities.map((c) => ({ value: c.id, label: c.name, sublabel: c.username, scope: 'personal' })),
    ...identities.map((c) => ({ value: c.id, label: c.name, sublabel: c.username, scope: 'org' })),
  ];

  return (
    <Modal open={open} onClose={onClose} title="Quick Connect" size="md">
      <div className="space-y-4">
        {error && (
          <div className="flex items-start gap-2 rounded-md border border-destructive/50 bg-destructive/10 px-3 py-2 text-sm text-destructive">
            <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
            <div>
              <p>{error.message}</p>
              {error.serverId && (
                <button
                  type="button"
                  onClick={() => {
                    onClose();
                    navigate(`/servers/${error.serverId}`);
                  }}
                  className="mt-1 text-xs font-medium underline"
                >
                  View server details
                </button>
              )}
            </div>
          </div>
        )}

        {recent.length > 0 && (
          <div>
            <p className="mb-1.5 flex items-center gap-1 text-xs font-medium text-muted-foreground">
              <Clock className="h-3 w-3" /> Recent
            </p>
            <div className="flex flex-wrap gap-1.5">
              {recent.map((r) => (
                <button
                  key={r.id}
                  type="button"
                  onClick={() => applyRecent(r)}
                  className="inline-flex items-center gap-1.5 rounded-full border border-border bg-muted/40 px-2.5 py-1 font-mono text-xs text-foreground hover:bg-accent"
                >
                  <span
                    className={`h-1.5 w-1.5 shrink-0 rounded-full ${
                      r.lastStatus === 'connected' ? 'bg-emerald-500' : 'bg-red-500'
                    }`}
                  />
                  {r.username ? `${r.username}@` : ''}
                  {r.host}
                  {r.port && r.port !== 22 ? `:${r.port}` : ''}
                </button>
              ))}
            </div>
          </div>
        )}

        <div className="grid grid-cols-3 gap-3">
          <div className="col-span-2">
            <label className={labelCls}>
              Host <span className="text-destructive">*</span>
            </label>
            <input
              className={`${inputCls} font-mono`}
              value={host}
              onChange={(e) => setHost(e.target.value)}
              onPaste={handleHostPaste}
              placeholder="user@host:port or host"
              autoComplete="off"
              spellCheck={false}
            />
          </div>
          <div>
            <label className={labelCls}>Port</label>
            <input
              className={inputCls}
              value={port}
              onChange={(e) => setPort(e.target.value)}
              placeholder="22"
              inputMode="numeric"
            />
          </div>
        </div>

        <div>
          <label className={labelCls}>
            Username{' '}
            {authTab === 'credential' && (
              <span className="font-normal text-muted-foreground">(optional — from identity)</span>
            )}
          </label>
          <input
            className={inputCls}
            value={username}
            onChange={(e) => setUsername(e.target.value)}
            placeholder="root"
            autoComplete="off"
          />
        </div>

        <div>
          <div className="flex gap-4 border-b border-border">
            {authTabs.map((t) => (
              <button
                key={t.value}
                type="button"
                onClick={() => setAuthTab(t.value)}
                className={`px-1 pb-2 text-sm font-medium transition-colors ${
                  authTab === t.value
                    ? 'border-b-2 border-primary text-foreground'
                    : 'text-muted-foreground hover:text-foreground'
                }`}
              >
                {t.label}
              </button>
            ))}
          </div>

          <div className="pt-3">
            {authTab === 'password' && (
              <PasswordInput
                className={inputCls}
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                placeholder="Password"
                autoComplete="off"
              />
            )}
            {authTab === 'key' && (
              <div className="space-y-3">
                <PrivateKeyInput
                  privateKey={privateKey}
                  onPrivateKeyChange={setPrivateKey}
                  passphrase={keyPassphrase}
                  onPassphraseChange={setKeyPassphrase}
                  rows={4}
                  showHint={false}
                />
                <div>
                  <label className={labelCls}>
                    Also send a password{' '}
                    <span className="font-normal text-muted-foreground">
                      (optional — for servers requiring both a key and a password)
                    </span>
                  </label>
                  <PasswordInput
                    className={inputCls}
                    value={keyAlsoPassword}
                    onChange={(e) => setKeyAlsoPassword(e.target.value)}
                    placeholder="Password"
                    autoComplete="off"
                  />
                </div>
              </div>
            )}
            {authTab === 'credential' && (
              <SearchableSelect
                value={credentialId}
                onChange={(v) => {
                  setCredentialId(v);
                  const id = [...personalIdentities, ...identities].find((c) => c.id === v);
                  if (id?.username && !username) setUsername(id.username);
                }}
                options={combinedIdentityOptions}
                placeholder="Select a saved identity..."
                clearable={false}
                renderOption={(o) => (
                  <span className="flex items-center gap-2">
                    {o.scope === 'personal' ? (
                      <Lock className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
                    ) : (
                      <Building2 className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
                    )}
                    <span className="min-w-0 flex-1">
                      <span className="block truncate text-foreground">{o.label}</span>
                      <span className="block truncate font-mono text-[11px] text-muted-foreground">
                        {o.scope === 'personal' ? 'Mine · ' : ''}
                        {o.sublabel}
                      </span>
                    </span>
                  </span>
                )}
              />
            )}
          </div>
        </div>

        <div>
          <button
            type="button"
            onClick={() => setAdvancedOpen((o) => !o)}
            className="flex items-center gap-1 text-xs font-medium text-muted-foreground hover:text-foreground"
          >
            {advancedOpen ? <ChevronDown className="h-3.5 w-3.5" /> : <ChevronRight className="h-3.5 w-3.5" />}
            Advanced
          </button>
          {advancedOpen && (
            <div className="mt-2">
              <label className={labelCls}>Expected host key fingerprint</label>
              <input
                className={`${inputCls} font-mono`}
                value={expectedHostKey}
                onChange={(e) => setExpectedHostKey(e.target.value)}
                placeholder="SHA256:..."
              />
            </div>
          )}
        </div>

        {canSaveServer && (
          <SwitchField
            label="Save as server"
            description="Add it to the shared server inventory."
            checked={saveOn}
            onCheckedChange={(v) => {
              setSaveOn(v);
              if (v) setSaveHostOn(false);
            }}
          />
        )}

        {saveOn && canSaveServer && (
          <SaveServerFields
            values={saveValues}
            onChange={setSaveValues}
            identities={identities}
            canCreateIdentity={canCreateIdentity}
            identityModes={canBindIdentity ? ['existing', 'new', 'none'] : ['none']}
          />
        )}

        {canSaveHost && !saveOn && (
          <SwitchField
            label="Save to My hosts"
            description="Private — only you can see it."
            checked={saveHostOn}
            onCheckedChange={setSaveHostOn}
          />
        )}

        {saveHostOn && canSaveHost && (
          <div className="space-y-3 rounded-md border border-border p-3">
            <div>
              <label className={labelCls}>
                Name <span className="text-destructive">*</span>
              </label>
              <input
                className={inputCls}
                value={hostName}
                onChange={(e) => setHostName(e.target.value)}
                placeholder="home-lab"
              />
            </div>
            {authTab !== 'credential' && (
              <div>
                <SwitchField
                  label="Also save as a private identity"
                  description={`Keeps this ${authTab === 'password' ? 'password' : keyAlsoPassword ? 'key and password' : 'key'} for next time.`}
                  checked={hostAlsoSaveIdentity}
                  onCheckedChange={setHostAlsoSaveIdentity}
                />
                {hostAlsoSaveIdentity && (
                  <input
                    className={`${inputCls} mt-2`}
                    value={hostIdentityName}
                    onChange={(e) => setHostIdentityName(e.target.value)}
                    placeholder="Identity name"
                  />
                )}
              </div>
            )}
          </div>
        )}

        <div data-sheet-footer className="flex justify-end gap-2 pt-1">
          <Button type="button" variant="outline" onClick={onClose}>
            Cancel
          </Button>
          {saveOn ? (
            <>
              <Button type="button" variant="outline" disabled={busy} onClick={() => doSave(false)}>
                {saving ? <Loader2 className="h-4 w-4 animate-spin" /> : 'Save only'}
              </Button>
              <Button type="button" disabled={!canConnect || busy} onClick={() => doSave(true)}>
                {busy ? <Loader2 className="h-4 w-4 animate-spin" /> : 'Save & Connect'}
              </Button>
            </>
          ) : saveHostOn ? (
            <>
              <Button
                type="button"
                variant="outline"
                disabled={busy || !hostName.trim()}
                onClick={() => doSaveHost(false)}
              >
                {savingHost ? <Loader2 className="h-4 w-4 animate-spin" /> : 'Save only'}
              </Button>
              <Button type="button" disabled={!canConnect || !hostName.trim() || busy} onClick={() => doSaveHost(true)}>
                {busy ? <Loader2 className="h-4 w-4 animate-spin" /> : 'Save & Connect'}
              </Button>
            </>
          ) : (
            <Button type="button" disabled={!canConnect || busy} onClick={doConnect}>
              {connecting ? <Loader2 className="h-4 w-4 animate-spin" /> : 'Connect'}
            </Button>
          )}
        </div>
      </div>
    </Modal>
  );
}

export default QuickConnectModal;
