<!--
SPDX-FileCopyrightText: Elythia-Network
SPDX-License-Identifier: AGPL-3.0-only
-->

<template>
<PageWithHeader>
	<div class="_gaps_m" :class="$style.root">
		<MkLoading v-if="settings == null && error === ''"/>
		<template v-else-if="settings != null">
			<MkInput v-model="value" type="text" placeholder="matrix.example" :disabled="busy" data-testid="matrix-admin-homeserver">
				<template #label>勧めるhomeserver</template>
				<template #caption>ログインの画面の欄に、最初から入れておくhomeserverです。サーバー名(matrix.example)か、httpsのURLを書きます。空にすると、何も入れません。</template>
			</MkInput>
			<div :class="$style.note" data-testid="matrix-admin-homeserver-source">{{ source }}</div>
			<div class="_buttons">
				<MkButton primary :disabled="busy" @click="save">保存する</MkButton>
				<MkButton v-if="settings.defaultHomeserver != null" :disabled="busy" @click="reset">設定ファイルの値に戻す</MkButton>
			</div>
			<div v-if="done !== ''" :class="$style.note">{{ done }}</div>
		</template>
		<div v-if="error !== ''" :class="$style.error">{{ error }}</div>
	</div>
</PageWithHeader>
</template>

<script lang="ts" setup>
import { computed, onMounted, ref } from 'vue';
import { MkButton, MkInput, MkLoading, PageWithHeader, definePage } from '@/plugin-api.js';
import { loadAdminSettings, resetDefaultHomeserver, saveDefaultHomeserver } from './serverConfig.js';
import type { AdminSettings } from './serverConfig.js';

definePage(() => ({ title: 'Matrix', icon: 'ti ti-messages' }));

const settings = ref<AdminSettings | null>(null);
const value = ref('');
const busy = ref(false);
const error = ref('');
const done = ref('');

const source = computed(() => {
	const s = settings.value;
	if (s == null) return '';
	if (s.defaultHomeserver === '') return 'いまは、この画面で「何も勧めない」と保存しています。';
	if (s.defaultHomeserver != null) return 'いまは、この画面で保存した値を使っています。';
	if (s.configDefaultHomeserver != null) return `いまは、設定ファイル(plugins.matrix.defaultHomeserver)の値「${s.configDefaultHomeserver}」を使っています。`;
	return 'いまは、どのhomeserverも勧めていません。';
});

function message(err: unknown): string {
	return err instanceof Error ? err.message : String((err as { message?: unknown } | null)?.message ?? err);
}

async function load(): Promise<void> {
	const s = await loadAdminSettings();
	settings.value = s;
	value.value = s.defaultHomeserver ?? s.configDefaultHomeserver ?? '';
}

async function run(fn: () => Promise<void>, doneMessage: string): Promise<void> {
	busy.value = true;
	error.value = '';
	done.value = '';
	try {
		await fn();
		await load();
		done.value = doneMessage;
	} catch (err) {
		error.value = message(err);
	} finally {
		busy.value = false;
	}
}

function save(): Promise<void> {
	return run(() => saveDefaultHomeserver(value.value.trim()), '保存しました。次にログインの画面を開いたときから使われます。');
}

function reset(): Promise<void> {
	return run(resetDefaultHomeserver, '設定ファイルの値に戻しました。');
}

onMounted(async () => {
	try {
		await load();
	} catch (err) {
		// 管理者でないときもここに来る。サーバーが返した理由を出す
		error.value = message(err);
	}
});
</script>

<style lang="scss" module>
.root {
	max-width: 600px;
	margin: 0 auto;
	padding: 24px 16px;
}

.note {
	font-size: 0.9em;
	opacity: 0.8;
}

.error {
	color: var(--MI_THEME-error);
}
</style>
