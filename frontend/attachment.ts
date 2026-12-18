/*
 * SPDX-FileCopyrightText: Elythia-Network
 * SPDX-License-Identifier: AGPL-3.0-only
 */

// 暗号化したルームの添付ファイル (content.file) の復号。SDK を import しない。
// 形式は Matrix の仕様の「Sending encrypted attachments」(AES-CTR 256、v2)。

/** The `file` object of an encrypted attachment. */
export type EncryptedFile = {
	url: string;
	key: { k: string };
	iv: string;
	hashes: { sha256: string };
};

function isRecord(v: unknown): v is Record<string, unknown> {
	return typeof v === 'object' && v != null;
}

/**
 * Validates the `file` object of an event, or returns null. 相手の送ったものなので、
 * 形の合わないものは復号しない。
 */
export function parseEncryptedFile(v: unknown): EncryptedFile | null {
	if (!isRecord(v) || v.v !== 'v2') return null;
	if (typeof v.url !== 'string' || !v.url.startsWith('mxc://')) return null;
	if (typeof v.iv !== 'string' || !isRecord(v.key) || !isRecord(v.hashes)) return null;
	if (v.key.alg !== 'A256CTR' || typeof v.key.k !== 'string') return null;
	if (typeof v.hashes.sha256 !== 'string') return null;
	return { url: v.url, key: { k: v.key.k }, iv: v.iv, hashes: { sha256: v.hashes.sha256 } };
}

/** Decodes base64 or base64url, with or without padding. */
export function decodeBase64(s: string): Uint8Array<ArrayBuffer> {
	const std = s.replace(/-/g, '+').replace(/_/g, '/').replace(/=+$/, '');
	const bin = atob(std + '='.repeat((4 - (std.length % 4)) % 4));
	const out = new Uint8Array(bin.length);
	for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
	return out;
}

/**
 * Decrypts an attachment. **暗号文のハッシュを先に確かめる。** 合わなければ、
 * 送られた鍵と中身が対応していない (壊れたか差し替えられた) ので、復号しない。
 */
export async function decryptAttachment(data: ArrayBuffer, file: EncryptedFile, subtle: SubtleCrypto = globalThis.crypto.subtle): Promise<ArrayBuffer> {
	const iv = decodeBase64(file.iv);
	if (iv.length !== 16) throw new Error('the attachment has an invalid iv');
	const digest = new Uint8Array(await subtle.digest('SHA-256', data));
	const want = decodeBase64(file.hashes.sha256);
	if (digest.length !== want.length || digest.some((b, i) => b !== want[i])) throw new Error('the attachment does not match its hash');
	const key = await subtle.importKey('raw', decodeBase64(file.key.k), { name: 'AES-CTR' }, false, ['decrypt']);
	return subtle.decrypt({ name: 'AES-CTR', counter: iv, length: 64 }, key, data);
}

/**
 * Reads a response body into memory, failing once it is larger than max bytes.
 * Content-Length は無いこと (chunked) も偽ることもあるので、読みながら数える。
 */
export async function readCapped(res: Response, max: number): Promise<ArrayBuffer> {
	if (Number(res.headers.get('Content-Length') ?? 0) > max) throw new Error('the media is too large');
	if (res.body == null) return new ArrayBuffer(0);
	const reader = res.body.getReader();
	const chunks: Uint8Array[] = [];
	let total = 0;
	for (;;) {
		const { done, value } = await reader.read();
		if (done) break;
		total += value.byteLength;
		if (total > max) {
			await reader.cancel().catch(() => {});
			throw new Error('the media is too large');
		}
		chunks.push(value);
	}
	const out = new Uint8Array(total);
	let off = 0;
	for (const c of chunks) {
		out.set(c, off);
		off += c.byteLength;
	}
	return out.buffer;
}

const IMAGE_TYPES = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp', 'image/avif']);

/**
 * The type to give the decrypted blob. **送り手の書いた mimetype は信じない。** blob: の
 * URL は Elythia の origin で開くので、text/html や image/svg+xml を許すと、URL を
 * 直接開かれたときにスクリプトが動く。画像として表示できる型だけを通す。
 */
export function safeImageType(mime: unknown): string {
	return typeof mime === 'string' && IMAGE_TYPES.has(mime.toLowerCase()) ? mime.toLowerCase() : 'application/octet-stream';
}
