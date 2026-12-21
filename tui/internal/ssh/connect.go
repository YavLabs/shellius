package ssh

import (
	"fmt"
	"os/exec"
	"strconv"
)

// BuildTargetCommand returns an *exec.Cmd for an interactive ssh session to a
// Target prepared with PrepareTarget: host-key checking against the per-run
// known_hosts, and a `--` so the destination can never be read as an option.
// The caller sets Stdin/Stdout/Stderr and runs it.
func BuildTargetCommand(t Target, keyPath, certPath string) *exec.Cmd {
	return exec.Command("ssh", SSHArgs(t, keyPath, certPath)...)
}

// SSHArgs returns the argument list BuildTargetCommand runs ssh with.
func SSHArgs(t Target, keyPath, certPath string) []string {
	port := t.Port
	if port == 0 {
		port = 22
	}
	args := []string{
		"-i", keyPath,
		"-o", "CertificateFile=" + certPath,
	}
	args = append(args, hostKeyOpts(t)...)
	return append(args,
		"-o", "ConnectTimeout=10",
		"-p", strconv.Itoa(port),
		"--",
		// ssh takes a bare IPv6 literal (no brackets, unlike sftp/scp).
		t.User+"@"+t.Host,
	)
}

// ValidateSSHAvailable checks that the ssh binary is accessible on PATH.
func ValidateSSHAvailable() error {
	if _, err := exec.LookPath("ssh"); err != nil {
		return fmt.Errorf("ssh not found in PATH: %w", err)
	}
	return nil
}
