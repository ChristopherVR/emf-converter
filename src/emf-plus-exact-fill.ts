/**
 * Exact, per-device-pixel EMF+ brush fills.
 *
 * Canvas 2D can only paint a raster brush through a `CanvasPattern`, and
 * every tested backend (browser, worker and `@napi-rs/canvas`) samples a
 * pattern through a smoothing filter regardless of `imageSmoothingEnabled`,
 * even at an identity pattern matrix: a hard texel edge comes out blurred
 * across a device pixel and the interior loses a few percent of alpha. That
 * is what kept an EMF+ TextureFill brush about 25% away from GDI+ output and
 * left a residual at the tile seams of every tiled path gradient.
 *
 * This module sidesteps patterns for the brushes where that matters. A
 * brush is resolved to a {@link DeviceBrushSampler}: a pure function that
 * computes the brush colour of each device pixel in a rectangle directly,
 * the way GDI+ does (the pixel is mapped back through the inverse of
 * world-to-device x brush transform, sampled at its integer origin per
 * GDI+'s PixelOffsetMode None, and wrapped per `WrapMode`). The
 * shape is then filled by {@link tryFillPlusShapeExact}: the colours are rendered
 * for the shape's device bounding box only, the shape's path is installed
 * as a clip (so its edge keeps Canvas's own anti-aliasing and any existing
 * EMF+ clip still applies), and the block is composited with `drawImage` at
 * an integer device offset and identity transform, which every backend
 * copies without filtering.
 *
 * Brushes without a device sampler (solid colours, linear gradients, which
 * are already exact as an unrolled `CanvasGradient`) and contexts without
 * the needed canvas support take the fill handlers' ordinary `fillStyle` +
 * `fill()` path.
 *
 * @module emf-plus-exact-fill
 */

import { checkBudget } from './abort-budget';
import { isTooLargeShape } from './emf-plus-bezier';
import { canvasGetImageData, canvasPutImageData, createImageDataCompat, createTempCanvas } from './emf-canvas-helpers';
import { packRgbaWord } from './emf-color-helpers';
import { flattenBezierGdiplus, gdiplusFix } from './emf-plus-bezier';
import { mulMatrix,pathGradientColorAt, pathGradientQuantum } from './emf-plus-brush-gradient';
import { hatchSampler } from './emf-plus-brush-hatch';
import { prepareVertexGradient, vertexGradientColorAt } from './emf-plus-path-gradient-vertices';
import { prepareOneD } from './emf-plus-path-gradient-oned';
import { unpremultipliedArgb } from './emf-plus-path-gradient-fan';
import { invertTextureMatrix, textureRowPositions, writeTextureRect } from './emf-plus-brush-texture';
import { isHalfPixelOffset } from './emf-plus-image-resample';
import { linearRampSampler, unpremultiply } from './emf-plus-linear-ramp';
import { applyPlusWorldTransform, deviceToCanvasMatrix, plusCanvasShift, plusWorldMatrix } from './emf-plus-state-handlers';
import { flatteningContext } from './emf-plus-flatten';
import { figuresBox, rasterizePlusFill, recordPlusFigures, type FixFigure } from './emf-plus-raster';
import { isSvgContext } from './svg-capabilities';
import type {
	CanvasContext,
	EmfPlusBrush,
	EmfPlusGradientWrapMode,
	EmfPlusPathGradientShape,
	EmfPlusReplayCtx,
	EmfPlusTexture,
	TransformMatrix,
} from './emf-types';

const IDENTITY: TransformMatrix = [1, 0, 0, 1, 0, 0];

/** Most device pixels one exact fill renders (larger fills use the pattern path). */
const MAX_EXACT_PIXELS = 16 * 1024 * 1024;

/** Device-pixel nudge applied to a Clamp path gradient's sample point (see {@link pathGradientSampler}). */
const CLAMP_EDGE_BIAS = 1e-4;

/**
 * Writes the brush colour of every device pixel in the `w` x `h` rectangle
 * at (`x0`, `y0`) into `out` (non-premultiplied RGBA, row-major, pre-zeroed;
 * pixels the brush does not paint are left transparent).
 */
export type DeviceBrushSampler = ((x0: number, y0: number, w: number, h: number, out: Uint8ClampedArray, coverage?: Uint8ClampedArray) => void) & {
	/** The same pixels as premultiplied RGBA, for a brush that holds them that way (a linear gradient under SourceCopy). */
	premultiplied?: (x0: number, y0: number, w: number, h: number, out: Uint8ClampedArray) => void;
};

/** Full affine inverse, or `null` for a singular matrix. */
export function invertAffine(m: TransformMatrix): TransformMatrix | null {
	const det = m[0] * m[3] - m[1] * m[2];
	if (!Number.isFinite(det) || Math.abs(det) < 1e-12) {
		return null;
	}
	const a = m[3] / det;
	const b = -m[1] / det;
	const c = -m[2] / det;
	const d = m[0] / det;
	return [a, b, c, d, -(a * m[4] + c * m[5]), -(b * m[4] + d * m[5])];
}

/** The drawing surface size, when the context exposes its canvas. */
function surfaceSize(ctx: CanvasContext): { w: number; h: number } | null {
	const canvas = (ctx as { canvas?: { width?: unknown; height?: unknown } }).canvas;
	const w = canvas?.width;
	const h = canvas?.height;
	return typeof w === 'number' && typeof h === 'number' && w > 0 && h > 0 ? { w, h } : null;
}

// ---------------------------------------------------------------------------
// Samplers
// ---------------------------------------------------------------------------

/**
 * A texture brush sampled per device pixel the way GDI+ samples it:
 * bilinearly (whatever the InterpolationMode), wrapped per the brush's
 * `WrapMode`, on the grid of the active `PixelOffsetMode` (`halfPixel`),
 * see {@link writeTextureColor}. `device` is the world-to-device matrix.
 */
export function textureSampler(
	texture: EmfPlusTexture,
	device: TransformMatrix,
	halfPixel: boolean = false,
): DeviceBrushSampler | null {
	const { width, height, rgba, wrapMode } = texture;
	if (width <= 0 || height <= 0) {
		return null;
	}
	const inv = invertTextureMatrix(mulMatrix(device, texture.transform ?? IDENTITY), halfPixel);
	if (!inv) {
		return null;
	}
	return (x0, y0, w, h, out, coverage) => {
		writeTextureRect(inv, width, height, rgba, wrapMode, x0, y0, w, h, out, coverage);
	};
}

/** Bounding box of a path gradient's boundary polygon (its tile), or `null` when degenerate. */
function boundaryBox(
	points: ReadonlyArray<{ x: number; y: number }>,
): { x: number; y: number; w: number; h: number } | null {
	if (points.length < 3) {
		return null;
	}
	let x0 = Infinity;
	let y0 = Infinity;
	let x1 = -Infinity;
	let y1 = -Infinity;
	for (const p of points) {
		x0 = Math.min(x0, p.x);
		y0 = Math.min(y0, p.y);
		x1 = Math.max(x1, p.x);
		y1 = Math.max(y1, p.y);
	}
	return x1 > x0 && y1 > y0 ? { x: x0, y: y0, w: x1 - x0, h: y1 - y0 } : null;
}

/**
 * Folds brush-space coordinate `v` into one tile `[origin, origin + size)`
 * per a WrapMode axis: repetition, or (when `mirror`) repetition with every
 * odd tile reflected, where a reflected tile is additionally shifted back
 * by `lag` (GDI+ mirrors its rasterised tile texel-for-texel, so the
 * mirrored copy sits one device pixel off a mathematical mirror). Pure.
 */
