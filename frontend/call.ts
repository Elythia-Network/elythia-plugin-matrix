/*
 * SPDX-FileCopyrightText: Elythia-Network
 * SPDX-License-Identifier: AGPL-3.0-only
 */

// 通話への参加と退出 (Elythia-Network/elythia#4488)。livekit-client を使うので、通話に
// 入るときに初めて読み込む (CallPanel から動的に import する)。
//
// 参加の印は MatrixRTC の state event (Element Call の既定と同じ compatibility モード)、
// 音声は LiveKit の SFU を通す。暗号化したルームでは、メディアも参加者ごとの鍵で
// 暗号化する (#4489)。

import { BaseKeyProvider, Room as LiveKitRoom, RoomEvent as LiveKitEvent, Track, isE2EESupported } from 'livekit-client';
import type { RemoteTrack } from 'livekit-client';
import E2EEWorker from 'livekit-client/e2ee-worker?worker';
import { MatrixRTCSessionEvent } from 'matrix-js-sdk/lib/matrixrtc/index.js';
import type { CallMembershipIdentityParts } from 'matrix-js-sdk/lib/matrixrtc/EncryptionManager.js';
import type { MatrixClient, Room } from 'matrix-js-sdk';
import { isStaleOwnKey, mayPlayRemoteTrack } from './mediaKeys.js';
import type { CallTransport } from './rtc.js';

/** A call this device has joined. */
export type ActiveCall = {
	/** Whether the media is end-to-end encrypted with per-participant keys. */
	readonly encrypted: boolean;
	/** Leaves the call: the MatrixRTC membership and the SFU. */
	leave(): Promise<void>;
};

export type CallCallbacks = {
	/** The number of remote audio tracks being played changed. */
	onRemoteAudio(count: number): void;
	/** The call ended without leave(): the SFU dropped us, or the membership could not be sent. */
	onDisconnected(reason: string): void;
	/** Our media key of this index was handed to LiveKit and became our current key (encrypted calls only). */
	onOwnKeyIndex?(index: number): void;
};

// compatibility モードの参加の印 (state event)
const CALL_MEMBER_EVENT = 'org.matrix.msc3401.call.member';

// 退出の印を送るのを待つ上限。SDK は既定では送れるまで再試行し続ける
const LEAVE_TIMEOUT_MS = 5000;

/**
 * Feeds the per-participant media keys of a MatrixRTC session to LiveKit.
 * The options match Element Call, whose participants must decrypt our media.
 */
class MatrixKeyProvider extends BaseKeyProvider {
	// 取り込みは非同期なので、届いた順に渡す。順序が入れ替わると、古い鍵が
	// 「今の鍵」になり、相手の新しい鍵で暗号化した音声を復号できなくなる
	private queue: Promise<void> = Promise.resolve();

	constructor() {
		super({ ratchetWindowSize: 10, keyringSize: 256 });
	}

	/**
	 * Hands a key to LiveKit, which makes it the current key of that participant
	 * (the one our own media is encrypted with). `onSet` runs once LiveKit has it.
	 */
	setMediaKey(key: Uint8Array<ArrayBuffer>, index: number, backendIdentity: string, onSet?: (index: number) => void): void {
		this.queue = this.queue
			.then(async () => {
				const material = await crypto.subtle.importKey('raw', key, 'HKDF', false, ['deriveBits', 'deriveKey']);
				this.onSetEncryptionKey(material, backendIdentity, index);
				onSet?.(index);
			})
			// 1つの鍵の失敗で、後の鍵を止めない。取り込めない鍵の相手は無音になるので、手がかりを残す
			.catch((err: unknown) => {
				console.warn(`[matrix] could not use the media key ${index} of ${backendIdentity}`, err);
			});
	}
}

/**
 * Joins the call of a room: gets a LiveKit token from the homeserver, connects,
 * publishes the microphone, and announces the membership. Remote audio is played
 * through audio elements added to `audioHost`.
 *
 * **SFU につながってから参加を出す。** 先に出すと、つながらなかったときに、ほかの
 * 利用者から見て「参加しているのに声が無い」人が残る。
 *
 * **メディアを暗号化するのは、暗号化したルームだけ。** Element Call と Element X も
 * ルームが暗号化されているかで決めるので、そろえないと互いの声を復号できない。
 */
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
	const encrypted = room.hasEncryptionStateEvent() || (await client.getCrypto()?.isEncryptionEnabledInRoom(room.roomId)) === true;
	if (encrypted) {
		// 鍵は暗号化した to-device で配るので、暗号が要る
		if (client.getCrypto() == null) throw new Error('暗号を始められていないので、暗号化した通話に参加できません');
		if (!isE2EESupported()) throw new Error('このブラウザは、暗号化した通話に対応していません');
	}

	const { jwt } = await client.getLivekitToken({ url: transport.url, room_id: room.roomId, slot_id: session.slotId, member_id: memberId });

	const keyProvider = encrypted ? new MatrixKeyProvider() : null;
	// worker は通話ごとに作る。dispose() で止まる
	const lk = new LiveKitRoom(keyProvider == null ? {} : { encryption: { keyProvider, worker: new E2EEWorker() } });
	const audio = new Map<RemoteTrack, HTMLMediaElement>();
	let leaving = false;
	lk.on(LiveKitEvent.TrackSubscribed, (track, publication) => {
		if (track.kind !== Track.Kind.Audio) return;
		if (!mayPlayRemoteTrack(encrypted, publication.isEncrypted)) {
			console.warn(`[matrix] not playing an unencrypted track in an encrypted call: ${publication.trackSid}`);
			return;
		}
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

	// join に渡す自分の印。SDK は自分の鍵を、このオブジェクトを添えて出す
	const own = { userId, deviceId, memberId };
	// 自分の鍵も、ほかの参加者の鍵も、ここで届く (自分の鍵は join の後に作られる)
	const onKey = (key: Uint8Array<ArrayBuffer>, index: number, membership: CallMembershipIdentityParts, backendIdentity: string): void => {
		if (isStaleOwnKey(membership, own)) return;
		// 退出の後に取り込みが終わった鍵の番号は、画面へ戻さない
		const onSet = membership === own ? (i: number) => { if (!leaving) callbacks.onOwnKeyIndex?.(i); } : undefined;
		keyProvider?.setMediaKey(key, index, backendIdentity, onSet);
	};

	const releaseMedia = async (): Promise<void> => {
		session.off(MatrixRTCSessionEvent.EncryptionKeyChanged, onKey);
		for (const [track, el] of audio) {
			track.detach(el);
			el.remove();
		}
		audio.clear();
		// 既定の stopTracks でマイクも止める。dispose() は E2EE の worker も止める
		try {
			await lk.disconnect();
		} finally {
			await lk.dispose();
		}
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
		// 鍵が届くまでは送らない (LiveKit は鍵の無いフレームを捨てる)
		if (keyProvider != null) await lk.setE2EEEnabled(true);
		await lk.connect(transport.url, jwt);
		await lk.localParticipant.setMicrophoneEnabled(true);
	} catch (err) {
		await releaseMedia().catch(() => {});
		throw err;
	}
	session.on(MatrixRTCSessionEvent.MembershipManagerError, onMembershipError);
	if (keyProvider != null) session.on(MatrixRTCSessionEvent.EncryptionKeyChanged, onKey);
	session.join(own, [transport], { callIntent: 'm.audio', manageMediaKeys: encrypted });

	return {
		encrypted,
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
