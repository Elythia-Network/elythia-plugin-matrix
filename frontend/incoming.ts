/*
 * SPDX-FileCopyrightText: Elythia-Network
 * SPDX-License-Identifier: AGPL-3.0-only
 */

// 届いた DM の通話の呼び出しを見張る (Elythia-Network/elythia#4492)。client が動いている
// 間だけ見張る (runtime が付け外しする)。**同期は Matrix の画面を開いている間か、通話して
// いる間だけ動く**ので、それ以外のときに届いた呼び出しは、期限内に画面を開けば出る。
//
// 自分が送った呼び出しへの拒否も、ここで受ける (呼んだ側の表示)。

import { reactive } from 'vue';
import { EventType, MatrixEventEvent, RoomEvent } from 'matrix-js-sdk';
import type { MatrixClient, MatrixEvent, Room } from 'matrix-js-sdk';
import { RTC_DECLINE, RTC_NOTIFICATION, directRoomIds, judgeRing, pickRing } from './ringing.js';
import { callState, leaveCall } from './callState.js';

/** A call notification that rings on this device. */
export type IncomingRing = {
	roomId: string;
	roomName: string;
	eventId: string;
	sender: string;
	senderName: string;
	expiresAt: number;
};

// この端末で応答・拒否した呼び出し。**見張りの外に持つ。** 通話を抜けて画面を閉じると
// client を止め、開き直すと見張りを作り直すので、見張りの中に持つと忘れて鳴り直す
const handled = new Set<string>();

export const ringState = reactive({
	/** The ringing notification to show, or null. */
	incoming: null as IncomingRing | null,
});

// 開いたときに、すでに届いていた呼び出しを探す範囲 (ルームごとの最新のイベントの数)
const SCAN_RECENT = 30;
// 鳴っている間、状態を見直す間隔。参加の印の集計は SDK が非同期に行うので、届いた
// 直後は送り主が通話にいないように見えることがある
const RECHECK_MS = 1000;

/**
 * Watches `client` for call notifications in direct messages and for declines of
 * ours. Returns a function that stops watching.
 */
