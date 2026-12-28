/**
 * EMF+ pen strokes: GDI+ pen geometry (width, caps, join, miter limit, dash
 * style or custom dash pattern and offset, all in pen widths) mapped onto
 * Canvas stroke state, and strokes whose pen carries a texture, linear- or
 * path-gradient brush painted exactly.
 *
 * Raster strokes follow the recorded SmoothingMode (see `plusRasterMode`):
 * aliased or with GDI+'s antialiasing, a stroke is rasterised as GDI+ does
 * it, a pen up to 1.5 device pixels wide as GDI+'s nominal-width line
 * (`emf-plus-nominal-line.ts`) and
 * a wider one as the outline GDI+'s widener builds (joins, caps, dash
 * pattern and DashCap, compound bands, Inset alignment:
 * `emf-plus-widen.ts`), scan-converted by GDI+'s fill rules
 * (`emf-plus-raster.ts`); under `gdiAntialias: true` Canvas strokes it (a
 * pen with custom caps, which Canvas cannot stroke, fills GDI+'s outline
 * with the caps instead, in world space). In
 * every raster mode the colour of each device pixel comes from the very
 * brush sampler a fill uses, so a texture or gradient pen shows its brush
 * exactly as GDI+ paints it, unfiltered. SVG output keeps a vector stroke
 * painted with the brush's paint server (`<linearGradient>`, `<pattern>`).
 *
 * A pen's own transform (`PenDataTransform`) maps its nib, the pen's
 * cross-section, in world space before the world transform applies: GDI+
 * widens the path in the pen's space, where the nib is round, and maps the
 * widened outline back through the transform's linear part. A similarity
 * only rescales a round nib, so it folds into the pen width; any other
 * transform (nonuniform scale, skew) is stroked in pen space (see
 * {@link resolvePenTransform}): the raster routes widen the path recorded
 * through the inverse of the nib transform, and Canvas and SVG build the
 * path under the world transform and stroke it under world x nib, which is
 * the same stroke because Canvas measures width, dashes, joins and caps in
 * the user space current at `stroke()`.
 *
 * @module emf-plus-stroke
 */

import {
	brushSampler,
	cssColorToArgb,
	compositeBrushCoverage,
	deviceBounds,
	invertAffine,
	plusRasterMode,
	paintBrushThroughMask,
	solidSampler,
	type DeviceBrushSampler,
} from './emf-plus-exact-fill';
import { isHalfPixelOffset } from './emf-plus-image-resample';
import {
	figuresBox,
	rasterizePlusFill,
	recordDeviceFigures,
	toPlusFix,
	type DeviceFigure,
	type FixFigure,
} from './emf-plus-raster';
import { applyPlusWorldTransform, brushPaint, plusPageToDeviceMatrix, plusWorldMatrix } from './emf-plus-state-handlers';
import { DashExpansionLimit } from './dash-work';
import { isTooLargeShape } from './emf-plus-bezier';
import { clipStraightDash } from './emf-plus-viewport-dash';
import { customCapGeometry } from './emf-plus-custom-cap';
import { nominalLineCoverage, recordNominalFigures, type NominalFigure } from './emf-plus-nominal-line';
import { clipBoxFromRect } from './dash-work';
import { widenFigures, type DevicePen } from './emf-plus-widen';
import { insetStrokeCoverage } from './emf-plus-inset-outline';
import { mulMatrix } from './emf-plus-brush-gradient';
import { isSvgContext } from './svg-capabilities';
import type { CanvasContext, EmfPlusPen, EmfPlusReplayCtx, TransformMatrix } from './emf-types';

/**
 * Device pen width at or below which GDI+ draws a nominal-width line: one
 * pixel across the minor axis whatever the width, instead of the widened
 * outline. Measured on single lines: widths 0.5, 1, 1.2 and 1.5 all put
 * exactly one pixel's coverage in every column of an x-major line (aliased
 * and antialiased), 1.6 already its true 1.6 / cos(angle).
 */
export const NOMINAL_PEN_MAX = 1.5;

/** GDI+ `DashStyle` patterns (Dash, Dot, DashDot, DashDotDot), in pen widths. */
const DASH_PATTERNS: Record<number, number[]> = {
	1: [3, 1],
	2: [1, 1],
	3: [3, 1, 1, 1],
	4: [3, 1, 1, 1, 1, 1],
};

