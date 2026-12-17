/*
 * SPDX-FileCopyrightText: Elythia-Network
 * SPDX-License-Identifier: AGPL-3.0-only
 */

// Matrix のクライアントの起動と停止。SDK を使うので、画面からだけ読み込む。

import { IndexedDBStore, createClient } from 'matrix-js-sdk';
import type { MatrixClient } from 'matrix-js-sdk';
import { clearSession, saveSession } from './session.js';
import type { MatrixSession } from './session.js';

const LOCK_NAME = 'elythia-plugin-matrix:client';

/**
 * Takes the lock that lets only one tab run the client. Resolves with the
 * release function, or null when another tab holds it.
 *
 * **同時に動くクライアントは 1 つだけにする。** 2 つのタブが同じ IndexedDB に同期の
 * 結果を書くと、保存した状態が壊れる (E2EE の鍵の保存では致命的になる)。Web Locks が
 * 無いブラウザでは排他できないので、そのまま動かす。
 */
export function acquireTabLock(locks: LockManager | undefined = navigator.locks): Promise<(() => void) | null> {
	if (locks == null) return Promise.resolve(() => {});
	return new Promise((resolve, reject) => {
		locks.request(LOCK_NAME, { ifAvailable: true }, lock => {
			if (lock == null) {
				resolve(null);
				return undefined;
			}
			// release が呼ばれるまで lock を持ち続ける
			return new Promise<void>(release => resolve(release));
		}).catch(reject);
	});
}

function dbName(session: MatrixSession): string {
	return `elythia-plugin-matrix:${session.userId}`;
}

/**
 * Creates and starts the client for a session. 同期の結果は IndexedDB に置き、
 * 次に開いたときはそこから始める。
 */
export async function startMatrixClient(session: MatrixSession): Promise<MatrixClient> {
	const store = new IndexedDBStore({ indexedDB: window.indexedDB, dbName: dbName(session), localStorage: window.localStorage });
	let current = session;
	const client = createClient({
		baseUrl: session.homeserverUrl,
		userId: session.userId,
		deviceId: session.deviceId,
		accessToken: session.accessToken,
		refreshToken: session.refreshToken,
		oauthClientId: session.oauthClientId,
		// 更新したトークンを保存しないと、次に開いたときに古いトークンで始めて
		// ログアウトされる
		onTokenRefresh: tokens => {
			current = { ...current, accessToken: tokens.accessToken, refreshToken: tokens.refreshToken ?? current.refreshToken };
			saveSession(current);
		},
		store,
		timelineSupport: true,
	});
	// startup はクライアントに渡した後に呼ぶ。保存した同期の結果を読み込むときに、
	// クライアントの作る User を使う (先に呼ぶと、2 回目に開いたときに例外になる)
	await store.startup();
	await client.startClient({ initialSyncLimit: 20, lazyLoadMembers: true });
	return client;
}

/**
 * Logs out: revokes the tokens on the server (best effort), stops the client,
 * and deletes the local session and the stored sync data.
 */
export async function logoutMatrixClient(client: MatrixClient): Promise<void> {
	try {
		await client.logout(true);
	} catch {
		// サーバーで消せなくても (既に無効など)、手元の状態は消す
	} finally {
		client.stopClient();
		clearSession();
		await client.store.deleteAllData().catch(() => {});
	}
}
