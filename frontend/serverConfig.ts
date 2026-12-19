/*
 * SPDX-FileCopyrightText: Elythia-Network
 * SPDX-License-Identifier: AGPL-3.0-only
 */

// 運営者がプラグインの設定に書いた値 (Elythia-Network/elythia-plugin-matrix#7)。
// 入口 (index.ts) から読むので、SDK を import しない。

type Call = (endpoint: string, params?: Record<string, unknown>) => Promise<unknown>;

let call: Call | null = null;

/** Called once from the plugin's setup with `host.api`. */
export function initServerConfig(api: Call): void {
	call = api;
}

/** Reads the `defaultHomeserver` out of the response of `plugin/matrix/config`. */
export function readDefaultHomeserver(res: unknown): string | null {
	if (typeof res !== 'object' || res == null) return null;
	const v = (res as Record<string, unknown>).defaultHomeserver;
	return typeof v === 'string' && v.trim() !== '' ? v.trim() : null;
}

/**
 * The homeserver the operator recommends, or null. Errors are swallowed: the
 * login form works without it.
 */
export async function loadDefaultHomeserver(): Promise<string | null> {
	if (call == null) return null;
	try {
		return readDefaultHomeserver(await call('plugin/matrix/config', {}));
	} catch (err) {
		console.warn('[matrix] failed to read the plugin settings', err);
		return null;
	}
}

/** What the login form is doing when the recommended homeserver arrives. */
export type LoginFormState = { address: string; busy: boolean; hasMethods: boolean };

/**
 * Whether to fill in the recommended homeserver: only while the user has not
 * started on their own (typed, or looked up a homeserver).
 */
export function shouldFillDefault(s: LoginFormState): boolean {
	return s.address.trim() === '' && !s.busy && !s.hasMethods;
}

/** What the control panel shows (#14). */
export type AdminSettings = {
	/** The value saved in the control panel ('' recommends none), or null when nothing is saved. */
	defaultHomeserver: string | null;
	/** The value in the config file, used while nothing is saved. */
	configDefaultHomeserver: string | null;
};

function admin(): Call {
	if (call == null) throw new Error('プラグインの準備ができていません');
	return call;
}

/** Reads the settings of the control panel. Administrators only. */
export async function loadAdminSettings(): Promise<AdminSettings> {
	const res = await admin()('plugin/matrix/admin/settings', {});
	const o = (typeof res === 'object' && res != null ? res : {}) as Record<string, unknown>;
	return {
		defaultHomeserver: typeof o.defaultHomeserver === 'string' ? o.defaultHomeserver : null,
		configDefaultHomeserver: typeof o.configDefaultHomeserver === 'string' ? o.configDefaultHomeserver : null,
	};
}

/** Saves the recommended homeserver ('' recommends none). */
export async function saveDefaultHomeserver(value: string): Promise<void> {
	await admin()('plugin/matrix/admin/settings/set', { defaultHomeserver: value });
}

/** Drops the saved value, going back to the config file. */
export async function resetDefaultHomeserver(): Promise<void> {
	await admin()('plugin/matrix/admin/settings/reset', {});
}
