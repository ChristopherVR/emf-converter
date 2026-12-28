/**
 * In-order EMF+ `DrawImage` / `DrawImagePoints`.
 *
 * An image draw is painted the moment its record is replayed, so it keeps
 * its true z-order (shapes recorded after it paint over it) and the clip
 * active at that record, exactly as GDI+ paints it. That needs the image's
 * content synchronously, which the async pre-decode pass
 * (`emf-plus-image-predecode.ts`) provides through
 * `EmfPlusReplayCtx.imageCache`:
 *
 * - PNG output composites the bitmap resampled the way GDI+ does
 *   (`emf-plus-image-resample.ts`) at an integer device offset under an
 *   identity transform (so Canvas copies it unfiltered), through the
 *   canvas's live clip.
 * - SVG output embeds the ORIGINAL encoded bytes of a browser-native image
 *   (PNG/JPEG/GIF/WebP) at the current paint position and clip, never a
 *   re-encoded copy; other formats (a GDI+ pixel bitmap, BMP) are embedded
 *   as pixels. When the SVG context has a hidden raster mirror (for exact
 *   raster operations) the GDI+-resampled bitmap is painted onto it too, so
 *   a later destination-reading operation sees the image.
 * - An embedded metafile is replayed record by record straight into the
 *   destination (see {@link drawNestedMetafile}), so it stays vector.
 *
 * An image effect (`emf-plus-image-effects.ts`, DrawImagePoints flag E) is
 * applied to the source rectangle's decoded pixels before any of this (an
 * expanded blur growing it, see {@link effectedDraw}), so SVG output then
 * embeds the effected pixels rather than the original bytes. When the
 * pixels are not available (an image the environment cannot decode, such
 * as a JPEG without a canvas backend) the image is drawn without the
 * effect.
 *
 * A draw this module cannot resolve (no decoder was available ahead of
 * time) returns `false`, and the caller keeps the older deferred path.
 *
 * @module emf-plus-draw-image
 */

import { describeClip } from './drawing-poll';
import { canvasDrawImage, canvasPutImageData, createImageDataCompat, createTempCanvas } from './emf-canvas-helpers';
import { decodeBmpFile, payloadSize, sniffImageMime } from './emf-image-payload';
import { mulMatrix } from './emf-plus-brush-gradient';
import {
	applyImageEffectToRect,
	premultipliedPlaybackSource,
	type EmfPlusImageEffect,
} from './emf-plus-image-effects';
import { MAX_NESTED_METAFILE_DEPTH } from './emf-plus-image-predecode';
import { resampleImage } from './emf-plus-image-resample';
import { plusWorldMatrix } from './emf-plus-state-handlers';
import { isSvgContext } from './svg-capabilities';
import type { ImagePayload, SvgContext } from './svg-context';
import type {
	CanvasContext,
	DeferredImageDraw,
	EmfPlusImage,
	EmfPlusPreDecodedImage,
	EmfPlusReplayCtx,
	ReplayOptions,
	TransformMatrix,
} from './emf-types';

type DecodedBitmap = Extract<EmfPlusPreDecodedImage, { kind: 'bitmap' }>;

/** The drawing surface size, when the context exposes its canvas. */
function surfaceSize(ctx: CanvasContext): { w: number; h: number } | null {
	const canvas = (ctx as { canvas?: { width?: unknown; height?: unknown } }).canvas;
	const w = canvas?.width;
	const h = canvas?.height;
	return typeof w === 'number' && typeof h === 'number' && w > 0 && h > 0 ? { w, h } : null;
}

/** A scratch canvas holding `w` x `h` RGBA pixels, or `null` without canvas support. */
function pixelsCanvas(rgba: Uint8ClampedArray, w: number, h: number): ReturnType<typeof createTempCanvas> {
	const temp = createTempCanvas(w, h);
	if (!temp) {
		return null;
	}
	canvasPutImageData(temp.ctx, createImageDataCompat(rgba, w, h), 0, 0);
	return temp;
}

/**
 * Paints a decoded bitmap onto a raster context: resampled per device
 * pixel the way GDI+ does and composited at an integer offset when the
 * draw has a resampling spec, otherwise scaled by Canvas under the
 * recorded transform. Either way it goes through the context's live clip.
 * Returns `false` when the backend cannot take it.
 */
