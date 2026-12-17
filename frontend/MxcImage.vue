<!--
SPDX-FileCopyrightText: Elythia-Network
SPDX-License-Identifier: AGPL-3.0-only
-->

<template>
<img v-if="src != null" :src="src" :alt="alt" :class="$style.img" loading="lazy"/>
<div v-else-if="failed" :class="$style.failed">画像を読み込めませんでした</div>
<div v-else :class="$style.placeholder"></div>
</template>

<script lang="ts" setup>
import { onBeforeUnmount, ref, watch } from 'vue';
import type { MatrixClient } from 'matrix-js-sdk';

// **認証付きのメディアは、fetch で取って blob の URL にする。** homeserver のメディアは
// Authorization のヘッダーが要り (MSC3916)、<img> の src に直接書けない。blob: に
// すると、CSP の img-src に homeserver を足さずに済む。

const props = defineProps<{
	client: MatrixClient;
	mxc: string;
	alt?: string;
	width?: number;
	height?: number;
}>();

const src = ref<string | null>(null);
const failed = ref(false);
let controller: AbortController | null = null;

function revoke(): void {
	if (src.value != null) URL.revokeObjectURL(src.value);
	src.value = null;
}

async function load(): Promise<void> {
	controller?.abort();
	revoke();
	failed.value = false;
	const c = new AbortController();
	controller = c;
	const url = props.client.mxcUrlToHttp(props.mxc, props.width, props.height, 'scale', false, true, true);
	if (url == null) {
		failed.value = true;
		return;
	}
	try {
		const res = await window.fetch(url, {
			headers: { Authorization: `Bearer ${props.client.getAccessToken() ?? ''}` },
			signal: c.signal,
		});
		if (!res.ok) throw new Error(String(res.status));
		const blob = await res.blob();
		if (c.signal.aborted) return;
		src.value = URL.createObjectURL(blob);
	} catch {
		if (!c.signal.aborted) failed.value = true;
	}
}

watch(() => props.mxc, () => void load(), { immediate: true });

onBeforeUnmount(() => {
	controller?.abort();
	revoke();
});
</script>

<style lang="scss" module>
.img {
	display: block;
	max-width: min(100%, 360px);
	max-height: 360px;
	border-radius: 8px;
}

.placeholder {
	width: 120px;
	height: 80px;
	border-radius: 8px;
	background: var(--MI_THEME-buttonBg);
}

.failed {
	font-size: 0.85em;
	opacity: 0.7;
}
</style>
