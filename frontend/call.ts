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
import { MatrixRTCSessionEvent, MembershipManagerEvent, Status } from 'matrix-js-sdk/lib/matrixrtc/index.js';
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
	/**
	 * Whether the others probably no longer see us in the call: the room state
	 * from sync lost our membership, or renewing it failed for so long that the
	 * homeserver has probably taken it away.
	 */
	onProbablyLeft?(probablyLeft: boolean): void;
	/**
	 * Once our membership is announced: whether the homeserver holds a delayed
	 * leave for it (MSC4140), so that it takes the membership away by itself
	 * when we stop renewing it, e.g. after the browser crashed.
	 */
	onDelayedLeave?(available: boolean): void;
};

// compatibility モードの参加の印 (state event)
const CALL_MEMBER_EVENT = 'org.matrix.msc3401.call.member';

// 退出の印を送るのを待つ上限。SDK は既定では送れるまで再試行し続ける
const LEAVE_TIMEOUT_MS = 5000;

// 退出の予約 (delayed events、MSC4140) の時間。SDK は参加するときに退出を予約し、
// 延ばし続ける。延ばすのが止まると (落ちた、回線が切れた)、homeserver が退出を送る。
// **SDK の既定 (8 秒で発火、5 秒ごとに延ばす) より長くする。** 既定では延ばすのに
// 1 回失敗するだけで、ほかの人から退出したように見える。Element Call が SFU に委任
// しないときと同じ値で、延ばすのに失敗しても、最後に延ばせてから 18 秒の間は残る
// (再試行は 3 秒ごと)。その分、落ちてから一覧から
// 消えるまでが最大 18 秒になる。タブを閉じたときは、pagehide で予約した退出をすぐに
// 送らせるので、すぐに消える (onPageHide)。
// SFU への委任 (delegateDelayedLeave) は、予約が1時間以上でないと受け付けられず、
// 委任が働かないと印がその間残るので使わない
const DELAYED_LEAVE = { delayedLeaveEventDelayMs: 18_000, delayedLeaveEventRestartMs: 4_000 };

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
	// **ページを離れるときの切断は、こちらで行う** (onPageHide)。LiveKit に任せると、
	// pagehide より先の beforeunload で切り、その知らせで退出が走って、予約した退出を
	// 送る前に pagehide の処理が外れる (実測)
	const lk = new LiveKitRoom({
		disconnectOnPageLeave: false,
		...(keyProvider == null ? {} : { encryption: { keyProvider, worker: new E2EEWorker() } }),
	});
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

	// ほかの人から見えていないかは、2つの知らせを合わせて見る。SDK の ProbablyLeft は、
	// 同期で自分の印が消えたと分かると出ないことがある (参加し直しが、印の延長の再試行を
	// 打ち切る)。同期で見た参加者の一覧は、同期も止まっていると変わらない
	let sdkProbablyLeft = false;
	let announced = false;
	let missing = false;
	const reportProbablyLeft = (): void => {
		if (!leaving) callbacks.onProbablyLeft?.(sdkProbablyLeft || missing);
	};
	const onProbablyLeft = (probablyLeft: boolean): void => {
		sdkProbablyLeft = probablyLeft;
		reportProbablyLeft();
	};
	// 参加を知らせ終えるまでは、一覧に自分の印があっても数えない。落ちた直後に同じ
	// 端末で入り直すと、前のセッションの印が残っていて、それが消えたときに誤って警告する
	let connected = false;
	const onMemberships = (): void => {
		const present = session.memberships.some(m => m.userId === userId && m.deviceId === deviceId);
		if (present && connected) announced = true;
		missing = announced && !present;
		reportProbablyLeft();
	};
	// 予約できたかは、SDK が実際に予約できたか (delay id があるか) で見る。SDK は
	// /versions と capabilities を見て、使えなければ黙って予約なしで参加する
	let delayId: string | undefined;
	const onDelayId = (id: string | undefined): void => {
		delayId = id;
	};
	// **タブを閉じるときは、予約した退出を keepalive の fetch で送らせる。** ページを捨てる
	// 途中では、SDK の退出 (非同期の処理が続く) が送るところまで走るとは限らない。
	// keepalive の要求は、ページが閉じても送られる。届かなければ予約どおり 18 秒で消える。
	// Synapse はこの送り先にも認証を求める (認証なしでは 401。実測)
	const onPageHide = (): void => {
		if (leaving) return;
		const token = client.getAccessToken();
		if (delayId === undefined || token == null) {
			void lk.disconnect().catch(() => {});
			return;
		}
		const url = `${client.getHomeserverUrl().replace(/\/$/, '')}/_matrix/client/unstable/org.matrix.msc4140/delayed_events/${encodeURIComponent(delayId)}/send`;
		void window.fetch(url, { method: 'POST', keepalive: true, headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: '{}' }).catch(() => {});
		// 退出を送らせてから、SFU から抜ける (声を止める)
		void lk.disconnect().catch(() => {});
	};
	const onStatus = (_old: Status, status: Status): void => {
		if (status !== Status.Connected) return;
		connected = true;
		onMemberships();
		if (!leaving) callbacks.onDelayedLeave?.(delayId !== undefined);
	};

	const releaseMedia = async (): Promise<void> => {
		session.off(MatrixRTCSessionEvent.EncryptionKeyChanged, onKey);
		session.off(MembershipManagerEvent.ProbablyLeft, onProbablyLeft);
		session.off(MatrixRTCSessionEvent.MembershipsChanged, onMemberships);
		window.removeEventListener('pagehide', onPageHide);
		session.off(MembershipManagerEvent.DelayIdChanged, onDelayId);
		session.off(MembershipManagerEvent.StatusChanged, onStatus);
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
		callbacks.onDisconnected('homeserverに通話の参加を知らせられなくなったため、通話を終えました');
	};

	// つなぐ途中でページを離れても、SFU から抜ける
	window.addEventListener('pagehide', onPageHide);
	try {
		// 鍵が届くまでは送らない (LiveKit は鍵の無いフレームを捨てる)
		if (keyProvider != null) await lk.setE2EEEnabled(true);
		await lk.connect(transport.url, jwt);
		await lk.localParticipant.setMicrophoneEnabled(true);
	} catch (err) {
		// 自分で切るので、切断の知らせは出さない。出すと、本当の理由 (マイクを拒否された
		// など) が「接続が切れました」に差し替わる
		leaving = true;
		await releaseMedia().catch(() => {});
		throw err;
	}
	session.on(MatrixRTCSessionEvent.MembershipManagerError, onMembershipError);
	session.on(MembershipManagerEvent.ProbablyLeft, onProbablyLeft);
	session.on(MatrixRTCSessionEvent.MembershipsChanged, onMemberships);
	session.on(MembershipManagerEvent.DelayIdChanged, onDelayId);
	session.on(MembershipManagerEvent.StatusChanged, onStatus);
	if (keyProvider != null) session.on(MatrixRTCSessionEvent.EncryptionKeyChanged, onKey);
	session.join(own, [transport], { callIntent: 'm.audio', manageMediaKeys: encrypted, ...DELAYED_LEAVE });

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
