/*
 * SPDX-FileCopyrightText: Elythia-Network
 * SPDX-License-Identifier: AGPL-3.0-only
 */

// Matrix のクライアントの起動と停止。SDK を使うので、画面からだけ読み込む。

import { IndexedDBStore, createClient } from 'matrix-js-sdk';
import type { MatrixClient } from 'matrix-js-sdk';
import { cryptoCallbacks } from './crypto.js';
import { clearSession, saveSession } from './session.js';
import { cryptoPrefix, syncDbName } from './stores.js';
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

/**
 * Creates and starts the client for a session, with E2EE. 同期の結果と暗号の鍵は
 * IndexedDB に置き、次に開いたときはそこから始める。
 */
export async function startMatrixClient(session: MatrixSession): Promise<MatrixClient> {
	const store = new IndexedDBStore({ indexedDB: window.indexedDB, dbName: syncDbName(session.userId), localStorage: window.localStorage });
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
		cryptoCallbacks: cryptoCallbacks(),
		// **QR コードは出すだけで、読み取らない。** 読み取りにはカメラが要るが、本体は
		// プラグインにカメラを許していない。読み取れると宣言すると、相手の端末が
		// こちらに読ませる QR を出してしまう
		verificationMethods: ['m.sas.v1', 'm.qr_code.show.v1', 'm.reciprocate.v1'],
	});
	// startup はクライアントに渡した後に呼ぶ。保存した同期の結果を読み込むときに、
	// クライアントの作る User を使う (先に呼ぶと、2 回目に開いたときに例外になる)
	await store.startup();
	// **暗号は毎回、同期より前に始める。** 鍵を登録した端末が暗号なしで同期すると、
	// サーバーに届いていた鍵 (to-device) が受け取り済みになって消え、そのメッセージは
	// 後から読めなくなる (Elythia-Network/elythia#4479)。WASM はここで初めて読む
	try {
		await client.initRustCrypto({ cryptoDatabasePrefix: cryptoPrefix(session.userId) });
		await client.startClient({ initialSyncLimit: 20, lazyLoadMembers: true });
	} catch (err) {
		// 開いた暗号の保存を閉じる。閉じないと「やり直す」で同じ保存を二重に開く
		client.stopClient();
		throw err;
	}
	return client;
}

/**
 * Logs out: revokes the tokens on the server (best effort), stops the client,
 * and deletes the local session, the stored sync data and the E2EE keys.
 */
export async function logoutMatrixClient(client: MatrixClient): Promise<void> {
	try {
		await client.logout(true);
	} catch {
		// サーバーで消せなくても (既に無効など)、手元の状態は消す
	} finally {
		client.stopClient();
		clearSession();
		const userId = client.getUserId();
		// 暗号の鍵も消す。ログアウトした端末の鍵は、もう使えない
		await client.clearStores({ cryptoDatabasePrefix: userId == null ? undefined : cryptoPrefix(userId) }).catch(() => {});
	}
}