/** Canvas `lineCap` for a GDI+ `LineCap` (anchor caps approximated by their base shape). */
export function canvasLineCap(cap: number | undefined): CanvasLineCap {
	switch (cap) {
		case 1: // Square
		case 0x11: // SquareAnchor
			return 'square';
		case 2: // Round
		case 0x12: // RoundAnchor
		case 3: // Triangle
		case 0x13: // DiamondAnchor
			return 'round';
		default:
			return 'butt';
	}
}

/** Canvas `lineJoin` for a GDI+ `LineJoin` (Miter, Bevel, Round, MiterClipped). */
export function canvasLineJoin(join: number | undefined): CanvasLineJoin {
	if (join === 1) {
		return 'bevel';
	}
	return join === 2 ? 'round' : 'miter';
}

/**
 * The Canvas dash array for a pen, in world units (GDI+ dash lengths are in
 * pen widths), or `[]` for a solid pen.
 */
export function penDashArray(pen: EmfPlusPen): number[] {
	const w = pen.width || 1;
	const pattern = pen.dashStyle === 5 ? pen.dashPattern : DASH_PATTERNS[pen.dashStyle];
	if (!pattern || pattern.length === 0 || pattern.some((v) => !(v >= 0))) {
		return [];
	}
	return pattern.map((v) => v * w);
}

/**
 * Applies a GDI+ pen's stroke geometry (not its paint) to a context.
 * `widthScale` multiplies the width (an inset pen is stroked at twice its
 * width and clipped to the figure, see {@link strokePlusGeometry}). A dashed
 * pen caps every dash with its `DashCap` (flat by default), which is what
 * Canvas's single `lineCap` then carries; a solid pen uses its start cap.
 */
export function applyPlusPenStyle(ctx: CanvasContext, pen: EmfPlusPen, widthScale: number = 1): void {
	ctx.lineWidth = (pen.width || 1) * widthScale;
	const dashes = penDashArray(pen);
	ctx.lineCap = canvasLineCap(dashes.length > 0 ? (pen.dashCap ?? 0) : (pen.startCap ?? pen.endCap));
	ctx.lineJoin = canvasLineJoin(pen.lineJoin);
	ctx.miterLimit = pen.miterLimit && pen.miterLimit >= 1 ? pen.miterLimit : 10;
	if (typeof ctx.setLineDash === 'function') {
		ctx.setLineDash(dashes);
	}
	ctx.lineDashOffset = dashes.length > 0 ? (pen.dashOffset ?? 0) * (pen.width || 1) : 0;
}

/**
 * Strokes geometry with an EMF+ pen: `buildPath` issues the geometry (world
 * coordinates, `beginPath()` already done) on whichever context it is
 * given, and `points` bound it (world space; control points suffice), for
 * sizing the exact brush path. `closedFigure` is true when every figure is
 * closed (a rectangle, ellipse, pie, polygon or closed path): an Inset pen
 * (`PenAlignment` 1) then paints its whole width inside the figure, as
 * GDI+ does, which is the figure's own stroke at twice the width clipped to
 * its interior. Without a pen object the current stroke style is used, as
 * before.
 */
