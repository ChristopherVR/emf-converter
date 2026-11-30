/**
 * Canvas creation, styling, string reading, stock objects, and export helpers.
 */

import { invertCssColor } from './emf-color-helpers';
import { decodeDibToImageData } from './emf-dib-decoder';
import { realizeBrush } from './emf-gdi-brush-pattern';
import type { RealizedBrush } from './emf-gdi-brush-pattern';
import { resolveFontPixelHeight } from './emf-gdi-text-layout';
import {
	MAX_CANVAS_DIMENSION,
	R2_BLACK,
	R2_MASKNOTPEN,
	R2_MASKPEN,
	R2_MASKPENNOT,
	R2_MERGENOTPEN,
	R2_MERGEPEN,
	R2_MERGEPENNOT,
	R2_NOP,
	R2_NOT,
	R2_NOTCOPYPEN,
	R2_NOTMASKPEN,
	R2_NOTMERGEPEN,
	R2_NOTXORPEN,
	R2_WHITE,
	R2_XORPEN,
} from './emf-constants';
import { emfLog, emfWarn } from './emf-logging';
import { decodePng, isPng } from './png-decoder';
import { BUNDLED_IMAGE_CODECS, decodeImageCodecFallback } from './image-codec-fallback';
import { jpegFamily } from './jpeg-family';
import { loadNodeCanvasModule } from './node-canvas-loader';
import { cosmeticStyle } from './gdi-raster';
import { SoftwareRasterCanvas } from './software-raster';
import type { AnyCanvas, CanvasContext, DrawState, GdiObject } from './emf-types';

// ---------------------------------------------------------------------------
// Node.js canvas backend (optional @napi-rs/canvas)
// ---------------------------------------------------------------------------

/**
 * The dynamic-import shape of the optional `@napi-rs/canvas` package. Only
 * referenced via `import type`, so it never pulls the package in at runtime;
 * loading happens exclusively through the `import()` in {@link ensureNodeCanvasModule}.
 */
type NodeCanvasModule = typeof import('@napi-rs/canvas');

/**
 * Memoized result of attempting to load `@napi-rs/canvas`. `undefined` means
 * "not yet attempted"; `null` means "attempted (or skipped) and unavailable".
 */
let nodeCanvasModule: NodeCanvasModule | null | undefined;

/** The canvas implementation the converter should use. */
export type CanvasBackend = 'auto' | 'node' | 'browser' | 'software';

/** The configured backend; `auto` reproduces the capability detection. */
let canvasBackend: CanvasBackend = 'auto';

/** The backend whose unavailability warning has already been printed. */
let warnedBackend: CanvasBackend | null = null;

/**
 * Bumped whenever the canvas implementation can change (mode switch or the
 * Node module becoming available). Caches that hold canvases or `ImageData`
 * compare it and discard entries created by another backend.
 */
let backendGeneration = 0;

/** Identifies the current canvas implementation generation; see {@link setCanvasBackend}. */
export function getCanvasBackendGeneration(): number {
	return backendGeneration;
}

/** A concrete backend selected for the current mode, or `null` when forced-unavailable. */
type CanvasBackendKind = 'node' | 'offscreen' | 'html' | 'software';

/** The browser canvas API present in this runtime, if any. */
function browserCanvasKind(): 'offscreen' | 'html' | null {
	if (typeof OffscreenCanvas !== 'undefined') {
		return 'offscreen';
	}
	if (typeof document !== 'undefined') {
		return 'html';
	}
	return null;
}

/**
 * Resolves the configured mode to the backend that will actually be used.
 * `auto` keeps the historical order: OffscreenCanvas, HTMLCanvasElement,
 * `@napi-rs/canvas`, then the built-in software rasteriser. Forcing `node`
 * or `browser` never falls back to another backend: `null` means the forced
 * backend is unavailable.
 */
function resolveCanvasBackendKind(): CanvasBackendKind | null {
	switch (canvasBackend) {
		case 'software':
			return 'software';
		case 'node':
			return nodeCanvasModule ? 'node' : null;
		case 'browser':
			return browserCanvasKind();
		default: {
			const browser = browserCanvasKind();
			if (browser) {
				return browser;
			}
			return nodeCanvasModule ? 'node' : 'software';
		}
	}
}

/**
 * Selects the canvas implementation used by subsequent conversions.
 *
 * The choice is process-wide (the optional Node canvas module and the
 * capability probes are cached at module level), so call this before
 * starting a conversion. Changing the mode re-resolves the backend, and a
 * cached "not available" result is retried when the new mode can use the
 * Node backend.
 *
 * - `'auto'` (default): browser/worker canvas when available, else
 *   `@napi-rs/canvas` in Node.js, else the built-in software rasteriser.
 * - `'node'`: always `@napi-rs/canvas`, even where `document` or
 *   `OffscreenCanvas` exists (Electron, jsdom). If the package cannot be
 *   loaded, conversions that need a canvas return `null` after one warning.
 * - `'browser'`: `OffscreenCanvas`, else `document.createElement('canvas')`.
 *   Where neither exists, conversions that need a canvas return `null`
 *   after one warning.
 * - `'software'`: always the built-in pure-JavaScript rasteriser, which
 *   cannot draw text.
 *
 * @param backend - The backend to use.
 * @throws TypeError when `backend` is not one of the four modes.
 */
