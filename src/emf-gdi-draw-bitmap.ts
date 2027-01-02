/**
 * EMF GDI bitmap-blit record handlers: EMR_BITBLT, EMR_STRETCHBLT and
 * EMR_STRETCHDIBITS.
 *
 * All three carry a ROP3 raster-operation code, a destination rectangle and
 * (optionally) a source DIB plus source rectangle. The source rectangle is
 * honoured (GDI often records only part of the source surface, addressed
 * through XformSrc), mirrored destinations and sources flip the image the
 * way GDI does, and every ROP3 code is evaluated exactly (see `emf-rop3.ts`)
 * against the realised brush pattern (see `emf-gdi-brush-pattern.ts`).
 *
 * @module emf-gdi-draw-bitmap
 */

import {
	canvasDrawImage,
	canvasGetImageData,
	canvasPutImageData,
	createImageDataCompat,
	createTempCanvas,
} from './emf-canvas-helpers';
import { EMR_BITBLT, EMR_STRETCHBLT, EMR_STRETCHDIBITS, MAX_CANVAS_DIMENSION } from './emf-constants';
import { decodeDibToImageData } from './emf-dib-decoder';
import { realizeBrush, sampleTile } from './emf-gdi-brush-pattern';
import type { RealizedBrush } from './emf-gdi-brush-pattern';
import { colorAdjustRgb, isChannelOnlyColorAdjustment, splitColorAdjustment } from './emf-gdi-color-adjust';
import { gdiDevicePixelX, gdiDevicePixelY, gmx, gmy, gmw, gmh, hasWorldRotation } from './emf-gdi-coord';
import { paletteEntries } from './emf-gdi-palette';
import { fixPoint } from './emf-gdi-raster-shapes';
import { ditherQuantize, ditherStartX, ditherStartY, ditherThreshold } from './emf-gdi-halftone-dither';
import { HALFTONE, stretchGdi, stretchHalftone } from './emf-gdi-stretch';
import { emfWarn } from './emf-logging';
import { surfaceSize } from './emf-rop2-exact';
import { drawBlendLayers, splitUnknownDestination, unknownDestination, type BlendLayer } from './emf-rop2-exact';
import { rewritePixels } from './emf-rop2-exact';
import { applyRop3, classifyRop3, clampPositiveRect, evalRop3, rop3Index, rop3Operands } from './emf-rop3';
import type { Rop3Pattern, Rop3Plan } from './emf-rop3';
import type { CanvasContext, EmfGdiReplayCtx } from './emf-types';
import { readFloat } from './read-float';
import { canReadBack } from './svg-capabilities';

/** A decoded blit: destination rect (canvas px, may be negative) and optional source. */
interface BlitRequest {
	plan: Rop3Plan;
	dx: number;
	dy: number;
	dw: number;
	dh: number;
	/**
	 * Source bitmap location inside the record, or null for pattern-only
	 * blits. `palColors`: the record's usage is DIB_PAL_COLORS (its colour
	 * table indexes the DC's selected logical palette).
	 */
	source: { bmi: number; bits: number; cbBits: number; palColors?: boolean } | null;
	/** Source rectangle in top-down bitmap pixels (may be negative = mirrored). */
	sx: number;
	sy: number;
	sw: number;
	sh: number;
	/** STRETCHDIBITS addresses a bottom-up DIB from its lower-left corner. */
	dibOrigin: 'top-left' | 'bottom-left';
	/**
	 * The record is a StretchBlt / StretchDIBits (not a BitBlt), so a
	 * HALFTONE stretch mode applies the DC's colour adjustment.
	 */
	stretch?: boolean;
}

// ---------------------------------------------------------------------------
// Operand realisation
// ---------------------------------------------------------------------------

/**
 * Builds the P operand for a blit: a solid colour or a sampler over canvas
 * pixels that maps back to the recording device's pixel grid (where GDI
 * anchors the brush origin), so a tile scales with `dpiScale`.
 */
export function patternOperand(rCtx: EmfGdiReplayCtx, brush: RealizedBrush): Rop3Pattern {
	if (brush.kind === 'solid') {
		return brush.rgb;
	}
	if (brush.kind === 'none') {
		return 0;
	}
	const { state, bounds } = rCtx;
	const sx = rCtx.sx || 1;
	const sy = rCtx.sy || 1;
	return (x: number, y: number) =>
		sampleTile(
			brush,
			Math.floor(bounds.left + (x + 0.5) / sx),
			Math.floor(bounds.top + (y + 0.5) / sy),
			state.brushOrgX,
			state.brushOrgY,
		);
}

/** Above this many destination pixels only those on the canvas are computed. */
const MAX_STRETCH_PIXELS = 64 * 1024 * 1024;
/** A canvas has no longer side than this in any environment. */
const MAX_STRETCH_SIDE = 65536;
/** Source or destination pixels up to which a HALFTONE stretch is smoothed (it holds up to 20 bytes for each). */
const MAX_HALFTONE_PIXELS = 100 * 1024 * 1024;
/** Drawings that already reported a HALFTONE stretch above the limit. */
const roughened = new WeakSet<object>();

