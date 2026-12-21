import { useState } from 'react';
import { CheckCircle, XCircle, Upload } from 'lucide-react';
import { reviewAccessRequest } from '@/services/accessRequestService';
import { Badge } from '@/components/ui/badge';

/** "Upload requested" — the requester ticked "I need to upload files". */
export function UploadRequestedBadge({ className }) {
  return (
    <Badge tone="info" icon={Upload} className={className}>
      Upload requested
    </Badge>
  );
}

const inputCls =
  'w-full rounded-md border border-input bg-background px-3 py-2 text-sm text-foreground placeholder:text-muted-foreground focus:outline-none focus:ring-2 focus:ring-ring disabled:opacity-50';
const labelCls = 'block text-xs font-medium text-muted-foreground mb-1';

function ApprovalCard({ request, onRefresh }) {
  const [approvedDuration, setApprovedDuration] = useState('');
  const [deniedReason, setDeniedReason] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState('');

  if (!request || request.status !== 'PENDING') return null;

  const uploadRequested = !!request.fileUploadRequested;

  // With upload requested the choice is always explicit: "Approve with
  // upload" sends allowUpload:true, "Approve without upload" false (contract
  // §3: the backend only honours it for UPLOAD_ON_REQUEST policies).
  const handleDecision = async (decision, opts = {}) => {
    setError('');
    if (decision === 'deny' && !deniedReason.trim()) {
      setError('Please provide a reason for denial.');
      return;
    }
    setSubmitting(true);
    try {
      const body = { decision };
      if (decision === 'approve' && approvedDuration) {
        body.approvedDuration = Number(approvedDuration) * 60; // convert minutes to seconds
      }
      if (decision === 'approve' && uploadRequested) {
        body.allowUpload = opts.allowUpload === true;
      }
      if (decision === 'deny') {
        body.deniedReason = deniedReason.trim();
      }
      await reviewAccessRequest(request.id, body);
      onRefresh?.();
    } catch (err) {
      setError(err.response?.data?.error?.message || err.message || 'Action failed.');
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="mt-4 space-y-4 rounded-lg border border-border p-4">
      <h4 className="text-sm font-semibold text-foreground">Review request</h4>

      {/* Approve */}
      <div className="rounded-md border border-border p-3 space-y-2">
        <p className="text-xs font-medium text-muted-foreground uppercase tracking-wide">Approve</p>
        <div>
          <label className={labelCls}>Approved duration (minutes, leave blank to use requested)</label>
          <input
            type="number"
            className={`${inputCls} w-40`}
            min="1"
            placeholder={String(Math.ceil((request.requestedDuration || 3600) / 60))}
            value={approvedDuration}
            onChange={(e) => setApprovedDuration(e.target.value)}
            disabled={submitting}
          />
        </div>
        {uploadRequested && (
          <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
            <UploadRequestedBadge />
            <span>The requester asked to upload files as well as download them.</span>
          </div>
        )}
        <div className="flex flex-wrap gap-2">
          <button
            onClick={() => handleDecision('approve', { allowUpload: true })}
            disabled={submitting}
            className="flex items-center gap-2 rounded-md bg-emerald-600 px-4 py-2 text-sm font-medium text-white hover:bg-emerald-700 disabled:opacity-50"
          >
            <CheckCircle className="h-4 w-4" />
            {submitting ? 'Processing...' : uploadRequested ? 'Approve with upload' : 'Approve'}
          </button>
          {uploadRequested && (
            <button
              onClick={() => handleDecision('approve', { allowUpload: false })}
              disabled={submitting}
              className="flex items-center gap-2 rounded-md border border-emerald-600/50 px-4 py-2 text-sm font-medium text-emerald-700 hover:bg-emerald-600/10 disabled:opacity-50 dark:text-emerald-400"
            >
              <CheckCircle className="h-4 w-4" />
              Approve without upload
            </button>
          )}
        </div>
        {uploadRequested && (
          <p className="text-[11px] text-muted-foreground">
            Without upload, the session can browse and download files only. A policy set to Full file transfer always
            allows upload.
          </p>
        )}
      </div>

      {/* Deny */}
      <div className="rounded-md border border-destructive/30 p-3 space-y-2">
        <p className="text-xs font-medium text-muted-foreground uppercase tracking-wide">Deny</p>
        <div>
          <label className={labelCls}>Reason for Denial <span className="text-destructive">*</span></label>
          <textarea
            className={`${inputCls} min-h-16 resize-none`}
            rows={2}
            value={deniedReason}
            onChange={(e) => setDeniedReason(e.target.value)}
            placeholder="Explain why this request is being denied..."
            disabled={submitting}
          />
        </div>
        <button
          onClick={() => handleDecision('deny')}
          disabled={submitting}
          className="flex items-center gap-2 rounded-md border border-destructive bg-destructive/10 px-4 py-2 text-sm font-medium text-destructive hover:bg-destructive/20 disabled:opacity-50"
        >
          <XCircle className="h-4 w-4" />
          {submitting ? 'Processing...' : 'Deny'}
        </button>
      </div>

      {error && (
        <div className="rounded-md border border-destructive/50 bg-destructive/10 px-3 py-2 text-sm text-destructive">
          {error}
        </div>
      )}
    </div>
  );
}

export default ApprovalCard;
