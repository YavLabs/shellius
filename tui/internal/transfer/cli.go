package transfer

import (
	"bufio"
	"context"
	"errors"
	"flag"
	"fmt"
	"io"
	"os"
	"os/exec"
	"os/signal"
	"path/filepath"
	"strings"
	"syscall"
	"time"

	"github.com/mattn/go-isatty"
	"github.com/shellius/tui/internal/api"
	"github.com/shellius/tui/internal/config"
	"github.com/shellius/tui/internal/logx"
	sshpkg "github.com/shellius/tui/internal/ssh"
	"github.com/shellius/tui/internal/tui"
)

// SFTPUsage is the help text for `shellius sftp`.
const SFTPUsage = `Usage: shellius sftp [flags] <host>

Open an interactive sftp session to a Shellius host with short-lived
certificate credentials. <host> is a display name, hostname or id, matched
like the host-list filter in the TUI. [user@]<host> picks the SSH user when
you have more than one.

If you have no approved SSH access to the host, shellius offers to request
it (the same form as the TUI), or requests it straight away with --reason.

Files-only access (SFTP, no shell) works here as well as full access.

Flags:
  --upload            ask for upload in the web Files panel on a new request
  --files-only        make a new request files only (SFTP, no shell)
  --reason TEXT       request access without the form (min 10 characters)
  --duration DUR      length of a new request, e.g. 30m, 2h (default 1h, max 168h)
  -h, --help          show this help

Examples:
  shellius sftp web-01
  shellius sftp ubuntu@web-01 --reason "collect logs for INC-1234" --duration 30m
`

// SCPUsage is the help text for `shellius scp`.
const SCPUsage = `Usage: shellius scp [flags] <src> <dst>

Copy files to or from a Shellius host with short-lived certificate
credentials. Exactly one side is remote, written [user@]host:path, where host
is a Shellius display name, hostname or id. Windows paths such as C:\file are
always local.

If you have no approved SSH access to the host, shellius offers to request
it (the same form as the TUI), or requests it straight away with --reason.

Files-only access (SFTP, no shell) works too: scp then runs in SFTP mode
(-s, OpenSSH 8.7 or later).

Flags:
  -r                  copy directories recursively
  --upload            ask for upload in the web Files panel on a new request
  --files-only        make a new request files only (SFTP, no shell)
  --reason TEXT       request access without the form (min 10 characters)
  --duration DUR      length of a new request, e.g. 30m, 2h (default 1h, max 168h)
  -h, --help          show this help

Examples:
  shellius scp web-01:/var/log/app.log .
  shellius scp -r ./build web-01:/srv/app
  shellius scp C:\Users\me\report.csv ubuntu@web-01:~/
`

type commonFlags struct {
	upload    bool
	filesOnly bool
	reason    string
	duration  time.Duration
}

func newFlagSet(name, usage string, stderr io.Writer, cf *commonFlags) *flag.FlagSet {
	fs := flag.NewFlagSet(name, flag.ContinueOnError)
	fs.SetOutput(stderr)
	fs.Usage = func() { fmt.Fprint(stderr, usage) }
	fs.BoolVar(&cf.upload, "upload", false, "")
	fs.BoolVar(&cf.filesOnly, "files-only", false, "")
	fs.StringVar(&cf.reason, "reason", "", "")
	fs.DurationVar(&cf.duration, "duration", 0, "")
	return fs
}

// RunSFTP implements `shellius sftp`. It returns the process exit code.
func RunSFTP(cfg *config.Config, args []string) int {
	var cf commonFlags
	fs := newFlagSet("sftp", SFTPUsage, os.Stderr, &cf)
	pos, err := parseInterspersed(fs, args)
	if err != nil {
		if errors.Is(err, flag.ErrHelp) {
			return 0
		}
		return 2
	}
	if len(pos) != 1 {
		fmt.Fprint(os.Stderr, SFTPUsage)
		return 2
	}
	user, hostQuery := splitUser(pos[0])

	return run(cfg, "sftp", Options{
		HostQuery: hostQuery,
		User:      user,
		Upload:    cf.upload,
		FilesOnly: cf.filesOnly,
		Reason:    cf.reason,
		Duration:  cf.duration,
	}, func(g Grant, keyPath, certPath string) *exec.Cmd {
		return sshpkg.BuildSFTPCommand(g.Target, keyPath, certPath)
	})
}

// RunSCP implements `shellius scp`. It returns the process exit code.
func RunSCP(cfg *config.Config, args []string) int {
	var cf commonFlags
	var recursive bool
	fs := newFlagSet("scp", SCPUsage, os.Stderr, &cf)
	fs.BoolVar(&recursive, "r", false, "")
	pos, err := parseInterspersed(fs, args)
	if err != nil {
		if errors.Is(err, flag.ErrHelp) {
			return 0
		}
		return 2
	}
	if len(pos) != 2 {
		fmt.Fprint(os.Stderr, SCPUsage)
		return 2
	}
	from, to, remoteIdx, err := SCPOperands(pos[0], pos[1])
	if err != nil {
		fmt.Fprintf(os.Stderr, "shellius scp: %v\n", err)
		return 2
	}
	remote := from
	if remoteIdx == 1 {
		remote = to
	}

	return run(cfg, "scp", Options{
		HostQuery: remote.Host,
		User:      remote.User,
		Upload:    cf.upload,
		FilesOnly: cf.filesOnly,
		Reason:    cf.reason,
		Duration:  cf.duration,
	}, func(g Grant, keyPath, certPath string) *exec.Cmd {
		src, dst := SCPOperandStrings(from, to, g.Target)
		// A files-only certificate forces internal-sftp, so the legacy scp
		// protocol (which runs `scp -t` on the target) can't work: SFTP mode.
		return sshpkg.BuildSCPCommandMode(g.Target, keyPath, certPath, recursive, g.Creds.IsFilesOnly(), src, dst)
	})
}

