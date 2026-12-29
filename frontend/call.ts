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
//
// **SFU は参加者ごとに違ってよい (#4491)。** Element Call と同じく、自分の声は自分の
// transport の SFU へ送り、ほかの参加者の声は、その人の印に書かれた transport の SFU に
// 受け取るだけの接続を作って聞く。別の homeserver の利用者は、それぞれ自分の
// homeserver の SFU で話すため。
//
// カメラと画面の共有も、同じ接続で送る (#4492)。DM で通話を始めるときは、相手を呼び出す。

import { BaseKeyProvider, ConnectionState, Room as LiveKitRoom, RoomEvent as LiveKitEvent, Track, TrackEvent, VideoPresets, createLocalScreenTracks, createLocalVideoTrack, isAudioTrack, isE2EESupported, isLocalTrack } from 'livekit-client';
import type { AudioCaptureOptions, LocalAudioTrack, LocalTrack, LocalVideoTrack, Participant, RemoteTrack } from 'livekit-client';
import E2EEWorker from 'livekit-client/e2ee-worker?worker';
import { MatrixRTCSessionEvent, MembershipManagerEvent, Status } from 'matrix-js-sdk/lib/matrixrtc/index.js';
import type { CallMembership } from 'matrix-js-sdk/lib/matrixrtc/index.js';
import type { CallMembershipIdentityParts } from 'matrix-js-sdk/lib/matrixrtc/EncryptionManager.js';
import { EventType } from 'matrix-js-sdk';
import type { MatrixClient, Room } from 'matrix-js-sdk';
import { deviceConstraint, isDeviceMissingError, openWithFallback, openableDevice, presentDevices, probeDevice } from './devices.js';
import { isStaleOwnKey, mayPlayRemoteTrack } from './mediaKeys.js';
import { findByIdentity, listParticipants } from './participants.js';
import type { CallParticipant, MediaState } from './participants.js';
import { directRoomIds } from './ringing.js';
import { advertisedServicesFor } from './rtc.js';
import { authKey, chooseAuth, getSfuToken, mayShareOpenId, pickTransport, retryDelay, serverOf, tokenTarget } from './sfu.js';
import type { CallTransport, SfuAuth } from './sfu.js';

/** How the microphone is cleaned up: RNNoise, or the browser's own noise suppression. */
export type NoiseMode = 'rnnoise' | 'browser';

/** A call this device has joined. */
export type ActiveCall = {
	/** Whether the media is end-to-end encrypted with per-participant keys. */
	readonly encrypted: boolean;
	/** Leaves the call: the MatrixRTC membership and the SFU. */
	leave(): Promise<void>;
	/** Turns RNNoise on or off, and tells what is in use afterwards. */
	setNoiseSuppression(on: boolean): Promise<NoiseMode>;
	/** Mutes or unmutes our microphone. The track stays published (#4500). */
	setMicrophoneMuted(muted: boolean): Promise<void>;
	/** Opens another microphone (null: the browser's default), keeping noise suppression (#4501). */
	setMicrophoneDevice(deviceId: string | null): Promise<void>;
	/** Plays the others through another output (null: the browser's default), where the browser can (#4501). */
	setSpeakerDevice(deviceId: string | null): Promise<void>;
	/** The microphone track as captured, before noise suppression, for the input meter. */
	microphoneTrack(): MediaStreamTrack | null;
	/** Turns the camera on or off (#4492). */
	setCameraEnabled(on: boolean): Promise<void>;
	/** Opens another camera (null: the browser's default) if the camera is on, and uses it from now on (#4507). */
	setCameraDevice(deviceId: string | null): Promise<void>;
	/** Starts or stops sharing the screen. Starting asks the browser which screen to share. */
	setScreenShareEnabled(on: boolean): Promise<void>;
};

/** How to open the microphone and play the others when joining. */
export type CallOptions = {
	noiseSuppression: boolean;
	/** The microphone to ask for, or null for the browser's default. */
	micDevice?: string | null;
	/** The output to play through, or null for the browser's default. */
	speakerDevice?: string | null;
	/** Never ring the others, e.g. when answering their ring (#4492). */
	noRing?: boolean;
	/** The camera to open, or null for the browser's default (#4507). */
	cameraDevice?: string | null;
	/** Join with the microphone on; when off, join muted so the others see it from the start. */
	joinMicOn?: boolean;
	/** Join with the camera already on, so the others see video from the start. */
	joinCameraOn?: boolean;
	/**
	 * Whether the join has been cancelled from outside (logging out and the
	 * like) while it is still opening the media. Checked before anything is
	 * published, so a cancelled join does not put the camera or the microphone
	 * on the SFU after all.
	 */
	cancelled?: () => boolean;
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
	/** What cleans up our microphone now (#4496). */
	onNoiseMode?(mode: NoiseMode): void;
	/** Who is in the call, and who speaks or has muted (#4500). */
	onParticipants?(participants: CallParticipant[]): void;
	/** The microphone that actually opened (its deviceId), after joining, switching, or reopening (#4501). */
	onMicDevice?(deviceId: string | undefined): void;
	/** The output could not be used; the others play through the default output. */
	onSpeakerFailed?(deviceId: string): void;
	/** We rang the others; the event id of the notification, to match their declines (#4492). */
	onRingSent?(eventId: string): void;
	/** The camera that actually opened (its deviceId), or undefined when the camera is off (#4507). */
	onCameraDevice?(deviceId: string | undefined): void;
	/**
	 * Turning the camera on as part of joining failed. The call itself goes on
	 * with the camera off; this is the message the in-call toggle would show.
	 */
	onVideoError?(message: string): void;
};

// マイクの取り方。RNNoise を使うときは、ブラウザ標準のノイズ除去を切る (二重にかけると
// 声が崩れる)。LiveKit は既定で voiceIsolation を足し、対応するブラウザではそれが
// noiseSuppression より優先されるので、それも切る。エコー除去と音量の自動調整は残す
// 選んだマイクも、開き直すたびに頼む (頼まないと既定のマイクに戻る。#4501)
function micOptions(rnnoise: boolean, deviceId: string | null): AudioCaptureOptions {
	return { echoCancellation: true, autoGainControl: true, noiseSuppression: !rnnoise, voiceIsolation: !rnnoise, ...deviceConstraint(deviceId) };
}

// 出力先を変えられるブラウザか (Firefox は設定によっては持たない)
function sinkSupported(): boolean {
	return typeof HTMLMediaElement !== 'undefined' && 'setSinkId' in HTMLMediaElement.prototype;
}

function rnnoiseSupported(): boolean {
	return typeof AudioWorkletNode !== 'undefined' && typeof WebAssembly === 'object';
}

