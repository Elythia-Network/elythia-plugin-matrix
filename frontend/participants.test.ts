/*
 * SPDX-FileCopyrightText: Elythia-Network
 * SPDX-License-Identifier: AGPL-3.0-only
 */

// node --test frontend/participants.test.ts

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { findByIdentity, listParticipants } from './participants.ts';

const self = { userId: '@me:a.example', deviceId: 'ME' };
const quiet = { speaking: false, muted: false };

test('listParticipants puts this device first and lists each other device once', () => {
	const members = [
		{ userId: '@b:b.example', deviceId: 'B1' },
		{ userId: '@me:a.example', deviceId: 'ME' },
		{ userId: '@b:b.example', deviceId: 'B1' },
		{ userId: '@b:b.example', deviceId: 'B2' },
	];
	const list = listParticipants(members, self, quiet, () => quiet);
	assert.deepEqual(list.map(p => [p.userId, p.deviceId, p.self]), [
		['@me:a.example', 'ME', true],
		['@b:b.example', 'B1', false],
		['@b:b.example', 'B2', false],
	]);
});

test('listParticipants keeps devices apart whose ids only join the same way', () => {
	// '@x:y' + 'z:w' と '@x:y:z' + 'w' は、':' でつなぐと同じになる
	const members = [{ userId: '@x:y', deviceId: 'z:w' }, { userId: '@x:y:z', deviceId: 'w' }];
	assert.equal(listParticipants(members, self, quiet, () => quiet).length, 3);
});

test('listParticipants reads speaking and muted from the media state', () => {
	const members = [
		{ userId: '@s:b.example', deviceId: 'S' },
		{ userId: '@m:b.example', deviceId: 'M' },
		{ userId: '@n:b.example', deviceId: 'N' },
	];
	const media = (m: { deviceId: string }) => {
		if (m.deviceId === 'S') return { speaking: true, muted: false };
		if (m.deviceId === 'M') return { speaking: true, muted: true };
		return null;
	};
	const [me, s, m, n] = listParticipants(members, self, { speaking: true, muted: false }, media);
	assert.deepEqual([me.connected, me.speaking, me.muted], [true, true, false]);
	assert.deepEqual([s.connected, s.speaking, s.muted], [true, true, false]);
	// 切っている人は、話していると知らされても話していると出さない
	assert.deepEqual([m.connected, m.speaking, m.muted], [true, false, true]);
	// つながっていない人は、話してもいないし、切っているとも出さない
	assert.deepEqual([n.connected, n.speaking, n.muted], [false, false, false]);
});

test('listParticipants does not show this device speaking while muted', () => {
	const [me] = listParticipants([], self, { speaking: true, muted: true }, () => null);
	assert.deepEqual([me.speaking, me.muted], [false, true]);
});

test('findByIdentity finds a participant by any of the identities, in order', () => {
	const participants = new Map([['hashed', 'P1'], ['@a:a.example:DEV', 'P2']]);
	assert.equal(findByIdentity(['hashed', '@a:a.example:DEV'], participants), 'P1');
	assert.equal(findByIdentity(['missing', '@a:a.example:DEV'], participants), 'P2');
	assert.equal(findByIdentity(['missing'], participants), null);
	assert.equal(findByIdentity([], participants), null);
});

test('listParticipants carries the camera and the shared screen, and none for devices not connected', () => {
	// node には MediaStreamTrack が無いので、見分けられる値で代える
	const cam = { id: 'cam' } as unknown as MediaStreamTrack;
	const scr = { id: 'scr' } as unknown as MediaStreamTrack;
	const own = { id: 'own' } as unknown as MediaStreamTrack;
	const members = [{ userId: '@v:b.example', deviceId: 'V' }, { userId: '@q:b.example', deviceId: 'Q' }, { userId: '@n:b.example', deviceId: 'N' }];
	const media = (m: { deviceId: string }) => {
		if (m.deviceId === 'V') return { speaking: false, muted: false, camera: cam, screen: scr };
		if (m.deviceId === 'Q') return { speaking: false, muted: false };
		return null;
	};
	const [me, v, q, n] = listParticipants(members, self, { speaking: false, muted: false, camera: own }, media);
	assert.deepEqual([me.camera, me.screen], [own, null]);
	assert.deepEqual([v.camera, v.screen], [cam, scr]);
	assert.deepEqual([q.camera, q.screen], [null, null]);
	assert.deepEqual([n.camera, n.screen], [null, null]);
});