// SCPOperandStrings renders the two operands for scp, the remote one
// rewritten from `[user@]shellius-host:path` to `user@ip:path`.
func SCPOperandStrings(from, to Location, t sshpkg.Target) (string, string) {
	render := func(l Location) string {
		if !l.Remote {
			return l.Path
		}
		path := l.Path
		return sshpkg.RemoteSpec(t.User, t.Host, &path)
	}
	return render(from), render(to)
}

// splitUser splits an optional `user@` off a host argument.
func splitUser(arg string) (user, host string) {
	if at := strings.LastIndex(arg, "@"); at > 0 {
		return arg[:at], arg[at+1:]
	}
	return "", arg
}

// run is the shared body of RunSFTP / RunSCP.
func run(cfg *config.Config, tool string, opts Options, build func(Grant, string, string) *exec.Cmd) int {
	prefix := "shellius " + tool + ": "
	if cfg.ServerURL == "" || cfg.AccessToken == "" {
		fmt.Fprintln(os.Stderr, prefix+"not signed in. Run: shellius login <https://your-shellius-url> [org-slug]")
		return 1
	}
	// Fail before asking for access, not after an approval.
	if _, err := exec.LookPath(tool); err != nil {
		fmt.Fprintf(os.Stderr, "%s%s not found in PATH; install the OpenSSH client (`shellius doctor` checks for it)\n", prefix, tool)
		return 127
	}

	// Ctrl-C while waiting for an approval stops waiting; nothing has been
	// written to disk yet.
	ctx, stop := signalContext()
	defer stop()
	defer sshpkg.CleanupAll()

	client := api.New(cfg)
	opts.ServerURL = cfg.ServerURL
	grant, err := Acquire(ctx, client, opts, newTermPrompter(client))
	stop()
	if err != nil {
		if errors.Is(err, api.ErrSessionExpired) {
			fmt.Fprintln(os.Stderr, prefix+"your session has expired. Run: shellius login")
			return 1
		}
		fmt.Fprintln(os.Stderr, prefix+err.Error())
		return 1
	}

	keyPath, certPath, cleanup, err := sshpkg.WriteTempCreds(grant.Creds)
	if err != nil {
		fmt.Fprintf(os.Stderr, "%swrite credentials: %v\n", prefix, err)
		return 1
	}
	// Refuse a user/host that ssh could read as an option, and verify the
	// server's host key against Shellius's pin (per-run known_hosts).
	if err := sshpkg.PrepareTarget(&grant.Target, filepath.Dir(keyPath)); err != nil {
		cleanup()
		fmt.Fprintln(os.Stderr, prefix+err.Error())
		return 1
	}
	if !grant.Target.HostKeyVerified {
		logx.Infof("transfer: no pinned host key for %s; trusting it on first use for this run", grant.Target.Display)
	}
	cmd := build(grant, keyPath, certPath)
	if grant.Creds.ExpiresAt != nil {
		fmt.Fprintf(os.Stderr, "Connecting to %s as %s (credentials valid until %s).\n",
			grant.Target.Display, grant.Target.User, grant.Creds.ExpiresAt.Local().Format("2006-01-02 15:04"))
	}
	logx.Infof("transfer: launching %s: host=%s port=%d user=%s request=%s",
		tool, grant.Target.Host, grant.Target.Port, grant.Target.User, grant.RequestID)

	code, err := runChild(cmd, cleanup)
	if err != nil {
		fmt.Fprintln(os.Stderr, prefix+err.Error())
	}
	return code
}

// termPrompter is the Prompter on a real terminal.
type termPrompter struct {
	client *api.Client
	in     *bufio.Reader
	out    io.Writer
	tty    bool
}

func newTermPrompter(client *api.Client) *termPrompter {
	return &termPrompter{
		client: client,
		in:     bufio.NewReader(os.Stdin),
		out:    os.Stderr,
		tty:    isTerminal(os.Stdin) && isTerminal(os.Stdout),
	}
}

func isTerminal(f *os.File) bool {
	fd := f.Fd()
	return isatty.IsTerminal(fd) || isatty.IsCygwinTerminal(fd)
}

func (p *termPrompter) Interactive() bool { return p.tty }

func (p *termPrompter) Confirm(q string) bool {
	fmt.Fprintf(p.out, "%s [Y/n] ", q)
	line, err := p.in.ReadString('\n')
	if err != nil && line == "" {
		fmt.Fprintln(p.out)
		return false
	}
	switch strings.ToLower(strings.TrimSpace(line)) {
	case "", "y", "yes":
		return true
	}
	return false
}

func (p *termPrompter) RequestForm(host api.Host, prefill tui.RequestPrefill) (tui.FormResult, error) {
	return tui.RunAccessRequestForm(p.client, host, prefill)
}

func (p *termPrompter) Infof(format string, args ...interface{}) {
	fmt.Fprintf(p.out, format+"\n", args...)
}

// signalContext is cancelled by Ctrl-C (and SIGTERM). The returned stop
// restores default handling; it is safe to call more than once.
func signalContext() (context.Context, context.CancelFunc) {
	return signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
}
