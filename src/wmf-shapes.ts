/**
 * WMF box shapes: `META_RECTANGLE`, `META_ROUNDRECT`, `META_ELLIPSE`,
 * `META_ARC`, `META_CHORD` and `META_PIE`, drawn with the GDI rasteriser
 * and shape painter the EMF records use (`paintGdiShape`,
 * `emf-gdi-shape-paint.ts`), but with the geometry GDI builds when it plays
 * a WMF, which it always does in the `GM_COMPATIBLE` graphics mode:
 *   - every point lands on a whole device pixel (`fixPoint` rounds to them
 *     under `rCtx.wholeDevicePixels`), with fractional `PS_INSIDEFRAME`
 *     widths retained for fitting and widening;
 *   - the box's corners are ordered and its right and bottom edges pulled
 *     in by one device pixel: the box excludes its right/bottom edge, in
 *     device space, whatever the mapping (see {@link compatBox} for the
 *     null-pen and `PS_INSIDEFRAME` boxes);
 *   - arcs, and the paths of Rectangle, RoundRect and Ellipse, run in the
 *     arc direction as seen in DEVICE space (a mirroring mapping does not
 *     reverse them), and arc radials are measured on the box as given (its
 *     centre and half axes), not on the box it shrank;
 *   - a RoundRect's corner ellipse is a whole even number of device pixels.
 * (An EMF records the same calls already converted to `GM_ADVANCED`'s
 * inclusive logical boxes, so the EMF handlers cannot be reused as-is.)
 *
 * @module wmf-shapes
 */

import { fixPoint, penDeviceWidth, arcRasterPath, ellipseRasterPath, rectRasterPath, roundRectRasterPath, penIsCosmetic, type ArcKind } from './emf-gdi-raster-shapes';
import { gdiDeviceMatrix } from './emf-gdi-coord';
import { gdiStrokeAlign, paintGdiShape, penLineWidth, penScale } from './emf-gdi-shape-paint';
import { applyCosmeticWidth } from './svg-capabilities';
import { applyBrush, applyPen, rop2Paint } from './emf-canvas-helpers';
import { realizeBrush } from './emf-gdi-brush-pattern';
import { flushRasterLayer } from './emf-gdi-raster-layer';
import { isExactRop2Bitwise } from './emf-rop2-exact';
import type { CanvasContext } from './emf-types';
import { axisBox, type FixBox, type GdiRasterPath } from './gdi-raster';
import type { WmfPlayer } from './wmf-player';

/** `PS_NULL`. */
const PS_NULL = 5;
/** `PS_INSIDEFRAME`. */
const PS_INSIDEFRAME = 6;

/** A compatible-mode device box in canvas FIX, inclusive (`x0 <= x1`, `y0 <= y1`). */
interface CompatBox {
	x0: number;
	y0: number;
	x1: number;
	y1: number;
	/** See `FixBox.halfX`. */
	halfX?: boolean;
}

/** How {@link compatBox} builds a box. */
interface CompatBoxOptions {
	/** Pull the right/bottom edge in by a device pixel (false: the box as given, for the arc radials). */
	exclusive?: boolean;
	/** An Ellipse/RoundRect/Chord/Pie (a null pen changes their box). */
	curved?: boolean;
	/** An Arc, too: any curved shape's inside-frame pen takes half its width rounded down on the left (a Rectangle's, up). */
	roundFrame?: boolean;
	/** An Ellipse, RoundRect, Chord, Pie or Arc: an odd inside-frame width puts its vertical edges on half a FIX (`FixBox.halfX`). */
	half?: boolean;
	/** An Ellipse or RoundRect whose inside-frame pen leaves no box: GDI keeps the box without the pen's inset (native GetPath). */
	clampEmpty?: boolean;
}

