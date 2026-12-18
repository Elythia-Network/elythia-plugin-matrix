<!--
SPDX-FileCopyrightText: Elythia-Network
SPDX-License-Identifier: AGPL-3.0-only
-->

<template>
<PageWithHeader>
	<div :class="$style.root">
		<LoginForm v-if="phase === 'login'" @loggedIn="onLoggedIn"/>
		<div v-else-if="phase === 'locked'" class="_gaps_s" :class="$style.message">
			<div>Matrixは、ほかのタブで開いています。同時に使えるのは1つのタブだけです。</div>
			<div class="_buttons">
				<MkButton @click="start">このタブで開き直す</MkButton>
			</div>
		</div>
		<div v-else-if="phase === 'error'" class="_gaps_s" :class="$style.message">
			<div>{{ errorMessage }}</div>
			<div class="_buttons">
				<MkButton @click="start">やり直す</MkButton>
				<MkButton danger @click="forget">ログアウトする</MkButton>
			</div>
		</div>
		<MkLoading v-else-if="phase === 'starting' || client == null"/>
		<ClientView v-else :client="client" @logout="logout"/>
	</div>
</PageWithHeader>
</template>

<script lang="ts" setup>
import { onBeforeUnmount, onMounted, ref, shallowRef } from 'vue';
import { HttpApiEvent } from 'matrix-js-sdk';
import type { MatrixClient } from 'matrix-js-sdk';
import { MkButton, MkLoading, PageWithHeader, definePage } from '@/plugin-api.js';
import { acquireTabLock, logoutMatrixClient, startMatrixClient } from './client.js';
import { clearSession, loadSession, saveSession } from './session.js';
import { deleteLocalStores } from './stores.js';
import type { MatrixSession } from './session.js';
import LoginForm from './LoginForm.vue';
import ClientView from './ClientView.vue';

definePage(() => ({ title: 'Matrix', icon: 'ti ti-messages', needWideArea: true }));

type Phase = 'login' | 'locked' | 'starting' | 'ready' | 'error';

const phase = ref<Phase>(loadSession() == null ? 'login' : 'starting');
const errorMessage = ref('');
const client = shallowRef<MatrixClient | null>(null);
let release: (() => void) | null = null;
let unmounted = false;

function stop(): void {
	client.value?.stopClient();
	client.value = null;
	release?.();
	release = null;
}

async function start(): Promise<void> {
	stop();
	const session = loadSession();
	if (session == null) {
		phase.value = 'login';
		return;
	}
	phase.value = 'starting';
	try {
		const r = await acquireTabLock();
		if (unmounted) {
			r?.();
			return;
		}
		if (r == null) {
			phase.value = 'locked';
			return;
		}
		release = r;
		const c = await startMatrixClient(session);
		if (unmounted) {
			c.stopClient();
			stop();
			return;
		}
		// トークンが失効した (別の端末でログアウトした、更新に失敗したなど)
		c.on(HttpApiEvent.SessionLoggedOut, () => {
			forget();
		});
		client.value = c;
		phase.value = 'ready';
	} catch (err) {
		stop();
		errorMessage.value = `Matrixに接続できませんでした: ${err instanceof Error ? err.message : String(err)}`;
		phase.value = 'error';
	}
}

async function onLoggedIn(session: MatrixSession): Promise<void> {
	// 前のログインの保存 (別の端末の鍵) が残っていると、暗号を始められない
	await deleteLocalStores(session.userId);
	saveSession(session);
	void start();
}

async function logout(): Promise<void> {
	const c = client.value;
	if (c == null) return;
	client.value = null;
	phase.value = 'starting';
	await logoutMatrixClient(c);
	stop();
	phase.value = 'login';
}

function forget(): void {
	const userId = loadSession()?.userId;
	stop();
	clearSession();
	// 使えなくなった端末の同期の結果と鍵も消す
	if (userId != null) void deleteLocalStores(userId);
	phase.value = 'login';
}

onMounted(() => {
	if (phase.value === 'starting') void start();
});

// **同期は、この画面を開いている間だけ行う。** 画面を離れたら止め、タブの排他も
// 手放す (Elythia-Network/elythia#4478)。
onBeforeUnmount(() => {
	unmounted = true;
	stop();
});
</script>

<style lang="scss" module>
.root {
	padding: 16px;
	max-width: 1100px;
	margin: 0 auto;
}

.message {
	padding: 24px 0;
	text-align: center;
}
</style>
