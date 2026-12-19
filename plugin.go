// Package matrix is an Elythia server plugin that adds a Matrix client to the
// Elythia web client. 利用者は自分の homeserver にログインし、Elythia の画面の中で
// Matrix のチャットと通話を使う。
//
// Matrix とのやりとりは全てブラウザの中で行う。サーバー側は、ブラウザに許可を
// 求める宣言 (Elythia-Network/elythia#4477) と、運営者が勧める homeserver を
// 画面へ渡す受け口 (#7) だけを持つ。設計は Elythia-Network/elythia#4476。
package matrix

import (
	"fmt"
	"net/netip"
	"regexp"
	"strconv"
	"strings"

	"github.com/elythia-network/elythia/plugin"
)

// Name is the plugin name. 画面のパス (/plugin/matrix/...) に使われる。
const Name = "matrix"

// Plugin is the entry point referenced by the generated registration code.
var Plugin = plugin.Definition{
	Name:       Name,
	Version:    "0.1.0",
	APIVersion: plugin.APIVersion,
	Browser: plugin.BrowserAllowances{
		// 利用者が選ぶ homeserver と、その homeserver が広告する通話の SFU へ繋ぐ。
		// どちらも前もって分からないので、https の全てを許す。
		ConnectAnyHTTPS: true,
		// E2EE の暗号の処理 (matrix-sdk-crypto-wasm) は WebAssembly で動く。
		WebAssembly: true,
		// 通話の音声。
		Microphone: true,
	},
	Routes: routes,
}

// config mirrors the `plugins.matrix` section of the instance config.
type config struct {
	// DefaultHomeserver is put in the homeserver field of the login form (#7):
	// a server name (`matrix.example`), or an https URL. Empty for none.
	DefaultHomeserver string `json:"defaultHomeserver"`
}

// ConfigResponse is what `POST /api/plugin/matrix/config` returns.
type ConfigResponse struct {
	DefaultHomeserver *string `json:"defaultHomeserver"`
}

// Matrix のサーバー名 (仕様の Appendices の Server Name): DNS の名前か、IPv4 か、角括弧で
// 囲んだ IPv6 に、ポートを付けてよい。ASCII だけなので、国際化ドメインは punycode で書く。
var serverNameRe = regexp.MustCompile(`^(\[[0-9A-Fa-f:.]+\]|[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?)*)(?::([0-9]{1,5}))?$`)

// WHATWG URL が数として読むラベル (10 進と、0x で始まる 16 進)
var numericLabelRe = regexp.MustCompile(`^(?:[0-9]+|0[xX][0-9A-Fa-f]*)$`)

func validServerName(s string) bool {
	m := serverNameRe.FindStringSubmatch(s)
	if m == nil {
		return false
	}
	if m[2] != "" {
		if port, err := strconv.Atoi(m[2]); err != nil || port < 1 || port > 65535 {
			return false
		}
	}
	host := m[1]
	// 画面 (new URL) は、最後のラベルが数の名前を IPv4 として読む (12345 は 0.0.48.57)。
	// 本物の IPv4 か IPv6 だけを通す
	if inner, ok := strings.CutPrefix(host, "["); ok {
		a, err := netip.ParseAddr(strings.TrimSuffix(inner, "]"))
		return err == nil && a.Is6()
	}
	if numericLabelRe.MatchString(host[strings.LastIndex(host, ".")+1:]) {
		a, err := netip.ParseAddr(host)
		return err == nil && a.Is4()
	}
	return true
}

func loadConfig(ctx plugin.Context) (config, error) {
	var c config
	if err := ctx.Config().Unmarshal(&c); err != nil {
		return c, err
	}
	c.DefaultHomeserver = strings.TrimSpace(c.DefaultHomeserver)
	if err := checkHomeserver(c.DefaultHomeserver); err != nil {
		return c, fmt.Errorf("plugins.matrix.defaultHomeserver: %w", err)
	}
	return c, nil
}

func checkHomeserver(v string) error {
	if v == "" {
		return nil
	}
	if len(v) > 255 {
		return fmt.Errorf("255 文字までにしてください")
	}
	// スキームは大文字でもよい (画面も大文字小文字を区別しない)
	if len(v) >= len("https://") && strings.EqualFold(v[:len("https://")], "https://") {
		// 画面は https の homeserver にしか繋がない。パスまでは見ない
		rest := v[len("https://"):]
		host, _, _ := strings.Cut(rest, "/")
		if validServerName(host) && !strings.ContainsAny(rest, " \t\r\n?#") {
			return nil
		}
		return fmt.Errorf("https の URL が正しくありません (%q)", v)
	}
	if validServerName(v) {
		return nil
	}
	return fmt.Errorf("サーバー名 (matrix.example) か https の URL を書いてください (%q)", v)
}

func routes(ctx plugin.Context, r plugin.Router) error {
	cfg, err := loadConfig(ctx)
	if err != nil {
		// 書き間違いに気付かないまま動くより、起動時に落ちた方がよい
		return err
	}
	res := ConfigResponse{}
	if cfg.DefaultHomeserver != "" {
		res.DefaultHomeserver = &cfg.DefaultHomeserver
	}
	// 秘密の値ではないので、ログインしていなくても返す。host.api が POST 固定なので POST にする
	r.POST("/config", func(plugin.Request) (any, error) {
		return res, nil
	})
	return nil
}
