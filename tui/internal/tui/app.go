package tui

import (
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"time"

	tea "github.com/charmbracelet/bubbletea"
	"github.com/charmbracelet/lipgloss"
	"github.com/shellius/tui/internal/api"
	"github.com/shellius/tui/internal/auth"
	"github.com/shellius/tui/internal/config"
	"github.com/shellius/tui/internal/logx"
	"github.com/shellius/tui/internal/rdp"
	"github.com/shellius/tui/internal/sessions"
	sshpkg "github.com/shellius/tui/internal/ssh"
)

// view identifies which screen is currently active.
type view int

const (
	viewServerURL    view = iota
	viewLogin        // device-auth login
	viewActiveAccess // default: my approved access requests
	viewHostList     // /servers: full server browser
	viewAccessRequest
	viewMyRequests // /myrequests: all my requests across statuses
	viewHelp
	viewProfile
	viewSessions
	viewConnecting
	viewError
)

// navBackMsg signals that the current sub-view wants to return to the previous screen.
type navBackMsg struct{}

// AppModel is the root Bubble Tea model. It owns all sub-models and routes
// messages / views between them.
type AppModel struct {
	cfg           *config.Config
	client        *api.Client
	currentView   view
	prevView      view // for Esc-back from overlays
	urlPrompt     ServerURLPromptModel
	loginModel    LoginModel
	activeAccess  activeAccessModel
	hostList      HostListModel
	accessRequest AccessRequestModel
	myRequests    myRequestsModel
	palette       paletteModel
	selectedHost  api.Host
	// transferMode is set when the access flow was started with f (file
	// transfer): the approved grant opens sftp instead of ssh.
	transferMode bool
	errMsg        string
	toastMsg      string
	width         int
	height        int
}

// NewApp creates the root application model.
func NewApp(cfg *config.Config) AppModel {
	m := AppModel{
		cfg:     cfg,
		palette: newPaletteModel(cfg.Has),
	}

	// Decide the initial view.
	if cfg.ServerURL == "" {
		m.currentView = viewServerURL
		m.urlPrompt = NewServerURLPrompt(cfg)
	} else if cfg.RefreshToken == "" {
		m.currentView = viewLogin
		m.loginModel = NewLoginModel(cfg)
	} else {
		// Logged in — show active-access picker as the default view.
		m.client = api.New(cfg)
		m.currentView = viewActiveAccess
		m.activeAccess = NewActiveAccessModel(m.client)
	}

	return m
}

// Init runs the initial command for whichever view is active.
func (m AppModel) Init() tea.Cmd {
	switch m.currentView {
	case viewServerURL:
		return m.urlPrompt.Init()
	case viewLogin:
		return m.loginModel.Init()
	case viewActiveAccess:
		// Permissions are re-read from the server at every start. The copy in
		// the credentials file was written at sign-in and a token refresh
		// does not return a new one, so after a role change it can be weeks
		// stale — the CLI would keep offering menu entries the role lost and
		// keep labelling prod servers "direct" for a role that no longer
		// holds access.prod_bypass.
		return tea.Batch(m.activeAccess.Init(), m.refreshPermissions())
	}
	return nil
}

// permissionsRefreshedMsg reports the outcome of a /api/auth/me call.
type permissionsRefreshedMsg struct {
	changed bool
	err     error
}

// refreshPermissions re-reads the caller's role and permissions from
// GET /api/auth/me and persists them.
//
// It never produces an error view. A CLI that refuses to start because a
// decorating call failed would be a worse bug than the stale labels it is
// here to prevent; on failure the stored set simply remains in use.
func (m AppModel) refreshPermissions() tea.Cmd {
	client := m.client
	if client == nil {
		return nil
	}
	return func() tea.Msg {
		changed, err := client.RefreshPermissions()
		return permissionsRefreshedMsg{changed: changed, err: err}
	}
}

// Update is the central message dispatcher.
//
// It wraps the real dispatcher so that a 403 PERMISSION_DENIED anywhere in
// the app also triggers a permission re-read. That refusal is proof that the
// locally stored permission set disagrees with the server's — usually because
// the role was edited while the CLI was open — and it is the one moment we
// know for certain the local copy is wrong.
func (m AppModel) Update(msg tea.Msg) (tea.Model, tea.Cmd) {
	recheck := m.permissionRecheckCmd(msg)
	model, cmd := m.updateInner(msg)
	if recheck == nil {
		return model, cmd
	}
	return model, tea.Batch(cmd, recheck)
}

// permissionRecheckCmd returns a refresh command when msg carries an API
// permission refusal, and nil otherwise.
//
// The message types listed here are every one in the app that carries an
// error from an API call. A type that is added later and forgotten degrades
// to today's behaviour (a stale set until the next start), not to a crash.
func (m AppModel) permissionRecheckCmd(msg tea.Msg) tea.Cmd {
	var err error
	switch t := msg.(type) {
	case appErrMsg:
		err = t.err
	case hostsErrMsg:
		err = t.err
	case arErrMsg:
		err = t.err
	case arIntentErrMsg:
		err = t.err
	case activeAccessErrMsg:
		err = t.err
	default:
		return nil
	}
	if !api.IsPermissionDenied(err) {
		return nil
	}
	logx.Warnf("app: API refused an action with PERMISSION_DENIED; re-reading permissions")
	return m.refreshPermissions()
}

