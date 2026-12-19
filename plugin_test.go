package matrix

import (
	"strings"
	"testing"

	"github.com/elythia-network/elythia/plugin"
	"github.com/elythia-network/elythia/plugin/plugintest"
)

// TestPluginDeclaresBrowserAllowances pins what the client needs from the
// browser. 1 つでも欠けると、ログイン・E2EE・通話のどれかが CSP で止まる。
func TestPluginDeclaresBrowserAllowances(t *testing.T) {
	want := plugin.BrowserAllowances{ConnectAnyHTTPS: true, WebAssembly: true, Microphone: true}
	if Plugin.Browser != want {
		t.Fatalf("Browser = %+v, want %+v", Plugin.Browser, want)
	}
	if Plugin.Name != Name || Plugin.APIVersion != plugin.APIVersion {
		t.Fatalf("Name/APIVersion = %q/%d", Plugin.Name, Plugin.APIVersion)
	}
}

// TestConfigReturnsDefaultHomeserver checks that the login form gets the
// homeserver the operator recommends, and null when none is set.
func TestConfigReturnsDefaultHomeserver(t *testing.T) {
	cases := []struct {
		name   string
		config map[string]any
		want   *string
	}{
		{"unset", nil, nil},
		{"empty", map[string]any{"defaultHomeserver": "  "}, nil},
		{"server name", map[string]any{"defaultHomeserver": " matrix.example "}, ptr("matrix.example")},
		{"https URL", map[string]any{"defaultHomeserver": "https://matrix.example:8448/"}, ptr("https://matrix.example:8448/")},
		{"uppercase scheme", map[string]any{"defaultHomeserver": "HTTPS://Matrix.Example/_matrix"}, ptr("HTTPS://Matrix.Example/_matrix")},
		{"port", map[string]any{"defaultHomeserver": "matrix.example:65535"}, ptr("matrix.example:65535")},
		{"IPv4", map[string]any{"defaultHomeserver": "192.0.2.1:8448"}, ptr("192.0.2.1:8448")},
		{"IPv6", map[string]any{"defaultHomeserver": "[2001:db8::1]:8448"}, ptr("[2001:db8::1]:8448")},
		{"localhost", map[string]any{"defaultHomeserver": "localhost:8008"}, ptr("localhost:8008")},
		{"digits inside a name", map[string]any{"defaultHomeserver": "1password.example"}, ptr("1password.example")},
		{"punycode", map[string]any{"defaultHomeserver": "xn--r8jz45g.example"}, ptr("xn--r8jz45g.example")},
		// Viper はキーを小文字にする
		{"lowercased key", map[string]any{"defaulthomeserver": "matrix.example"}, ptr("matrix.example")},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			h := plugintest.New(t).WithName(Name).WithConfig(tc.config).WithDB(testDB(t)).Routes(Plugin)
			res, err := h.Call(t, "POST /config", plugintest.Request{Body: `{}`})
			if err != nil {
				t.Fatal(err)
			}
			got := res.(ConfigResponse).DefaultHomeserver
			if (got == nil) != (tc.want == nil) || (got != nil && *got != *tc.want) {
				t.Fatalf("defaultHomeserver = %v, want %v", deref(got), deref(tc.want))
			}
		})
	}
}

// TestConfigRejectsMalformedHomeserver stops the start-up on a value the
// login form could not use, rather than showing users a broken default.
func TestConfigRejectsMalformedHomeserver(t *testing.T) {
	for _, v := range []string{
		"http://matrix.example",
		"https://",
		"https://matrix.example/?x=1",
		"https://matrix example",
		"https://matrix.example/a b",
		"https://matrix.example/#x",
		"https://matrix.example\\evil.example",
		"https://user@matrix.example",
		":",
		"-",
		".",
		"::1",
		"a..b",
		"-matrix.example",
		"matrix.example:abc",
		"matrix.example:0",
		"matrix.example:65536",
		"https://matrix.example:99999",
		"例え.example",
		"12345",
		"999.1.1.1",
		"1.2.3",
		"a.0",
		"0x7f.1",
		"matrix.0x1",
		"host.0x",
		"0x7f000001",
		"[:]",
		"[1.2.3.4]",
		"[fe80::1%eth0]",
		"https://999.1.1.1",
		"matrix.example/path",
		"@alice:matrix.example",
		"javascript:alert(1)",
		strings.Repeat("a", 256),
	} {
		h := plugintest.New(t).WithName(Name).WithConfig(map[string]any{"defaultHomeserver": v})
		if err := Plugin.Routes(h.Context(), nopRouter{}); err == nil || !strings.Contains(err.Error(), "defaultHomeserver") {
			t.Errorf("%q: err = %v, want a defaultHomeserver error", v, err)
		}
	}
}

type nopRouter struct{}

