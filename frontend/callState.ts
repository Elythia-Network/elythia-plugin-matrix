/*
 * SPDX-FileCopyrightText: Elythia-Network
 * SPDX-License-Identifier: AGPL-3.0-only
 */

// 通話の状態 (Elythia-Network/elythia#4494)。通話は Matrix の画面を離れても続くので、
// 状態を画面の部品ではなく、このモジュールに置く。どの画面にも出る帯 (CallBanner) が
// 読むので、起動のときに全員が読み込む。**SDK と livekit-client を import しない**
// (型だけにする。通話の部品は、参加するときに call.ts を動的に読み込む)。

import { markRaw, reactive } from 'vue';
import type { MatrixClient, Room } from 'matrix-js-sdk';
import type { ActiveCall, NoiseMode } from './call.js';
import type { CallParticipant } from './participants.js';
import { fellBack, loadDevice, saveDevice } from './devices.js';
import { loadJoinCameraOn, loadJoinMicOn, loadNoiseSuppression, loadRingtone, saveJoinCameraOn, saveJoinMicOn, saveNoiseSuppression, saveRingtone } from './session.js';
import type { CallTransport } from './rtc.js';

export const callState = reactive({
	/** The call this tab is in, or null. */
	call: null as ActiveCall | null,
	roomId: null as string | null,
	roomName: '',
	busy: false,
	/** Why the last call could not start or ended by itself. */
	error: '',
	remoteAudio: 0,
	ownKeyIndex: null as number | null,
	probablyLeft: false,
	delayedLeave: null as boolean | null,
	/** Whether the Matrix page is open in this tab. */
	pageOpen: false,
	/** How many call screens are open in this tab (#4500). The banner is not shown on them. */
	callScreens: 0,
	/** Whether the user wants RNNoise on the microphone (kept per device, #4496). */
	noiseSuppression: loadNoiseSuppression(),
	/** What cleans up the microphone in the current call, or null. */
	noiseMode: null as NoiseMode | null,
	/** Whether noise suppression is being switched in the current call. */
	noiseSwitching: false,
	/** Who is in the current call (#4500). */
	participants: [] as CallParticipant[],
	/** Whether our microphone is muted in the current call. */
	micMuted: false,
	/** Whether the microphone is being muted or unmuted. */
	micSwitching: false,
	/** The microphone chosen on this device, or null for the default (#4501). */
	micDevice: loadDevice('audioinput'),
	/** The output chosen on this device, or null for the default. */
	speakerDevice: loadDevice('audiooutput'),
	/** The microphone that actually opened in the current call. */
	micOpened: null as string | null,
	/** Whether the current call opened another microphone than the chosen one. */
	micFellBack: false,
	/** Whether the chosen output could not be used in the current call. */
	speakerFailed: false,
	/** Whether the microphone is being switched in the current call. */
	micDeviceSwitching: false,
	/** Whether the camera is being turned on or off (#4492). */
	cameraSwitching: false,
	/** Whether screen sharing is being started or stopped. */
	screenSwitching: false,
	/** The notification we rang the others with in the current call, to match their declines. */
	ringEventId: null as string | null,
	/** The camera chosen on this device, or null for the default (#4507). */
	cameraDevice: loadDevice('videoinput'),
	/** The camera that actually opened in the current call, or null while it is off. */
	cameraOpened: null as string | null,
	/** Whether the current call opened another camera than the chosen one. */
	cameraFellBack: false,
	/** Whether the camera is being switched in the current call. */
	cameraDeviceSwitching: false,
	/** Whether to ring when a call notification arrives (kept per device, #4507). */
	ringtone: loadRingtone(),
	/** Whether to join calls with the microphone on (kept per device). */
	joinMicOn: loadJoinMicOn(),
	/** Whether to join calls with the camera already on (kept per device). */
	joinCameraOn: loadJoinCameraOn(),
});

// 参加の途中で抜けるよう頼まれた (ログアウトなど)。参加が済んだら、すぐに抜ける。
// joinCall にも取り消しの知らせとして渡し、取り消された参加ではメディアを出さないようにする
let cancelJoin = false;
// 参加の途中の処理。参加の途中で抜けるときは、抜け終わるまで待つ
let joining: Promise<void> | null = null;

