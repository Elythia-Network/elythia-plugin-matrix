/*
 * SPDX-FileCopyrightText: Elythia-Network
 * SPDX-License-Identifier: AGPL-3.0-only
 */

// node --test frontend/sfu.test.ts

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { advertisedServiceUrls, authKey, chooseAuth, getSfuToken, mayShareOpenId, pickTransport, retryDelay, serverOf, tokenTarget, wellKnownHost } from './sfu.ts';

test('pickTransport prefers m.livekit, keeps only wss and https URLs, and drops unusable entries', () => {
	assert.deepEqual(pickTransport([
		{ type: 'livekit', livekit_service_url: 'https://jwt.example/' },
		{ type: 'm.livekit', url: 'wss://sfu.example', server_name: 'hs.example' },
	]), { type: 'm.livekit', url: 'wss://sfu.example', server_name: 'hs.example' });
	assert.deepEqual(pickTransport([{ type: 'livekit', livekit_service_url: 'https://jwt.example//' }]),
		{ type: 'livekit', livekit_service_url: 'https://jwt.example' }, 'trailing slashes are trimmed');
	assert.deepEqual(pickTransport([
		{ type: 'm.livekit', url: 'ws://sfu.example' },
		{ type: 'livekit', livekit_service_url: 'https://jwt.example' },
	]), { type: 'livekit', livekit_service_url: 'https://jwt.example' }, 'an insecure SFU is skipped');
	assert.deepEqual(pickTransport([{ type: 'm.livekit', url: 'ws://sfu.example', livekit_service_url: 'https://jwt.example' }]),
		{ type: 'm.livekit', livekit_service_url: 'https://jwt.example' }, 'only the insecure URL is dropped');
	assert.deepEqual(pickTransport([{ type: 'livekit', livekit_service_url: 'http://jwt.example', server_name: 'x' }]), null);
	assert.deepEqual(pickTransport([{ type: 'other', url: 'wss://sfu.example' }, null, 'x']), null);
	assert.equal(pickTransport(undefined), null);
	assert.equal(pickTransport({ type: 'livekit', livekit_service_url: 'https://jwt.example' }), null, 'not a list');
});

test('chooseAuth follows Element Call: the client-server API when usable, else the JWT service', () => {
	const both = { type: 'livekit', url: 'wss://sfu.example', livekit_service_url: 'https://jwt.example' };
	assert.deepEqual(chooseAuth(both, 'a.example', true), { kind: 'csApi', url: 'wss://sfu.example', serverName: 'a.example' });
	assert.deepEqual(chooseAuth(both, 'a.example', false), { kind: 'openID', serviceUrl: 'https://jwt.example' });
	assert.deepEqual(chooseAuth({ type: 'm.livekit', url: 'wss://sfu.example' }, 'a.example', false),
		{ kind: 'csApi', url: 'wss://sfu.example', serverName: 'a.example' }, 'no other choice');
	assert.deepEqual(chooseAuth({ type: 'm.livekit', url: 'wss://sfu.example', server_name: 'b.example' }, 'a.example', true),
		{ kind: 'csApi', url: 'wss://sfu.example', serverName: 'b.example' }, 'the SFU names its homeserver');
	assert.deepEqual(chooseAuth({ type: 'livekit', livekit_service_url: 'https://jwt.example' }, 'a.example', true),
		{ kind: 'openID', serviceUrl: 'https://jwt.example' });
	assert.equal(chooseAuth({ type: 'livekit' }, 'a.example', true), null);
});

test('authKey tells apart the rooms that two auths reach', () => {
	const a = authKey({ kind: 'csApi', url: 'wss://sfu.example', serverName: 'a.example' });
	assert.equal(a, authKey({ kind: 'csApi', url: 'wss://sfu.example', serverName: 'a.example' }));
	assert.notEqual(a, authKey({ kind: 'csApi', url: 'wss://sfu.example', serverName: 'b.example' }), 'another homeserver');
	assert.notEqual(a, authKey({ kind: 'csApi', url: 'wss://sfu2.example', serverName: 'a.example' }), 'another SFU');
	assert.notEqual(authKey({ kind: 'openID', serviceUrl: 'https://jwt.example' }), authKey({ kind: 'openID', serviceUrl: 'https://jwt2.example' }));
});

