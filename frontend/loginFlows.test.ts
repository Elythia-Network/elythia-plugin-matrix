/*
 * SPDX-FileCopyrightText: Elythia-Network
 * SPDX-License-Identifier: AGPL-3.0-only
 */

// node --test frontend/loginFlows.test.ts

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { MAX_SSO_NAME_LENGTH, MAX_SSO_PROVIDERS, readLoginFlows } from './loginFlows.ts';

test('readLoginFlows finds password and SSO side by side', () => {
	assert.deepEqual(readLoginFlows([
		{ type: 'm.login.password' },
		{ type: 'm.login.sso', identity_providers: [{ id: 'oidc-a', name: 'A' }, { id: 'oidc-b', name: '' }, { id: 'oidc-a', name: 'dup' }] },
		{ type: 'm.login.token' },
	]), { password: true, sso: [{ id: 'oidc-a', name: 'A' }, { id: 'oidc-b', name: 'oidc-b' }], ssoType: 'sso' });
});

test('readLoginFlows offers one SSO button when no identity provider is named, and reads m.login.cas', () => {
	assert.deepEqual(readLoginFlows([{ type: 'm.login.sso' }]), { password: false, sso: [], ssoType: 'sso' });
	assert.deepEqual(readLoginFlows([{ type: 'm.login.cas' }]), { password: false, sso: [], ssoType: 'cas' });
	assert.equal(readLoginFlows([{ type: 'm.login.cas' }, { type: 'm.login.sso' }]).ssoType, 'sso', 'sso wins when both are offered');
	assert.deepEqual(readLoginFlows([{ type: 'm.login.cas', identity_providers: [{ id: 'a', name: 'A' }] }]).sso, [], 'no identity provider on the CAS redirect');
	assert.deepEqual(readLoginFlows([{ type: 'm.login.sso', identity_providers: [null, { name: 'no id' }, { id: '' }, { id: 'blank', name: '  ' }] }]), { password: false, sso: [{ id: 'blank', name: 'blank' }], ssoType: 'sso' });
});

test('readLoginFlows tells when neither is offered, and survives malformed input', () => {
	assert.deepEqual(readLoginFlows([{ type: 'm.login.token' }, null, 'x']), { password: false, sso: null, ssoType: 'sso' });
	assert.deepEqual(readLoginFlows(undefined), { password: false, sso: null, ssoType: 'sso' });
	assert.deepEqual(readLoginFlows({ type: 'm.login.password' }), { password: false, sso: null, ssoType: 'sso' }, 'not a list');
});

test('readLoginFlows caps what a homeserver can make the form draw', () => {
	const many = Array.from({ length: 5000 }, (_, i) => ({ id: `idp-${i}`, name: 'x'.repeat(1000) }));
	const { sso } = readLoginFlows([{ type: 'm.login.sso', identity_providers: [{ id: 'idp-0', name: 'first' }, ...many] }]);
	assert.equal(sso?.length, MAX_SSO_PROVIDERS);
	assert.deepEqual(sso?.[0], { id: 'idp-0', name: 'first' }, 'a duplicate does not take a place');
	assert.equal(sso?.[1].id, 'idp-1');
	assert.equal(sso?.[1].name.length, MAX_SSO_NAME_LENGTH);
});
