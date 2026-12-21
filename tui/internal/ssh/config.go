package ssh

import (
	"fmt"
	"os"
	"path/filepath"
	"sync"

	"github.com/shellius/tui/internal/api"
)

// liveCreds tracks every temp credential directory that has been written and
// not yet cleaned up, so CleanupAll can wipe them on an exit path that never
// reached the per-session cleanup (a signal, a panic unwinding main, the TUI
// quitting while a subprocess was being set up).
var (
	liveMu    sync.Mutex
	liveCreds = map[string]func(){}
)

// WriteTempCreds writes the private key and signed certificate from creds into
// a temporary directory. It returns the paths to both files and a cleanup
// function that securely removes the directory. The caller MUST call cleanup
// when done. Cleanup is idempotent and safe to call from several goroutines.
func WriteTempCreds(creds api.SshCreds) (keyPath, certPath string, cleanup func(), err error) {
	dir, err := os.MkdirTemp("", "shellius-ssh-*")
	if err != nil {
		return "", "", nil, fmt.Errorf("create temp dir: %w", err)
	}

	var once sync.Once
	cleanup = func() {
		once.Do(func() {
			// Overwrite key material with zeros before removal.
			for _, p := range []string{filepath.Join(dir, "id"), filepath.Join(dir, "id-cert.pub")} {
				if info, statErr := os.Stat(p); statErr == nil && info.Size() > 0 {
					zeros := make([]byte, info.Size())
					_ = os.WriteFile(p, zeros, 0600)
				}
			}
			_ = os.RemoveAll(dir)
			liveMu.Lock()
			delete(liveCreds, dir)
			liveMu.Unlock()
		})
	}

	liveMu.Lock()
	liveCreds[dir] = cleanup
	liveMu.Unlock()

	keyPath = filepath.Join(dir, "id")
	certPath = filepath.Join(dir, "id-cert.pub")

	if err := os.WriteFile(keyPath, []byte(creds.PrivateKey), 0600); err != nil {
		cleanup()
		return "", "", nil, fmt.Errorf("write private key: %w", err)
	}

	if err := os.WriteFile(certPath, []byte(creds.Certificate), 0644); err != nil {
		cleanup()
		return "", "", nil, fmt.Errorf("write certificate: %w", err)
	}

	return keyPath, certPath, cleanup, nil
}

// CleanupAll removes every temp credential directory still on disk. Call it
// on the way out of the process (deferred in main paths, and from signal
// handlers) so a key never outlives the shellius process that wrote it.
func CleanupAll() {
	liveMu.Lock()
	fns := make([]func(), 0, len(liveCreds))
	for _, fn := range liveCreds {
		fns = append(fns, fn)
	}
	liveMu.Unlock()
	for _, fn := range fns {
		fn()
	}
}

// liveCredCount reports how many temp credential directories are open. Tests only.
func liveCredCount() int {
	liveMu.Lock()
	defer liveMu.Unlock()
	return len(liveCreds)
}