func (m AppModel) updateInner(msg tea.Msg) (tea.Model, tea.Cmd) {
	switch msg := msg.(type) {

	case tea.WindowSizeMsg:
		m.width = msg.Width
		m.height = msg.Height
		m.palette.width = msg.Width - 6 // account for border + padding
		// Forward to active sub-models.
		m.urlPrompt, _ = m.urlPrompt.Update(msg)
		m.loginModel, _ = m.loginModel.Update(msg)
		m.activeAccess, _ = m.activeAccess.Update(msg)
		m.hostList, _ = m.hostList.Update(msg)
		if m.currentView == viewAccessRequest {
			m.accessRequest, _ = m.accessRequest.Update(msg)
		}
		if m.currentView == viewMyRequests {
			m.myRequests, _ = m.myRequests.Update(msg)
		}
		return m, nil

	case tea.KeyMsg:
		// Global quit.
		if msg.String() == "ctrl+c" {
			return m, tea.Quit
		}

		// Palette is active — route to palette; Enter may run a command.
		if m.palette.Active() {
			return m.updatePalette(msg)
		}

		// / opens the palette (in authenticated views).
		if msg.String() == "/" && m.isAuthenticatedView() {
			m.palette = m.palette.Open("")
			return m, nil
		}

		// ? opens help directly.
		if msg.String() == "?" && m.isAuthenticatedView() {
			m.prevView = m.currentView
			m.currentView = viewHelp
			return m, nil
		}

		// q quits from the top-level active-access view only.
		// In sub-views (hostlist, accessrequest, myrequests, overlays) q is handled
		// locally so it can mean "back" without exiting the whole app.
		if msg.String() == "q" && m.currentView == viewActiveAccess {
			return m, tea.Quit
		}
	}

	// Non-destructive toast messages from any view.
	switch msg := msg.(type) {
	case urlSaveErrMsg:
		logx.Warnf("app: failed to save config after URL entry: %v", msg.err)
		m.toastMsg = fmt.Sprintf("Warning: could not save config: %v", msg.err)

	case hostsErrMsg:
		if errors.Is(msg.err, api.ErrTokenRefreshFailed) {
			logx.Warnf("app: token refresh failed, showing toast: %v", msg.err)
			m.toastMsg = "Warning: token refresh failed — showing cached data. Check your network."
		}

	case permissionsRefreshedMsg:
		if msg.err != nil {
			// Deliberately quiet unless it is a session problem, which is
			// already routed elsewhere: the user has not asked for anything
			// yet and cannot act on "could not re-read your permissions".
			logx.Warnf("app: permission refresh failed, keeping the stored set: %v", msg.err)
			if errors.Is(msg.err, api.ErrSessionExpired) {
				return m, func() tea.Msg { return appErrMsg{err: msg.err} }
			}
			return m, nil
		}
		m.palette.setPermissions(m.cfg.Has)
		if msg.changed {
			logx.Infof("app: permissions changed since sign-in; menus updated")
			m.toastMsg = "Your role changed — available actions have been updated."
		}
		return m, nil
	}

	// Command messages from palette Run functions.
	switch msg.(type) {
	case showHelpMsg:
		m.prevView = m.currentView
		m.currentView = viewHelp
		return m, nil

	case openHostListMsg:
		if m.client == nil {
			m.client = api.New(m.cfg)
		}
		m.prevView = m.currentView
		m.hostList = NewHostListModel(m.client)
		// Seed the new sub-model with the current terminal size — without
		// this it stays at width=0 until the user resizes the terminal,
		// which causes column-widths to fall back to their minimums and
		// the table content to wrap mid-row inside a tiny panel.
		m.hostList, _ = m.hostList.Update(tea.WindowSizeMsg{Width: m.width, Height: m.height})
		m.currentView = viewHostList
		return m, m.hostList.Init()

	case openRequestMsg:
		// Go to host list so user can pick a server for the request.
		if m.client == nil {
			m.client = api.New(m.cfg)
		}
		m.prevView = m.currentView
		m.hostList = NewHostListModel(m.client)
		m.hostList, _ = m.hostList.Update(tea.WindowSizeMsg{Width: m.width, Height: m.height})
		m.currentView = viewHostList
		return m, m.hostList.Init()

	case openMyRequestsMsg:
		if m.client == nil {
			m.client = api.New(m.cfg)
		}
		m.prevView = m.currentView
		m.myRequests = newMyRequestsModel(m.client)
		m.myRequests, _ = m.myRequests.Update(tea.WindowSizeMsg{Width: m.width, Height: m.height})
		m.currentView = viewMyRequests
		return m, m.myRequests.Init()

	case showSessionsMsg:
		m.prevView = m.currentView
		m.currentView = viewSessions
		return m, nil

	case showProfileMsg:
		m.prevView = m.currentView
		m.currentView = viewProfile
		return m, nil

	case forceRefreshMsg:
		// Refresh the current view's data.
		switch m.currentView {
		case viewActiveAccess:
			m.activeAccess.state = activeAccessLoading
			return m, tea.Batch(m.activeAccess.spinner.Tick, m.activeAccess.fetchCmd())
		case viewHostList:
			m.hostList.state = hostListStateLoading
			return m, m.hostList.fetchHosts()
		case viewMyRequests:
			m.myRequests.state = myRequestsLoading
			return m, m.myRequests.fetchCmd()
		}
		return m, nil
	}

	// Cross-cutting connection messages. These are produced asynchronously
	// by connectFromAR / the access-request approval flow, and must be
	// handled regardless of which view is currently active — otherwise they
	// get delegated to a sub-model that doesn't know about them and silently
	// dropped (which is exactly what made "Enter" appear to do nothing on
	// the active-access screen in Phase 1).
	switch msg := msg.(type) {
	case sshConnectMsg:
		return m, m.execSSH(msg.creds, msg.host)
	case sftpConnectMsg:
		return m, m.execSFTP(msg.creds, msg.host)
	case sshExitedMsg:
		// SSH session has ended cleanly. Route the user back to the
		// active-access view (their "home" screen) and refresh it so any
		// new state from the session — e.g. an access request that just
		// expired or was extended — is reflected immediately.
		m.currentView = viewActiveAccess
		if m.client != nil {
			m.activeAccess = NewActiveAccessModel(m.client)
			m.activeAccess, _ = m.activeAccess.Update(tea.WindowSizeMsg{Width: m.width, Height: m.height})
			return m, m.activeAccess.Init()
		}
		return m, nil
	case appErrMsg:
		// A definitive session-expired error means the refresh token has
		// been rejected by the server. There is no in-app recovery — wipe
		// the local credentials and route the user to the login screen
		// with a clear message instead of dumping them in a generic error
		// view they can't escape from.
		if errors.Is(msg.err, api.ErrSessionExpired) {
			logx.Warnf("app: session expired, routing to login screen")
			m.cfg.AccessToken = ""
			m.cfg.RefreshToken = ""
			m.cfg.TokenExpiresAt = time.Time{}
			_ = m.cfg.Save()
			m.client = nil
			m.loginModel = NewLoginModel(m.cfg)
			m.currentView = viewLogin
			m.toastMsg = "Your session has expired — please sign in again."
			return m, m.loginModel.Init()
		}
		m.prevView = m.currentView
		m.currentView = viewError
		m.errMsg = errorText(msg.err)
		return m, nil

	case openWebTerminalMsg:
		return m, m.openWebTerminal(msg.url, msg.requestID)

	case rdpLaunchedMsg:
		// The native client owns its own window; there is nothing for the TUI
		// to render, so go back to the home screen and say what happened.
		m.currentView = viewActiveAccess
		m.toastMsg = fmt.Sprintf("Opened %s for %s. The connection profile has been removed from disk.",
			msg.client, msg.host)
		if m.client != nil {
			m.activeAccess = NewActiveAccessModel(m.client)
			m.activeAccess, _ = m.activeAccess.Update(tea.WindowSizeMsg{Width: m.width, Height: m.height})
			return m, m.activeAccess.Init()
		}
		return m, nil
	}

	// Route to active view.
	switch m.currentView {
	case viewServerURL:
		return m.updateServerURL(msg)
	case viewLogin:
		return m.updateLogin(msg)
	case viewActiveAccess:
		return m.updateActiveAccess(msg)
	case viewHostList:
		return m.updateHostList(msg)
	case viewAccessRequest:
		return m.updateAccessRequest(msg)
	case viewMyRequests:
		return m.updateMyRequests(msg)
	case viewHelp, viewProfile, viewSessions:
		return m.updateOverlay(msg)
	case viewError:
		return m.updateError(msg)
	}

	return m, nil
}

