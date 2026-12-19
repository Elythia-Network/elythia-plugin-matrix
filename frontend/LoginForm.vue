<!--
SPDX-FileCopyrightText: Elythia-Network
SPDX-License-Identifier: AGPL-3.0-only
-->

<template>
<div class="_gaps_m" :class="$style.root">
	<div :class="$style.note">
		使っているMatrixのhomeserverのアドレスを入れてください(例: matrix.org)。ログインの情報はこのブラウザにだけ保存し、Elythiaのサーバーには送りません。
	</div>
	<MkInput v-model="address" type="text" placeholder="matrix.org" :disabled="busy" @enter="find">
		<template #label>homeserver</template>
	</MkInput>
	<div class="_buttons">
		<MkButton primary :disabled="busy || address.trim() === ''" @click="find">次へ</MkButton>
	</div>

	<template v-if="methods != null && baseUrl != null">
		<div :class="$style.note">{{ baseUrl }}</div>
		<!-- OAuth とパスワードの両方があれば、両方を出す (#8) -->
		<div v-if="methods.oauth != null" class="_buttons">
			<MkButton primary :disabled="busy" @click="oauth">{{ hostOf(baseUrl) }}でログインする</MkButton>
		</div>
		<div v-if="methods.sso != null" class="_buttons" data-testid="matrix-login-sso">
			<MkButton v-if="methods.sso.length === 0" primary :disabled="busy" @click="sso(null)">{{ hostOf(baseUrl) }}でログインする</MkButton>
			<MkButton v-for="idp in methods.sso" :key="idp.id" :disabled="busy" @click="sso(idp.id)">{{ idp.name }}でログインする</MkButton>
		</div>
		<div v-if="methods.password && (methods.oauth != null || methods.sso != null)" :class="$style.note">または、パスワードでログインする</div>
		<form v-if="methods.password" class="_gaps_s" @submit.prevent="password">
			<MkInput v-model="user" type="text" autocomplete="username" :disabled="busy">
				<template #label>ユーザー名</template>
			</MkInput>
			<MkInput v-model="pass" type="password" autocomplete="current-password" :disabled="busy">
				<template #label>パスワード</template>
			</MkInput>
			<div class="_buttons">
				<MkButton primary type="submit" :disabled="busy || user === '' || pass === ''">ログインする</MkButton>
			</div>
		</form>
		<div v-if="methods.oauth == null && methods.sso == null && !methods.password" :class="$style.error">このhomeserverは、使えるログインの方法を提供していません。</div>
	</template>

	<div v-if="error !== ''" :class="$style.error">{{ error }}</div>
</div>
</template>

<script lang="ts" setup>
import { onMounted, onUnmounted, ref } from 'vue';
import { MkButton, MkInput } from '@/plugin-api.js';
import { discoverHomeserver, getLoginMethods, passwordLogin, startOAuthLogin, startSsoLogin } from './auth.js';
import type { LoginMethods } from './auth.js';
import { takePendingSso } from './session.js';
import type { MatrixSession } from './session.js';

const emit = defineEmits<{
	(ev: 'loggedIn', session: MatrixSession): void;
}>();

const address = ref('');
const baseUrl = ref<string | null>(null);
const methods = ref<LoginMethods | null>(null);
const user = ref('');
const pass = ref('');
const busy = ref(false);
const error = ref('');

// ログインの画面に戻ってきたら、途中でやめた SSO のログインは捨てる。戻るボタンで
// bfcache から戻ったときは、移動の前の busy のままなので、操作できるように戻す
function onPageShow(ev: PageTransitionEvent): void {
	if (!ev.persisted) return;
	takePendingSso();
	busy.value = false;
}

onMounted(() => {
	takePendingSso();
	window.addEventListener('pageshow', onPageShow);
});

onUnmounted(() => {
	window.removeEventListener('pageshow', onPageShow);
});

function message(err: unknown): string {
	return err instanceof Error ? err.message : String(err);
}

function hostOf(url: string): string {
	return new URL(url).host;
}

async function run(fn: () => Promise<void>): Promise<void> {
	busy.value = true;
	error.value = '';
	try {
		await fn();
	} catch (err) {
		error.value = message(err);
	} finally {
		busy.value = false;
	}
}

function find(): Promise<void> {
	return run(async () => {
		methods.value = null;
		baseUrl.value = null;
		const url = await discoverHomeserver(address.value);
		const m = await getLoginMethods(url);
		baseUrl.value = url;
		methods.value = m;
	});
}

function oauth(): Promise<void> {
	return run(async () => {
		if (baseUrl.value == null || methods.value?.oauth == null) return;
		await startOAuthLogin(baseUrl.value, methods.value.oauth);
	});
}

function sso(idp: string | null): Promise<void> {
	return run(async () => {
		if (baseUrl.value == null) return;
		await startSsoLogin(baseUrl.value, idp, methods.value?.ssoType);
	});
}

function password(): Promise<void> {
	return run(async () => {
		if (baseUrl.value == null) return;
		const session = await passwordLogin(baseUrl.value, user.value, pass.value);
		pass.value = '';
		emit('loggedIn', session);
	});
}
</script>

<style lang="scss" module>
.root {
	max-width: 480px;
	margin: 0 auto;
	padding: 24px 0;
}

.note {
	font-size: 0.9em;
	opacity: 0.8;
}

.error {
	color: var(--MI_THEME-error);
}
</style>