export function paintBitmapRaster(ctx: CanvasContext, bitmap: DecodedBitmap, draw: DeferredImageDraw): boolean {
	const size = surfaceSize(ctx);
	if (draw.resample && size) {
		const block = resampleImage(bitmap.rgba, bitmap.width, bitmap.height, draw.resample, size);
		if (block) {
			const out = pixelsCanvas(block.rgba, block.w, block.h);
			if (!out) {
				return false;
			}
			ctx.save();
			try {
				ctx.setTransform(1, 0, 0, 1, 0, 0);
				ctx.imageSmoothingEnabled = false;
				canvasDrawImage(ctx, out.canvas, block.x, block.y, block.w, block.h);
			} finally {
				ctx.restore();
			}
			return true;
		}
	}
	const src = pixelsCanvas(bitmap.rgba, bitmap.width, bitmap.height);
	if (!src) {
		return false;
	}
	ctx.save();
	try {
		ctx.setTransform(...draw.transform);
		canvasDrawImage(ctx, src.canvas, draw.dx, draw.dy, draw.dw, draw.dh);
	} finally {
		ctx.restore();
	}
	return true;
}

/**
 * The SVG payload for an image: its original bytes when they are a
 * browser-native format, else decoded pixels (pre-decoded, or a BMP decoded
 * in pure JavaScript), else `null`.
 */
export function svgImagePayload(img: EmfPlusImage, bitmap: DecodedBitmap | null): ImagePayload | null {
	if (!img.data) {
		return null;
	}
	const bytes = new Uint8Array(img.data.slice(0));
	const mime = sniffImageMime(bytes);
	if (mime) {
		return { kind: 'encoded', bytes, mime };
	}
	if (bitmap) {
		return { kind: 'rgba', data: bitmap.rgba, width: bitmap.width, height: bitmap.height };
	}
	return decodeBmpFile(bytes.buffer as ArrayBuffer);
}

/**
 * Embeds a bitmap into an SVG context at the current paint position and
 * clip (and mirrors it onto the hidden raster, when there is one).
 * `pixelsOnly` embeds `bitmap`'s pixels even for a browser-native image
 * (they carry an image effect the original bytes lack).
 */
function paintBitmapSvg(
	svg: SvgContext,
	img: EmfPlusImage,
	bitmap: DecodedBitmap | null,
	draw: DeferredImageDraw,
	pixelsOnly = false,
): boolean {
	const payload: ImagePayload | null =
		pixelsOnly && bitmap
			? { kind: 'rgba', data: bitmap.rgba, width: bitmap.width, height: bitmap.height }
			: svgImagePayload(img, bitmap);
	if (!payload) {
		return false;
	}
	const slot = svg.reserveSlot();
	const block =
		svg.imageResampling === 'exact' && bitmap && draw.resample
			? resampleImage(bitmap.rgba, bitmap.width, bitmap.height, draw.resample, {
					w: svg.canvas.width,
					h: svg.canvas.height,
				})
			: null;
	const natural = draw.resample ? payloadSize(payload) : null;
	if (block) {
		// Baked at device resolution with GDI+'s own kernel: exactly the
		// pixels the PNG output paints.
		const pixels: ImagePayload = { kind: 'rgba', data: block.rgba, width: block.w, height: block.h };
		svg.fillSlot(slot, pixels, [1, 0, 0, 1, 0, 0], block.x, block.y, block.w, block.h);
	} else if (draw.resample && natural) {
		const r = draw.resample;
		svg.fillSlotCropped(slot, payload, r.toDevice, natural, r.srcX, r.srcY, r.srcW, r.srcH);
	} else {
		svg.fillSlot(slot, payload, draw.transform, draw.dx, draw.dy, draw.dw, draw.dh);
	}
	if (svg.shadow && bitmap) {
		paintBitmapRaster(svg.shadow, bitmap, draw);
	}
	return true;
}

/**
 * A `DrawImage`/`DrawImagePoints` record's source rectangle: its unit
 * (`UnitPixel` = 2 for a bitmap), the rectangle, and `toWorld`, which maps
 * source coordinates to world coordinates (the destination rectangle or
 * parallelogram).
 */
export interface ImageDrawSource {
	unit: number;
	srcX: number;
	srcY: number;
	srcW: number;
	srcH: number;
	toWorld: (sx: number, sy: number, sw: number, sh: number) => TransformMatrix;
}

/** GDI+ `UnitPixel`: the source-rectangle unit of a metafile image drawn in its own device pixels. */
const UNIT_PIXEL = 2;

/**
 * Replays a nested EMF's records into `ctx` under `toCanvas` (its device
 * pixels to canvas pixels), returning its own deferred image draws, or
 * `null` when the bytes are not an EMF. Registered by
 * `emf-record-replay.ts` (see {@link registerNestedMetafileReplayer}),
 * which this module cannot import without an import cycle.
 */
export type NestedMetafileReplayer = (
	bytes: ArrayBuffer,
	ctx: CanvasContext,
	canvasW: number,
	canvasH: number,
	toCanvas: TransformMatrix,
	options: ReplayOptions,
) => DeferredImageDraw[] | null;

let nestedReplayer: NestedMetafileReplayer | null = null;