/**
 * How to stretch a bitmap whose record asks for an extreme size: `part` is
 * the piece of the destination that lies on the canvas, when the whole is too
 * large to compute, and `smooth` is false when HALFTONE has to give way to
 * the nearest source pixel.
 */
function stretchLimits(
	target: CanvasContext,
	src: { width: number; height: number },
	req: BlitRequest,
	left: number,
	top: number,
): { smooth: boolean; part?: { x: number; y: number; w: number; h: number } } {
	const w = Math.round(Math.abs(req.dw));
	const h = Math.round(Math.abs(req.dh));
	const size = surfaceSize(target);
	const source = Math.round(Math.abs(req.sw)) * Math.round(Math.abs(req.sh));
	const smooth = w * h <= MAX_HALFTONE_PIXELS && source <= Math.max(MAX_HALFTONE_PIXELS / 4, 2 * src.width * src.height) && Math.max(w, h) <= MAX_STRETCH_SIDE;
	if (!size || (w * h <= MAX_STRETCH_PIXELS && Math.max(w, h) <= MAX_STRETCH_SIDE)) {
		return { smooth };
	}
	const x = Math.min(w, Math.max(0, -left));
	const y = Math.min(h, Math.max(0, -top));
	return { smooth, part: { x, y, w: Math.max(0, Math.min(w, size.w - left) - x), h: Math.max(0, Math.min(h, size.h - top) - y) } };
}

/**
 * Draws the source rectangle of the decoded source into `target` so it lands
 * on the (possibly mirrored) destination rect, expressed relative to
 * `target`'s own origin (`offsetX`, `offsetY`). A negative destination or
 * source extent mirrors the image on that axis, as GDI's StretchBlt does;
 * both negative cancel out. Every stretch mode resamples in JavaScript (see
 * `emf-gdi-stretch.ts`): the non-HALFTONE modes exactly like GDI, HALFTONE
 * like Windows' halftone engine, which also applies the colour adjustment.
 */
function drawSourceMapped(
	rCtx: EmfGdiReplayCtx,
	target: CanvasContext,
	decoded: DecodedSource,
	req: BlitRequest,
	offsetX: number,
	offsetY: number,
): void {
	const { stretchBltMode: mode, brushOrgX, brushOrgY } = rCtx.state;
	const dLeft = Math.min(req.dx, req.dx + req.dw) - offsetX;
	const dTop = Math.min(req.dy, req.dy + req.dh) - offsetY;
	const limits = stretchLimits(target, decoded.pixels, req, Math.round(dLeft), Math.round(dTop));
	const halftone = mode === HALFTONE && limits.smooth;
	// The halftone engine always computes the whole picture.
	const part = halftone ? undefined : limits.part;
	if (mode === HALFTONE && !halftone && !roughened.has(rCtx)) {
		roughened.add(rCtx);
		console.warn('[emf-converter] A picture is stretched too far to be smoothed; it is drawn with the nearest pixels.');
	}
	// StretchDIBits leaves out what its bitmap does not have, but only of a plain copy and not in HALFTONE.
	const skipMissing = req.dibOrigin === 'bottom-left' && req.plan.kind === 'copy' && mode !== HALFTONE;
	const px =
		halftone
			? stretchHalftone(
				decoded.pixels, req.sx, req.sy, req.sw, req.sh, req.dw, req.dh,
				decoded.adjust, decoded.adjustAfterSampling, req.dibOrigin === 'bottom-left',
				decoded.adjust && !decoded.adjustAfterSampling
					? { startX: ditherStartX(Math.min(req.dx, req.dx + req.dw), brushOrgX), startY: ditherStartY(Math.min(req.dy, req.dy + req.dh), brushOrgY) }
					: undefined,
				decoded.curves,
			)
			: stretchGdi(decoded.pixels, req.sx, req.sy, req.sw, req.sh, req.dw, req.dh, mode, part, skipMissing);
	if (px.width === 0 || px.height === 0) {
		return;
	}
	const tile = createTempCanvas(px.width, px.height);
	if (!tile) {
		return;
	}
	canvasPutImageData(tile.ctx, createImageDataCompat(px.data, px.width, px.height), 0, 0);
	target.save();
	// Canvas pixels, whatever transform a nested metafile's host left active.
	target.setTransform(1, 0, 0, 1, 0, 0);
	target.globalCompositeOperation = 'source-over';
	canvasDrawImage(target, tile.canvas, Math.round(dLeft) + (part?.x ?? 0), Math.round(dTop) + (part?.y ?? 0), px.width, px.height);
	target.restore();
}

