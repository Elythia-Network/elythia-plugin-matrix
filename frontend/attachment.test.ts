/*
 * SPDX-FileCopyrightText: Elythia-Network
 * SPDX-License-Identifier: AGPL-3.0-only
 */

// node --test frontend/attachment.test.ts (Node の型の除去で動かす)

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { decodeBase64, decryptAttachment, parseEncryptedFile, readCapped, safeImageType } from './attachment.ts';
import type { EncryptedFile } from './attachment.ts';

function b64(bytes: Uint8Array, url = false): string {
	const s = Buffer.from(bytes).toString('base64').replace(/=+$/, '');
	return url ? s.replace(/\+/g, '-').replace(/\//g, '_') : s;
}

// 送る側と同じ手順で暗号化する (仕様の v2: AES-CTR、iv の後半 8 バイトは 0)
async function encrypt(plain: Uint8Array): Promise<{ data: ArrayBuffer; file: EncryptedFile }> {
	const raw = crypto.getRandomValues(new Uint8Array(32));
	const iv = new Uint8Array(16);
	iv.set(crypto.getRandomValues(new Uint8Array(8)));
	const key = await crypto.subtle.importKey('raw', raw, 'AES-CTR', false, ['encrypt']);
	const data = await crypto.subtle.encrypt({ name: 'AES-CTR', counter: iv, length: 64 }, key, plain);
	const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', data));
	return { data, file: { url: 'mxc://hs.example/abc', key: { k: b64(raw, true) }, iv: b64(iv), hashes: { sha256: b64(hash) } } };
}

const plain = new TextEncoder().encode('attachment body');

test('decrypts an attachment', async () => {
	const { data, file } = await encrypt(plain);
	assert.deepEqual(new Uint8Array(await decryptAttachment(data, file)), plain);
});

test('refuses an attachment that does not match its hash', async () => {
	const { data, file } = await encrypt(plain);
	const broken = new Uint8Array(data.slice(0));
	broken[0] ^= 1;
	await assert.rejects(decryptAttachment(broken.buffer, file), /does not match its hash/);
});

test('refuses an iv of the wrong length', async () => {
	const { data, file } = await encrypt(plain);
	await assert.rejects(decryptAttachment(data, { ...file, iv: b64(new Uint8Array(8)) }), /invalid iv/);
});

test('decodes base64 with and without padding, and base64url', () => {
	assert.deepEqual(decodeBase64('/w=='), new Uint8Array([255]));
	assert.deepEqual(decodeBase64('/w'), new Uint8Array([255]));
	assert.deepEqual(decodeBase64('_w'), new Uint8Array([255]));
	assert.deepEqual(decodeBase64('-_8'), new Uint8Array([251, 255]));
});

test('parses only a v2 AES-CTR file with an mxc URL', () => {
	const ok = { v: 'v2', url: 'mxc://hs.example/abc', iv: 'AAAA', key: { alg: 'A256CTR', k: 'xx', kty: 'oct' }, hashes: { sha256: 'yy' } };
	assert.deepEqual(parseEncryptedFile(ok), { url: 'mxc://hs.example/abc', key: { k: 'xx' }, iv: 'AAAA', hashes: { sha256: 'yy' } });
	assert.equal(parseEncryptedFile({ ...ok, v: 'v1' }), null);
	assert.equal(parseEncryptedFile({ ...ok, url: 'https://hs.example/abc' }), null);
	assert.equal(parseEncryptedFile({ ...ok, key: { alg: 'A128CTR', k: 'xx' } }), null);
	assert.equal(parseEncryptedFile({ ...ok, hashes: {} }), null);
	assert.equal(parseEncryptedFile({ ...ok, iv: 1 }), null);
	assert.equal(parseEncryptedFile(null), null);
});

test('gives the blob an image type only for raster images', () => {
	assert.equal(safeImageType('image/png'), 'image/png');
	assert.equal(safeImageType('IMAGE/JPEG'), 'image/jpeg');
	assert.equal(safeImageType('image/svg+xml'), 'application/octet-stream');
	assert.equal(safeImageType('text/html'), 'application/octet-stream');
	assert.equal(safeImageType(undefined), 'application/octet-stream');
});

// Content-Length を付けない (chunked と同じ) 応答
function streamed(parts: number[]): Response {
	const body = new ReadableStream<Uint8Array>({
		start(c) {
			for (const n of parts) c.enqueue(new Uint8Array(n).fill(7));
			c.close();
		},
	});
	return new Response(body);
}

test('reads a body up to the limit', async () => {
	const buf = await readCapped(streamed([3, 4]), 7);
	assert.deepEqual(new Uint8Array(buf), new Uint8Array(7).fill(7));
});

test('refuses a body over the limit even without Content-Length', async () => {
	await assert.rejects(readCapped(streamed([3, 4, 1]), 7), /too large/);
});

test('refuses by Content-Length before reading', async () => {
	const res = new Response('x', { headers: { 'Content-Length': '100' } });
	await assert.rejects(readCapped(res, 7), /too large/);
});