/** Installs the nested-metafile replayer (called once by `emf-record-replay.ts`). */
export function registerNestedMetafileReplayer(fn: NestedMetafileReplayer): void {
	nestedReplayer = fn;
}

/**
 * `toDevice` (nested source pixels to device pixels, from the destination
 * parallelogram) re-scaled so the source rectangle's first and last pixel
 * land on the destination's first and last pixel: each axis scales by
 * `(destination length - 1) / (source length - 1)`, measured in device
 * pixels, about the source rectangle's origin. Falls back to `toDevice` for
 * a source or destination of one pixel or less.
 */
function inclusiveNestedMapping(
	toDevice: TransformMatrix,
	srcX: number,
	srcY: number,
	srcW: number,
	srcH: number,
): TransformMatrix {
	const [a, b, c, d, e, f] = toDevice;
	const lengthU = Math.hypot(a, b) * srcW;
	const lengthV = Math.hypot(c, d) * srcH;
	if (!(srcW > 1 && srcH > 1 && lengthU > 1 && lengthV > 1)) {
		return toDevice;
	}
	const ku = ((lengthU - 1) / lengthU) * (srcW / (srcW - 1));
	const kv = ((lengthV - 1) / lengthV) * (srcH / (srcH - 1));
	const na = a * ku;
	const nb = b * ku;
	const nc = c * kv;
	const nd = d * kv;
	return [na, nb, nc, nd, e + (a - na) * srcX + (c - nc) * srcY, f + (b - nb) * srcX + (d - nd) * srcY];
}

/**
 * Draws an embedded metafile image by replaying its records straight into
 * the destination context, instead of rasterising it on its own and
 * scaling the bitmap: every shape stays exact at the destination scale (and
 * vector in SVG output), under the clip active at the `DrawImage` record
 * intersected with the destination parallelogram, which GDI+ clips a
 * metafile's playback to. The source rectangle is in the nested metafile's
 * device pixels (GDI+ records its frame converted to pixels), so
 * `toWorld` of it places those pixels on the destination. Returns
 * `false` when the metafile cannot be replayed this way (a WMF, a source
 * unit other than pixels, the nesting cap, or no replayer registered).
 */
function drawNestedMetafile(
	rCtx: EmfPlusReplayCtx,
	img: EmfPlusImage,
	cached: EmfPlusPreDecodedImage | undefined,
	source: ImageDrawSource | undefined,
): boolean {
	const depth = rCtx.nestingDepth ?? 0;
	if (!nestedReplayer || !source || !img.data || source.unit !== UNIT_PIXEL || depth >= MAX_NESTED_METAFILE_DEPTH) {
		return false;
	}
	const { srcX, srcY, srcW, srcH } = source;
	if (!(srcW > 0 && srcH > 0) || ![srcX, srcY, srcW, srcH].every(Number.isFinite)) {
		return false;
	}
	const size = surfaceSize(rCtx.ctx);
	if (!size) {
		return false;
	}
	// GDI+ maps a metafile's first pixel onto the destination origin and its
	// last onto the destination's last pixel: the nested device point x lands
	// at origin + x * (destination size - 1) / (source size - 1) (measured on
	// the ellipse of gpx-metafile-scaled, which this places on every native
	// pixel; scaling by the plain size ratio, as the pixel-centre mapping
	// (x + 0.5) * scale - 0.5 does, leaves ten arc pixels wrong).
	const toCanvas = inclusiveNestedMapping(
		mulMatrix(plusWorldMatrix(rCtx), source.toWorld(srcX, srcY, srcW, srcH)),
		srcX,
		srcY,
		srcW,
		srcH,
	);
	const bytes = img.data.slice(0) as ArrayBuffer;
	const caches = cached && cached.kind === 'metafile' ? cached.caches : undefined;
	const { ctx } = rCtx;
	ctx.save();
	let deferred: DeferredImageDraw[] | null = null;
	try {
		ctx.setTransform(toCanvas[0], toCanvas[1], toCanvas[2], toCanvas[3], toCanvas[4], toCanvas[5]);
		ctx.beginPath();
		ctx.rect(srcX, srcY, srcW, srcH);
		describeClip(ctx, [{ op: 'rect', x: srcX, y: srcY, w: srcW, h: srcH }]);
		ctx.clip();
		deferred = nestedReplayer(bytes, ctx, size.w, size.h, toCanvas, {
			textureCache: caches?.textures,
			imageCache: caches?.images,
			fontFamilyMap: rCtx.fontFamilyMap,
			gdiAntialias: rCtx.gdiAntialias,
			codePages: rCtx.codePages,
			nestingDepth: depth + 1,
		});
	} finally {
		ctx.restore();
	}
	if (!deferred) {
		return false;
	}
	rCtx.deferredImages.push(...deferred);
	return true;
}