export function setCanvasBackend(backend: CanvasBackend): void {
	if (backend !== 'auto' && backend !== 'node' && backend !== 'browser' && backend !== 'software') {
		throw new TypeError(`unknown canvas backend: ${String(backend)}`);
	}
	if (backend === canvasBackend) {
		return;
	}
	canvasBackend = backend;
	// A loaded module stays cached (browser/software modes simply do not use
	// it). Only a null result that may have been a skip must be retried when
	// the new mode allows the Node backend.
	if ((backend === 'auto' || backend === 'node') && nodeCanvasModule === null) {
		nodeCanvasModule = undefined;
	}
	warnedBackend = null;
	backendGeneration++;
}

/** The backend configured by {@link setCanvasBackend} (`'auto'` by default). */
export function getCanvasBackend(): CanvasBackend {
	return canvasBackend;
}

/** Prints the forced-backend failure once per mode (the debug logger is silent by default). */
function warnBackendUnavailable(): void {
	if (warnedBackend === canvasBackend) {
		return;
	}
	warnedBackend = canvasBackend;
	if (canvasBackend === 'node') {
		console.warn(
			'[emf-converter] canvas backend "node" is forced but @napi-rs/canvas is not available in this runtime or build; ' +
				'conversions that need a canvas return null. Install @napi-rs/canvas or call setCanvasBackend("auto").',
		);
	} else if (canvasBackend === 'browser') {
		console.warn(
			'[emf-converter] canvas backend "browser" is forced but neither OffscreenCanvas nor document is available; ' +
				'conversions that need a canvas return null. Call setCanvasBackend("auto") for the software fallback.',
		);
	}
}

/**
 * Attempts to dynamically import `@napi-rs/canvas`, caching the outcome
 * (including failure) so the attempt is made at most once per mode.
 *
 * `auto` skips the attempt when a browser/worker canvas API is present
 * (`OffscreenCanvas` or `document`) and outside Node.js. `node` skips those
 * probes and loads the package even where a browser canvas exists; when it
 * cannot be loaded the conversion fails rather than silently falling back.
 *
 * Must be awaited once, before any synchronous replay work begins, so that
 * the synchronous {@link createCanvas} / {@link createTempCanvas} calls made
 * deep inside record replay can consult the already-resolved cache.
 */
export async function ensureNodeCanvasModule(): Promise<NodeCanvasModule | null> {
	// Browser and software modes never use the Node module. Do not overwrite
	// a cached module: switching back to `auto`/`node` can reuse it.
	if (canvasBackend === 'browser' || canvasBackend === 'software') {
		return null;
	}
	if (nodeCanvasModule !== undefined) {
		return nodeCanvasModule;
	}
	if (canvasBackend === 'auto') {
		if (typeof OffscreenCanvas !== 'undefined' || typeof document !== 'undefined') {
			nodeCanvasModule = null;
			return nodeCanvasModule;
		}
		if (typeof process === 'undefined' || !process.versions?.node) {
			nodeCanvasModule = null;
			return nodeCanvasModule;
		}
	}
	try {
		nodeCanvasModule = await loadNodeCanvasModule();
		if (nodeCanvasModule) {
			backendGeneration++;
		} else {
			warnBackendUnavailable();
		}
	} catch {
		nodeCanvasModule = null;
		if (canvasBackend === 'node') {
			warnBackendUnavailable();
		} else {
			emfWarn(
				'createCanvas: no OffscreenCanvas/document and @napi-rs/canvas is not installed. ' +
					'Using the built-in software rasteriser instead, which cannot draw text: PNG output of a metafile with text needs ' +
						'the package (`npm install @napi-rs/canvas`); SVG output does not.',
			);
		}
	}
	return nodeCanvasModule;
}

/** True once {@link ensureNodeCanvasModule} has resolved to a usable module in an allowed mode. */
export function isNodeCanvasBackendReady(): boolean {
	return (canvasBackend === 'auto' || canvasBackend === 'node') && !!nodeCanvasModule;
}

/** True when the configured backend can create a canvas (never false in `auto`). */
export function isCanvasBackendAvailable(): boolean {
	const kind = resolveCanvasBackendKind();
	if (kind === null) {
		warnBackendUnavailable();
		return false;
	}
	return true;
}

/**
 * Test hook: while `true`, every canvas this module creates is the pure-
 * JavaScript {@link SoftwareRasterCanvas} and images are decoded only by
 * the built-in decoders, exactly as in plain Node.js without
 * `@napi-rs/canvas`, even where a real backend exists (so one test run can
 * compare the two). Not exported from the package. Equivalent to
 * `setCanvasBackend('software')` / `setCanvasBackend('auto')`.
 */
export function setSoftwareCanvasOnly(on: boolean): void {
	setCanvasBackend(on ? 'software' : 'auto');
}

/** True when the built-in pure-JavaScript rasteriser will be used for new canvases. */
export function usingSoftwareCanvas(): boolean {
	return resolveCanvasBackendKind() === 'software';
}

