package transfer

import (
	"os"
	"os/exec"
	"runtime"
	"testing"

	"github.com/shellius/tui/internal/api"
	sshpkg "github.com/shellius/tui/internal/ssh"
)

func TestRunChildPropagatesTheExitCodeAndCleansUp(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("uses sh")
	}
	key, _, cleanup, err := sshpkg.WriteTempCreds(api.SshCreds{PrivateKey: "k", Certificate: "c"})
	if err != nil {
		t.Fatal(err)
	}
	// The child can read the key while it runs…
	cmd := exec.Command("sh", "-c", `test -s "$1" && exit 3`, "sh", key)
	cmd.Stdin, cmd.Stdout, cmd.Stderr = nil, os.Stderr, os.Stderr
	code, err := runChild(cmd, cleanup)
	if err != nil || code != 3 {
		t.Fatalf("code=%d err=%v", code, err)
	}
	// …and it is gone afterwards.
	if _, err := os.Stat(key); !os.IsNotExist(err) {
		t.Fatalf("key left on disk: %v", err)
	}
}

func TestRunChildMissingBinaryStillCleansUp(t *testing.T) {
	cleaned := false
	code, err := runChild(exec.Command("shellius-no-such-binary-xyz"), func() { cleaned = true })
	if err == nil || code != 127 || !cleaned {
		t.Fatalf("code=%d err=%v cleaned=%v", code, err, cleaned)
	}
}