export function foldIntoTile(v: number, origin: number, size: number, mirror: boolean, lag: number): number {
	const rel = v - origin;
	const k = Math.floor(rel / size);
	const local = rel - k * size;
	if (mirror && ((k % 2) + 2) % 2 === 1) {
		return origin + size - lag - local;
	}
	return origin + local;
}

/** The device rectangle `[left, top, right, bottom)` of a brush bounding box under `m`: the extent of its corners, each `floor(v + 1/2)`. */
function tileDeviceRect(box: { x: number; y: number; w: number; h: number }, m: TransformMatrix): [number, number, number, number] {
	let left = Infinity;
	let top = Infinity;
	let right = -Infinity;
	let bottom = -Infinity;
	for (const [bx, by] of [[box.x, box.y], [box.x + box.w, box.y], [box.x, box.y + box.h], [box.x + box.w, box.y + box.h]]) {
		const x = m[0] * bx + m[2] * by + m[4];
		const y = m[1] * bx + m[3] * by + m[5];
		left = Math.min(left, x);
		top = Math.min(top, y);
		right = Math.max(right, x);
		bottom = Math.max(bottom, y);
	}
	return [Math.floor(left + 0.5), Math.floor(top + 0.5), Math.floor(right + 0.5), Math.floor(bottom + 0.5)];
}

/** Off-diagonal elements up to this are none to GDI+: `RotateTransform(180)` leaves 1.5e-7, and its tiles are laid out without it. */
const MATRIX_EPSILON = 2e-7;

/** `m` without off-diagonal elements that are only the float32 residue of a rotation. */
function withoutResidue(m: TransformMatrix): TransformMatrix {
	return Math.abs(m[1]) <= MATRIX_EPSILON && Math.abs(m[2]) <= MATRIX_EPSILON ? [m[0], 0, 0, m[3], m[4], m[5]] : m;
}

/** Whether a brush-to-device matrix does more than scale and move: it rotates, shears or mirrors. */
function isTurned(m: TransformMatrix): boolean {
	return Math.abs(m[1]) > MATRIX_EPSILON || Math.abs(m[2]) > MATRIX_EPSILON || m[0] <= 0 || m[3] <= 0;
}

/** True when the boundary's device-space bounding box sits on whole pixels. */
function pixelAligned(boundary: ReadonlyArray<{ x: number; y: number }>, m: TransformMatrix): boolean {
	let x0 = Infinity;
	let y0 = Infinity;
	let x1 = -Infinity;
	let y1 = -Infinity;
	for (const p of boundary) {
		const x = m[0] * p.x + m[2] * p.y + m[4];
		const y = m[1] * p.x + m[3] * p.y + m[5];
		x0 = Math.min(x0, x);
		y0 = Math.min(y0, y);
		x1 = Math.max(x1, x);
		y1 = Math.max(y1, y);
	}
	return [x0, y0, x1, y1].every((v) => Math.abs(v - Math.round(v)) < 1e-6);
}

/** Steps of the bilinear weights native uses when it resamples a tile (see {@link tileBitmapSampler}). */
const TILE_WEIGHT_STEPS = 2048;

/** The index of a tile texel, wrapped (`mirror`: every other tile reversed). */
function tileIndex(i: number, n: number, mirror: boolean): number {
	if (!mirror) {
		return ((i % n) + n) % n;
	}
	const m = ((i % (2 * n)) + 2 * n) % (2 * n);
	return m < n ? m : 2 * n - 1 - m;
}

/**
 * The boundary path flattened the way GDI+ flattens it for the tile bitmap: under the matrix that carries it into the bitmap (the
 * brush-to-device matrix `full`, then `toTile`), so the vertices of a curve are quantised to 28.4 after the transform.
 */
function flattenUnderMatrix(
	source: NonNullable<EmfPlusPathGradientShape['source']>,
	toTile: (point: { x: number; y: number }) => { x: number; y: number },
): Array<{ x: number; y: number }> {
	const points = source.points.map(toTile);
	const out: Array<{ x: number; y: number }> = [];
	for (let k = 0; k < points.length; k++) {
		if ((source.types[k] & 7) === 3 && k > 0 && k + 2 < points.length) {
			const curve = points.slice(k - 1, k + 3).flatMap((p) => [gdiplusFix(p.x), gdiplusFix(p.y)]);
			out[out.length - 1] = { x: curve[0] / 16, y: curve[1] / 16 };
			const flat: number[] = [];
			flattenBezierGdiplus(curve, flat);
			for (let q = 0; q < flat.length; q += 2) out.push({ x: flat[q] / 16, y: flat[q + 1] / 16 });
			k += 2;
		} else {
			out.push(points[k]);
		}
	}
	const n = out.length;
	if (n > 1 && out[0].x === out[n - 1].x && out[0].y === out[n - 1].y) out.pop();
	return out;
}

/**
 * A tiled path gradient that is turned (rotated, sheared or mirrored) or whose bounding box is not on whole pixels. Native
 * does not step such a tile from its own bounds: it renders the unturned gradient into a bitmap of `round(right) -
 * round(left)` by `round(bottom) - round(top)` pixels, the DEVICE bounds of the tile, with the shape stretched to fill it,
 * and then draws that bitmap as a texture that covers the brush's bounds, through the brush and world matrices, with a
 * bilinear filter (weights rounded to 1/2048). A tile of whole-pixel size at a fractional origin is therefore the
 * whole-pixel gradient shifted by the fraction. Measured on rectangles, triangles, ellipses and corner colours:
 * `path-gradient-tiles.json.gz`, `path-gradient-tile-rotations.json.gz` and `path-gradient-tile-turns.json.gz`, every
 * rectangle pixel within one level. The matrix must be the one GDI+ holds: a 40.5 x 30.25 tile turned 90 degrees has edges
 * on half pixels, which the float32 residue of the rotation tips.
 */
