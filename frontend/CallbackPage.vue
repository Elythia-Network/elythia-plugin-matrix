<!--
SPDX-FileCopyrightText: Elythia-Network
SPDX-License-Identifier: AGPL-3.0-only
-->

<template>
<PageWithHeader>
	<div :class="$style.root" class="_gaps_s">
		<template v-if="error === ''">
			<MkLoading/>
			<div>ログインしています...</div>
		</template>
		<template v-else>
			<div :class="$style.error">{{ error }}</div>
			<div class="_buttons">
				<MkButton @click="back">戻る</MkButton>
			</div>
		</template>
	</div>
</PageWithHeader>
</template>

<script lang="ts" setup>
import { onMounted, ref } from 'vue';
import { MkButton, MkLoading, PageWithHeader, definePage } from '@/plugin-api.js';
import { completeOAuthLogin, completeSsoLogin, isSsoCallback, parseCallback } from './auth.js';
import { saveSession } from './session.js';
import { deleteLocalStores } from './stores.js';

definePage(() => ({ title: 'Matrix', icon: 'ti ti-messages' }));

const error = ref('');

function back(): void {
	window.location.replace('/plugin/matrix');
}

onMounted(async () => {
	// code と loginToken は 1 回しか使えない。URL に残すと、履歴や再読み込みから漏れる
	const href = window.location.href;
	window.history.replaceState(null, '', window.location.pathname);
	try {
		// 旧来の SSO は loginToken を query で返す。OAuth は fragment で code を返す
		const session = isSsoCallback(href) ? await completeSsoLogin(href) : await completeOAuthLogin(parseCallback(href));
		// 前のログインの保存 (別の端末の鍵) が残っていると、暗号を始められない
		await deleteLocalStores(session.userId);
		saveSession(session);
		// 画面を作り直して、ログインした状態から始める
		window.location.replace('/plugin/matrix');
	} catch (err) {
		error.value = err instanceof Error ? err.message : String(err);
	}
});
</script>

<style lang="scss" module>
.root {
	padding: 32px 16px;
	text-align: center;
}

.error {
	color: var(--MI_THEME-error);
}
</style>