// ---------------------------------------------------------------------------
// Canvas setup
// ---------------------------------------------------------------------------

/**
 * The default DPI scale factor used for EMF/WMF rendering.
 * Set to 1 for 1:1 pixel mapping (default).
 * Set to 2 for HiDPI output (2x resolution).
 */
export const DEFAULT_DPI_SCALE = 1;

/**
 * The output surface size for a metafile of logical size `width`×`height`:
 * scaled by `dpiScale` (clamped to 1..4), fitted within `maxWidth`/
 * `maxHeight` (aspect ratio preserved), then hard-capped at
 * `maxCanvasDimension`. Shared by the raster canvas and the SVG backend so
 * both produce the same coordinate space.
 */
export function computeSurfaceSize(
	width: number,
	height: number,
	maxWidth?: number,
	maxHeight?: number,
	dpiScale: number = DEFAULT_DPI_SCALE,
	maxCanvasDimension: number = MAX_CANVAS_DIMENSION,
): { w: number; h: number; scaleX: number; scaleY: number } {
	const effectiveScale = Math.max(1, Math.min(dpiScale, 4));
	let w = Math.round(width * effectiveScale);
	let h = Math.round(height * effectiveScale);
	let scaleX = effectiveScale;
	let scaleY = effectiveScale;

	if (maxWidth && w > maxWidth) {
		const factor = maxWidth / w;
		w = maxWidth;
		h = Math.round(h * factor);
		scaleX *= factor;
		scaleY *= factor;
	}
	if (maxHeight && h > maxHeight) {
		const factor = maxHeight / h;
		w = Math.round(w * factor);
		h = maxHeight;
		scaleX *= factor;
		scaleY *= factor;
	}

	const dimCap = Math.max(1, Math.floor(maxCanvasDimension));
	const clampedW = Math.max(1, Math.min(w, dimCap));
	const clampedH = Math.max(1, Math.min(h, dimCap));
	if (clampedW !== w || clampedH !== h) {
		console.warn(
			`[emf-converter] Canvas size clamped from ${w}×${h} to ${clampedW}×${clampedH}. Output may lose detail.`,
		);
	}
	return { w: clampedW, h: clampedH, scaleX, scaleY };
}

/**
 * Browser canvases here are read back (raster operations, patterns, the final image), so they are
 * created CPU-backed: Chrome otherwise reads every frame back from the GPU and logs a
 * "Multiple readback operations using getImageData" warning per canvas.
 */
const READBACK: CanvasRenderingContext2DSettings = { willReadFrequently: true };

export function createCanvas(
	width: number,
	height: number,
	maxWidth?: number,
	maxHeight?: number,
	dpiScale: number = DEFAULT_DPI_SCALE,
	maxCanvasDimension: number = MAX_CANVAS_DIMENSION,
): {
	canvas: AnyCanvas;
	ctx: CanvasContext;
	scaleX: number;
	scaleY: number;
} | null {
	const { w, h, scaleX, scaleY } = computeSurfaceSize(width, height, maxWidth, maxHeight, dpiScale, maxCanvasDimension);

	const kind = resolveCanvasBackendKind();
	try {
		if (kind === 'software') {
			// No canvas implementation at all (plain Node.js without
			// @napi-rs/canvas): the pure-JavaScript rasteriser stands in. It
			// draws everything but text glyphs; see `software-raster.ts`.
			emfLog(`createCanvas: using the software rasteriser ${w}×${h}`);
			const soft = new SoftwareRasterCanvas(w, h);
			return { canvas: soft as unknown as AnyCanvas, ctx: soft.ctx as unknown as CanvasContext, scaleX, scaleY };
		}

		if (kind === 'offscreen') {
			emfLog(
				`createCanvas: using OffscreenCanvas ${w}×${h}, scale=(${scaleX.toFixed(3)},${scaleY.toFixed(3)})`,
			);
			const canvas = new OffscreenCanvas(w, h);
			const ctx = canvas.getContext('2d', READBACK);
			if (!ctx) {
				emfWarn('createCanvas: OffscreenCanvas.getContext("2d") returned null');
				return null;
			}
			return { canvas, ctx, scaleX, scaleY };
		}

		if (kind === 'html') {
			emfLog(
				`createCanvas: using HTMLCanvasElement ${w}×${h}, scale=(${scaleX.toFixed(3)},${scaleY.toFixed(3)})`,
			);
			const canvas = document.createElement('canvas');
			canvas.width = w;
			canvas.height = h;
			const ctx = canvas.getContext('2d', READBACK);
			if (!ctx) {
				emfWarn('createCanvas: HTMLCanvasElement.getContext("2d") returned null');
				return null;
			}
			return { canvas, ctx, scaleX, scaleY };
		}

		if (kind === 'node' && nodeCanvasModule) {
			emfLog(
				`createCanvas: using @napi-rs/canvas ${w}×${h}, scale=(${scaleX.toFixed(3)},${scaleY.toFixed(3)})`,
			);
			const canvas = nodeCanvasModule.createCanvas(w, h);
			const ctx = canvas.getContext('2d');
			if (!ctx) {
				emfWarn('createCanvas: @napi-rs/canvas getContext("2d") returned null');
				return null;
			}
			return { canvas, ctx, scaleX, scaleY };
		}

		warnBackendUnavailable();
		emfWarn(
			'createCanvas: no usable canvas backend for the configured mode (OffscreenCanvas, document, @napi-rs/canvas)',
		);
		return null;
	} catch (err) {
		emfWarn('createCanvas: exception:', err);
		return null;
	}
}