function tileBitmapSampler(
	shape: EmfPlusPathGradientShape,
	wrap: EmfPlusGradientWrapMode,
	device: TransformMatrix,
): DeviceBrushSampler | null {
	const full = withoutResidue(device);
	const turned = isTurned(full);
	// The tile's bounds: in device space, or in brush space when the brush is turned. A curved boundary has the bounds of
	// the path as recorded, not of its 28.4 flattened vertices.
	const place: TransformMatrix = turned ? IDENTITY : full;
	let x0 = Infinity;
	let y0 = Infinity;
	let x1 = -Infinity;
	let y1 = -Infinity;
	for (const point of shape.source ? shape.source.points : shape.boundary) {
		const x = place[0] * point.x + place[4];
		const y = place[3] * point.y + place[5];
		x0 = Math.min(x0, x);
		y0 = Math.min(y0, y);
		x1 = Math.max(x1, x);
		y1 = Math.max(y1, y);
	}
	const round = (v: number): number => Math.floor(v + 0.5);
	const [left, top, right, bottom] = turned
		? tileDeviceRect({ x: x0, y: y0, w: x1 - x0, h: y1 - y0 }, full)
		: [round(x0), round(y0), round(x1), round(y1)];
	const width = right - left;
	const height = bottom - top;
	if (!(x1 > x0) || !(y1 > y0) || width < 1 || height < 1 || width * height > 4 * 1024 * 1024) return null;
	const kx = width / (x1 - x0);
	const ky = height / (y1 - y0);
	const cell: TransformMatrix = [(x1 - x0) / width, 0, 0, (y1 - y0) / height, x0, y0];
	const inv = invertTextureMatrix(turned ? mulMatrix(full, cell) : cell);
	if (!inv) return null;
	const toTile = (point: { x: number; y: number }): { x: number; y: number } => ({
		x: (place[0] * point.x + place[4] - x0) * kx,
		y: (place[3] * point.y + place[5] - y0) * ky,
	});
	const inner = pathGradientSampler({
		...shape,
		boundary: shape.source ? flattenUnderMatrix(shape.source, toTile) : shape.boundary.map(toTile),
		source: undefined,
		center: toTile(shape.center),
		transform: null,
	}, 'clamp', IDENTITY, false, true);
	if (!inner) return null;
	const mirrorX = wrap === 'tile-flip-x' || wrap === 'tile-flip-xy';
	const mirrorY = wrap === 'tile-flip-y' || wrap === 'tile-flip-xy';
	// The tile bitmap as premultiplied channels, rendered on first use.
	let texels: Float64Array | null = null;
	const texel = (): Float64Array => {
		if (texels) return texels;
		const rgba = new Uint8ClampedArray(width * height * 4);
		inner(0, 0, width, height, rgba);
		texels = new Float64Array(width * height * 4);
		for (let i = 0; i < width * height; i++) {
			const a = rgba[i * 4 + 3];
			// The straight-alpha texels are premultiplied to bytes (rounded to nearest) before they are filtered.
			texels[i * 4] = Math.floor((rgba[i * 4] * a) / 255 + 0.5);
			texels[i * 4 + 1] = Math.floor((rgba[i * 4 + 1] * a) / 255 + 0.5);
			texels[i * 4 + 2] = Math.floor((rgba[i * 4 + 2] * a) / 255 + 0.5);
			texels[i * 4 + 3] = a;
		}
		return texels;
	};
	return (px, py, w, h, out) => {
		const t = texel();
		const xs = new Float64Array(w);
		const ys = new Float64Array(w);
		if (!turned) textureRowPositions(inv, px, 0, xs, ys);
		for (let j = 0; j < h; j++) {
			checkBudget();
			if (turned) textureRowPositions(inv, px, py + j, xs, ys);
			else ys.fill(ky * (py + j - y0));
			for (let i = 0; i < w; i++) {
				const v = ys[i];
				const iv = Math.floor(v);
				const wy = Math.floor((v - iv) * TILE_WEIGHT_STEPS + 0.5) / TILE_WEIGHT_STEPS;
				const r0 = tileIndex(iv, height, mirrorY) * width;
				const r1 = tileIndex(iv + 1, height, mirrorY) * width;
				const u = xs[i];
				const iu = Math.floor(u);
				const wx = Math.floor((u - iu) * TILE_WEIGHT_STEPS + 0.5) / TILE_WEIGHT_STEPS;
				const c0 = tileIndex(iu, width, mirrorX);
				const c1 = tileIndex(iu + 1, width, mirrorX);
				const o = (j * w + i) * 4;
				const sample = (k: number): number =>
					(1 - wx) * (1 - wy) * t[(r0 + c0) * 4 + k] + wx * (1 - wy) * t[(r0 + c1) * 4 + k] +
					(1 - wx) * wy * t[(r1 + c0) * 4 + k] + wx * wy * t[(r1 + c1) * 4 + k];
				const coverage = sample(3);
				const alpha = Math.floor(coverage + 0.5);
				if (alpha <= 0) {
					out[o] = out[o + 1] = out[o + 2] = out[o + 3] = 0;
					continue;
				}
				// The filtered premultiplied channels round to bytes, and unless the neighbourhood is opaque they are divided by the rounded alpha.
				for (let k = 0; k < 3; k++) {
					const premultiplied = Math.floor(sample(k) + 0.5);
					out[o + k] = Math.min(255, coverage >= 255 ? premultiplied : Math.floor((premultiplied * 255) / alpha + 0.5));
				}
				out[o + 3] = alpha;
			}
		}
	};
}

/**
 * A path-gradient brush sampled per device pixel: each pixel's integer
 * origin maps into brush space, folds into the boundary's bounding box per
 * `wrap` (Clamp paints only inside the boundary itself), and takes
 * {@link pathGradientColorAt} there.
 */
