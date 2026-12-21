/*
 * SPDX-FileCopyrightText: Elythia-Network
 * SPDX-License-Identifier: AGPL-3.0-only
 */

// node --test frontend/ringing.test.ts

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { directRoomIds, judgeRing, pickRing, ringExpiry, supersededRings } from './ringing.ts';
import type { RingContext } from './ringing.ts';

const NOW = 1_800_000_000_000;

function ctx(over: Partial<RingContext> = {}): RingContext {
	return {
		ownUserId: '@me:example.org',
		sender: '@you:example.org',
		originTs: NOW - 1000,
		now: NOW,
		firstSeen: NOW,
		slotId: 'm.call#ROOM',
		slot: 'none',
		senderMayMentionRoom: true,
		senderInCall: true,
		selfInCall: false,
		selfMovedAfter: false,
		declined: false,
		...over,
	};
}

function ring(over: Record<string, unknown> = {}): Record<string, unknown> {
	return {
		'slot_id': 'm.call#ROOM',
		'm.mentions': { user_ids: [], room: true },
		'sender_ts': NOW - 1000,
		'lifetime': 90_000,
		...over,
	};
}

test('directRoomIds reads every room of m.direct and skips what is not a list of strings', () => {
	assert.deepEqual([...directRoomIds({ '@a:x': ['!1:x', '!2:x'], '@b:x': ['!3:x', 4], '@c:x': 'nope' })].sort(), ['!1:x', '!2:x', '!3:x']);
	assert.equal(directRoomIds(null).size, 0);
	assert.equal(directRoomIds('x').size, 0);
});

test('ringExpiry measures from sender_ts, from origin_server_ts when the sender is too far ahead, and caps at 2 minutes', () => {
	assert.equal(ringExpiry(NOW, 30_000, NOW, NOW), NOW + 30_000);
	// 20 秒までの先行は信じる
	assert.equal(ringExpiry(NOW + 20_000, 30_000, NOW, NOW), NOW + 50_000);
	assert.equal(ringExpiry(NOW + 20_001, 30_000, NOW, NOW), NOW + 30_000);
	assert.equal(ringExpiry(NOW, 10 * 60_000, NOW, NOW), NOW + 120_000);
});

test('a long lifetime stops ringing 2 minutes after it was sent or first seen, however often it is judged again', () => {
	const long = ring({ sender_ts: NOW, lifetime: 60 * 60_000 });
	// 送られた時刻から 2 分 (後から見ても延びない)
	assert.deepEqual(judgeRing(long, ctx({ originTs: NOW, firstSeen: NOW + 60_000, now: NOW + 119_000 })), { ring: true, expiresAt: NOW + 120_000 });
	assert.deepEqual(judgeRing(long, ctx({ originTs: NOW, firstSeen: NOW + 60_000, now: NOW + 121_000 })), { ring: false, reason: 'expired' });
	// 送り主の時計が先に進みすぎていても、初めて見てから 2 分で止まる
	const ahead = ring({ sender_ts: NOW + 10 * 60_000, lifetime: 60 * 60_000 });
	assert.equal(judgeRing(ahead, ctx({ originTs: NOW + 10 * 60_000 - 1, firstSeen: NOW, now: NOW + 121_000 })).ring, false);
});

test('a notification for the call of the room, mentioning the room, rings until it expires', () => {
	assert.deepEqual(judgeRing(ring(), ctx()), { ring: true, expiresAt: NOW - 1000 + 90_000 });
});

test('a notification naming us rings even when the sender may not mention the room', () => {
	assert.equal(judgeRing(ring({ 'm.mentions': { user_ids: ['@me:example.org'] } }), ctx({ senderMayMentionRoom: false })).ring, true);
});

test('a room mention by someone without the power to mention the room does not ring', () => {
	assert.deepEqual(judgeRing(ring(), ctx({ senderMayMentionRoom: false })), { ring: false, reason: 'not for us' });
	assert.deepEqual(judgeRing(ring({ 'm.mentions': { user_ids: ['@other:example.org'] } }), ctx()), { ring: false, reason: 'not for us' });
});

test('a notification without slot_id (the older form) is taken as the call of the room', () => {
	const old = ring();
	delete old.slot_id;
	assert.equal(judgeRing(old, ctx()).ring, true);
	assert.deepEqual(judgeRing(ring({ slot_id: 'm.call#OTHER' }), ctx()), { ring: false, reason: 'another slot' });
});