// 通話が終わったときに呼ぶ処理 (画面を閉じていれば、同期を止める)
const endedHandlers = new Set<() => void>();

/** Registers a callback run whenever the call ends, by leave() or by itself. */
export function onCallEnded(fn: () => void): () => void {
	endedHandlers.add(fn);
	return () => endedHandlers.delete(fn);
}

function message(err: unknown): string {
	return err instanceof Error ? err.message : String(err);
}

// 相手の声の再生先。**画面の部品の中に置かない。** 部品が消えると (ルームや画面を
// 移ると)、要素ごと外れて声が止まる。タブに1つだけ作り、見えない所に置く
let host: HTMLElement | null = null;

function audioHost(): HTMLElement {
	if (host == null || !host.isConnected) {
		host = window.document.createElement('div');
		host.dataset.testid = 'matrix-call-audio';
		host.style.display = 'none';
		window.document.body.appendChild(host);
	}
	return host;
}

function reset(): void {
	callState.call = null;
	callState.roomId = null;
	callState.roomName = '';
	callState.remoteAudio = 0;
	callState.ownKeyIndex = null;
	callState.probablyLeft = false;
	callState.delayedLeave = null;
	callState.noiseMode = null;
	callState.participants = [];
	callState.micMuted = false;
	callState.micSwitching = false;
	callState.micOpened = null;
	callState.micFellBack = false;
	callState.speakerFailed = false;
	callState.micDeviceSwitching = false;
	callState.cameraSwitching = false;
	callState.screenSwitching = false;
	callState.ringEventId = null;
	callState.cameraOpened = null;
	callState.cameraFellBack = false;
	callState.cameraDeviceSwitching = false;
}

function ended(): void {
	for (const fn of endedHandlers) {
		try {
			fn();
		} catch (err) {
			console.error('[matrix] call-ended handler failed', err);
		}
	}
}

/** Joins the call of `room`. Only one call per tab; a second join is refused. */
export function startCall(client: MatrixClient, room: Room, transport: CallTransport, opts: { noRing?: boolean } = {}): Promise<void> {
	if (callState.call != null || callState.busy) return Promise.resolve();
	joining = join(client, room, transport, opts.noRing === true).finally(() => {
		joining = null;
	});
	return joining;
}

async function join(client: MatrixClient, room: Room, transport: CallTransport, noRing: boolean): Promise<void> {
	callState.busy = true;
	callState.error = '';
	cancelJoin = false;
	// 終わったことを知らせるのは busy を下ろした後 (知らせを受けて同期を止めるかを、busy で決める)
	let failed = false;
	try {
		// livekit-client はここで初めて読み込む
		const { joinCall } = await import('./call.js');
		const call = await joinCall(client, room, transport, audioHost(), {
			onRemoteAudio: n => {
				callState.remoteAudio = n;
			},
			onOwnKeyIndex: i => {
				callState.ownKeyIndex = i;
			},
			onProbablyLeft: v => {
				callState.probablyLeft = v;
			},
			onDelayedLeave: v => {
				callState.delayedLeave = v;
			},
			onNoiseMode: mode => {
				callState.noiseMode = mode;
			},
			onMicDevice: id => {
				callState.micOpened = id ?? null;
				callState.micFellBack = fellBack(callState.micDevice, id);
			},
			onSpeakerFailed: id => {
				if (callState.speakerDevice === id) callState.speakerFailed = true;
			},
			onParticipants: list => {
				// **映像のトラックは reactive にしない。** proxy のままでは MediaStream に入れられない
				callState.participants = list.map(p => ({ ...p, camera: p.camera == null ? null : markRaw(p.camera), screen: p.screen == null ? null : markRaw(p.screen) }));
				// **ボタンの表示は、LiveKit の実際の状態に合わせる。** SFU からの遠隔のミュートや、
				// マイクが抜けたときの LiveKit のミュートでも変わるため
				callState.micMuted = list.find(p => p.self)?.muted ?? false;
			},
			onRingSent: eventId => {
				callState.ringEventId = eventId;
			},
			onCameraDevice: id => {
				callState.cameraOpened = id ?? null;
				callState.cameraFellBack = fellBack(callState.cameraDevice, id);
			},
			onVideoError: msg => {
				// 入るときにカメラを入れられなかった。通話は続いているので、途中で入れる
				// ときと同じく理由だけを出す (やり直して成功したら消える)
				showVideoError(msg);
			},
			onDisconnected: reason => {
				void leaveCall().then(() => {
					callState.error = reason;
				});
			},
		}, { noiseSuppression: callState.noiseSuppression, micDevice: callState.micDevice, speakerDevice: callState.speakerDevice, noRing, cameraDevice: callState.cameraDevice, joinMicOn: callState.joinMicOn, joinCameraOn: callState.joinCameraOn, cancelled: () => cancelJoin });
		if (cancelJoin) {
			callState.noiseMode = null;
			callState.participants = [];
			await call.leave().catch(() => {});
			failed = true;
			return;
		}
		callState.call = markRaw(call);
		callState.roomId = room.roomId;
		callState.roomName = room.name;
	} catch (err) {
		// 取り消した (ログアウトなど) ときは、参加の失敗として出さない
		if (!cancelJoin) callState.error = `通話に参加できませんでした: ${message(err)}`;
		failed = true;
	} finally {
		callState.busy = false;
		if (failed) ended();
	}
}