export function pathGradientSampler(
	shape: EmfPlusPathGradientShape,
	wrap: EmfPlusGradientWrapMode,
	device: TransformMatrix,
	/** Leave a whole-pixel sample the copies put outside the boundary unpainted (the tile bitmap of a fractional tile keeps the smooth ratio there). */
	strictOutside = true,
	/** The colours go into a straight-alpha ARGB bitmap (the tile bitmap of a tiled brush): premultiplied bytes convert the way native converts them. */
	straightBitmap = false,
): DeviceBrushSampler | null {
	const box = boundaryBox(shape.boundary);
	const full = mulMatrix(device, shape.transform ?? IDENTITY);
	const inv = invertAffine(full);
	if (!box || !inv) {
		return null;
	}
	if (wrap !== 'clamp' && (isTurned(full) || !pixelAligned(shape.boundary, full))) {
		const tiled = tileBitmapSampler(shape, wrap, full);
		if (tiled) return tiled;
	}
	// Native paints a path gradient with one of two converters read from gdiplus.dll: Gouraud fan triangles when the surround colours
	// differ from vertex to vertex (`vertexGradient`, emf-plus-path-gradient-fan.ts) and a ramp of `pathGradientQuantum` steps read
	// through bilinear quads when they are all equal (`oneD`, emf-plus-path-gradient-oned.ts). A sample off the pixel grid and a tile
	// cut from a bounding box on fractional pixels keep the smooth ratio (the tile through its own bitmap sampler).
	const uniformSurround = shape.boundaryArgb.every((color) => color === shape.boundaryArgb[0]);
	const smooth = !uniformSurround || (wrap !== 'clamp' && !pixelAligned(shape.boundary, full));
	const quantum = smooth ? 0 : pathGradientQuantum(shape.boundary, full);
	const vertexGradient = wrap === 'clamp' || pixelAligned(shape.boundary, full) ? prepareVertexGradient(shape, full) : null;
	const oneD = quantum > 0 ? prepareOneD(shape, full) : null;
	const pxX = Math.hypot(full[0], full[1]);
	const pxY = Math.hypot(full[2], full[3]);
	const lagX = pxX > 0 ? 1 / pxX : 0;
	const lagY = pxY > 0 ? 1 / pxY : 0;
	const mirrorX = wrap === 'tile-flip-x' || wrap === 'tile-flip-xy';
	const mirrorY = wrap === 'tile-flip-y' || wrap === 'tile-flip-xy';
	// Native gradient scanlines sample the integer y coordinate. Only x is
	// nudged to select the left-inclusive, right-exclusive span; nudging y
	// paints isolated top vertices and sloped right edges native leaves empty.
	const bias = wrap === 'clamp' ? CLAMP_EDGE_BIAS : 0;
	// The window the scan converters are asked for spans in: the fill's own region, or for a tiled brush whose tile does not contain
	// the region the device bounds of the tile bitmap native renders it into (`floor(v + 1/2)` of the bounds' corners).
	const tile = wrap === 'clamp' ? null : tileDeviceRect(box, full);
	return (x0, y0, w, h, out, coverage) => {
		const inside = tile !== null && x0 >= tile[0] && x0 + w <= tile[2] && y0 >= tile[1] && y0 + h <= tile[3];
		let windowLeft = tile && !inside ? tile[0] : x0;
		let windowRight = tile && !inside ? tile[2] : x0 + w;
		// A tile outside its own bounds is rendered into a straight-alpha ARGB bitmap, whose conversion from the premultiplied spans truncates.
		const bitmap = straightBitmap || (tile !== null && !inside);
		// With the fill's coverage the converters are asked for the spans of the shape, one scanline run at a time, not for its bounding box.
		const spans = coverage !== undefined && !(tile && !inside);
		for (let j = 0; j < h; j++) {
			checkBudget();
			const dy = y0 + j;
			let runEnd = -1;
			for (let i = 0; i < w; i++) {
				if (spans && coverage[j * w + i]) {
					if (i >= runEnd) {
						let start = i;
						while (start > 0 && coverage[j * w + start - 1]) start--;
						runEnd = i;
						while (runEnd < w && coverage[j * w + runEnd]) runEnd++;
						windowLeft = x0 + start;
						windowRight = x0 + runEnd;
					}
				}
				const dx = x0 + i + bias;
				let bx = inv[0] * dx + inv[2] * dy + inv[4];
				let by = inv[1] * dx + inv[3] * dy + inv[5];
				if (wrap !== 'clamp') {
					bx = foldIntoTile(bx, box.x, box.w, mirrorX, lagX);
					by = foldIntoTile(by, box.y, box.h, mirrorY, lagY);
				}
				if (wrap === 'clamp' && by >= box.y + box.h && !vertexGradient && !oneD) continue;
				// The coverage nudge only selects a span: the colour (a collapsed vertical focus
				// line's constant samples, a step edge) is taken at the unnudged location.
				const focusPoint = bias
					? { x: bx - inv[0] * bias, y: by - inv[1] * bias } : undefined;
				let c: number | null = null;
				// A whole-pixel sample the nested copies leave outside the boundary is unpainted: the smooth ratio must not paint it.
				let decided = false;
				if (vertexGradient || oneD) {
					// The scan converter works on whole pixels: the (folded) sample is a device pixel.
					const fx = wrap === 'clamp' ? x0 + i : full[0] * bx + full[2] * by + full[4];
					const fy = wrap === 'clamp' ? dy : full[1] * bx + full[3] * by + full[5];
					const rx = Math.round(fx);
					const ry = Math.round(fy);
					if (Math.abs(fx - rx) < 1e-6 && Math.abs(fy - ry) < 1e-6) {
						if (vertexGradient) {
							c = vertexGradientColorAt(vertexGradient, rx, ry, windowLeft, windowRight, bitmap);
							if (c === null && strictOutside) decided = true;
						} else if (oneD) {
							const v = oneD.colorAt(rx, ry, windowLeft, windowRight);
							if (v !== null) c = unpremultipliedArgb(v >>> 24, (v >>> 16) & 0xff, (v >>> 8) & 0xff, v & 0xff, bitmap);
							else if (strictOutside) decided = true;
						}
					}
				}
				if (c === null && !decided) {
					if (oneD) {
						// A sample off the pixel grid reads the ramp at its exact ratio.
						const report = { s: NaN };
						if (pathGradientColorAt(shape, bx, by, focusPoint, report) !== null) {
							const v = oneD.colorForPosition(report.s);
							c = unpremultipliedArgb(v >>> 24, (v >>> 16) & 0xff, (v >>> 8) & 0xff, v & 0xff, bitmap);
						}
					} else {
						c = pathGradientColorAt(shape, bx, by, focusPoint);
					}
				}
				if (c === null) {
					continue;
				}
				const o = (j * w + i) * 4;
				out[o] = (c >>> 16) & 0xff;
				out[o + 1] = (c >>> 8) & 0xff;
				out[o + 2] = c & 0xff;
				out[o + 3] = (c >>> 24) & 0xff;
			}
		}
	};
}

/**
 * The per-device-pixel sampler for the brush a fill record names, or
 * `null` when it is an inline colour or a brush Canvas already paints
 * exactly (solid, hatch; a linear gradient in SVG output).
 */
export function deviceBrushSampler(
	rCtx: EmfPlusReplayCtx,
	flags: number,
	brushIdOrColor: number,
): DeviceBrushSampler | null {
	if (flags & 0x8000) {
		return null;
	}
	const obj = rCtx.objectTable.get(brushIdOrColor & 0xff);
	if (!obj || obj.kind !== 'plus-brush') {
		return null;
	}
	return brushSampler(rCtx, obj);
}

/**
 * The per-device-pixel sampler of an EMF+ brush object (a fill record's
 * brush, or a pen's own brush), or `null` for a brush Canvas already paints
 * exactly (solid, hatch; a linear gradient in SVG output).
 */
export function brushSampler(rCtx: EmfPlusReplayCtx, obj: EmfPlusBrush): DeviceBrushSampler | null {
	let device = plusWorldMatrix(rCtx);
	// GDI+ forms a brush matrix for the native device pixels; the canvas is shifted from them by the whole-pixel origin of the
	// bounds, which the linear ramp (rounded in float32) must not see inside its matrix.
	const base = rCtx.baseTransform;
	const canvasShift =
		base && base[1] === 0 && base[2] === 0 && Number.isInteger(base[4]) && Number.isInteger(base[5]) && !rCtx.ext?.tsDevice
			? { x: base[4], y: base[5] }
			: { x: 0, y: 0 };
	// SVG keeps a hatch brush a vector <pattern> (brushPaint).
	if (obj.hatch && !isSvgContext(rCtx.ctx)) {
		const inv = invertAffine(deviceToCanvasMatrix(rCtx));
		if (inv) {
			return hatchSampler(obj.hatch, rCtx.ext?.renderingOrigin ?? { x: 0, y: 0 }, inv);
		}
	}
	if (obj.texture) {
		return textureSampler(obj.texture, device, isHalfPixelOffset(rCtx.pixelOffsetMode ?? 0));
	}
	if (obj.gradient && obj.gradient.type === 'radial' && obj.gradient.shape) {
		return pathGradientSampler(obj.gradient.shape, obj.gradient.wrapMode, device);
	}
	// SVG keeps a linear gradient as a vector <linearGradient> (its stops are
	// GDI+'s table knots already, see effectiveLinearStops); a raster fill
	// reproduces GDI+'s fixed-point per-pixel interpolation as well.
	if (obj.gradient && obj.gradient.type === 'linear' && !isSvgContext(rCtx.ctx)) {
		if (canvasShift.x !== 0 || canvasShift.y !== 0) {
			device = [device[0], device[1], device[2], device[3], device[4] - canvasShift.x, device[5] - canvasShift.y];
		}
		return linearRampSampler(obj.gradient, device, isHalfPixelOffset(rCtx.pixelOffsetMode ?? 0), rCtx.ext?.compositingMode === 1, canvasShift);
	}
	return null;
}

// ---------------------------------------------------------------------------
// Fill
// ---------------------------------------------------------------------------

/**
 * Device-pixel bounding box (clamped to the surface) of world-space points
 * under `device`, grown by `margin` device pixels on every side, or the
 * whole surface when `points` is null or empty.
 */
