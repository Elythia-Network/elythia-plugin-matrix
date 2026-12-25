/*
 * SPDX-FileCopyrightText: Elythia-Network
 * SPDX-License-Identifier: AGPL-3.0-only
 */

// node --test frontend/session.test.ts (Node の型の除去で動かす。SDK を使わない部分だけ)

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { clearSession, loadJoinCameraOn, loadJoinMicOn, loadNoiseSuppression, loadRingtone, loadSession, parseSession, saveJoinCameraOn, saveJoinMicOn, saveNoiseSuppression, saveRingtone, saveSession, savePending, savePendingSso, SSO_PENDING_TTL_MS, takePending, takePendingSso } from './session.ts';

function memory(): Storage {
	const m = new Map<string, string>();
	return {
		getItem: (k: string) => m.get(k) ?? null,
		setItem: (k: string, v: string) => { m.set(k, v); },
		removeItem: (k: string) => { m.delete(k); },
	} as Storage;
}

const session = { homeserverUrl: 'https://matrix.example', userId: '@a:matrix.example', deviceId: 'DEV', accessToken: 'tok' };

test('parseSession accepts only a complete session', () => {
	assert.deepEqual(parseSession(JSON.stringify(session)), session);
	assert.deepEqual(parseSession(JSON.stringify({ ...session, refreshToken: 'r', oauthClientId: 'c', extra: 1 })), { ...session, refreshToken: 'r', oauthClientId: 'c' });
	for (const key of ['homeserverUrl', 'userId', 'deviceId', 'accessToken']) {
		assert.equal(parseSession(JSON.stringify({ ...session, [key]: '' })), null, key);
		const { [key]: _, ...rest } = session as Record<string, string>;
		assert.equal(parseSession(JSON.stringify(rest)), null, key);
	}
	assert.equal(parseSession(JSON.stringify({ ...session, refreshToken: 1 }))?.refreshToken, undefined);
	assert.equal(parseSession(null), null);
	assert.equal(parseSession('{'), null);
	assert.equal(parseSession('null'), null);
	assert.equal(parseSession('"x"'), null);
});

test('saveSession, loadSession and clearSession round-trip', () => {
	const kv = memory();
	assert.equal(loadSession(kv), null);
	saveSession(session, kv);
	assert.deepEqual(loadSession(kv), session);
	clearSession(kv);
	assert.equal(loadSession(kv), null);
	assert.throws(() => saveSession(session, null));
	assert.equal(loadSession(null), null);
	const throwing = { getItem: () => { throw new Error('blocked'); } } as unknown as Storage;
	assert.equal(loadSession(throwing), null);
});

test('takePending returns the pending login once', () => {
	const kv = memory();
	const pending = { state: 's', homeserverUrl: 'https://matrix.example', clientId: 'c', deviceId: 'D', codeVerifier: 'v', redirectUri: 'https://elythia.example/plugin/matrix/callback', metadata: { issuer: 'x' } };
	savePending(pending, kv);
	assert.deepEqual(takePending(kv), pending);
	// 2 度目は無い (同じ code を 2 度使わない)
	assert.equal(takePending(kv), null);
	savePending({ ...pending, codeVerifier: '' }, kv);
	assert.equal(takePending(kv), null);
	assert.equal(takePending(kv), null, 'the broken one is removed too');
});

test('takePendingSso returns the pending SSO login once, and only a whole one', () => {
	const kv = memory();
	const pending = { state: 's', homeserverUrl: 'https://matrix.example', createdAt: Date.now() };
	savePendingSso(pending, kv);
	assert.deepEqual(takePendingSso(kv), pending);
	assert.equal(takePendingSso(kv), null, 'used once');
	savePendingSso({ ...pending, state: '' }, kv);
	assert.equal(takePendingSso(kv), null);
	assert.equal(takePendingSso(kv), null, 'the broken one is removed too');
	// OAuth の途中の状態とは別のもの
	savePending({ state: 'o', homeserverUrl: 'https://matrix.example', clientId: 'c', deviceId: 'D', codeVerifier: 'v', redirectUri: 'r', metadata: {} }, kv);
	assert.equal(takePendingSso(kv), null);
	assert.throws(() => savePendingSso(pending, null));
	assert.equal(takePendingSso(null), null);
});

