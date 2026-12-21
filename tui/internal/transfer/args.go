// Package transfer implements `shellius sftp` and `shellius scp`: resolve a
// Shellius host, find (or request) an approved SSH grant for it, fetch
// short-lived credentials, and run the native OpenSSH client with them.
package transfer

import (
	"errors"
	"flag"
	"fmt"
	"strings"
)

// Location is one scp operand.
type Location struct {
	// Remote is true for `[user@]host:path`.
	Remote bool
	// User is the optional `user@` prefix of a remote operand.
	User string
	// Host is the Shellius host name of a remote operand (as typed: a display
	// name, hostname or id, resolved later against the host list).
	Host string
	// Path is the path part: the whole argument for a local operand, the
	// text after the colon for a remote one (may be empty = remote home).
	Path string
}

// ParseLocation classifies an scp operand as local or `[user@]host:path`.
//
// It follows OpenSSH's own rule (a colon before any slash makes it remote,
// `[...]` brackets an IPv6 literal) plus the Windows rule that a single
// letter followed by a colon is a drive (`C:\file`, `C:/file`, `C:file`), so
// a Windows path is never mistaken for a host called "C". A path separator
// (`/` or `\`) before the first colon makes it local: `./a:b`, `dir\x:y`.
func ParseLocation(arg string) (Location, error) {
	if arg == "" {
		return Location{}, errors.New("empty path")
	}
	if isDriveLetter(arg) {
		return Location{Path: arg}, nil
	}

	colon := -1
	inBracket := false
	for i := 0; i < len(arg); i++ {
		c := arg[i]
		switch {
		case c == '[' && (i == 0 || arg[i-1] == '@'):
			inBracket = true
		case c == ']' && inBracket:
			inBracket = false
		case (c == '/' || c == '\\') && !inBracket:
			return Location{Path: arg}, nil
		case c == ':' && !inBracket:
			colon = i
		}
		if colon >= 0 {
			break
		}
	}
	if colon < 0 {
		return Location{Path: arg}, nil
	}

	hostPart, path := arg[:colon], arg[colon+1:]
	loc := Location{Remote: true, Path: path}
	if at := strings.LastIndex(hostPart, "@"); at >= 0 {
		loc.User, hostPart = hostPart[:at], hostPart[at+1:]
		if loc.User == "" {
			return Location{}, fmt.Errorf("%q: empty user before @", arg)
		}
	}
	if strings.HasPrefix(hostPart, "[") && strings.HasSuffix(hostPart, "]") {
		hostPart = hostPart[1 : len(hostPart)-1]
	}
	if hostPart == "" {
		return Location{}, fmt.Errorf("%q: missing host before ':'", arg)
	}
	loc.Host = hostPart
	return loc, nil
}

// isDriveLetter reports a Windows drive prefix: one ASCII letter then ':'.
func isDriveLetter(s string) bool {
	if len(s) < 2 || s[1] != ':' {
		return false
	}
	c := s[0]
	return (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z')
}

// SCPOperands validates `<src> <dst>`: exactly one side must be remote.
// It returns both locations and which index (0 or 1) is the remote one.
func SCPOperands(src, dst string) (from, to Location, remoteIdx int, err error) {
	from, err = ParseLocation(src)
	if err != nil {
		return from, to, -1, fmt.Errorf("source: %w", err)
	}
	to, err = ParseLocation(dst)
	if err != nil {
		return from, to, -1, fmt.Errorf("destination: %w", err)
	}
	switch {
	case from.Remote && to.Remote:
		return from, to, -1, errors.New("both paths are remote; one side must be a local path (copying between two servers is not supported)")
	case !from.Remote && !to.Remote:
		return from, to, -1, errors.New("neither path is remote; write the server side as host:path, e.g. web-01:/var/log/app.log")
	case from.Remote:
		return from, to, 0, nil
	default:
		return from, to, 1, nil
	}
}

// parseInterspersed parses flags that may appear before, between or after
// positional arguments (`shellius sftp web-01 --upload`), which the standard
// flag package does not allow on its own. Everything after `--` is
// positional.
func parseInterspersed(fs *flag.FlagSet, args []string) ([]string, error) {
	var tail []string
	for i, a := range args {
		if a == "--" {
			tail = append(tail, args[i+1:]...)
			args = args[:i]
			break
		}
	}
	var positional []string
	for {
		if err := fs.Parse(args); err != nil {
			return nil, err
		}
		rest := fs.Args()
		if len(rest) == 0 {
			break
		}
		positional = append(positional, rest[0])
		args = rest[1:]
	}
	return append(positional, tail...), nil
}