export function deviceBounds(
	points: ReadonlyArray<{ x: number; y: number }> | null,
	device: TransformMatrix,
	size: { w: number; h: number },
	margin: number = 0,
): { x: number; y: number; w: number; h: number } | null {
	if (!points || points.length === 0) {
		return { x: 0, y: 0, w: size.w, h: size.h };
	}
	let x0 = Infinity;
	let y0 = Infinity;
	let x1 = -Infinity;
	let y1 = -Infinity;
	for (const p of points) {
		const x = device[0] * p.x + device[2] * p.y + device[4];
		const y = device[1] * p.x + device[3] * p.y + device[5];
		x0 = Math.min(x0, x);
		y0 = Math.min(y0, y);
		x1 = Math.max(x1, x);
		y1 = Math.max(y1, y);
	}
	if (!Number.isFinite(x0 + y0 + x1 + y1)) {
		return { x: 0, y: 0, w: size.w, h: size.h };
	}
	const m = Math.ceil(Math.max(0, margin)) + 1;
	const bx0 = Math.max(0, Math.floor(x0) - m);
	const by0 = Math.max(0, Math.floor(y0) - m);
	const bx1 = Math.min(size.w, Math.ceil(x1) + m);
	const by1 = Math.min(size.h, Math.ceil(y1) + m);
	return bx1 > bx0 && by1 > by0 ? { x: bx0, y: by0, w: bx1 - bx0, h: by1 - by0 } : null;
}

/**
 * Fills a shape exactly with an EMF+ brush that has a
 * {@link DeviceBrushSampler}, as the module doc describes. `buildPath` adds
 * the shape's geometry (world coordinates) to the context's current path,
 * after `beginPath()` has been issued; `points` are world-space points whose
 * bounding box contains the shape (a curve's control points suffice), used
 * to limit the work to the shape's device bounds (null: the whole surface).
 *
 * Returns `false`, having drawn nothing, when the brush has no sampler or
 * the context lacks the needed support; the caller then runs its ordinary
 * `fillStyle` (`resolveBrushPaint`) + `fill()` code.
 */
export function tryFillPlusShapeExact(
	rCtx: EmfPlusReplayCtx,
	flags: number,
	brushIdOrColor: number,
	buildPath: (ctx: CanvasContext) => void,
	points: ReadonlyArray<{ x: number; y: number }> | null,
	fillRule: CanvasFillRule = 'nonzero',
): boolean {
	const { ctx } = rCtx;
	const size = surfaceSize(ctx);
	if (!size || typeof ctx.clip !== 'function' || typeof ctx.drawImage !== 'function') {
		return false;
	}
	const mode = plusRasterMode(rCtx);
	if (mode !== 'canvas') {
		const any = anyBrushSampler(rCtx, flags, brushIdOrColor);
		if (any && fillPlusShapeGdiplus(rCtx, any, buildPath, points, fillRule, size, mode)) {
			return true;
		}
	}
	const sampler = deviceBrushSampler(rCtx, flags, brushIdOrColor);
	if (!sampler) {
		return false;
	}
	const box = deviceBounds(points, plusWorldMatrix(rCtx), size);
	if (!box) {
		return true; // Entirely off the surface: nothing to paint.
	}
	if (box.w * box.h > MAX_EXACT_PIXELS) {
		return false;
	}
	const temp = createTempCanvas(box.w, box.h);
	if (!temp) {
		return false;
	}
	const data = new Uint8ClampedArray(box.w * box.h * 4);
	sampler(box.x, box.y, box.w, box.h, data);
	canvasPutImageData(temp.ctx, createImageDataCompat(data, box.w, box.h), 0, 0);
	ctx.save();
	try {
		applyPlusWorldTransform(rCtx);
		ctx.beginPath();
		buildPath(ctx);
		ctx.clip(fillRule);
		ctx.setTransform(1, 0, 0, 1, 0, 0);
		ctx.imageSmoothingEnabled = false;
		(ctx.drawImage as unknown as (img: unknown, x: number, y: number) => void).call(ctx, temp.canvas, box.x, box.y);
	} finally {
		ctx.restore();
	}
	return true;
}

// ---------------------------------------------------------------------------
// Strokes and text: brush colour through a coverage mask
// ---------------------------------------------------------------------------

/**
 * Paints a brush through a coverage mask, exactly: the geometry
 * `drawCoverage` draws (a stroke, glyphs) is rendered ONCE, opaque, onto a
 * scratch canvas the size of `box` (its alpha is the coverage, with
 * Canvas's own antialiasing at the edges), the brush colour of every
 * device pixel in the box comes from `sampler` (exactly as a fill does),
 * the two are multiplied, and the block is composited at an integer device
 * offset under an identity transform, which every backend copies
 * unfiltered, through the live clip. This replaces painting a stroke or
 * text through a `CanvasPattern` (which every canvas backend filters) or
 * a flat colour. `drawCoverage` receives the scratch context already
 * transformed so world coordinates land on the box, and must draw in an
 * opaque colour. Returns `false`, having drawn nothing, when the context
 * lacks the canvas support this needs or the box is implausibly large.
 */
export function paintBrushThroughMask(
	rCtx: EmfPlusReplayCtx,
	sampler: DeviceBrushSampler,
	box: { x: number; y: number; w: number; h: number },
	drawCoverage: (c: CanvasContext) => void,
	mode: PlusRasterMode | boolean = 'canvas',
	hitTest?: (c: CanvasContext, x: number, y: number) => boolean,
	geometry: boolean = true,
): boolean {
	const rasterMode: PlusRasterMode = mode === true ? 'aliased' : mode === false ? 'canvas' : mode;
	const aliased = rasterMode === 'aliased';
	const gdiplusAa = rasterMode === 'gdiplus-aa';
	const { ctx } = rCtx;
	if (typeof ctx.drawImage !== 'function' || box.w * box.h > MAX_EXACT_PIXELS) {
		return false;
	}
	const mask = createTempCanvas(box.w, box.h);
	const out = createTempCanvas(box.w, box.h);
	if (!mask || !out || typeof mask.ctx.getImageData !== 'function') {
		return false;
	}
	const device = plusWorldMatrix(rCtx);
	const m = mask.ctx;
	// An aliased mask moves GDI+'s sample point of each pixel onto the
	// canvas pixel's centre, less a hair (see aliasedSampleShift): a pixel is
	// covered when that point is inside the geometry (GDI+'s top-left rule
	// on ties). Fully covered and fully empty pixels are decided by the
	// rendered coverage alone; a partly covered one (an edge pixel) asks
	// `hitTest` (`isPointInPath`/`isPointInStroke` on the geometry
	// `drawCoverage` left current), or, without one, whether it is at least
	// half covered.
	const shift = aliased ? aliasedSampleShift(rCtx) : geometry ? plusCanvasShift(rCtx) : 0;
	m.setTransform(device[0], device[1], device[2], device[3], device[4] - box.x + shift, device[5] - box.y + shift);
	m.fillStyle = '#000';
	m.strokeStyle = '#000';
	// GDI+ modes: curves become the polygon GDI+ flattens them to (emf-plus-flatten.ts).
	drawCoverage(rasterMode !== 'canvas' ? flatteningContext(m, device) : m);
	const coverage = canvasGetImageData(m, 0, 0, box.w, box.h).data;
	if (gdiplusAa && hitTest && typeof m.isPointInPath === 'function') {
		// GDI+'s antialiasing: the share of an 8 x 4 sample grid inside the
		// geometry. With the half-pixel canvas shift, device pixel x's
		// samples at x - 0.5 + i/8, y - 0.5 + j/4 land at canvas x + i/8,
		// y + j/4 (a left or top edge exactly on a sample includes it). Only
		// partly covered pixels need sampling.
		for (let i = 3; i < coverage.length; i += 4) {
			const cv = coverage[i];
			if (cv === 0 || cv === 255) {
				continue;
			}
			const p = (i - 3) / 4;
			const px = p % box.w;
			const py = Math.floor(p / box.w);
			let k = 0;
			for (let sj = 0; sj < 4; sj++) {
				for (let si = 0; si < 8; si++) {
					if (hitTest(m, px + si / 8 + AA_SAMPLE_NUDGE, py + sj / 4 + AA_SAMPLE_NUDGE)) {
						k++;
					}
				}
			}
			coverage[i] = Math.round((k * 255) / 32);
		}
	}
	if (aliased) {
		const probe = hitTest && typeof m.isPointInPath === 'function' ? hitTest : null;
		for (let i = 3; i < coverage.length; i += 4) {
			const cv = coverage[i];
			if (cv === 0 || cv === 255) {
				continue;
			}
			if (probe) {
				const p = (i - 3) / 4;
				const px = (p % box.w) + 0.5;
				const py = Math.floor(p / box.w) + 0.5;
				// isPointInPath/isPointInStroke take untransformed canvas coordinates.
				coverage[i] = probe(m, px, py) ? 255 : 0;
			} else {
				coverage[i] = cv >= 128 ? 255 : 0;
			}
		}
	}
	const data = new Uint8ClampedArray(box.w * box.h * 4);
	sampler(box.x, box.y, box.w, box.h, data);
	for (let i = 3; i < data.length; i += 4) {
		data[i] = (data[i] * coverage[i] + 127) / 255;
	}
	canvasPutImageData(out.ctx, createImageDataCompat(data, box.w, box.h), 0, 0);
	ctx.save();
	try {
		ctx.setTransform(1, 0, 0, 1, 0, 0);
		ctx.imageSmoothingEnabled = false;
		(ctx.drawImage as unknown as (img: unknown, x: number, y: number) => void).call(ctx, out.canvas, box.x, box.y);
	} finally {
		ctx.restore();
	}
	return true;
}