export function strokePlusGeometry(
	rCtx: EmfPlusReplayCtx,
	pen: EmfPlusPen | null,
	buildPath: (c: CanvasContext) => void,
	points: ReadonlyArray<{ x: number; y: number }> | null,
	closedFigure: boolean = false,
	/** The path's fill mode is Alternate: the clip of an Inset pen is the even-odd interior of the figures (a GraphicsPath default). */
	evenOddClip: boolean = false,
): void {
	if (pen) {
		const unitPen = penForUnit(rCtx, pen);
		if (!unitPen) {
			return;
		}
		pen = unitPen;
	}
	const { ctx } = rCtx;
	const resolved = resolvePenTransform(pen);
	pen = resolved.pen;
	const nib = resolved.nib;
	const inset = !!pen && pen.alignment === 1 && closedFigure;
	const widthScale = inset ? 2 : 1;
	/**
	 * Strokes on `c` (world transform already set), clipped to the figure
	 * for an inset pen. The path is built under the world transform; a nib
	 * transform then applies for the stroke alone, so Canvas measures the
	 * pen in pen space while the path stays where it is.
	 */
	const stroke = (c: CanvasContext): void => {
		if (inset || nib) {
			c.save();
		}
		if (inset) {
			c.beginPath();
			buildPath(c);
			c.clip();
		}
		c.beginPath();
		buildPath(c);
		if (nib) {
			c.transform(nib[0], nib[1], nib[2], nib[3], 0, 0);
		}
		c.stroke();
		if (inset || nib) {
			c.restore();
		}
	};
	if (pen) {
		// Canvas would measure the dashes in pen space; GDI+ lays them out in
		// world space, so a dashed pen under a nib transform fills GDI+'s
		// widened outline instead.
		const nibDashed = !!nib && penDashArray(pen).length > 0;
		const anchored = [pen.startCap, pen.endCap].some((cap) => cap !== undefined && cap >= 0x11 && cap <= 0x14);
		applyPlusPenStyle(ctx, pen, widthScale);
		const mode = plusRasterMode(rCtx);
		let sampler = pen.brush && !isSvgContext(ctx) ? brushSampler(rCtx, pen.brush) : null;
		if (!sampler && mode !== 'canvas') {
			const argb = cssColorToArgb(pen.color);
			sampler = argb === null ? null : solidSampler(argb);
		}
		if (sampler) {
			const size = surfaceSize(ctx);
			const device = plusWorldMatrix(rCtx);
			const scale = maxStretch(nib ? mulMatrix(device, nib) : device);
			if (mode !== 'canvas' && size && strokeGdiplus(rCtx, pen, nib, sampler, buildPath, device, size, mode, closedFigure, evenOddClip)) {
				return;
			}
			// Custom caps are not a Canvas stroke: the mask is GDI+'s whole
			// outline (shortened line and caps), in world space, filled nonzero.
			const outline = hasCustomCap(pen) || anchored || nibDashed ? penOutlineWorld(rCtx, pen, nib, buildPath, closedFigure) : null;
			let box: { x: number; y: number; w: number; h: number } | null = null;
			if (size && outline) {
				box = deviceBounds(outline.flat(), device, size, 2);
			} else if (size) {
				const miter = Math.max(1, ctx.miterLimit || 10);
				const margin = (pen.width * scale * miter) / 2 + 2;
				box = deviceBounds(points, device, size, margin);
			}
			if (size && !box) {
				return; // Entirely off the surface.
			}
			const drawMask = outline
				? (c: CanvasContext): void => {
						// Left current for the hit test.
						traceOutline(c, outline);
						c.fill('nonzero');
					}
				: (c: CanvasContext): void => {
						applyPlusPenStyle(c, pen, widthScale);
						stroke(c);
						// Leave the geometry current for the aliased hit test,
						// which measures the stroke under the nib transform.
						c.beginPath();
						buildPath(c);
						if (nib) {
							c.transform(nib[0], nib[1], nib[2], nib[3], 0, 0);
						}
					};
			const hitTest = outline
				? (c: CanvasContext, x: number, y: number): boolean => c.isPointInPath(x, y, 'nonzero')
				: (c: CanvasContext, x: number, y: number): boolean => c.isPointInStroke(x, y) && (!inset || c.isPointInPath(x, y));
			if (box && paintBrushThroughMask(rCtx, sampler, box, drawMask, mode, hitTest)) {
				return;
			}
		}
		const paint = pen.brush ? brushPaint(rCtx, pen.brush) : pen.color;
		// A gradient or pattern paint is laid out in world space, so a stroke
		// under the nib transform would distort it: fill the widened outline
		// under the world transform instead, as for custom caps and dashes.
		if ((hasCustomCap(pen) || anchored || nibDashed || (nib && typeof paint !== 'string')) && fillPenOutline(rCtx, pen, nib, paint, buildPath, closedFigure)) {
			return;
		}
		ctx.strokeStyle = paint;
	}
	applyPlusWorldTransform(rCtx);
	stroke(ctx);
}

/**
 * Resolves a pen's `PenDataTransform` against its nib. Its translation
 * never affects a centered stroke. A similarity (uniform scale with any
 * rotation or reflection) only rescales the round nib, so its scale folds
 * into the width (the dash pattern shrinking to match, since GDI+ lays the
 * dashes out in the untransformed width) and every route sees an ordinary
 * pen; native GDI+ keeps a
 * zero-width pen at its unscaled one-pixel minimum under any transform.
 * Any other invertible transform (nonuniform scale, skew) comes back as
 * `nib`, the linear part mapping the pen-space nib into world space; a
 * singular or non-finite one is ignored.
 */