/** Leaves the current call, if any. */
export async function leaveCall(): Promise<void> {
	const call = callState.call;
	if (call == null) {
		if (joining != null) {
			cancelJoin = true;
			await joining;
		}
		return;
	}
	reset();
	callState.busy = true;
	try {
		await call.leave();
	} catch (err) {
		callState.error = `退出できませんでした: ${message(err)}`;
	} finally {
		callState.busy = false;
		ended();
	}
}

/**
 * Turns RNNoise on or off for this device, and in the current call if any.
 * RNNoise を使えないブラウザでは、通話の中ではブラウザ標準のノイズ除去に戻る。
 */
export async function setNoiseSuppression(on: boolean): Promise<void> {
	callState.noiseSuppression = on;
	saveNoiseSuppression(on);
	const call = callState.call;
	if (call == null) return;
	callState.noiseSwitching = true;
	try {
		await call.setNoiseSuppression(on);
	} catch (err) {
		callState.error = `ノイズ除去を切り替えられませんでした: ${message(err)}`;
	} finally {
		callState.noiseSwitching = false;
	}
}

/** Mutes or unmutes our microphone in the current call. */
export async function setMicrophoneMuted(muted: boolean): Promise<void> {
	const call = callState.call;
	if (call == null || callState.micSwitching) return;
	callState.micSwitching = true;
	try {
		await call.setMicrophoneMuted(muted);
		// 待っている間に抜けて、別の通話に入り直していれば、その通話の表示を変えない
		if (callState.call === call) callState.micMuted = muted;
	} catch (err) {
		if (callState.call === call) callState.error = `${muted ? 'マイクを切れませんでした' : 'マイクを戻せませんでした'}: ${message(err)}`;
	} finally {
		if (callState.call === call) callState.micSwitching = false;
	}
}

/** Describes what cleans up the microphone, for the call panel and the call screen. */
export function noiseLabel(): string {
	if (callState.noiseSwitching) return 'ノイズ除去: 切り替えています';
	if (callState.noiseMode === 'rnnoise') return 'ノイズ除去: RNNoise';
	if (callState.noiseSuppression && callState.noiseMode === 'browser') return 'ノイズ除去: RNNoiseを使えなかったため、ブラウザ標準のものを使っています';
	return 'ノイズ除去: ブラウザ標準';
}

/** Chooses the microphone for this device, and switches to it in the current call if any (#4501). */
export async function setMicDevice(id: string | null): Promise<void> {
	const previous = callState.micDevice;
	callState.micDevice = id;
	saveDevice('audioinput', id);
	const call = callState.call;
	if (call == null) return;
	callState.micDeviceSwitching = true;
	try {
		await call.setMicrophoneDevice(id);
	} catch (err) {
		// 前のマイクに戻っている (call.ts)。選んだものも戻し、次の参加で失敗したものを使わない
		if (callState.micDevice === id) {
			callState.micDevice = previous;
			saveDevice('audioinput', previous);
			// 前のマイクで開き直した知らせは、戻す前の選択と比べている。戻した選択で比べ直す
			if (callState.call === call) callState.micFellBack = fellBack(previous, callState.micOpened ?? undefined);
		}
		if (callState.call === call) callState.error = message(err);
	} finally {
		if (callState.call === call) callState.micDeviceSwitching = false;
	}
}

