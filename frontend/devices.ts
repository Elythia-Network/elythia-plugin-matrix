/*
 * SPDX-FileCopyrightText: Elythia-Network
 * SPDX-License-Identifier: AGPL-3.0-only
 */

// 通話に使うマイクとスピーカーの選択 (Elythia-Network/elythia#4501)。カメラも同じように
// 選ぶ (#4507)。選んだものは端末ごとに覚える。帯 (CallBanner) から callState 経由で読まれるので、SDK を import しない。
//
// **マイクは exact で頼み、無ければ既定で開き直す。** Chrome は ideal の deviceId を見ず、
// 既定のマイクを開く (実測、Chrome の偽のデバイス)。exact は、そのマイクが無いと
// OverconstrainedError で失敗するので、そのときだけ既定で開き直し、戻ったことを出す。

/** The kinds of device the call uses. */
export type DeviceKind = 'audioinput' | 'audiooutput' | 'videoinput';

/** One choice in a device list. */
export type DeviceOption = { id: string; label: string };

type KV = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;

const KEYS: Record<DeviceKind, string> = {
	audioinput: 'elythia-plugin-matrix:mic-device',
	audiooutput: 'elythia-plugin-matrix:speaker-device',
	videoinput: 'elythia-plugin-matrix:camera-device',
};

const NAMES: Record<DeviceKind, string> = { audioinput: 'マイク', audiooutput: 'スピーカー', videoinput: 'カメラ' };

// deviceId の長さの上限。ブラウザが返すのは 64 文字ほど (Chrome は SHA-256 の16進)
const MAX_ID_LENGTH = 256;

function local(): KV | null {
	try {
		return window.localStorage;
	} catch {
		return null;
	}
}

/** The device chosen on this browser, or null for the browser's default. */
export function loadDevice(kind: DeviceKind, kv: KV | null = local()): string | null {
	try {
		const v = kv?.getItem(KEYS[kind]) ?? null;
		return v != null && v !== '' && v.length <= MAX_ID_LENGTH ? v : null;
	} catch {
		return null;
	}
}

/** Remembers the device chosen on this browser. null goes back to the default. */
export function saveDevice(kind: DeviceKind, id: string | null, kv: KV | null = local()): void {
	try {
		if (id == null || id === '') kv?.removeItem(KEYS[kind]);
		else kv?.setItem(KEYS[kind], id);
	} catch {
		// 保存できないブラウザでは、このタブの間だけ効く
	}
}

/** The constraint that asks for exactly `id`, or nothing for the default. */
export function deviceConstraint(id: string | null): { deviceId?: { exact: string } } {
	return id == null ? {} : { deviceId: { exact: id } };
}

/** Whether opening failed because the asked device is not there (then the default is tried). */
export function isDeviceMissingError(err: unknown): boolean {
	const name = (err as { name?: unknown } | null)?.name;
	return name === 'OverconstrainedError' || name === 'NotFoundError';
}

/**
 * Opens with the chosen device, and with the default if that device is not
 * there. Resolves with the device asked for in the end (null: the default).
 */
export async function openWithFallback(chosen: string | null, open: (id: string | null) => Promise<void>): Promise<string | null> {
	try {
		await open(chosen);
		return chosen;
	} catch (err) {
		if (chosen == null || !isDeviceMissingError(err)) throw err;
		console.warn('[matrix] the chosen device is not there; using the default', err);
		await open(null);
		return null;
	}
}

/**
 * Whether the device actually opened is not the one chosen. The browser's
 * default (null) is never a fallback.
 */
export function fellBack(chosen: string | null, actual: string | undefined): boolean {
	return chosen != null && actual !== undefined && actual !== chosen;
}

/**
 * Turns the result of enumerateDevices into the choices of one kind. Without
 * the microphone permission the browser hides the ids and names; `labeled` is
 * then false and only the default can be chosen.
 */
export function deviceOptions(devices: readonly Pick<MediaDeviceInfo, 'kind' | 'deviceId' | 'label'>[], kind: DeviceKind): { options: DeviceOption[]; labeled: boolean } {
	const own = devices.filter(d => d.kind === kind);
	const labeled = own.some(d => d.deviceId !== '' && d.label !== '');
	const seen = new Set<string>();
	const options: DeviceOption[] = [];
	for (const d of own) {
		if (d.deviceId === '' || seen.has(d.deviceId)) continue;
		seen.add(d.deviceId);
		// Windows の Chrome は「既定」と「既定の通信デバイス」を別の項目 (default と
		// communications) で出す。どちらも残す (#4501 の発端は、この2つが違うこと)
		options.push({ id: d.deviceId, label: d.label !== '' ? d.label : `${NAMES[kind]} ${options.length + 1}` });
	}
	return { options, labeled };
}

/**
 * The device to ask for when opening: the chosen one unless the list shows it
 * is gone. Without the permission the list cannot tell, so the chosen one is asked for.
 */
export function openableDevice(chosen: string | null, options: readonly DeviceOption[], labeled: boolean): string | null {
	return isMissing(chosen, options, labeled) ? null : chosen;
}

/** Lists the present devices of one kind. An empty, unlabeled list when the browser cannot. */
export async function presentDevices(kind: DeviceKind): Promise<{ options: DeviceOption[]; labeled: boolean }> {
	try {
		return deviceOptions(await navigator.mediaDevices.enumerateDevices(), kind);
	} catch {
		return { options: [], labeled: false };
	}
}

/**
 * Tries to open the microphone `id` and closes it at once: `id` if it opens or
 * fails for another reason (the real open reports that), null if it is not there.
 */
export async function probeDevice(id: string): Promise<string | null> {
	try {
		const s = await navigator.mediaDevices.getUserMedia({ audio: deviceConstraint(id) });
		for (const t of s.getTracks()) t.stop();
		return id;
	} catch (err) {
		return isDeviceMissingError(err) ? null : id;
	}
}

/** Whether a chosen device is missing from the present ones (the list must be labeled to tell). */
export function isMissing(chosen: string | null, options: readonly DeviceOption[], labeled: boolean): boolean {
	return chosen != null && labeled && !options.some(o => o.id === chosen);
}