/** GDI+ `UnitPixel` (MS-EMFPLUS 2.1.1.33). */
const PEN_UNIT_PIXEL = 2;

/**
 * The pen a stroke draws with, given its `PenUnit`, or null when GDI+ draws
 * nothing. Measured against GDI+ playback (header DPI 72 and 144, page units
 * Pixel and Point, world scales 1 and 2, rotated and anisotropic worlds):
 * World, Display and unknown units are world units. A Pixel pen is that many
 * device pixels whatever the world and page transforms, with a round nib in
 * device space, so its nib transform undoes the world-to-device matrix.
 * GDI+ rejects a Point, Inch, Document or Millimeter pen and the draw paints
 * nothing (the rejected pen still replaces the pen in its object slot).
 */
function penForUnit(rCtx: EmfPlusReplayCtx, pen: EmfPlusPen): EmfPlusPen | null {
	const unit = pen.unit ?? 0;
	if (unit >= 3 && unit <= 6) {
		return null;
	}
	if (unit !== PEN_UNIT_PIXEL) {
		return pen;
	}
	const m = plusPageToDeviceMatrix(rCtx);
	const inv = invertAffine([m[0], m[1], m[2], m[3], 0, 0]);
	if (!inv) {
		return pen;
	}
	return { ...pen, transform: mulMatrix(inv, pen.transform ?? [1, 0, 0, 1, 0, 0]) };
}

function resolvePenTransform(pen: EmfPlusPen | null): { pen: EmfPlusPen | null; nib: TransformMatrix | null } {
	if (!pen?.transform) {
		return { pen, nib: null };
	}
	const [a, b, c, d] = pen.transform;
	const sx = Math.hypot(a, b);
	const sy = Math.hypot(c, d);
	const dot = a * c + b * d;
	const det = a * d - b * c;
	const plain = { ...pen, transform: null };
	if (pen.width === 0 || isIdentity(pen.transform) || !Number.isFinite(sx + sy + dot + det) || Math.abs(det) < 1e-12) {
		return { pen: { ...plain, width: pen.width === 0 ? 1 : pen.width }, nib: null };
	}
	if (Math.abs(sx - sy) <= 1e-6 * sx && Math.abs(dot) <= 1e-6 * sx * sy) {
		// The dashes stay in the untransformed width (see framePen).
		const pattern = pen.dashStyle === 5 ? pen.dashPattern : DASH_PATTERNS[pen.dashStyle];
		const dashed = pattern && pattern.length > 0 ? { dashStyle: 5, dashPattern: pattern.map((v) => v / sx), dashOffset: (pen.dashOffset ?? 0) / sx } : {};
		return { pen: { ...plain, ...dashed, width: pen.width * sx }, nib: null };
	}
	return { pen: plain, nib: [a, b, c, d, 0, 0] };
}

/** The largest factor by which the linear part of `m` stretches any vector (its largest singular value). */
function maxStretch(m: TransformMatrix): number {
	const s = m[0] * m[0] + m[1] * m[1] + m[2] * m[2] + m[3] * m[3];
	const det = m[0] * m[3] - m[1] * m[2];
	return Math.sqrt((s + Math.sqrt(Math.max(0, s * s - 4 * det * det))) / 2);
}

/**
 * The space a pen is widened in, where its nib is round: `record` maps
 * world coordinates into it, `unit` is one pen-space unit there (the pen
 * width and dash lengths multiply by it) and `toDevice` maps it to device
 * pixels. Without a nib transform it is device space itself (`unit` the
 * device scale). With one, it is pen space scaled by the largest stretch of
 * world x nib, so no direction is recorded or flattened coarser than
 * device pixels.
 */
function penFrame(
	device: TransformMatrix,
	nib: TransformMatrix | null,
): { record: TransformMatrix; unit: number; toDevice: TransformMatrix } | null {
	if (!nib) {
		return { record: device, unit: Math.hypot(device[0], device[1]), toDevice: IDENTITY };
	}
	const full = mulMatrix(device, nib);
	const unit = maxStretch(full);
	const inv = invertAffine(nib);
	if (!inv || !(unit > 0) || !Number.isFinite(unit)) {
		return null;
	}
	return {
		record: [inv[0] * unit, inv[1] * unit, inv[2] * unit, inv[3] * unit, 0, 0],
		unit,
		toDevice: mulMatrix(full, [1 / unit, 0, 0, 1 / unit, 0, 0]),
	};
}

