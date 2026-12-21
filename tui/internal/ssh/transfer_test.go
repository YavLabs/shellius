package ssh

import (
	"os"
	"reflect"
	"strings"
	"testing"

	"github.com/shellius/tui/internal/api"
)

func TestResolveTargetPrefersTheBackendAddress(t *testing.T) {
	got := ResolveTarget(
		api.SshCreds{Address: "10.0.0.5", Hostname: "web-01.internal", Port: 2222, Username: "ubuntu"},
		api.Host{Hostname: "web-01", Port: 22, Principal: "ops"},
	)
	want := Target{Host: "10.0.0.5", Display: "web-01.internal", Port: 2222, User: "ubuntu"}
	if got != want {
		t.Fatalf("got %+v, want %+v", got, want)
	}
}

func TestResolveTargetFallsBackToTheHostList(t *testing.T) {
	got := ResolveTarget(api.SshCreds{}, api.Host{Hostname: "web-01", Principal: "ops"})
	want := Target{Host: "web-01", Display: "web-01", Port: 22, User: "ops"}
	if got != want {
		t.Fatalf("got %+v, want %+v", got, want)
	}
}

func TestSFTPArgsUseCapitalPAndTheCertificate(t *testing.T) {
	got := SFTPArgs(Target{Host: "10.0.0.5", Port: 2222, User: "ubuntu"}, "/tmp/k/id", "/tmp/k/id-cert.pub")
	want := []string{
		"-i", "/tmp/k/id",
		"-o", "CertificateFile=/tmp/k/id-cert.pub",
		// Not prepared: never prompt, never touch the user's known_hosts.
		"-o", "StrictHostKeyChecking=accept-new",
		"-o", "UserKnownHostsFile=" + os.DevNull,
		"-o", "ConnectTimeout=10",
		"-P", "2222",
		"ubuntu@10.0.0.5",
	}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("got  %q\nwant %q", got, want)
	}
}

func TestSFTPArgsBracketIPv6(t *testing.T) {
	got := SFTPArgs(Target{Host: "fd00::5", Port: 22, User: "ubuntu"}, "k", "c")
	if last := got[len(got)-1]; last != "ubuntu@[fd00::5]" {
		t.Fatalf("remote = %q", last)
	}
}

func TestSCPArgsPassRecursiveAndSeparateOperands(t *testing.T) {
	got := SCPArgs(Target{Host: "10.0.0.5", Port: 22, User: "ubuntu"}, "k", "c", true, "-weird name", "ubuntu@10.0.0.5:/srv")
	if got[0] != "-r" {
		t.Fatalf("first arg = %q, want -r", got[0])
	}
	joined := strings.Join(got, " ")
	if !strings.Contains(joined, "-P 22") {
		t.Fatalf("missing -P 22: %q", joined)
	}
	if !strings.HasSuffix(joined, "-- -weird name ubuntu@10.0.0.5:/srv") {
		t.Fatalf("operands not after --: %q", joined)
	}
	if strings.Contains(strings.Join(SCPArgs(Target{Port: 22}, "k", "c", false, "a", "b"), " "), "-r") {
		t.Fatal("-r passed without recursive")
	}
}

func TestRemoteSpec(t *testing.T) {
	p := "/var/log/app.log"
	empty := ""
	cases := []struct {
		user, host string
		path       *string
		want       string
	}{
		{"ubuntu", "10.0.0.5", nil, "ubuntu@10.0.0.5"},
		{"ubuntu", "10.0.0.5", &p, "ubuntu@10.0.0.5:/var/log/app.log"},
		{"ubuntu", "10.0.0.5", &empty, "ubuntu@10.0.0.5:"},
		{"ubuntu", "::1", &p, "ubuntu@[::1]:/var/log/app.log"},
		{"", "[::1]", nil, "[::1]"},
	}
	for _, c := range cases {
		if got := RemoteSpec(c.user, c.host, c.path); got != c.want {
			t.Errorf("RemoteSpec(%q,%q) = %q, want %q", c.user, c.host, got, c.want)
		}
	}
}

func TestCleanupAllRemovesEveryTempCredential(t *testing.T) {
	key1, _, _, err := WriteTempCreds(api.SshCreds{PrivateKey: "k1", Certificate: "c1"})
	if err != nil {
		t.Fatal(err)
	}
	key2, _, cleanup2, err := WriteTempCreds(api.SshCreds{PrivateKey: "k2", Certificate: "c2"})
	if err != nil {
		t.Fatal(err)
	}
	if n := liveCredCount(); n != 2 {
		t.Fatalf("live = %d, want 2", n)
	}
	cleanup2()
	cleanup2() // idempotent
	if _, err := os.Stat(key2); !os.IsNotExist(err) {
		t.Fatalf("key2 still present: %v", err)
	}
	CleanupAll()
	if _, err := os.Stat(key1); !os.IsNotExist(err) {
		t.Fatalf("key1 still present after CleanupAll: %v", err)
	}
	if n := liveCredCount(); n != 0 {
		t.Fatalf("live = %d after CleanupAll", n)
	}
}

func TestWriteTempCredsKeyIsPrivate(t *testing.T) {
	key, _, cleanup, err := WriteTempCreds(api.SshCreds{PrivateKey: "k", Certificate: "c"})
	if err != nil {
		t.Fatal(err)
	}
	defer cleanup()
	fi, err := os.Stat(key)
	if err != nil {
		t.Fatal(err)
	}
	if fi.Mode().Perm()&0o077 != 0 && os.PathSeparator == '/' {
		t.Fatalf("key mode = %v", fi.Mode().Perm())
	}
}

func TestSCPArgsModeForcesSFTPForFilesOnly(t *testing.T) {
	got := SCPArgsMode(Target{Host: "10.0.0.5", Port: 22, User: "ubuntu"}, "k", "c", true, true, "a", "ubuntu@10.0.0.5:/srv")
	if got[0] != "-s" || got[1] != "-r" {
		t.Fatalf("args = %q, want -s -r first", got)
	}
	if strings.Contains(strings.Join(SCPArgs(Target{Port: 22}, "k", "c", false, "a", "b"), " "), " -s") ||
		SCPArgs(Target{Port: 22}, "k", "c", false, "a", "b")[0] == "-s" {
		t.Fatal("-s passed for full access")
	}
}
