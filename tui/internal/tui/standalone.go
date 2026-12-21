package tui

import (
	"errors"
	"fmt"
	"strings"

	tea "github.com/charmbracelet/bubbletea"
	"github.com/shellius/tui/internal/api"
)

// ErrRequestCancelled is returned by RunAccessRequestForm when the user backs
// out of the form (esc / ctrl+c) or the request ends without an approval.
var ErrRequestCancelled = errors.New("access request cancelled")

// FormResult is what RunAccessRequestForm hands back on approval.
type FormResult struct {
	RequestID string
	Protocol  string
}

// standaloneRequestModel hosts AccessRequestModel on its own, outside the
// full TUI, for `shellius sftp/scp`: same intent lookup, form, pending-request
// pickup and approval polling the TUI uses, then it quits with the result
// instead of handing over to ssh.
type standaloneRequestModel struct {
	inner  AccessRequestModel
	result FormResult
	err    error
	width  int
}

func (m standaloneRequestModel) Init() tea.Cmd { return m.inner.Init() }

func (m standaloneRequestModel) Update(msg tea.Msg) (tea.Model, tea.Cmd) {
	switch msg := msg.(type) {
	case tea.KeyMsg:
		if msg.String() == "ctrl+c" {
			m.err = ErrRequestCancelled
			return m, tea.Quit
		}
	case tea.WindowSizeMsg:
		m.width = msg.Width
	case arApprovedMsg:
		m.result = FormResult{RequestID: msg.requestID, Protocol: msg.protocol}
		return m, tea.Quit
	case navBackMsg:
		m.err = ErrRequestCancelled
		if m.inner.state == arStateDenied {
			status := strings.ToLower(m.inner.request.Status)
			if status == "" {
				status = "denied"
			}
			if r := strings.TrimSpace(m.inner.request.DeniedReason); r != "" {
				m.err = fmt.Errorf("access request %s: %s", status, r)
			} else {
				m.err = fmt.Errorf("access request %s", status)
			}
		}
		if m.inner.state == arStateError && m.inner.errMsg != "" {
			m.err = errors.New(m.inner.errMsg)
		}
		return m, tea.Quit
	}
	var cmd tea.Cmd
	m.inner, cmd = m.inner.Update(msg)
	return m, cmd
}

func (m standaloneRequestModel) View() string {
	// Once the request is approved the program is about to quit; leave a
	// one-line trace in the scrollback rather than the whole form.
	if m.result.RequestID != "" || m.err != nil {
		return ""
	}
	w := m.width - 4
	if w < 56 {
		w = 56
	}
	return RoundedPanel(m.inner.View(), w) + "\n" +
		" " + HelpBarStyle.Render("Tab/Shift+Tab navigate · Enter submit · Esc cancel") + "\n"
}

// RunAccessRequestForm runs the TUI's access-request flow for one host as a
// standalone program and returns the approved request. If the user already
// has active access the form is skipped; a pending request is picked up and
// polled. It returns ErrRequestCancelled (or a denial error) otherwise.
func RunAccessRequestForm(client *api.Client, host api.Host, prefill RequestPrefill) (FormResult, error) {
	inner := NewAccessRequestModel(client, host).WithPrefill(prefill)
	p := tea.NewProgram(standaloneRequestModel{inner: inner})
	final, err := p.Run()
	if err != nil {
		return FormResult{}, err
	}
	m := final.(standaloneRequestModel)
	if m.err != nil {
		return FormResult{}, m.err
	}
	if m.result.RequestID == "" {
		return FormResult{}, ErrRequestCancelled
	}
	return m.result, nil
}
