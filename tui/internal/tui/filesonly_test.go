package tui

import (
	"strings"
	"testing"

	"github.com/shellius/tui/internal/api"
	"github.com/shellius/tui/internal/config"
)

// The interactive ssh connect path refuses files-only access with the
// backend's own sentence (2.2.0), before any credential is fetched or ssh
// started.
func TestSSHConnectRefusesFilesOnly(t *testing.T) {
	m := AppModel{cfg: &config.Config{ServerURL: "https://shellius.example.com"}}

	msg := m.connectFromAR(api.AccessRequest{ID: "ar-1", Protocol: "SSH", AccessType: api.AccessTypeFilesOnly})()
	e, ok := msg.(appErrMsg)
	if !ok || !strings.Contains(e.err.Error(), api.FilesOnlyMessage) {
		t.Fatalf("connectFromAR = %#v", msg)
	}

	msg = m.execSSH(api.SshCreds{Username: "u", AccessType: api.AccessTypeFilesOnly}, api.Host{})()
	e, ok = msg.(appErrMsg)
	if !ok || !strings.Contains(e.err.Error(), api.FilesOnlyMessage) {
		t.Fatalf("execSSH = %#v", msg)
	}
}

func TestPrefillFilesOnlyReachesTheForm(t *testing.T) {
	m := AccessRequestModel{}.WithPrefill(RequestPrefill{FilesOnly: true, SSHOnly: true})
	if !m.filesOnly {
		t.Fatal("FilesOnly prefill lost")
	}
}
