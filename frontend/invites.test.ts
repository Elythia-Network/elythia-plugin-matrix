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
		summarizeInvite({ roomId: '!r:example', name: 'お茶の間', inviterId: '@alice:example', inviterName: 'Alice', isDirect: false }),
		{ roomId: '!r:example', name: 'お茶の間', inviterName: 'Alice', isDm: false },
	);
});

test('summarizeInvite calls a named room a DM when the invite says is_direct', () => {
	assert.equal(
		summarizeInvite({ roomId: '!d:example', name: 'お茶の間', inviterId: '@alice:example', inviterName: 'Alice', isDirect: true }).isDm,
		true,
		'a named one-to-one invite with is_direct is a DM',
	);
});

test('summarizeInvite names an unnamed room after the inviter, and takes the DM flag from is_direct', () => {
	assert.deepEqual(
		summarizeInvite({ roomId: '!d:example', name: null, inviterId: '@bob:example', inviterName: 'Bob', isDirect: true }),
		{ roomId: '!d:example', name: 'Bob', inviterName: 'Bob', isDm: true },
	);
	assert.equal(summarizeInvite({ roomId: '!d:example', name: '  ', inviterId: '@bob:example', inviterName: null, isDirect: true }).name, '@bob:example', 'falls back to the user ID');
});

test('summarizeInvite does not call an invite a DM without is_direct, even an unnamed one', () => {
	assert.equal(
		summarizeInvite({ roomId: '!g:example', name: null, inviterId: '@bob:example', inviterName: 'Bob', isDirect: false }).isDm,
		false,
		'no is_direct, no DM, however the room looks',
	);
});

test('summarizeInvite survives an unknown inviter and malformed values', () => {
	assert.deepEqual(
		summarizeInvite({ roomId: '!x:example', name: null, inviterId: null, inviterName: 42, isDirect: false }),
		{ roomId: '!x:example', name: '!x:example', inviterName: null, isDm: false },
	);
	assert.equal(summarizeInvite({ roomId: '!x:example', name: 'n', inviterId: null, inviterName: null, isDirect: false }).isDm, false, 'no inviter, no DM');
});

test('summarizeInvite cuts names a homeserver or a user made long', () => {
	const s = summarizeInvite({ roomId: '!r:example', name: 'a'.repeat(500), inviterId: '@a:example', inviterName: 'b'.repeat(500), isDirect: false });
	assert.equal(s.name.length, MAX_INVITE_ROOM_NAME_LENGTH);
	assert.equal(s.inviterName?.length, MAX_INVITER_NAME_LENGTH);
});
