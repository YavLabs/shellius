import { useEffect, useState } from 'react';
import { SectionCard } from '@/components/settings/shared';
import { Button } from '@/components/ui/button';
import { SwitchField } from '@/components/ui/switch';
import SearchableSelect from '@/components/ui/SearchableSelect';
import { useUnsavedChanges } from '@/components/admin/AdminFrameContext';
import { getFileTransferSettings, updateFileTransferSettings } from '@/services/fileTransferService';
import {
  DEFAULT_FILE_TRANSFER_SETTINGS,
  MAX_CHUNK_BYTES,
  MIN_CHUNK_BYTES,
  ORG_FILE_TRANSFER_MODE_OPTIONS,
  formatBytes,
} from '@/lib/fileTransfer';

const GB = 1024 ** 3;
const MB = 1024 ** 2;

const inputCls =
  'h-9 w-full rounded-md border border-input bg-background px-3 text-sm text-foreground focus:outline-none focus:ring-2 focus:ring-ring disabled:opacity-50';
const labelCls = 'mb-1 block text-sm font-medium text-foreground';
const helpCls = 'mt-1 text-xs text-muted-foreground';

// Settings ⇄ the form's friendlier units (GB / MB).
function toForm(s) {
  const v = { ...DEFAULT_FILE_TRANSFER_SETTINGS, ...(s || {}) };
  return {
    enabled: v.enabled !== false,
    maxGb: String(Math.round((v.maxBytes / GB) * 100) / 100),
    chunkMb: String(Math.round(v.chunkBytes / MB)),
    defaultMode: v.defaultMode,
    quickConnectMode: v.quickConnectMode,
    zipMaxFiles: String(v.zipMaxFiles),
  };
}

/** Form → settings body, or { error } for the first invalid field. */
export function fromForm(f) {
  const maxGb = Number(f.maxGb);
  const chunkMb = Number(f.chunkMb);
  const zipMaxFiles = Number(f.zipMaxFiles);
  if (!(maxGb > 0)) return { error: 'Max file size must be more than 0 GB.' };
  if (!Number.isInteger(chunkMb) || chunkMb * MB < MIN_CHUNK_BYTES || chunkMb * MB > MAX_CHUNK_BYTES) {
    return { error: 'Chunk size must be a whole number from 1 to 90 MB.' };
  }
  if (!Number.isInteger(zipMaxFiles) || zipMaxFiles < 1) return { error: 'Zip file limit must be a whole number of at least 1.' };
  return {
    settings: {
      enabled: !!f.enabled,
      maxBytes: Math.round(maxGb * GB),
      chunkBytes: chunkMb * MB,
      defaultMode: f.defaultMode,
      quickConnectMode: f.quickConnectMode,
      zipMaxFiles,
    },
  };
}

const modeOptions = ORG_FILE_TRANSFER_MODE_OPTIONS.map(({ value, label }) => ({ value, label }));

function ModeSelect({ id, label, help, value, onChange, disabled }) {
  return (
    <div>
      <label className={labelCls} htmlFor={id}>
        {label}
      </label>
      <SearchableSelect
        id={id}
        value={value}
        onChange={(v) => v && onChange(v)}
        options={modeOptions}
        searchable={false}
        clearable={false}
        disabled={disabled}
      />
      <p className={helpCls}>{help}</p>
    </div>
  );
}

/**
 * FileTransferSettings — org-wide switch and limits for the web terminal's
 * Files panel (GET/PUT /api/org/file-transfer-settings). Per-server rules
 * live on policies ("File transfer"); these apply on top of them.
 */
