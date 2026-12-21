package transfer

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/shellius/tui/internal/api"
	"github.com/shellius/tui/internal/config"
	"github.com/shellius/tui/internal/tui"
)

// fakeBackend is a stub Shellius API with just enough of the access-request
// surface for the transfer flow. Same approach as internal/api/client_test.go:
// a real api.Client talking to an httptest server.
type fakeBackend struct {
	mu sync.Mutex

	servers  []map[string]interface{}
	active   []map[string]interface{} // GET /api/access-requests?tab=mine&status=APPROVED
	intent   map[string]interface{}   // GET /api/access-requests/intent
	pollSeq  []string                 // statuses returned by successive GET /:id
	credsErr *apiErr                  // refusal from /ssh-credentials

	submitted []map[string]interface{}
	credsFor  []string
	polls     int
}

type apiErr struct {
	status        int
	code, message string
}

func writeJSON(w http.ResponseWriter, status int, v interface{}) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(v)
}

func ok(w http.ResponseWriter, data interface{}) {
	writeJSON(w, 200, map[string]interface{}{"success": true, "data": data})
}

func (f *fakeBackend) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	f.mu.Lock()
	defer f.mu.Unlock()
	p := r.URL.Path
	switch {
	case p == "/api/servers":
		ok(w, map[string]interface{}{"items": f.servers, "total": len(f.servers), "page": 1, "pageSize": 100})
	case p == "/api/access-requests/intents":
		ok(w, map[string]interface{}{"intents": map[string]interface{}{}})
	case p == "/api/access-requests/intent":
		if f.intent == nil {
			ok(w, map[string]interface{}{})
			return
		}
		ok(w, f.intent)
	case p == "/api/access-requests" && r.Method == http.MethodGet:
		ok(w, map[string]interface{}{"items": f.active, "total": len(f.active)})
	case p == "/api/access-requests" && r.Method == http.MethodPost:
		var body map[string]interface{}
		_ = json.NewDecoder(r.Body).Decode(&body)
		f.submitted = append(f.submitted, body)
		ok(w, map[string]interface{}{"accessRequest": map[string]interface{}{
			"id": "ar-new", "status": "PENDING", "serverId": body["serverId"], "protocol": "SSH",
		}})
	case strings.HasSuffix(p, "/ssh-credentials"):
		id := strings.TrimSuffix(strings.TrimPrefix(p, "/api/access-requests/"), "/ssh-credentials")
		f.credsFor = append(f.credsFor, id)
		if f.credsErr != nil {
			writeJSON(w, f.credsErr.status, map[string]interface{}{"success": false,
				"error": map[string]interface{}{"code": f.credsErr.code, "message": f.credsErr.message}})
			return
		}
		ok(w, map[string]interface{}{"credentials": map[string]interface{}{
			"privateKey": "KEY", "certificate": "CERT", "hostname": "web-01.internal",
			"address": "10.0.0.5", "port": 2222, "username": "ubuntu",
			"expiresAt": time.Now().Add(time.Hour).UTC().Format(time.RFC3339),
		}})
	case strings.HasPrefix(p, "/api/access-requests/"):
		id := strings.TrimPrefix(p, "/api/access-requests/")
		status := "PENDING"
		if f.polls < len(f.pollSeq) {
			status = f.pollSeq[f.polls]
		} else if len(f.pollSeq) > 0 {
			status = f.pollSeq[len(f.pollSeq)-1]
		}
		f.polls++
		ok(w, map[string]interface{}{"accessRequest": map[string]interface{}{
			"id": id, "status": status, "deniedReason": map[bool]string{true: "not today"}[status == "DENIED"],
		}})
	default:
		writeJSON(w, 404, map[string]interface{}{"success": false, "error": map[string]interface{}{"message": "no route " + p}})
	}
}

func newFake() *fakeBackend {
	return &fakeBackend{servers: []map[string]interface{}{
		{"id": "srv-1", "displayName": "web-01", "hostname": "web-01.internal", "port": 22,
			"environment": "prod", "sshUser": "ubuntu", "isActive": true,
			"customer": map[string]interface{}{"id": "c1", "name": "Acme"}},
		{"id": "srv-2", "displayName": "db-01", "hostname": "db-01.internal", "port": 22,
			"environment": "dev", "sshUser": "postgres", "isActive": true,
			"customer": map[string]interface{}{"id": "c1", "name": "Acme"}},
	}}
}

