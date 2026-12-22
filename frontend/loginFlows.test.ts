/*
 * SPDX-FileCopyrightText: Elythia-Network
 * SPDX-License-Identifier: AGPL-3.0-only
 */

// node --test frontend/loginFlows.test.ts

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { MAX_SSO_NAME_LENGTH, MAX_SSO_PROVIDERS, offeredSsoProviders, readLoginFlows } from './loginFlows.ts';

test('readLoginFlows finds password and SSO side by side', () => {
	assert.deepEqual(readLoginFlows([
		{ type: 'm.login.password' },
		{ type: 'm.login.sso', identity_providers: [{ id: 'oidc-a', name: 'A' }, { id: 'oidc-b', name: '' }, { id: 'oidc-a', name: 'dup' }] },
		{ type: 'm.login.token' },
	]), { password: true, sso: [{ id: 'oidc-a', name: 'A' }, { id: 'oidc-b', name: 'oidc-b' }], ssoType: 'sso', delegatedOidcPreferred: false });
});

test('readLoginFlows offers one SSO button when no identity provider is named, and reads m.login.cas', () => {
	assert.deepEqual(readLoginFlows([{ type: 'm.login.sso' }]), { password: false, sso: [], ssoType: 'sso', delegatedOidcPreferred: false });
	assert.deepEqual(readLoginFlows([{ type: 'm.login.cas' }]), { password: false, sso: [], ssoType: 'cas', delegatedOidcPreferred: false });
	assert.equal(readLoginFlows([{ type: 'm.login.cas' }, { type: 'm.login.sso' }]).ssoType, 'sso', 'sso wins when both are offered');
	assert.deepEqual(readLoginFlows([{ type: 'm.login.cas', identity_providers: [{ id: 'a', name: 'A' }] }]).sso, [], 'no identity provider on the CAS redirect');
	assert.deepEqual(readLoginFlows([{ type: 'm.login.sso', identity_providers: [null, { name: 'no id' }, { id: '' }, { id: 'blank', name: '  ' }] }]), { password: false, sso: [{ id: 'blank', name: 'blank' }], ssoType: 'sso', delegatedOidcPreferred: false });
});

test('readLoginFlows tells when neither is offered, and survives malformed input', () => {
	assert.deepEqual(readLoginFlows([{ type: 'm.login.token' }, null, 'x']), { password: false, sso: null, ssoType: 'sso', delegatedOidcPreferred: false });
	assert.deepEqual(readLoginFlows(undefined), { password: false, sso: null, ssoType: 'sso', delegatedOidcPreferred: false });
	assert.deepEqual(readLoginFlows({ type: 'm.login.password' }), { password: false, sso: null, ssoType: 'sso', delegatedOidcPreferred: false }, 'not a list');
});

test('readLoginFlows reads the delegated OIDC declaration of MSC3824, under both names', () => {
	// 安定名と不安定名のどちらでも読む。宣言は m.login.sso の flow 自身に付く
	assert.equal(readLoginFlows([{ type: 'm.login.sso', oauth_aware_preferred: true }]).delegatedOidcPreferred, true, 'stable name');
	assert.equal(readLoginFlows([{ type: 'm.login.sso', 'org.matrix.msc3824.delegated_oidc_compatibility': true }]).delegatedOidcPreferred, true, 'unstable name');
	// true でない値は宣言として数えない
	assert.equal(readLoginFlows([{ type: 'm.login.sso', oauth_aware_preferred: false }]).delegatedOidcPreferred, false);
	assert.equal(readLoginFlows([{ type: 'm.login.sso', oauth_aware_preferred: 'yes' }]).delegatedOidcPreferred, false, 'not a boolean');
	// m.login.cas には付かない (付けられても読まない)
	assert.equal(readLoginFlows([{ type: 'm.login.cas', oauth_aware_preferred: true }]).delegatedOidcPreferred, false, 'not on a CAS flow');
	// ほかの flow に付いていても読まない
	assert.equal(readLoginFlows([{ type: 'm.login.password', oauth_aware_preferred: true }]).delegatedOidcPreferred, false, 'not on a password flow');
});

test('offeredSsoProviders offers named identity providers also next to OAuth', () => {
	// Tuwunel の形: OAuth の委任先は homeserver 自身で、SSO の先に外部の IdP がある
	const { sso } = readLoginFlows([
		{ type: 'm.login.sso', identity_providers: [{ id: 'fedimtx', name: 'Fediverse' }, { id: 'oidc-b', name: 'B' }] },
	]);
	assert.deepEqual(offeredSsoProviders(true, sso), [{ id: 'fedimtx', name: 'Fediverse' }, { id: 'oidc-b', name: 'B' }]);
});

