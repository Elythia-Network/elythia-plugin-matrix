/*
 * SPDX-FileCopyrightText: Elythia-Network
 * SPDX-License-Identifier: AGPL-3.0-only
 */

// Matrix の client を、画面ではなくこのモジュールで持つ (Elythia-Network/elythia#4494)。
// **同期は、Matrix の画面を開いている間か、通話している間だけ行う。** 通話中に画面を
// 離れても、参加の印の延長と鍵の受け渡しのために同期を続ける。通話が終わって画面も
// 閉じていれば、同期を止めてタブの排他を手放す。
//
// 画面の部品は、本体が KeepAlive で取っておいたり捨てたりするので、client の起動・
// 停止・失効の処理は部品ではなくここで行う。部品は結果を受け取って表示するだけにする。

import { HttpApiEvent } from 'matrix-js-sdk';
import type { MatrixClient } from 'matrix-js-sdk';
import { callState, leaveCall, onCallEnded } from './callState.js';
import { acquireTabLock, logoutMatrixClient, startMatrixClient } from './client.js';
import { watchRings } from './incoming.js';
import { clearSession, loadSession } from './session.js';
import { deleteLocalStores } from './stores.js';
import type { MatrixSession } from './session.js';

let client: MatrixClient | null = null;
let release: (() => void) | null = null;
// 届いた呼び出しの見張りを止める (#4492)
let unwatchRings: (() => void) | null = null;
// 起動の途中。2 つ目の起動は、これを待つ (並べて起動すると、タブの排他に自分で当たる)
let starting: Promise<MatrixClient | 'locked'> | null = null;
// starting を始めたときの世代。世代が進んだ後の起動は、古い起動に合流しない
let startingEpoch = 0;
// ログアウトの通信の途中の client。その間に届く失効の知らせは、ログアウトが自分で片付ける
let loggingOut: MatrixClient | null = null;
// 開いている Matrix の画面の数 (メインとウィンドウの両方で開ける)
let openPages = 0;
// セッションの世代。ログアウトとセッションの破棄で進める。起動の途中に進んだら、
// その起動で作った client は捨てる (消したセッションで同期を続けない)
let epoch = 0;
const loggedOutHandlers = new Set<() => void>();
// ログアウトで、通話から抜けるのを待つ上限
const LEAVE_WAIT_MS = 6000;

/** The running client, if any. */
export function runningClient(): MatrixClient | null {
	return client;
}

/** Stops the client and releases the tab lock. */
export function stopClient(): void {
	unwatchRings?.();
	unwatchRings = null;
	client?.stopClient();
	client = null;
	release?.();
	release = null;
}

function stopIfUnused(): void {
	if (openPages === 0 && callState.call == null && !callState.busy) stopClient();
}

/**
 * Starts the client for `session`, or returns the running one. Resolves with
 * 'locked' when another tab runs it.
 */
export function ensureClient(session: MatrixSession): Promise<MatrixClient | 'locked'> {
	// 動いている client が別のセッション (別のアカウントや端末) のものなら使わない
	if (client != null && (client.getUserId() !== session.userId || client.getDeviceId() !== session.deviceId)) stopClient();
	if (client != null) return Promise.resolve(client);
	if (starting != null && startingEpoch === epoch) return starting;
	// 古い世代の起動はエラーで終わる。合流せず、終わるのを待ってから始め直す
	const previous = starting;
	const startedIn = epoch;
	startingEpoch = epoch;
	const p: Promise<MatrixClient | 'locked'> = (async () => {
		if (previous != null) await previous.catch(() => {});
		const r = await acquireTabLock();
		if (r == null) return 'locked' as const;
		let c: MatrixClient;
		try {
			c = await startMatrixClient(session);
		} catch (err) {
			r();
			throw err;
		}
		if (startedIn !== epoch) {
			c.stopClient();
			r();
			throw new Error('起動の途中でMatrixからログアウトしました');
		}
		client = c;
		release = r;
		unwatchRings = watchRings(c);
		// トークンが失効した (別の端末でログアウトした、更新に失敗したなど)
		// **今の client からの知らせだけを受ける。** 止めた client が後から 401 を受けて
		// 出し直すと、その後にログインし直したセッションまで消してしまう
		c.on(HttpApiEvent.SessionLoggedOut, () => {
			if (client === c && loggingOut !== c) forgetSession();
		});
		return c;
	})().finally(() => {
		// 後から始めた起動が starting を持っていれば、それを残す
		if (starting === p) starting = null;
		// 起動の途中で画面が閉じられた
		stopIfUnused();
	});
	starting = p;
	return p;
}

/**
 * Forgets the session after it was logged out elsewhere: leaves the call, stops
 * the client, and deletes this device's sync results and keys. Open Matrix pages
 * are told through onLoggedOut().
 */
export function forgetSession(): void {
	epoch++;
	const userId = loadSession()?.userId;
	void leaveCall();
	stopClient();
	clearSession();
	// 使えなくなった端末の同期の結果と鍵も消す
	if (userId != null) void deleteLocalStores(userId);
	for (const fn of loggedOutHandlers) fn();
}

/** Logs out of Matrix: leaves the call, revokes the session, and tells open Matrix pages. */
export async function logout(): Promise<void> {
	epoch++;
	const c = client;
	// 参加の途中なら取り消すだけで、終わるのは待たない (マイクの許可を待っていると、
	// いつまでも終わらない)。参加が済んだ時点で、自分で抜ける
	await Promise.race([leaveCall(), new Promise(resolve => window.setTimeout(resolve, LEAVE_WAIT_MS))]);
	loggingOut = c;
	try {
		if (c != null) await logoutMatrixClient(c);
	} finally {
		loggingOut = null;
	}
	stopClient();
	for (const fn of loggedOutHandlers) fn();
}

/** Registers a callback run when the session is forgotten or logged out. */
export function onLoggedOut(fn: () => void): () => void {
	loggedOutHandlers.add(fn);
	return () => loggedOutHandlers.delete(fn);
}

/** Marks a Matrix page open. */
export function openPage(): void {
	openPages++;
	callState.pageOpen = true;
}

/** Marks a Matrix page closed; stops syncing when no page is open and no call goes on. */
export function closePage(): void {
	openPages = Math.max(0, openPages - 1);
	callState.pageOpen = openPages > 0;
	stopIfUnused();
}

onCallEnded(stopIfUnused);