test('takePendingSso does not accept a login that was started too long ago', () => {
	const kv = memory();
	const t0 = 1_000_000_000_000;
	const pending = { state: 's', homeserverUrl: 'https://matrix.example', createdAt: t0 };
	savePendingSso(pending, kv);
	assert.deepEqual(takePendingSso(kv, t0 + SSO_PENDING_TTL_MS - 1), pending);
	savePendingSso(pending, kv);
	assert.equal(takePendingSso(kv, t0 + SSO_PENDING_TTL_MS), null);
	assert.equal(takePendingSso(kv, t0), null, 'the stale one is removed too');
	savePendingSso(pending, kv);
	assert.equal(takePendingSso(kv, t0 - 1), null, 'not from the future');
	savePendingSso({ state: 's', homeserverUrl: 'https://matrix.example' } as never, kv);
	assert.equal(takePendingSso(kv, t0), null, 'without the time');
});

test('noise suppression is on unless this device turned it off', () => {
	const kv = memory();
	assert.equal(loadNoiseSuppression(kv), true, 'on by default');
	saveNoiseSuppression(false, kv);
	assert.equal(loadNoiseSuppression(kv), false);
	saveNoiseSuppression(true, kv);
	assert.equal(loadNoiseSuppression(kv), true);
	assert.equal(loadNoiseSuppression(null), true, 'no storage');
	const broken = { getItem: () => { throw new Error('denied'); }, setItem: () => { throw new Error('denied'); }, removeItem: () => {} };
	assert.equal(loadNoiseSuppression(broken), true);
	assert.doesNotThrow(() => saveNoiseSuppression(false, broken));
});

test('the ringtone is on unless this device turned it off, apart from noise suppression (#4507)', () => {
	const kv = memory();
	assert.equal(loadRingtone(kv), true, 'on by default');
	saveRingtone(false, kv);
	assert.equal(loadRingtone(kv), false);
	assert.equal(loadNoiseSuppression(kv), true, 'noise suppression is kept apart');
	saveRingtone(true, kv);
	assert.equal(loadRingtone(kv), true);
	assert.equal(loadRingtone(null), true, 'no storage');
	const broken = { getItem: () => { throw new Error('denied'); }, setItem: () => { throw new Error('denied'); }, removeItem: () => {} };
	assert.equal(loadRingtone(broken), true);
	assert.doesNotThrow(() => saveRingtone(false, broken));
});

test('joining with the microphone on is on unless this device turned it off, apart from the other switches', () => {
	const kv = memory();
	assert.equal(loadJoinMicOn(kv), true, 'on by default');
	saveJoinMicOn(false, kv);
	assert.equal(loadJoinMicOn(kv), false);
	assert.equal(loadJoinCameraOn(kv), false, 'the camera preference is kept apart');
	assert.equal(loadNoiseSuppression(kv), true, 'noise suppression is kept apart');
	saveJoinMicOn(true, kv);
	assert.equal(loadJoinMicOn(kv), true);
	assert.equal(loadJoinMicOn(null), true, 'no storage');
	const broken = { getItem: () => { throw new Error('denied'); }, setItem: () => { throw new Error('denied'); }, removeItem: () => {} };
	assert.equal(loadJoinMicOn(broken), true);
	assert.doesNotThrow(() => saveJoinMicOn(false, broken));
});

test('joining with the camera on is off unless this device turned it on', () => {
	const kv = memory();
	assert.equal(loadJoinCameraOn(kv), false, 'off by default');
	saveJoinCameraOn(true, kv);
	assert.equal(loadJoinCameraOn(kv), true);
	assert.equal(loadJoinMicOn(kv), true, 'the microphone preference is kept apart');
	saveJoinCameraOn(false, kv);
	assert.equal(loadJoinCameraOn(kv), false);
	assert.equal(loadJoinCameraOn(null), false, 'no storage');
	const broken = { getItem: () => { throw new Error('denied'); }, setItem: () => { throw new Error('denied'); }, removeItem: () => {} };
	assert.equal(loadJoinCameraOn(broken), false);
	assert.doesNotThrow(() => saveJoinCameraOn(true, broken));
});