// isAuthenticatedView returns true for views that appear after login.
func (m AppModel) isAuthenticatedView() bool {
	return m.currentView != viewServerURL && m.currentView != viewLogin
}

func (m AppModel) updatePalette(msg tea.KeyMsg) (tea.Model, tea.Cmd) {
	if msg.String() == "enter" {
		cmd := m.palette.SelectedCommand()
		m.palette = m.palette.Close()
		if cmd != nil {
			return m, cmd.Run(&m)
		}
		return m, nil
	}

	var paletteCmd tea.Cmd
	m.palette, paletteCmd = m.palette.Update(msg)
	return m, paletteCmd
}

func (m AppModel) updateServerURL(msg tea.Msg) (tea.Model, tea.Cmd) {
	var cmd tea.Cmd
	m.urlPrompt, cmd = m.urlPrompt.Update(msg)
	if m.urlPrompt.Done() {
		_ = m.cfg.Save()
		m.currentView = viewLogin
		m.loginModel = NewLoginModel(m.cfg)
		return m, m.loginModel.Init()
	}
	return m, cmd
}

func (m AppModel) updateLogin(msg tea.Msg) (tea.Model, tea.Cmd) {
	switch msg.(type) {
	case loginSuccessMsg:
		m.client = api.New(m.cfg)
		m.activeAccess = NewActiveAccessModel(m.client)
		m.activeAccess, _ = m.activeAccess.Update(tea.WindowSizeMsg{Width: m.width, Height: m.height})
		m.currentView = viewActiveAccess
		return m, m.activeAccess.Init()
	}

	var cmd tea.Cmd
	m.loginModel, cmd = m.loginModel.Update(msg)
	return m, cmd
}

func (m AppModel) updateActiveAccess(msg tea.Msg) (tea.Model, tea.Cmd) {
	switch msg := msg.(type) {
	case activeAccessConnectMsg:
		return m, m.connectFromAR(msg.req)
	case activeAccessErrMsg:
		// Promote session-expired errors to a top-level appErrMsg so the
		// root Update() can wipe creds and route to the login screen.
		if errors.Is(msg.err, api.ErrSessionExpired) {
			return m, func() tea.Msg { return appErrMsg{err: msg.err} }
		}
	}

	var cmd tea.Cmd
	m.activeAccess, cmd = m.activeAccess.Update(msg)
	return m, cmd
}

func (m AppModel) updateHostList(msg tea.Msg) (tea.Model, tea.Cmd) {
	switch msg := msg.(type) {
	case hostTransferMsg:
		m.selectedHost = msg.host
		m.transferMode = true
		m.prevView = m.currentView
		m.currentView = viewAccessRequest
		m.accessRequest = NewAccessRequestModel(m.client, msg.host).WithPrefill(RequestPrefill{SSHOnly: true})
		m.accessRequest, _ = m.accessRequest.Update(tea.WindowSizeMsg{Width: m.width, Height: m.height})
		return m, m.accessRequest.Init()

	case hostSelectedMsg:
		m.transferMode = false
		// Phase 2: ALWAYS route through the intent/form path regardless of
		// environment. connectDirect has been removed. The form handles the
		// case where hasActiveAccess is true (auto-skip) or hasPendingRequest
		// is true (auto-poll). This ensures the user always sees the form and
		// that no new request is submitted without their knowledge.
		m.selectedHost = msg.host
		m.prevView = m.currentView
		m.currentView = viewAccessRequest
		m.accessRequest = NewAccessRequestModel(m.client, msg.host)
		m.accessRequest, _ = m.accessRequest.Update(tea.WindowSizeMsg{Width: m.width, Height: m.height})
		return m, m.accessRequest.Init()

	case tea.KeyMsg:
		if msg.String() == "esc" {
			m.currentView = viewActiveAccess
			return m, nil
		}
	}

	var cmd tea.Cmd
	m.hostList, cmd = m.hostList.Update(msg)
	return m, cmd
}