/**
 * The inclusive device box GDI draws `l, t, r, b` into under
 * `GM_COMPATIBLE` (see the module doc), in canvas FIX. Measured against
 * `wmf-shapes*`:
 *   - a curved shape drawn with a null pen is one device pixel smaller
 *     still on the right and bottom, and then grown by a quarter pixel on
 *     every side (the quarter pixel `GM_ADVANCED` also adds, see
 *     `curvedFixBox` in `emf-gdi-draw-shapes.ts`);
 *   - a `PS_INSIDEFRAME` pen wider than a pixel fits its unrounded
 *     half-width symmetrically inside the original box at FIX precision
 *     (measured across native rectangle and curved-box width sweeps).
 */
export function compatBox(p: WmfPlayer, l: number, t: number, r: number, b: number, opts: CompatBoxOptions = {}): CompatBox {
	const exclusive = opts.exclusive !== false;
	const a = fixPoint(p.rCtx, l, t);
	const c = fixPoint(p.rCtx, r, b);
	const ux = 16 * p.kx;
	const uy = 16 * p.ky;
	const box: CompatBox = {
		x0: Math.min(a[0], c[0]),
		y0: Math.min(a[1], c[1]),
		x1: Math.max(a[0], c[0]) - (exclusive ? Math.round(ux) : 0),
		y1: Math.max(a[1], c[1]) - (exclusive ? Math.round(uy) : 0),
	};
	if (!exclusive) {
		return box;
	}
	if (opts.curved && penIsNull(p)) {
		box.x0 -= Math.round(ux / 4);
		box.y0 -= Math.round(uy / 4);
		box.x1 -= Math.round((ux * 3) / 4);
		box.y1 -= Math.round((uy * 3) / 4);
	}
	if ((p.rCtx.state.penStyle & 0x0f) === PS_INSIDEFRAME) {
		const w = Math.round(penDeviceWidth(p.rCtx) / p.kx);
		if (w > 1) {
			const whole = { ...box };
			// The pen width in whole FIX of a device pixel along each axis (not the isotropic width), split about the
			// edges: the top and bottom each take half rounded up; on the horizontal axis a Rectangle takes half rounded
			// up on the left and down on the right, any curved shape half rounded down on both (native GetPath, 1,200
			// boxes of every parity at five scales).
			const matrix = gdiDeviceMatrix(p.rCtx);
			const wx = Math.round((Math.abs(p.rCtx.state.penWidth * matrix[0]) / p.kx) * 16);
			const wy = Math.round((Math.abs(p.rCtx.state.penWidth * matrix[3]) / p.ky) * 16);
			box.x1 += Math.round(ux);
			box.y1 += Math.round(uy);
			box.x0 += Math.round(((opts.curved || opts.roundFrame ? Math.floor(wx / 2) : Math.ceil(wx / 2)) * ux) / 16);
			box.y0 += Math.round((Math.ceil(wy / 2) * uy) / 16);
			// An odd width on an Ellipse or RoundRect: the box rounded down on the left and up on the right, its path's first
			// half a FIX to the right (as in GM_ADVANCED, see `FixBox.halfX`).
			const half = !!opts.half && wx % 2 === 1;
			box.x1 -= Math.round(((half ? Math.ceil(wx / 2) : Math.floor(wx / 2)) * ux) / 16);
			box.y1 -= Math.round((Math.ceil(wy / 2) * uy) / 16);
			if (half) {
				box.halfX = true;
			}
			if (opts.clampEmpty && (box.x1 < box.x0 || box.y1 < box.y0)) {
				return { x0: whole.x0, y0: whole.y0, x1: whole.x1 + Math.round(ux), y1: whole.y1 + Math.round(uy) };
			}
		}
	}
	return box;
}