export function createTempCanvas(
	width: number,
	height: number,
): {
	canvas: AnyCanvas;
	ctx: CanvasContext;
} | null {
	if (width <= 0 || height <= 0) {
		return null;
	}
	width = Math.max(1, Math.min(Math.floor(width), MAX_CANVAS_DIMENSION));
	height = Math.max(1, Math.min(Math.floor(height), MAX_CANVAS_DIMENSION));
	const kind = resolveCanvasBackendKind();
	if (kind === 'software') {
		const soft = new SoftwareRasterCanvas(width, height);
		return { canvas: soft as unknown as AnyCanvas, ctx: soft.ctx as unknown as CanvasContext };
	}
	if (kind === 'offscreen') {
		const canvas = new OffscreenCanvas(width, height);
		const ctx = canvas.getContext('2d', READBACK);
		if (!ctx) {
			return null;
		}
		return { canvas, ctx };
	}
	if (kind === 'html') {
		const canvas = document.createElement('canvas');
		canvas.width = width;
		canvas.height = height;
		const ctx = canvas.getContext('2d', READBACK);
		if (!ctx) {
			return null;
		}
		return { canvas, ctx };
	}
	if (kind === 'node' && nodeCanvasModule) {
		const canvas = nodeCanvasModule.createCanvas(width, height);
		const ctx = canvas.getContext('2d');
		if (!ctx) {
			return null;
		}
		return { canvas, ctx };
	}
	warnBackendUnavailable();
	return null;
}

// ---------------------------------------------------------------------------
// Apply pen/brush/font to context
// ---------------------------------------------------------------------------

/**
 * How the pen/brush colour must be adjusted before drawing to emulate a
 * ROP2 mode on top of Canvas compositing:
 * - `'none'`: use the colour as-is
 * - `'invert'`: use the ones-complement of the colour (~pen)
 * - `'black'`/`'white'`: replace the colour entirely
 * - `'skip'`: draw nothing (fully transparent colour)
 */
export type Rop2ColorTransform = 'none' | 'invert' | 'black' | 'white' | 'skip';

/** Composite operation + colour adjustment emulating a ROP2 mode. */
export interface Rop2Paint {
	gco: GlobalCompositeOperation;
	colorTransform: Rop2ColorTransform;
	/** True when the emulation reproduces GDI output exactly (for opaque pixels). */
	exact: boolean;
}

/**
 * Maps a GDI binary raster-operation (ROP2) mode onto a Canvas 2D emulation
 * strategy: a `globalCompositeOperation` plus a colour adjustment.
 *
 * GDI ROP2 modes are *bitwise* boolean ops between the pen/brush (P) and the
 * destination (D); Canvas only offers arithmetic compositing, so each mode is
 * mapped to the nearest achievable equivalent:
 *
 * Exact (for opaque destinations):
 * - `R2_BLACK` (0) → draw black · `R2_WHITE` (1) → draw white
 * - `R2_NOP` (D) → draw nothing
 * - `R2_COPYPEN` (P) → normal source-over
 * - `R2_NOTCOPYPEN` (~P) → draw the inverted colour
 * - `R2_NOT` (~D) → draw white with `'difference'` (255 − D per channel)
 *
 * Approximated:
 * - `R2_XORPEN` (P^D) / `R2_MASKPENNOT` (P&~D) → `'difference'`
 * - `R2_NOTXORPEN` (~(P^D)) → `'difference'` with ~P
 * - `R2_MASKPEN` (P&D) → `'darken'` · `R2_MERGEPEN` (P|D) → `'lighten'`
 * - `R2_MASKNOTPEN` (~P&D) / `R2_NOTMERGEPEN` (~(P|D)) → `'darken'` with ~P
 * - `R2_MERGENOTPEN` (~P|D) / `R2_NOTMASKPEN` (~(P&D)) → `'lighten'` with ~P
 * - `R2_MERGEPENNOT` (P|~D) → `'lighten'`
 *
 * @param rop2 - A ROP2 mode constant (R2_*); 13 (R2_COPYPEN) is the default.
 */