test('offeredSsoProviders keeps OAuth-only and SSO-only homeservers as they were', () => {
	assert.equal(offeredSsoProviders(true, null), null, 'no SSO offered');
	assert.deepEqual(offeredSsoProviders(false, [{ id: 'a', name: 'A' }]), [{ id: 'a', name: 'A' }], 'SSO only');
	assert.deepEqual(offeredSsoProviders(false, []), [], 'SSO only, no identity provider named: one button');
	assert.equal(offeredSsoProviders(false, null), null, 'neither offered');
});

test('offeredSsoProviders hides a bare SSO next to OAuth only when delegated OIDC is declared preferred', () => {
	// MAS の形: IdP を挙げない SSO は、行き先が OAuth と同じログインの画面になる
	const mas = readLoginFlows([{ type: 'm.login.sso', oauth_aware_preferred: true }]);
	assert.deepEqual(mas.sso, []);
	assert.equal(offeredSsoProviders(true, mas.sso, mas.delegatedOidcPreferred), null);
	const masUnstable = readLoginFlows([{ type: 'm.login.sso', 'org.matrix.msc3824.delegated_oidc_compatibility': true }]);
	assert.equal(offeredSsoProviders(true, masUnstable.sso, masUnstable.delegatedOidcPreferred), null, 'unstable name counts too');
	// 省略時 (宣言なし扱い) も隠さない
	assert.deepEqual(offeredSsoProviders(true, []), [], 'no declaration given: offered');
});

test('offeredSsoProviders offers a bare SSO next to OAuth as a rescue when no declaration is made', () => {
	// 宣言が無ければ、SSO の行き先が OAuth と同じとは限らない。OAuth の画面で
	// 完結しない homeserver で SSO が唯一の入口になる場合を締め出さない
	const flows = readLoginFlows([{ type: 'm.login.sso' }]);
	assert.equal(flows.delegatedOidcPreferred, false);
	assert.deepEqual(offeredSsoProviders(true, flows.sso, flows.delegatedOidcPreferred), []);
	// CAS も IdP を挙げない汎用の入口として同じ扱い (宣言は m.login.sso にしか付かない)
	const cas = readLoginFlows([{ type: 'm.login.cas' }]);
	assert.deepEqual(offeredSsoProviders(true, cas.sso, cas.delegatedOidcPreferred), [], 'CAS follows the bare-SSO treatment');
});

test('offeredSsoProviders offers named identity providers next to OAuth regardless of the declaration', () => {
	// Tuwunel の形: IdP を挙げる SSO は、宣言があってもなくても並べて出す
	for (const flow of [
		{ type: 'm.login.sso', identity_providers: [{ id: 'fedimtx', name: 'Fediverse' }] },
		{ type: 'm.login.sso', oauth_aware_preferred: true, identity_providers: [{ id: 'fedimtx', name: 'Fediverse' }] },
	]) {
		const { sso, delegatedOidcPreferred } = readLoginFlows([flow]);
		assert.deepEqual(offeredSsoProviders(true, sso, delegatedOidcPreferred), [{ id: 'fedimtx', name: 'Fediverse' }]);
	}
});

test('offeredSsoProviders leaves homeservers without OAuth as they were, declaration or not', () => {
	const mas = readLoginFlows([{ type: 'm.login.sso', oauth_aware_preferred: true }]);
	assert.deepEqual(offeredSsoProviders(false, mas.sso, mas.delegatedOidcPreferred), [], 'declaration without OAuth metadata: SSO still offered');
	assert.equal(offeredSsoProviders(false, null, true), null);
});

test('offeredSsoProviders keeps the caps when SSO is offered next to OAuth', () => {
	const many = Array.from({ length: 5000 }, (_, i) => ({ id: `idp-${i}`, name: 'x'.repeat(1000) }));
	const offered = offeredSsoProviders(true, readLoginFlows([{ type: 'm.login.sso', identity_providers: many }]).sso);
	assert.equal(offered?.length, MAX_SSO_PROVIDERS);
	assert.equal(offered?.[0].name.length, MAX_SSO_NAME_LENGTH);
});

test('readLoginFlows caps what a homeserver can make the form draw', () => {
	const many = Array.from({ length: 5000 }, (_, i) => ({ id: `idp-${i}`, name: 'x'.repeat(1000) }));
	const { sso } = readLoginFlows([{ type: 'm.login.sso', identity_providers: [{ id: 'idp-0', name: 'first' }, ...many] }]);
	assert.equal(sso?.length, MAX_SSO_PROVIDERS);
	assert.deepEqual(sso?.[0], { id: 'idp-0', name: 'first' }, 'a duplicate does not take a place');
	assert.equal(sso?.[1].id, 'idp-1');
	assert.equal(sso?.[1].name.length, MAX_SSO_NAME_LENGTH);
});
