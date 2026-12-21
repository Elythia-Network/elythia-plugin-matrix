/*
 * SPDX-FileCopyrightText: Elythia-Network
 * SPDX-License-Identifier: AGPL-3.0-only
 */

// node --test frontend/invites.test.ts

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { MAX_INVITER_NAME_LENGTH, MAX_INVITE_ROOM_NAME_LENGTH, summarizeInvite } from './invites.ts';

test('summarizeInvite shows a named room and its inviter', () => {
	assert.deepEqual(
		summarizeInvite({ roomId: '!r:example', name: 'お茶の間', inviterId: '@alice:example', inviterName: 'Alice', memberCount: 12 }),
		{ roomId: '!r:example', name: 'お茶の間', inviterName: 'Alice', isDm: false },
	);
});

test('summarizeInvite does not call a named room a DM, even with two members', () => {
	assert.equal(
		summarizeInvite({ roomId: '!r:example', name: 'お茶の間', inviterId: '@alice:example', inviterName: 'Alice', memberCount: 2 }).isDm,
		false,
		'a named two-person room is a room, not a DM',
	);
});

test('summarizeInvite names an unnamed room after the inviter, and guesses a DM from two members', () => {
	assert.deepEqual(
		summarizeInvite({ roomId: '!d:example', name: '', inviterId: '@bob:example', inviterName: 'Bob', memberCount: 2 }),
		{ roomId: '!d:example', name: 'Bob', inviterName: 'Bob', isDm: true },
	);
	assert.equal(summarizeInvite({ roomId: '!d:example', name: '  ', inviterId: '@bob:example', inviterName: null, memberCount: 2 }).name, '@bob:example', 'falls back to the user ID');
	assert.equal(summarizeInvite({ roomId: '!g:example', name: '', inviterId: '@bob:example', inviterName: 'Bob', memberCount: 5 }).isDm, false, 'more members is not a DM');
});

test('summarizeInvite survives an unknown inviter and malformed values', () => {
	assert.deepEqual(
		summarizeInvite({ roomId: '!x:example', name: null, inviterId: null, inviterName: 42, memberCount: 0 }),
		{ roomId: '!x:example', name: '!x:example', inviterName: null, isDm: false },
	);
	assert.equal(summarizeInvite({ roomId: '!x:example', name: 'n', inviterId: null, inviterName: null, memberCount: 2 }).isDm, false, 'no inviter, no DM guess');
});

test('summarizeInvite cuts names a homeserver or a user made long', () => {
	const s = summarizeInvite({ roomId: '!r:example', name: 'a'.repeat(500), inviterId: '@a:example', inviterName: 'b'.repeat(500), memberCount: 3 });
	assert.equal(s.name.length, MAX_INVITE_ROOM_NAME_LENGTH);
	assert.equal(s.inviterName?.length, MAX_INVITER_NAME_LENGTH);
});