/**
 * Canvas-space shift that puts GDI+'s sample point of a device pixel at the
 * canvas pixel's centre, less 1/32 pixel (half of GDI+'s 1/16-pixel 28.4
 * fixed-point step) so a sample exactly on a left or top edge lands inside
 * and one exactly on a right or bottom edge outside (GDI+'s top-left rule).
 * Under `PixelOffsetMode` None GDI+ samples pixel (x, y) at the point
 * (x, y), half a pixel before the canvas centre; under Half/HighQuality at
 * (x + 0.5, y + 0.5).
 */
export function aliasedSampleShift(rCtx: EmfPlusReplayCtx): number {
	return (isHalfPixelOffset(rCtx.pixelOffsetMode ?? 0) ? 0 : 0.5) - 1 / 32;
}

/** Canvas-space nudge of a GDI+ antialiasing sample, so an edge exactly on it counts it in. */
const AA_SAMPLE_NUDGE = 1 / 1024;

/**
 * How EMF+ fills and strokes are rasterised: `'aliased'` on GDI+'s pixel
 * grid (SmoothingMode None, Default or HighSpeed: what GDI+ paints, a pixel
 * is painted when its sample point is inside), `'gdiplus-aa'` with GDI+'s
 * 8 x 4-sample antialiasing (SmoothingMode AntiAlias or HighQuality), or
 * `'canvas'` with Canvas's own antialiasing (SVG output, and the
 * `gdiAntialias: true` option, which keeps every edge smooth).
 */
export type PlusRasterMode = 'canvas' | 'aliased' | 'gdiplus-aa';

/** The {@link PlusRasterMode} for the current record (see its doc). */
export function plusRasterMode(rCtx: EmfPlusReplayCtx): PlusRasterMode {
	if (rCtx.gdiAntialias === true || isSvgContext(rCtx.ctx)) {
		return 'canvas';
	}
	return rCtx.antiAlias ? 'gdiplus-aa' : 'aliased';
}

/** True when EMF+ drawing is rasterised aliased on GDI+'s grid (see {@link plusRasterMode}). */
export function isPlusAliased(rCtx: EmfPlusReplayCtx): boolean {
	return plusRasterMode(rCtx) === 'aliased';
}

/** A sampler painting one flat colour (packed ARGB) everywhere. */
export function solidSampler(argb: number): DeviceBrushSampler {
	const a = (argb >>> 24) & 0xff;
	const r = (argb >>> 16) & 0xff;
	const g = (argb >>> 8) & 0xff;
	const b = argb & 0xff;
	const word = packRgbaWord(r, g, b, a);
	return (_x0, _y0, w, h, out) => {
		const pixels = w * h;
		if (out.byteOffset % 4 === 0 && out.length >= pixels * 4) {
			new Uint32Array(out.buffer, out.byteOffset, pixels).fill(word);
			return;
		}
		for (let i = 0; i < pixels * 4; i += 4) {
			out[i] = r;
			out[i + 1] = g;
			out[i + 2] = b;
			out[i + 3] = a;
		}
	};
}

/** Parses a CSS `rgba(r,g,b,a)`/`#rrggbb` colour (as the parsers produce) to packed ARGB, or `null`. */
export function cssColorToArgb(color: string): number | null {
	const m = /^rgba?\(\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*([\d.]+)\s*(?:,\s*([\d.]+)\s*)?\)$/.exec(color);
	if (m) {
		const a = m[4] === undefined ? 1 : Number(m[4]);
		const ch = (v: string): number => Math.min(255, Math.max(0, Math.round(Number(v))));
		return ((Math.round(Math.min(1, Math.max(0, a)) * 255) << 24) | (ch(m[1]) << 16) | (ch(m[2]) << 8) | ch(m[3])) >>> 0;
	}
	const h = /^#([0-9a-f]{6})$/i.exec(color);
	return h ? (0xff000000 | parseInt(h[1], 16)) >>> 0 : null;
}

/**
 * The sampler for a fill record's brush, including a flat colour (an inline
 * ARGB colour or a solid/hatch brush's colour), for the aliased path which
 * must paint every brush through a mask.
 */
export function anyBrushSampler(rCtx: EmfPlusReplayCtx, flags: number, brushIdOrColor: number): DeviceBrushSampler | null {
	if (flags & 0x8000) {
		return solidSampler(brushIdOrColor >>> 0);
	}
	const exact = deviceBrushSampler(rCtx, flags, brushIdOrColor);
	if (exact) {
		return exact;
	}
	const obj = rCtx.objectTable.get(brushIdOrColor & 0xff);
	const argb = obj && obj.kind === 'plus-brush' ? cssColorToArgb(obj.color) : null;
	return argb === null ? null : solidSampler(argb);
}

/**
 * Fills a shape the way GDI+ rasterises it (see {@link plusRasterMode}):
 * aliased on its pixel grid, or with its 8 x 4-sample antialiasing, every
 * covered pixel taking the brush colour. The geometry is recorded as GDI+
 * holds it (28.4 vertices, curves flattened by its HFD) and scan-converted
 * by GDI+'s own rules (emf-plus-raster.ts); a path the recorder cannot
 * model falls back to Canvas coverage sampled at GDI+'s points.
 */