/**
 * The widener's pen for `pen` in a space where one pen-space unit is
 * `unit`. Under a `nib` transform the dashes are laid out along the path in
 * world space (GDI+'s dash lengths are the pattern times the untransformed
 * width there: a dashed line under a (4, 1) pen scale keeps 6 + 2 pixel
 * dashes along x), so they are measured through the nib.
 */
function framePen(pen: EmfPlusPen, unit: number, nib: TransformMatrix | null = null): DevicePen {
	const dash = penDashArray(pen).map((v) => v * unit);
	return {
		half: ((pen.width || 1) * unit) / 2,
		join: pen.lineJoin ?? 0,
		miterLimit: pen.miterLimit && pen.miterLimit >= 1 ? pen.miterLimit : 10,
		startCap: pen.startCap ?? 0,
		endCap: pen.endCap ?? 0,
		dashCap: pen.dashCap ?? 0,
		dash: dash.length > 0 ? dash : null,
		dashOffset: (pen.dashOffset ?? 0) * (pen.width || 1) * unit,
		dashMetric: nib ? [nib[0], nib[1], nib[2], nib[3]] : undefined,
		compound: pen.compound ?? null,
		inset: pen.alignment === 1,
	};
}

/**
 * Strokes the geometry `buildPath` issues the way GDI+ does (aliased or
 * with its antialiasing): recorded and flattened as GDI+ holds it, then a
 * pen at most {@link NOMINAL_PEN_MAX} device pixels wide drawn as GDI+'s
 * nominal-width line and a wider one widened into GDI+'s outline
 * (`widenFigures`, emf-plus-widen.ts), both scan-converted by GDI+'s fill
 * rules and painted through the brush. `closedFigure` marks every figure
 * closed (the caller knows a rectangle, ellipse or polygon is). A `nib`
 * transform (see {@link resolvePenTransform}) widens in pen space
 * ({@link penFrame}), where the nib is round, and maps the outline to
 * device pixels through world x nib, so the nib is the ellipse (or, for
 * square caps and miters, the parallelogram) GDI+ strokes with; the frame's
 * unit makes `width` the nib's widest device extent, so the nominal-width
 * line applies when that is at most {@link NOMINAL_PEN_MAX}. A non-uniform
 * or skewed device transform without a nib widens the same way, through an
 * identity nib. Returns `false`, having drawn nothing, for geometry it
 * cannot model: a singular device transform, or a path call the recorder
 * lacks.
 */
