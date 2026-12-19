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
import { loadNoiseSuppression, saveNoiseSuppression } from './session.js';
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
	/** Whether the user wants RNNoise on the microphone (kept per device, #4496). */
	noiseSuppression: loadNoiseSuppression(),
	/** What cleans up the microphone in the current call, or null. */
	noiseMode: null as NoiseMode | null,
	/** Whether noise suppression is being switched in the current call. */
	noiseSwitching: false,
});

// 参加の途中で抜けるよう頼まれた (ログアウトなど)。参加が済んだら、すぐに抜ける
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
export function startCall(client: MatrixClient, room: Room, transport: CallTransport): Promise<void> {
	if (callState.call != null || callState.busy) return Promise.resolve();
	joining = join(client, room, transport).finally(() => {
		joining = null;
	});
	return joining;
}

async function join(client: MatrixClient, room: Room, transport: CallTransport): Promise<void> {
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
			onDisconnected: reason => {
				void leaveCall().then(() => {
					callState.error = reason;
				});
			},
		}, { noiseSuppression: callState.noiseSuppression });
		if (cancelJoin) {
			callState.noiseMode = null;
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
