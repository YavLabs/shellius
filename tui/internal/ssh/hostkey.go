package ssh

import (
	"errors"
	"fmt"
	"net"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"time"
	"unicode"

	gossh "golang.org/x/crypto/ssh"
	"golang.org/x/crypto/ssh/knownhosts"
)

// Host-key verification for the native clients (ssh, sftp, scp).
//
// Shellius pins a server's host key the first time the backend connects to it
// (the web terminal), but it stores only the key's SHA-256 fingerprint and
// algorithm — not the key itself — so there is no known_hosts line to hand
// to OpenSSH. Instead, before launching the client, the CLI fetches the
// server's host key itself (an SSH key exchange that stops right after the
// server presents its key, no authentication), checks that its fingerprint
// is the pinned one, and writes that key to a per-run known_hosts used with
// StrictHostKeyChecking=yes.
//
// That is sound: the fetch only selects WHICH public key to trust, and the
// real connection then requires the server to prove it holds that key's
// private half. A man in the middle can replay the genuine public key to the
// fetch, but cannot complete the real handshake.
//
// When the server has no pin yet (it was never reached through the web
// terminal) there is nothing to verify against, and the client falls back to
// StrictHostKeyChecking=accept-new with an empty per-run known_hosts: trust on
// first use, scoped to this run, never written to the user's own files.

// ErrHostKeyMismatch is returned when the server presents a host key whose
// fingerprint is not the one Shellius pinned.
var ErrHostKeyMismatch = errors.New("host key does not match the key Shellius pinned for this server")

// errProbeDone aborts the probe handshake once the host key has been seen.
var errProbeDone = errors.New("host key captured")

// HostKeyProbeTimeout bounds the host-key fetch (connect + key exchange).
var HostKeyProbeTimeout = 10 * time.Second

// dialProbe is swapped out by tests.
var dialProbe = func(addr string, timeout time.Duration) (net.Conn, error) {
	return net.DialTimeout("tcp", addr, timeout)
}

// hostKeyAlgorithmsFor maps the pinned key type to the signature algorithms
// to offer, so the server presents the pinned key and not another of its keys.
func hostKeyAlgorithmsFor(algorithm string) []string {
	switch algorithm {
	case "":
		return nil
	case gossh.KeyAlgoRSA:
		return []string{gossh.KeyAlgoRSASHA512, gossh.KeyAlgoRSASHA256, gossh.KeyAlgoRSA}
	default:
		return []string{algorithm}
	}
}

// FetchHostKey connects to host:port and returns the host key the server
// presents for the given algorithm (any algorithm when empty). No
// authentication is attempted.
func FetchHostKey(host string, port int, algorithm string) (gossh.PublicKey, error) {
	addr := net.JoinHostPort(host, strconv.Itoa(port))
	conn, err := dialProbe(addr, HostKeyProbeTimeout)
	if err != nil {
		return nil, fmt.Errorf("connect to %s: %w", addr, err)
	}
	defer conn.Close()
	_ = conn.SetDeadline(time.Now().Add(HostKeyProbeTimeout))

	var captured gossh.PublicKey
	cfg := &gossh.ClientConfig{
		User:              "shellius-hostkey-check",
		HostKeyAlgorithms: hostKeyAlgorithmsFor(algorithm),
		HostKeyCallback: func(_ string, _ net.Addr, key gossh.PublicKey) error {
			captured = key
			return errProbeDone
		},
		Timeout: HostKeyProbeTimeout,
	}
	_, _, _, err = gossh.NewClientConn(conn, addr, cfg)
	if captured != nil {
		return captured, nil
	}
	if err == nil {
		err = errors.New("no host key presented")
	}
	return nil, fmt.Errorf("read host key from %s: %w", addr, err)
}

// knownHostsAddr is the name OpenSSH looks the host up under: `host` on port
// 22, `[host]:port` otherwise.
func knownHostsAddr(host string, port int) string {
	return knownhosts.Normalize(net.JoinHostPort(host, strconv.Itoa(port)))
}

