/*
 * SPDX-FileCopyrightText: Elythia-Network
 * SPDX-License-Identifier: AGPL-3.0-only
 */

// node --test frontend/serverConfig.test.ts

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { initServerConfig, loadAdminSettings, loadDefaultHomeserver, readDefaultHomeserver, resetDefaultHomeserver, saveDefaultHomeserver, shouldFillDefault } from './serverConfig.ts';

test('readDefaultHomeserver takes only a non-empty string', () => {
	assert.equal(readDefaultHomeserver({ defaultHomeserver: ' matrix.example ' }), 'matrix.example');
	assert.equal(readDefaultHomeserver({ defaultHomeserver: null }), null);
	assert.equal(readDefaultHomeserver({ defaultHomeserver: '  ' }), null);
	assert.equal(readDefaultHomeserver({ defaultHomeserver: 1 }), null);
	assert.equal(readDefaultHomeserver({}), null);
	assert.equal(readDefaultHomeserver(null), null);
});

test('loadDefaultHomeserver asks the plugin backend, and gives null when it fails', async () => {
	assert.equal(await loadDefaultHomeserver(), null, 'before setup');
	const asked: string[] = [];
	initServerConfig(async endpoint => {
		asked.push(endpoint);
		return { defaultHomeserver: 'matrix.example' };
	});
	assert.equal(await loadDefaultHomeserver(), 'matrix.example');
	assert.deepEqual(asked, ['plugin/matrix/config']);
	initServerConfig(async () => { throw new Error('down'); });
	const warn = console.warn;
	console.warn = () => {};
	try {
		assert.equal(await loadDefaultHomeserver(), null);
	} finally {
		console.warn = warn;
	}
});

test('shouldFillDefault leaves the form alone once the user has started', () => {
	const idle = { address: '', busy: false, hasMethods: false };
	assert.equal(shouldFillDefault(idle), true);
	assert.equal(shouldFillDefault({ ...idle, address: ' ' }), true, 'blank is empty');
	assert.equal(shouldFillDefault({ ...idle, address: 'm' }), false, 'typing');
	assert.equal(shouldFillDefault({ ...idle, busy: true }), false, 'looking up');
	assert.equal(shouldFillDefault({ ...idle, hasMethods: true }), false, 'already found');
});

test('the control panel reads and writes the recommended homeserver through the plugin backend', async () => {
	const asked: [string, unknown][] = [];
	let reply: unknown = { defaultHomeserver: '', configDefaultHomeserver: 'matrix.example' };
	initServerConfig(async (endpoint, params) => {
		asked.push([endpoint, params]);
		return reply;
	});
	assert.deepEqual(await loadAdminSettings(), { defaultHomeserver: '', configDefaultHomeserver: 'matrix.example' }, 'an empty saved value is kept (recommends none)');
	reply = { defaultHomeserver: null, configDefaultHomeserver: null };
	assert.deepEqual(await loadAdminSettings(), { defaultHomeserver: null, configDefaultHomeserver: null });
	reply = null;
	assert.deepEqual(await loadAdminSettings(), { defaultHomeserver: null, configDefaultHomeserver: null });
	await saveDefaultHomeserver('other.example');
	await resetDefaultHomeserver();
	assert.deepEqual(asked.slice(-2), [
		['plugin/matrix/admin/settings/set', { defaultHomeserver: 'other.example' }],
		['plugin/matrix/admin/settings/reset', {}],
	]);
	initServerConfig(async () => {
		throw new Error('管理者だけが変えられます');
	});
	await assert.rejects(loadAdminSettings(), /管理者/);
});
