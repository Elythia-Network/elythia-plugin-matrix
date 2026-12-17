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
// **何も見つからなければ落とす。** 入口の chunk も、SDK の chunk も見つからない
// ときは、書式が変わって検査が空振りしている。
// Usage: node check-chunks.mjs <frontend/built/_frontend_vite_/ja-JP>

import * as fs from 'node:fs';
import * as path from 'node:path';

const dir = process.argv[2];
const SDK_MARK = '/_matrix/client/';
const ENTRY_MARK = /name:\s*[`'"]matrix[`'"]/;

const files = fs.readdirSync(dir).filter(f => f.endsWith('.js'));
const entries = [];
const sdk = [];
for (const f of files) {
	const text = fs.readFileSync(path.join(dir, f), 'utf8');
	if (ENTRY_MARK.test(text) && text.includes('/callback')) entries.push({ f, text });
	if (text.includes(SDK_MARK)) sdk.push(f);
}
if (entries.length === 0) throw new Error('the chunk with the plugin entry was not found');
if (sdk.length === 0) throw new Error('the Matrix SDK was not found in the bundle');
for (const { f, text } of entries) {
	if (text.includes(SDK_MARK)) throw new Error(`${f} has the plugin entry and the Matrix SDK`);
}
console.log(`the plugin entry is in ${entries.map(e => e.f).join(', ')}; the SDK is in ${sdk.join(', ')}`);
