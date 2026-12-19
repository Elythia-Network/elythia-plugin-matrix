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
			h := plugintest.New(t).WithName(Name).WithConfig(tc.config).Routes(Plugin)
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
