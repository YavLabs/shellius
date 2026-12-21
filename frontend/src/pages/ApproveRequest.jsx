import { useState, useEffect } from 'react';
import { useParams, useSearchParams, Link } from 'react-router-dom';
import { Loader2, CheckCircle2, XCircle, ShieldCheck, LogIn, Upload } from 'lucide-react';
import EnvironmentBadge from '@/components/shared/EnvironmentBadge';
import UserCell from '@/components/shared/UserCell';
import { getApprovalRequest, submitApprovalDecision } from '@/services/approvalService';
import AuthShell from '@/components/auth/AuthShell';
import { UploadRequestedBadge } from '@/components/access-requests/ApprovalCard';
import { useAuth } from '@/context/AuthContext';

function fmtDuration(seconds) {
  const mins = Math.round((seconds || 0) / 60);
  if (mins >= 60) {
    const h = Math.round((mins / 60) * 10) / 10;
    return `${h} hour${h === 1 ? '' : 's'}`;
  }
  return `${mins} minute${mins === 1 ? '' : 's'}`;
}

function ApproveRequest() {
  const { token } = useParams();
  const { isAuthenticated, user } = useAuth();
  const [searchParams] = useSearchParams();
  const intent = searchParams.get('intent'); // 'approve' | 'reject' | null

  const [request, setRequest] = useState(null);
  const [loadError, setLoadError] = useState('');
  const [loading, setLoading] = useState(true);

  const [reason, setReason] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [result, setResult] = useState(null); // { decision, status }
  const [error, setError] = useState('');
  // Production decisions need a session belonging to this approver; the link
  // alone opens the request but cannot decide it.
  const [sessionRequired, setSessionRequired] = useState(false);

  useEffect(() => {
    setLoading(true);
    getApprovalRequest(token)
      .then((data) => setRequest(data))
      .catch((err) => {
        const status = err?.response?.status;
        if (status === 409) setLoadError('This approval link has already been used.');
        else if (status === 410) setLoadError('This approval link has expired.');
        else setLoadError('This approval link is invalid or has expired.');
      })
      .finally(() => setLoading(false));
  }, [token]);

  // opts.allowUpload: true only from "Approve with upload"; any other approve
  // from this page grants download only.
  const decide = async (decision, opts = {}) => {
    setError('');
    if (decision === 'reject' && !reason.trim()) {
      setError('Please provide a reason for rejecting.');
      return;
    }
    setSubmitting(true);
    try {
      const data = await submitApprovalDecision(token, decision, decision === 'reject' ? reason.trim() : undefined, {
        allowUpload: decision === 'approve' && opts.allowUpload === true,
      });
      setResult({ decision, status: data?.status, withUpload: decision === 'approve' && opts.allowUpload === true });
    } catch (err) {
      const status = err?.response?.status;
      if (status === 409) {
        setError('This request has already been handled.');
      } else if (status === 401 && err?.response?.data?.error?.code === 'SESSION_REQUIRED') {
        setSessionRequired(true);
        setError('');
      } else {
        setError(err?.response?.data?.error?.message || err.message || 'Failed to submit decision.');
      }
    } finally {
      setSubmitting(false);
    }
  };

  const env = request?.server?.environment;
  // The approval page is public, so the sign-in round trip has to come back
  // here. Login only honours same-origin relative paths.
  const signInHref = `/login?redirect=${encodeURIComponent(`/approve/${token}`)}`;
  // Signed in as somebody is not enough — it has to be this approver, which is
  // also what the server checks. Comparing the addresses is sufficient here;
  // the decision itself is authorised server-side, not by this flag.
  const signedInAsApprover =
    isAuthenticated &&
    !!user?.email &&
    !!request?.approver?.email &&
    user.email.toLowerCase() === request.approver.email.toLowerCase();
  const needsSignIn = sessionRequired || (!!request?.requiresSession && !signedInAsApprover);

  return (
    <AuthShell>
      <div className="w-full max-w-md">
        <div className="mb-6 text-center">
          <h1 className="text-3xl font-semibold">Access request approval</h1>
        </div>

        <div className="rounded-lg border border-border bg-card p-6 shadow-sm">
          {loading && (
            <div className="flex items-center justify-center py-8">
              <Loader2 className="h-6 w-6 animate-spin text-muted-foreground" />
            </div>
          )}

          {!loading && loadError && (
            <div className="space-y-4">
              <div className="rounded-md border border-destructive/50 bg-destructive/10 px-3 py-2 text-sm text-destructive">
                {loadError}
              </div>
              <p className="text-center text-sm text-muted-foreground">
                <Link to="/login" className="text-primary underline-offset-4 hover:underline">
                  Go to sign in
                </Link>
              </p>
            </div>
          )}

          {!loading && !loadError && result && (
            <div className="space-y-4 text-center py-2">
              {result.decision === 'approve' ? (
                <CheckCircle2 className="mx-auto h-12 w-12 text-emerald-500" />
              ) : (
                <XCircle className="mx-auto h-12 w-12 text-destructive" />
              )}
              <p className="text-base font-semibold text-foreground">
                Request {result.decision === 'approve' ? (result.withUpload ? 'approved with upload' : 'approved') : 'rejected'}
              </p>
              <p className="text-sm text-muted-foreground">
                The requester has been notified. You can close this page.
              </p>
            </div>
          )}

          {!loading && !loadError && !result && request && (
            <div className="space-y-5">
              {request.status !== 'PENDING' ? (
                <div className="rounded-md border border-amber-500/40 bg-amber-500/10 px-3 py-2 text-sm text-amber-700 dark:text-amber-300">
                  This request is no longer pending (status: {request.status}). No action needed.
                </div>
              ) : (
                <>
                  {needsSignIn ? (
                    <div className="rounded-md border border-amber-500/40 bg-amber-500/10 px-3 py-2 text-sm text-amber-700 dark:text-amber-300">
                      <div className="flex items-center gap-2 font-medium">
                        <ShieldCheck className="h-4 w-4 shrink-0" />
                        This is a production server
                      </div>
                      <p className="mt-1">
                        Approving production access needs you signed in as this approver — an emailed link on its own
                        isn&apos;t enough, because anyone holding it could use it.
                      </p>
                      <Link
                        to={signInHref}
                        className="mt-2 inline-flex items-center gap-1.5 font-medium text-primary underline-offset-4 hover:underline"
                      >
                        <LogIn className="h-3.5 w-3.5" />
                        Sign in to continue
                      </Link>
                    </div>
                  ) : (
                    <div className="flex items-center gap-2 text-sm text-muted-foreground">
                      <ShieldCheck className="h-4 w-4" />
                      Review the request below, then approve or reject. No sign-in required.
                    </div>
                  )}

                  <div className="rounded-md border border-border bg-muted/30 px-4 py-3 text-sm space-y-1.5">
                    <div className="flex items-center gap-2">
                      <span className="text-muted-foreground">Requester:</span>{' '}
                      <UserCell user={request.requester} fallback="Unknown" />
                    </div>
                    <div>
                      <span className="text-muted-foreground">Server:</span>{' '}
                      <span className="font-medium text-foreground">
                        {request.server?.displayName || request.server?.hostname}
                      </span>{' '}
                      {request.server?.displayName &&
                        request.server?.hostname &&
                        request.server.displayName !== request.server.hostname && (
                          <span className="text-xs text-muted-foreground">({request.server.hostname})</span>
                        )}{' '}
                      {env && <EnvironmentBadge environment={env} className="ml-1" />}
                    </div>
                    <div>
                      <span className="text-muted-foreground">Login as:</span>{' '}
                      <span className="font-mono text-foreground">{request.requestedPrincipal}</span>
                    </div>
                    <div>
                      <span className="text-muted-foreground">Duration:</span>{' '}
                      <span className="text-foreground">{fmtDuration(request.requestedDuration)}</span>
                    </div>
                    <div>
                      <span className="text-muted-foreground">Reason:</span>{' '}
                      <span className="text-foreground">{request.reason}</span>
                    </div>
                    {request.fileUploadRequested && (
                      <div className="space-y-1 pt-1">
                        <UploadRequestedBadge />
                        <p className="text-xs text-muted-foreground">
                          The requester also asked to upload files. Choose whether to allow it: without upload, the
                          session can browse and download only. A policy set to Full file transfer always allows
                          upload.
                        </p>
                      </div>
                    )}
                  </div>

                  <div>
                    <label className="mb-1.5 block text-sm font-medium text-foreground">
                      Reason {intent === 'reject' ? '(required to reject)' : '(optional)'}
                    </label>
                    <textarea
                      value={reason}
                      onChange={(e) => setReason(e.target.value)}
                      rows={2}
                      placeholder="Add a note for the requester…"
                      className="w-full rounded-md border border-input bg-background px-3 py-2 text-sm text-foreground placeholder:text-muted-foreground focus:outline-none focus:ring-2 focus:ring-ring"
                    />
                  </div>

                  {error && (
                    <div className="rounded-md border border-destructive/50 bg-destructive/10 px-3 py-2 text-sm text-destructive">
                      {error}
                    </div>
                  )}

                  <div className="flex flex-wrap gap-2">
                    <button
                      onClick={() => decide('approve')}
                      disabled={submitting || needsSignIn}
                      className="flex h-9 flex-1 items-center justify-center gap-1.5 rounded-md bg-emerald-600 px-3 text-sm font-medium text-white transition-colors hover:bg-emerald-700 disabled:cursor-not-allowed disabled:opacity-50"
                    >
                      {submitting ? <Loader2 className="h-4 w-4 animate-spin" /> : <CheckCircle2 className="h-4 w-4" />}
                      {request.fileUploadRequested ? 'Approve without upload' : 'Approve'}
                    </button>
                    {request.fileUploadRequested && (
                      <button
                        onClick={() => decide('approve', { allowUpload: true })}
                        disabled={submitting || needsSignIn}
                        className="flex h-9 flex-1 items-center justify-center gap-1.5 rounded-md border border-emerald-600/50 px-3 text-sm font-medium text-emerald-700 transition-colors hover:bg-emerald-600/10 disabled:cursor-not-allowed disabled:opacity-50 dark:text-emerald-400"
                      >
                        {submitting ? <Loader2 className="h-4 w-4 animate-spin" /> : <Upload className="h-4 w-4" />}
                        Approve with upload
                      </button>
                    )}
                    <button
                      onClick={() => decide('reject')}
                      disabled={submitting || needsSignIn}
                      className="flex h-9 flex-1 items-center justify-center gap-1.5 rounded-md bg-destructive text-sm font-medium text-destructive-foreground transition-colors hover:bg-destructive/90 disabled:cursor-not-allowed disabled:opacity-50"
                    >
                      {submitting ? <Loader2 className="h-4 w-4 animate-spin" /> : <XCircle className="h-4 w-4" />}
                      Reject
                    </button>
                  </div>
                </>
              )}
            </div>
          )}
        </div>
      </div>
    </AuthShell>
  );
}

export default ApproveRequest;