func testClient(t *testing.T, h http.Handler) *api.Client {
	t.Helper()
	srv := httptest.NewServer(h)
	t.Cleanup(srv.Close)
	cfg := &config.Config{
		ServerURL:      srv.URL,
		AccessToken:    "test-access-token",
		RefreshToken:   "test-refresh-token",
		TokenExpiresAt: time.Now().Add(time.Hour),
		Permissions:    []string{},
	}
	cfg.SetPath(filepath.Join(t.TempDir(), "config.yaml"))
	return &api.Client{BaseURL: srv.URL, HTTPClient: srv.Client(), Config: cfg}
}

// stubPrompter records what the flow asked.
type stubPrompter struct {
	interactive bool
	confirm     bool
	form        tui.FormResult
	formErr     error

	asked    []string
	prefills []tui.RequestPrefill
	lines    []string
}

func (s *stubPrompter) Interactive() bool { return s.interactive }
func (s *stubPrompter) Confirm(q string) bool {
	s.asked = append(s.asked, q)
	return s.confirm
}
func (s *stubPrompter) RequestForm(_ api.Host, p tui.RequestPrefill) (tui.FormResult, error) {
	s.prefills = append(s.prefills, p)
	return s.form, s.formErr
}
func (s *stubPrompter) Infof(format string, args ...interface{}) {
	s.lines = append(s.lines, fmt.Sprintf(format, args...))
}

func future(d time.Duration) string { return time.Now().Add(d).UTC().Format(time.RFC3339) }

func TestAcquireUsesTheActiveGrantForTheHost(t *testing.T) {
	f := newFake()
	f.active = []map[string]interface{}{
		{"id": "ar-other-host", "status": "APPROVED", "serverId": "srv-2", "protocol": "SSH", "expiresAt": future(5 * time.Hour)},
		{"id": "ar-rdp", "status": "APPROVED", "serverId": "srv-1", "protocol": "RDP", "expiresAt": future(9 * time.Hour)},
		{"id": "ar-short", "status": "APPROVED", "serverId": "srv-1", "protocol": "SSH", "expiresAt": future(10 * time.Minute)},
		{"id": "ar-long", "status": "APPROVED", "serverId": "srv-1", "protocol": "SSH", "expiresAt": future(2 * time.Hour)},
	}
	c := testClient(t, f)
	p := &stubPrompter{}

	g, err := Acquire(context.Background(), c, Options{HostQuery: "web-01"}, p)
	if err != nil {
		t.Fatal(err)
	}
	if g.RequestID != "ar-long" {
		t.Fatalf("picked %q, want the longest-lived SSH grant for the host", g.RequestID)
	}
	if g.Target.Host != "10.0.0.5" || g.Target.Port != 2222 || g.Target.User != "ubuntu" {
		t.Fatalf("target = %+v", g.Target)
	}
	if len(f.submitted) != 0 || len(p.asked) != 0 {
		t.Fatal("asked for or submitted a request despite an active grant")
	}
}

func TestAcquirePrefersTheGrantForTheNamedUser(t *testing.T) {
	f := newFake()
	f.active = []map[string]interface{}{
		{"id": "ar-ubuntu", "status": "APPROVED", "serverId": "srv-1", "requestedPrincipal": "ubuntu", "expiresAt": future(5 * time.Hour)},
		{"id": "ar-deploy", "status": "APPROVED", "serverId": "srv-1", "requestedPrincipal": "deploy", "expiresAt": future(time.Hour)},
	}
	g, err := Acquire(context.Background(), testClient(t, f), Options{HostQuery: "web-01", User: "deploy"}, &stubPrompter{})
	if err != nil {
		t.Fatal(err)
	}
	if g.RequestID != "ar-deploy" {
		t.Fatalf("picked %q", g.RequestID)
	}
}