/** Whether a run of pixels (a negative length is mirrored) asks for some that a bitmap of `size` does not have. */
function reachesOver(start: number, length: number, size: number): boolean {
	return Math.min(start, start + length) < 0 || Math.max(start, start + length) > size;
}

/** Whether no pixel of the source rect is in the bitmap: then GDI paints nothing in any stretch mode. */
function liesBeside({ sx, sy, sw, sh }: BlitRequest, { width, height }: { width: number; height: number }): boolean {
	return Math.max(sx, sx + sw) <= 0 || Math.min(sx, sx + sw) >= width || Math.max(sy, sy + sh) <= 0 || Math.min(sy, sy + sh) >= height;
}

/** A decoded source DIB (top-down RGBA pixels). */
interface DecodedSource {
	pixels: ImageData;
	/** The DC's colour adjustment, for a HALFTONE StretchBlt / StretchDIBits. */
	adjust?: (rgb: Int32Array) => void;
	adjustAfterSampling?: boolean;
	/** Per-channel curves applied to the sampled colour after a palette adjustment. */
	curves?: (rgb: Int32Array) => void;
}

/**
 * Decodes the record's source DIB, resolving the source rect's origin. The
 * source of a StretchBlt / StretchDIBits (`req.stretch`) under the HALFTONE
 * stretch mode carries the DC's colour adjustment (`adjust`,
 * `emf-gdi-color-adjust.ts`), which the halftone stretch applies to the
 * source between its despeckle filter and resampling for combined
 * adjustments, or after sampling/sharpening for isolated channel curves.
 * Direct StretchDIBits skips the enlargement pre-filter. BitBlt never goes
 * through the halftone engine, so it has none.
 */
function decodeSource(
	rCtx: EmfGdiReplayCtx,
	req: BlitRequest,
	rotated = false,
): { decoded: DecodedSource; req: BlitRequest } | null {
	if (!req.source) {
		return null;
	}
	const image = decodeDibToImageData(
		rCtx.view,
		req.source.bmi,
		req.source.bits,
		req.source.cbBits,
		req.source.palColors ? paletteEntries(rCtx.state) : null,
	);
	if (!image) {
		return null;
	}
	const ca = rCtx.state.colorAdjustment;
	if (req.stretch && rCtx.state.stretchBltMode === HALFTONE && rCtx.halftoneRotatedAdjusts === undefined) {
		// The first HALFTONE blit decides whether rotated blits are adjusted.
		rCtx.halftoneRotatedAdjusts = !rotated && !!ca;
	}
	const halftone = req.stretch && rCtx.state.stretchBltMode === HALFTONE && ca;
	const channelOnly = isChannelOnlyColorAdjustment(ca);
	const split = halftone && !channelOnly ? splitColorAdjustment(ca) : undefined;
	const adjust = halftone
		? ((rgb: Int32Array): void => colorAdjustRgb(rgb, split?.palette ?? ca))
		: undefined;
	const curves = split?.curves;
	let { sy } = req;
	// GDI counts the rows from below, and those of a top-down DIB only in a plain copy of rows that do not all exist.
	const bottomUp = rCtx.view.getInt32(req.source.bmi + 8, true) > 0;
	if (req.dibOrigin === 'bottom-left' && (bottomUp || (req.plan.kind === 'copy' && reachesOver(sy, req.sh, image.height)))) {
		sy = image.height - sy - req.sh;
	}
	return {
		decoded: { pixels: image, adjust, adjustAfterSampling: channelOnly, curves: curves ? (rgb: Int32Array): void => colorAdjustRgb(rgb, curves) : undefined },
		req: { ...req, sy },
	};
}

// ---------------------------------------------------------------------------
// Plan execution
// ---------------------------------------------------------------------------

function fillRectWith(
	ctx: CanvasContext,
	style: string,
	gco: GlobalCompositeOperation,
	req: BlitRequest,
): void {
	const prevGco = ctx.globalCompositeOperation;
	const prevFill = ctx.fillStyle;
	ctx.save();
	// Canvas pixels, whatever transform a nested metafile's host left active.
	ctx.setTransform(1, 0, 0, 1, 0, 0);
	ctx.globalCompositeOperation = gco;
	ctx.fillStyle = style;
	ctx.fillRect(req.dx, req.dy, req.dw, req.dh);
	ctx.restore();
	ctx.globalCompositeOperation = prevGco;
	ctx.fillStyle = prevFill;
}

/**
 * Exact ternary path: reads D back, builds S (scaled and mirrored like GDI)
 * and P, evaluates the ROP3 function per pixel, and composites the opaque
 * result through `drawImage` so the active clip still applies (unlike a raw
 * `putImageData`).
 */
