/*
 * SPDX-FileCopyrightText: Elythia-Network
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { defineConfig } from '@playwright/test';

// 偽のマイクが流す音 (Elythia-Network/elythia#4489)。既定の偽の音は短いビープが間を
// 置いて鳴るだけで、相手に声が届いたか (復号できたか) を音量で測りにくい。
// 途切れない 440Hz の音を作り、Chromium に繰り返し流させる
function writeTone(): string {
	const rate = 48_000;
	const samples = rate;
	const buf = Buffer.alloc(44 + samples * 2);
	buf.write('RIFF', 0);
	buf.writeUInt32LE(36 + samples * 2, 4);
	buf.write('WAVEfmt ', 8);
	buf.writeUInt32LE(16, 16);
	buf.writeUInt16LE(1, 20);
	buf.writeUInt16LE(1, 22);
	buf.writeUInt32LE(rate, 24);
	buf.writeUInt32LE(rate * 2, 28);
	buf.writeUInt16LE(2, 32);
	buf.writeUInt16LE(16, 34);
	buf.write('data', 36);
	buf.writeUInt32LE(samples * 2, 40);
	for (let i = 0; i < samples; i++) buf.writeInt16LE(Math.round(Math.sin(2 * Math.PI * 440 * i / rate) * 0.3 * 32767), 44 + i * 2);
	const file = join(tmpdir(), 'elythia-plugin-matrix-e2e-tone.wav');
	writeFileSync(file, buf);
	return file;
}

export default defineConfig({
	testDir: './spec',
	timeout: 180_000,
	workers: 1,
	retries: 0,
	reporter: 'list',
	outputDir: './test-results',
	use: {
		// 証明書は run.sh が作る自己署名のもの
		ignoreHTTPSErrors: true,
		// Elythia の初回の案内の文言を英語で見るため
		locale: 'en-US',
		trace: 'retain-on-failure',
		screenshot: 'only-on-failure',
		launchOptions: {
			args: [
				'--host-resolver-rules=MAP elythia.test 127.0.0.1:18443, MAP matrix.test 127.0.0.1:18443, MAP livekit.test 127.0.0.1:18443, MAP lk-jwt.test 127.0.0.1:18443, MAP livekit2.test 127.0.0.1:18443, MAP lk-jwt2.test 127.0.0.1:18443',
				// 通話 (Elythia-Network/elythia#4488): 許可のダイアログを出さず、偽のマイクを使う
				'--use-fake-ui-for-media-stream',
				// カメラを 3 台にする (#4507、カメラの切り替えを試す)。マイクとスピーカーの数は変わらない。
				// 2 台目 (fake_device_1) は深度カメラの形式 (Y16) で、WebRTC で送れない (実測、フレームが
				// 1 つも届かない)。切り替えは 1 台目と 3 台目で試す
				'--use-fake-device-for-media-stream=device-count=3',
				`--use-file-for-fake-audio-capture=${writeTone()}`,
				// 相手の声の音量を、操作なしで測るため (AudioContext を止めない)
				'--autoplay-policy=no-user-gesture-required',
			],
		},
	},
});