func TestAcquireWithReasonSubmitsAndWaitsForApproval(t *testing.T) {
	f := newFake()
	f.intent = map[string]interface{}{"preferredPrincipal": "ubuntu", "fileTransfer": "UPLOAD_ON_REQUEST"}
	f.pollSeq = []string{"PENDING", "APPROVED"}
	c := testClient(t, f)

	g, err := Acquire(context.Background(), c, Options{
		HostQuery:    "web-01",
		Upload:       true,
		Reason:       "copy the nightly export",
		Duration:     30 * time.Minute,
		PollInterval: time.Millisecond,
	}, &stubPrompter{})
	if err != nil {
		t.Fatal(err)
	}
	if g.RequestID != "ar-new" || f.polls != 2 {
		t.Fatalf("request %q after %d polls", g.RequestID, f.polls)
	}
	if len(f.submitted) != 1 {
		t.Fatalf("submitted %d requests", len(f.submitted))
	}
	body := f.submitted[0]
	if body["serverId"] != "srv-1" || body["reason"] != "copy the nightly export" ||
		body["requestedDuration"] != float64(1800) || body["requestedPrincipal"] != "ubuntu" ||
		body["protocol"] != "SSH" || body["fileUploadRequested"] != true {
		t.Fatalf("body = %v", body)
	}
	if len(f.credsFor) != 1 || f.credsFor[0] != "ar-new" {
		t.Fatalf("creds fetched for %v", f.credsFor)
	}
}

func TestAcquireOmitsFileUploadRequestedUnlessAsked(t *testing.T) {
	f := newFake()
	f.pollSeq = []string{"APPROVED"}
	_, err := Acquire(context.Background(), testClient(t, f), Options{
		HostQuery: "web-01", Reason: "copy the nightly export", PollInterval: time.Millisecond,
	}, &stubPrompter{})
	if err != nil {
		t.Fatal(err)
	}
	if _, present := f.submitted[0]["fileUploadRequested"]; present {
		t.Fatalf("fileUploadRequested sent without --upload: %v", f.submitted[0])
	}
	if f.submitted[0]["requestedDuration"] != float64(3600) {
		t.Fatalf("default duration = %v", f.submitted[0]["requestedDuration"])
	}
}

func TestAcquireJoinsAPendingRequestInsteadOfFilingAnother(t *testing.T) {
	f := newFake()
	f.intent = map[string]interface{}{
		"hasPendingRequest":   true,
		"activeAccessRequest": map[string]interface{}{"id": "ar-pending", "status": "PENDING", "protocol": "SSH"},
	}
	f.pollSeq = []string{"APPROVED"}
	g, err := Acquire(context.Background(), testClient(t, f), Options{
		HostQuery: "web-01", Reason: "copy the nightly export", PollInterval: time.Millisecond,
	}, &stubPrompter{})
	if err != nil {
		t.Fatal(err)
	}
	if g.RequestID != "ar-pending" || len(f.submitted) != 0 {
		t.Fatalf("request %q, submitted %d", g.RequestID, len(f.submitted))
	}
}

func TestAcquireReportsADenial(t *testing.T) {
	f := newFake()
	f.pollSeq = []string{"DENIED"}
	_, err := Acquire(context.Background(), testClient(t, f), Options{
		HostQuery: "web-01", Reason: "copy the nightly export", PollInterval: time.Millisecond,
	}, &stubPrompter{})
	if err == nil || !strings.Contains(err.Error(), "denied: not today") {
		t.Fatalf("err = %v", err)
	}
	if len(f.credsFor) != 0 {
		t.Fatal("fetched credentials for a denied request")
	}
}

func TestAcquireStopsWaitingOnCancel(t *testing.T) {
	f := newFake()
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	_, err := Acquire(ctx, testClient(t, f), Options{
		HostQuery: "web-01", Reason: "copy the nightly export", PollInterval: time.Hour,
	}, &stubPrompter{})
	if err == nil || !strings.Contains(err.Error(), "still pending") {
		t.Fatalf("err = %v", err)
	}
}

func TestAcquireRejectsAShortReason(t *testing.T) {
	f := newFake()
	_, err := Acquire(context.Background(), testClient(t, f), Options{HostQuery: "web-01", Reason: "logs"}, &stubPrompter{})
	if err == nil || !strings.Contains(err.Error(), "at least 10") {
		t.Fatalf("err = %v", err)
	}
	if len(f.submitted) != 0 {
		t.Fatal("submitted a request the API would refuse")
	}
}

func TestAcquireWithoutAccessNonInteractiveExplainsHowToAsk(t *testing.T) {
	f := newFake()
	_, err := Acquire(context.Background(), testClient(t, f), Options{HostQuery: "web-01"}, &stubPrompter{interactive: false})
	if !errors.Is(err, ErrNoAccess) || !strings.Contains(err.Error(), "--reason") {
		t.Fatalf("err = %v", err)
	}
}