test('serverOf keeps ports and IPv6 literals', () => {
	assert.equal(serverOf('@a:matrix.example'), 'matrix.example');
	assert.equal(serverOf('@a:matrix.example:8448'), 'matrix.example:8448');
	assert.equal(serverOf('@a:[::1]:8448'), '[::1]:8448');
});

const own = { userId: '@a:a.example', deviceId: 'DEV', memberId: '@a:a.example:DEV' };
const call = { roomId: '!r:a.example', slotId: 'm.call#ROOM', own, ownServer: 'a.example' };
const openidToken = { access_token: 'oid', token_type: 'Bearer', matrix_server_name: 'a.example', expires_in: 3600 };

function fakeClient() {
	const asked: unknown[] = [];
	return {
		asked,
		getLivekitToken: async (body: unknown) => { asked.push(body); return { jwt: 'cs-jwt' }; },
		getOpenIdToken: async () => openidToken,
	};
}

function fakeFetch(response: { status?: number; body: unknown }) {
	const calls: { url: string; body: unknown }[] = [];
	const impl = (async (url: string, init: RequestInit) => {
		calls.push({ url, body: JSON.parse(String(init.body)) });
		return new Response(JSON.stringify(response.body), { status: response.status ?? 200 });
	}) as unknown as typeof fetch;
	return { calls, impl };
}

test('getSfuToken asks our homeserver for csApi, naming a remote homeserver only when needed', async () => {
	const c = fakeClient();
	const unused = fakeFetch({ body: {} });
	assert.deepEqual(await getSfuToken(c, { kind: 'csApi', url: 'wss://sfu.example', serverName: 'a.example' }, call, 'publisher', unused.impl),
		{ url: 'wss://sfu.example', jwt: 'cs-jwt' });
	await getSfuToken(c, { kind: 'csApi', url: 'wss://sfu.example', serverName: 'b.example' }, call, 'subscriber', unused.impl);
	assert.deepEqual(c.asked, [
		{ url: 'wss://sfu.example', room_id: '!r:a.example', slot_id: 'm.call#ROOM', member_id: '@a:a.example:DEV' },
		{ url: 'wss://sfu.example', room_id: '!r:a.example', slot_id: 'm.call#ROOM', member_id: '@a:a.example:DEV', server_name: 'b.example' },
	]);
	assert.equal(unused.calls.length, 0);
});

test('getSfuToken uses /sfu/get to publish and /get_token to subscribe with the OpenID flow', async () => {
	const auth = { kind: 'openID' as const, serviceUrl: 'https://jwt.example' };
	const pub = fakeFetch({ body: { url: 'wss://sfu.example', jwt: 'j1' } });
	assert.deepEqual(await getSfuToken(fakeClient(), auth, call, 'publisher', pub.impl), { url: 'wss://sfu.example', jwt: 'j1' });
	assert.deepEqual(pub.calls, [{ url: 'https://jwt.example/sfu/get', body: { room: '!r:a.example', openid_token: openidToken, device_id: 'DEV' } }]);

	const sub = fakeFetch({ body: { url: 'wss://sfu.example', jwt: 'j2' } });
	await getSfuToken(fakeClient(), auth, call, 'subscriber', sub.impl);
	assert.deepEqual(sub.calls, [{ url: 'https://jwt.example/get_token', body: {
		room_id: '!r:a.example', slot_id: 'm.call#ROOM', openid_token: openidToken,
		member: { id: '@a:a.example:DEV', claimed_user_id: '@a:a.example', claimed_device_id: 'DEV' },
	} }]);
});

test('getSfuToken refuses failures and an SFU that is not wss', async () => {
	const auth = { kind: 'openID' as const, serviceUrl: 'https://jwt.example' };
	await assert.rejects(getSfuToken(fakeClient(), auth, call, 'publisher', fakeFetch({ status: 401, body: { errcode: 'M_UNAUTHORIZED' } }).impl), /401/);
	await assert.rejects(getSfuToken(fakeClient(), auth, call, 'publisher', fakeFetch({ body: { url: 'ws://sfu.example', jwt: 'j' } }).impl), /形が違います/);
	await assert.rejects(getSfuToken(fakeClient(), auth, call, 'publisher', fakeFetch({ body: { url: 'wss://sfu.example' } }).impl), /形が違います/);
});