/** The {@link CompatBox} as the rasteriser's {@link FixBox}. */
function fixBoxOf(box: CompatBox, cornerExact?: [number, number], keepInverted = false): FixBox {
	const fix = keepInverted ? axisBox(box.x0, box.y0, box.x1, box.y1) : axisBox(box.x0, box.y0, Math.max(box.x0, box.x1), Math.max(box.y0, box.y1));
	if (box.halfX) {
		fix.halfX = true;
		fix.halfXCompat = true;
	}
	if (cornerExact) {
		fix.cornerExact = cornerExact;
	}
	return fix;
}

/** Canvas-space corners of a {@link CompatBox} (FIX / 16). */
function canvasRect(box: CompatBox): { x: number; y: number; w: number; h: number } {
	return { x: box.x0 / 16, y: box.y0 / 16, w: Math.max(0, box.x1 - box.x0) / 16, h: Math.max(0, box.y1 - box.y0) / 16 };
}

/** The interior a one-pixel pen's Rectangle fills (the antialiased route's `axisRect.interior`). */
function rectInterior(p: WmfPlayer, box: CompatBox): ((c: CanvasContext) => void) | undefined {
	const { state } = p.rCtx;
	const scale = penScale(p.rCtx);
	if (gdiStrokeAlign(state, scale) === 0 || penLineWidth(state, scale) !== 1) {
		return undefined;
	}
	const r = canvasRect(box);
	if (r.w <= 1 || r.h <= 1) {
		return undefined;
	}
	return (c: CanvasContext) => {
		c.beginPath();
		c.rect(r.x + 1, r.y + 1, r.w - 1, r.h - 1);
	};
}

/** `META_RECTANGLE`. */
export function wmfRectangle(p: WmfPlayer, l: number, t: number, r: number, b: number): void {
	const box = compatBox(p, l, t, r, b);
	if (box.x1 < box.x0 || box.y1 < box.y0) {
		return;
	}
	const cr = canvasRect(box);
	const { rCtx } = p;
	const { state } = rCtx;
	const penPlain = state.penStyle === PS_NULL || ((state.penStyle === 0 || state.penStyle === 6) && penIsCosmetic(rCtx));
	if (
		rCtx.gdiAntialias !== false &&
		penPlain &&
		realizeBrush(state).kind !== 'tile' &&
		(rop2Paint(state.rop2).exact || !isExactRop2Bitwise(state.rop2))
	) {
		// The plain case, as for EMF: one fillRect and one strokeRect.
		const { ctx } = rCtx;
		flushRasterLayer(rCtx);
		applyBrush(ctx, state);
		ctx.fillRect(cr.x, cr.y, cr.w, cr.h);
		applyPen(ctx, state);
		applyCosmeticWidth(ctx, state);
		const align = gdiStrokeAlign(state, penScale(rCtx));
		ctx.strokeRect(cr.x + align, cr.y + align, cr.w, cr.h);
		return;
	}
	paintGdiShape(p.rCtx, {
		build: (c: CanvasContext) => {
			c.beginPath();
			c.rect(cr.x, cr.y, cr.w, cr.h);
		},
		raster: () => rectRasterPath(fixBoxOf(box), clockwiseOf(p)),
		rectangle: true,
		fill: true,
		stroke: true,
		axisRect: { interior: rectInterior(p, box) },
	});
}