func TestAcquireInteractiveRunsTheFormWithTheFlags(t *testing.T) {
	f := newFake()
	p := &stubPrompter{interactive: true, confirm: true, form: tui.FormResult{RequestID: "ar-form", Protocol: "SSH"}}
	g, err := Acquire(context.Background(), testClient(t, f), Options{
		HostQuery: "web-01", User: "deploy", Upload: true, Duration: 2 * time.Hour,
	}, p)
	if err != nil {
		t.Fatal(err)
	}
	if g.RequestID != "ar-form" || len(p.asked) != 1 {
		t.Fatalf("request %q, asked %v", g.RequestID, p.asked)
	}
	want := tui.RequestPrefill{Principal: "deploy", Upload: true, SSHOnly: true, DurationSec: 7200}
	if p.prefills[0] != want {
		t.Fatalf("prefill = %+v, want %+v", p.prefills[0], want)
	}
	// The cert is for ubuntu, not the deploy the user typed: say so.
	if len(p.lines) == 0 || !strings.Contains(p.lines[len(p.lines)-1], "connecting as ubuntu") {
		t.Fatalf("no principal note: %v", p.lines)
	}
}

func TestAcquireInteractiveDeclined(t *testing.T) {
	f := newFake()
	p := &stubPrompter{interactive: true, confirm: false}
	_, err := Acquire(context.Background(), testClient(t, f), Options{HostQuery: "web-01"}, p)
	if !errors.Is(err, ErrNoAccess) || len(p.prefills) != 0 {
		t.Fatalf("err = %v, form runs = %d", err, len(p.prefills))
	}
}

func TestAcquireRefusesAnRDPGrantFromTheForm(t *testing.T) {
	f := newFake()
	p := &stubPrompter{interactive: true, confirm: true, form: tui.FormResult{RequestID: "ar-rdp", Protocol: "RDP"}}
	_, err := Acquire(context.Background(), testClient(t, f), Options{HostQuery: "web-01"}, p)
	if err == nil || !strings.Contains(err.Error(), "needs SSH") {
		t.Fatalf("err = %v", err)
	}
}

func TestAcquireKeyDownloadDisabledPointsAtTheFilesPanel(t *testing.T) {
	f := newFake()
	f.active = []map[string]interface{}{{"id": "ar-1", "status": "APPROVED", "serverId": "srv-1", "expiresAt": future(time.Hour)}}
	f.credsErr = &apiErr{status: 403, code: "FORBIDDEN", message: "Key download is disabled by policy. Use the web terminal instead."}
	c := testClient(t, f)

	_, err := Acquire(context.Background(), c, Options{HostQuery: "web-01", ServerURL: c.BaseURL + "/"}, &stubPrompter{})
	var kd *KeyDownloadDisabledError
	if !errors.As(err, &kd) {
		t.Fatalf("err = %T %v", err, err)
	}
	if kd.WebURL != c.BaseURL+"/terminal?requestId=ar-1" {
		t.Fatalf("web URL = %q", kd.WebURL)
	}
	msg := err.Error()
	for _, want := range []string{"Key download is disabled by policy", "Files panel", kd.WebURL} {
		if !strings.Contains(msg, want) {
			t.Errorf("message lacks %q:\n%s", want, msg)
		}
	}
}

func TestAcquirePermissionDeniedIsNotTreatedAsKeyDownloadDisabled(t *testing.T) {
	f := newFake()
	f.active = []map[string]interface{}{{"id": "ar-1", "status": "APPROVED", "serverId": "srv-1", "expiresAt": future(time.Hour)}}
	f.credsErr = &apiErr{status: 403, code: "PERMISSION_DENIED", message: "You don't have permission to do this"}
	_, err := Acquire(context.Background(), testClient(t, f), Options{HostQuery: "web-01"}, &stubPrompter{})
	var kd *KeyDownloadDisabledError
	if errors.As(err, &kd) || err == nil || !strings.Contains(err.Error(), "permission") {
		t.Fatalf("err = %v", err)
	}
}