/**
 * ROP3 codes that combine ONE operand with the destination through AND, OR
 * or XOR, expressed as `[operand-only ROP index, blend mode]`: the operand
 * layer is evaluated alone (its result does not depend on D) and composited
 * with a blend mode that equals the bitwise op for black/white operands
 * (multiply = AND, screen = OR, difference = XOR) and approximates it for
 * other colours. Used when the destination cannot be read back (SVG output
 * with `exactRasterOps: false`), where the exact per-pixel evaluation is
 * impossible, and as the stand-in for pixels under text that the pure-
 * JavaScript raster mirror does not know and whose result mixes destination
 * bits within a channel (`splitUnknownDestination`); the transparent-bitmap
 * idiom (SRCAND mask + SRCPAINT/SRCINVERT image) is exact this way.
 */
const ROP3_BLEND_APPROX: Record<number, [number, GlobalCompositeOperation]> = {
	0x88: [0xcc, 'multiply'], // SRCAND: S & D
	0x22: [0x33, 'multiply'], // ~S & D
	0xee: [0xcc, 'screen'], // SRCPAINT: S | D
	0xbb: [0x33, 'screen'], // MERGEPAINT: ~S | D
	0x66: [0xcc, 'difference'], // SRCINVERT: S ^ D
	0x99: [0x33, 'difference'], // ~(S ^ D)
	0xa0: [0xf0, 'multiply'], // P & D
	0x0a: [0x0f, 'multiply'], // ~P & D
	0xfa: [0xf0, 'screen'], // P | D
	0xaf: [0x0f, 'screen'], // ~P | D
	0x5a: [0xf0, 'difference'], // PATINVERT: P ^ D
	0xa5: [0x0f, 'difference'], // ~(P ^ D)
};

function runTernary(rCtx: EmfGdiReplayCtx, req: BlitRequest, index: number, usesP: boolean, usesS: boolean): void {
	const { ctx } = rCtx;
	const rect = clampPositiveRect(req.dx, req.dy, req.dw, req.dh, rCtx.canvasW, rCtx.canvasH);
	if (!rect) {
		return;
	}
	if (typeof ctx.getImageData !== 'function') {
		emfWarn('runTernary: context cannot read pixels back; ROP3 skipped');
		return;
	}
	let blend: GlobalCompositeOperation = 'source-over';
	if (!canReadBack(ctx) && rop3Operands(index).usesD) {
		const approx = ROP3_BLEND_APPROX[index];
		if (!approx) {
			emfWarn(`runTernary: ROP3 0x${index.toString(16)} needs the destination, which SVG output without a raster mirror cannot read; skipped`);
			return;
		}
		[index, blend] = approx;
		usesP = rop3Operands(index).usesP;
		usesS = rop3Operands(index).usesS;
	}
	const brush = realizeBrush(rCtx.state);
	if (usesP && brush.kind === 'none') {
		return;
	}
	const layer = createTempCanvas(rect.w, rect.h);
	if (!layer) {
		return;
	}
	let src: ImageData | null = null;
	if (usesS) {
		const decoded = decodeSource(rCtx, req);
		if (!decoded) {
			return;
		}
		drawSourceMapped(rCtx, layer.ctx, decoded.decoded, decoded.req, rect.x, rect.y);
		src = canvasGetImageData(layer.ctx, 0, 0, rect.w, rect.h);
	}
	const dst = canvasGetImageData(ctx, rect.x, rect.y, rect.w, rect.h);
	const pattern = patternOperand(rCtx, brush);
	applyRop3(dst, src, pattern, index, rect.x, rect.y);
	// Pixels under text the SVG backend's raster mirror cannot draw: keep
	// every destination-independent result exact and let the SVG renderer
	// apply the rest against the real glyphs (see splitUnknownDestination).
	const unknown = blend === 'source-over' && rop3Operands(index).usesD ? unknownDestination(ctx, rect) : null;
	let layers: BlendLayer[] = [];
	if (unknown) {
		const sd = src ? src.data : null;
		const pAt = (i: number): number =>
			typeof pattern === 'number' ? pattern : pattern(rect.x + (i % rect.w), rect.y + Math.floor(i / rect.w));
		const sAt = (i: number): number => (sd ? (sd[i * 4] << 16) | (sd[i * 4 + 1] << 8) | sd[i * 4 + 2] : 0);
		const approx = ROP3_BLEND_APPROX[index];
		layers = splitUnknownDestination(
			dst.data,
			rect.w * rect.h,
			unknown,
			(i, d) => evalRop3(index, pAt(i), sAt(i), d),
			approx ? (i) => ({ color: evalRop3(approx[0], pAt(i), sAt(i), 0), mode: approx[1] }) : undefined,
		);
	}
	canvasPutImageData(layer.ctx, dst, 0, 0);
	ctx.save();
	ctx.setTransform(1, 0, 0, 1, 0, 0);
	ctx.globalCompositeOperation = blend;
	ctx.globalAlpha = 1;
	canvasDrawImage(ctx, layer.canvas, rect.x, rect.y, rect.w, rect.h);
	ctx.restore();
	drawBlendLayers(ctx, rect, layers);
}

