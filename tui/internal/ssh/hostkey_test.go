package ssh

import (
	"crypto/ed25519"
	"crypto/rand"
	"errors"
	"net"
	"os"
	"path/filepath"
	"reflect"
	"strconv"
	"strings"
	"testing"
	"time"

	gossh "golang.org/x/crypto/ssh"
)

// fakeSSHServer accepts connections on 127.0.0.1 and runs the server side of
// an SSH handshake with the given host key, enough for FetchHostKey.
func fakeSSHServer(t *testing.T, signer gossh.Signer) (host string, port int) {
	t.Helper()
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { ln.Close() })
	cfg := &gossh.ServerConfig{NoClientAuth: true}
	cfg.AddHostKey(signer)
	go func() {
		for {
			c, err := ln.Accept()
			if err != nil {
				return
			}
			go func(c net.Conn) {
				defer c.Close()
				_, _, _, _ = gossh.NewServerConn(c, cfg)
			}(c)
		}
	}()
	addr := ln.Addr().(*net.TCPAddr)
	return addr.IP.String(), addr.Port
}

func newSigner(t *testing.T) gossh.Signer {
	t.Helper()
	_, priv, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	s, err := gossh.NewSignerFromKey(priv)
	if err != nil {
		t.Fatal(err)
	}
	return s
}

func TestPrepareHostKeysWritesTheVerifiedKeyAndChecksStrictly(t *testing.T) {
	signer := newSigner(t)
	host, port := fakeSSHServer(t, signer)
	dir := t.TempDir()
	target := Target{
		Host: host, Display: "web-01", Port: port, User: "ubuntu",
		HostKeyFingerprint: gossh.FingerprintSHA256(signer.PublicKey()),
		HostKeyAlgorithm:   "ssh-ed25519",
	}
	if err := PrepareHostKeys(&target, dir); err != nil {
		t.Fatalf("PrepareHostKeys: %v", err)
	}
	if !target.HostKeyVerified || target.KnownHostsFile != filepath.Join(dir, "known_hosts") {
		t.Fatalf("target not prepared: %+v", target)
	}
	data, err := os.ReadFile(target.KnownHostsFile)
	if err != nil {
		t.Fatal(err)
	}
	wantPrefix := "[" + host + "]:" + strconv.Itoa(port) + " ssh-ed25519 "
	if !strings.HasPrefix(string(data), wantPrefix) {
		t.Fatalf("known_hosts = %q, want prefix %q", data, wantPrefix)
	}
	if info, _ := os.Stat(target.KnownHostsFile); info.Mode().Perm() != 0600 {
		t.Fatalf("known_hosts mode = %v", info.Mode().Perm())
	}

	for _, args := range [][]string{SFTPArgs(target, "k", "c"), SCPArgs(target, "k", "c", false, "a", "b"), SSHArgs(target, "k", "c")} {
		joined := strings.Join(args, " ")
		if !strings.Contains(joined, "-o StrictHostKeyChecking=yes -o UserKnownHostsFile="+target.KnownHostsFile) {
			t.Fatalf("args do not check strictly: %q", joined)
		}
		if strings.Contains(joined, "StrictHostKeyChecking=no") {
			t.Fatalf("host key checking disabled: %q", joined)
		}
	}
}

func TestPrepareHostKeysRefusesAKeyThatIsNotThePin(t *testing.T) {
	host, port := fakeSSHServer(t, newSigner(t))
	other := newSigner(t)
	target := Target{
		Host: host, Display: "web-01", Port: port, User: "ubuntu",
		HostKeyFingerprint: gossh.FingerprintSHA256(other.PublicKey()),
		HostKeyAlgorithm:   "ssh-ed25519",
	}
	err := PrepareHostKeys(&target, t.TempDir())
	if !errors.Is(err, ErrHostKeyMismatch) {
		t.Fatalf("err = %v, want ErrHostKeyMismatch", err)
	}
	if target.KnownHostsFile != "" || target.HostKeyVerified {
		t.Fatalf("a mismatched target must not be marked prepared: %+v", target)
	}
}