func TestAcquireFilesOnlyReadOnlyPointsAtTheFilesPage(t *testing.T) {
	f := newFake()
	f.active = []map[string]interface{}{{"id": "ar-1", "status": "APPROVED", "serverId": "srv-1", "expiresAt": future(time.Hour)}}
	f.credsErr = &apiErr{status: 403, code: "FILES_ONLY_READ_ONLY", message: api.FilesOnlyReadOnlyMessage}
	c := testClient(t, f)

	_, err := Acquire(context.Background(), c, Options{HostQuery: "web-01", ServerURL: c.BaseURL + "/"}, &stubPrompter{})
	var ro *FilesOnlyReadOnlyError
	if !errors.As(err, &ro) {
		t.Fatalf("err = %T %v", err, err)
	}
	var kd *KeyDownloadDisabledError
	if errors.As(err, &kd) {
		t.Fatal("FILES_ONLY_READ_ONLY must not fall back to the web terminal")
	}
	msg := err.Error()
	for _, want := range []string{api.FilesOnlyReadOnlyMessage, "Files page", c.BaseURL + "/files"} {
		if !strings.Contains(msg, want) {
			t.Errorf("message lacks %q:\n%s", want, msg)
		}
	}
	if strings.Contains(msg, "/terminal") {
		t.Errorf("message points at the terminal:\n%s", msg)
	}
}

func TestAcquireWrongProtocolIsNotTreatedAsKeyDownloadDisabled(t *testing.T) {
	f := newFake()
	f.active = []map[string]interface{}{{"id": "ar-1", "status": "APPROVED", "serverId": "srv-1", "expiresAt": future(time.Hour)}}
	f.credsErr = &apiErr{status: 403, code: "WRONG_PROTOCOL", message: "This access request is for RDP. Request SSH access to open a terminal, Files or download a key."}
	_, err := Acquire(context.Background(), testClient(t, f), Options{HostQuery: "web-01"}, &stubPrompter{})
	var kd *KeyDownloadDisabledError
	if errors.As(err, &kd) || err == nil || !strings.Contains(err.Error(), "for RDP") {
		t.Fatalf("err = %v", err)
	}
}

func TestClampDuration(t *testing.T) {
	for in, want := range map[time.Duration]int{
		0:                defaultDurationSec,
		10 * time.Second: minDurationSec,
		90 * time.Minute: 5400,
		400 * time.Hour:  maxDurationSec,
	} {
		if got := clampDuration(in); got != want {
			t.Errorf("clampDuration(%v) = %d, want %d", in, got, want)
		}
	}
}

func TestAcquireFilesOnlySendsAccessTypeAndAcceptsFilesOnlyCreds(t *testing.T) {
	f := newFake()
	f.pollSeq = []string{"APPROVED"}
	g, err := Acquire(context.Background(), testClient(t, f), Options{
		HostQuery: "web-01", Reason: "copy the nightly export", FilesOnly: true, PollInterval: time.Millisecond,
	}, &stubPrompter{})
	if err != nil {
		t.Fatal(err)
	}
	if f.submitted[0]["accessType"] != "FILES_ONLY" {
		t.Fatalf("accessType not sent with --files-only: %v", f.submitted[0])
	}
	if g.RequestID != "ar-new" {
		t.Fatalf("request %q", g.RequestID)
	}
}

func TestAcquireOmitsAccessTypeUnlessFilesOnly(t *testing.T) {
	f := newFake()
	f.pollSeq = []string{"APPROVED"}
	if _, err := Acquire(context.Background(), testClient(t, f), Options{
		HostQuery: "web-01", Reason: "copy the nightly export", PollInterval: time.Millisecond,
	}, &stubPrompter{}); err != nil {
		t.Fatal(err)
	}
	if _, present := f.submitted[0]["accessType"]; present {
		t.Fatalf("accessType sent without --files-only: %v", f.submitted[0])
	}
}

func TestFlagsAcceptFilesOnly(t *testing.T) {
	var cf commonFlags
	fs := newFlagSet("sftp", SFTPUsage, io.Discard, &cf)
	pos, err := parseInterspersed(fs, []string{"web-01", "--files-only", "--reason", "copy the nightly export"})
	if err != nil {
		t.Fatal(err)
	}
	if !cf.filesOnly || len(pos) != 1 || pos[0] != "web-01" {
		t.Fatalf("filesOnly=%v pos=%v", cf.filesOnly, pos)
	}
	if !strings.Contains(SFTPUsage, "--files-only") || !strings.Contains(SCPUsage, "--files-only") {
		t.Fatal("--files-only missing from help")
	}
}