export function rop2Paint(rop2: number): Rop2Paint {
	switch (rop2) {
		case R2_BLACK:
			return { gco: 'source-over', colorTransform: 'black', exact: true };
		case R2_WHITE:
			return { gco: 'source-over', colorTransform: 'white', exact: true };
		case R2_NOP:
			return { gco: 'source-over', colorTransform: 'skip', exact: true };
		case R2_NOTCOPYPEN:
			return { gco: 'source-over', colorTransform: 'invert', exact: true };
		case R2_NOT:
			return { gco: 'difference', colorTransform: 'white', exact: true };
		case R2_XORPEN:
		case R2_MASKPENNOT:
			return { gco: 'difference', colorTransform: 'none', exact: false };
		case R2_NOTXORPEN:
			return { gco: 'difference', colorTransform: 'invert', exact: false };
		case R2_MASKPEN:
			return { gco: 'darken', colorTransform: 'none', exact: false };
		case R2_MASKNOTPEN:
		case R2_NOTMERGEPEN:
			return { gco: 'darken', colorTransform: 'invert', exact: false };
		case R2_MERGEPEN:
		case R2_MERGEPENNOT:
			return { gco: 'lighten', colorTransform: 'none', exact: false };
		case R2_MERGENOTPEN:
		case R2_NOTMASKPEN:
			return { gco: 'lighten', colorTransform: 'invert', exact: false };
		default:
			// R2_COPYPEN and anything unrecognised: plain source-over drawing.
			return { gco: 'source-over', colorTransform: 'none', exact: true };
	}
}

/**
 * Back-compat helper returning only the composite operation for a ROP2 mode.
 * Prefer {@link rop2Paint}, which also carries the colour adjustment.
 */
export function rop2ToGco(rop2: number): GlobalCompositeOperation {
	return rop2Paint(rop2).gco;
}

/** Apply a ROP2 colour transform to a CSS colour. */
export function rop2TransformColor(color: string, transform: Rop2ColorTransform): string {
	switch (transform) {
		case 'invert':
			return invertCssColor(color);
		case 'black':
			return '#000000';
		case 'white':
			return '#ffffff';
		case 'skip':
			return 'rgba(0,0,0,0)';
		default:
			return color;
	}
}

export function applyPen(ctx: CanvasContext, state: DrawState): void {
	const paint = rop2Paint(state.rop2);
	ctx.globalCompositeOperation = paint.gco;
	if (state.penStyle === 5) {
		ctx.strokeStyle = 'rgba(0,0,0,0)';
		ctx.lineWidth = 0;
		return;
	}
	ctx.strokeStyle = rop2TransformColor(state.penColor, paint.colorTransform);
	ctx.lineWidth = Math.max(state.penWidth, 1);
	// GDI's own dash lengths (measured against real GDI, see `cosmeticStyle`
	// in `gdi-raster.ts`): a one-pixel pen's stock styles; a wider
	// `CreatePen` pen draws its styles solid.
	ctx.setLineDash(state.penWidth <= 1 ? (cosmeticStyle(state.penStyle, state.penUserStyle) ?? []) : []);
}

/**
 * Sets `ctx.fillStyle` for the current brush: transparent for a hollow
 * brush, or the flat brush colour otherwise. A hatch/monochrome/DIB pattern
 * brush (`realizeBrush` returning `'tile'`) is deliberately NOT turned into a
 * `CanvasPattern` here: every tested canvas backend samples a `CanvasPattern`
 * with a filter regardless of `imageSmoothingEnabled` (which only affects
 * `drawImage`), smearing a small tile's hard-edged texels across several
 * device pixels even at an identity (1:1) pattern transform. Callers that
 * can act on a shape's already-built path (`fillCurrentPathWithGdiPattern`,
 * `emf-gdi-shape-paint.ts`) fill a pattern brush exactly instead, per pixel,
 * reusing the same `sampleTile` sampler the exact ROP3 blit evaluator uses;
 * this function's flat-colour fallback (the pre-existing, less accurate
 * behaviour) only remains live for the few bracketed-path call sites that
 * do not yet route through that helper.
 */
export function applyBrush(ctx: CanvasContext, state: DrawState): void {
	const paint = rop2Paint(state.rop2);
	ctx.globalCompositeOperation = paint.gco;
	const realized: RealizedBrush = realizeBrush(state);
	if (realized.kind === 'none') {
		ctx.fillStyle = 'rgba(0,0,0,0)';
		return;
	}
	ctx.fillStyle = rop2TransformColor(state.brushColor, paint.colorTransform);
}

/**
 * Maps a GDI/GDI+ numeric font weight (100..900, where 400 = normal and
 * 700 = bold) to the corresponding CSS `font-weight` token. Returns an empty
 * string for the normal weight so the default is left implicit.
 */
export function cssFontWeight(weight: number): string {
	if (!weight || weight === 400) {
		return '';
	}
	const rounded = Math.round(weight / 100) * 100;
	// 'bold' is the canonical CSS alias for 700 and keeps output stable for the
	// overwhelmingly common bold case; finer weights are emitted numerically.
	if (rounded === 700) {
		return 'bold';
	}
	if (rounded >= 100 && rounded <= 900) {
		return String(rounded);
	}
	return weight >= 700 ? 'bold' : '';
}

/**
 * Resolves a Windows face name to a CSS font family, applying an optional
 * caller-supplied remap (keyed by lowercased face name) and quoting multi-word
 * names so the Canvas font shorthand parses them as a single family.
 *
 * @param face - The raw Windows face name (e.g. `Times New Roman`).
 * @param map  - Optional lowercased-face → CSS-family overrides.
 */