/**
 * The bitmap's pixels with `effect` applied, and `draw` re-targeted at
 * them. The pixels are the pre-decoded ones, else a BMP decoded in pure
 * JavaScript. When the draw's source rectangle is in pixels, only that
 * rectangle is effected (see `applyImageEffectToRect`) and drawn through
 * the same source-to-destination mapping; an `expandEdge` blur's halo is
 * not drawn, as GDI+ draws none. `null` when there are no pixels to work on
 * or the effect cannot be applied (the image is then drawn without it).
 */
export function effectedDraw(
	img: EmfPlusImage,
	bitmap: DecodedBitmap | null,
	effect: EmfPlusImageEffect,
	draw: DeferredImageDraw,
	source: ImageDrawSource | undefined,
): { bitmap: DecodedBitmap; draw: DeferredImageDraw } | null {
	// MS-EMFPLUS 2.3.4.9 requires SrcUnit=UnitPixel. Non-pixel source
	// rectangles are malformed records, not a physical-unit effect request.
	if (source && source.unit !== UNIT_PIXEL) return null;
	let src: { rgba: Uint8ClampedArray; width: number; height: number } | null = bitmap;
	if (!src && img.data) {
		const bmp = decodeBmpFile(img.data.slice(0) as ArrayBuffer);
		if (bmp && bmp.kind === 'rgba') {
			src = { rgba: bmp.data, width: bmp.width, height: bmp.height };
		}
	}
	if (!src) {
		return null;
	}
	const rect =
		source &&
		source.unit === UNIT_PIXEL &&
		source.srcW > 0 &&
		source.srcH > 0 &&
		[source.srcX, source.srcY, source.srcW, source.srcH].every(Number.isFinite)
			? source
			: null;
	const region = applyImageEffectToRect(
		premultipliedPlaybackSource(src.rgba),
		src.width,
		src.height,
		effect,
		rect && { x: rect.srcX, y: rect.srcY, w: rect.srcW, h: rect.srcH },
	);
	if (!region) {
		return null;
	}
	const out: DecodedBitmap = { kind: 'bitmap', width: region.width, height: region.height, rgba: region.rgba };
	if (!rect) {
		return { bitmap: out, draw };
	}
	// Source coordinates in the effected region: image pixel (x, y) is
	// region pixel (x - region.x, y - region.y).
	const srcX = rect.srcX - region.x;
	const srcY = rect.srcY - region.y;
	const srcW = rect.srcW;
	const srcH = rect.srcH;
	const shift: TransformMatrix = [1, 0, 0, 1, region.x, region.y];
	const toWorld = mulMatrix(rect.toWorld(rect.srcX, rect.srcY, rect.srcW, rect.srcH), shift);
	return {
		bitmap: out,
		draw: {
			...draw,
			// The Canvas fallback scales the whole effected bitmap.
			transform: mulMatrix(draw.transform, toWorld),
			dx: 0,
			dy: 0,
			dw: region.width,
			dh: region.height,
			resample: draw.resample && {
				...draw.resample,
				srcX,
				srcY,
				srcW,
				srcH,
				toDevice: mulMatrix(draw.resample.toDevice, shift),
				rightHalo: region.haloRight,
			},
		},
	};
}

/**
 * Paints an EMF+ image draw now, in record order (see the module doc),
 * with `effect` applied to a bitmap's pixels when it is given and they are
 * available. Returns `false`, having drawn nothing, when the image's
 * content is not available synchronously; the caller then defers the draw.
 */
export function drawEmfPlusImageNow(
	rCtx: EmfPlusReplayCtx,
	img: EmfPlusImage,
	draw: DeferredImageDraw,
	source?: ImageDrawSource,
	effect: EmfPlusImageEffect | null = null,
): boolean {
	const cached = img.cacheKey !== undefined ? rCtx.imageCache?.get(img.cacheKey) : undefined;
	if (img.type === 2) {
		return drawNestedMetafile(rCtx, img, cached, source);
	}
	const bitmap = cached && cached.kind === 'bitmap' ? cached : null;
	const effected = effect ? effectedDraw(img, bitmap, effect, draw, source) : null;
	if (effected) {
		return isSvgContext(rCtx.ctx)
			? paintBitmapSvg(rCtx.ctx, img, effected.bitmap, effected.draw, true)
			: paintBitmapRaster(rCtx.ctx, effected.bitmap, effected.draw);
	}
	if (effect && !bitmap) return false;
	if (isSvgContext(rCtx.ctx)) {
		return paintBitmapSvg(rCtx.ctx, img, bitmap, draw);
	}
	return bitmap ? paintBitmapRaster(rCtx.ctx, bitmap, draw) : false;
}