function fillPlusShapeGdiplus(
	rCtx: EmfPlusReplayCtx,
	sampler: DeviceBrushSampler,
	buildPath: (ctx: CanvasContext) => void,
	points: ReadonlyArray<{ x: number; y: number }> | null,
	fillRule: CanvasFillRule,
	size: { w: number; h: number },
	mode: PlusRasterMode,
): boolean {
	const device = plusWorldMatrix(rCtx);
	let figures: FixFigure[] | null = null;
	try {
		figures = recordPlusFigures(buildPath, device, mode === 'aliased');
	} catch (error) {
		if (isTooLargeShape(error)) {
			return true;
		}
		figures = null;
	}
	if (figures) {
		const fbox = figuresBox(figures, size);
		if (!fbox) {
			return true; // Empty or entirely off the surface.
		}
		if (fbox.w * fbox.h <= MAX_EXACT_PIXELS) {
			const half = isHalfPixelOffset(rCtx.pixelOffsetMode ?? 0);
			const coverage = rasterizePlusFill(figures, fillRule === 'evenodd', mode === 'gdiplus-aa', half, fbox);
			return compositeBrushCoverage(rCtx, sampler, fbox, coverage, 1, true);
		}
	}
	const box = deviceBounds(points, device, size);
	if (!box) {
		return true;
	}
	return paintBrushThroughMask(
		rCtx,
		sampler,
		box,
		(c) => {
			c.beginPath();
			buildPath(c);
			c.fill(fillRule);
		},
		mode,
		(c, x, y) => c.isPointInPath(x, y, fillRule),
	);
}

/**
 * GDI+'s blend of a brush colour into an opaque destination pixel, in
 * place: `data` holds the brush's straight RGBA per pixel on entry and the
 * final opaque pixel (alpha 0 where nothing is drawn) on return, `dst` the
 * destination, `coverage` GDI+'s coverage (0/255 aliased,
 * `round(k * 255 / 32)` for k of its 32 antialiasing samples). Measured on
 * every combination of 11 source levels, 3 destinations, 3 brush alphas
 * and all 32 sample counts (9504 channel values, all exact): GDI+
 * premultiplies the colour, `p = round(c * a / 255)`, scales it by the
 * sample share, `round(p * k / 32)`, and adds the destination times
 * `255 - round(a * k / 32)` over 255, rounded. Returns `false` (with
 * `data` rewritten) when a covered destination pixel is not opaque, which
 * this formula does not model: such a pixel keeps its straight brush colour
 * with the alpha scaled by the coverage (a Canvas source-over blend), the
 * others are blended exactly.
 */
export function gdiplusBlendPixels(data: Uint8ClampedArray, dst: Uint8ClampedArray, coverage: Uint8ClampedArray): boolean {
	let exact = true;
	for (let p = 0; p < coverage.length; p++) {
		const o = p * 4;
		const cv = coverage[p];
		const a = data[o + 3];
		if (cv === 0 || a === 0) {
			data[o + 3] = 0;
			continue;
		}
		if (dst[o + 3] !== 255) {
			data[o + 3] = (a * cv + 127) / 255;
			exact = false;
			continue;
		}
		if (cv === 255 && a === 255) continue;
		// Samples inside (coverage = round(k * 255 / 32) is one-to-one).
		const k = cv === 255 ? 32 : Math.round((cv * 32) / 255);
		const A = Math.round((a * k) / 32);
		for (let c = 0; c < 3; c++) {
			const pre = Math.round((data[o + c] * a) / 255);
			data[o + c] = Math.min(255, Math.round((pre * k) / 32) + Math.round((dst[o + c] * (255 - A)) / 255));
		}
		data[o + 3] = 255;
	}
	return exact;
}

/**
 * GDI+'s `CompositingMode` SourceCopy, in place: `data` holds the brush's
 * straight RGBA per pixel on entry and, on return, the pixel that replaces
 * the destination wherever `coverage` is non-zero. A fully covered pixel
 * takes the brush colour exactly, alpha included (nothing of the
 * destination survives, even under a translucent or fully transparent
 * brush). A partly covered antialiased edge pixel does NOT mix with the
 * destination either: GDI+ writes the brush colour with its alpha scaled
 * by the coverage, so an edge over an opaque background comes out
 * translucent (measured on `gpx-rec-compositing-aa`: a half-covered edge
 * of a 128-alpha brush holds alpha 64 whatever was beneath). Its colour is
 * scaled in premultiplied form: the premultiplied channels `p` (the
 * brush's own when `premultiplied` is given, otherwise `round(c * a / 255)`)
 * become `round(p * k / 32)`, the alpha `round(a * k / 32)`, and the stored
 * straight channel is that over the alpha through {@link unpremultiply}
 * (measured on the 121 edge pixels of the 128-alpha ellipse of
 * `gpx-rec-compositing-aa`, all exact; keeping the straight colour matched
 * 10 and was one level off in the rest). `dst` is
 * unused, kept for symmetry with {@link gdiplusBlendPixels}. Returns
 * `data`. Pure.
 */
export function sourceCopyPixels(
	data: Uint8ClampedArray,
	dst: Uint8ClampedArray,
	coverage: Uint8ClampedArray,
	premultiplied: Uint8ClampedArray | null = null,
): Uint8ClampedArray {
	void dst;
	for (let p = 0; p < coverage.length; p++) {
		const o = p * 4;
		const cv = coverage[p];
		if (cv === 0) {
			data[o + 3] = 0;
		} else if (cv !== 255) {
			// Samples inside (coverage = round(k * 255 / 32) is one-to-one).
			const k = Math.round((cv * 32) / 255);
			const a = data[o + 3];
			const scaled = Math.round((a * k) / 32);
			if (scaled > 0 && scaled < 255) {
				for (let c = 0; c < 3; c++) {
					const pm = premultiplied ? premultiplied[o + c] : Math.round((data[o + c] * a) / 255);
					data[o + c] = unpremultiply(Math.round((pm * k) / 32), scaled);
				}
			}
			data[o + 3] = scaled;
		}
	}
	return data;
}

/**
 * Writes `rgba` (straight alpha, `box` sized) over the pixels `coverage`
 * marks, REPLACING them (their alpha included), through the live clip:
 * those pixels are first cleared with `destination-out`, then `rgba` is
 * drawn with `source-over` onto the cleared pixels. This is how SourceCopy
 * reaches a Canvas, which has no clipped replace operator of its own.
 * Returns `false` without canvas support.
 */
function sourceCopyComposite(
	rCtx: EmfPlusReplayCtx,
	box: { x: number; y: number; w: number; h: number },
	rgba: Uint8ClampedArray,
	coverage: Uint8ClampedArray,
): boolean {
	const { ctx } = rCtx;
	const mask = createTempCanvas(box.w, box.h);
	const out = createTempCanvas(box.w, box.h);
	if (!mask || !out) {
		return false;
	}
	const m = new Uint8ClampedArray(box.w * box.h * 4);
	for (let p = 0; p < coverage.length; p++) {
		m[p * 4 + 3] = coverage[p] ? 255 : 0;
	}
	canvasPutImageData(mask.ctx, createImageDataCompat(m, box.w, box.h), 0, 0);
	canvasPutImageData(out.ctx, createImageDataCompat(rgba, box.w, box.h), 0, 0);
	ctx.save();
	try {
		ctx.setTransform(1, 0, 0, 1, 0, 0);
		ctx.imageSmoothingEnabled = false;
		const draw = ctx.drawImage as unknown as (img: unknown, x: number, y: number) => void;
		ctx.globalCompositeOperation = 'destination-out';
		draw.call(ctx, mask.canvas, box.x, box.y);
		ctx.globalCompositeOperation = 'source-over';
		draw.call(ctx, out.canvas, box.x, box.y);
	} finally {
		ctx.restore();
	}
	return true;
}