export function mapFontFamily(face: string, map?: Record<string, string>): string {
	const resolved = map?.[face.toLowerCase().trim()] ?? face;
	// Quote names containing whitespace or commas unless already quoted.
	if (/[\s,]/.test(resolved) && !/^["']/.test(resolved)) {
		return `"${resolved}"`;
	}
	return resolved;
}

/**
 * The canvas font size a logical font height maps to.
 *
 * A font's height is in LOGICAL units, like every coordinate in the record
 * stream, so it has to go through the same window/viewport mapping. Skipping
 * that draws text at the file's logical scale: an EMF with a window extent of
 * 2540 against a viewport extent of 132 renders its text about 19x too large,
 * which paints over the rest of the picture.
 *
 * @param state - The active draw state (provides the logical font height).
 * @param scale - Canvas pixels per logical unit of height; 1 when the mapping
 *                is already the identity.
 */
export function fontSizePx(state: DrawState, scale = 1): number {
	return Math.max(resolveFontPixelHeight(state.fontHeight) * Math.abs(scale || 1), 8);
}

export function applyFont(ctx: CanvasContext, state: DrawState, scale = 1): void {
	const italic = state.fontItalic ? 'italic ' : '';
	const weight = cssFontWeight(state.fontWeight);
	const weightPart = weight ? `${weight} ` : '';
	const size = fontSizePx(state, scale);
	const family = mapFontFamily(state.fontFamily, state.fontFamilyMap);
	const font = `${italic}${weightPart}${size}px ${family}`;
	// Read the live font so Canvas saves/restores and EMF+ text are respected.
	if (ctx.font !== font) ctx.font = font;
}

/**
 * Draws underline and/or strike-out decorations for a run of text, using the
 * current font/colour state. Canvas has no native text-decoration support, so
 * the lines are rendered as thin filled rectangles. No-op when neither
 * decoration is active.
 *
 * @param ctx   - The target rendering context.
 * @param state - The active draw state (provides decoration flags + size).
 * @param x     - The left edge of the text run, in the current user space.
 * @param y     - The text baseline Y coordinate.
 * @param width - The measured advance width of the text run.
 * @param scale - Canvas pixels per logical unit of height, as for {@link applyFont}.
 */
export function drawTextDecorations(
	ctx: CanvasContext,
	state: DrawState,
	x: number,
	y: number,
	width: number,
	scale = 1,
): void {
	if (!state.fontUnderline && !state.fontStrikeOut) {
		return;
	}
	const size = fontSizePx(state, scale);
	const thickness = Math.max(1, Math.round(size / 14));
	const prevFill = ctx.fillStyle;
	ctx.fillStyle = state.textColor;
	if (state.fontUnderline) {
		ctx.fillRect(x, y + Math.round(size * 0.12), width, thickness);
	}
	if (state.fontStrikeOut) {
		ctx.fillRect(x, y - Math.round(size * 0.3), width, thickness);
	}
	ctx.fillStyle = prevFill;
}

// ---------------------------------------------------------------------------
// Read a UTF-16LE string from a DataView
// ---------------------------------------------------------------------------

export function readUtf16LE(view: DataView, offset: number, charCount: number): string {
	if (charCount <= 0) {
		return '';
	}
	const maxBytes = view.byteLength - offset;
	if (maxBytes <= 0) {
		return '';
	}
	const usableChars = Math.min(charCount, Math.floor(maxBytes / 2));
	if (usableChars <= 0) {
		return '';
	}
	let decoded: string;
	try {
		const bytes = new Uint8Array(view.buffer, view.byteOffset + offset, usableChars * 2);
		decoded = new TextDecoder('utf-16le').decode(bytes);
	} catch {
		// Fallback if TextDecoder is unavailable or input rejected.
		const chars: string[] = [];
		for (let i = 0; i < usableChars; i++) {
			const code = view.getUint16(offset + i * 2, true);
			if (code === 0) {
				return chars.join('');
			}
			chars.push(String.fromCharCode(code));
		}
		return chars.join('');
	}
	// Truncate at first NUL terminator, matching previous behaviour.
	const nul = decoded.indexOf(String.fromCharCode(0));
	return nul === -1 ? decoded : decoded.slice(0, nul);
}

// ---------------------------------------------------------------------------
// Matrix sanitization
// ---------------------------------------------------------------------------

/**
 * Replace any non-finite (NaN/Infinity) entries in an affine transform matrix
 * with safe identity defaults. Returns a new array; does not mutate input.
 *
 * The identity matrix is [1, 0, 0, 1, 0, 0]. Translation (e, f) defaults to 0
 * on non-finite, scale/skew (a, d) default to 1 on non-finite, and (b, c)
 * default to 0 on non-finite.
 */
export function sanitizeMatrix(
	m: ReadonlyArray<number>,
): [number, number, number, number, number, number] {
	const a = Number.isFinite(m[0]) ? m[0] : 1;
	const b = Number.isFinite(m[1]) ? m[1] : 0;
	const c = Number.isFinite(m[2]) ? m[2] : 0;
	const d = Number.isFinite(m[3]) ? m[3] : 1;
	const e = Number.isFinite(m[4]) ? m[4] : 0;
	const f = Number.isFinite(m[5]) ? m[5] : 0;
	return [a, b, c, d, e, f];
}

// ---------------------------------------------------------------------------
// Stock objects (default GDI objects referenced via STOCK_OBJECT_BASE + idx)
// ---------------------------------------------------------------------------

export function getStockObject(index: number): GdiObject | null {
	switch (index) {
		case 0:
			return { kind: 'brush', style: 0, color: '#ffffff' };
		case 1:
			return { kind: 'brush', style: 0, color: '#c0c0c0' };
		case 2:
			return { kind: 'brush', style: 0, color: '#808080' };
		case 3:
			return { kind: 'brush', style: 0, color: '#404040' };
		case 4:
			return { kind: 'brush', style: 0, color: '#000000' };
		case 5:
			return { kind: 'brush', style: 1, color: '#000000' };
		case 6:
			return { kind: 'pen', style: 0, widthX: 1, color: '#ffffff' };
		case 7:
			return { kind: 'pen', style: 0, widthX: 1, color: '#000000' };
		case 8:
			return { kind: 'pen', style: 5, widthX: 0, color: '#000000' };
		case 10:
		case 11:
			return {
				kind: 'font',
				height: 12,
				weight: 400,
				italic: false,
				underline: false,
				strikeOut: false,
				family: 'monospace',
			};
		case 12:
		case 13:
		case 14:
		case 17:
			return {
				kind: 'font',
				height: 12,
				weight: 400,
				italic: false,
				underline: false,
				strikeOut: false,
				family: 'sans-serif',
			};
		default:
			return null;
	}
}

// ---------------------------------------------------------------------------
// Deferred-image decoding (browser createImageBitmap, or Node @napi-rs/canvas)
// ---------------------------------------------------------------------------

/**
 * A decoded, drawable image ready to hand to `ctx.drawImage`: a browser
 * `ImageBitmap`, a `@napi-rs/canvas` image, or (with no canvas backend) the
 * straight-RGBA pixels of a built-in decoder, which the software rasteriser
 * draws directly.
 */
export type DecodedDrawable =
	| ImageBitmap
	| AnyCanvas
	| InstanceType<NodeCanvasModule['Image']>
	| { data: Uint8ClampedArray; width: number; height: number };

/**
 * Decodes raw image bytes (PNG/BMP/etc.) into something `ctx.drawImage` can
 * consume, using whichever canvas backend is active:
 * - Node backend active: `@napi-rs/canvas`'s `loadImage`, which auto-detects
 *   the format from the bytes (no explicit MIME type needed).
 * - Otherwise: the standard `Blob` + `createImageBitmap` browser/worker path.
 *
 * Returns `null` when neither decoding path is available.
 *
 * @param bytes - Raw encoded image bytes.
 * @param mime  - Optional MIME type hint used only for the Blob path.
 */
export async function decodeDeferredImageBytes(
	bytes: ArrayBuffer,
	mime?: string,
): Promise<{ drawable: DecodedDrawable; width: number; height: number; close: () => void } | null> {
	// Windows cannot decode a 12-bit JPEG and draws nothing for it; arithmetic-coded and CMYK JPEG are
	// decoded here because canvas backends refuse the former and convert the latter differently.
	const family = jpegFamily(new Uint8Array(bytes));
	if (family === 'unsupported') return null;
	if (canvasBackend === 'node' && !nodeCanvasModule) {
		// Forced Node mode must not quietly decode through the browser path.
		warnBackendUnavailable();
		return null;
	}
	if (canvasBackend === 'browser' && !browserCanvasKind()) {
		warnBackendUnavailable();
		return null;
	}
	if (usingSoftwareCanvas()) {
		// Bundled decoders provide pixels without a native canvas backend.
		const pixels = await decodeImageBytesBuiltIn(new Uint8Array(bytes));
		return pixels ? { drawable: pixels, width: pixels.width, height: pixels.height, close: () => {} } : null;
	}
	if (family === 'bundled' && BUNDLED_IMAGE_CODECS) {
		// Decoded by the bundled decoder below (the lite build has none and asks the canvas backend).
	} else if (nodeCanvasModule) {
		try {
			const image = await nodeCanvasModule.loadImage(new Uint8Array(bytes));
			return { drawable: image, width: image.width, height: image.height, close: () => {} };
		} catch { /* Some native backends cannot decode TIFF; use bundled codecs. */ }
	} else if (typeof createImageBitmap === 'function') {
		try {
			const blob = mime !== undefined ? new Blob([bytes], { type: mime }) : new Blob([bytes]);
			const bitmap = await createImageBitmap(blob);
			return { drawable: bitmap, width: bitmap.width, height: bitmap.height, close: () => bitmap.close() };
		} catch { /* Unsupported browser formats use bundled codecs below. */ }
	}
	const pixels = await decodeImageBytesBuiltIn(new Uint8Array(bytes));
	const temp = pixels && createTempCanvas(pixels.width, pixels.height);
	if (!pixels || !temp) return null;
	canvasPutImageData(temp.ctx, createImageDataCompat(pixels.data, pixels.width, pixels.height), 0, 0);
	return { drawable: temp.canvas, width: pixels.width, height: pixels.height, close: () => {} };
}

/**
 * Decodes PNG, BMP, JPEG, GIF and TIFF bytes to straight RGBA without Canvas.
 */
export async function decodeImageBytesBuiltIn(
	bytes: Uint8Array,
): Promise<{ data: Uint8ClampedArray; width: number; height: number } | null> {
	if (isPng(bytes)) {
		return decodePng(bytes);
	}
	if (bytes.length >= 26 && bytes[0] === 0x42 && bytes[1] === 0x4d) {
		const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
		const bitsOffset = view.getUint32(10, true);
		const image = decodeDibToImageData(view, 14, bitsOffset, view.byteLength - bitsOffset);
		return image ? { data: image.data as Uint8ClampedArray, width: image.width, height: image.height } : null;
	}
	return decodeImageCodecFallback(bytes);
}

// ---------------------------------------------------------------------------
// drawImage across the CanvasContext union
// ---------------------------------------------------------------------------

/** Anything any of the three {@link CanvasContext} backends can draw. */
export type Drawable = CanvasImageSource | AnyCanvas | DecodedDrawable;

/**
 * Calls `ctx.drawImage(image, dx, dy, dw, dh)`.
 *
 * `@napi-rs/canvas`'s `SKRSContext2D` declares a narrower `drawImage`
 * overload set (`Image | Canvas`) than the DOM `CanvasRenderingContext2D`
 * (`CanvasImageSource`), and TypeScript does not merge differing overload
 * sets across a union type, so calling `drawImage` directly through the
 * `CanvasContext` union does not type-check even though every backend
 * accepts the actual drawable value passed at runtime. This helper is the
 * single, intentional escape hatch for that gap.
 */
export function canvasDrawImage(
	ctx: CanvasContext,
	image: Drawable,
	dx: number,
	dy: number,
	dw: number,
	dh: number,
): void {
	const draw = ctx.drawImage as unknown as (
		img: Drawable,
		dx: number,
		dy: number,
		dw: number,
		dh: number,
	) => void;
	draw.call(ctx, image, dx, dy, dw, dh);
}

/**
 * Calls `ctx.getImageData(x, y, w, h)` and returns the result typed as the
 * DOM `ImageData`.
 *
 * `@napi-rs/canvas` returns its own `ImageData` class, which is structurally
 * identical for every member this package touches (`data`, `width`,
 * `height`) but lacks the DOM-only `colorSpace` field, so the
 * `CanvasContext` union does not type-check against DOM-typed helpers. Like
 * {@link canvasDrawImage}, this is the single intentional escape hatch.
 */
export function canvasGetImageData(ctx: CanvasContext, x: number, y: number, w: number, h: number): ImageData {
	const get = ctx.getImageData as unknown as (x: number, y: number, w: number, h: number) => ImageData;
	return get.call(ctx, x, y, w, h);
}

/** Calls `ctx.putImageData(data, x, y)`; see {@link canvasGetImageData}. */
export function canvasPutImageData(ctx: CanvasContext, data: ImageData, x: number, y: number): void {
	const put = ctx.putImageData as unknown as (data: ImageData, x: number, y: number) => void;
	put.call(ctx, data, x, y);
}

/** Calls `ctx.createPattern(image, repetition)`; see {@link canvasDrawImage}. */
export function canvasCreatePattern(
	ctx: CanvasContext,
	image: Drawable,
	repetition: 'repeat' | 'repeat-x' | 'repeat-y' | 'no-repeat',
): CanvasPattern | null {
	const create = ctx.createPattern as unknown as (img: Drawable, rep: string) => CanvasPattern | null;
	return create.call(ctx, image, repetition);
}

/**
 * Constructs an `ImageData` in whichever backend is active. Forced `node`
 * mode uses `@napi-rs/canvas`'s class even where a DOM `ImageData` exists
 * (Electron, jsdom); `software` mode uses the global constructor when
 * present and otherwise a structurally identical plain object; `auto` keeps
 * the historical order (global DOM/worker constructor, then
 * `@napi-rs/canvas`, then a plain object). Plain Node.js has no global
 * `ImageData`, so every decoded DIB used to throw there and fail the whole
 * conversion.
 */
export function createImageDataCompat(data: Uint8ClampedArray, width: number, height: number): ImageData {
	const fromNodeModule = (): ImageData | null => {
		if (!nodeCanvasModule) {
			return null;
		}
		const Ctor = nodeCanvasModule.ImageData as unknown as new (
			data: Uint8ClampedArray,
			width: number,
			height: number,
		) => ImageData;
		return new Ctor(data, width, height);
	};
	if (canvasBackend === 'node') {
		return fromNodeModule() ?? ({ data, width, height, colorSpace: 'srgb' } as unknown as ImageData);
	}
	if (typeof ImageData !== 'undefined') {
		return new ImageData(data as Uint8ClampedArray<ArrayBuffer>, width, height);
	}
	const nodeImageData = canvasBackend === 'software' ? null : fromNodeModule();
	if (nodeImageData) {
		return nodeImageData;
	}
	// No canvas implementation (SVG output in plain Node.js): a structurally
	// identical plain object serves every consumer in this package.
	return { data, width, height, colorSpace: 'srgb' } as unknown as ImageData;
}
