<script setup lang="ts">
import { ref, onUnmounted } from 'vue';
import { withBase } from 'vitepress';
import { version } from '../../../../package.json';
import Flight from './Flight.vue';

const command = 'npm install emf-converter';
const notice = ref('');
let timer: ReturnType<typeof setTimeout>;
async function copyCommand() {
	try {
		await navigator.clipboard.writeText(command);
		notice.value = 'Copied!';
	} catch {
		notice.value = 'Select and copy the command manually.';
	}
	clearTimeout(timer);
	timer = setTimeout(() => { notice.value = ''; }, 2200);
}
onUnmounted(() => clearTimeout(timer));
</script>

<template>
	<section class="intro wrap">
		<div class="pitch">
			<a class="release" href="https://www.npmjs.com/package/emf-converter">
				<svg class="glyph" viewBox="0 0 24 24" aria-hidden="true">
					<path d="m12 2 9 5v10l-9 5-9-5V7zM3 7l9 5 9-5m-9 5v10M7.5 4.5l9 5" />
				</svg>
				v{{ version }}
			</a>
			<h1>EMF &amp; WMF<br />Converter</h1>
			<p>Convert Windows metafiles to PNG, JPEG, WebP, SVG or PDF in pure TypeScript. No runtime dependencies.</p>
			<div class="actions">
				<a class="action primary" href="#live-demo">
					<svg class="glyph" viewBox="0 0 24 24" aria-hidden="true"><path d="M6 4.8Q6 3 7.6 4L20 11q1.6 1 0 2L7.6 20Q6 21 6 19.2Z" /></svg>
					Try live demo
				</a>
				<a class="action" :href="withBase('/getting-started')">
					<svg class="glyph" viewBox="0 0 24 24" aria-hidden="true"><path d="M12 6C9 4 6 4 2 5v14q5-1.5 10 1 5-2.5 10-1V5c-4-1-7-1-10 1v14" /></svg>
					Get started
				</a>
			</div>
			<div class="install">
				<code>{{ command }}</code>
				<button type="button" aria-label="Copy install command" title="Copy install command" @click="copyCommand">
					<svg class="glyph" viewBox="0 0 24 24" aria-hidden="true">
						<path v-if="notice === 'Copied!'" d="m4 12 5 5L20 6" />
						<g v-else><rect x="8" y="8" width="13" height="13" rx="2" /><path d="M15 5V4q0-1-2-1H5Q3 3 3 5v8q0 2 2 2" /></g>
					</svg>
				</button>
				<small role="status">{{ notice }}</small>
			</div>
		</div>
		<Flight />
	</section>

	<section class="features" aria-label="Library features">
		<div class="wrap">
			<div>
				<svg class="glyph" viewBox="0 0 24 24" aria-hidden="true"><path d="m12 2 10 5-10 5L2 7zM2 12l10 5 10-5M2 17l10 5 10-5" /></svg>
				<h2>Five output formats</h2>
				<p>Export PNG, JPEG or WebP images, editable SVG or a vector PDF.</p>
			</div>
			<div>
				<svg class="glyph" viewBox="0 0 24 24" aria-hidden="true"><rect x="2" y="3.5" width="20" height="14" rx="2" /><path d="M8 21h8m-4 0v-3.5M6 8l3 2.5L6 13m6 0h4" /></svg>
				<h2>Browser and Node.js</h2>
				<p>Use one API in the browser, in Web Workers and in Node.js.</p>
			</div>
			<div>
				<svg class="glyph" viewBox="0 0 24 24" aria-hidden="true"><path d="m12 2 8.5 3v6c0 5-4 9-8.5 11C7.5 20 3.5 16 3.5 11V5zM8 12l3 3 5-6" /></svg>
				<h2>Tested against Windows</h2>
				<p>We compare PNG output with GDI and GDI+ renders pixel by pixel.</p>
			</div>
		</div>
	</section>
</template>

<style scoped>
.intro {
	display: grid;
	grid-template-columns: 48% 52%;
	align-items: center;
	padding-block: clamp(56px, 5.6vw, 94px);
}
.pitch { position: relative; z-index: 1; }
.release {
	display: inline-flex;
	align-items: center;
	gap: 6px;
	padding: 2px 10px;
	background: var(--vp-c-brand-soft);
	color: var(--vp-c-brand-1);
	border-radius: 20px;
	font-size: 13px;
	font-weight: 600;
}
.release svg { width: 15px; }
.release:hover { text-decoration: underline; }
h1 {
	font-size: clamp(54px, 6.4vw, 88px);
	letter-spacing: -.038em;
	line-height: 1.01;
	font-weight: 730;
	margin: 20px 0 22px;
}
.pitch p {
	text-wrap: balance;
	max-width: min(95%, 470px);
	font-size: clamp(17px, 1.45vw, 20px);
	letter-spacing: -.018em;
	line-height: 1.6;
}
.actions { display: flex; gap: 12px; margin: 30px 0 18px; }
.install {
	display: flex;
	align-items: center;
	position: relative;
	width: fit-content;
	padding-left: 15px;
	gap: 24px;
	background: var(--vp-c-bg-soft);
	border: 1px solid var(--vp-c-divider);
	border-radius: 10px;
	font-size: 14px;
}
.install code::before { content: '$ '; color: var(--vp-c-brand-1); }
.install button { padding: 13px; color: var(--vp-c-text-2); }
.install button:hover { color: var(--vp-c-brand-1); }
.install small { position: absolute; top: 100%; right: 0; color: var(--vp-c-brand-1); }
.features {
	border-block: 1px solid var(--vp-c-divider);
	background: var(--vp-c-bg-alt);
}
.features .wrap {
	display: grid;
	grid-template-columns: repeat(3, 1fr);
	padding-block: 44px;
}
.features .wrap > div {
	position: relative;
	padding-inline: clamp(24px, 3vw, 50px);
	border-left: 1px solid var(--vp-c-divider);
}
.features .wrap > div:first-child { padding-left: 0; border: none; }
.features .wrap > div:last-child { padding-right: 0; }
.features .glyph {
	float: left;
	background: var(--vp-c-brand-soft);
	color: var(--vp-c-brand-1);
	border-radius: 12px;
	width: 46px;
	padding: 11px;
}
.features h2, .features p { margin-left: 62px; }
.features h2 { font-size: 18px; letter-spacing: -.025em; line-height: 1.45; }
.features p { margin-top: 6px; font-size: 15px; }
@media (max-width: 1050px) {
	.features .glyph { float: none; margin-bottom: 14px; }
	.features h2, .features p { margin-left: 0; }
}
@media (min-width: 761px) and (max-width: 850px) {
	.actions .action { padding-inline: 13px; }
	.features h2 { font-size: 16px; }
}
@media (max-width: 760px) {
	.intro { grid-template-columns: 1fr; justify-items: center; text-align: center; gap: 46px; padding-block: 44px; }
	.pitch p { margin: auto; max-width: 445px; }
	.flight { width: min(100%, 440px); }
	.actions { justify-content: center; gap: 8px; }
	.install { margin: auto; gap: 8px; font-size: 13px; }
	h1 { font-size: clamp(45px, 12.8vw, 72px); }
	.features .wrap { grid-template-columns: 1fr; gap: 26px; max-width: 445px; }
	.features .wrap > div { border: none; padding: 0; }
	.features .glyph { float: left; }
	.features h2, .features p { margin-left: 62px; }
}
</style>