func (m AppModel) updateAccessRequest(msg tea.Msg) (tea.Model, tea.Cmd) {
	switch msg := msg.(type) {
	case navBackMsg:
		m.currentView = m.prevView
		if m.currentView == viewActiveAccess || m.currentView == viewError || m.currentView == viewConnecting {
			m.currentView = viewActiveAccess
		}
		return m, nil

	case arApprovedMsg:
		reqID := msg.requestID
		client := m.client
		host := m.selectedHost
		if m.transferMode {
			m.transferMode = false
			if strings.EqualFold(msg.protocol, "RDP") {
				return m, func() tea.Msg {
					return appErrMsg{err: errors.New("file transfer needs SSH access; your access to this server is RDP. Use the RDP client's drive redirection instead")}
				}
			}
			return m, func() tea.Msg {
				creds, err := client.GetSshCredentials(reqID)
				if err != nil {
					if isKeyDownloadDisabled(err) {
						return webTerminalFallback(client, reqID, err)
					}
					return appErrMsg{err: fmt.Errorf("get SSH credentials: %w", err)}
				}
				return sftpConnectMsg{creds: creds, host: host}
			}
		}
		if strings.EqualFold(msg.protocol, "RDP") {
			return m, m.connectRDP(reqID, serverDisplayName(host))
		}
		return m, func() tea.Msg {
			creds, err := client.GetSshCredentials(reqID)
			if err != nil {
				// If key download is disabled by policy, fall back to web terminal.
				if isKeyDownloadDisabled(err) {
					return webTerminalFallback(client, reqID, err)
				}
				return appErrMsg{err: fmt.Errorf("get SSH credentials: %w", err)}
			}
			return sshConnectMsg{creds: creds, host: host}
		}

	case sshConnectMsg:
		return m, m.execSSH(msg.creds, msg.host)

	case appErrMsg:
		m.currentView = viewError
		m.errMsg = errorText(msg.err)
		return m, nil
	}

	var cmd tea.Cmd
	m.accessRequest, cmd = m.accessRequest.Update(msg)
	return m, cmd
}

func (m AppModel) updateMyRequests(msg tea.Msg) (tea.Model, tea.Cmd) {
	switch msg.(type) {
	case navBackMsg:
		back := m.prevView
		if back == viewError || back == viewConnecting {
			back = viewActiveAccess
		}
		m.currentView = back
		return m, nil
	}

	var cmd tea.Cmd
	m.myRequests, cmd = m.myRequests.Update(msg)
	return m, cmd
}

// updateOverlay handles the simple read-only overlay views (help, profile, sessions).
func (m AppModel) updateOverlay(msg tea.Msg) (tea.Model, tea.Cmd) {
	if kMsg, ok := msg.(tea.KeyMsg); ok {
		switch kMsg.String() {
		case "esc", "q", "enter":
			back := m.prevView
			if back == viewError || back == viewConnecting {
				back = viewActiveAccess
			}
			m.currentView = back
			return m, nil
		}
	}
	return m, nil
}

func (m AppModel) updateError(msg tea.Msg) (tea.Model, tea.Cmd) {
	if kMsg, ok := msg.(tea.KeyMsg); ok {
		switch kMsg.String() {
		case "esc", "q", "enter":
			m.currentView = viewActiveAccess
			return m, nil
		}
	}
	return m, nil
}

// openWebTerminalMsg signals that the web terminal should be opened in a browser.
type openWebTerminalMsg struct {
	url       string
	requestID string
}

// openWebTerminal opens the web terminal URL in the system browser and updates
// the access-request sub-model so it renders the confirmation screen.
func (m AppModel) openWebTerminal(rawURL, requestID string) tea.Cmd {
	_ = requestID // reserved for future use (e.g. logging)
	full := m.absoluteURL(rawURL)
	logx.Infof("app: opening web terminal URL: %s", full)

	// Fire-and-forget: errors are non-fatal because the URL is printed on the
	// confirmation screen for the user to open by hand. This is the same
	// browser launcher the device-auth flow uses — one implementation, so a
	// platform fixed in one place is fixed in both.
	auth.OpenBrowser(full)

	// Update the access-request sub-model to show the confirmation screen.
	return func() tea.Msg {
		return arWebTerminalMsg{url: full}
	}
}

// absoluteURL turns the API's relative web-app path into something a browser
// can open.
//
// POST /api/access-requests/:id/connect answers with "/terminal?requestId=…"
// — a path, not a URL. Handing that straight to xdg-open opens nothing (or,
// worse, a local file called "terminal"), which is why the web-terminal
// fallback appeared to do nothing at all.
func (m AppModel) absoluteURL(raw string) string {
	if raw == "" {
		return ""
	}
	if strings.HasPrefix(raw, "http://") || strings.HasPrefix(raw, "https://") {
		return raw
	}
	base := ""
	if m.cfg != nil {
		base = strings.TrimRight(m.cfg.ServerURL, "/")
	}
	if base == "" {
		return raw
	}
	if !strings.HasPrefix(raw, "/") {
		raw = "/" + raw
	}
	return base + raw
}

// connectFromAR fetches credentials for an approved access request and launches SSH.
// If key download is disabled by policy (HTTP 403), falls back to opening the
// web terminal URL in the system browser.
func (m AppModel) connectFromAR(req api.AccessRequest) tea.Cmd {
	client := m.client

	// An RDP grant cannot be used with an SSH key: the host has no sshd, and
	// /ssh-credentials refuses the request outright. The CLI used to ask for
	// SSH credentials for every approval regardless of protocol, which is why
	// RDP access could not be used from the terminal at all.
	if strings.EqualFold(req.Protocol, "RDP") {
		host := hostFromRequest(req)
		return m.connectRDP(req.ID, serverDisplayName(host))
	}
	// Refused before a certificate is even minted.
	if req.IsFilesOnly() {
		return func() tea.Msg { return appErrMsg{err: filesOnlyError()} }
	}

	return func() tea.Msg {
		creds, err := client.GetSshCredentials(req.ID)
		if err != nil {
			// Key download disabled — fall back to web terminal.
			if isKeyDownloadDisabled(err) {
				return webTerminalFallback(client, req.ID, err)
			}
			return appErrMsg{err: fmt.Errorf("get SSH credentials: %w", err)}
		}
		return sshConnectMsg{creds: creds, host: hostFromRequest(req)}
	}
}

// hostFromRequest builds a synthetic Host from the server info inlined into
// an access request, for the paths that never went through the host list.
func hostFromRequest(req api.AccessRequest) api.Host {
	host := api.Host{ID: req.ServerID}
	if req.Server != nil {
		host.Name = req.Server.DisplayName
		host.Hostname = req.Server.Hostname
		host.Port = req.Server.Port
		host.Environment = req.Server.Environment
		host.Principal = req.Server.SshUser
		host.CustomerName = req.Server.Customer.Name
	}
	if req.RequestedPrincipal != "" {
		host.Principal = req.RequestedPrincipal
	}
	return host
}

// rdpLaunchedMsg reports that a native RDP client was started.
type rdpLaunchedMsg struct {
	client string
	host   string
}

