<!--
SPDX-FileCopyrightText: Elythia-Network
SPDX-License-Identifier: AGPL-3.0-only
-->

<!--
	どの画面にも出る帯 (本体の app:banner) に、通話中であることを出す
	(Elythia-Network/elythia#4494)。Matrix の画面を開いている間は、そちらに出ているので
	出さない。**起動のときに全員が読み込むので、SDK を import しない** (callState だけ)。
-->
<template>
<div v-if="callState.call != null && !callState.pageOpen && callState.callScreens === 0" :class="$style.root" data-testid="matrix-call-banner">
	<i class="ti ti-phone-call"></i>
	<span :class="$style.name">通話中: {{ callState.roomName }}</span>
	<span v-if="callState.probablyLeft" :class="$style.warn">homeserverとつながらないため、ほかの人からは退出したように見えています</span>
	<MkA to="/plugin/matrix/call" :class="$style.open" data-testid="matrix-call-banner-open">通話の画面を開く</MkA>
	<MkButton small danger :disabled="callState.busy" @click="leaveCall">退出する</MkButton>
</div>
</template>

<script lang="ts" setup>
import { MkA, MkButton } from '@/plugin-api.js';
import { callState, leaveCall } from './callState.js';
</script>

<style lang="scss" module>
.root {
	display: flex;
	flex-wrap: wrap;
	align-items: center;
	gap: 8px;
	padding: 6px 12px;
	font-size: 0.9em;
	background: var(--MI_THEME-accentedBg);
	color: var(--MI_THEME-fg);
}

.name {
	font-weight: bold;
	overflow-wrap: anywhere;
}

.warn {
	color: var(--MI_THEME-error);
}

.open {
	color: var(--MI_THEME-accent);
}
</style>