test('malformed notifications do not ring', () => {
	for (const bad of [null, 'x', ring({ sender_ts: -1 }), ring({ lifetime: 1.5 }), ring({ lifetime: '9' }), ring({ 'm.mentions': null })]) {
		assert.deepEqual(judgeRing(bad, ctx()), { ring: false, reason: 'malformed' });
	}
});

test('our own notification, an expired one, a closed slot, a caller who left, joining or declining stop the ringing', () => {
	assert.deepEqual(judgeRing(ring(), ctx({ sender: '@me:example.org' })), { ring: false, reason: 'sent by us' });
	assert.deepEqual(judgeRing(ring({ sender_ts: NOW - 90_000 }), ctx()), { ring: false, reason: 'expired' });
	assert.deepEqual(judgeRing(ring(), ctx({ slot: 'closed' })), { ring: false, reason: 'slot closed' });
	assert.deepEqual(judgeRing(ring(), ctx({ slot: 'open', senderInCall: false })), { ring: false, reason: 'caller left' });
	assert.deepEqual(judgeRing(ring(), ctx({ selfInCall: true })), { ring: false, reason: 'already joined' });
	assert.deepEqual(judgeRing(ring(), ctx({ declined: true })), { ring: false, reason: 'declined' });
	// 応答して抜けた後も、呼んだ人がまだ通話にいれば鳴り直しうる。鳴らさない
	assert.deepEqual(judgeRing(ring(), ctx({ selfMovedAfter: true })), { ring: false, reason: 'answered before' });
	assert.equal(judgeRing(ring(), ctx({ slot: 'open' })).ring, true);
});

test('supersededRings drops the older notifications of the same sender in the same room only', () => {
	const got = supersededRings([
		{ id: 'a1', roomId: '!r', sender: '@a', ts: 1 },
		{ id: 'a2', roomId: '!r', sender: '@a', ts: 2 },
		{ id: 'b1', roomId: '!r', sender: '@b', ts: 1 },
		{ id: 'a-other-room', roomId: '!s', sender: '@a', ts: 0 },
	]);
	assert.deepEqual([...got], ['a1']);
});

test('pickRing rings the newest ringing notification, and drops superseded, stale and old ones', () => {
	const c = (id: string, ts: number, roomId = '!r', sender = '@a') => ({ id, roomId, sender, ts });
	const ringing = (expiresAt: number) => ({ ring: true as const, expiresAt });
	const got = pickRing([c('old', NOW - 1000), c('new', NOW), c('b', NOW - 500, '!r', '@b'), c('gone', NOW, '!x', '@c'), c('ancient', NOW - 121_000, '!s', '@d')], NOW, x => x.roomId === '!x', x => ringing(x.ts + 1));
	assert.equal(got.ring?.cand.id, 'new');
	assert.equal(got.ring?.expiresAt, NOW + 1);
	assert.deepEqual(got.drop.sort(), ['ancient', 'gone', 'old']);
});

test('pickRing keeps a newer notification that does not ring, so the older one stays superseded', () => {
	// 新しい方を拒否した。前の方は、新しい方が残っている限り鳴らない
	const cands = [{ id: 'a1', roomId: '!r', sender: '@a', ts: NOW - 1000 }, { id: 'a2', roomId: '!r', sender: '@a', ts: NOW }];
	const judge = (x: { id: string }) => (x.id === 'a2' ? { ring: false as const, reason: 'declined' } : { ring: true as const, expiresAt: NOW + 60_000 });
	const first = pickRing(cands, NOW, () => false, judge);
	assert.equal(first.ring, null);
	assert.deepEqual(first.drop, ['a1']);
	// 見直しても、a2 は残っている
	const again = pickRing(cands.filter(x => !first.drop.includes(x.id)), NOW + 1000, () => false, judge);
	assert.deepEqual([again.ring, again.drop], [null, []]);
});

test('pickRing forgets a notification 2 minutes after it was first seen, even when its server time lies in the future', () => {
	const future = { id: 'f', roomId: '!r', sender: '@a', ts: NOW + 365 * 24 * 3600_000, firstSeen: NOW };
	const judge = () => ({ ring: false as const, reason: 'expired' });
	assert.deepEqual(pickRing([future], NOW + 119_000, () => false, judge).drop, []);
	assert.deepEqual(pickRing([future], NOW + 120_000, () => false, judge).drop, ['f']);
});
