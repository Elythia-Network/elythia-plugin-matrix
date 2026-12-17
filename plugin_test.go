package matrix

import (
	"testing"

	"github.com/elythia-network/elythia/plugin"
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