function FileTransferSettings() {
  const [form, setForm] = useState(() => toForm(null));
  const [saved, setSaved] = useState(() => toForm(null));
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [notice, setNotice] = useState('');
  const [error, setError] = useState('');

  const dirty = JSON.stringify(form) !== JSON.stringify(saved);
  useUnsavedChanges(!loading && dirty);

  useEffect(() => {
    getFileTransferSettings()
      .then((data) => {
        const f = toForm(data);
        setForm(f);
        setSaved(f);
      })
      .catch((err) => setError(err.response?.data?.error?.message || err.message || 'Failed to load file transfer settings'))
      .finally(() => setLoading(false));
  }, []);

  const set = (key) => (value) => setForm((prev) => ({ ...prev, [key]: value }));

  const save = async () => {
    setError('');
    setNotice('');
    const { settings, error: invalid } = fromForm(form);
    if (invalid) {
      setError(invalid);
      return;
    }
    setSaving(true);
    try {
      const data = await updateFileTransferSettings(settings);
      const f = toForm(data || settings);
      setForm(f);
      setSaved(f);
      setNotice('File transfer settings saved.');
      setTimeout(() => setNotice(''), 3000);
    } catch (err) {
      setError(err.response?.data?.error?.message || err.message || 'Failed to save');
    } finally {
      setSaving(false);
    }
  };

  const description = 'Upload and download in the web terminal’s Files panel. Every transfer is audited.';

  if (loading) {
    return (
      <SectionCard title="File transfer" description={description}>
        <div className="h-10 animate-pulse rounded bg-muted" />
      </SectionCard>
    );
  }

  const off = !form.enabled;
  const chunkPreview = Number(form.chunkMb) > 0 ? formatBytes(Number(form.chunkMb) * MB) : null;

  return (
    <SectionCard title="File transfer" description={description}>
      <div className="space-y-4">
        {error && (
          <div role="alert" className="rounded-md border border-destructive/50 bg-destructive/10 px-3 py-2 text-sm text-destructive">
            {error}
          </div>
        )}
        {notice && (
          <div className="rounded-md border border-emerald-500/40 bg-emerald-500/10 px-3 py-2 text-sm text-emerald-700 dark:text-emerald-300">
            {notice}
          </div>
        )}

        <SwitchField
          bordered
          label="Enable file transfer"
          description="Off = no uploads or downloads anywhere, whatever the policies say. Takes effect on the next file action, including in open sessions."
          checked={form.enabled}
          onCheckedChange={set('enabled')}
        />

        <div className="grid gap-4 sm:grid-cols-3">
          <div>
            <label className={labelCls} htmlFor="ft-max-gb">
              Max file size (GB)
            </label>
            <input
              id="ft-max-gb"
              type="number"
              min="0.01"
              step="any"
              className={inputCls}
              value={form.maxGb}
              onChange={(e) => set('maxGb')(e.target.value)}
              disabled={off}
            />
            <p className={helpCls}>Largest single upload, and the most a zip download may contain.</p>
          </div>
          <div>
            <label className={labelCls} htmlFor="ft-chunk-mb">
              Upload chunk size (MB)
            </label>
            <input
              id="ft-chunk-mb"
              type="number"
              min="1"
              max="90"
              step="1"
              className={inputCls}
              value={form.chunkMb}
              onChange={(e) => set('chunkMb')(e.target.value)}
              disabled={off}
            />
            <p className={helpCls}>
              1–90 MB{chunkPreview ? ` (now ${chunkPreview})` : ''}. Keep it under your proxy’s body limit (Cloudflare: 100 MB).
            </p>
          </div>
          <div>
            <label className={labelCls} htmlFor="ft-zip-max">
              Zip max files
            </label>
            <input
              id="ft-zip-max"
              type="number"
              min="1"
              step="1"
              className={inputCls}
              value={form.zipMaxFiles}
              onChange={(e) => set('zipMaxFiles')(e.target.value)}
              disabled={off}
            />
            <p className={helpCls}>Most files in one “Download as zip”.</p>
          </div>
        </div>

        <div className="grid gap-4 sm:grid-cols-2">
          <ModeSelect
            id="ft-default-mode"
            label="Default mode"
            help="Used when a request matched no policy (policy bypass)."
            value={form.defaultMode}
            onChange={set('defaultMode')}
            disabled={off}
          />
          <ModeSelect
            id="ft-qc-mode"
            label="Quick Connect mode"
            help="Quick Connect sessions have no policy, so this decides."
            value={form.quickConnectMode}
            onChange={set('quickConnectMode')}
            disabled={off}
          />
        </div>

        <div className="pt-1">
          <Button onClick={save} disabled={saving || !dirty}>
            {saving ? 'Saving...' : 'Save changes'}
          </Button>
        </div>
      </div>
    </SectionCard>
  );
}

export default FileTransferSettings;