function strokeGdiplus(
	rCtx: EmfPlusReplayCtx,
	pen: EmfPlusPen,
	nib: TransformMatrix | null,
	sampler: DeviceBrushSampler,
	buildPath: (c: CanvasContext) => void,
	device: TransformMatrix,
	size: { w: number; h: number },
	mode: 'aliased' | 'gdiplus-aa',
	closedFigure: boolean,
	evenOddClip: boolean = false,
): boolean {
	if (!nib) {
		// A similarity (uniform scale and rotation) keeps the pen round in
		// device space. Any other device transform (a picture drawn at an
		// aspect ratio a hair off its frame's, a stretched world) maps the
		// round world-space nib to an ellipse: widen in world space through
		// an identity nib, as for a pen transform.
		const sx = Math.hypot(device[0], device[1]);
		const sy = Math.hypot(device[2], device[3]);
		const dot = device[0] * device[2] + device[1] * device[3];
		if (!(sx > 0) || !(sy > 0)) {
			return false;
		}
		if (Math.abs(sx - sy) > 1e-6 * sx || Math.abs(dot) > 1e-6 * sx * sy) {
			nib = IDENTITY;
		}
	}
	const frame = penFrame(device, nib);
	if (!frame) {
		return false;
	}
	let figures: DeviceFigure[];
	try {
		figures = recordDeviceFigures(buildPath, frame.record);
	} catch (error) {
		return isTooLargeShape(error);
	}
	if (closedFigure) {
		figures = figures.map((f) => ({ ...f, closed: true }));
	}
	const width = (pen.width || 1) * frame.unit;
	const devicePen = framePen(pen, frame.unit, nib);
	const clipMargin = Math.max(4, devicePen.half * Math.max(4, devicePen.miterLimit) * (devicePen.inset ? 2 : 1) + 4);
	const clip = clipBoxFromRect(size.w, size.h, invertAffine(frame.toDevice), clipMargin);
	if (clip) {
		devicePen.clip = clip;
	}
	const antialias = mode === 'gdiplus-aa';
	const toFix = (poly: ReadonlyArray<{ x: number; y: number }>): number[] => {
		const m = frame.toDevice;
		return poly.flatMap((p) => [toPlusFix(m[0] * p.x + m[2] * p.y + m[4]), toPlusFix(m[1] * p.x + m[3] * p.y + m[5])]);
	};
	let fix: FixFigure[];
	let groups: FixFigure[][] = [];
	let insetFigures: FixFigure[] | null = null;
	let open: FixFigure[] = [];
	if (hasCustomCap(pen)) {
		fix = customCapOutline(figures, width, devicePen, pen).map(toFix);
	} else if (width <= NOMINAL_PEN_MAX && !devicePen.dash && !(((pen.startCap ?? 0) | (pen.endCap ?? 0) | (pen.dashCap ?? 0)) & 0xf0)) {
		return strokeNominal(rCtx, pen, sampler, buildPath, device, size, antialias, closedFigure);
	} else {
		try {
			({ fix, groups, insetFigures, open } = widenedPen(figures, devicePen, toFix));
		} catch (error) {
			// Retry once in device space when only the invisible part of a straight
			// dashed line might have exhausted the expansion limit. Other failures,
			// transformed nibs and more involved outlines retain their original limits.
			if (!(error instanceof DashExpansionLimit) || nib || figures.length !== 1) {
				throw error;
			}
			const clipped = clipStraightDash(figures[0], devicePen, size);
			if (!clipped) throw error;
			if (!clipped.figure) return true;
			({ fix, groups, insetFigures, open } = widenedPen([clipped.figure], clipped.pen, toFix));
		}
	}
	const box = figuresBox(fix, size);
	if (!box) {
		return true; // Nothing on the surface.
	}
	if (box.w * box.h > 16_000_000) {
		return false;
	}
	const half = isHalfPixelOffset(rCtx.pixelOffsetMode ?? 0);
	const coverage = insetFigures ? insetStrokeCoverage(groups, insetFigures, antialias, half, box, evenOddClip, open) : rasterizePlusFill(fix, false, antialias, half, box);
	return compositeBrushCoverage(rCtx, sampler, box, coverage, 1, true);
}

/**
 * The device polygons GDI+ fills for a plain (not custom-capped, not nominal-width) pen on `figures`, as `toFix` maps them to 28.4, and, for an
 * Inset pen on closed figures, the figures themselves (the clip). An Inset stroke on closed figures is the pen at twice its width, centered, clipped
 * to the figure (`GpPath::GetWidenedPath`, see emf-plus-inset-outline.ts); dashed, the dash lengths stay in the pen's own width and the dash offset is
 * taken in the doubled one, a Round dash cap is a double round cap (a semicircle over each half of the doubled width: only the one inside the figure
 * survives the clip on a straight edge, but both show at a reflex vertex) and a Triangle one is absent.
 */
export function widenedPen(
	figures: ReadonlyArray<DeviceFigure>,
	devicePen: DevicePen,
	toFix: (poly: ReadonlyArray<{ x: number; y: number }>) => number[],
): { fix: FixFigure[]; groups: FixFigure[][]; insetFigures: FixFigure[] | null; open: FixFigure[] } {
	const closedFigures = figures.filter((f) => f.closed);
	if (!devicePen.inset || devicePen.compound || closedFigures.length === 0) {
		const fix = widenFigures(figures, devicePen).map(toFix);
		return { fix, groups: [fix], insetFigures: null, open: [] };
	}
	// An Inset pen strokes each closed figure at twice its width, centered, clipped to the path's interior; an open figure of the same path is
	// stroked as a Center pen of the pen's own width and not clipped (`GpPath::GetWidenedPath` takes the doubled pen only for a closed subpath).
	const widenPen = { ...devicePen, inset: false, half: devicePen.half * 2, dashOffset: devicePen.dashOffset * 2, dashCapWidth: devicePen.half * 2, doubleRoundCap: true };
	// One group of polygons per figure: the outline of an Inset stroke is taken for each figure's own pixels.
	const groups = closedFigures.map((f) => widenFigures([f], widenPen).map(toFix));
	// The outlines GDI+'s widener returns wind the other way round from the outlines of the clipped regions, so where an open figure's stroke
	// overlaps a region it cancels it out under the nonzero fill (measured: a closed rectangle with an open polyline across it, solid and dashed,
	// exact once reversed, 105 pixels off otherwise).
	const open = widenFigures(
		figures.filter((f) => !f.closed),
		{ ...devicePen, inset: false },
	)
		.map(toFix)
		.map((poly) => {
			const reversed: number[] = [];
			for (let i = poly.length / 2 - 1; i >= 0; i--) {
				reversed.push(poly[2 * i], poly[2 * i + 1]);
			}
			return reversed;
		});
	// The clip is the interior of the whole path, an open figure counting as closed.
	const insetFigures = figures.map((f) => toFix(Array.from({ length: f.pts.length >> 1 }, (_, i) => ({ x: f.pts[2 * i], y: f.pts[2 * i + 1] }))));
	return { fix: [...groups.flat(), ...open], groups, insetFigures, open };
}

