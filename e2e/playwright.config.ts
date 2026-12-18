/*
 * SPDX-FileCopyrightText: Elythia-Network
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { defineConfig } from '@playwright/test';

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
				'--host-resolver-rules=MAP elythia.test 127.0.0.1:18443, MAP matrix.test 127.0.0.1:18443, MAP livekit.test 127.0.0.1:18443',
				// 通話 (Elythia-Network/elythia#4488): 許可のダイアログを出さず、偽のマイクを使う
				'--use-fake-ui-for-media-stream',
				'--use-fake-device-for-media-stream',
			],
		},
	},
});
