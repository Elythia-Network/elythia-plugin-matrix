/*
 * SPDX-FileCopyrightText: Elythia-Network
 * SPDX-License-Identifier: AGPL-3.0-only
 */

// node --test frontend/devices.test.ts

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { deviceConstraint, deviceOptions, fellBack, isDeviceMissingError, isMissing, loadDevice, openableDevice, openWithFallback, probeDevice, saveDevice } from './devices.ts';

function memory(): Storage {
	const m = new Map<string, string>();
	return {
		getItem: (k: string) => m.get(k) ?? null,
		setItem: (k: string, v: string) => { m.set(k, v); },
		removeItem: (k: string) => { m.delete(k); },
	} as Storage;
}

test('loadDevice and saveDevice keep the microphone and the speaker apart', () => {
	const kv = memory();
	assert.equal(loadDevice('audioinput', kv), null);
	saveDevice('audioinput', 'mic-1', kv);
	saveDevice('audiooutput', 'spk-1', kv);
	assert.equal(loadDevice('audioinput', kv), 'mic-1');
	assert.equal(loadDevice('audiooutput', kv), 'spk-1');
	// null と空は既定に戻す
	saveDevice('audioinput', null, kv);
	assert.equal(loadDevice('audioinput', kv), null);
	saveDevice('audiooutput', '', kv);
	assert.equal(loadDevice('audiooutput', kv), null);
	// 空を書き残さず、消す
	assert.equal(kv.getItem('elythia-plugin-matrix:speaker-device'), null);
	assert.equal(kv.getItem('elythia-plugin-matrix:mic-device'), null);
});

test('loadDevice ignores values a browser would not produce', () => {
	const kv = memory();
	kv.setItem('elythia-plugin-matrix:mic-device', 'x'.repeat(257));
	assert.equal(loadDevice('audioinput', kv), null);
	kv.setItem('elythia-plugin-matrix:mic-device', 'x'.repeat(256));
	assert.equal(loadDevice('audioinput', kv), 'x'.repeat(256));
});

test('loadDevice and saveDevice survive a storage that throws', () => {
	const broken = { getItem: () => { throw new Error('denied'); }, setItem: () => { throw new Error('denied'); }, removeItem: () => { throw new Error('denied'); } } as unknown as Storage;
	assert.equal(loadDevice('audioinput', broken), null);
	assert.doesNotThrow(() => saveDevice('audioinput', 'mic-1', broken));
	assert.equal(loadDevice('audioinput', null), null);
});

test('deviceConstraint asks for exactly the device, or nothing for the default', () => {
	assert.deepEqual(deviceConstraint(null), {});
	assert.deepEqual(deviceConstraint('mic-1'), { deviceId: { exact: 'mic-1' } });
});

function named(name: string): Error {
	const e = new Error(name);
	e.name = name;
	return e;
}

test('isDeviceMissingError knows the errors of a missing device only', () => {
	assert.equal(isDeviceMissingError(named('OverconstrainedError')), true);
	assert.equal(isDeviceMissingError(named('NotFoundError')), true);
	assert.equal(isDeviceMissingError(named('NotAllowedError')), false);
	assert.equal(isDeviceMissingError(named('NotReadableError')), false);
	assert.equal(isDeviceMissingError(null), false);
	assert.equal(isDeviceMissingError('OverconstrainedError'), false);
});

test('openWithFallback opens the default only when the chosen device is missing', async () => {
	const asked: (string | null)[] = [];
	const missing = async (id: string | null) => {
		asked.push(id);
		if (id != null) throw named('OverconstrainedError');
	};
	assert.equal(await openWithFallback('gone', missing), null);
	assert.deepEqual(asked, ['gone', null]);

	asked.length = 0;
	const ok = async (id: string | null) => { asked.push(id); };
	assert.equal(await openWithFallback('mic-1', ok), 'mic-1');
	assert.deepEqual(asked, ['mic-1']);

	// 許可が無いなど、ほかの理由の失敗は既定で開き直さない
	asked.length = 0;
	const denied = async (id: string | null) => {
		asked.push(id);
		throw named('NotAllowedError');
	};
	await assert.rejects(openWithFallback('mic-1', denied), { name: 'NotAllowedError' });
	assert.deepEqual(asked, ['mic-1']);
	// 既定で失敗したら、そのまま投げる
	asked.length = 0;
	await assert.rejects(openWithFallback(null, async id => { asked.push(id); throw named('NotFoundError'); }), { name: 'NotFoundError' });
	assert.deepEqual(asked, [null]);
});

test('fellBack tells when another device opened than the chosen one', () => {
	assert.equal(fellBack(null, 'default'), false);
	assert.equal(fellBack('mic-1', 'mic-1'), false);
	assert.equal(fellBack('mic-1', 'default'), true);
	// 開いたものが分からないときは、戻ったとは言わない
	assert.equal(fellBack('mic-1', undefined), false);
});

