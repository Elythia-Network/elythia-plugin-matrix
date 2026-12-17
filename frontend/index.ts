/*
 * SPDX-FileCopyrightText: Elythia-Network
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { defineAsyncComponent } from 'vue';
import { definePlugin } from '@/plugin-api.js';

// **入口には、ページの登録とナビの項目だけを置く。** この入口は、Matrix を使わない
// 利用者も含めて全員が起動のときに読み込む。SDK と画面は、ページを開いたときに
// 初めて読み込む (Elythia-Network/elythia#4478)。
export default definePlugin({
	name: 'matrix',
	pages: [
		{
			path: '/',
			component: defineAsyncComponent(() => import('./MatrixPage.vue')),
			navTitle: 'Matrix',
			navIcon: 'ti ti-messages',
		},
		{
			// OAuth のログインから戻る先。ナビには出さない
			path: '/callback',
			component: defineAsyncComponent(() => import('./CallbackPage.vue')),
		},
	],
	// 起動のときにすることは無い。同期は Matrix の画面を開いてから始める
	setup() {},
});
