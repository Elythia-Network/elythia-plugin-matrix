/*
 * SPDX-FileCopyrightText: Elythia-Network
 * SPDX-License-Identifier: AGPL-3.0-only
 */

// ブラウザに残す保存 (同期の結果と E2EE の鍵) の名前と削除。SDK を import しない
// (OAuth から戻る画面からも使う)。

/** The name given to the SDK's IndexedDBStore for the stored sync data. */
export function syncDbName(userId: string): string {
	return `elythia-plugin-matrix:${userId}`;
}

/** The prefix of the IndexedDB databases of the E2EE keys. */
export function cryptoPrefix(userId: string): string {
	return `elythia-plugin-matrix-crypto:${userId}`;
}

function deleteDatabase(name: string): Promise<void> {
	return new Promise(resolve => {
		let req: IDBOpenDBRequest;
		try {
			req = window.indexedDB.deleteDatabase(name);
		} catch {
			// IndexedDB が使えないブラウザ (保存も無い)
			resolve();
			return;
		}
		req.onsuccess = () => resolve();
		req.onerror = () => resolve();
		// 開いている接続があると待たされる。閉じたときに消えるので、ここでは待たない
		req.onblocked = () => resolve();
	});
}

/**
 * Deletes what a previous login of the user left in this browser: the stored sync
 * data and the E2EE keys.
 *
 * **新しくログインする前に必ず消す。** 暗号の保存は端末 (device ID) ごとのもので、
 * 前の端末の鍵が残っていると、新しい端末で暗号を始められない (SDK が端末の不一致で
 * 落ちる)。ログアウトせずにセッションだけが消えた (失効した、保存を消した) ときに残る。
 */
export async function deleteLocalStores(userId: string): Promise<void> {
	await Promise.all([
		deleteDatabase(`matrix-js-sdk:${syncDbName(userId)}`),
		deleteDatabase(`${cryptoPrefix(userId)}::matrix-sdk-crypto`),
		deleteDatabase(`${cryptoPrefix(userId)}::matrix-sdk-crypto-meta`),
	]);
}
