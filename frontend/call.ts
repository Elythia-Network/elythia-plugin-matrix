/*
 * SPDX-FileCopyrightText: Elythia-Network
 * SPDX-License-Identifier: AGPL-3.0-only
 */

// 通話への参加と退出 (Elythia-Network/elythia#4488)。livekit-client を使うので、通話に
// 入るときに初めて読み込む (CallPanel から動的に import する)。
//
// 参加の印は MatrixRTC の state event (Element Call の既定と同じ compatibility モード)、
// 音声は LiveKit の SFU を通す。メディアの暗号化はまだしない (#4489)。

import { Room as LiveKitRoom, RoomEvent as LiveKitEvent, Track } from 'livekit-client';
import type { RemoteTrack } from 'livekit-client';
import { MatrixRTCSessionEvent } from 'matrix-js-sdk/lib/matrixrtc/index.js';
import type { MatrixClient, Room } from 'matrix-js-sdk';
import type { CallTransport } from './rtc.js';

/** A call this device has joined. */
export type ActiveCall = {
	/** Leaves the call: the MatrixRTC membership and the SFU. */
	leave(): Promise<void>;
};

export type CallCallbacks = {
	/** The number of remote audio tracks being played changed. */
	onRemoteAudio(count: number): void;
	/** The call ended without leave(): the SFU dropped us, or the membership could not be sent. */
	onDisconnected(reason: string): void;
};

/**
 * Joins the call of a room: gets a LiveKit token from the homeserver, connects,
 * publishes the microphone, and announces the membership. Remote audio is played
 * through audio elements added to `audioHost`.
 *
 * **SFU につながってから参加を出す。** 先に出すと、つながらなかったときに、ほかの
 * 利用者から見て「参加しているのに声が無い」人が残る。
 */
// compatibility モードの参加の印 (state event)
const CALL_MEMBER_EVENT = 'org.matrix.msc3401.call.member';

// 退出の印を送るのを待つ上限。SDK は既定では送れるまで再試行し続ける
const LEAVE_TIMEOUT_MS = 5000;

export async function joinCall(client: MatrixClient, room: Room, transport: CallTransport, audioHost: HTMLElement, callbacks: CallCallbacks): Promise<ActiveCall> {
	const session = client.matrixRTC.getRoomSession(room);
	const userId = client.getSafeUserId();
	const deviceId = client.getDeviceId();
	if (deviceId == null) throw new Error('端末のIDがありません');
	// compatibility モードの member id (Element Call と同じ)
	const memberId = `${userId}:${deviceId}`;
	// **参加の印を送れない人は、SFU につなぐ前に断る。** トークンはルームに参加して
	// いれば出るので、つないで声を流したまま、ほかの人には参加者として見えなくなる
	if (!room.currentState.maySendStateEvent(CALL_MEMBER_EVENT, userId)) {
		throw new Error('このルームでは、通話に参加する権限がありません');
	}

	const { jwt } = await client.getLivekitToken({ url: transport.url, room_id: room.roomId, slot_id: session.slotId, member_id: memberId });

	const lk = new LiveKitRoom();
	const audio = new Map<RemoteTrack, HTMLMediaElement>();
	let leaving = false;
	lk.on(LiveKitEvent.TrackSubscribed, track => {
		if (track.kind !== Track.Kind.Audio) return;
		const el = track.attach();
		audioHost.appendChild(el);
		audio.set(track, el);
		callbacks.onRemoteAudio(audio.size);
	});
	lk.on(LiveKitEvent.TrackUnsubscribed, track => {
		const el = audio.get(track);
		if (el == null) return;
		track.detach(el);
		el.remove();
		audio.delete(track);
		callbacks.onRemoteAudio(audio.size);
	});
	lk.on(LiveKitEvent.Disconnected, () => {
		if (!leaving) callbacks.onDisconnected('通話のサーバーとの接続が切れました');
	});

	const releaseMedia = async (): Promise<void> => {
		for (const [track, el] of audio) {
			track.detach(el);
			el.remove();
		}
		audio.clear();
		// 既定の stopTracks でマイクも止める
		await lk.disconnect();
	};
	// 参加の印を送れなかった (権限が変わったなど)。印の無いまま声を流さない
	const onMembershipError = (): void => {
		if (leaving) return;
		leaving = true;
		session.off(MatrixRTCSessionEvent.MembershipManagerError, onMembershipError);
		// 壊れた接続を切るときの失敗は捨てる (画面には理由を出す)
		void releaseMedia().catch(() => {});
		void session.leave(LEAVE_TIMEOUT_MS).catch(() => {});
		callbacks.onDisconnected('通話への参加を知らせられませんでした');
	};

	try {
		await lk.connect(transport.url, jwt);
		await lk.localParticipant.setMicrophoneEnabled(true);
	} catch (err) {
		await lk.disconnect();
		throw err;
	}
	session.on(MatrixRTCSessionEvent.MembershipManagerError, onMembershipError);
	session.join({ userId, deviceId, memberId }, [transport], { callIntent: 'm.audio' });

	return {
		// **SFU を先に切る。** 印を消すのを待つと、homeserver が遅いあいだマイクが流れ続ける
		async leave() {
			if (leaving) return;
			leaving = true;
			session.off(MatrixRTCSessionEvent.MembershipManagerError, onMembershipError);
			try {
				await releaseMedia();
			} finally {
				await session.leave(LEAVE_TIMEOUT_MS);
			}
		},
	};
}
