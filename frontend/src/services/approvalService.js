import api from './api';

// Public (no-login) one-click approval endpoints — the token is the credential.
export const getApprovalRequest = (token) =>
  api.get(`/approvals/${token}`).then((r) => r.data?.data?.request ?? r.data?.data ?? r.data);

// `allowUpload: true` is the explicit "Approve with upload"; without it an
// approval from the link grants download only.
export const submitApprovalDecision = (token, decision, reason, { allowUpload } = {}) =>
  api
    .post(`/approvals/${token}`, {
      decision,
      ...(reason ? { reason } : {}),
      ...(decision === 'approve' && allowUpload === true ? { allowUpload: true } : {}),
    })
    .then((r) => r.data?.data ?? r.data);
