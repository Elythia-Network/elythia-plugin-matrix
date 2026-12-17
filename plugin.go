// Package matrix is an Elythia server plugin that adds a Matrix client to the
// Elythia web client. 利用者は自分の homeserver にログインし、Elythia の画面の中で
// Matrix のチャットと通話を使う。
//
// Matrix とのやりとりは全てブラウザの中で行う。サーバー側は、ブラウザに許可を
// 求める宣言 (Elythia-Network/elythia#4477) だけを持つ。設計は
// Elythia-Network/elythia#4476。
package matrix

import "github.com/elythia-network/elythia/plugin"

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
}