/**
 * A pen at most {@link NOMINAL_PEN_MAX} device pixels wide (solid, without
 * anchor or custom caps) drawn as GDI+'s nominal-width line
 * (`emf-plus-nominal-line.ts`): the path enumerated in GDI+'s precision,
 * then GDI+'s one-pixel DDA (aliased, opaque solid brush, straight
 * figures) or its half-pixel diamond outline scan-converted.
 */
function strokeNominal(
	rCtx: EmfPlusReplayCtx,
	pen: EmfPlusPen,
	sampler: DeviceBrushSampler,
	buildPath: (c: CanvasContext) => void,
	device: TransformMatrix,
	size: { w: number; h: number },
	antialias: boolean,
	closedFigure: boolean,
): boolean {
	let figures: NominalFigure[];
	try {
		figures = recordNominalFigures(buildPath, device);
	} catch (error) {
		return isTooLargeShape(error);
	}
	if (closedFigure) {
		figures = figures.map((f) => ({ ...f, closed: true }));
	}
	const box = figuresBox(
		figures.map((f) => f.pts),
		size,
	);
	if (!box) {
		return true;
	}
	if (box.w * box.h > 16_000_000) {
		return false;
	}
	const argb = cssColorToArgb(pen.color);
	const plainBrush = !pen.brush || (!pen.brush.gradient && !pen.brush.texture && !pen.brush.hatch);
	const opaqueSolid = plainBrush && argb !== null && argb >>> 24 === 0xff && rCtx.ext?.compositingMode !== 1;
	const coverage = nominalLineCoverage(
		figures,
		{ antialias, half: isHalfPixelOffset(rCtx.pixelOffsetMode ?? 0), opaqueSolid, clip: { x: 0, y: 0, w: size.w, h: size.h } },
		box,
	);
	return compositeBrushCoverage(rCtx, sampler, box, coverage, 1, true);
}

/** True when a pen carries a custom start or end cap. */
function hasCustomCap(pen: EmfPlusPen): boolean {
	return !!(pen.customStartCap || pen.customEndCap);
}

/**
 * The outline GDI+ fills for a pen with custom line caps
 * (`emf-plus-custom-cap.ts`), as device polygons for ONE nonzero fill: the
 * figures shortened by the caps, widened (never thinner than one device
 * pixel, and never drawn as a nominal-width line: GDI+ widens a custom-capped
 * pen whatever its width) with flat ends where a cap sits, their polygons
 * reversed to GDI+'s orientation, then the caps' own polygons.
 */
function customCapOutline(
	figures: ReadonlyArray<DeviceFigure>,
	width: number,
	devicePen: DevicePen,
	pen: EmfPlusPen,
): Array<Array<{ x: number; y: number }>> {
	const geo = customCapGeometry(figures, width, pen.customStartCap ?? null, pen.customEndCap ?? null);
	const outline: Array<Array<{ x: number; y: number }>> = [];
	geo.figures.forEach((fig, i) => {
		const capped = geo.capped[i];
		const figPen: DevicePen = {
			...devicePen,
			half: Math.max(width, 1) / 2,
			// Beyond the miter limit the body of a custom-capped line gets a clipped miter, not the bevel of a plain pen (measured with Widen).
			join: devicePen.join === 0 ? 3 : devicePen.join,
			startCap: capped.start ? 0 : devicePen.startCap,
			endCap: capped.end ? 0 : devicePen.endCap,
		};
		for (const poly of widenFigures([fig], figPen)) {
			outline.push(poly.slice().reverse());
		}
	});
	outline.push(...geo.polygons);
	return outline;
}