// 通話を抜けた (抜けている途中) ので、ノイズ除去の切り替えをやめる
class LeftCallError extends Error {
	constructor() {
		super('通話を抜けたため、マイクの設定を中断しました');
	}
}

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

// homeserver が /rtc/livekit/get_token に対応していない
function isTokenEndpointMissing(err: unknown): boolean {
	const e = err as { httpStatus?: number; errcode?: string };
	return e.httpStatus === 404 || e.httpStatus === 405 || e.errcode === 'M_UNRECOGNIZED';
}

// ほかの参加者の SFU への接続が、これだけ続いてから切れたら、失敗の回数を戻す
const STABLE_CONNECTION_MS = 60_000;

// LiveKit に渡す、接続ごとの鍵の受け渡し。オプションは Element Call と同じ (相手が復号できるように)
class RoomKeyProvider extends BaseKeyProvider {
	constructor() {
		super({ ratchetWindowSize: 10, keyringSize: 256 });
	}

	set(material: CryptoKey, backendIdentity: string, index: number): void {
		this.onSetEncryptionKey(material, backendIdentity, index);
	}
}

/**
 * Feeds the per-participant media keys of a MatrixRTC session to the LiveKit
 * connections of the call, each through its own RoomKeyProvider.
 * **接続ごとに分ける。** LiveKit は鍵の受け渡しに購読を足し、接続を捨てても外さない。
 * 1 つを共有すると、閉じた接続が通話の終わりまで残る
 */
class MatrixKeyProvider {
	// 取り込みは非同期なので、届いた順に渡す。順序が入れ替わると、古い鍵が
	// 「今の鍵」になり、相手の新しい鍵で暗号化した音声を復号できなくなる
	private queue: Promise<void> = Promise.resolve();
	// 取り込んだ鍵。後から作った接続にも、届いた順に渡す
	private readonly keys = new Map<string, { material: CryptoKey; backendIdentity: string; index: number }>();
	private readonly rooms = new Set<RoomKeyProvider>();

	/**
	 * Hands a key to every connection, which makes it the current key of that
	 * participant (the one our own media is encrypted with). `onSet` runs once
	 * the connections have it.
	 */
	setMediaKey(key: Uint8Array<ArrayBuffer>, index: number, backendIdentity: string, onSet?: (index: number) => void): void {
		this.queue = this.queue
			.then(async () => {
				const material = await crypto.subtle.importKey('raw', key, 'HKDF', false, ['deriveBits', 'deriveKey']);
				const id = `${backendIdentity}\n${index}`;
				// 同じ番号の鍵を作り直したら、後から渡す順でも最後にする
				this.keys.delete(id);
				this.keys.set(id, { material, backendIdentity, index });
				for (const r of this.rooms) r.set(material, backendIdentity, index);
				onSet?.(index);
			})
			// 1つの鍵の失敗で、後の鍵を止めない。取り込めない鍵の相手は無音になるので、手がかりを残す
			.catch((err: unknown) => {
				console.warn(`[matrix] could not use the media key ${index} of ${backendIdentity}`, err);
			});
	}

	/** A key provider for a new connection, holding every key so far. */
	forRoom(): RoomKeyProvider {
		const r = new RoomKeyProvider();
		for (const k of this.keys.values()) r.set(k.material, k.backendIdentity, k.index);
		this.rooms.add(r);
		return r;
	}