/** The device FIX extents of a compatible-mode RoundRect's corner ellipse (logical `w` x `h`). */
function compatCorner(p: WmfPlayer, w: number, h: number, box: CompatBox, logical: readonly [number, number, number, number]): [number, number, [number, number]?] {
	const m = gdiDeviceMatrix(p.rCtx);
	const cw = Math.round(Math.abs(w * m[0]) * 16);
	const ch = Math.round(Math.abs(h * m[3]) * 16);
	const ux = 16 * p.kx;
	const uy = 16 * p.ky;
	if ((p.rCtx.state.penStyle & 0x0f) === PS_INSIDEFRAME && !penIsCosmetic(p.rCtx)) {
		// GDI scales the original corner onto the inset box, truncating to
		// whole FIX instead of using the other wide pens' even-pixel corners.
		// The corner and the original box are both the unrounded device extents (native GetPath, 600 RoundRects at five
		// scales: 308 corners exact against 43 with the pen-width model).
		const width = box.x1 - box.x0, height = box.y1 - box.y0;
		const fullW = Math.abs((logical[2] - logical[0]) * m[0]) * 16 || width;
		const fullH = Math.abs((logical[3] - logical[1]) * m[3]) * 16 || height;
		const cornerW = (Math.min(Math.abs(w * m[0]) * 16, fullW) * width) / fullW;
		return [Math.floor(cornerW), Math.floor((Math.min(Math.abs(h * m[3]) * 16, fullH) * height) / fullH), [cornerW, (Math.min(Math.abs(h * m[3]) * 16, fullH) * height) / fullH]];
	}
	// GDI constructs the corner on the original box, then scales it onto the
	// box with its right/bottom pixel excluded. A cosmetic pen retains
	// fractional FIX extents until the corner's endpoints are rounded (native
	// GetPath); wide and null pens truncate them to whole FIX (native
	// wmf-roundrect-corners sweep: 25 corner sizes under 3, 5 and 7 px pens
	// and a null pen, at two scales). The original is the unrounded device
	// size of the logical box (at a non-integer scale that is not the rounded
	// box plus a pixel).
	const width = box.x1 - box.x0, height = box.y1 - box.y0;
	const fullW = Math.abs((logical[2] - logical[0]) * m[0]) * 16 || width + ux;
	const fullH = Math.abs((logical[3] - logical[1]) * m[3]) * 16 || height + uy;
	const scaled: [number, number] = [Math.min(Math.abs(w * m[0]) * 16, fullW) * width / fullW, Math.min(Math.abs(h * m[3]) * 16, fullH) * height / fullH];
	return penIsCosmetic(p.rCtx) && !penIsNull(p) ? scaled : [Math.floor(scaled[0]), Math.floor(scaled[1])];
}

/**
 * The GDI paths of the compatible-mode box shapes, as `GetPath` would hold
 * them after the same call in a `GM_COMPATIBLE` path bracket (`null` when
 * GDI draws nothing: a box that is empty once its right/bottom edge is
 * excluded). The shape functions below paint exactly these.
 */
export const wmfShapePath = {
	rectangle(p: WmfPlayer, l: number, t: number, r: number, b: number): GdiRasterPath | null {
		const box = compatBox(p, l, t, r, b);
		return box.x1 < box.x0 || box.y1 < box.y0 ? null : rectRasterPath(fixBoxOf(box), clockwiseOf(p));
	},
	roundRect(p: WmfPlayer, l: number, t: number, r: number, b: number, w: number, h: number): GdiRasterPath | null {
		const box = compatBox(p, l, t, r, b, { curved: true, half: true, clampEmpty: true });
		if (box.x1 < box.x0 || box.y1 < box.y0) {
			return null;
		}
		const [cw, ch, half] = compatCorner(p, w, h, box, [l, t, r, b]);
		return roundRectRasterPath(fixBoxOf(box, half), cw, ch, clockwiseOf(p), w === 0 || h === 0, !penIsNull(p) && penIsCosmetic(p.rCtx));
	},
	ellipse(p: WmfPlayer, l: number, t: number, r: number, b: number): GdiRasterPath | null {
		const box = compatBox(p, l, t, r, b, { curved: true, half: true, clampEmpty: true });
		return box.x1 < box.x0 || box.y1 < box.y0 ? null : ellipseRasterPath(fixBoxOf(box), clockwiseOf(p));
	},
	/**
	 * Arc, Chord, Pie, or (`kind` `'arcto'`, from the current position
	 * `from`) ArcTo, appended to `path`; returns the arc's end point.
	 */
	arc(
		p: WmfPlayer,
		kind: ArcKind,
		l: number,
		t: number,
		r: number,
		b: number,
		xs: number,
		ys: number,
		xe: number,
		ye: number,
		path: GdiRasterPath,
		from?: [number, number],
	): [number, number] | null {
		const geom = compatArc(p, kind, l, t, r, b, xs, ys, xe, ye, true);
		if (!geom) {
			return null;
		}
		return arcRasterPath(fixBoxOf(geom.box, undefined, true), geom.s, geom.e, p.rCtx.state.arcDirection === 2, kind, from, path).end;
	},
};

