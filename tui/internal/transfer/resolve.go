package transfer

import (
	"fmt"
	"sort"
	"strings"

	"github.com/shellius/tui/internal/api"
	"github.com/shellius/tui/internal/tui"
)

// maxCandidates caps the list printed for an ambiguous host name.
const maxCandidates = 10

// ResolveHost finds the one host `query` names.
//
// An exact, case-insensitive match on id, display name or hostname wins.
// Otherwise the host-list filter's own fuzzy match is used (tui.MatchHosts),
// so whatever narrows the TUI list to one row also works here. Several
// matches is an error that lists them, never a guess: copying a file to the
// wrong server is not a recoverable mistake.
func ResolveHost(hosts []api.Host, query string) (api.Host, error) {
	q := strings.TrimSpace(query)
	if q == "" {
		return api.Host{}, fmt.Errorf("no host given")
	}

	var exact []api.Host
	for _, h := range hosts {
		if strings.EqualFold(h.ID, q) || strings.EqualFold(h.Name, q) || strings.EqualFold(h.Hostname, q) {
			exact = append(exact, h)
		}
	}
	switch len(exact) {
	case 1:
		return exact[0], nil
	case 0:
	default:
		return api.Host{}, ambiguous(q, exact)
	}

	matches := tui.MatchHosts(hosts, q)
	switch len(matches) {
	case 0:
		return api.Host{}, fmt.Errorf("no host matches %q (run `shellius` and open /servers to see the hosts you can reach)", q)
	case 1:
		return matches[0], nil
	default:
		return api.Host{}, ambiguous(q, matches)
	}
}

func ambiguous(q string, hosts []api.Host) error {
	sorted := append([]api.Host(nil), hosts...)
	sort.Slice(sorted, func(i, j int) bool { return label(sorted[i]) < label(sorted[j]) })
	var b strings.Builder
	fmt.Fprintf(&b, "%q matches %d hosts; use the full name or hostname:", q, len(sorted))
	for i, h := range sorted {
		if i == maxCandidates {
			fmt.Fprintf(&b, "\n  … and %d more", len(sorted)-maxCandidates)
			break
		}
		fmt.Fprintf(&b, "\n  %s", label(h))
	}
	return fmt.Errorf("%s", b.String())
}

func label(h api.Host) string {
	name := h.Name
	if name == "" {
		name = h.Hostname
	}
	var meta []string
	if h.Hostname != "" && h.Hostname != name {
		meta = append(meta, h.Hostname)
	}
	if h.CustomerName != "" {
		meta = append(meta, h.CustomerName)
	}
	if h.Environment != "" {
		meta = append(meta, h.Environment)
	}
	if len(meta) == 0 {
		return name
	}
	return name + " (" + strings.Join(meta, ", ") + ")"
}
