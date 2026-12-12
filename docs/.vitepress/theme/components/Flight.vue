<script setup lang="ts">
import { ref } from 'vue';
import { faces, joints } from './flight';

const split = ref(48);
const interacted = ref(false);
</script>

<template>
	<div class="flight" :class="{ reveal: !interacted }" :style="{ '--split': split + '%' }">
		<svg viewBox="0 0 600 480" aria-hidden="true">
			<g class="guides">
				<path d="M8 27H186M31 5V135M5 450H198M41 339V472M16 61L346 255M20 462L342 265M158 45V264M0 205H270M381 20H438M400 5V163M557 144H600M588 118V166" />
			</g>
			<g class="drawing">
				<polygon v-for="([, points], i) in faces" :key="points" :points="points"
					:fill="i % 3 === 0 ? 'var(--wash)' : 'var(--paper)'" />
				<rect v-for="[x, y] in joints" :key="x + ',' + y" :x="x - 2.6" :y="y - 2.6" width="5.2" height="5.2" />
			</g>
			<g class="folds">
				<polygon v-for="[color, points] in faces" :key="points" :points="points" :fill="color" :stroke="color" stroke-width=".8" stroke-linejoin="round" />
			</g>
		</svg>
		<span class="divider" aria-hidden="true">
			<span>
				<svg viewBox="0 0 24 24"><path d="m9 8-4 4 4 4m6-8 4 4-4 4" /></svg>
			</span>
		</span>
		<input type="range" min="0" max="100" v-model.number="split"
			aria-label="Compare the wireframe and full-colour hummingbird"
			:aria-valuetext="split + '% wireframe'"
			@pointerdown="interacted = true" @keydown="interacted = true" @input="interacted = true" />
	</div>
</template>

<style scoped>
@property --split {
	syntax: '<percentage>';
	inherits: true;
	initial-value: 48%;
}
.flight {
	--paper: #f5f9ff;
	--wash: #e5eeff;
	--pen: #487eff;
	position: relative;
	isolation: isolate;
	user-select: none;
}
.dark .flight {
	--paper: #142141;
	--wash: #1b305e;
	--pen: #81aaff;
}
.flight::before {
	content: '';
	position: absolute;
	inset: -14% -12%;
	z-index: -1;
	background: radial-gradient(circle, var(--pen) 1px, transparent 1.2px) center / 19px 19px;
	mask-image: radial-gradient(ellipse, #000 30%, transparent 72%);
	opacity: .32;
}
svg { display: block; width: 100%; }
.guides {
	fill: none;
	stroke: var(--pen);
	opacity: .55;
	stroke-dasharray: 4 5;
}
.drawing {
	clip-path: inset(0 calc(100% - var(--split)) 0 0);
	stroke: var(--pen);
	stroke-width: 1.25;
	stroke-linejoin: round;
	fill: var(--vp-c-bg);
}
.folds { clip-path: inset(0 0 0 var(--split)); }
.divider {
	position: absolute;
	inset: 0 auto 0 var(--split);
	width: 2px;
	transform: translateX(-50%);
	background: linear-gradient(transparent, #4575ff 9% 91%, transparent);
}
.divider span {
	display: grid;
	place-items: center;
	position: absolute;
	inset: 50% auto auto 50%;
	transform: translate(-50%, -50%);
	width: 42px;
	height: 42px;
	border-radius: 50%;
	background: white;
	border: 1px solid #c1d4ff;
	box-shadow: 0 3px 14px #193da637;
	transition: scale .2s;
	transform-origin: 0 0;
}
.divider svg {
	width: 26px;
	fill: none;
	stroke: #265bff;
	stroke-width: 2;
	stroke-linecap: round;
	stroke-linejoin: round;
}
input {
	position: absolute;
	inset: 0;
	width: 100%;
	height: 100%;
	opacity: 0;
	cursor: ew-resize;
	touch-action: pan-y;
}
.flight:hover .divider span { scale: 1.1; }
.flight:focus-within .divider span { outline: 3px solid var(--pen); }
@media (prefers-reduced-motion: no-preference) {
	.reveal { animation: unfold 1.85s cubic-bezier(.22,.68,.25,1) both; }
	.reveal > svg { animation: lift 1.85s ease-out both; }
	@keyframes lift {
		from { transform: translate(-3%, 5%) rotate(4deg); }
		60% { transform: translate(0, -1%) rotate(-1deg); }
	}
	@keyframes unfold {
		0% { --split: 93%; }
		68% { --split: 40%; }
		100% { --split: 48%; }
	}
}
</style>
