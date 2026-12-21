package transfer

import (
	"flag"
	"io"
	"reflect"
	"strings"
	"testing"

	sshpkg "github.com/shellius/tui/internal/ssh"
)

func TestParseLocation(t *testing.T) {
	cases := []struct {
		in   string
		want Location
	}{
		// Remote.
		{"web-01:/var/log/app.log", Location{Remote: true, Host: "web-01", Path: "/var/log/app.log"}},
		{"web-01:", Location{Remote: true, Host: "web-01", Path: ""}},
		{"web-01:relative/dir", Location{Remote: true, Host: "web-01", Path: "relative/dir"}},
		{"ubuntu@web-01:~/x", Location{Remote: true, User: "ubuntu", Host: "web-01", Path: "~/x"}},
		{"[fd00::5]:/tmp", Location{Remote: true, Host: "fd00::5", Path: "/tmp"}},
		{"ubuntu@[fd00::5]:/tmp", Location{Remote: true, User: "ubuntu", Host: "fd00::5", Path: "/tmp"}},
		{"web-01:C:\\data\\file.txt", Location{Remote: true, Host: "web-01", Path: "C:\\data\\file.txt"}},
		{"web-01:/a:b", Location{Remote: true, Host: "web-01", Path: "/a:b"}},
		// Local.
		{"file.txt", Location{Path: "file.txt"}},
		{".", Location{Path: "."}},
		{"/abs/path", Location{Path: "/abs/path"}},
		{"./a:b", Location{Path: "./a:b"}},
		{"dir/x:y", Location{Path: "dir/x:y"}},
		{"..\\x:y", Location{Path: "..\\x:y"}},
		// Windows drive letters are always local.
		{"C:\\file", Location{Path: "C:\\file"}},
		{"c:\\Users\\me\\report.csv", Location{Path: "c:\\Users\\me\\report.csv"}},
		{"D:/data/file", Location{Path: "D:/data/file"}},
		{"C:file", Location{Path: "C:file"}},
		{"C:", Location{Path: "C:"}},
		{"\\\\server\\share\\f:x", Location{Path: "\\\\server\\share\\f:x"}},
	}
	for _, c := range cases {
		got, err := ParseLocation(c.in)
		if err != nil {
			t.Errorf("ParseLocation(%q) error: %v", c.in, err)
			continue
		}
		if got != c.want {
			t.Errorf("ParseLocation(%q) = %+v, want %+v", c.in, got, c.want)
		}
	}
}

func TestParseLocationRejectsBrokenRemotes(t *testing.T) {
	for _, in := range []string{"", ":/tmp", "@web-01:/tmp", "ubuntu@:/tmp", "[]:/x"} {
		if _, err := ParseLocation(in); err == nil {
			t.Errorf("ParseLocation(%q) accepted", in)
		}
	}
}

func TestSCPOperandsNeedExactlyOneRemote(t *testing.T) {
	if _, _, idx, err := SCPOperands("web-01:/a", "."); err != nil || idx != 0 {
		t.Fatalf("download: idx=%d err=%v", idx, err)
	}
	if _, _, idx, err := SCPOperands("C:\\a.txt", "web-01:/srv/"); err != nil || idx != 1 {
		t.Fatalf("upload from a Windows path: idx=%d err=%v", idx, err)
	}
	if _, _, _, err := SCPOperands("a", "b"); err == nil || !strings.Contains(err.Error(), "host:path") {
		t.Fatalf("two local paths: err=%v", err)
	}
	if _, _, _, err := SCPOperands("web-01:/a", "web-02:/b"); err == nil || !strings.Contains(err.Error(), "both") {
		t.Fatalf("two remote paths: err=%v", err)
	}
}

func TestSCPOperandStringsRewriteTheRemoteSide(t *testing.T) {
	target := sshpkg.Target{Host: "10.0.0.5", Port: 22, User: "ubuntu"}
	from, to, _, _ := SCPOperands("web-01:/var/log/app.log", "C:\\logs\\")
	src, dst := SCPOperandStrings(from, to, target)
	if src != "ubuntu@10.0.0.5:/var/log/app.log" || dst != "C:\\logs\\" {
		t.Fatalf("download: %q -> %q", src, dst)
	}
	// The cert's principal wins over a typed user@: the cert is only valid for it.
	from, to, _, _ = SCPOperands("./build", "root@web-01:/srv/app")
	src, dst = SCPOperandStrings(from, to, target)
	if src != "./build" || dst != "ubuntu@10.0.0.5:/srv/app" {
		t.Fatalf("upload: %q -> %q", src, dst)
	}
	from, to, _, _ = SCPOperands("web-01:", ".")
	src, _ = SCPOperandStrings(from, to, sshpkg.Target{Host: "fd00::5", User: "ops"})
	if src != "ops@[fd00::5]:" {
		t.Fatalf("ipv6 home: %q", src)
	}
}

func TestParseInterspersedAcceptsFlagsAfterPositionals(t *testing.T) {
	var cf commonFlags
	var recursive bool
	fs := newFlagSet("scp", "", io.Discard, &cf)
	fs.BoolVar(&recursive, "r", false, "")
	pos, err := parseInterspersed(fs, []string{"web-01:/a", "--upload", ".", "-r", "--reason", "fetch logs please", "--duration", "30m"})
	if err != nil {
		t.Fatal(err)
	}
	if !reflect.DeepEqual(pos, []string{"web-01:/a", "."}) {
		t.Fatalf("positional = %q", pos)
	}
	if !cf.upload || !recursive || cf.reason != "fetch logs please" || cf.duration.Minutes() != 30 {
		t.Fatalf("flags = %+v r=%v", cf, recursive)
	}
}

func TestParseInterspersedStopsAtDoubleDash(t *testing.T) {
	var cf commonFlags
	fs := newFlagSet("scp", "", io.Discard, &cf)
	pos, err := parseInterspersed(fs, []string{"--", "-r", "web-01:/a"})
	if err != nil {
		t.Fatal(err)
	}
	if !reflect.DeepEqual(pos, []string{"-r", "web-01:/a"}) {
		t.Fatalf("positional = %q", pos)
	}
}

func TestParseInterspersedHelp(t *testing.T) {
	var cf commonFlags
	fs := newFlagSet("sftp", "", io.Discard, &cf)
	if _, err := parseInterspersed(fs, []string{"--help"}); err != flag.ErrHelp {
		t.Fatalf("err = %v, want flag.ErrHelp", err)
	}
}

func TestSplitUser(t *testing.T) {
	if u, h := splitUser("ubuntu@web-01"); u != "ubuntu" || h != "web-01" {
		t.Fatalf("%q %q", u, h)
	}
	if u, h := splitUser("web-01"); u != "" || h != "web-01" {
		t.Fatalf("%q %q", u, h)
	}
}
