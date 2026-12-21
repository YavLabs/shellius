package ssh

import (
	"os/exec"
	"strconv"
	"strings"

	"github.com/shellius/tui/internal/api"
)

// Target is where a native ssh/sftp/scp client should connect.
type Target struct {
	// Host is the address to dial: the IP the backend resolved when it issued
	// the credentials, falling back to the hostname only when it gave none.
	Host string
	// Display is a human name for messages (the server hostname).
	Display string
	Port    int
	User    string

	// HostKeyFingerprint / HostKeyAlgorithm are the backend's pin for the
	// server ("SHA256:…", e.g. "ssh-ed25519"), empty when it has none.
	HostKeyFingerprint string
	HostKeyAlgorithm   string
	// KnownHostsFile and HostKeyVerified are set by PrepareHostKeys.
	KnownHostsFile  string
	HostKeyVerified bool
}

// ResolveTarget picks the address, port and user for a native client from the
// issued credentials, falling back to what the host list knows.
//
// The backend's resolved Address wins over the hostname for the same reason
// it does for `ssh`: the user's local DNS may resolve the display name to a
// machine that does not trust the Shellius CA.
func ResolveTarget(creds api.SshCreds, host api.Host) Target {
	t := Target{
		Host:               creds.Address,
		Display:            creds.Hostname,
		Port:               creds.Port,
		User:               creds.Username,
		HostKeyFingerprint: creds.HostKeyFingerprint,
		HostKeyAlgorithm:   creds.HostKeyAlgorithm,
	}
	if t.Host == "" {
		t.Host = creds.Hostname
	}
	if t.Host == "" {
		t.Host = host.Hostname
	}
	if t.Display == "" {
		t.Display = host.Hostname
	}
	if t.Display == "" {
		t.Display = t.Host
	}
	if t.Port == 0 {
		t.Port = host.Port
	}
	if t.Port == 0 {
		t.Port = 22
	}
	if t.User == "" {
		t.User = host.Principal
	}
	if t.User == "" {
		t.User = "root"
	}
	return t
}

// hostForArg brackets IPv6 literals so `user@host` and `user@host:path` stay
// unambiguous for sftp/scp, which split on the first colon otherwise.
func hostForArg(host string) string {
	if strings.Contains(host, ":") && !strings.HasPrefix(host, "[") {
		return "[" + host + "]"
	}
	return host
}

// RemoteSpec formats `user@host` (path == nil) or `user@host:path` for a
// native client.
func RemoteSpec(user, host string, path *string) string {
	s := hostForArg(host)
	if user != "" {
		s = user + "@" + s
	}
	if path != nil {
		s += ":" + *path
	}
	return s
}

// commonOpts are the options shared by sftp and scp: certificate auth with
// the issued key, host-key checking against the per-run known_hosts written
// by PrepareHostKeys (StrictHostKeyChecking=yes when Shellius has a pin,
// accept-new otherwise — see hostkey.go), and a bounded connect so a host
// behind a VPN the user is not on fails fast.
func commonOpts(t Target, keyPath, certPath string) []string {
	port := t.Port
	if port == 0 {
		port = 22
	}
	opts := []string{
		"-i", keyPath,
		"-o", "CertificateFile=" + certPath,
	}
	opts = append(opts, hostKeyOpts(t)...)
	return append(opts,
		"-o", "ConnectTimeout=10",
		// sftp and scp both spell the port flag -P (ssh uses -p).
		"-P", strconv.Itoa(port),
	)
}

// SFTPArgs returns the argument list for an interactive sftp session.
func SFTPArgs(t Target, keyPath, certPath string) []string {
	return append(commonOpts(t, keyPath, certPath), RemoteSpec(t.User, t.Host, nil))
}

// SCPArgs returns the argument list for scp. operands are the source and
// destination exactly as they should reach scp (the remote one already
// rewritten with RemoteSpec). A `--` separates options from operands so a
// local file name that begins with "-" is not read as a flag.
func SCPArgs(t Target, keyPath, certPath string, recursive bool, operands ...string) []string {
	return SCPArgsMode(t, keyPath, certPath, recursive, false, operands...)
}

// SCPArgsMode is SCPArgs with forceSFTP: `-s` makes scp use the SFTP
// protocol (OpenSSH 8.7+; the default from 9.0), which is all a files-only
// certificate (force-command=internal-sftp) allows.
func SCPArgsMode(t Target, keyPath, certPath string, recursive, forceSFTP bool, operands ...string) []string {
	var args []string
	if forceSFTP {
		args = append(args, "-s")
	}
	if recursive {
		args = append(args, "-r")
	}
	args = append(args, commonOpts(t, keyPath, certPath)...)
	args = append(args, "--")
	return append(args, operands...)
}

// BuildSFTPCommand returns an *exec.Cmd for an interactive sftp session. The
// caller sets Stdin/Stdout/Stderr and runs it.
func BuildSFTPCommand(t Target, keyPath, certPath string) *exec.Cmd {
	return exec.Command("sftp", SFTPArgs(t, keyPath, certPath)...)
}

// BuildSCPCommand returns an *exec.Cmd for scp.
func BuildSCPCommand(t Target, keyPath, certPath string, recursive bool, operands ...string) *exec.Cmd {
	return exec.Command("scp", SCPArgs(t, keyPath, certPath, recursive, operands...)...)
}

// BuildSCPCommandMode is BuildSCPCommand with forceSFTP (see SCPArgsMode).
func BuildSCPCommandMode(t Target, keyPath, certPath string, recursive, forceSFTP bool, operands ...string) *exec.Cmd {
	return exec.Command("scp", SCPArgsMode(t, keyPath, certPath, recursive, forceSFTP, operands...)...)
}

// LookTools reports, for each of ssh, sftp and scp, the resolved path or the
// lookup error. Used by `shellius doctor`.
func LookTools() []ToolStatus {
	var out []ToolStatus
	for _, name := range []string{"ssh", "sftp", "scp"} {
		p, err := exec.LookPath(name)
		out = append(out, ToolStatus{Name: name, Path: p, Err: err})
	}
	return out
}

// ToolStatus is one row of LookTools.
type ToolStatus struct {
	Name string
	Path string
	Err  error
}