/**
 * The sign of `v + e * dx + e^2 * dy` for an infinitesimal `e > 0`: the sign
 * a quantity that is linear in the device position takes at a pixel centre
 * nudged right by `e` and down by `e^2` (`dx`, `dy`: its derivatives along
 * device x and y).
 */
function nudgedSign(v: number, dx: number, dy: number): number {
	return v !== 0 ? Math.sign(v) : dx !== 0 ? Math.sign(dx) : Math.sign(dy);
}

/** Whether `0 <= n < den` holds for the nudged numerator `n` (see {@link nudgedSign}). */
function inHalfOpen(n: number, den: number, dx: number, dy: number): boolean {
	return nudgedSign(n, dx, dy) >= 0 && nudgedSign(n - den, dx, dy) < 0;
}

/**
 * `floor(num / den)` for the nudged numerator `num` (see {@link nudgedSign}):
 * an exact multiple of `den` that the nudge moves down counts as the
 * texel below.
 */
function nudgedFloor(num: number, den: number, dx: number, dy: number): number {
	const q = Math.floor(num / den);
	return num === q * den && nudgedSign(0, dx, dy) < 0 ? q - 1 : q;
}

/**
 * Full-affine (rotated/skewed `EMR_SETWORLDTRANSFORM`) bitmap blit for
 * BitBlt/StretchBlt/StretchDIBits, done the way GDI does it: per DEVICE
 * pixel, never by resampling a local raster.
 *
 * GDI turns the destination rectangle into a parallelogram in device 28.4
 * fixed point (FIX): the corners the logical (x, y), (x + w, y) and
 * (x, y + h) map to, each through `fixPoint` (the transform's linear part
 * and its translation rounded to FIX separately), the fourth corner
 * implied. A device pixel is painted when its centre (FIX `16 * x`) lies in
 * the parallelogram, half-open on the far edges (`0 <= u, v < 1` in the
 * parallelogram's own coordinates); its source texel is the one the centre
 * maps back to (`floor(u * |sw|)`, `floor(v * |sh|)`, counted inward from the
 * anchor for a mirrored source), with the ROP3 evaluated against that very
 * device pixel's destination value (D) and the brush pattern sampled there
 * (P). All of it is exact integer arithmetic on the FIX corners; matched
 * against real GDI rotated, mirrored, stretched and skewed blits (see the
 * `raster-blit-*` fixtures).
 *
 * A centre that falls exactly on an edge or on a texel boundary is decided
 * as if it sat an infinitesimal to the right and a smaller one further down
 * (`nudgedSign`): 360 of 360 whole-degree rotations and every
 * `raster-blit-*` fixture pixel-exact.
 *
 * The painted pixels reach the canvas through `rewritePixels`, so the
 * active clip applies.
 */
