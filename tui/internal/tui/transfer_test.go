package tui

import (
	"strings"
	"testing"

	tea "github.com/charmbracelet/bubbletea"
	"github.com/shellius/tui/internal/api"
)

func readyHostList(hosts ...api.Host) HostListModel {
	m := NewHostListModel(nil)
	m, _ = m.Update(hostsLoadedMsg{hosts: hosts})
	return m
}

func TestHostListFOpensSFTPForTheSelectedHost(t *testing.T) {
	m := readyHostList(api.Host{ID: "a", Name: "web-01"}, api.Host{ID: "b", Name: "web-02"})
	m, _ = m.Update(tea.KeyMsg{Type: tea.KeyRunes, Runes: []rune("j")})
	_, cmd := m.Update(tea.KeyMsg{Type: tea.KeyRunes, Runes: []rune("f")})
	if cmd == nil {
		t.Fatal("f produced no command")
	}
	msg, ok := cmd().(hostTransferMsg)
	if !ok || msg.host.ID != "b" {
		t.Fatalf("got %#v", msg)
	}
}

func TestHostListFOnAnEmptyListDoesNothing(t *testing.T) {
	m := readyHostList()
	if _, cmd := m.Update(tea.KeyMsg{Type: tea.KeyRunes, Runes: []rune("f")}); cmd != nil {
		t.Fatal("f on an empty list produced a command")
	}
}

func TestMatchHostsIsTheFilterMatch(t *testing.T) {
	hosts := []api.Host{
		{ID: "a", Name: "web-01", CustomerName: "Acme"},
		{ID: "b", Name: "db-01", CustomerName: "Beta"},
	}
	if got := MatchHosts(hosts, ""); len(got) != 2 {
		t.Fatalf("empty query: %d", len(got))
	}
	if got := MatchHosts(hosts, "  BETA "); len(got) != 1 || got[0].ID != "b" {
		t.Fatalf("customer match: %+v", got)
	}
	if got := MatchHosts(hosts, "w01"); len(got) != 1 || got[0].ID != "a" {
		t.Fatalf("fuzzy match: %+v", got)
	}
}

func formWithIntent(intent api.AccessIntent, prefill RequestPrefill) AccessRequestModel {
	m := NewAccessRequestModel(nil, api.Host{ID: "a", Name: "web-01", Principal: "ubuntu"}).WithPrefill(prefill)
	m, _ = m.Update(arIntentLoadedMsg{intent: intent})
	return m
}

func ctrlT() tea.KeyMsg { return tea.KeyMsg{Type: tea.KeyCtrlT} }

func TestFormOffersUploadOnlyWhereThePolicyDoes(t *testing.T) {
	m := formWithIntent(api.AccessIntent{FileTransfer: api.FileTransferDownloadOnly}, RequestPrefill{})
	if strings.Contains(m.renderForm(), "upload files") {
		t.Fatal("upload offered under DOWNLOAD_ONLY")
	}
	m, _ = m.Update(ctrlT())
	if m.uploadRequested {
		t.Fatal("ctrl+t ticked upload under DOWNLOAD_ONLY")
	}

	m = formWithIntent(api.AccessIntent{FileTransfer: api.FileTransferUploadOnRequest}, RequestPrefill{})
	if !strings.Contains(m.renderForm(), "[ ] I need to upload files") {
		t.Fatalf("upload not offered under UPLOAD_ON_REQUEST:\n%s", m.renderForm())
	}
	m, _ = m.Update(ctrlT())
	if !m.uploadRequested || !strings.Contains(m.renderForm(), "[x] I need to upload files") {
		t.Fatal("ctrl+t did not tick upload")
	}
}

func TestFormShowsUploadLockedOnUnderFull(t *testing.T) {
	m := formWithIntent(api.AccessIntent{FileTransfer: api.FileTransferFull}, RequestPrefill{})
	if !m.uploadRequested || !strings.Contains(m.renderForm(), "allowed by policy") {
		t.Fatalf("FULL not shown ticked and locked:\n%s", m.renderForm())
	}
	m, _ = m.Update(ctrlT())
	if !m.uploadRequested {
		t.Fatal("ctrl+t unticked a policy-granted upload")
	}
}

func TestFormPrefillFromFlags(t *testing.T) {
	m := formWithIntent(
		api.AccessIntent{Protocol: "RDP", AllowedPrincipals: []string{"ubuntu", "deploy"}},
		RequestPrefill{Reason: "rotate the logs", DurationSec: 1800, Principal: "deploy", Upload: true, SSHOnly: true},
	)
	if !m.protocolSSH {
		t.Fatal("SSHOnly form switched to RDP from the intent")
	}
	if m.inputs[arFieldReason].Value() != "rotate the logs" {
		t.Fatalf("reason = %q", m.inputs[arFieldReason].Value())
	}
	if m.inputs[arFieldAmount].Value() != "30" || durationUnits[m.durationUnitIdx].label != "minutes" {
		t.Fatalf("duration = %s %s", m.inputs[arFieldAmount].Value(), durationUnits[m.durationUnitIdx].label)
	}
	if m.inputs[arFieldPrincipal].Value() != "deploy" || m.principals[m.principalIdx] != "deploy" {
		t.Fatalf("principal = %q", m.inputs[arFieldPrincipal].Value())
	}
	// Upload was asked for on the command line, so it is shown even though
	// this (older) intent says nothing about file transfer.
	if !m.uploadRequested || !strings.Contains(m.renderForm(), "[x] I need to upload files") {
		t.Fatal("--upload not shown on the form")
	}

	m = formWithIntent(api.AccessIntent{}, RequestPrefill{DurationSec: 7200})
	if m.inputs[arFieldAmount].Value() != "2" || durationUnits[m.durationUnitIdx].label != "hours" {
		t.Fatalf("2h prefill = %s %s", m.inputs[arFieldAmount].Value(), durationUnits[m.durationUnitIdx].label)
	}
}

func TestSSHOnlyFormIgnoresTheProtocolToggle(t *testing.T) {
	m := formWithIntent(api.AccessIntent{}, RequestPrefill{SSHOnly: true})
	m.focusIdx = arFieldAmount
	m, _ = m.Update(tea.KeyMsg{Type: tea.KeyRunes, Runes: []rune("p")})
	m.focusIdx = arFieldReason
	m, _ = m.Update(tea.KeyMsg{Type: tea.KeyRight})
	if !m.protocolSSH {
		t.Fatal("protocol toggled on an SSH-only form")
	}
}

func TestStandaloneFormQuitsWithTheApproval(t *testing.T) {
	sm := standaloneRequestModel{inner: NewAccessRequestModel(nil, api.Host{ID: "a"})}
	next, cmd := sm.Update(arApprovedMsg{requestID: "ar-1", protocol: "SSH"})
	got := next.(standaloneRequestModel)
	if got.result.RequestID != "ar-1" || cmd == nil {
		t.Fatalf("result = %+v", got.result)
	}
	if _, ok := cmd().(tea.QuitMsg); !ok {
		t.Fatal("did not quit on approval")
	}

	next, _ = sm.Update(navBackMsg{})
	if next.(standaloneRequestModel).err != ErrRequestCancelled {
		t.Fatalf("esc: err = %v", next.(standaloneRequestModel).err)
	}

	denied := sm
	denied.inner.state = arStateDenied
	denied.inner.request = api.AccessRequest{Status: "DENIED", DeniedReason: "use staging"}
	next, _ = denied.Update(navBackMsg{})
	if err := next.(standaloneRequestModel).err; err == nil || err.Error() != "access request denied: use staging" {
		t.Fatalf("denied: err = %v", err)
	}
}