/** Chooses the output for this device, and plays the current call through it if any. */
export async function setSpeakerDevice(id: string | null): Promise<void> {
	callState.speakerDevice = id;
	callState.speakerFailed = false;
	saveDevice('audiooutput', id);
	await callState.call?.setSpeakerDevice(id);
}

/** Whether our camera is on in the current call (#4492). */
export function cameraOn(): boolean {
	return callState.participants.find(p => p.self)?.camera != null;
}

/** Whether we share our screen in the current call. */
export function screenSharing(): boolean {
	return callState.participants.find(p => p.self)?.screen != null;
}

// カメラと画面の共有の失敗で出したメッセージ。やり直して成功したら消す (「つなぎ直して
// います。少し待ってからやり直してください」が成功の後も残らないように)
let videoError = '';

function showVideoError(err: unknown): void {
	videoError = message(err);
	callState.error = videoError;
}

function clearVideoError(): void {
	if (videoError !== '' && callState.error === videoError) callState.error = '';
	videoError = '';
}

/** Turns our camera on or off in the current call. */
export async function setCameraEnabled(on: boolean): Promise<void> {
	const call = callState.call;
	if (call == null || callState.cameraSwitching) return;
	callState.cameraSwitching = true;
	try {
		await call.setCameraEnabled(on);
		if (callState.call === call) clearVideoError();
	} catch (err) {
		if (callState.call === call) showVideoError(err);
	} finally {
		if (callState.call === call) callState.cameraSwitching = false;
	}
}

/** Starts or stops sharing our screen in the current call. */
export async function setScreenShareEnabled(on: boolean): Promise<void> {
	const call = callState.call;
	if (call == null || callState.screenSwitching) return;
	callState.screenSwitching = true;
	try {
		await call.setScreenShareEnabled(on);
		if (callState.call === call) clearVideoError();
	} catch (err) {
		if (callState.call === call) showVideoError(err);
	} finally {
		if (callState.call === call) callState.screenSwitching = false;
	}
}

/** Chooses the camera for this device, and switches to it in the current call if the camera is on (#4507). */
export async function setCameraDevice(id: string | null): Promise<void> {
	const previous = callState.cameraDevice;
	callState.cameraDevice = id;
	saveDevice('videoinput', id);
	const call = callState.call;
	if (call == null) return;
	callState.cameraDeviceSwitching = true;
	try {
		await call.setCameraDevice(id);
	} catch (err) {
		// 前のカメラに戻っている (call.ts)。選んだものも戻し、次に開くときに失敗したものを使わない
		if (callState.cameraDevice === id) {
			callState.cameraDevice = previous;
			saveDevice('videoinput', previous);
			if (callState.call === call) callState.cameraFellBack = fellBack(previous, callState.cameraOpened ?? undefined);
		}
		if (callState.call === call) callState.error = message(err);
	} finally {
		if (callState.call === call) callState.cameraDeviceSwitching = false;
	}
}

/** Turns the ringtone on or off for this device (#4507). */
export function setRingtone(on: boolean): void {
	callState.ringtone = on;
	saveRingtone(on);
}

/**
 * Whether to join calls with the microphone on, from the next call on.
 * **今の通話には触らない** (途中で切り替えるのは setMicrophoneMuted)。
 */
export function setJoinMicOn(on: boolean): void {
	callState.joinMicOn = on;
	saveJoinMicOn(on);
}

/**
 * Whether to join calls with the camera already on, from the next call on.
 * **今の通話には触らない** (途中で切り替えるのは setCameraEnabled)。
 */
export function setJoinCameraOn(on: boolean): void {
	callState.joinCameraOn = on;
	saveJoinCameraOn(on);
}
