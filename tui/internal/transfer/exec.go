package transfer

import (
	"errors"
	"fmt"
	"os"
	"os/exec"
	"os/signal"
	"syscall"
)

// runChild runs cmd with the terminal's stdio and returns its exit code.
// cleanup runs once the child has exited, on every path.
//
// Ctrl-C is delivered by the terminal to the whole foreground process group,
// so sftp/scp already receive it (sftp uses it to abort a transfer and keeps
// its prompt). This process must not die from the same signal — that would
// skip cleanup and leave the key on disk — so SIGINT is swallowed here.
// SIGTERM and SIGHUP are not sent to the child by the terminal, so they are
// passed on; the child exits and cleanup still runs.
func runChild(cmd *exec.Cmd, cleanup func()) (int, error) {
	defer cleanup()

	if cmd.Stdin == nil {
		cmd.Stdin = os.Stdin
	}
	if cmd.Stdout == nil {
		cmd.Stdout = os.Stdout
	}
	if cmd.Stderr == nil {
		cmd.Stderr = os.Stderr
	}

	sigs := make(chan os.Signal, 4)
	signal.Notify(sigs, os.Interrupt, syscall.SIGTERM, syscall.SIGHUP)
	defer signal.Stop(sigs)

	if err := cmd.Start(); err != nil {
		if errors.Is(err, exec.ErrNotFound) {
			return 127, fmt.Errorf("%s not found in PATH; install the OpenSSH client (`shellius doctor` checks for it)", cmd.Path)
		}
		return 1, fmt.Errorf("start %s: %w", cmd.Path, err)
	}

	done := make(chan struct{})
	go func() {
		for {
			select {
			case <-done:
				return
			case sig := <-sigs:
				if sig == os.Interrupt {
					continue
				}
				if err := cmd.Process.Signal(sig); err != nil {
					// Windows cannot deliver SIGTERM to another process.
					_ = cmd.Process.Kill()
				}
			}
		}
	}()

	err := cmd.Wait()
	close(done)
	if err == nil {
		return 0, nil
	}
	var exitErr *exec.ExitError
	if errors.As(err, &exitErr) {
		code := exitErr.ExitCode()
		if code < 0 {
			code = 1
		}
		return code, nil
	}
	return 1, err
}
