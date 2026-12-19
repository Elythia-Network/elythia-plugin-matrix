/*
 * SPDX-FileCopyrightText: Elythia-Network
 * SPDX-License-Identifier: AGPL-3.0-only
 */

// node --test frontend/serverConfig.test.ts

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { initServerConfig, loadDefaultHomeserver, readDefaultHomeserver, shouldFillDefault } from './serverConfig.ts';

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
