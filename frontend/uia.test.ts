/*
 * SPDX-FileCopyrightText: Elythia-Network
 * SPDX-License-Identifier: AGPL-3.0-only
 */

// node --test frontend/uia.test.ts (Node の型の除去で動かす)

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { pickStage, runUIA } from './uia.ts';
import type { AuthPrompt } from './uia.ts';

function uiaError(data: unknown): Error & { httpStatus: number; data: unknown } {
	return Object.assign(new Error('401'), { httpStatus: 401, data });
}

const passwordBody = { session: 's1', flows: [{ stages: ['m.login.password'] }], params: {} };
const oauthBody = { session: 's2', flows: [{ stages: ['m.oauth'] }], params: { 'm.oauth': { url: 'https://auth.example/account?action=reset' } } };

test('picks the password stage', () => {
	assert.deepEqual(pickStage(passwordBody), { prompt: { kind: 'password' }, type: 'm.login.password', session: 's1' });
});

test('prefers the browser approval of an OAuth homeserver', () => {
	const both = { ...oauthBody, flows: [{ stages: ['m.login.password'] }, { stages: ['m.oauth'] }] };
	assert.deepEqual(pickStage(both), { prompt: { kind: 'approve', url: 'https://auth.example/account?action=reset' }, type: 'm.oauth', session: 's2' });
	const unstable = { session: 's3', flows: [{ stages: ['org.matrix.cross_signing_reset'] }], params: { 'org.matrix.cross_signing_reset': { url: 'https://auth.example/r' } } };
	assert.equal(pickStage(unstable)?.type, 'org.matrix.cross_signing_reset');
});

test('does not open an approval URL that is not https', () => {
	const bad = { ...oauthBody, params: { 'm.oauth': { url: 'javascript:alert(1)' } } };
	assert.equal(pickStage(bad), null);
});

test('returns null for flows this client cannot do', () => {
	assert.equal(pickStage({ flows: [{ stages: ['m.login.password', 'm.login.email.identity'] }] }), null);
	assert.equal(pickStage({ flows: [{ stages: ['m.login.recaptcha'] }] }), null);
	assert.equal(pickStage(null), null);
});

test('sends without auth first, and does not ask when it passes', async () => {
	const calls: unknown[] = [];
	const asked: AuthPrompt[] = [];
	const r = await runUIA(async auth => { calls.push(auth); return 'ok'; }, '@a:hs.example', async p => { asked.push(p); return null; });
	assert.equal(r, 'ok');
	assert.deepEqual(calls, [null]);
	assert.deepEqual(asked, []);
});

test('retries with the password and the session', async () => {
	const calls: unknown[] = [];
	const r = await runUIA(async auth => {
		calls.push(auth);
		if (auth == null) throw uiaError(passwordBody);
		return 'ok';
	}, '@a:hs.example', async () => 'secret');
	assert.equal(r, 'ok');
	assert.deepEqual(calls[1], { type: 'm.login.password', identifier: { type: 'm.id.user', user: '@a:hs.example' }, password: 'secret', session: 's1' });
});

test('retries with the session after the approval', async () => {
	const calls: unknown[] = [];
	await runUIA(async auth => {
		calls.push(auth);
		if (auth == null) throw uiaError(oauthBody);
		return 'ok';
	}, '@a:hs.example', async p => (p.kind === 'approve' ? true : null));
	assert.deepEqual(calls[1], { type: 'm.oauth', session: 's2' });
});

test('gives up when the user cancels, and passes other errors through', async () => {
	await assert.rejects(runUIA(async () => { throw uiaError(passwordBody); }, '@a:hs.example', async () => null), /取りやめました/);
	// 送り直さない (2 回目が通ってしまう場合でも)
	let calls = 0;
	const other = Object.assign(new Error('boom'), { httpStatus: 500 });
	await assert.rejects(runUIA(async () => {
		if (calls++ === 0) throw other;
		return 'ok';
	}, '@a:hs.example', async () => 'x'), /boom/);
	assert.equal(calls, 1);
});

test('only treats a 401 as UIA', async () => {
	const asked: AuthPrompt[] = [];
	const forbidden = Object.assign(new Error('403'), { httpStatus: 403, data: passwordBody });
	await assert.rejects(runUIA(async () => { throw forbidden; }, '@a:hs.example', async p => { asked.push(p); return 'x'; }), /403/);
	assert.deepEqual(asked, []);
});