/** The 8-bit tables of {@link blendClearTypeChannel}. */
export interface ClearTypeBlendTables {
	lin: Uint8Array;
	inv: Uint8Array;
}

/** Tables of GDI+'s gamma-space ClearType blend for one text gamma: `lin[v] = round(255 * (v / 255)^gamma)` and its inverse power. */
export function clearTypeBlendTables(gamma: number): ClearTypeBlendTables {
	const lin = new Uint8Array(256);
	const inv = new Uint8Array(256);
	for (let v = 0; v < 256; v++) {
		lin[v] = Math.round(255 * Math.pow(v / 255, gamma));
		inv[v] = Math.round(255 * Math.pow(v / 255, 1 / gamma));
	}
	return { lin, inv };
}

/**
 * A ClearType coverage byte as the fraction native blends with. The 6 x 1 sample filter yields sixths of a pixel and
 * the byte is their truncated 255ths (42, 85, 127, 170, 212): 127 stands for exactly one half, not 127/255, which is
 * what moves a blended channel by a level (the measured blends fit the exact sixths).
 */
function clearTypeCoverage(byte: number): number {
	const sixths = Math.round((byte * 6) / 255);
	return Math.abs(byte - (255 * sixths) / 6) <= 0.51 ? sixths / 6 : byte / 255;
}

/**
 * One channel of GDI+'s ClearType text blend under its text contrast (gamma above 1): text value `fg` over `bg` with
 * the channel's coverage byte `cover` (and the brush's alpha, 0..1). The channels are linearised through the 8-bit
 * `value^gamma` table, mixed by the exact coverage with a rounded 8-bit step and mapped back by the rounded
 * `1 / gamma` power. A channel without coverage keeps the background and a pixel whose three channels are all fully
 * covered (`pixelFull`) is the text colour; a fully covered channel of a partly covered pixel still goes through the
 * tables (the two are not exact inverses at the dark end: 30 comes back as 31 at contrast 2). Measured against
 * `text-cleartype-blend-plus.json.gz`: 1,843,077 of 1,843,600 pixels whose channels are all sixths of coverage, the
 * rest being pixels the native filter covers fully but not quite.
 */
export function blendClearTypeChannel(tables: ClearTypeBlendTables, cover: number, fg: number, bg: number, alpha = 1, pixelFull = false): number {
	if (cover === 0) return bg;
	if (pixelFull) return fg;
	const lb = tables.lin[bg];
	const lf = tables.lin[fg];
	return tables.inv[Math.min(255, Math.max(0, lb + Math.round((lf - lb) * clearTypeCoverage(cover) * alpha)))];
}

/**
 * Composites a brush through a coverage mask the caller already computed
 * for `box` (`channels` coverage values per pixel: 1, or 3 for ClearType's
 * per-channel R, G, B coverage), as {@link paintBrushThroughMask} does: the
 * brush colour of every device pixel from `sampler`, weighted by the
 * coverage, drawn at an integer device offset through the live clip. A
 * three-channel mask blends each channel separately against the pixels
 * already there (read back, blended, and drawn opaque where covered).
 * `gamma` blends a three-channel (ClearType) mask the way GDI+ does under its
 * text contrast: 8-bit value^gamma tables and exact sixths of coverage, see
 * {@link blendClearTypeChannel} (measured on ClearType text at every
 * TextContrast, dark on light, light on dark and colour on colour).
 * `gdiplusBlend` marks a coverage from GDI+'s own rasteriser (0/255, or
 * `round(k * 255 / 32)` for k of 32 samples): the pixels are then blended
 * with GDI+'s own arithmetic ({@link gdiplusBlendPixels}) wherever the
 * destination is opaque. Returns `false` without canvas support.
 */
export function compositeBrushCoverage(
	rCtx: EmfPlusReplayCtx,
	sampler: DeviceBrushSampler,
	box: { x: number; y: number; w: number; h: number },
	coverage: Uint8ClampedArray,
	channels: 1 | 3 = 1,
	gdiplusBlend: boolean = false,
	gamma: number = 1,
): boolean {
	const { ctx } = rCtx;
	const out = createTempCanvas(box.w, box.h);
	if (typeof ctx.drawImage !== 'function' || !out) {
		return false;
	}
	const data = new Uint8ClampedArray(box.w * box.h * 4);
	sampler(box.x, box.y, box.w, box.h, data, channels === 1 ? coverage : undefined);
	if (channels === 1 && rCtx.ext?.compositingMode === 1 && typeof ctx.getImageData === 'function') {
		const dst = canvasGetImageData(ctx, box.x, box.y, box.w, box.h).data;
		let premultiplied: Uint8ClampedArray | null = null;
		if (sampler.premultiplied) {
			premultiplied = new Uint8ClampedArray(box.w * box.h * 4);
			sampler.premultiplied(box.x, box.y, box.w, box.h, premultiplied);
		}
		return sourceCopyComposite(rCtx, box, sourceCopyPixels(data, dst, coverage, premultiplied), coverage);
	}
	if (channels === 1 && gdiplusBlend && typeof ctx.getImageData === 'function') {
		const dst = canvasGetImageData(ctx, box.x, box.y, box.w, box.h).data;
		// Pixels over a translucent destination (outside the metafile's frame) keep the Canvas blend, the rest are exact.
		gdiplusBlendPixels(data, dst, coverage);
		canvasPutImageData(out.ctx, createImageDataCompat(data, box.w, box.h), 0, 0);
		ctx.save();
		try {
			ctx.setTransform(1, 0, 0, 1, 0, 0);
			ctx.imageSmoothingEnabled = false;
			(ctx.drawImage as unknown as (img: unknown, x: number, y: number) => void).call(ctx, out.canvas, box.x, box.y);
		} finally {
			ctx.restore();
		}
		return true;
	}
	if (channels === 3) {
		if (typeof ctx.getImageData !== 'function') {
			return false;
		}
		const dst = canvasGetImageData(ctx, box.x, box.y, box.w, box.h).data;
		const tables = clearTypeBlendTables(gamma);
		for (let p = 0; p < box.w * box.h; p++) {
			const o = p * 4;
			const a = data[o + 3] / 255;
			let any = false;
			const pixelFull = a === 1 && coverage[p * 3] === 255 && coverage[p * 3 + 1] === 255 && coverage[p * 3 + 2] === 255;
			for (let c = 0; c < 3; c++) {
				const cover = coverage[p * 3 + c];
				if (cover > 0) {
					any = true;
				}
				data[o + c] = blendClearTypeChannel(tables, cover, data[o + c], dst[o + c], a, pixelFull);
			}
			data[o + 3] = any ? 255 : 0;
		}
	} else {
		for (let i = 3; i < data.length; i += 4) {
			data[i] = (data[i] * coverage[(i - 3) / 4] + 127) / 255;
		}
	}
	canvasPutImageData(out.ctx, createImageDataCompat(data, box.w, box.h), 0, 0);
	ctx.save();
	try {
		ctx.setTransform(1, 0, 0, 1, 0, 0);
		ctx.imageSmoothingEnabled = false;
		(ctx.drawImage as unknown as (img: unknown, x: number, y: number) => void).call(ctx, out.canvas, box.x, box.y);
	} finally {
		ctx.restore();
	}
	return true;
}