	release(r: RoomKeyProvider): void {
		this.rooms.delete(r);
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
export async function joinCall(client: MatrixClient, room: Room, transport: CallTransport, audioHost: HTMLElement, callbacks: CallCallbacks, options: CallOptions = { noiseSuppression: false }): Promise<ActiveCall> {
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

	// join に渡す自分の印。SDK は自分の鍵を、このオブジェクトを添えて出す
	const own = { userId, deviceId, memberId };
	const ownServer = serverOf(userId);
	const tokenFor = { roomId: room.roomId, slotId: session.slotId, own, ownServer };

	// 自分の声を送る SFU のトークン。url と livekit_service_url の両方があれば、まず
	// homeserver に頼み、homeserver が対応していなければ JWT service から取る
	let ownAuth = chooseAuth(transport, ownServer, true);
	if (ownAuth == null) throw new Error('このhomeserverは通話に対応していません');
	let publisherToken: { url: string; jwt: string };
	try {
		publisherToken = await getSfuToken(client, ownAuth, tokenFor, 'publisher');
	} catch (err) {
		const fallback = chooseAuth(transport, ownServer, false);
		if (ownAuth.kind !== 'csApi' || fallback?.kind !== 'openID' || !isTokenEndpointMissing(err)) throw err;
		ownAuth = fallback;
		publisherToken = await getSfuToken(client, ownAuth, tokenFor, 'publisher');
	}
	// ほかの参加者の SFU にも、自分の SFU と同じ取り方を優先する (Element Call と同じ)
	const csApiUsable = ownAuth.kind === 'csApi';
	const ownKey = authKey(ownAuth);
	const publisherTarget = tokenTarget(publisherToken.url, publisherToken.jwt);

	const keyProvider = encrypted ? new MatrixKeyProvider() : null;
	const roomKeys = new Map<LiveKitRoom, RoomKeyProvider>();
	const audio = new Map<RemoteTrack, { el: HTMLMediaElement; lk: LiveKitRoom }>();
	let leaving = false;
	// 参加の途中か。**取り消しが効くのは参加の間だけにする。** 通話が始まった後の
	// カメラや画面の共有で、外の都合 (次の参加の取り消しなど) を読まないため。
	// 取り消されたら、メディアを開く前と出す前に確かめて、どちらも出さない
	let joining = true;
	const joinAborted = (): boolean => joining && options.cancelled?.() === true;
	let micDevice = options.micDevice ?? null;
	let speakerDevice = options.speakerDevice ?? null;
	// 相手の声の出力先を変える。変えられなければ既定に戻し、そのことを知らせる
	const applySink = (el: HTMLMediaElement): void => {
		if (!sinkSupported()) return;
		const id = speakerDevice;
		el.setSinkId(id ?? '').catch((err: unknown) => {
			if (id == null || speakerDevice !== id) return;
			console.warn(`[matrix] could not play through the chosen output; using the default`, err);
			void el.setSinkId('').catch(() => {});
			if (!leaving) callbacks.onSpeakerFailed?.(id);
		});
	};
	// 参加者の一覧を作る処理。接続と参加者の表が揃ってから入れる
	let participantsOf: (() => CallParticipant[]) | null = null;
	// 知らせが続けて来ても (話し始め・止めなど)、一覧を作り直すのは 1 回にまとめる
	let participantsQueued = false;
	const reportParticipants = (): void => {
		if (leaving || participantsQueued) return;
		participantsQueued = true;
		queueMicrotask(() => {
			participantsQueued = false;
			if (leaving || participantsOf == null) return;
			callbacks.onParticipants?.(participantsOf());
		});
	};
	const dropAudio = (track: RemoteTrack): void => {
		const a = audio.get(track);
		if (a == null) return;
		track.detach(a.el);
		a.el.remove();
		audio.delete(track);
	};
	// 接続を作る。worker は接続ごとに作り、dispose() で止まる
	// **ページを離れるときの切断は、こちらで行う** (onPageHide)。LiveKit に任せると、
	// pagehide より先の beforeunload で切り、その知らせで退出が走って、予約した退出を
	// 送る前に pagehide の処理が外れる (実測)
	// selfIdentity: この接続の SFU 上の自分の名前。自分の声を送る接続の名前と合わせて、
	// その名前から届いた音声は鳴らさない (同じルームに 2 本でつながったときの守り)。
	// **名前は接続ごとに見る。** トークンの中身は相手の SFU が決められるので、ほかの
	// 参加者の名前を書かれても、その接続の中でしか効かないようにする
	const newLiveKitRoom = (selfIdentity: string | null): LiveKitRoom => {
		const keys = keyProvider?.forRoom() ?? null;
		const r = new LiveKitRoom({
			disconnectOnPageLeave: false,
			...(keys == null ? {} : { encryption: { keyProvider: keys, worker: new E2EEWorker() } }),
		});
		if (keys != null) roomKeys.set(r, keys);
		r.on(LiveKitEvent.TrackSubscribed, (track, publication, participant) => {
			if (track.kind !== Track.Kind.Audio || leaving) return;
			if (participant.identity === selfIdentity || participant.identity === publisherTarget?.identity) return;
			if (!mayPlayRemoteTrack(encrypted, publication.isEncrypted)) {
				console.warn(`[matrix] not playing an unencrypted track in an encrypted call: ${publication.trackSid}`);
				return;
			}
			const el = track.attach();
			applySink(el);
			audioHost.appendChild(el);
			audio.set(track, { el, lk: r });
			callbacks.onRemoteAudio(audio.size);
		});
		r.on(LiveKitEvent.TrackUnsubscribed, track => {
			if (!audio.has(track)) return;
			dropAudio(track);
			callbacks.onRemoteAudio(audio.size);
		});
		// 参加者の一覧に出す、話しているか・マイクを切っているか・映像。自分の分も、自分の接続で届く。
		// 映像は受け取り始めて (subscribed) から出せるので、その知らせでも作り直す
		for (const ev of [LiveKitEvent.Connected, LiveKitEvent.ParticipantConnected, LiveKitEvent.ParticipantDisconnected, LiveKitEvent.TrackPublished, LiveKitEvent.TrackUnpublished, LiveKitEvent.TrackMuted, LiveKitEvent.TrackUnmuted, LiveKitEvent.ActiveSpeakersChanged, LiveKitEvent.TrackSubscribed, LiveKitEvent.TrackUnsubscribed, LiveKitEvent.LocalTrackPublished, LiveKitEvent.LocalTrackUnpublished]) {
			r.on(ev, reportParticipants);
		}
		return r;
	};
	// 切った接続の音声は、知らせを待たずに外す
	const dropAudioOf = (r: LiveKitRoom): void => {
		let changed = false;
		for (const [track, a] of [...audio]) {
			if (a.lk !== r) continue;
			dropAudio(track);
			changed = true;
		}
		if (changed && !leaving) callbacks.onRemoteAudio(audio.size);
	};
	const closeRoom = (r: LiveKitRoom): Promise<void> => {
		dropAudioOf(r);
		const keys = roomKeys.get(r);
		roomKeys.delete(r);
		if (keys != null) keyProvider?.release(keys);
		// 既定の stopTracks でマイクも止める。dispose() は E2EE の worker も止める
		const done = r.disconnect().finally(() => r.dispose());
		reportParticipants();
		return done;
	};

	const lk = newLiveKitRoom(publisherTarget?.identity ?? null);
	lk.on(LiveKitEvent.Disconnected, () => {
		if (!leaving) callbacks.onDisconnected('通話のサーバーとの接続が切れました');
	});

	// ほかの参加者の SFU への、受け取るだけの接続。同じトークンの取り方の参加者は 1 本に
	// まとめる。自分の SFU の参加者は、自分の接続で聞こえる。取り方が違っても行き着く
	// LiveKit のルームが同じなら (トークンの中身で分かる)、つながずに相乗りする (lk が null)
	// connectedAt: つながった時刻。しばらく続いてから切れたときだけ、失敗の回数を戻す
	type Subscriber = { lk: LiveKitRoom | null; closed: boolean; target: string | null; connectedAt?: number };
	const subscribers = new Map<string, Subscriber>();
	// つなげなかった回数と、次につなぎ直す時刻。続けて失敗するほど間を空ける
	// sendersRefused: OpenID のトークンを渡せずに断ったときの、参加者の homeserver の一覧。
	// 一覧が変われば (広告している homeserver の参加者が来れば)、待たずに試し直す
	const failures = new Map<string, { count: number; nextAt: number; sendersRefused?: string }>();
	const sendersKey = (senders: Set<string>): string => [...senders].sort().join('\n');
	let retryTimer: number | undefined;
	const scheduleRetry = (): void => {
		window.clearTimeout(retryTimer);
		retryTimer = undefined;
		if (leaving) return;
		let next = Infinity;
		// つなぎ直している最中のものは、決着するまで待たない
		for (const [key, f] of failures) if (!subscribers.has(key)) next = Math.min(next, f.nextAt);
		if (next === Infinity) return;
		// 時刻の精度が落とされていても、早すぎて空振りしないよう少し遅らせる
		retryTimer = window.setTimeout(() => {
			retryTimer = undefined;
			reconcileSubscribers();
		}, Math.max(0, next - Date.now()) + 50);
	};
	// 閉じた接続に相乗りしていたものも外す。まだ要るなら、次の reconcile でつなぎ直す。
	// 外したキーを返す
	const dropRiders = (target: string | null): string[] => {
		if (target == null) return [];
		const dropped: string[] = [];
		for (const [key, s] of [...subscribers]) {
			if (s.lk != null || s.target !== target) continue;
			subscribers.delete(key);
			dropped.push(key);
		}
		return dropped;
	};
	const closeSubscriber = (key: string): void => {
		const s = subscribers.get(key);
		if (s == null) return;
		subscribers.delete(key);
		s.closed = true;
		if (s.lk == null) return;
		dropRiders(s.target);
		void closeRoom(s.lk).catch(() => {});
	};
	// OpenID のトークンを渡してよい service か。自分の SFU の service と、参加者の
	// homeserver が広告している (または何も広告していない) service だけ
	const mayShareOpenIdWith = async (serviceUrl: string, senders: Set<string>): Promise<boolean> => {
		if (ownAuth.kind === 'openID' && ownAuth.serviceUrl === serviceUrl) return true;
		for (const server of senders) {
			if (mayShareOpenId(serviceUrl, await advertisedServicesFor(client, server))) return true;
		}
		return false;
	};
	const openSubscriber = async (key: string, auth: SfuAuth, senders: Set<string>): Promise<void> => {
		const s: Subscriber = { lk: null, closed: false, target: null };
		subscribers.set(key, s);
		// permanent: 自分の homeserver が対応していない。参加者が変わるまでつなぎ直さない
		const fail = (permanent: boolean, sendersRefused?: string): void => {
			if (subscribers.get(key) === s) subscribers.delete(key);
			s.closed = true;
			// しばらくつながっていたなら、続けての失敗とは数えない
			if (s.connectedAt !== undefined && Date.now() - s.connectedAt >= STABLE_CONNECTION_MS) failures.delete(key);
			const count = (failures.get(key)?.count ?? 0) + 1;
			const failure = { count, nextAt: permanent ? Infinity : Date.now() + retryDelay(count), sendersRefused };
			failures.set(key, failure);
			if (s.lk != null) {
				// 相乗りしていたものも、同じ壊れたルームへすぐに向かわないよう、同じだけ待つ
				for (const rider of dropRiders(s.target)) failures.set(rider, { ...failure, sendersRefused: undefined });
				void closeRoom(s.lk).catch(() => {});
			}
			// 外した相乗りをつなぎ直し、次の時刻を決め直す
			reconcileSubscribers();
		};
		try {
			if (auth.kind === 'openID' && !(await mayShareOpenIdWith(auth.serviceUrl, senders))) {
				if (s.closed) return;
				console.warn(`[matrix] not sending our OpenID token to ${auth.serviceUrl}: the homeservers of its members do not advertise it`);
				fail(false, sendersKey(senders));
				return;
			}
			if (s.closed) return;
			const token = await getSfuToken(client, auth, tokenFor, 'subscriber');
			if (s.closed) return;
			const target = tokenTarget(token.url, token.jwt);
			s.target = target?.room ?? null;
			// 相乗りになっても失敗の回数は消さない (つながった接続が持つのではないので)
			if (s.target != null && (s.target === publisherTarget?.room || [...subscribers.values()].some(o => o !== s && o.lk != null && o.target === s.target))) {
				// 相乗り先の接続には、その人がもうつながっていることが多い (知らせは届き済み)。
				// 一覧を作り直さないと、「音声につないでいません」のまま残る
				reportParticipants();
				return;
			}
			const r = newLiveKitRoom(target?.identity ?? null);
			s.lk = r;
			// 相手の SFU から切れた。間を空けてつなぎ直す (自分の SFU とは違い、通話は続ける)
			r.on(LiveKitEvent.Disconnected, () => {
				if (!s.closed && !leaving) fail(false);
			});
			// setE2EEEnabled は呼ばない。自分の送るメディアの暗号化を決めるだけで、受け取った
			// メディアの復号は、encryption を渡した接続なら LiveKit がトラックごとに行う
			await r.connect(token.url, token.jwt);
			s.connectedAt = Date.now();
			reportParticipants();
		} catch (err) {
			// 途中で要らなくなった (相手が抜けた、退出した) ときは、失敗として数えない
			if (s.closed) return;
			console.warn('[matrix] could not connect to the SFU of another participant', err);
			// 自分の homeserver が get_token を持たないときだけ、つなぎ直さない。持っているなら
			// (自分の声もそれで送っている)、404 は相手の homeserver の側の理由で、一時的でありうる
			fail(auth.kind === 'csApi' && !csApiUsable && isTokenEndpointMissing(err));
		}
	};
	// 参加者の声を聞く SFU のトークンの取り方
	const authOf = (m: CallMembership): SfuAuth | null => {
		const t = pickTransport(m.transports);
		return t == null ? null : chooseAuth(t, serverOf(m.sender), csApiUsable);
	};
	// 参加者の声が届く接続。**その人の transport が指す接続の中だけで探す。** 別の SFU が
	// 同じ名前の参加者を出しても、その人の状態として読まない
	const roomOf = (m: CallMembership): LiveKitRoom | null => {
		const auth = authOf(m);
		if (auth == null) return null;
		const key = authKey(auth);
		if (key === ownKey) return lk;
		const s = subscribers.get(key);
		if (s == null) return null;
		if (s.lk != null) return s.lk;
		// 相乗り。行き着く先の接続を探す
		if (s.target == null) return null;
		if (s.target === publisherTarget?.room) return lk;
		for (const o of subscribers.values()) if (o.lk != null && o.target === s.target) return o.lk;
		return null;
	};
	// 出す映像。切っている (mute) ものと、まだ受け取っていないものは出さない。
	// **暗号化した通話では、暗号化していない映像を出さない** (音声と同じ)
	const videoOf = (p: Participant, source: Track.Source, remote: boolean): MediaStreamTrack | null => {
		const pub = p.getTrackPublication(source);
		if (pub?.track == null || pub.isMuted) return null;
		if (remote && !mayPlayRemoteTrack(encrypted, pub.isEncrypted)) return null;
		return pub.track.mediaStreamTrack;
	};
	const mediaOf = (m: CallMembership): MediaState | null => {
		const r = roomOf(m);
		if (r == null) return null;
		const p = findByIdentity([...m.backendIdentities, m.rtcBackendIdentity], r.remoteParticipants);
		if (p == null) return null;
		const mic = p.getTrackPublication(Track.Source.Microphone);
		return { speaking: p.isSpeaking, muted: mic == null || mic.isMuted, camera: videoOf(p, Track.Source.Camera, true), screen: videoOf(p, Track.Source.ScreenShare, true) };
	};
	participantsOf = (): CallParticipant[] => {
		const me = lk.localParticipant;
		const mic = me.getTrackPublication(Track.Source.Microphone);
		const selfMedia = { speaking: me.isSpeaking, muted: mic == null || mic.isMuted, camera: videoOf(me, Track.Source.Camera, false), screen: videoOf(me, Track.Source.ScreenShare, false) };
		return listParticipants(session.memberships, own, selfMedia, mediaOf);
	};

	// 参加者の一覧から、つなぐべき SFU を決め、増えた分はつなぎ、減った分は切る
	const reconcileSubscribers = (): void => {
		if (leaving) return;
		const wanted = new Map<string, { auth: SfuAuth; senders: Set<string> }>();
		for (const m of session.memberships) {
			if (m.userId === userId && m.deviceId === deviceId) continue;
			const sender = serverOf(m.sender);
			const auth = authOf(m);
			if (auth == null) continue;
			const key = authKey(auth);
			if (key === ownKey) continue;
			const w = wanted.get(key) ?? { auth, senders: new Set<string>() };
			w.senders.add(sender);
			wanted.set(key, w);
		}
		for (const key of [...subscribers.keys()]) if (!wanted.has(key)) closeSubscriber(key);
		for (const key of [...failures.keys()]) if (!wanted.has(key)) failures.delete(key);
		const now = Date.now();
		for (const [key, w] of wanted) {
			if (subscribers.has(key)) continue;
			const f = failures.get(key);
			if (f?.sendersRefused !== undefined && f.sendersRefused !== sendersKey(w.senders)) failures.delete(key);
			else if (f !== undefined && now < f.nextAt) continue;
			void openSubscriber(key, w.auth, w.senders);
		}
		scheduleRetry();
		reportParticipants();
	};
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
		reconcileSubscribers();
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
		const disconnectAll = (): void => {
			for (const key of [...subscribers.keys()]) closeSubscriber(key);
			void lk.disconnect().catch(() => {});
		};
		if (delayId === undefined || token == null) {
			disconnectAll();
			return;
		}
		const url = `${client.getHomeserverUrl().replace(/\/$/, '')}/_matrix/client/unstable/org.matrix.msc4140/delayed_events/${encodeURIComponent(delayId)}/send`;
		void window.fetch(url, { method: 'POST', keepalive: true, headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: '{}' }).catch(() => {});
		// 退出を送らせてから、SFU から抜ける (声を止める)
		disconnectAll();
	};
	const onRingSent = (n: { event_id: string }): void => {
		if (!leaving) callbacks.onRingSent?.(n.event_id);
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
		session.off(MatrixRTCSessionEvent.DidSendCallNotification, onRingSent);
		window.clearTimeout(retryTimer);
		retryTimer = undefined;
		const closing = [...subscribers.values()].map(s => {
			s.closed = true;
			return s.lk == null ? Promise.resolve() : closeRoom(s.lk).catch(() => {});
		});
		subscribers.clear();
		for (const track of [...audio.keys()]) dropAudio(track);
		for (const t of pendingVideo) t.stop();
		try {
			await closeRoom(lk);
		} finally {
			await Promise.all(closing);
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

	// 開いて、まだ出し終わっていないカメラと画面。**退出したら、待たずに止める。** LiveKit は
	// 切断の後に出そうとしたトラックを、つながるのを 15 秒待ってから止めるので、その間
	// カメラのランプや共有中の表示が残る
	const pendingVideo = new Set<LocalTrack>();
	// **つなぎ直している間は出さない。** LiveKit はその間、出しているトラックをいったん外して
	// 出し直すので、外れている合間に出すと、同じ種類のトラックが 2 本になる
	const assertConnected = (): void => {
		if (lk.state !== ConnectionState.Connected) throw new Error('通話のサーバーにつなぎ直しています。少し待ってからやり直してください');
	};
	// 開いたトラックを出す。開いている間 (許可や画面の選択を待つ間) に抜ける・
	// 取り消されたら出さず、作ったトラックは止める (出したことにはならない)
	const publishOpened = async (tracks: LocalTrack[]): Promise<void> => {
		for (const t of tracks) pendingVideo.add(t);
		try {
			if (leaving || joinAborted()) throw new LeftCallError();
			// つなぎ直しが始まったか、同じ種類を出していないか
			assertConnected();
			if (tracks.some(t => lk.localParticipant.getTrackPublication(t.source) != null)) throw new Error('すでに出しています');
			for (const t of tracks) await lk.localParticipant.publishTrack(t);
			if (leaving || joinAborted()) throw new LeftCallError();
		} catch (err) {
			for (const t of tracks) t.stop();
			throw err;
		} finally {
			for (const t of tracks) pendingVideo.delete(t);
		}
	};
	const publishVideo = async (create: () => Promise<LocalTrack[]>): Promise<void> => {
		// 開く前に、抜ける・取り消されていないか見る。取り消されていたら、カメラの
		// 許可も聞かないし、画面の選択も出さない
		if (leaving || joinAborted()) throw new LeftCallError();
		await publishOpened(await create());
	};
	// 選んだカメラ (#4507)。開くとき・開き直すときに頼む
	let cameraDevice = options.cameraDevice ?? null;
	const cameraTrack = (): LocalVideoTrack | undefined => lk.localParticipant.getTrackPublication(Track.Source.Camera)?.videoTrack;
	const reportCameraDevice = (): void => {
		if (leaving) return;
		callbacks.onCameraDevice?.(cameraTrack()?.mediaStreamTrack.getSettings().deviceId);
	};
	// カメラに頼む形。**開き直すときも解像度を頼む。** createLocalVideoTrack は 720p を足すが、
	// restartTrack は足さず、ブラウザの既定 (Chrome は 640x480) に落ちる
	const cameraOptions = (id: string | null) => ({ ...deviceConstraint(id), resolution: VideoPresets.h720.resolution });
	// 選んだカメラで開く。無ければ既定で開き直す (マイクと同じ)
	const openCamera = async (): Promise<LocalTrack[]> => {
		const opened: { track: LocalVideoTrack | null } = { track: null };
		await openWithFallback(cameraDevice, async id => {
			opened.track = await createLocalVideoTrack(cameraOptions(id));
		});
		return opened.track == null ? [] : [opened.track];
	};
	// カメラを入れる。通話の途中の切り替えと、入るときに最初から入れるのとで、同じ手順を使う
	const enableCamera = async (): Promise<void> => {
		assertConnected();
		// LiveKit が止めたまま残した出版があれば、先に取り下げる (onCameraMuted と同じ理由)
		const left = cameraTrack();
		if (left != null) await lk.localParticipant.unpublishTrack(left);
		await publishVideo(openCamera);
	};
	// **LiveKit が自分でカメラを止めた (mute) ら、取り下げて状態をそろえる。** 選んだカメラが
	// 抜かれると、LiveKit は同じカメラで開き直そうとして失敗し、mute で終える。こちらは
	// カメラを mute しない (止めるときは取り下げる) ので、mute のまま残ると「止まっている」と
	// 出しつつ出版が残り、使い直そうとしても「すでに出しています」で断られる
	const onCameraMuted = (): void => {
		const t = cameraTrack();
		if (leaving || t == null || !t.isMuted) return;
		void lk.localParticipant.unpublishTrack(t).catch(() => {}).finally(() => {
			reportParticipants();
			reportCameraDevice();
		});
	};
	// カメラを開き直したとき (抜かれた、スマートフォンで前面に戻った、選び直した) は、トラックが
	// 替わる。自分の枠が止まったトラックのまま残らないよう、一覧を作り直す
	const onVideoRestarted = (): void => {
		reportParticipants();
		reportCameraDevice();
	};
	lk.on(LiveKitEvent.LocalTrackPublished, pub => {
		// つなぎ直すと、同じトラックを出し直して、この知らせがまた来る。重ねて付けない
		if (pub.kind === Track.Kind.Video) pub.track?.off(TrackEvent.Restarted, onVideoRestarted).on(TrackEvent.Restarted, onVideoRestarted);
		if (pub.source === Track.Source.Camera) pub.track?.off(TrackEvent.Muted, onCameraMuted).on(TrackEvent.Muted, onCameraMuted);
	});

	let noiseMode: NoiseMode = 'browser';
	const micTrack = (): LocalAudioTrack | undefined => lk.localParticipant.getTrackPublication(Track.Source.Microphone)?.audioTrack;
	const reportMicDevice = (): void => {
		if (leaving) return;
		// **元のマイクのトラックを読む。** mediaStreamTrack は、RNNoise があると処理後の
		// (WebAudio の) トラックを返し、どのマイクかが分からない
		callbacks.onMicDevice?.(micTrack()?.getSourceTrackSettings().deviceId);
	};
	// 切り替えが重ならないよう、順に行う
	let noiseChange: Promise<unknown> = Promise.resolve();
	const setNoiseMode = (mode: NoiseMode): void => {
		noiseMode = mode;
		if (!leaving) callbacks.onNoiseMode?.(mode);
	};
	// RNNoise をかけるか外す。かけられなければ (AudioWorklet や WASM が使えない、読み込めない)、
	// ブラウザ標準のノイズ除去に戻す。`reopen` は、マイクを今の設定と逆の形で開いているか。
	// **通話を抜けたら、マイクを開き直さない。** 抜けた後に開き直すと、誰も止めないまま
	// マイクをつかみ続ける。マイクを開き直せなかったときは、RNNoise のせいにせず投げる
	const applyNoiseSuppression = async (on: boolean, reopen: boolean): Promise<NoiseMode> => {
		const track = micTrack();
		if (track == null) return 'browser';
		const stillHere = (): void => {
			if (leaving) throw new LeftCallError();
		};
		const reopenMic = async (rnnoise: boolean): Promise<void> => {
			stillHere();
			await openWithFallback(micDevice, id => track.restartTrack(micOptions(rnnoise, id)));
			if (leaving) {
				track.stop();
				throw new LeftCallError();
			}
		};
		// RNNoise を使えないブラウザでは、マイクは標準のノイズ除去で開いたままにする
		// (切って開き直しても、すぐ開き直すことになる)
		if (on && !rnnoiseSupported()) {
			on = false;
			reopen = false;
		}
		if (on) {
			if (reopen) await reopenMic(true);
			try {
				if (!rnnoiseSupported()) throw new Error('AudioWorklet か WebAssembly が使えません');
				const { RnnoiseProcessor } = await import('./noiseSuppression.js');
				stillHere();
				if (track.getProcessor()?.name !== 'rnnoise') await track.setProcessor(new RnnoiseProcessor(onRnnoiseFailed));
				stillHere();
				return 'rnnoise';
			} catch (err) {
				if (leaving) throw new LeftCallError();
				console.warn('[matrix] RNNoise is not available; using the browser noise suppression', err);
				reopen = true;
			}
		}
		stillHere();
		if (track.getProcessor() != null) {
			// 開き直すなら、外すときの失敗 (止まったトラックへの制約の適用など) は構わない。
			// ここで止まると、開き直さないまま無音が残る
			const stopping = track.stopProcessor();
			await (reopen ? stopping.catch((err: unknown) => console.warn('[matrix] could not detach RNNoise', err)) : stopping);
		}
		if (reopen) await reopenMic(false);
		return 'browser';
	};
	const changeNoiseSuppression = (on: boolean): Promise<NoiseMode> => {
		const next = noiseChange.then(async () => {
			if (leaving || (on ? 'rnnoise' : 'browser') === noiseMode) return noiseMode;
			try {
				setNoiseMode(await applyNoiseSuppression(on, true));
			} catch (err) {
				if (err instanceof LeftCallError) return noiseMode;
				// マイクを開き直せなかった。今の実際の状態を出し、理由を伝える
				setNoiseMode(micTrack()?.getProcessor()?.name === 'rnnoise' ? 'rnnoise' : 'browser');
				throw new Error(`マイクを開き直せませんでした: ${err instanceof Error ? err.message : String(err)}`);
			}
			return noiseMode;
		});
		noiseChange = next.catch(() => {});
		return next;
	};

	// 通話の途中で RNNoise の処理が投げた (worklet の processorerror、マイクの開き直しのときの
	// 失敗)。無音を送り続けないよう、ブラウザ標準のノイズ除去に戻す。noiseMode ではなく、
	// 実際に RNNoise が付いているかで決める (参加の適用の途中でも戻す)
	function onRnnoiseFailed(): void {
		console.warn('[matrix] RNNoise stopped working; using the browser noise suppression');
		const next = noiseChange.then(async () => {
			if (leaving || micTrack()?.getProcessor()?.name !== 'rnnoise') return;
			try {
				setNoiseMode(await applyNoiseSuppression(false, true));
			} catch (err) {
				if (err instanceof LeftCallError) return;
				setNoiseMode('browser');
				console.warn('[matrix] could not reopen the microphone', err);
			}
		});
		noiseChange = next.catch(() => {});
	}

	// つなぐ途中でページを離れても、SFU から抜ける
	window.addEventListener('pagehide', onPageHide);
	try {
		// 鍵が届くまでは送らない (LiveKit は鍵の無いフレームを捨てる)
		if (keyProvider != null) await lk.setE2EEEnabled(true);
		await lk.connect(publisherToken.url, publisherToken.jwt);
		// RNNoise を使えないブラウザでは、最初からブラウザ標準のノイズ除去で開く (開き直さない)
		const wantRnnoise = options.noiseSuppression && rnnoiseSupported();
		// **無くなったマイクは、開く前に外す。** 頼んだマイクが開けなければ参加自体が
		// 終わるので、一覧と突き合わせて、無いものは先に外す。開き直しは restartTrack で行う
		const present = await presentDevices('audioinput');
		let firstDevice = openableDevice(micDevice, present.options, present.labeled);
		// 名前が読めない (許可が「毎回確認」など) と、一覧からは無くなったか分からない。開けるか先に試す
		if (firstDevice != null && !present.labeled) firstDevice = await probeDevice(firstDevice);
		// 入るときのカメラは、**マイクより先に開く**。カメラの許可を待つ間、マイクが
		// 先に出ていると、参加の印がまだ無いのに声だけが先にいる人へ届く (受ける側は、
		// 一覧にいない人の音声も鳴らす)。待つ間にログアウトしても、取り消しを確かめる
		// のは許可に答えた後なので、その間マイクが出たままになる。先に開いておけば、
		// 待つ間は何も出ていない。出すのはマイクの後 (下)。**開けなくても参加は
		// 続ける。** 理由は、通話の途中で入れるときと同じ理由を伝える
		let joinCamera: LocalTrack[] | null = null;
		if (options.joinCameraOn === true) {
			try {
				// 開く前に、抜ける・取り消されていないか見る (publishVideo と同じ)
				if (leaving || joinAborted()) throw new LeftCallError();
				joinCamera = await openCamera();
				// 開いている間に取り消されていたら、出さずに止める
				if (leaving || joinAborted()) throw new LeftCallError();
				// まだ出していないカメラは pendingVideo に入れておく。参加が途中で
				// 終わったら、releaseMedia が止める
				for (const t of joinCamera) pendingVideo.add(t);
			} catch (err) {
				if (joinCamera != null) for (const t of joinCamera) t.stop();
				joinCamera = null;
				if (!(err instanceof LeftCallError)) callbacks.onVideoError?.(`カメラを使えませんでした: ${err instanceof Error ? err.message : String(err)}`);
			}
		}
		// **マイクは、トラックを作ってから出す。切って入るときは、出す前に切る。**
		// 出してから切ると、ノイズ除去の適用 (RNNoise の読み込み) を待つ間、切っていない
		// トラックが SFU に出る。先にいる人の接続は既定でトラックを自動で購読するので、
		// その間の声が届いてしまう。切った状態で出すと、SFU へも最初から切ったものとして
		// 伝わる。切ったまま開き直しても (ノイズ除去の付け直しやマイクの切り替え)、
		// LiveKit は新しい下のトラックを切ったままにするので、この順序は崩れない。
		// **作り方は createTracks を使う。** 単体の createLocalAudioTrack では、マイクが
		// 開いた知らせ (AudioStreamAcquired) が出ない。LiveKit はその知らせを受けて
		// startAudio() を呼ぶので、出ないと Safari では先にいる人の声が鳴らないことが
		// ある (setMicrophoneEnabled は中で createTracks を使うので鳴っていた)
		if (joinAborted()) throw new LeftCallError();
		const created = await lk.localParticipant.createTracks({ audio: micOptions(wantRnnoise, firstDevice) });
		const mic = created.find((t): t is LocalAudioTrack => isAudioTrack(t) && isLocalTrack(t));
		if (mic == null) {
			for (const t of created) t.stop();
			throw new Error('マイクを開けませんでした');
		}
		try {
			if (options.joinMicOn === false) await mic.mute();
			if (joinAborted()) throw new LeftCallError();
			await lk.localParticipant.publishTrack(mic);
		} catch (err) {
			// 出せなかったトラックは止める (誰も止めないままマイクをつかみ続けない)
			mic.stop();
			throw err;
		}
		// 実際に開いたマイクを知らせる。抜かれたマイクを LiveKit が開き直したときも
		mic.on(TrackEvent.Restarted, reportMicDevice);
		reportMicDevice();
		// 参加のときの適用も、切り替えと同じ鎖に乗せる。乗せないと、適用の途中で RNNoise が
		// 壊れたときの戻しが、適用より先に走って何もしない
		const first = applyNoiseSuppression(wantRnnoise, false);
		noiseChange = first.catch(() => {});
		setNoiseMode(await first);
		// 開いておいたカメラを出す。参加の印 (この後の session.join) を出す前なので、
		// ほかの人には最初からカメラつきで見える。マイクを切って入る設定は、トラックを
		// 出す前に効かせてある (上のマイクを開く所)
		if (joinCamera != null) {
			try {
				await publishOpened(joinCamera);
			} catch (err) {
				if (!(err instanceof LeftCallError)) callbacks.onVideoError?.(`カメラを使えませんでした: ${err instanceof Error ? err.message : String(err)}`);
			} finally {
				reportParticipants();
				reportCameraDevice();
			}
		}
	} catch (err) {
		// 自分で切るので、切断の知らせは出さない。出すと、本当の理由 (マイクを拒否された
		// など) が「接続が切れました」に差し替わる
		leaving = true;
		await releaseMedia().catch(() => {});
		throw err;
	}
	// メディアを開く間に参加を取り消されていたら、参加の印は出さない。出したもの
	// (カメラなど) は畳んでから返す (呼ぶ側は、取り消した参加として扱う)
	if (joinAborted()) {
		leaving = true;
		await releaseMedia().catch(() => {});
		throw new LeftCallError();
	}
	session.on(MatrixRTCSessionEvent.MembershipManagerError, onMembershipError);
	session.on(MembershipManagerEvent.ProbablyLeft, onProbablyLeft);
	session.on(MatrixRTCSessionEvent.MembershipsChanged, onMemberships);
	session.on(MembershipManagerEvent.DelayIdChanged, onDelayId);
	session.on(MembershipManagerEvent.StatusChanged, onStatus);
	if (keyProvider != null) session.on(MatrixRTCSessionEvent.EncryptionKeyChanged, onKey);
	session.on(MatrixRTCSessionEvent.DidSendCallNotification, onRingSent);
	// 旧形式の transport には livekit_alias も載せる。Ruma を使うクライアントの一部が
	// まだ求める (Element Call と同じ)
	// **実際に使った取り方の形を載せる。** homeserver が get_token に対応せず JWT service へ
	// 切り替えたのに url を載せると、ほかの人は get_token で聞こうとして、聞けない
	const usable = ownAuth.kind === 'openID' ? { type: transport.type, livekit_service_url: ownAuth.serviceUrl } : transport;
	const published = usable.livekit_service_url != null ? { livekit_alias: room.roomId, ...usable } : usable;
	// DM で始めるときは、相手を呼び出す (#4492)。グループのルームでは呼ばない (通話を始める
	// たびに全員を鳴らさない)。SDK は「最初の参加者だったとき」だけ送る (後から入った人は
	// 呼ばない)。宛先はルーム全体 (m.mentions の room)。Element Call と同じ形にして、相手の
	// クライアントが読めるようにする
	// 応答して入るときは呼ばない。応答の途中で相手が切ると、最初の参加者になって呼び返してしまう
	const ring = options.noRing !== true && directRoomIds(client.getAccountData(EventType.Direct)?.getContent()).has(room.roomId);
	session.join(own, [published], { callIntent: 'm.audio', manageMediaKeys: encrypted, ...(ring ? { notificationType: 'ring' as const } : {}), ...DELAYED_LEAVE });
	reconcileSubscribers();
	// ここからは参加の途中ではない。通話中の操作で取り消しの知らせを読まないようにする
	joining = false;

	return {
		encrypted,
		setNoiseSuppression: changeNoiseSuppression,
		// ノイズ除去の切り替えと同じ鎖に乗せる (どちらもマイクを開き直す)。開いている
		// 形 (RNNoise のときはブラウザ標準のノイズ除去を切る) は変えず、RNNoise の処理は
		// LiveKit が新しいトラックへ付け直す
		setMicrophoneDevice(deviceId: string | null) {
			const next = noiseChange.then(async () => {
				if (leaving) return;
				const track = micTrack();
				if (track == null) return;
				const previous = micDevice;
				micDevice = deviceId;
				try {
					await openWithFallback(deviceId, id => track.restartTrack(micOptions(noiseMode === 'rnnoise', id)));
				} catch (err) {
					// LiveKit は開き直す前に今のマイクを止めるので、失敗すると無音が残る。前のマイクで開き直す
					micDevice = previous;
					if (!leaving) await openWithFallback(previous, id => track.restartTrack(micOptions(noiseMode === 'rnnoise', id))).catch(() => {});
					throw new Error(`マイクを切り替えられませんでした: ${err instanceof Error ? err.message : String(err)}`);
				} finally {
					if (leaving) track.stop();
				}
				reportMicDevice();
			});
			noiseChange = next.catch(() => {});
			return next;
		},
		async setSpeakerDevice(deviceId: string | null) {
			speakerDevice = deviceId;
			for (const { el } of audio.values()) applySink(el);
		},
		// LiveKit は開き直すたびに、元のマイクのトラックだけを入れた mediaStream を作る
		microphoneTrack() {
			return micTrack()?.mediaStream?.getAudioTracks()[0] ?? null;
		},
		// **トラックは出したまま、止めるだけにする。** 外すと、戻すときにマイクを開き直す
		// (ノイズ除去の設定もかけ直しになる)。LiveKit はマイクの音を止めて、SFU に切ったことを伝える
		async setMicrophoneMuted(muted: boolean) {
			if (leaving) return;
			const mic = lk.localParticipant.getTrackPublication(Track.Source.Microphone);
			if (mic == null) throw new Error('マイクを出していません');
			try {
				await (muted ? mic.mute() : mic.unmute());
			} catch (err) {
				// ミュート中にマイクが抜かれると、LiveKit は戻すときに抜けたマイクを exact で
				// 開こうとして失敗する。既定のマイクで開き直してから戻す
				const track = micTrack();
				if (muted || track == null || !isDeviceMissingError(err)) throw err;
				await track.restartTrack(micOptions(noiseMode === 'rnnoise', null));
				if (leaving) {
					track.stop();
					return;
				}
				await mic.unmute();
				reportMicDevice();
			}
			reportParticipants();
		},
		// カメラは選んだもの (無ければ既定) を開く。開けなかった (拒否された、無い) ときは理由を
		// 伝える。**止めるときは取り下げる** (unpublish。LiveKit がカメラも止める)。出したまま切る
		// (mute) と、戻すときに LiveKit が前のカメラで開き直し、その間に選び直したカメラを使えない
		async setCameraEnabled(on: boolean) {
			if (leaving) return;
			try {
				if (on) {
					await enableCamera();
				} else {
					const track = cameraTrack();
					if (track != null) await lk.localParticipant.unpublishTrack(track);
				}
			} catch (err) {
				if (err instanceof LeftCallError) return;
				throw new Error(`${on ? 'カメラを使えませんでした' : 'カメラを止められませんでした'}: ${err instanceof Error ? err.message : String(err)}`);
			} finally {
				reportParticipants();
				reportCameraDevice();
			}
		},
		// カメラを使っていれば、選んだカメラで開き直す。開けなければ前のカメラに戻す (マイクと同じ)
		async setCameraDevice(deviceId: string | null) {
			const previous = cameraDevice;
			cameraDevice = deviceId;
			const track = cameraTrack();
			if (leaving || track == null) return;
			// 待っている間に抜けた、カメラを止めた (取り下げて止めた) か。**止めたトラックは開き直さない。**
			// LiveKit の restart は止めた印を外して開くので、開くと誰も止めないカメラが残る。
			// 出版の一覧では見ない: 完全につなぎ直すとき、LiveKit は止めずに取り下げて出し直すので、
			// その間に止めると、出し直したカメラが止まったまま送られる
			const gone = (): boolean => leaving || track.isStopped;
			const restart = (id: string | null): Promise<void> => {
				if (gone()) return Promise.reject(new LeftCallError());
				return track.restartTrack(cameraOptions(id));
			};
			try {
				await openWithFallback(deviceId, restart);
			} catch (err) {
				if (err instanceof LeftCallError || gone()) return;
				cameraDevice = previous;
				await openWithFallback(previous, restart).catch(() => {});
				throw new Error(`カメラを切り替えられませんでした: ${err instanceof Error ? err.message : String(err)}`);
			} finally {
				// 取り下げて止めたものは、LiveKit の restart が終わりに止める
				if (leaving) track.stop();
			}
			reportCameraDevice();
		},
		// 画面の音は送らない (マイクと二重になり、相手に自分の声が返ることがある)。
		// ブラウザの「共有を停止」で止めたときは、LiveKit が外して知らせる
		async setScreenShareEnabled(on: boolean) {
			if (leaving) return;
			try {
				if (on) {
					assertConnected();
					await publishVideo(() => createLocalScreenTracks({ audio: false }));
				} else {
					await lk.localParticipant.setScreenShareEnabled(false);
				}
			} catch (err) {
				if (err instanceof LeftCallError) return;
				// 選ぶ画面で取り消した。失敗ではないので、何も出さない。OS が画面の収録を許して
				// いない (macOS の「画面収録」など、Chrome は message に system を含める) ときは伝える
				if (on && err instanceof Error && err.name === 'NotAllowedError' && !/system/i.test(err.message)) return;
				throw new Error(`${on ? '画面を共有できませんでした' : '画面の共有を止められませんでした'}: ${err instanceof Error ? err.message : String(err)}`);
			} finally {
				reportParticipants();
			}
		},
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