export function watchRings(client: MatrixClient): () => void {
	const ownUserId = client.getSafeUserId();
	// 鳴らすかを見直す候補 (呼び出しのイベント)。期限が過ぎたら外す
	// firstSeen: 初めて見た時刻。鳴らす長さの上限をここから数える
	const candidates = new Map<string, { room: Room; event: MatrixEvent; firstSeen: number }>();
	// ほかの端末で拒否したもの
	const declinedByUs = new Set<string>();
	let timer: number | undefined;
	let stopped = false;

	const directRooms = (): Set<string> => directRoomIds(client.getAccountData(EventType.Direct)?.getContent());
	const isDirect = (roomId: string): boolean => directRooms().has(roomId);

	const judge = (room: Room, event: MatrixEvent, firstSeen: number, now: number) => {
		const eventId = event.getId() ?? '';
		const sender = event.getSender() ?? '';
		const session = client.matrixRTC.getRoomSession(room);
		const closed = session.isSlotClosed();
		const declined = declinedByUs.has(eventId)
			|| (room.getUnfilteredTimelineSet().relations.getChildEventsForEvent(eventId, 'm.reference', RTC_DECLINE)?.getRelations().some(e => e.getSender() === ownUserId) ?? false);
		return judgeRing(event.getContent(), {
			ownUserId,
			sender,
			originTs: event.getTs(),
			now,
			firstSeen,
			slotId: session.slotId,
			slot: closed === undefined ? 'none' : closed ? 'closed' : 'open',
			senderMayMentionRoom: room.currentState.mayTriggerNotifOfType('room', sender),
			senderInCall: session.memberships.some(m => m.userId === sender),
			selfInCall: session.memberships.some(m => m.userId === ownUserId),
			// 互換モードの参加の印 (状態イベント) で、呼び出しの後に自分が出したもの
			selfMovedAfter: room.currentState.getStateEvents(EventType.GroupCallMemberPrefix).some(e => e.getSender() === ownUserId && e.getTs() >= event.getTs()),
			declined,
		});
	};

	const refresh = (): void => {
		if (stopped) return;
		window.clearTimeout(timer);
		timer = undefined;
		const now = Date.now();
		// 同じ人の前の呼び出しは捨て、鳴らさないもの (応答・拒否済みなど) も上限までは残す
		// (pickRing)。外すと、前の呼び出しを上書きするものが無くなり、前の方が鳴り出す
		const list = [...candidates].map(([id, c]) => ({ id, roomId: c.room.roomId, sender: c.event.getSender() ?? '', ts: c.event.getTs(), ...c }));
		const { ring, drop } = pickRing(list, now, c => !isDirect(c.roomId), c => handled.has(c.id) ? { ring: false, reason: 'handled' } : judge(c.room, c.event, c.firstSeen, now));
		for (const id of drop) candidates.delete(id);
		let best: IncomingRing | null = null;
		if (ring != null) {
			const { room, sender, id } = ring.cand;
			best = { roomId: room.roomId, roomName: room.name, eventId: id, sender, senderName: room.getMember(sender)?.name ?? sender, expiresAt: ring.expiresAt };
		}
		const cur = ringState.incoming;
		if (best?.eventId !== cur?.eventId || best?.expiresAt !== cur?.expiresAt) ringState.incoming = best;
		if (candidates.size > 0) timer = window.setTimeout(refresh, RECHECK_MS);
	};

	const consider = (event: MatrixEvent, room: Room | undefined): void => {
		if (room == null) return;
		const type = event.getType();
		if (type === RTC_DECLINE) {
			const target = (event.getContent()['m.relates_to'] as { event_id?: unknown } | undefined)?.event_id;
			if (typeof target !== 'string') return;
			if (event.getSender() === ownUserId) {
				declinedByUs.add(target);
				refresh();
			} else if (target === callState.ringEventId && callState.roomId === room.roomId) {
				onDeclined(room, event.getSender() ?? '');
			}
			return;
		}
		if (type !== RTC_NOTIFICATION) return;
		const eventId = event.getId();
		// 応答・拒否済みのものも候補に入れる。鳴らさないが (refresh が外す)、同じ人の前の呼び出しを
		// 上書きするのに使う。入れないと、開き直した後に、拒否した呼び出しの前のものが鳴る
		if (eventId == null || candidates.has(eventId)) return;
		if (!isDirect(room.roomId)) return;
		candidates.set(eventId, { room, event, firstSeen: Date.now() });
		refresh();
	};

	const onTimeline = (event: MatrixEvent, room: Room | undefined, toStartOfTimeline: boolean | undefined): void => {
		// 過去を読み込んだときのものは見ない (期限はとうに過ぎている)
		if (toStartOfTimeline === true) return;
		consider(event, room);
	};
	// 暗号化した DM の呼び出しは、復号してから種類が分かる
	const onDecrypted = (event: MatrixEvent): void => {
		const roomId = event.getRoomId();
		if (roomId != null) consider(event, client.getRoom(roomId) ?? undefined);
	};

	client.on(RoomEvent.Timeline, onTimeline);
	client.on(MatrixEventEvent.Decrypted, onDecrypted);
	// 見張り始める前に届いていたもの (画面を開く前の同期の分)
	for (const roomId of directRooms()) {
		const room = client.getRoom(roomId);
		if (room == null) continue;
		for (const event of room.getLiveTimeline().getEvents().slice(-SCAN_RECENT)) consider(event, room);
	}

	refreshHandler = refresh;
	return () => {
		stopped = true;
		window.clearTimeout(timer);
		client.off(RoomEvent.Timeline, onTimeline);
		client.off(MatrixEventEvent.Decrypted, onDecrypted);
		candidates.clear();
		if (refreshHandler === refresh) refreshHandler = null;
		ringState.incoming = null;
	};
}

// 呼んだ相手が拒否した。**1 対 1 の DM で、ほかに誰もいなければ、通話を終える** (ひとりで
// 待ち続けない。Element X と同じ)。3 人以上のルームでは、ほかの人がまだ応答するかもしれない
// ので、拒否されたことだけを出す
function onDeclined(room: Room, sender: string): void {
	const name = room.getMember(sender)?.name ?? sender;
	const message = `${name}が通話を拒否しました`;
	callState.ringEventId = null;
	if (room.getJoinedMemberCount() <= 2 && callState.participants.filter(p => !p.self).length === 0) {
		void leaveCall().then(() => {
			callState.error = message;
		});
		return;
	}
	callState.error = message;
}

let refreshHandler: (() => void) | null = null;

/** Stops ringing for this notification: we answered or declined it on this device. */
export function markRingHandled(eventId: string): void {
	handled.add(eventId);
	if (ringState.incoming?.eventId === eventId) ringState.incoming = null;
	refreshHandler?.();
}