function executeRotatedBlit(
	rCtx: EmfGdiReplayCtx,
	logDx: number,
	logDy: number,
	logDw: number,
	logDh: number,
	rop: number,
	source: BlitRequest['source'],
	sx: number,
	sy: number,
	sw: number,
	sh: number,
	dibOrigin: 'top-left' | 'bottom-left',
	stretch: boolean,
): void {
	const { ctx } = rCtx;
	const index = rop3Index(rop);
	if (index === 0xaa) {
		return; // D: leaves the destination untouched.
	}
	const operands = rop3Operands(index);
	if (!canReadBack(ctx) && operands.usesD) {
		emfWarn('executeRotatedBlit: rotated destination-reading ROP3 needs pixel read-back; skipped in SVG output');
		return;
	}
	if (typeof ctx.getImageData !== 'function') {
		emfWarn('executeRotatedBlit: context cannot read pixels back; rotated ROP3 skipped');
		return;
	}
	if (logDw === 0 || logDh === 0) {
		return;
	}

	const brush = realizeBrush(rCtx.state);
	if (operands.usesP && brush.kind === 'none') {
		return;
	}
	const pattern = patternOperand(rCtx, brush);

	// The source texels, unscaled: GDI samples the source bitmap itself.
	let src: ImageData | null = null;
	let srcX = sx;
	let srcY = sy;
	let adjustTexel: ((rgb: number, x: number, y: number) => number) | undefined;
	if (operands.usesS) {
		const decoded = decodeSource(rCtx, {
			plan: { kind: 'ternary', index, operands },
			dx: 0,
			dy: 0,
			dw: logDw,
			dh: logDh,
			source,
			sx,
			sy,
			sw,
			sh,
			dibOrigin,
			stretch,
		}, true);
		if (!decoded) {
			return;
		}
		src = decoded.decoded.pixels;
		if (decoded.decoded.adjust && rCtx.halftoneRotatedAdjusts) {
			// Only when an unrotated adjusted HALFTONE blit came first (see
			// EmfGdiReplayCtx.halftoneRotatedAdjusts). Each device pixel takes its
			// texel, quantised with the dither at the pixel's own position (the
			// pattern anchored at the device origin), then mapped.
			const { adjust, adjustAfterSampling, curves } = decoded.decoded;
			const startX = ditherStartX(0, rCtx.state.brushOrgX);
			const startY = ditherStartY(0, rCtx.state.brushOrgY);
			const triple = new Int32Array(3);
			adjustTexel = (rgb: number, x: number, y: number): number => {
				triple[0] = (rgb >> 16) & 0xff;
				triple[1] = (rgb >> 8) & 0xff;
				triple[2] = rgb & 0xff;
				if (!adjustAfterSampling) {
					const t = ditherThreshold(startX, startY, x, y);
					for (let c = 0; c < 3; c++) {
						triple[c] = ditherQuantize(triple[c], t);
					}
				}
				adjust(triple);
				curves?.(triple);
				return (triple[0] << 16) | (triple[1] << 8) | triple[2];
			};
		}
		srcX = decoded.req.sx;
		srcY = decoded.req.sy;
	}
	// decodeSource has already turned a bottom-up DIB's source rect into
	// top-down image rows; a negative source extent mirrors, addressing texels
	// from the anchor inward.
	const texel = (ix: number, iy: number): number => {
		if (!src) {
			return 0;
		}
		let tx = sw < 0 ? srcX - 1 - ix : srcX + ix;
		let ty = sh < 0 ? srcY - 1 - iy : srcY + iy;
		tx = Math.max(0, Math.min(src.width - 1, tx));
		ty = Math.max(0, Math.min(src.height - 1, ty));
		const i = (ty * src.width + tx) * 4;
		return (src.data[i] << 16) | (src.data[i + 1] << 8) | src.data[i + 2];
	};
	paintParallelogram(
		rCtx,
		fixPoint(rCtx, logDx, logDy),
		fixPoint(rCtx, logDx + logDw, logDy),
		fixPoint(rCtx, logDx, logDy + logDh),
		sw,
		sh,
		(ix, iy, x, y, d) => {
			let s = operands.usesS ? texel(ix, iy) : 0;
			if (adjustTexel && operands.usesS) {
				s = adjustTexel(s, x, y);
			}
			const p = typeof pattern === 'function' ? pattern(x, y) : pattern;
			return evalRop3(index, p, s, d);
		},
	);
}

/**
 * Paints the device parallelogram whose corners are the FIX points `a`
 * (the source's top-left), `b` (top-right, exclusive) and `q` (bottom-left,
 * exclusive), the way GDI maps a bitmap onto one (rotated/skewed blits,
 * PlgBlt): a device pixel is painted when its centre lies inside, half-open
 * on the far edges, and its source texel is (`ix`, `iy`) in `[0, |sw|)` x
 * `[0, |sh|)`, counted from the `a` corner (see {@link executeRotatedBlit}
 * for the exact tie rules). `pixel(ix, iy, x, y, d)` returns the colour to
 * write at device pixel (`x`, `y`) over destination `d`, or -1 to leave it.
 * The active clip applies (`rewritePixels`).
 */
export function paintParallelogram(
	rCtx: EmfGdiReplayCtx,
	a: [number, number],
	b: [number, number],
	q: [number, number],
	sw: number,
	sh: number,
	pixel: (ix: number, iy: number, x: number, y: number, d: number) => number,
): void {
	const [ax, ay] = a;
	const exx = b[0] - ax;
	const exy = b[1] - ay;
	const eyx = q[0] - ax;
	const eyy = q[1] - ay;
	let det = exx * eyy - exy * eyx;
	if (det === 0) {
		return;
	}
	const sign = det < 0 ? -1 : 1;
	det *= sign;
	const xs = [ax, b[0], q[0], b[0] + eyx];
	const ys = [ay, b[1], q[1], b[1] + eyy];
	const x0 = Math.max(0, Math.floor(Math.min(...xs) / 16) - 1);
	const y0 = Math.max(0, Math.floor(Math.min(...ys) / 16) - 1);
	const x1 = Math.min(rCtx.canvasW, Math.ceil(Math.max(...xs) / 16) + 2);
	const y1 = Math.min(rCtx.canvasH, Math.ceil(Math.max(...ys) / 16) + 2);
	if (x1 <= x0 || y1 <= y0) {
		return;
	}
	const asw = Math.abs(sw) || 1;
	const ash = Math.abs(sh) || 1;
	// Derivatives of the u and v numerators along device x and y.
	const dux = sign * eyy;
	const duy = -sign * eyx;
	const dvx = -sign * exy;
	const dvy = sign * exx;
	rewritePixels(rCtx.ctx, { x: x0, y: y0, w: x1 - x0, h: y1 - y0 }, (x, y, d) => {
		const px = x * 16 - ax;
		const py = y * 16 - ay;
		const un = sign * (px * eyy - py * eyx);
		const vn = sign * (exx * py - exy * px);
		// A centre exactly on an edge or a texel boundary is decided as if it
		// were nudged right by an infinitesimal, then down by a smaller one
		// (GDI's top-left rule; 360 of 360 whole-degree rotations exact).
		if (!inHalfOpen(un, det, dux, duy) || !inHalfOpen(vn, det, dvx, dvy)) {
			return -1;
		}
		const ix = Math.min(asw - 1, nudgedFloor(un * asw, det, dux, duy));
		const iy = Math.min(ash - 1, nudgedFloor(vn * ash, det, dvx, dvy));
		return pixel(ix, iy, x, y, d);
	});
}

