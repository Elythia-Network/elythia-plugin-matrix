/*
 * SPDX-FileCopyrightText: Elythia-Network
 * SPDX-License-Identifier: AGPL-3.0-only
 */

// node --test frontend/session.test.ts (Node の型の除去で動かす。SDK を使わない部分だけ)

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { clearSession, loadSession, parseSession, saveSession, savePending, takePending } from './session.ts';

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