test('deviceOptions lists one kind, keeps default and communications, and drops duplicates', () => {
	const devices = [
		{ kind: 'audioinput', deviceId: 'default', label: 'Default - Headset' },
		{ kind: 'audioinput', deviceId: 'communications', label: 'Communications - USB Mic' },
		{ kind: 'audioinput', deviceId: 'abc', label: 'USB Mic' },
		{ kind: 'audioinput', deviceId: 'abc', label: 'USB Mic' },
		{ kind: 'audiooutput', deviceId: 'out', label: 'Speakers' },
		{ kind: 'videoinput', deviceId: 'cam', label: 'Camera' },
	] as MediaDeviceInfo[];
	const mics = deviceOptions(devices, 'audioinput');
	assert.equal(mics.labeled, true);
	assert.deepEqual(mics.options.map(o => o.id), ['default', 'communications', 'abc']);
	assert.deepEqual(deviceOptions(devices, 'audiooutput').options, [{ id: 'out', label: 'Speakers' }]);
});

test('deviceOptions without the permission has nothing to choose', () => {
	const hidden = [
		{ kind: 'audioinput', deviceId: '', label: '' },
		{ kind: 'audiooutput', deviceId: '', label: '' },
	] as MediaDeviceInfo[];
	assert.deepEqual(deviceOptions(hidden, 'audioinput'), { options: [], labeled: false });
	// id はあるが名前が無いものは、番号で呼ぶ
	const unnamed = [{ kind: 'audiooutput', deviceId: 'x', label: '' }] as MediaDeviceInfo[];
	assert.deepEqual(deviceOptions(unnamed, 'audiooutput'), { options: [{ id: 'x', label: 'スピーカー 1' }], labeled: false });
});

test('openableDevice drops a chosen device only when the list shows it is gone', () => {
	const options = [{ id: 'abc', label: 'USB Mic' }];
	assert.equal(openableDevice(null, options, true), null);
	assert.equal(openableDevice('abc', options, true), 'abc');
	assert.equal(openableDevice('gone', options, true), null);
	// 許可が無く一覧から分からないときは、選んだものを頼む
	assert.equal(openableDevice('gone', [], false), 'gone');
});

test('probeDevice closes what it opened, and drops only a missing device', async () => {
	const stopped: string[] = [];
	let fail: string | null = null;
	const asked: unknown[] = [];
	const media = {
		getUserMedia: async (c: MediaStreamConstraints) => {
			asked.push(c.audio);
			if (fail != null) throw named(fail);
			return { getTracks: () => [{ stop: () => { stopped.push('t'); } }] };
		},
	};
	const saved = Object.getOwnPropertyDescriptor(globalThis.navigator, 'mediaDevices');
	Object.defineProperty(globalThis.navigator, 'mediaDevices', { value: media, configurable: true });
	try {
		assert.equal(await probeDevice('mic-1'), 'mic-1');
		assert.deepEqual(asked, [{ deviceId: { exact: 'mic-1' } }]);
		assert.deepEqual(stopped, ['t']);
		fail = 'OverconstrainedError';
		assert.equal(await probeDevice('gone'), null);
		// ほかの理由の失敗は、本当に開くときに伝える (ここでは選んだものを返す)
		fail = 'NotAllowedError';
		assert.equal(await probeDevice('mic-1'), 'mic-1');
	} finally {
		if (saved) Object.defineProperty(globalThis.navigator, 'mediaDevices', saved);
		else delete (globalThis.navigator as { mediaDevices?: unknown }).mediaDevices;
	}
});

test('isMissing is only sure when the list is labeled', () => {
	const options = [{ id: 'abc', label: 'USB Mic' }];
	assert.equal(isMissing(null, options, true), false);
	assert.equal(isMissing('abc', options, true), false);
	assert.equal(isMissing('gone', options, true), true);
	assert.equal(isMissing('gone', [], false), false);
});

test('the camera is a device kind of its own: remembered apart from the microphone, and listed with its own name (#4507)', () => {
	const store = new Map<string, string>();
	const kv = { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => void store.set(k, v), removeItem: (k: string) => void store.delete(k) };
	saveDevice('videoinput', 'cam-2', kv);
	saveDevice('audioinput', 'mic-1', kv);
	assert.equal(loadDevice('videoinput', kv), 'cam-2');
	assert.equal(loadDevice('audioinput', kv), 'mic-1');
	saveDevice('videoinput', null, kv);
	assert.equal(loadDevice('videoinput', kv), null);
	assert.equal(loadDevice('audioinput', kv), 'mic-1');

	const devices = [
		{ kind: 'videoinput', deviceId: 'c1', label: '' },
		{ kind: 'audioinput', deviceId: 'm1', label: '' },
		{ kind: 'videoinput', deviceId: 'c2', label: '' },
	] as const;
	assert.deepEqual(deviceOptions(devices, 'videoinput').options, [{ id: 'c1', label: 'カメラ 1' }, { id: 'c2', label: 'カメラ 2' }]);
});