// connectRDP opens an approved RDP session.
//
// What the API gives us decides the shape of this. POST
// /api/access-requests/:id/rdp-credentials returns a Windows .rdp profile
// that carries the address, port and username and NO credential — not the
// host password, and deliberately not the Guacamole connection token either,
// because that token's plaintext contains the password
// (accessRequestService.generateRdpFile says so in as many words).
//
// So there are two honest options and this tries them in order:
//
//  1. The native client, which needs the user's own machine to be able to
//     reach the host, since nothing injects a credential for it. Fastest and
//     best when it works.
//  2. The web client, where the browser's WebSocket session goes through
//     guacd and guacd is what supplies the password. This works from
//     anywhere, so it is the fallback for every failure above: no client
//     installed, an unwritable temp directory, a client that will not start,
//     or an API that does not know the endpoint.
//
// On a headless box option 1 is meaningless and option 2 is at least a URL
// the user can copy elsewhere, which is why neither failure is fatal.
func (m AppModel) connectRDP(requestID, hostLabel string) tea.Cmd {
	client := m.client
	return func() tea.Msg {
		file, err := client.GetRdpFile(requestID)
		if err != nil {
			logx.Warnf("app: could not fetch the RDP profile for %s: %v", requestID, err)
			return webTerminalFallback(client, requestID, err)
		}

		result, launchErr := rdp.Launch(file.Filename, file.Content)
		if launchErr != nil {
			if errors.Is(launchErr, rdp.ErrNoClient) {
				logx.Infof("app: no native RDP client on this machine; using the web client")
			} else {
				logx.Warnf("app: could not launch a native RDP client: %v", launchErr)
			}
			return webTerminalFallback(client, requestID, launchErr)
		}
		return rdpLaunchedMsg{client: result.Client, host: hostLabel}
	}
}

// webTerminalFallback asks the API for the web-client URL, reporting the
// original failure if that call fails too.
//
// Reporting both matters: "start web terminal: …" on its own would hide the
// reason the CLI stopped trying to do it natively, and the user would have no
// idea whether to install a client or to fix their access.
func webTerminalFallback(client *api.Client, requestID string, cause error) tea.Msg {
	result, connectErr := client.StartWebTerminal(requestID)
	if connectErr != nil {
		if cause != nil {
			return appErrMsg{err: fmt.Errorf("%s (falling back from: %s)",
				errorText(connectErr), errorText(cause))}
		}
		return appErrMsg{err: fmt.Errorf("start web terminal: %w", connectErr)}
	}
	return openWebTerminalMsg{url: result.URL, requestID: requestID}
}

// filesOnlyError is the refusal for a shell on files-only access.
func filesOnlyError() error {
	return errors.New(api.FilesOnlyMessage + ".\nUse the Files page in the Shellius web app (or `shellius sftp <host>` / `shellius scp`\nwhen the access allows uploads; download-only files access stays on the Files page).")
}

// sshConnectMsg carries credentials and the target host for the SSH connection.
type sshConnectMsg struct {
	creds api.SshCreds
	host  api.Host
}

// appErrMsg carries a top-level application error.
type appErrMsg struct{ err error }

// errorText renders an error for a human.
//
// For a 403 it shows the API's own sentence — "You don’t have permission to
// do this", "Only the requester may download credentials for this request",
// "Key download is disabled by policy. Use the web terminal instead…" — each
// of which tells the user what to do next. The wrapped Go text it replaces
// ("get SSH credentials: API error (HTTP 403, code PERMISSION_DENIED): …")
// buried that sentence behind two layers of plumbing.
//
// Only 403 is unwrapped. On a 500 the Go wrapper is the only thing that says
// which operation failed, and the server's message is usually generic.
func errorText(err error) string {
	if err == nil {
		return ""
	}
	var httpErr *api.HTTPError
	if errors.As(err, &httpErr) &&
		httpErr.Status == http.StatusForbidden &&
		strings.TrimSpace(httpErr.Message) != "" {
		return httpErr.Message
	}
	return err.Error()
}