/**
 * GDI addresses a mirrored destination from its anchor pixel inward: a
 * negative extent `w` at `x` covers device pixels `x+w+1 .. x`, one pixel
 * right of Canvas's `[x+w, x)`. Shift by one device pixel to match.
 */
function alignMirroredDest(rCtx: EmfGdiReplayCtx, req: BlitRequest): BlitRequest {
	const pxX = gdiDevicePixelX(rCtx);
	const pxY = gdiDevicePixelY(rCtx);
	return {
		...req,
		dx: req.dw < 0 ? req.dx + pxX : req.dx,
		dy: req.dh < 0 ? req.dy + pxY : req.dy,
	};
}

/**
 * An axis-aligned PlgBlt is a SRCCOPY StretchBlt: under the HALFTONE stretch
 * mode it goes through the halftone engine (with the colour adjustment), which
 * a PlgBlt of any other mode does not need. `dx` / `dy` are the anchor's canvas
 * pixel, `dw` / `dh` the signed extents.
 */
export function executePlgBltAsStretch(
	rCtx: EmfGdiReplayCtx,
	dx: number,
	dy: number,
	dw: number,
	dh: number,
	source: BlitRequest['source'],
	r: { sx: number; sy: number; sw: number; sh: number },
): void {
	executeBlit(rCtx, {
		plan: classifyRop3(0x00cc0020),
		dx,
		dy,
		dw,
		dh,
		source,
		...r,
		dibOrigin: 'top-left',
		stretch: true,
	});
}

function executeBlit(rCtx: EmfGdiReplayCtx, request: BlitRequest): void {
	const { ctx } = rCtx;
	const req = alignMirroredDest(rCtx, request);
	const plan = req.plan;
	switch (plan.kind) {
		case 'noop':
			return;
		case 'solid':
			fillRectWith(ctx, plan.color === 'black' ? '#000000' : '#ffffff', 'source-over', req);
			return;
		case 'invert-dest':
			fillRectWith(ctx, '#ffffff', 'difference', req);
			return;
		case 'copy': {
			const decoded = decodeSource(rCtx, req);
			if (decoded && !(req.dibOrigin === 'bottom-left' && liesBeside(decoded.req, decoded.decoded.pixels))) {
				drawSourceMapped(rCtx, ctx, decoded.decoded, decoded.req, 0, 0);
			}
			return;
		}
		case 'ternary': {
			// PATCOPY with a solid (or null) brush needs no read-back.
			const brush = realizeBrush(rCtx.state);
			if (plan.index === 0xf0 && brush.kind !== 'tile') {
				if (brush.kind === 'solid') {
					fillRectWith(ctx, rCtx.state.brushColor, 'source-over', req);
				}
				return;
			}
			runTernary(rCtx, req, plan.index, plan.operands.usesP, plan.operands.usesS);
		}
	}
}

// ---------------------------------------------------------------------------
// Record parsing
// ---------------------------------------------------------------------------

export function sourceOf(
	offset: number,
	offBmi: number,
	cbBmi: number,
	offBits: number,
	cbBits: number,
	usage = 0,
): BlitRequest['source'] {
	return offBmi > 0 && cbBmi > 0 && offBits > 0 && cbBits > 0
		? { bmi: offset + offBmi, bits: offset + offBits, cbBits, ...(usage === 1 ? { palColors: true } : {}) }
		: null;
}

/**
 * EMR_BITBLT (76) / EMR_STRETCHBLT (77). XformSrc maps the source DC's
 * coordinates into the recorded bitmap, which GDI usually crops to the
 * region actually read.
 */
