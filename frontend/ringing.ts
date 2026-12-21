/*
 * SPDX-FileCopyrightText: Elythia-Network
 * SPDX-License-Identifier: AGPL-3.0-only
 */

// DM の通話の呼び出し (Elythia-Network/elythia#4492)。届いた呼び出しを鳴らすかを決める。
// SDK を import しない (単体で試せるように、ルームの状態は呼ぶ側が読んで渡す)。
//
// **SDK の検証 (parseCallNotificationContent) は使わない。** ルームに rtc.slot の状態
// イベントがあることを必須にするが、互換モード (call.member) の通話では誰も作らない
// ので、すべての呼び出しが無効になる。MSC4075 の受け取りの規則のうち、slot 以外は
// 同じように見て、slot はイベントが無ければ「送り主が通話にいるか」で代える。

/** The event type of a call notification (MSC4075). */
export const RTC_NOTIFICATION = 'org.matrix.msc4075.rtc.notification';
/** The event type of a declined call notification (MSC4310). */
export const RTC_DECLINE = 'org.matrix.msc4310.rtc.decline';

// MSC4075 の上限。lifetime が長くても、今から 2 分までしか鳴らさない
const MAX_LIFETIME_MS = 2 * 60 * 1000;
// sender_ts がサーバーの時刻よりこれだけ先なら、送り主の時計を信じない
const MAX_SENDER_TS_AHEAD_MS = 20 * 1000;

/** The rooms that `m.direct` account data marks as direct messages. */
export function directRoomIds(content: unknown): Set<string> {
	const out = new Set<string>();
	if (typeof content !== 'object' || content == null) return out;
	for (const rooms of Object.values(content)) {
		if (!Array.isArray(rooms)) continue;
		for (const id of rooms) if (typeof id === 'string') out.add(id);
	}
	return out;
}

/**
 * When a notification stops ringing, as in MSC4075: `lifetime` (at most 2
 * minutes) from `sender_ts`, or from `origin_server_ts` when the sender's clock
 * runs too far ahead, and never more than 2 minutes after we first saw it.
 */
export function ringExpiry(senderTs: number, lifetime: number, originTs: number, firstSeen: number): number {
	const basis = senderTs - originTs > MAX_SENDER_TS_AHEAD_MS ? originTs : senderTs;
	// **上限は、初めて見た時刻から数える。** 見直すたびの時刻から数えると、見直すたびに
	// 2 分先へずれて、lifetime を長く書いた呼び出しがいつまでも鳴る
	return Math.min(basis + Math.min(lifetime, MAX_LIFETIME_MS), firstSeen + MAX_LIFETIME_MS);
}

/**
 * The notifications replaced by a newer one from the same sender in the same
 * room. MSC4075 では、同じ人の新しい呼び出しが前のものを上書きする。
 */
export function supersededRings(rings: readonly { id: string; roomId: string; sender: string; ts: number }[]): Set<string> {
	const newest = new Map<string, number>();
	const key = (r: { roomId: string; sender: string }) => `${r.roomId}\n${r.sender}`;
	for (const r of rings) newest.set(key(r), Math.max(newest.get(key(r)) ?? -Infinity, r.ts));
	return new Set(rings.filter(r => r.ts < (newest.get(key(r)) ?? -Infinity)).map(r => r.id));
}

// 呼び出しを候補に残す上限 (lifetime の上限と同じ)。これより古いものは鳴りえない
const KEEP_MS = MAX_LIFETIME_MS;

/** A notification being watched. */
export type RingCandidate = { id: string; roomId: string; sender: string; ts: number; firstSeen?: number };

/**
 * Chooses which watched notification rings, newest first, and which to stop
 * watching: those superseded by a newer one of the same sender and room, those
 * `stale` says to forget, and those older than 2 minutes. Notifications that do
 * not ring now (handled, declined, expired...) are kept until then, so that
 * they keep superseding the older ones.
 */
