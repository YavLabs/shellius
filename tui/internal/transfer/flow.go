package transfer

import (
	"context"
	"errors"
	"fmt"
	"net/url"
	"sort"
	"strings"
	"time"

	"github.com/shellius/tui/internal/api"
	sshpkg "github.com/shellius/tui/internal/ssh"
	"github.com/shellius/tui/internal/tui"
)

// API is the slice of the Shellius client the transfer flow uses.
type API interface {
	ListHosts() ([]api.Host, error)
	ListMyActiveAccessRequests() ([]api.AccessRequest, error)
	GetAccessIntent(serverID string) (api.AccessIntent, error)
	SubmitAccessRequestWithOptions(r api.SubmitRequest) (api.AccessRequest, error)
	GetAccessRequest(id string) (api.AccessRequest, error)
	GetSshCredentials(id string) (api.SshCreds, error)
}

// Prompter is the interactive side of the flow; the CLI implements it on the
// terminal, tests with a stub.
type Prompter interface {
	// Interactive reports whether there is a person at a terminal to ask.
	Interactive() bool
	// Confirm asks a yes/no question, default yes.
	Confirm(question string) bool
	// RequestForm runs the TUI access-request form for host.
	RequestForm(host api.Host, prefill tui.RequestPrefill) (tui.FormResult, error)
	// Infof prints a progress line (to stderr).
	Infof(format string, args ...interface{})
}

// Options configure Acquire.
type Options struct {
	// HostQuery names the Shellius host (display name, hostname or id).
	HostQuery string
	// User is an optional `user@` the command line gave; preferred when
	// choosing between grants and used as the principal for a new request.
	User string
	// Upload sets fileUploadRequested on a new request.
	Upload bool
	// FilesOnly asks for files-only (SFTP-only) access on a new request.
	FilesOnly bool
	// Reason, when set, submits a new request without the interactive form.
	Reason string
	// Duration of a new request; 0 = one hour.
	Duration time.Duration
	// ServerURL is the Shellius web URL, for the web-terminal pointer.
	ServerURL string
	// PollInterval between approval checks; 0 = 3 s (the TUI's cadence).
	PollInterval time.Duration
}

// Grant is an approved SSH access request with its fresh credentials.
type Grant struct {
	Host      api.Host
	RequestID string
	Creds     api.SshCreds
	Target    sshpkg.Target
}

// KeyDownloadDisabledError is the policy refusal: this grant cannot be used
// with a downloaded key, so native sftp/scp cannot work. The web terminal's
// Files panel can, because the key never leaves Shellius there.
type KeyDownloadDisabledError struct {
	// Message is the API's own sentence.
	Message string
	// WebURL opens the web terminal for the same request.
	WebURL string
}

func (e *KeyDownloadDisabledError) Error() string {
	var b strings.Builder
	b.WriteString(e.Message)
	b.WriteString("\nNative sftp/scp needs a downloadable key, and this server's policy does not allow one")
	b.WriteString("\n(or the server connects with a stored Keystore identity). Use the Files panel in the")
	b.WriteString("\nweb terminal instead: it uploads and downloads without a key leaving Shellius.")
	if e.WebURL != "" {
		b.WriteString("\n  ")
		b.WriteString(e.WebURL)
	}
	return b.String()
}

// FilesOnlyReadOnlyError is the refusal for a files-only grant without
// upload: a downloaded key would allow writes, so native sftp/scp can't be
// given one. The web Files page can, because Shellius enforces the mode.
type FilesOnlyReadOnlyError struct {
	// Message is the API's own sentence.
	Message string
	// FilesURL opens the Files page.
	FilesURL string
}

func (e *FilesOnlyReadOnlyError) Error() string {
	var b strings.Builder
	msg := e.Message
	if strings.TrimSpace(msg) == "" {
		msg = api.FilesOnlyReadOnlyMessage
	}
	b.WriteString(msg)
	b.WriteString("\nsftp/scp with a downloaded key could also upload, change and delete files, so this")
	b.WriteString("\naccess is only available on the Files page in the Shellius web app.")
	if e.FilesURL != "" {
		b.WriteString("\n  ")
		b.WriteString(e.FilesURL)
	}
	return b.String()
}

// ErrNoAccess is returned when there is no grant and none was requested.
var ErrNoAccess = errors.New("no active SSH access")

