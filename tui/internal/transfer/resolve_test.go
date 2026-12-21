package transfer

import (
	"strings"
	"testing"

	"github.com/shellius/tui/internal/api"
)

var inventory = []api.Host{
	{ID: "srv-1", Name: "web-01", Hostname: "web-01.acme.internal", CustomerName: "Acme", Environment: "prod"},
	{ID: "srv-2", Name: "web-02", Hostname: "web-02.acme.internal", CustomerName: "Acme", Environment: "dev"},
	{ID: "srv-3", Name: "db-primary", Hostname: "db1.beta.internal", CustomerName: "Beta", Environment: "prod"},
	{ID: "srv-4", Name: "web-01", Hostname: "web-01.beta.internal", CustomerName: "Beta", Environment: "dev"},
}

func TestResolveHostExactHostnameAndID(t *testing.T) {
	for q, want := range map[string]string{
		"web-01.acme.internal": "srv-1",
		"WEB-02":               "srv-2",
		"srv-3":                "srv-3",
		"db-primary":           "srv-3",
	} {
		h, err := ResolveHost(inventory, q)
		if err != nil || h.ID != want {
			t.Errorf("ResolveHost(%q) = %q, %v; want %q", q, h.ID, err, want)
		}
	}
}

func TestResolveHostFuzzyLikeTheHostList(t *testing.T) {
	h, err := ResolveHost(inventory, "db1")
	if err != nil || h.ID != "srv-3" {
		t.Fatalf("db1 -> %q, %v", h.ID, err)
	}
}

func TestResolveHostRefusesToGuess(t *testing.T) {
	_, err := ResolveHost(inventory, "web-01")
	if err == nil || !strings.Contains(err.Error(), "matches 2 hosts") {
		t.Fatalf("duplicate display name: %v", err)
	}
	if !strings.Contains(err.Error(), "web-01.beta.internal") {
		t.Fatalf("candidates not listed: %v", err)
	}
	if _, err := ResolveHost(inventory, "web"); err == nil {
		t.Fatal("fuzzy multi-match accepted")
	}
	if _, err := ResolveHost(inventory, "nothing-like-this"); err == nil || !strings.Contains(err.Error(), "no host matches") {
		t.Fatalf("no match: %v", err)
	}
}