function jwt(payload: unknown): string {
	const b64 = (v: unknown) => Buffer.from(JSON.stringify(v)).toString('base64url');
	return `${b64({ alg: 'HS256', typ: 'JWT' })}.${b64(payload)}.sig`;
}

test('tokenTarget reads the room and our name, telling apart rooms of different SFUs', () => {
	// base64url の - と _ を含む中身も読める
	const t = tokenTarget('wss://sfu.example', jwt({ sub: '@a:a.example:DEV', video: { room: 'r~~~>>>???', roomJoin: true } }));
	assert.deepEqual(t, { room: 'wss://sfu.example\nr~~~>>>???', identity: '@a:a.example:DEV' });
	// パディングが要る長さの中身 (末尾の = を落とした base64url) も読める
	const other = tokenTarget('wss://sfu2.example', jwt({ sub: 'x', video: { room: 'r~~~>>>???' } }));
	assert.deepEqual(other, { room: 'wss://sfu2.example\nr~~~>>>???', identity: 'x' }, 'the same room name on another SFU is another room');
	// URL の書き方が違っても、同じ SFU なら同じルーム
	assert.equal(tokenTarget('WSS://SFU.example:443/', jwt({ sub: 'y', video: { room: 'r~~~>>>???' } }))?.room, t?.room);
	assert.notEqual(tokenTarget('wss://sfu.example:8443', jwt({ sub: 'y', video: { room: 'r~~~>>>???' } }))?.room, t?.room, 'another port');
	assert.equal(tokenTarget('wss://sfu.example', jwt({ video: { room: 'r' } })), null, 'no sub');
	assert.equal(tokenTarget('wss://sfu.example', jwt({ sub: 'x' })), null, 'no room');
	assert.equal(tokenTarget('wss://sfu.example', 'not-a-jwt'), null);
	assert.equal(tokenTarget('wss://sfu.example', 'a.%%%.c'), null);
});

test('mayShareOpenId allows only advertised services, or any when nothing is advertised', () => {
	assert.equal(mayShareOpenId('https://jwt.example', ['https://jwt.example']), true);
	assert.equal(mayShareOpenId('https://jwt.example/', ['https://jwt.example']), true, 'a trailing slash is the same service');
	assert.equal(mayShareOpenId('https://evil.example', ['https://jwt.example']), false);
	assert.equal(mayShareOpenId('https://jwt.example.evil', ['https://jwt.example']), false, 'not a prefix match');
	assert.equal(mayShareOpenId('https://evil.example', null), true, 'the homeserver advertises none');
});

test('retryDelay doubles from 10 seconds up to 5 minutes', () => {
	assert.deepEqual([0, 1, 2, 3, 5, 6, 100].map(retryDelay), [10_000, 10_000, 20_000, 40_000, 160_000, 300_000, 300_000]);
});

test('wellKnownHost drops the port of a server name, keeping IPv6 literals', () => {
	assert.equal(wellKnownHost('matrix.example'), 'matrix.example');
	assert.equal(wellKnownHost('matrix.example:8448'), 'matrix.example');
	assert.equal(wellKnownHost('[::1]:8448'), '[::1]');
	assert.equal(wellKnownHost('[::1]'), '[::1]');
});

test('advertisedServiceUrls keeps only usable JWT services', () => {
	assert.deepEqual(advertisedServiceUrls([
		{ type: 'livekit', livekit_service_url: 'https://jwt.example/' },
		{ type: 'm.livekit', url: 'wss://sfu.example' },
		{ type: 'livekit', livekit_service_url: 'http://insecure.example' },
		'junk',
	]), ['https://jwt.example']);
	assert.deepEqual(advertisedServiceUrls([{ type: 'm.livekit', url: 'wss://sfu.example' }]), [], 'RTC advertised, but no JWT service');
});