// Request bounds, matching the API (POST /api/access-requests) and the form.
const (
	minDurationSec     = 60
	maxDurationSec     = 7 * 24 * 3600
	defaultDurationSec = 3600
	minReasonLen       = 10
)

// Acquire resolves the host, finds or requests an approved SSH grant, and
// fetches short-lived credentials for it.
func Acquire(ctx context.Context, c API, opts Options, p Prompter) (Grant, error) {
	hosts, err := c.ListHosts()
	if err != nil {
		return Grant{}, fmt.Errorf("list hosts: %w", err)
	}
	host, err := ResolveHost(hosts, opts.HostQuery)
	if err != nil {
		return Grant{}, err
	}

	reqID, err := findActive(c, host, opts.User)
	if err != nil {
		return Grant{}, fmt.Errorf("list your access: %w", err)
	}
	if reqID == "" {
		reqID, err = obtain(ctx, c, host, opts, p)
		if err != nil {
			return Grant{}, err
		}
	}

	creds, err := c.GetSshCredentials(reqID)
	if err != nil {
		if api.IsFilesOnlyReadOnly(err) {
			return Grant{}, &FilesOnlyReadOnlyError{Message: tui.ErrorText(err), FilesURL: filesPageURL(opts.ServerURL)}
		}
		if tui.IsKeyDownloadDisabled(err) {
			return Grant{}, &KeyDownloadDisabledError{
				Message: tui.ErrorText(err),
				WebURL:  webTerminalURL(opts.ServerURL, reqID),
			}
		}
		return Grant{}, fmt.Errorf("get SSH credentials: %s", tui.ErrorText(err))
	}

	target := sshpkg.ResolveTarget(creds, host)
	if opts.User != "" && opts.User != target.User {
		p.Infof("Note: your access to %s is for %q, not %q; connecting as %s.",
			label(host), target.User, opts.User, target.User)
	}
	return Grant{Host: host, RequestID: reqID, Creds: creds, Target: target}, nil
}

// findActive returns the best approved, unexpired SSH request for host: the
// one for the named user if there is one, else the one that lasts longest.
func findActive(c API, host api.Host, user string) (string, error) {
	reqs, err := c.ListMyActiveAccessRequests()
	if err != nil {
		return "", err
	}
	var mine []api.AccessRequest
	for _, r := range reqs {
		if r.ServerID != host.ID || strings.EqualFold(r.Protocol, "RDP") {
			continue
		}
		mine = append(mine, r)
	}
	if len(mine) == 0 {
		return "", nil
	}
	sort.SliceStable(mine, func(i, j int) bool {
		ui := user != "" && mine[i].RequestedPrincipal == user
		uj := user != "" && mine[j].RequestedPrincipal == user
		if ui != uj {
			return ui
		}
		return expiry(mine[i]).After(expiry(mine[j]))
	})
	return mine[0].ID, nil
}

func expiry(r api.AccessRequest) time.Time {
	if r.ExpiresAt == nil {
		return time.Date(9999, 1, 1, 0, 0, 0, 0, time.UTC)
	}
	return *r.ExpiresAt
}

// obtain gets an approved request when there is none yet: by flags
// (--reason), through the interactive form, or not at all.
func obtain(ctx context.Context, c API, host api.Host, opts Options, p Prompter) (string, error) {
	durationSec := clampDuration(opts.Duration)

	if opts.Reason != "" {
		return requestAndWait(ctx, c, host, opts, durationSec, p)
	}
	if !p.Interactive() {
		return "", fmt.Errorf("%w to %s. Request it with --reason \"why you need it\" (and optionally --duration, --upload, --files-only), or in the Shellius web app", ErrNoAccess, label(host))
	}

	p.Infof("You have no active SSH access to %s.", label(host))
	if !p.Confirm("Request access now?") {
		return "", fmt.Errorf("%w to %s", ErrNoAccess, label(host))
	}
	prefill := tui.RequestPrefill{Principal: opts.User, Upload: opts.Upload, FilesOnly: opts.FilesOnly, SSHOnly: true}
	if opts.Duration > 0 {
		prefill.DurationSec = durationSec
	}
	res, err := p.RequestForm(host, prefill)
	if err != nil {
		return "", err
	}
	if strings.EqualFold(res.Protocol, "RDP") {
		return "", fmt.Errorf("file transfer needs SSH access; your access to %s is RDP", label(host))
	}
	return res.RequestID, nil
}