function handleBlt(
	rCtx: EmfGdiReplayCtx,
	offset: number,
	dataOff: number,
	recSize: number,
	stretch: boolean,
): boolean {
	const { view } = rCtx;
	// The fixed part is 100 bytes (108 for STRETCHBLT); tolerate a short
	// BITBLT that stops before cbBitsSrc when no source is attached.
	if (recSize < (stretch ? 108 : 96)) {
		return true;
	}
	const xDest = view.getInt32(dataOff + 16, true);
	const yDest = view.getInt32(dataOff + 20, true);
	const cxDest = view.getInt32(dataOff + 24, true);
	const cyDest = view.getInt32(dataOff + 28, true);
	const rop = view.getUint32(dataOff + 32, true);
	const xSrc = view.getInt32(dataOff + 36, true);
	const ySrc = view.getInt32(dataOff + 40, true);
	const m11 = readFloat(view, dataOff + 44);
	const m12 = readFloat(view, dataOff + 48);
	const m21 = readFloat(view, dataOff + 52);
	const m22 = readFloat(view, dataOff + 56);
	const mdx = readFloat(view, dataOff + 60);
	const mdy = readFloat(view, dataOff + 64);
	const cxSrc = stretch ? view.getInt32(dataOff + 92, true) : cxDest;
	const cySrc = stretch ? view.getInt32(dataOff + 96, true) : cyDest;
	const source =
		recSize >= 100
			? sourceOf(
					offset,
					view.getUint32(dataOff + 76, true),
					view.getUint32(dataOff + 80, true),
					view.getUint32(dataOff + 84, true),
					view.getUint32(dataOff + 88, true),
					view.getUint32(dataOff + 72, true),
				)
			: null;
	// An all-zero XformSrc (seen from some writers) means identity.
	const identity = m11 === 0 && m22 === 0 && m12 === 0 && m21 === 0;
	const a = identity ? 1 : m11;
	const d = identity ? 1 : m22;
	const srcRect = {
		sx: a * xSrc + (identity ? 0 : m21 * ySrc + mdx),
		sy: d * ySrc + (identity ? 0 : m12 * xSrc + mdy),
		sw: a * cxSrc,
		sh: d * cySrc,
	};
	if (hasWorldRotation(rCtx)) {
		executeRotatedBlit(
			rCtx,
			xDest,
			yDest,
			cxDest,
			cyDest,
			rop,
			source,
			srcRect.sx,
			srcRect.sy,
			srcRect.sw,
			srcRect.sh,
			'top-left',
			stretch,
		);
		return true;
	}
	executeBlit(rCtx, {
		plan: classifyRop3(rop),
		dx: gmx(rCtx, xDest),
		dy: gmy(rCtx, yDest),
		dw: gmw(rCtx, cxDest),
		dh: gmh(rCtx, cyDest),
		source,
		...srcRect,
		dibOrigin: 'top-left',
		stretch,
	});
	return true;
}

/** EMR_STRETCHDIBITS (81): the source rect addresses the DIB in DIB coordinates. */
function handleStretchDibits(
	rCtx: EmfGdiReplayCtx,
	offset: number,
	dataOff: number,
	recSize: number,
): boolean {
	const { view } = rCtx;
	if (recSize < 80) {
		return true;
	}
	const xDest = view.getInt32(dataOff + 16, true);
	const yDest = view.getInt32(dataOff + 20, true);
	const cxDest = view.getInt32(dataOff + 64, true);
	const cyDest = view.getInt32(dataOff + 68, true);
	const rop = view.getUint32(dataOff + 60, true);
	const source = sourceOf(
		offset,
		view.getUint32(dataOff + 40, true),
		view.getUint32(dataOff + 44, true),
		view.getUint32(dataOff + 48, true),
		view.getUint32(dataOff + 52, true),
		view.getUint32(dataOff + 56, true),
	);
	const sx = view.getInt32(dataOff + 24, true);
	const sy = view.getInt32(dataOff + 28, true);
	const sw = view.getInt32(dataOff + 32, true);
	const sh = view.getInt32(dataOff + 36, true);
	if (hasWorldRotation(rCtx)) {
		executeRotatedBlit(rCtx, xDest, yDest, cxDest, cyDest, rop, source, sx, sy, sw, sh, 'bottom-left', true);
		return true;
	}
	executeBlit(rCtx, {
		plan: classifyRop3(rop),
		dx: gmx(rCtx, xDest),
		dy: gmy(rCtx, yDest),
		dw: gmw(rCtx, cxDest),
		dh: gmh(rCtx, cyDest),
		source,
		sx,
		sy,
		sw,
		sh,
		dibOrigin: 'bottom-left',
		stretch: true,
	});
	return true;
}

// ---------------------------------------------------------------------------
// Dispatcher
// ---------------------------------------------------------------------------

export function handleEmfGdiBitmapRecord(
	rCtx: EmfGdiReplayCtx,
	recType: number,
	offset: number,
	dataOff: number,
	recSize: number,
): boolean {
	switch (recType) {
		case EMR_BITBLT:
			return handleBlt(rCtx, offset, dataOff, recSize, false);
		case EMR_STRETCHBLT:
			return handleBlt(rCtx, offset, dataOff, recSize, true);
		case EMR_STRETCHDIBITS:
			return handleStretchDibits(rCtx, offset, dataOff, recSize);
		default:
			return false;
	}
}