// execSSH writes temp credentials and uses tea.ExecProcess to hand off the
// terminal to an SSH subprocess. It records a sessions state file while the
// session is active so other shellius instances can observe it.
func (m AppModel) execSSH(creds api.SshCreds, host api.Host) tea.Cmd {
	// Files-only certificates force internal-sftp: no shell, so don't start
	// one (sshd would only print an error). sftp/scp and the web Files page
	// are the way in.
	if creds.IsFilesOnly() {
		return func() tea.Msg { return appErrMsg{err: filesOnlyError()} }
	}
	keyPath, certPath, cleanup, err := sshpkg.WriteTempCreds(creds)
	if err != nil {
		return func() tea.Msg {
			return appErrMsg{err: fmt.Errorf("write SSH credentials: %w", err)}
		}
	}

	user := creds.Username
	if user == "" {
		user = host.Principal
	}
	if user == "" {
		user = "root"
	}
	// Prefer the IP address that the backend resolved when issuing the
	// credentials. The user's local DNS for things like "prod-databases"
	// may point at a completely different host that doesn't trust the
	// Shellius CA — and we'd silently get "Permission denied (publickey)".
	// Hostname is kept for display purposes (logging, error messages).
	hostname := creds.Address
	displayHost := creds.Hostname
	if hostname == "" {
		hostname = creds.Hostname
	}
	if hostname == "" {
		hostname = host.Hostname
	}
	if displayHost == "" {
		displayHost = host.Hostname
	}
	if displayHost != "" && displayHost != hostname {
		logx.Infof("app: connecting to %s (resolved by backend) for display host %s",
			hostname, displayHost)
	}
	port := creds.Port
	if port == 0 {
		port = host.Port
	}
	if port == 0 {
		port = 22
	}

	// Register the session in the local state dir.
	sess := sessions.Session{
		ServerID:   host.ID,
		ServerName: serverDisplayName(host),
		Principal:  user,
	}
	if creds.ExpiresAt != nil {
		sess.LeaseExpiry = *creds.ExpiresAt
	}
	_, closeSession, sessErr := sessions.Start(sess)
	if sessErr != nil {
		logx.Warnf("app: failed to record session state: %v", sessErr)
		// Non-fatal — continue with SSH anyway.
		closeSession = func() {}
	}

	target := sshpkg.Target{
		Host:               hostname,
		Display:            displayHost,
		Port:               port,
		User:               user,
		HostKeyFingerprint: creds.HostKeyFingerprint,
		HostKeyAlgorithm:   creds.HostKeyAlgorithm,
	}
	if target.Display == "" {
		target.Display = hostname
	}
	if err := sshpkg.PrepareTarget(&target, filepath.Dir(keyPath)); err != nil {
		closeSession()
		cleanup()
		return func() tea.Msg { return appErrMsg{err: err} }
	}
	sshCmd := sshpkg.BuildTargetCommand(target, keyPath, certPath)

	// Capture ssh's stderr in addition to letting it through to the terminal.
	// Bubble Tea's alt-screen restore wipes whatever ssh printed before
	// failing, so without this tee the user just sees "exit status 255" with
	// no clue why. The buffer is bounded to keep memory predictable on long
	// sessions that emit a lot of output.
	stderrBuf := newBoundedBuffer(8 * 1024)
	sshCmd.Stderr = io.MultiWriter(os.Stderr, stderrBuf)

	logx.Infof("app: launching ssh: host=%s port=%d user=%s keyPath=%s",
		hostname, port, user, keyPath)

	return tea.ExecProcess(sshCmd, func(err error) tea.Msg {
		closeSession()
		if err != nil {
			if exitErr, ok := err.(*exec.ExitError); ok && exitErr.ExitCode() == 1 {
				cleanup()
				// Exit 1 from ssh is a "normal" remote-command failure
				// (e.g. running a command that returned non-zero before
				// disconnect). Treat it like a successful session end so
				// the user is routed back to the active-access view.
				return sshExitedMsg{}
			}
			captured := strings.TrimSpace(stderrBuf.String())
			// Inspect the cert that was just rejected. The cert is still on
			// disk because we deferred cleanup until AFTER diagnostics ran.
			// `ssh-keygen -L -f cert` prints the principals, validity window,
			// signing CA fingerprint, and extensions — exactly what we need
			// to figure out *why* sshd refused it.
			certInfo := inspectCert(certPath)
			// Run a non-interactive ssh -vvv against the same host so we can
			// see whether the cert was actually offered (publickey method) and
			// what authentication methods sshd advertised. BatchMode prevents
			// any password prompts.
			diag := diagnoseSSH(hostname, port, user, keyPath, certPath)
			logx.Warnf("app: ssh exited with error: %v; captured stderr: %s", err, captured)
			logx.Infof("app: cert inspect:\n%s", certInfo)
			logx.Infof("app: ssh -vvv diagnose:\n%s", diag)
			cleanup()
			details := captured
			if certInfo != "" {
				details += "\n\n--- cert ---\n" + certInfo
			}
			if diag != "" {
				details += "\n\n--- ssh -vvv (last lines) ---\n" + diag
			}
			return appErrMsg{err: fmt.Errorf("SSH connection failed (%v):\n%s", err, details)}
		}
		cleanup()
		// Successful SSH session ended (user typed exit / Ctrl-D / remote
		// closed cleanly). Emit sshExitedMsg so the root Update can route
		// back to the active-access view — without this the user is left
		// staring at whichever screen launched the connection (typically
		// the access-request "fetching credentials" screen).
		return sshExitedMsg{}
	})
}

// sftpConnectMsg carries credentials for an interactive sftp session.
type sftpConnectMsg struct {
	creds api.SshCreds
	host  api.Host
}

// execSFTP writes temp credentials and hands the terminal to sftp, the same
// way execSSH does for ssh. Bubble Tea ignores SIGINT while the terminal is
// released, so Ctrl-C reaches sftp (which uses it to abort a transfer) and
// the temp files are always removed when sftp exits.
func (m AppModel) execSFTP(creds api.SshCreds, host api.Host) tea.Cmd {
	keyPath, certPath, cleanup, err := sshpkg.WriteTempCreds(creds)
	if err != nil {
		return func() tea.Msg {
			return appErrMsg{err: fmt.Errorf("write SSH credentials: %w", err)}
		}
	}
	target := sshpkg.ResolveTarget(creds, host)
	if err := sshpkg.PrepareTarget(&target, filepath.Dir(keyPath)); err != nil {
		cleanup()
		return func() tea.Msg { return appErrMsg{err: err} }
	}
	cmd := sshpkg.BuildSFTPCommand(target, keyPath, certPath)
	stderrBuf := newBoundedBuffer(8 * 1024)
	cmd.Stderr = io.MultiWriter(os.Stderr, stderrBuf)

	logx.Infof("app: launching sftp: host=%s port=%d user=%s", target.Host, target.Port, target.User)

	return tea.ExecProcess(cmd, func(err error) tea.Msg {
		cleanup()
		if err != nil {
			captured := strings.TrimSpace(stderrBuf.String())
			logx.Warnf("app: sftp exited with error: %v; captured stderr: %s", err, captured)
			return appErrMsg{err: fmt.Errorf("sftp to %s failed (%v):\n%s", target.Display, err, captured)}
		}
		return sshExitedMsg{}
	})
}

// sshExitedMsg signals that an SSH session ended (success or normal exit).
// The root Update handles it by returning the user to viewActiveAccess and
// triggering a refresh of the active-access list.
type sshExitedMsg struct{}

// inspectCert runs `ssh-keygen -L -f <certPath>` and returns the output. Used
// purely for diagnostics when an ssh connection fails — tells us what
// principals the cert is signed for, what its validity window is, what CA
// signed it, and which key it's bound to.
func inspectCert(certPath string) string {
	cmd := exec.Command("ssh-keygen", "-L", "-f", certPath)
	out, err := cmd.CombinedOutput()
	if err != nil {
		return fmt.Sprintf("(ssh-keygen -L failed: %v)\n%s", err, string(out))
	}
	return strings.TrimSpace(string(out))
}

// diagnoseSSH runs ssh in batch (non-interactive) mode with -vvv against the
// same host/key/cert and returns the last ~2KB of stderr. This shows whether
// ssh actually offered the cert ("Offering public key") and what sshd's
// response was — far more informative than the bare "Permission denied".
func diagnoseSSH(host string, port int, user, keyPath, certPath string) string {
	args := []string{
		"-vvv",
		"-o", "BatchMode=yes",
		"-o", "StrictHostKeyChecking=no",
		"-o", "UserKnownHostsFile=/dev/null",
		"-o", "ConnectTimeout=10",
		"-o", "CertificateFile=" + certPath,
		"-i", keyPath,
		"-p", fmt.Sprintf("%d", port),
		user + "@" + host,
		"true",
	}
	cmd := exec.Command("ssh", args...)
	out, _ := cmd.CombinedOutput()
	s := string(out)
	if len(s) > 2048 {
		s = s[len(s)-2048:]
	}
	return strings.TrimSpace(s)
}