// PrepareHostKeys writes the per-run known_hosts for t into dir (the private
// temp credentials folder, removed with it) and records it on t.
//
// With a pinned fingerprint it verifies the server's key first and fails
// with ErrHostKeyMismatch if it differs; the client then runs with
// StrictHostKeyChecking=yes. Without one it writes an empty file for
// accept-new.
func PrepareHostKeys(t *Target, dir string) error {
	port := t.Port
	if port == 0 {
		port = 22
	}
	path := filepath.Join(dir, "known_hosts")
	var content []byte
	if t.HostKeyFingerprint != "" {
		key, err := FetchHostKey(t.Host, port, t.HostKeyAlgorithm)
		if err != nil {
			return fmt.Errorf("could not verify the host key of %s: %w", t.Display, err)
		}
		if got := gossh.FingerprintSHA256(key); got != t.HostKeyFingerprint {
			return fmt.Errorf("%w: %s presented %s, expected %s (if the server was rebuilt, an admin can reset its pinned host key in Shellius)",
				ErrHostKeyMismatch, t.Display, got, t.HostKeyFingerprint)
		}
		content = []byte(knownhosts.Line([]string{knownHostsAddr(t.Host, port)}, key) + "\n")
	}
	if err := os.WriteFile(path, content, 0600); err != nil {
		return fmt.Errorf("write known_hosts: %w", err)
	}
	t.KnownHostsFile = path
	t.HostKeyVerified = t.HostKeyFingerprint != ""
	return nil
}

// hostKeyOpts are the -o options that decide host-key checking for t.
func hostKeyOpts(t Target) []string {
	switch {
	case t.KnownHostsFile != "" && t.HostKeyVerified:
		return []string{"-o", "StrictHostKeyChecking=yes", "-o", "UserKnownHostsFile=" + t.KnownHostsFile}
	case t.KnownHostsFile != "":
		return []string{"-o", "StrictHostKeyChecking=accept-new", "-o", "UserKnownHostsFile=" + t.KnownHostsFile}
	default:
		// Not prepared (callers should always prepare): never prompt, never
		// touch the user's own known_hosts.
		return []string{"-o", "StrictHostKeyChecking=accept-new", "-o", "UserKnownHostsFile=" + os.DevNull}
	}
}

// ValidateLogin refuses a user or host that a native client could read as
// an option (leading '-', e.g. `-oProxyCommand=…`) or that contains
// whitespace or control characters. Both come from the Shellius API, but the
// CLI passes them to ssh/sftp/scp and must not let one become a flag.
func ValidateLogin(user, host string) error {
	check := func(what, v string, allowEmpty bool) error {
		if v == "" {
			if allowEmpty {
				return nil
			}
			return fmt.Errorf("refusing to connect: empty %s", what)
		}
		if strings.HasPrefix(v, "-") {
			return fmt.Errorf("refusing to connect: %s %q starts with '-'", what, v)
		}
		for _, r := range v {
			if unicode.IsSpace(r) || unicode.IsControl(r) {
				return fmt.Errorf("refusing to connect: %s %q contains whitespace or control characters", what, v)
			}
		}
		return nil
	}
	if err := check("user name", user, true); err != nil {
		return err
	}
	if strings.ContainsAny(user, "@:/") {
		return fmt.Errorf("refusing to connect: user name %q contains '@', ':' or '/'", user)
	}
	if err := check("host", host, false); err != nil {
		return err
	}
	if strings.ContainsAny(host, "@/") {
		return fmt.Errorf("refusing to connect: host %q contains '@' or '/'", host)
	}
	return nil
}

// PrepareTarget validates t and prepares host-key checking for it. dir is
// the temp credentials folder (filepath.Dir of the key path).
func PrepareTarget(t *Target, dir string) error {
	if err := ValidateLogin(t.User, t.Host); err != nil {
		return err
	}
	return PrepareHostKeys(t, dir)
}