export function pickRing<C extends RingCandidate>(cands: readonly C[], now: number, stale: (c: C) => boolean, judge: (c: C) => RingVerdict): { ring: { cand: C; expiresAt: number } | null; drop: string[] } {
	const superseded = supersededRings(cands);
	const drop: string[] = [];
	let ring: { cand: C; expiresAt: number } | null = null;
	for (const c of cands) {
		// 古さは、サーバーの時刻と初めて見た時刻の早い方から数える。送り主の homeserver が
		// 未来の時刻を付けると、サーバーの時刻だけではいつまでも外れない
		if (superseded.has(c.id) || stale(c) || now >= Math.min(c.ts, c.firstSeen ?? c.ts) + KEEP_MS) {
			drop.push(c.id);
			continue;
		}
		const v = judge(c);
		if (!v.ring) continue;
		if (ring == null || c.ts > ring.cand.ts) ring = { cand: c, expiresAt: v.expiresAt };
	}
	return { ring, drop };
}

/** What the caller of judgeRing reads from the room. */
export type RingContext = {
	ownUserId: string;
	sender: string;
	originTs: number;
	now: number;
	/** When this device first saw the notification. */
	firstSeen: number;
	/** The slot id of the call of this room (MatrixRTCSession.slotId). */
	slotId: string;
	/** The rtc.slot state of that slot: open, closed, or no event. */
	slot: 'open' | 'closed' | 'none';
	/** Whether the sender may mention the whole room (power level for @room). */
	senderMayMentionRoom: boolean;
	/** Whether the sender is in the call now. */
	senderInCall: boolean;
	/** Whether we are in the call now, on any device. */
	selfInCall: boolean;
	/** Whether we joined or left the call, on any device, after the notification was sent. */
	selfMovedAfter: boolean;
	/** Whether we declined this notification, on any device. */
	declined: boolean;
};

export type RingVerdict = { ring: true; expiresAt: number } | { ring: false; reason: string };

function isNonNegativeInteger(v: unknown): v is number {
	return typeof v === 'number' && Number.isInteger(v) && v >= 0;
}

/**
 * Decides whether a received call notification rings on this device: it must
 * be well-formed, target us, be in time, be for the call of this room, and the
 * call must still go on without us.
 */
export function judgeRing(content: unknown, ctx: RingContext): RingVerdict {
	const no = (reason: string): RingVerdict => ({ ring: false, reason });
	if (typeof content !== 'object' || content == null) return no('malformed');
	const c = content as Record<string, unknown>;
	if (ctx.sender === ctx.ownUserId) return no('sent by us');
	// slot_id の無い古い形は、参加の印への参照で通話を指す。互換モードではルームの通話は
	// 1 つなので、このルームの通話として扱う
	if (c.slot_id !== undefined && c.slot_id !== ctx.slotId) return no('another slot');
	if (!isNonNegativeInteger(c.sender_ts) || !isNonNegativeInteger(c.lifetime)) return no('malformed');
	const mentions = c['m.mentions'];
	if (typeof mentions !== 'object' || mentions == null) return no('malformed');
	const m = mentions as Record<string, unknown>;
	const userIds = Array.isArray(m.user_ids) ? m.user_ids : [];
	const mentionsUs = userIds.includes(ctx.ownUserId);
	const mentionsRoom = m.room === true && ctx.senderMayMentionRoom;
	if (!mentionsUs && !mentionsRoom) return no('not for us');
	const expiresAt = ringExpiry(c.sender_ts, c.lifetime, ctx.originTs, ctx.firstSeen);
	if (ctx.now >= expiresAt) return no('expired');
	if (ctx.slot === 'closed') return no('slot closed');
	// slot のイベントが無い (互換モード) ときは、送り主が通話にいれば開いているとみなす。
	// イベントがあって開いていても、送り主が抜けていれば鳴らさない (応答しても誰もいない)
	if (!ctx.senderInCall) return no('caller left');
	if (ctx.selfInCall) return no('already joined');
	// 呼び出しの後に入って抜けた (応答した後に退出した)。MSC4075 の規則と同じ
	if (ctx.selfMovedAfter) return no('answered before');
	if (ctx.declined) return no('declined');
	return { ring: true, expiresAt };
}