// boundedBuffer is a tiny ring-style writer that keeps only the last N bytes
// written to it. Used to cap captured ssh stderr at a sane size.
type boundedBuffer struct {
	max int
	buf []byte
}

func newBoundedBuffer(max int) *boundedBuffer {
	return &boundedBuffer{max: max}
}

func (b *boundedBuffer) Write(p []byte) (int, error) {
	b.buf = append(b.buf, p...)
	if len(b.buf) > b.max {
		b.buf = b.buf[len(b.buf)-b.max:]
	}
	return len(p), nil
}

func (b *boundedBuffer) String() string { return string(b.buf) }

// serverDisplayName returns the best available display name for a host.
func serverDisplayName(h api.Host) string {
	if h.Name != "" {
		return h.Name
	}
	return h.Hostname
}

// View renders the currently active screen.
func (m AppModel) View() string {
	// Pre-login views: plain, no chrome.
	if m.currentView == viewServerURL || m.currentView == viewLogin {
		content := m.renderInner()
		if m.toastMsg != "" {
			content = ToastStyle.Render("› "+m.toastMsg) + "\n" + content
		}
		return content
	}

	// Authenticated views: dim header (1 line) + blank + panel content + footer hint.
	header := m.renderHeader()
	inner := m.renderInner()
	footer := m.renderFooter()

	// If palette is active, overlay it on top of the inner content.
	if m.palette.Active() {
		inner = m.palette.View() + "\n" + inner
	}

	// Toast inline, above content.
	if m.toastMsg != "" {
		inner = ToastStyle.Render("› "+m.toastMsg) + "\n" + inner
	}

	return header + "\n" + inner + "\n" + footer
}

// innerWidth returns the usable content width.
func (m AppModel) innerWidth() int {
	w := m.width - 4
	if w < 40 {
		w = 40
	}
	return w
}

// renderHeader builds the one-line dim header above all authenticated screens.
// Format: `shellius · user@org · server-url` (small, dim)
func (m AppModel) renderHeader() string {
	wordmark := lipgloss.NewStyle().Bold(true).Foreground(lipgloss.Color(colorAccent)).Render("shellius")

	var meta []string
	if m.cfg != nil {
		if m.cfg.Username != "" {
			ident := m.cfg.Username
			if m.cfg.OrgSlug != "" {
				ident += "@" + m.cfg.OrgSlug
			}
			meta = append(meta, ident)
		}
		if m.cfg.ServerURL != "" {
			meta = append(meta, m.cfg.ServerURL)
		}
	}

	bullet := DimStyle.Render(" · ")
	line := wordmark
	if len(meta) > 0 {
		line += bullet + DimStyle.Render(strings.Join(meta, bullet))
	}
	return " " + line
}

// renderFooter returns bullet-separated dim key hints for the current view.
func (m AppModel) renderFooter() string {
	var hints string
	// Key hints are gated on permissions for the same reason the palette is:
	// advertising "enter request" to a role without access.request promises
	// something the API will refuse. Gating is on the permission key, never on
	// the role name.
	canRequest := m.cfg != nil && m.cfg.Has("access.request")
	switch m.currentView {
	case viewActiveAccess:
		hints = "↑↓ navigate · enter connect · / palette · ? help · q quit"
	case viewHostList:
		if canRequest {
			hints = "↑↓ navigate · enter request · f sftp · esc back · r refresh · / palette"
		} else {
			hints = "↑↓ navigate · f sftp · esc back · r refresh · / palette"
		}
	case viewAccessRequest:
		hints = "Tab/Shift+Tab navigate · Enter submit · Esc back"
	case viewMyRequests:
		hints = "↑↓ navigate · r refresh · esc back"
	case viewHelp:
		hints = "esc close"
	case viewProfile:
		hints = "esc close"
	case viewSessions:
		hints = "esc close"
	case viewError:
		hints = "esc back"
	default:
		hints = "ctrl+c quit"
	}
	return " " + HelpBarStyle.Render(hints)
}

// renderInner delegates to the active view's content renderer.
func (m AppModel) renderInner() string {
	switch m.currentView {
	case viewServerURL:
		return m.urlPrompt.View()
	case viewLogin:
		return m.loginModel.View()
	case viewActiveAccess:
		return m.activeAccess.View()
	case viewHostList:
		return m.hostList.View()
	case viewAccessRequest:
		return m.renderAccessRequestWrapped()
	case viewMyRequests:
		return m.myRequests.View()
	case viewHelp:
		return m.renderHelp()
	case viewProfile:
		return m.renderProfile()
	case viewSessions:
		return m.renderSessions()
	case viewConnecting:
		return " " + MutedStyle.Render("Connecting...")
	case viewError:
		return m.renderError()
	}
	return ""
}

// renderAccessRequestWrapped wraps the accessrequest view in a rounded panel.
// Expands to fill the terminal so wide windows don't waste a right gutter.
func (m AppModel) renderAccessRequestWrapped() string {
	inner := m.accessRequest.View()
	panelWidth := m.width - 4
	if panelWidth < 56 {
		panelWidth = 56
	}
	return RoundedPanel(inner, panelWidth)
}

// renderError renders the error view inside a rounded panel with a coral title.
// Expands to fill the terminal — long ssh diagnostic dumps need every column.
func (m AppModel) renderError() string {
	var body strings.Builder
	body.WriteString(ErrorStyle.Render("Error"))
	body.WriteString("\n\n")
	body.WriteString(MutedStyle.Render(m.errMsg))

	panelWidth := m.width - 4
	if panelWidth < 56 {
		panelWidth = 56
	}
	return RoundedPanel(body.String(), panelWidth)
}