/** `META_ROUNDRECT`: `w`, `h` are the corner ellipse's logical width and height. */
export function wmfRoundRect(p: WmfPlayer, l: number, t: number, r: number, b: number, w: number, h: number): void {
	const box = compatBox(p, l, t, r, b, { curved: true, half: true, clampEmpty: true });
	if (box.x1 < box.x0 || box.y1 < box.y0) {
		return;
	}
	const [cw, ch, half] = compatCorner(p, w, h, box, [l, t, r, b]);
	const cr = canvasRect(box);
	paintGdiShape(p.rCtx, {
		build: (c: CanvasContext) => {
			c.beginPath();
			const ex = Math.min(cw / 32, cr.w / 2);
			const ey = Math.min(ch / 32, cr.h / 2);
			if (ex <= 0 || ey <= 0) {
				c.rect(cr.x, cr.y, cr.w, cr.h);
				return;
			}
			const q = Math.PI / 2;
			const right = cr.x + cr.w;
			const bottom = cr.y + cr.h;
			c.moveTo(cr.x + ex, cr.y);
			c.lineTo(right - ex, cr.y);
			c.ellipse(right - ex, cr.y + ey, ex, ey, 0, -q, 0);
			c.lineTo(right, bottom - ey);
			c.ellipse(right - ex, bottom - ey, ex, ey, 0, 0, q);
			c.lineTo(cr.x + ex, bottom);
			c.ellipse(cr.x + ex, bottom - ey, ex, ey, 0, q, 2 * q);
			c.lineTo(cr.x, cr.y + ey);
			c.ellipse(cr.x + ex, cr.y + ey, ex, ey, 0, 2 * q, 3 * q);
			c.closePath();
		},
		raster: () => roundRectRasterPath(fixBoxOf(box, half), cw, ch, clockwiseOf(p), w === 0 || h === 0, !penIsNull(p) && penIsCosmetic(p.rCtx)),
		roundPen: true,
		fill: true,
		stroke: true,
	});
}

/** `META_ELLIPSE`. */
export function wmfEllipse(p: WmfPlayer, l: number, t: number, r: number, b: number): void {
	const box = compatBox(p, l, t, r, b, { curved: true, half: true, clampEmpty: true });
	if (box.x1 < box.x0 || box.y1 < box.y0) {
		return;
	}
	const cr = canvasRect(box);
	paintGdiShape(p.rCtx, {
		build: (c: CanvasContext) => {
			c.beginPath();
			c.ellipse(cr.x + cr.w / 2, cr.y + cr.h / 2, cr.w / 2, cr.h / 2, 0, 0, Math.PI * 2);
		},
		raster: () => ellipseRasterPath(fixBoxOf(box), clockwiseOf(p)),
		roundPen: true,
		fill: true,
		stroke: true,
	});
}

/**
 * A compatible-mode arc's device box and radial points (`null` when the
 * box is empty). GDI measures the radials' angles on the box as given, not
 * on the box it shrank: about its centre (measured, `wmf-shapes`) and
 * against its half axes (Windows' `GetPath`, Wine `gdi32/tests/path.c`,
 * `test_arcto` and `test_all_functions`: a radial through the given box's
 * corner is at exactly 45 degrees).
 */
