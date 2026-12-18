/*
 * SPDX-FileCopyrightText: Elythia-Network
 * SPDX-License-Identifier: AGPL-3.0-only
 */

// node --test frontend/mediaKeys.test.ts

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { isStaleOwnKey, mayPlayRemoteTrack } from './mediaKeys.ts';

test('isStaleOwnKey drops only own-device keys that came with another membership object', () => {
	const own = { userId: '@a:matrix.example', deviceId: 'DEV' };
	assert.equal(isStaleOwnKey(own, own), false, 'the current join');
	assert.equal(isStaleOwnKey({ ...own }, own), true, 'an earlier join of this device');
	assert.equal(isStaleOwnKey({ ...own, deviceId: 'OTHER' }, own), false, 'another device of the same user');
	assert.equal(isStaleOwnKey({ ...own, userId: '@b:matrix.example' }, own), false, 'another user');
});

test('mayPlayRemoteTrack refuses unencrypted tracks only in encrypted calls', () => {
	assert.equal(mayPlayRemoteTrack(true, true), true);
	assert.equal(mayPlayRemoteTrack(true, false), false);
	assert.equal(mayPlayRemoteTrack(false, false), true);
	assert.equal(mayPlayRemoteTrack(false, true), true);
});
