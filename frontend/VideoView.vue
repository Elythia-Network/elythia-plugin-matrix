<!--
SPDX-FileCopyrightText: Elythia-Network
SPDX-License-Identifier: AGPL-3.0-only
-->

<!--
	通話の映像を1つ流す (Elythia-Network/elythia#4492)。音声は別の要素で鳴らしているので、
	ここでは鳴らさない (muted)。
-->
<template>
<video ref="el" :class="[$style.video, { [$style.mirror]: mirror }]" autoplay playsinline muted></video>
</template>

<script lang="ts" setup>
import { onBeforeUnmount, onMounted, ref, watch } from 'vue';

const props = defineProps<{
	track: MediaStreamTrack;
	/** Flips the picture, for our own camera (as in a mirror). */
	mirror?: boolean;
}>();

const el = ref<HTMLVideoElement | null>(null);

function show(): void {
	const v = el.value;
	if (v == null) return;
	const current = v.srcObject instanceof MediaStream ? v.srcObject.getVideoTracks()[0] : undefined;
	if (current === props.track) return;
	v.srcObject = new MediaStream([props.track]);
	// 自動再生が止められても、映像は muted なので通常は流れる。流れなければ黙って待つ
	v.play().catch(() => {});
}

onMounted(show);
watch(() => props.track, show);
onBeforeUnmount(() => {
	if (el.value != null) el.value.srcObject = null;
});
</script>

<style lang="scss" module>
.video {
	width: 100%;
	height: 100%;
	object-fit: contain;
	background: #000;
	border-radius: 8px;
}

.mirror {
	transform: scaleX(-1);
}
</style>