function compatArc(
	p: WmfPlayer,
	kind: ArcKind,
	l: number,
	t: number,
	r: number,
	b: number,
	xs: number,
	ys: number,
	xe: number,
	ye: number,
	keepInverted = false,
): { box: CompatBox; s: [number, number]; e: [number, number] } | null {
	const box = compatBox(p, l, t, r, b, { curved: kind === 'chord' || kind === 'pie', roundFrame: true, half: true });
	// An inside-frame pen wider than the box: an arc's path keeps a box inverted in x (a negative width, native GetPath), but
	// has none when it is inverted in y.
	if (box.y1 < box.y0 || (!keepInverted && box.x1 < box.x0)) {
		return null;
	}
	// The radials' angles are those on the box as given (its own centre and
	// half axes), measured on the logical coordinates before any rounding to
	// device pixels (native `GetPath` at a 0.96 device scale): carry each
	// radial point onto the box drawn, which keeps that angle for the arc
	// code, which measures on the box it builds.
	const m = gdiDeviceMatrix(p.rCtx);
	const deviceFix = (x: number, y: number): [number, number] => [(m[0] * x + m[2] * y + m[4]) * 16, (m[1] * x + m[3] * y + m[5]) * 16];
	const [ax, ay] = deviceFix(l, t);
	const [bx, by] = deviceFix(r, b);
	const raw = { x0: Math.min(ax, bx), x1: Math.max(ax, bx), y0: Math.min(ay, by), y1: Math.max(ay, by) };
	const onBox = (v: number, r0: number, r1: number, b0: number, b1: number): number =>
		(b0 + b1) / 2 + (r1 !== r0 ? ((v - (r0 + r1) / 2) * (b1 - b0)) / (r1 - r0) : v - (r0 + r1) / 2);
	const radial = (x: number, y: number): [number, number] => {
		const [fx, fy] = deviceFix(x, y);
		return [onBox(fx, raw.x0, raw.x1, box.x0, box.x1), onBox(fy, raw.y0, raw.y1, box.y0, box.y1)];
	};
	return { box, s: radial(xs, ys), e: radial(xe, ye) };
}

/** `META_ARC` / `META_CHORD` / `META_PIE`: the box, then the start and end radial points. */
export function wmfArcFamily(
	p: WmfPlayer,
	kind: ArcKind,
	l: number,
	t: number,
	r: number,
	b: number,
	xs: number,
	ys: number,
	xe: number,
	ye: number,
): void {
	const geom = compatArc(p, kind, l, t, r, b, xs, ys, xe, ye);
	if (!geom) {
		return;
	}
	const { box, s, e } = geom;
	const clockwise = p.rCtx.state.arcDirection === 2;
	const cr = canvasRect(box);
	const cx = cr.x + cr.w / 2;
	const cy = cr.y + cr.h / 2;
	const rx = cr.w / 2 || 1;
	const ry = cr.h / 2 || 1;
	const a0 = Math.atan2((s[1] / 16 - cy) / ry, (s[0] / 16 - cx) / rx);
	const a1 = Math.atan2((e[1] / 16 - cy) / ry, (e[0] / 16 - cx) / rx);
	const fill = kind === 'chord' || kind === 'pie';
	paintGdiShape(p.rCtx, {
		build: (c: CanvasContext) => {
			c.beginPath();
			if (kind === 'pie') {
				c.moveTo(cx, cy);
			}
			c.ellipse(cx, cy, cr.w / 2, cr.h / 2, 0, a0, a1, !clockwise);
			if (fill) {
				c.closePath();
			}
		},
		raster: () => arcRasterPath(fixBoxOf(box), s, e, clockwise, kind).path,
		fill,
		stroke: true,
	});
}

/** True under `AD_CLOCKWISE` (the box shapes' paths then run clockwise in device space). */
function clockwiseOf(p: WmfPlayer): boolean {
	return p.rCtx.state.arcDirection === 2;
}

/** True when the selected pen draws nothing (`PS_NULL`). */
export function penIsNull(p: WmfPlayer): boolean {
	return (p.rCtx.state.penStyle & 0x0f) === PS_NULL;
}
