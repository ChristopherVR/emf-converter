<script setup lang="ts">
import { onUnmounted, ref, watch } from 'vue';
import { withBase } from 'vitepress';

const formats = ['PNG', 'JPEG', 'WebP', 'SVG', 'PDF'] as const;
type Format = (typeof formats)[number];
interface Result {
	preview: string;
	download: string;
	name: string;
	jsx: string | null;
}

const selectedFile = ref<File | null>(null);
const format = ref<Format>('PNG');
const quality = ref(92);
const dragging = ref(false);
const busy = ref(false);
const status = ref('');
const result = ref<Result | null>(null);
let request = 0;

function formatBytes(bytes: number): string {
	if (bytes < 1024) {
		return `${bytes} B`;
	}
	const kb = bytes / 1024;
	if (kb < 1024) {
		return `${kb.toFixed(1)} KB`;
	}
	return `${(kb / 1024).toFixed(2)} MB`;
}

/** PascalCase component name derived from the file name. */
function componentNameFor(fileName: string): string {
	const base = baseName(fileName).replace(/[^a-zA-Z0-9]+(.)?/g, (_m, c: string | undefined) =>
		(c ?? '').toUpperCase(),
	);
	const name = base.charAt(0).toUpperCase() + base.slice(1);
	return /^[A-Z]/.test(name) ? name : `Metafile${name}`;
}

function baseName(fileName: string): string {
	return fileName.replace(/\.[^.]+$/, '');
}

function clearResult() {
	if (result.value?.download.startsWith('blob:')) URL.revokeObjectURL(result.value.download);
	result.value = null;
}

onUnmounted(() => {
	request++;
	clearResult();
});

// A new file or output setting can supersede a conversion still in progress.
async function convert(file: File | null) {
	const id = ++request;
	selectedFile.value = file;
	clearResult();
	busy.value = true;
	status.value = file ? 'Converting…' : 'Loading sample…';
	try {
		if (!file) {
			const response = await fetch(withBase('/hummingbird.wmf'));
			if (!response.ok) throw new Error('Could not load the sample. Try again or choose a file.');
			file = new File([await response.blob()], 'hummingbird.wmf');
		}
		if (id !== request) return;
		selectedFile.value = file;
		const [lib, buffer] = await Promise.all([import('../../../../src/index'), file.arrayBuffer()]);
		if (id !== request) return;

		const target = format.value;
		const start = performance.now();
		let preview: string | null;
		let pdf: Uint8Array | null = null;
		let jsx: string | null = null;
		if (target === 'SVG' || target === 'PDF') {
			const tree = await lib.convertMetafileToSvgTree(buffer, { includeSize: true });
			preview = tree ? lib.svgTreeToDataUrl(tree) : null;
			if (tree && target === 'SVG') {
				jsx = lib.svgTreeToJsx(tree, { componentName: componentNameFor(file.name) });
			}
			if (tree && target === 'PDF') pdf = await lib.svgTreeToPdf(tree);
		} else if (target === 'JPEG') {
			preview = await lib.convertMetafileToJpegDataUrl(buffer, { quality: quality.value / 100 });
		} else if (target === 'WebP') {
			preview = await lib.convertMetafileToWebpDataUrl(buffer);
		} else {
			preview = await lib.convertMetafileToDataUrl(buffer);
		}
		if (id !== request) return;
		if (!preview || (target === 'PDF' && !pdf)) {
			throw new Error('Could not convert this file. Try another EMF or WMF file.');
		}

		const extension = target === 'JPEG' ? 'jpg' : target.toLowerCase();
		result.value = {
			preview,
			download: pdf ? URL.createObjectURL(new Blob([pdf.slice()], { type: 'application/pdf' })) : preview,
			name: `${baseName(file.name)}.${extension}`,
			jsx,
		};
		status.value = `Converted to ${target} in ${(performance.now() - start).toFixed(1)} ms.`;
	} catch (err) {
		if (id === request) status.value = err instanceof Error ? err.message : String(err);
	} finally {
		if (id === request) busy.value = false;
	}
}

function choose(input: HTMLInputElement) {
	const file = input.files?.[0];
	if (file) void convert(file);
	input.value = '';
}

function onDrop(event: DragEvent) {
	dragging.value = false;
	const file = event.dataTransfer?.files[0];
	if (file) void convert(file);
}

async function copyJsx() {
	if (!result.value?.jsx) return;
	try {
		await navigator.clipboard.writeText(result.value.jsx);
		status.value = 'TSX component copied.';
	} catch {
		status.value = 'The browser denied clipboard access.';
	}
}

watch([format, quality], () => {
	if (selectedFile.value) void convert(selectedFile.value);
});
</script>

<template>
	<section id="live-demo" class="wrap demo">
		<header>
			<h2>Live demo</h2>
			<p>
				<svg class="glyph" viewBox="0 0 24 24" aria-hidden="true">
					<rect x="4" y="10" width="16" height="12" rx="3" /><path d="M7 10V7a5 5 0 0 1 10 0v3m-5 5v2" />
				</svg>
				Files stay in your browser
			</p>
		</header>
		<div class="workspace">
			<div class="controls">
				<label class="drop-zone" :class="{ dragging }"
					@dragover.prevent="dragging = true" @dragleave="dragging = false" @drop.prevent="onDrop">
					<svg class="glyph" viewBox="0 0 24 24" aria-hidden="true">
						<path d="M12 16V3m-5 5 5-5 5 5M3 15v4q0 2 2 2h14q2 0 2-2v-4" />
					</svg>
					<strong>{{ selectedFile?.name ?? 'Drop an EMF or WMF file here' }}</strong>
					<span v-if="selectedFile">{{ formatBytes(selectedFile.size) }} · Choose another file</span>
					<span v-else>Browse files</span>
					<input type="file" accept=".emf,.wmf,image/emf,image/wmf,image/x-emf,image/x-wmf"
						data-testid="file-input" @change="choose($event.target as HTMLInputElement)" />
				</label>
				<button class="sample" type="button" :disabled="busy" @click="convert(null)">Try the hummingbird sample</button>
				<fieldset>
					<legend>Output format</legend>
					<div class="formats">
						<label v-for="option in formats" :key="option">
							<input type="radio" v-model="format" :value="option" name="output" />
							<span>{{ option }}</span>
						</label>
					</div>
				</fieldset>
				<label v-if="format === 'JPEG'" class="quality">
					Quality
					<input v-model.lazy.number="quality" type="range" min="10" max="100" data-testid="jpeg-quality" />
					{{ quality }}%
				</label>
				<p class="status" :class="{ error: !busy && !result }" role="status" data-testid="status">{{ status }}</p>
			</div>
			<div class="output">
				<div class="canvas" :aria-busy="busy">
					<img v-if="result" :src="result.preview" alt="Converted output" data-testid="output-image" />
					<span v-else>{{ busy ? 'Converting…' : 'Your preview will appear here' }}</span>
				</div>
				<template v-if="result">
					<p v-if="format === 'PDF'">The preview shows the SVG used to create the PDF.</p>
					<div class="actions">
						<a class="action primary" :href="result.download" :download="result.name">Download {{ format }}</a>
						<button v-if="result.jsx" type="button" class="action" @click="copyJsx">Copy as TSX component</button>
					</div>
					<small v-if="format !== 'PDF'">Data URL · {{ result.preview.length.toLocaleString() }} characters</small>
				</template>
			</div>
		</div>
	</section>
</template>

<style scoped src="./demo.css"></style>