/**
 * The outline GDI+ fills for a pen, in world space: {@link customCapOutline}
 * for a custom-capped pen, otherwise the widened outline. It is built in
 * the pen's frame ({@link penFrame}; pen space under a nib transform) and
 * mapped back to world space, so filling it nonzero under the world
 * transform keeps it a single exact shape and a gradient or pattern paint
 * laid out in world space. Returns `null` when the geometry cannot be
 * recorded or a matrix is singular.
 */
function penOutlineWorld(
	rCtx: EmfPlusReplayCtx,
	pen: EmfPlusPen,
	nib: TransformMatrix | null,
	buildPath: (c: CanvasContext) => void,
	closedFigure: boolean,
): Array<Array<{ x: number; y: number }>> | null {
	const device = plusWorldMatrix(rCtx);
	const frame = penFrame(device, nib);
	const deviceInv = invertAffine(device);
	if (!frame || !deviceInv || !(frame.unit > 0)) {
		return null;
	}
	let figures: DeviceFigure[];
	try {
		figures = recordDeviceFigures(buildPath, frame.record);
	} catch {
		return null;
	}
	if (closedFigure) {
		figures = figures.map((f) => ({ ...f, closed: true }));
	}
	const width = (pen.width || 1) * frame.unit;
	const devicePen = framePen(pen, frame.unit, nib);
	const size = surfaceSize(rCtx.ctx);
	if (size) {
		const clipMargin = Math.max(4, devicePen.half * Math.max(4, devicePen.miterLimit) * (devicePen.inset ? 2 : 1) + 4);
		const clip = clipBoxFromRect(size.w, size.h, invertAffine(frame.toDevice), clipMargin);
		if (clip) {
			devicePen.clip = clip;
		}
	}
	const outline = hasCustomCap(pen) ? customCapOutline(figures, width, devicePen, pen) : widenFigures(figures, devicePen);
	const m = mulMatrix(deviceInv, frame.toDevice);
	return outline.map((poly) => poly.map((p) => ({ x: m[0] * p.x + m[2] * p.y + m[4], y: m[1] * p.x + m[3] * p.y + m[5] })));
}

/** Issues `outline`'s polygons as one path (`beginPath()` included), each closed. */
function traceOutline(c: CanvasContext, outline: ReadonlyArray<ReadonlyArray<{ x: number; y: number }>>): void {
	c.beginPath();
	for (const poly of outline) {
		poly.forEach((p, i) => {
			if (i === 0) {
				c.moveTo(p.x, p.y);
			} else {
				c.lineTo(p.x, p.y);
			}
		});
		c.closePath();
	}
}

/**
 * Strokes a pen as a vector fill (SVG output and `gdiAntialias: true`) of
 * {@link penOutlineWorld}, filled nonzero with `paint` under the world
 * transform. Returns `false` when the outline cannot be built.
 */
function fillPenOutline(
	rCtx: EmfPlusReplayCtx,
	pen: EmfPlusPen,
	nib: TransformMatrix | null,
	paint: string | CanvasGradient | CanvasPattern,
	buildPath: (c: CanvasContext) => void,
	closedFigure: boolean,
): boolean {
	const outline = penOutlineWorld(rCtx, pen, nib, buildPath, closedFigure);
	if (!outline) {
		return false;
	}
	const { ctx } = rCtx;
	ctx.save();
	try {
		ctx.fillStyle = paint;
		applyPlusWorldTransform(rCtx);
		traceOutline(ctx, outline);
		ctx.fill('nonzero');
	} finally {
		ctx.restore();
	}
	return true;
}

/** The identity matrix. */
const IDENTITY: TransformMatrix = [1, 0, 0, 1, 0, 0];

/** True for the identity matrix. */
function isIdentity(m: TransformMatrix): boolean {
	return m[0] === 1 && m[1] === 0 && m[2] === 0 && m[3] === 1 && m[4] === 0 && m[5] === 0;
}

/** The drawing surface size, when the context exposes its canvas. */
function surfaceSize(ctx: CanvasContext): { w: number; h: number } | null {
	const canvas = (ctx as { canvas?: { width?: unknown; height?: unknown } }).canvas;
	const w = canvas?.width;
	const h = canvas?.height;
	return typeof w === 'number' && typeof h === 'number' && w > 0 && h > 0 ? { w, h } : null;
}