func (m AppModel) renderHelp() string {
	// Two-column cheat sheet inside a rounded panel.
	// Section headers in coral, rows: key (coral, w=18) · description (muted).
	type row struct {
		key  string
		desc string
		hdr  bool
	}
	rows := []row{
		{key: "Navigation", hdr: true},
		{key: "↑ / k", desc: "move up"},
		{key: "↓ / j", desc: "move down"},
		{key: "g", desc: "jump to top"},
		{key: "G", desc: "jump to bottom"},
		{key: "enter", desc: "connect / submit"},
		{key: "f", desc: "open sftp to the selected host (host list)"},
		{key: "esc", desc: "back / cancel"},
		{key: "", desc: ""},
		{key: "Global", hdr: true},
		{key: "/", desc: "open command palette"},
		{key: "?", desc: "this help screen"},
		{key: "q", desc: "quit (home screen)"},
		{key: "ctrl+c", desc: "force quit"},
		{key: "r / ctrl+r", desc: "refresh current view"},
		{key: "", desc: ""},
		{key: "Commands", hdr: true},
		{key: "/servers", desc: "browse all servers"},
		{key: "/request", desc: "submit an access request"},
		{key: "/myrequests", desc: "view all my requests"},
		{key: "/sessions", desc: "recent sessions"},
		{key: "/refresh", desc: "force refresh"},
		{key: "/profile", desc: "identity and token info"},
		{key: "/logout", desc: "clear credentials and exit"},
		{key: "/quit", desc: "exit"},
	}

	var body strings.Builder
	keyStyle := lipgloss.NewStyle().Width(16).Foreground(lipgloss.Color(colorAccent))
	for _, r := range rows {
		if r.key == "" && r.desc == "" {
			body.WriteString("\n")
			continue
		}
		if r.hdr {
			body.WriteString(TableHeaderStyle.Render(r.key))
			body.WriteString("\n")
			continue
		}
		body.WriteString(" ")
		body.WriteString(keyStyle.Render(r.key))
		body.WriteString(MutedStyle.Render(r.desc))
		body.WriteString("\n")
	}

	panelWidth := m.width - 4
	if panelWidth < 56 {
		panelWidth = 56
	}
	return RoundedPanel(body.String(), panelWidth)
}

func (m AppModel) renderProfile() string {
	var b strings.Builder
	b.WriteString("  ")
	b.WriteString(TitleStyle.Render("Profile"))
	b.WriteString("\n\n")

	field := func(label, value string) {
		b.WriteString("  ")
		b.WriteString(InputLabelStyle.Render(fmt.Sprintf("%-18s", label)))
		b.WriteString(lipgloss.NewStyle().Foreground(lipgloss.Color(colorText)).Render(value))
		b.WriteString("\n")
	}

	if m.cfg == nil {
		b.WriteString(MutedStyle.Render("  (no config loaded)"))
		return b.String()
	}

	if m.cfg.Username != "" {
		field("User", m.cfg.Username)
	}
	if m.cfg.OrgSlug != "" {
		field("Org", m.cfg.OrgSlug)
	}
	if m.cfg.Role != "" {
		field("Role", m.cfg.DisplayRole())
	}
	if m.cfg.ServerURL != "" {
		field("Server URL", m.cfg.ServerURL)
	}
	if !m.cfg.TokenExpiresAt.IsZero() {
		remaining := m.cfg.TokenExpiresAt.Sub(nowFunc())
		if remaining > 0 {
			field("Token expires", formatDuration(remaining)+" from now")
		} else {
			field("Token expires", ErrorStyle.Render("expired (will refresh on next request)"))
		}
	}
	field("Config path", m.cfg.Path())
	return b.String()
}

func (m AppModel) renderSessions() string {
	var b strings.Builder
	b.WriteString("  ")
	b.WriteString(TitleStyle.Render("Sessions"))
	b.WriteString("\n\n")

	// --- Active ---
	active, activeErr := sessions.List()
	b.WriteString(SectionHeaderStyle.Render("Active"))
	b.WriteString("\n")
	if activeErr != nil {
		b.WriteString(MutedStyle.Render("  (error reading session state: " + activeErr.Error() + ")"))
		b.WriteString("\n")
	} else if len(active) == 0 {
		b.WriteString(MutedStyle.Render("  no active sessions"))
		b.WriteString("\n")
	} else {
		for _, s := range active {
			b.WriteString(m.renderSessionRow(s, true))
			b.WriteString("\n")
		}
	}

	b.WriteString("\n")

	// --- Recent ---
	hist, histErr := sessions.History()
	b.WriteString(SectionHeaderStyle.Render("Recent"))
	b.WriteString("\n")
	if histErr != nil {
		b.WriteString(MutedStyle.Render("  (error reading history: " + histErr.Error() + ")"))
		b.WriteString("\n")
	} else if len(hist) == 0 {
		b.WriteString(MutedStyle.Render("  no recent sessions"))
		b.WriteString("\n")
	} else {
		for _, s := range hist {
			b.WriteString(m.renderSessionRow(s, false))
			b.WriteString("\n")
		}
	}

	return b.String()
}

func (m AppModel) renderSessionRow(s sessions.Session, isActive bool) string {
	nameCol := lipgloss.NewStyle().Width(22).Render(s.ServerName)
	principalCol := lipgloss.NewStyle().Width(12).
		Foreground(lipgloss.Color(colorMuted)).
		Render(s.Principal)

	var timeCol string
	if isActive {
		dur := time.Since(s.StartedAt)
		timeCol = "active " + formatDuration(dur)
	} else if !s.EndedAt.IsZero() {
		timeCol = s.EndedAt.Local().Format("01-02 15:04")
	} else {
		timeCol = s.StartedAt.Local().Format("01-02 15:04")
	}
	timeStr := lipgloss.NewStyle().Width(14).
		Foreground(lipgloss.Color(colorMuted)).
		Render(timeCol)

	statusBadge := ""
	if isActive {
		statusBadge = SuccessStyle.Render("live ")
	} else {
		statusBadge = MutedStyle.Render("done ")
	}

	return fmt.Sprintf("  %s  %s  %s  %s", statusBadge, nameCol, principalCol, timeStr)
}

// Run starts the Bubble Tea program.
func Run(cfg *config.Config) error {
	if err := sshpkg.ValidateSSHAvailable(); err != nil {
		fmt.Fprintf(os.Stderr, "warning: %v\n", err)
	}

	// Whatever ends the program, no temp key outlives it.
	defer sshpkg.CleanupAll()

	model := NewApp(cfg)
	p := tea.NewProgram(model, tea.WithAltScreen())
	_, err := p.Run()
	return err
}