// requestAndWait submits a request from flags (or joins one already
// pending) and waits for the decision.
func requestAndWait(ctx context.Context, c API, host api.Host, opts Options, durationSec int, p Prompter) (string, error) {
	reason := strings.TrimSpace(opts.Reason)
	if len(reason) < minReasonLen {
		return "", fmt.Errorf("--reason must be at least %d characters (got %d)", minReasonLen, len(reason))
	}

	// The intent supplies the principal and catches a request already in
	// flight, so a second invocation joins it instead of filing a duplicate.
	// It is best-effort: an older backend without it still gets a request.
	intent, intentErr := c.GetAccessIntent(host.ID)
	if intentErr == nil && intent.ActiveAccessRequest != nil {
		ar := intent.ActiveAccessRequest
		switch {
		case intent.HasActiveAccess && !strings.EqualFold(ar.Protocol, "RDP"):
			return ar.ID, nil
		case intent.HasPendingRequest:
			p.Infof("A request for %s is already pending (%s); waiting for it instead of filing another.", label(host), ar.ID)
			return waitApproved(ctx, c, ar.ID, opts.PollInterval, p)
		}
	}

	principal := opts.User
	if principal == "" && intentErr == nil {
		principal = intent.PreferredPrincipal
		if principal == "" && len(intent.AllowedPrincipals) > 0 {
			principal = intent.AllowedPrincipals[0]
		}
	}
	if principal == "" {
		principal = host.Principal
	}

	upload := opts.Upload
	if upload && intentErr == nil && intent.FileTransfer != "" && !intent.OffersUpload() {
		p.Infof("Note: this server's policy does not offer upload in the web Files panel; asking anyway is recorded on the request.")
	}

	req, err := c.SubmitAccessRequestWithOptions(api.SubmitRequest{
		ServerID:            host.ID,
		Reason:              reason,
		DurationSec:         durationSec,
		Principal:           principal,
		Protocol:            "SSH",
		FileUploadRequested: upload,
		FilesOnly:           opts.FilesOnly,
	})
	if err != nil {
		return "", fmt.Errorf("request access: %s", tui.ErrorText(err))
	}
	if req.Status == "APPROVED" {
		p.Infof("Access to %s approved (%s).", label(host), req.ID)
		return req.ID, nil
	}
	p.Infof("Requested access to %s (%s). Waiting for approval; Ctrl-C stops waiting, the request stays open.", label(host), req.ID)
	return waitApproved(ctx, c, req.ID, opts.PollInterval, p)
}

// waitApproved polls a request until it is decided or ctx ends.
func waitApproved(ctx context.Context, c API, id string, interval time.Duration, p Prompter) (string, error) {
	if interval <= 0 {
		interval = 3 * time.Second
	}
	for {
		req, err := c.GetAccessRequest(id)
		if err != nil {
			return "", fmt.Errorf("check request %s: %s", id, tui.ErrorText(err))
		}
		switch req.Status {
		case "APPROVED":
			p.Infof("Approved.")
			return id, nil
		case "DENIED", "REVOKED", "EXPIRED":
			status := strings.ToLower(req.Status)
			if r := strings.TrimSpace(req.DeniedReason); r != "" {
				return "", fmt.Errorf("access request %s %s: %s", id, status, r)
			}
			return "", fmt.Errorf("access request %s %s", id, status)
		}
		select {
		case <-ctx.Done():
			return "", fmt.Errorf("stopped waiting; request %s is still pending. Run the command again once it is approved", id)
		case <-time.After(interval):
		}
	}
}

func clampDuration(d time.Duration) int {
	if d <= 0 {
		return defaultDurationSec
	}
	s := int(d / time.Second)
	if s < minDurationSec {
		return minDurationSec
	}
	if s > maxDurationSec {
		return maxDurationSec
	}
	return s
}

// webTerminalURL is the web app's terminal page for a request — the same
// route the credential screen's "Open Web Terminal" button navigates to.
func webTerminalURL(serverURL, requestID string) string {
	base := strings.TrimRight(serverURL, "/")
	if base == "" {
		return ""
	}
	return base + "/terminal?requestId=" + url.QueryEscape(requestID)
}

// filesPageURL is the web app's Files page.
func filesPageURL(serverURL string) string {
	base := strings.TrimRight(serverURL, "/")
	if base == "" {
		return ""
	}
	return base + "/files"
}
