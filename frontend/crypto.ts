/*
 * SPDX-FileCopyrightText: Elythia-Network
 * SPDX-License-Identifier: AGPL-3.0-only
 */

// E2EE の準備: cross-signing、回復鍵 (secret storage)、鍵のバックアップ
// (Elythia-Network/elythia#4479)。SDK を使うので、画面からだけ読み込む。

import { decodeRecoveryKey, deriveRecoveryKeyFromPassphrase } from 'matrix-js-sdk/lib/crypto-api/index.js';
import type { CryptoApi, CryptoCallbacks, GeneratedSecretStorageKey } from 'matrix-js-sdk/lib/crypto-api/index.js';
import type { MatrixClient } from 'matrix-js-sdk';
import { runUIA } from './uia.js';
import type { Ask } from './uia.js';

// **回復鍵はメモリにだけ置く。** 入れてもらった (または作った) 鍵を、secret storage
// から秘密を取り出す間だけ使う。ページを閉じれば消える。クライアントは同時に 1 つ
// (タブの排他) なので、モジュールに 1 つ持つ。
const secretKeys = new Map<string, Uint8Array<ArrayBuffer>>();

/** The callbacks that hand the SDK the secret storage key the user gave. */
export function cryptoCallbacks(): CryptoCallbacks {
	secretKeys.clear();
	return {
		getSecretStorageKey: async ({ keys }) => {
			for (const id of Object.keys(keys)) {
				const key = secretKeys.get(id);
				if (key != null) return [id, key];
			}
			return null;
		},
		cacheSecretStorageKey: (keyId, _info, key) => {
			secretKeys.set(keyId, key);
		},
	};
}

function cryptoOf(client: MatrixClient): CryptoApi {
	const c = client.getCrypto();
	if (c == null) throw new Error('暗号を始められていません');
	return c;
}

/** Where this device is in setting up E2EE. */
export type SecurityState =
	/**
	 * The account has no cross-signing keys yet: set up E2EE (and make a recovery
	 * key). existingBackup: a key backup made before is on the server, and setting
	 * up replaces it.
	 */
	| { kind: 'setup'; existingBackup: boolean }
	/** The account has keys, but this device is not verified. */
	| { kind: 'verify'; hasRecoveryKey: boolean }
	/**
	 * This device is verified and holds all three cross-signing private keys, but they
	 * are not in secret storage (no recovery key).
	 */
	| { kind: 'noRecoveryKey'; existingBackup: boolean }
	| { kind: 'ready'; backup: boolean };

const CROSS_SIGNING_SECRETS = ['m.cross_signing.master', 'm.cross_signing.self_signing', 'm.cross_signing.user_signing'] as const;

/**
 * Whether the three cross-signing keys are in secret storage under the default key.
 * isSecretStorageReady は見ない: バックアップが有効だとその鍵も求めるので、回復鍵で
 * 検証できる (cross-signing の鍵は入っている) アカウントでも偽になる。
 */
async function crossSigningInSecretStorage(c: CryptoApi): Promise<boolean> {
	const valid = (await c.getSecretStorageStatus()).secretStorageKeyValidityMap;
	return CROSS_SIGNING_SECRETS.every(name => valid[name] === true);
}

async function hasAllCrossSigningKeys(c: CryptoApi): Promise<boolean> {
	const k = (await c.getCrossSigningStatus()).privateKeysCachedLocally;
	return k.masterKey && k.selfSigningKey && k.userSigningKey;
}

export async function securityState(client: MatrixClient): Promise<SecurityState> {
	const c = cryptoOf(client);
	const me = client.getSafeUserId();
	if (!(await c.userHasCrossSigningKeys(me, true))) return { kind: 'setup', existingBackup: (await c.getKeyBackupInfo()) != null };
	const device = await c.getDeviceVerificationStatus(me, client.getDeviceId() ?? '');
	if (device?.crossSigningVerified !== true) {
		return { kind: 'verify', hasRecoveryKey: (await client.secretStorage.getDefaultKeyId()) != null };
	}
	// 準備の途中 (cross-signing の後、secret storage の前) で失敗すると、検証済みなのに
	// 回復鍵が無いままになる。ここで拾って、回復鍵を作り直せるようにする。
	// **cross-signing の秘密鍵が 3 つとも手元にある端末でだけ出す。** 別の端末からの
	// 検証では master の鍵は届かない。その端末で作ると、鍵を入れられない回復鍵ができ、
	// 前の secret storage とバックアップだけが消える
	if (!(await crossSigningInSecretStorage(c)) && (await hasAllCrossSigningKeys(c))) {
		return { kind: 'noRecoveryKey', existingBackup: (await c.getKeyBackupInfo()) != null };
	}
	return { kind: 'ready', backup: (await c.getActiveSessionBackupVersion()) != null };
}

/**
 * Sets up E2EE for an account that has none: cross-signing, a new secret storage
 * with a recovery key, and a key backup. Returns the recovery key to show.
 *
 * **cross-signing の鍵が無いアカウントでだけ呼ぶ。** secret storage とバックアップは
 * 新しく作る (前のバックアップは消える。createRecoveryKey を参照)。
 */
