/*
 * SPDX-FileCopyrightText: Elythia-Network
 * SPDX-License-Identifier: AGPL-3.0-only
 */

// Checks that the Matrix SDK is not in the chunk everyone loads at boot
// (Elythia-Network/elythia#4478).
//
// プラグインの入口 (definePlugin({ name: 'matrix', ... })) は、本体の起動の chunk に
// 入る。SDK がそこに入ると、Matrix を使わない利用者も起動のたびに読み込む。
// SDK の目印は、Matrix の client-server API のパス (/_matrix/client/)。
//
// 通話の livekit-client (Elythia-Network/elythia#4488) は、さらに、ルームの画面の chunk
// からも読ませない。通話に入るときに初めて読む。目印は LiveKit のイベント名
// (trackSubscribed)、ルームの画面の目印は通話の欄の data-testid。
//
// **同じファイルに無いことだけでなく、静的な import でたどれないことを見る。** Vite は
// 共有された module を別の chunk に分け、`from"./x.js"` で読み込ませる。その chunk も
// 読み込んだ時点で一緒に読まれる。動的な import (`import("./x.js")`) はたどらない。
//
// **何も見つからなければ落とす。** 入口の chunk も、SDK の chunk も見つからない
// ときは、書式が変わって検査が空振りしている。
// Usage: node check-chunks.mjs <frontend/built/_frontend_vite_/ja-JP>

import * as fs from 'node:fs';
import * as path from 'node:path';

const dir = process.argv[2];
const SDK_MARK = '/_matrix/client/';
const ENTRY_MARK = /name:\s*[`'"]matrix[`'"]/;
const LIVEKIT_MARK = 'trackSubscribed';
const CALL_PANEL_MARK = 'matrix-call-remote-audio';

const files = fs.readdirSync(dir).filter(f => f.endsWith('.js'));
const texts = new Map(files.map(f => [f, fs.readFileSync(path.join(dir, f), 'utf8')]));

// 静的な import (`from"./x.js"`、`import"./x.js"`) の先。`import("./x.js")` は含めない
function staticImports(text) {
	return [...text.matchAll(/(?:\bfrom|\bimport)\s*["'`]\.\/([^"'`]+\.js)["'`]/g)].map(m => m[1]);
}

/** The chunks loaded together with `start`, following static imports. */
function staticallyLoaded(start) {
	const seen = new Set([start]);
	const queue = [start];
	while (queue.length > 0) {
		for (const next of staticImports(texts.get(queue.shift()) ?? '')) {
			if (!seen.has(next) && texts.has(next)) {
				seen.add(next);
				queue.push(next);
			}
		}
	}
	return seen;
}
const entries = [];
const sdk = [];
const livekit = [];
const callPanel = [];
for (const [f, text] of texts) {
	if (ENTRY_MARK.test(text) && text.includes('/callback')) entries.push({ f, text });
	if (text.includes(SDK_MARK)) sdk.push(f);
	if (text.includes(LIVEKIT_MARK)) livekit.push(f);
	if (text.includes(CALL_PANEL_MARK)) callPanel.push(f);
}
if (entries.length === 0) throw new Error('the chunk with the plugin entry was not found');
if (sdk.length === 0) throw new Error('the Matrix SDK was not found in the bundle');
if (livekit.length === 0) throw new Error('livekit-client was not found in the bundle');
if (callPanel.length === 0) throw new Error('the chunk with the call panel was not found');
for (const { f } of entries) {
	const loaded = staticallyLoaded(f);
	for (const g of sdk) if (loaded.has(g)) throw new Error(`${f} (the plugin entry) loads the Matrix SDK in ${g}`);
	for (const g of livekit) if (loaded.has(g)) throw new Error(`${f} (the plugin entry) loads livekit-client in ${g}`);
}
for (const f of callPanel) {
	const loaded = staticallyLoaded(f);
	for (const g of livekit) if (loaded.has(g)) throw new Error(`${f} (the call panel) loads livekit-client in ${g}`);
}
console.log(`the plugin entry is in ${entries.map(e => e.f).join(', ')}; the SDK is in ${sdk.join(', ')}; livekit-client is in ${livekit.join(', ')}; the call panel is in ${callPanel.join(', ')}`);