func TestPrepareHostKeysWithoutAPinIsTrustOnFirstUseForThisRunOnly(t *testing.T) {
	orig := dialProbe
	dialProbe = func(string, time.Duration) (net.Conn, error) {
		t.Fatal("no pin: nothing to verify, so no probe")
		return nil, nil
	}
	defer func() { dialProbe = orig }()

	dir := t.TempDir()
	target := Target{Host: "10.0.0.5", Display: "web-01", Port: 22, User: "ubuntu"}
	if err := PrepareHostKeys(&target, dir); err != nil {
		t.Fatal(err)
	}
	if target.HostKeyVerified {
		t.Fatal("unpinned target marked verified")
	}
	if data, _ := os.ReadFile(target.KnownHostsFile); len(data) != 0 {
		t.Fatalf("known_hosts should start empty, got %q", data)
	}
	joined := strings.Join(SFTPArgs(target, "k", "c"), " ")
	if !strings.Contains(joined, "-o StrictHostKeyChecking=accept-new -o UserKnownHostsFile="+filepath.Join(dir, "known_hosts")) {
		t.Fatalf("args = %q", joined)
	}
}

func TestPrepareHostKeysFailsClosedWhenThePinnedHostCannotBeReached(t *testing.T) {
	orig := dialProbe
	dialProbe = func(string, time.Duration) (net.Conn, error) { return nil, errors.New("no route to host") }
	defer func() { dialProbe = orig }()
	target := Target{Host: "10.0.0.5", Display: "web-01", Port: 22, User: "ubuntu", HostKeyFingerprint: "SHA256:abc"}
	if err := PrepareHostKeys(&target, t.TempDir()); err == nil || !strings.Contains(err.Error(), "no route to host") {
		t.Fatalf("err = %v", err)
	}
}

func TestHostKeyAlgorithmsForRSAOffersTheSHA2Signatures(t *testing.T) {
	if got := hostKeyAlgorithmsFor("ssh-rsa"); !reflect.DeepEqual(got, []string{"rsa-sha2-512", "rsa-sha2-256", "ssh-rsa"}) {
		t.Fatalf("got %q", got)
	}
	if got := hostKeyAlgorithmsFor("ecdsa-sha2-nistp256"); !reflect.DeepEqual(got, []string{"ecdsa-sha2-nistp256"}) {
		t.Fatalf("got %q", got)
	}
	if hostKeyAlgorithmsFor("") != nil {
		t.Fatal("no algorithm pinned: offer the defaults")
	}
}

func TestValidateLoginRefusesOptionLookingUsersAndHosts(t *testing.T) {
	bad := []struct{ user, host string }{
		{"-oProxyCommand=touch /tmp/pwned", "10.0.0.5"},
		{"ubuntu", "-oProxyCommand=x"},
		{"ubu ntu", "10.0.0.5"},
		{"ubuntu", "10.0.0.5\n-oX"},
		{"ub\x00untu", "10.0.0.5"},
		{"a@b", "10.0.0.5"},
		{"ubuntu", ""},
		{"ubuntu", "evil@10.0.0.5"},
	}
	for _, c := range bad {
		if err := ValidateLogin(c.user, c.host); err == nil {
			t.Errorf("ValidateLogin(%q, %q) = nil, want error", c.user, c.host)
		}
	}
	good := []struct{ user, host string }{
		{"ubuntu", "10.0.0.5"},
		{"svc_deploy$", "web-01.internal"},
		{"first.last", "fd00::5"},
		{"", "web-01"},
	}
	for _, c := range good {
		if err := ValidateLogin(c.user, c.host); err != nil {
			t.Errorf("ValidateLogin(%q, %q) = %v", c.user, c.host, err)
		}
	}
}

func TestPrepareTargetValidatesBeforeDialling(t *testing.T) {
	orig := dialProbe
	dialProbe = func(string, time.Duration) (net.Conn, error) {
		t.Fatal("must not dial an invalid target")
		return nil, nil
	}
	defer func() { dialProbe = orig }()
	target := Target{Host: "10.0.0.5", User: "-oProxyCommand=x", HostKeyFingerprint: "SHA256:abc"}
	if err := PrepareTarget(&target, t.TempDir()); err == nil {
		t.Fatal("want an error")
	}
}

func TestSSHArgsEndOptionsBeforeTheDestination(t *testing.T) {
	got := SSHArgs(Target{Host: "fd00::5", Port: 2222, User: "ubuntu"}, "k", "c")
	n := len(got)
	if got[n-2] != "--" || got[n-1] != "ubuntu@fd00::5" {
		t.Fatalf("tail = %q", got[n-3:])
	}
	if !strings.Contains(strings.Join(got, " "), "-p 2222") {
		t.Fatalf("args = %q", got)
	}
}