func (nopRouter) GET(string, plugin.Handler)  {}
func (nopRouter) POST(string, plugin.Handler) {}

func ptr(s string) *string { return &s }

func deref(p *string) string {
	if p == nil {
		return "<nil>"
	}
	return *p
}

func callConfig(t *testing.T, h plugintest.Handlers) *string {
	t.Helper()
	res, err := h.Call(t, "POST /config", plugintest.Request{Body: `{}`})
	if err != nil {
		t.Fatal(err)
	}
	return res.(ConfigResponse).DefaultHomeserver
}

// TestAdminSettingsOverrideTheConfigFile checks the control panel's value
// wins without a restart, an empty one recommends nothing, and resetting
// goes back to the config file (#14).
func TestAdminSettingsOverrideTheConfigFile(t *testing.T) {
	h := plugintest.New(t).WithName(Name).WithConfig(map[string]any{"defaultHomeserver": "matrix.example"}).WithDB(testDB(t)).Routes(Plugin)
	admin := func(path, body string) (any, error) {
		return h.Call(t, "POST "+path, plugintest.Request{UserID: "admin", Administrator: true, Body: body})
	}

	if got := deref(callConfig(t, h)); got != "matrix.example" {
		t.Fatalf("before saving: %s, want the config file's value", got)
	}
	res, err := admin("/admin/settings", `{}`)
	if err != nil {
		t.Fatal(err)
	}
	if s := res.(AdminSettings); s.DefaultHomeserver != nil || deref(s.ConfigDefaultHomeserver) != "matrix.example" {
		t.Fatalf("settings before saving = %v / %v", deref(s.DefaultHomeserver), deref(s.ConfigDefaultHomeserver))
	}

	if _, err := admin("/admin/settings/set", `{"defaultHomeserver":" other.example "}`); err != nil {
		t.Fatal(err)
	}
	if got := deref(callConfig(t, h)); got != "other.example" {
		t.Fatalf("after saving: %s", got)
	}
	res, _ = admin("/admin/settings", `{}`)
	if s := res.(AdminSettings); deref(s.DefaultHomeserver) != "other.example" {
		t.Fatalf("saved = %s", deref(s.DefaultHomeserver))
	}

	// 空で保存すると「勧めない」。設定ファイルの値には戻らない
	if _, err := admin("/admin/settings/set", `{"defaultHomeserver":""}`); err != nil {
		t.Fatal(err)
	}
	if got := callConfig(t, h); got != nil {
		t.Fatalf("after saving empty: %s, want none", *got)
	}
	res, _ = admin("/admin/settings", `{}`)
	if s := res.(AdminSettings); s.DefaultHomeserver == nil || *s.DefaultHomeserver != "" {
		t.Fatalf("saved empty = %v, want an empty saved value", s.DefaultHomeserver)
	}

	if _, err := admin("/admin/settings/reset", `{}`); err != nil {
		t.Fatal(err)
	}
	if got := deref(callConfig(t, h)); got != "matrix.example" {
		t.Fatalf("after reset: %s, want the config file's value", got)
	}
}

// TestAdminSettingsAreForAdministratorsOnly keeps moderators and users out,
// and checks the value the same way as the config file.
func TestAdminSettingsAreForAdministratorsOnly(t *testing.T) {
	h := plugintest.New(t).WithName(Name).WithDB(testDB(t)).Routes(Plugin)
	for _, path := range []string{"/admin/settings", "/admin/settings/set", "/admin/settings/reset"} {
		for name, req := range map[string]plugintest.Request{
			"user":      {UserID: "u", Body: `{"defaultHomeserver":"evil.example"}`},
			"moderator": {UserID: "m", Moderator: true, Body: `{"defaultHomeserver":"evil.example"}`},
			"anonymous": {Body: `{"defaultHomeserver":"evil.example"}`},
		} {
			if _, err := h.Call(t, "POST "+path, req); err == nil || !strings.Contains(err.Error(), "管理者") {
				t.Errorf("%s %s: err = %v, want forbidden", name, path, err)
			}
		}
	}
	if got := callConfig(t, h); got != nil {
		t.Fatalf("a refused save took effect: %s", *got)
	}

	for _, v := range []string{"http://matrix.example", "12345", "matrix example"} {
		_, err := h.Call(t, "POST /admin/settings/set", plugintest.Request{UserID: "a", Administrator: true, Body: `{"defaultHomeserver":"` + v + `"}`})
		if err == nil {
			t.Errorf("%q was saved", v)
		}
	}
	if _, err := h.Call(t, "POST /admin/settings/set", plugintest.Request{UserID: "a", Administrator: true, Body: `{"defaultHomeserver":"x","extra":1}`}); err == nil {
		t.Error("an unknown field was accepted")
	}
	if got := callConfig(t, h); got != nil {
		t.Fatalf("a malformed value took effect: %s", *got)
	}
}
