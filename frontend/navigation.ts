/*
 * SPDX-FileCopyrightText: Elythia-Network
 * SPDX-License-Identifier: AGPL-3.0-only
 */

// 自分のページへ移る (Elythia-Network/elythia#4500)。本体の host.navigate (#4502) を使う。
// 入口 (index.ts) から読むので、SDK を import しない。

type Navigate = (path: string) => Promise<void>;

let navigate: Navigate | null = null;

/**
 * Called once from the plugin's setup with the host.
 * host.navigate の無い古い本体では、自動では移らない (リンクから開く)。
 */
export function initNavigation(host: object): void {
	const fn = (host as { navigate?: unknown }).navigate;
	navigate = typeof fn === 'function' ? (path: string) => (fn as Navigate).call(host, path) : null;
}

/** Opens the call screen, if the host lets plugins move between their pages. */
export function openCallScreen(): void {
	if (navigate == null) return;
	navigate('/call').catch((err: unknown) => {
		console.warn('[matrix] could not open the call screen', err);
	});
}