export async function setUpEncryption(client: MatrixClient, ask: Ask): Promise<string> {
	const c = cryptoOf(client);
	await c.bootstrapCrossSigning({
		// **鍵は毎回作り直す。** 前の試みで鍵を作った後、登録の認証を取りやめると、手元に
		// 鍵があるのに公開鍵がサーバーに無いまま残る。作り直さないと、SDK は手元の鍵を
		// 見て登録を飛ばす。サーバーに鍵が無いこと (securityState) を確かめた後なので、
		// 作り直しで失うものは無い
		setupNewCrossSigning: true,
		authUploadDeviceSigningKeys: makeRequest => runUIA(makeRequest, client.getSafeUserId(), ask),
	});
	return createRecoveryKey(client);
}

/**
 * Makes a new secret storage with a recovery key, stores the cross-signing keys of
 * this device in it, and makes a new key backup. Returns the recovery key to show.
 *
 * **サーバーにある鍵のバックアップは消える** (SDK が新しいバックアップを作る前に全部
 * 消す)。呼ぶ前に、画面で利用者に確かめる。
 */
export async function createRecoveryKey(client: MatrixClient): Promise<string> {
	const c = cryptoOf(client);
	// 鍵を 3 つとも持っていないと、新しい secret storage に入れられない (securityState を参照)
	if (!(await hasAllCrossSigningKeys(c))) throw new Error('この端末には、回復鍵に入れる鍵がそろっていません。鍵を作った端末で回復鍵を作ってください');
	// サーバーに公開鍵が無いまま作ると、回復鍵を作っても準備は終わらない
	if (!(await c.userHasCrossSigningKeys(client.getSafeUserId(), true))) throw new Error('鍵がまだサーバーに登録されていません。もう一度「暗号化の準備をする」から始めてください');
	let generated: GeneratedSecretStorageKey | null = null;
	await c.bootstrapSecretStorage({
		createSecretStorageKey: async () => {
			generated = await c.createRecoveryKeyFromPassphrase();
			return generated;
		},
		setupNewSecretStorage: true,
		setupNewKeyBackup: true,
	});
	const encoded = (generated as GeneratedSecretStorageKey | null)?.encodedPrivateKey;
	if (encoded == null) throw new Error('回復鍵を作れませんでした');
	return encoded;
}

/**
 * Turns what the user typed into the secret storage key: a recovery key, or the
 * passphrase the key was made from (Element の「セキュリティフレーズ」).
 */
async function keyFromInput(client: MatrixClient, input: string): Promise<[string, Uint8Array<ArrayBuffer>]> {
	const found = await client.secretStorage.getKey();
	if (found == null) throw new Error('このアカウントには回復鍵がありません');
	const [keyId, info] = found;
	let key: Uint8Array<ArrayBuffer> | null = null;
	try {
		key = decodeRecoveryKey(input.replace(/\s+/g, ''));
	} catch {
		// 回復鍵の形でなければ、フレーズとして試す
		const pp = (info as { passphrase?: { salt?: unknown; iterations?: unknown } }).passphrase;
		if (typeof pp?.salt === 'string' && typeof pp.iterations === 'number') {
			key = await deriveRecoveryKeyFromPassphrase(input, pp.salt, pp.iterations);
		}
	}
	if (key == null || !(await client.secretStorage.checkKey(key, info))) throw new Error('回復鍵が違います');
	return [keyId, key];
}

/**
 * Verifies this device with the recovery key: takes the cross-signing keys out of
 * secret storage, signs this device, and turns on the key backup.
 */
export async function unlockWithRecoveryKey(client: MatrixClient, input: string): Promise<void> {
	const c = cryptoOf(client);
	const [keyId, key] = await keyFromInput(client, input);
	secretKeys.set(keyId, key);
	try {
		// **cross-signing の鍵を、実際に取り出せることを先に確かめる。** 取り出せないと、
		// SDK は鍵を作り直し (アカウントの identity のリセット)、他の端末がすべて未検証に
		// なる。作り直しは secret storage の上書きから始まるので、後の段では止められない
		const missing = new Error('この回復鍵では検証できません(鍵が保存されていません)。別の端末で検証してください');
		for (const name of CROSS_SIGNING_SECRETS) {
			let secret: string | undefined;
			try {
				secret = await client.secretStorage.get(name);
			} catch {
				// 別の (古い) 鍵でしか保存されていない
				throw missing;
			}
			if (typeof secret !== 'string' || secret === '') throw missing;
		}
		// secret storage から鍵を取り出してこの端末に署名する。鍵の登録 (作り直しの最後の
		// 段) は求められないはずなので、求められたら断る
		await c.bootstrapCrossSigning({
			authUploadDeviceSigningKeys: () => Promise.reject(new Error('鍵を作り直そうとしたので止めました')),
		});
		// 鍵のバックアップを使っていないアカウントもある。その場合も検証はできている
		try {
			await c.loadSessionBackupPrivateKeyFromSecretStorage();
			await c.checkKeyBackupAndEnable();
		} catch {
			// バックアップが無い (または 4S にその鍵が無い)。過去のメッセージは取り出せないだけ
		}
	} finally {
		secretKeys.delete(keyId);
	}
}

/**
 * Restores the room keys from the key backup, so that older messages can be read.
 * Returns the number of keys imported, or null when there is no backup to use.
 */
export async function restoreKeyBackup(client: MatrixClient): Promise<number | null> {
	const c = cryptoOf(client);
	if ((await c.getSessionBackupPrivateKey()) == null) return null;
	const check = await c.checkKeyBackupAndEnable();
	if (check?.backupInfo == null) return null;
	const r = await c.restoreKeyBackup();
	return r.imported;
}
