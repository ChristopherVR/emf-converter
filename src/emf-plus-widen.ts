/**
 * GDI+'s pen widening: the outline polygons GDI+ fills for a stroke, so an
 * EMF+ stroke is rasterised by GDI+'s own fill rules (emf-plus-raster.ts)
 * instead of Canvas's `stroke()`.
 *
 * Measured with `GraphicsPath.Widen` and `DrawPath` on the same pen:
 *
 * - every figure is flattened first (curves by GDI+'s HFD, see
 *   `recordDeviceFigures`), then offset by half the pen width on each side
 *   in float, and the outline's vertices converted to 28.4 like any fill;
 *   an open polyline stroked so matched GDI+ on every pixel, aliased and
 *   antialiased;
 * - on the outside of a turn the join is the miter point (a bevel beyond
 *   the miter limit, a clipped miter for MiterClipped, an arc for Round),
 *   on the inside simply both segments' offset end points: the outline
 *   overlaps itself there and the nonzero fill covers it; a Round join
 *   through a turn of under about 8 degrees (cosine above 0.99) is a smooth
 *   vertex, only the incoming offset point on both sides (the straight edge
 *   beside it then sits 1/16 pixel off once the 28.4 conversion rounds the
 *   excess up; `round-join-small-turn.json.gz`);
 * - an open figure is one outline (left side forward, end cap, right side
 *   back, start cap); a closed figure two loops, one per side;
 * - a compound pen strokes each band of its compound array as its own
 *   outline (on a closed figure the inner side of each band meets where
 *   its offset lines cross: exact on 24 figures, aliased and antialiased); an Inset pen on a closed figure is, for the
 *   fills of `strokeGdiplus`, the pen at twice its width clipped to the figure
 *   (`emf-plus-inset-outline.ts`); the ring between the figure and the figure
 *   offset inward by the whole width (the inner corners where the offset
 *   lines meet, the pen's join at a reflex vertex) is the model kept for
 *   callers that outline the stroke in world space (custom caps, anchors) and
 *   for a half-pixel offset with antialiasing;
 * - a dashed pen widens every dash as its own open figure, capped with the
 *   pen's DashCap, the line's own start and end caps kept for the ends of
 *   the whole line.
 *
 * What is not exact: closed figures and capped ends differ from GDI+ by
 * one antialiasing sample along some edges (GDI+'s internal outline
 * vertices round differently from the ones `Widen` reports). Built-in
 * anchor caps use their measured native shapes.
 *
 * @module emf-plus-widen
 */

import { checkBudget, checkBudgetAt } from './abort-budget';
import { advanceDashPhase, clipSegmentToBox, dashWorkGuard, type ClipBox } from './dash-work';
import { arcBeziers } from './emf-plus-flatten';
import { toPlusFix, type DeviceFigure } from './emf-plus-raster';
import { flattenBezierGdiplus } from './emf-plus-bezier';
import { dashF32, doubleRoundCapF32, gradientF32, offsetPointF32, type PointF } from './emf-plus-widen-f32';
import { down32 } from './float32-down';

/** Pen geometry in device pixels, as {@link widenFigures} applies it. */
export interface DevicePen {
	/** Half the pen width. */
	half: number;
	/** GDI+ `LineJoin`: 0 Miter, 1 Bevel, 2 Round, 3 MiterClipped. */
	join: number;
	/** Miter limit, as a multiple of the half width (GDI+'s MiterLimit, default 10). */
	miterLimit: number;
	/** GDI+ `LineCap` at the start and end of each open figure. */
	startCap: number;
	endCap: number;
	/** GDI+ `DashCap` on each dash's inner ends. */
	dashCap: number;
	/** Dash pattern (on, off, ...) in device pixels, or `null` for a solid pen. */
	dash: number[] | null;
	/** Dash offset in device pixels. */
	dashOffset: number;
	/**
	 * Linear map `[a, b, c, d]` under which dash lengths are measured: a
	 * segment `v` counts as `|M v|` long. Omitted: its own length. A pen
	 * with its own transform is widened in pen space but dashed along the
	 * path in world space (see `emf-plus-stroke.ts`).
	 */
	dashMetric?: readonly [number, number, number, number];
	/** Compound array (pairs of fractions of the width, ascending), or `null`. */
	compound: number[] | null;
	/** PenAlignment Inset: a closed figure's stroke lies wholly inside it. */
	inset: boolean;
	/**
	 * The pen is the doubled pen GDI+ widens an Inset stroke with (centered on the figure, clipped to it afterwards): its Round dash caps are
	 * double round caps, a semicircle over each half of the width (`GpPathWidener::SetDoubleRoundCap`), not one over the whole.
	 */
	doubleRoundCap?: boolean;
	/** The width the dash caps shorten the pattern by when it is not the pen's own (an Inset pen is widened at twice its width, its pattern adjusted for the pen's own). */
	dashCapWidth?: number;
	/** Optional clip bounds in pen-frame space: dashes wholly outside are skipped in O(1) while preserving phase. */
	clip?: ClipBox;
}

type Pt = { x: number; y: number };

/** Flattened points of the arc of radius `r` about `c` from angle `a0` sweeping `sweep` (device, GDI+ flattening). */
function arcPoints(c: Pt, r: number, a0: number, sweep: number): Pt[] {
	const out: Pt[] = [];
	if (!(r > 0) || sweep === 0) {
		return out;
	}
	// The sweep is cut into the fewest equal Beziers of at most a quarter turn (a 106 degree round join is two of 53, not 90 and 16:
	// measured against `GraphicsPath.Widen`, whose Beziers of a line-path cap's round join split so).
	const parts = Math.max(1, Math.ceil(Math.abs(sweep) / (Math.PI / 2) - 1e-9));
	const beziers = [];
	for (let i = 0; i < parts; i++) {
		beziers.push(...arcBeziers(c.x, c.y, r, r, a0 + (sweep * i) / parts, sweep / parts));
	}
	checkBudget();
	for (const [p0, p1, p2, p3] of beziers) {
		const flat: number[] = [];
		// GDI+'s own flattener, as the fill of a recorded Bezier uses (`recordDeviceFigures`).
		flattenBezierGdiplus(
			[toPlusFix(p0.x), toPlusFix(p0.y), toPlusFix(p1.x), toPlusFix(p1.y), toPlusFix(p2.x), toPlusFix(p2.y), toPlusFix(p3.x), toPlusFix(p3.y)],
			flat,
		);
		for (let i = 0; i + 1 < flat.length; i += 2) {
			out.push({ x: flat[i] / 16, y: flat[i + 1] / 16 });
		}
	}
	return out;
}

/** The figure's points without consecutive duplicates (and without a closing duplicate of the first). */
function cleanPoints(pts: ReadonlyArray<number>, closed: boolean): Pt[] {
	const out: Pt[] = [];
	for (let i = 0; i + 1 < pts.length; i += 2) {
		const p = { x: pts[i], y: pts[i + 1] };
		const last = out[out.length - 1];
		if (!last || Math.abs(last.x - p.x) > 1e-9 || Math.abs(last.y - p.y) > 1e-9) {
			out.push(p);
		}
	}
	if (closed && out.length > 1) {
		const a = out[0];
		const b = out[out.length - 1];
		if (Math.abs(a.x - b.x) <= 1e-9 && Math.abs(a.y - b.y) <= 1e-9) {
			out.pop();
		}
	}
	return out;
}

/** Cosine of the turn above which a round join counts as a smooth vertex (measured: 8 degrees is the last angle affected). */
const ROUND_SMOOTH_DOT = 0.99;

/** Unit direction and left normal (-dy, dx) of segment a->b. */
function frame(a: Pt, b: Pt): { ux: number; uy: number; nx: number; ny: number } {
	const len = Math.hypot(b.x - a.x, b.y - a.y);
	const ux = (b.x - a.x) / len;
	const uy = (b.y - a.y) / len;
	return { ux, uy, nx: -uy, ny: ux };
}

/**
 * The join at vertex `p` between segments with frames `f1` (incoming) and
 * `f2` (outgoing), on the side at signed offset `o` along the left normal.
 */
function joinPoints(p: Pt, f1: ReturnType<typeof frame>, f2: ReturnType<typeof frame>, o: number, pen: DevicePen, meetInside = false): Pt[] {
	const a = { x: p.x + f1.nx * o, y: p.y + f1.ny * o };
	const b = { x: p.x + f2.nx * o, y: p.y + f2.ny * o };
	if (o === 0) {
		return [p];
	}
	const cross = f1.ux * f2.uy - f1.uy * f2.ux;
	if (Math.abs(cross) < 1e-12 && f1.ux * f2.ux + f1.uy * f2.uy > 0) {
		return [b]; // Straight on.
	}
	const outer = cross * o < 0;
	if (!outer && meetInside) {
		const den2 = f1.ux * f2.uy - f1.uy * f2.ux;
		const t2 = ((b.x - a.x) * f2.uy - (b.y - a.y) * f2.ux) / den2;
		return [{ x: a.x + f1.ux * t2, y: a.y + f1.uy * t2 }];
	}
	if (pen.join === 2 && f1.ux * f2.ux + f1.uy * f2.uy > ROUND_SMOOTH_DOT) {
		return [a]; // A round join through a turn under about 8 degrees is a smooth vertex: only the incoming offset point, on both sides.
	}
	if (!outer) {
		return [a, b];
	}
	if (pen.join === 2) {
		const a0 = Math.atan2(a.y - p.y, a.x - p.x);
		let sweep = Math.atan2(b.y - p.y, b.x - p.x) - a0;
		// The short way round, on the outside of the turn.
		while (sweep > Math.PI) {
			sweep -= 2 * Math.PI;
		}
		while (sweep < -Math.PI) {
			sweep += 2 * Math.PI;
		}
		return [a, ...arcPoints(p, Math.abs(o), a0, sweep), b];
	}
	if (pen.join === 1) {
		return [a, b];
	}
	// Miter: where the two offset lines meet.
	const den = f1.ux * f2.uy - f1.uy * f2.ux;
	const t = ((b.x - a.x) * f2.uy - (b.y - a.y) * f2.ux) / den;
	const m = { x: a.x + f1.ux * t, y: a.y + f1.uy * t };
	const len = Math.hypot(m.x - p.x, m.y - p.y);
	const limit = pen.miterLimit * pen.half;
	if (len <= limit) {
		return [m];
	}
	if (pen.join === 3) {
		// Clipped where each offset edge is `limit` from the vertex (Euclidean, measured with `GraphicsPath.Widen` of a custom-capped
		// line's body: the two points lie on the offset edges at exactly the limit), and nothing else of the join.
		const along = (q: Pt, r: Pt): Pt => {
			const vx = r.x - q.x, vy = r.y - q.y;
			const wx = q.x - p.x, wy = q.y - p.y;
			const A = vx * vx + vy * vy;
			const B = wx * vx + wy * vy;
			const C = wx * wx + wy * wy - limit * limit;
			const disc = Math.max(0, B * B - A * C);
			const t2 = A === 0 ? 0 : (-B + Math.sqrt(disc)) / A;
			return { x: q.x + vx * t2, y: q.y + vy * t2 };
		};
		return [along(a, m), along(b, m)];
	}
	return [a, b];
}

/**
 * The cap at end point `p` of an open figure whose last segment runs along
 * `f` (pointing away from the line for the end, into it negated for the
 * start: callers pass the outward direction), spanning offsets `o1` to
 * `o2` along the left normal of `f`. Points run from the `o2` side to the
 * `o1` side.
 */
function capPoints(p: Pt, f: ReturnType<typeof frame>, o1: number, o2: number, cap: number, half: number, double = false): Pt[] {
	const at = (o: number, ext: number): Pt => ({ x: p.x + f.nx * o + f.ux * ext, y: p.y + f.ny * o + f.uy * ext });
	const base = cap & 0x0f;
	// Anchors are separate polygons in widenFigures; NoAnchor and Custom are flat.
	const kind = cap === 0x11 ? 1 : cap === 0x12 ? 2 : cap === 0x13 || cap === 0x14 ? 3 : cap >= 0x10 ? 0 : base;
	switch (kind) {
		case 1:
			// Only the two extended corners: GDI+'s outline has no vertex on the line at a square end (the rectangle's long edges run corner to
			// corner), where one would be rounded to 28.4 off the edge.
			return [at(o2, half), at(o1, half)];
		case 2: {
			if (double) {
				// Two semicircles of half the width's radius, one over each half of the band, meeting on the centre line (`SetDoubleRoundCap`).
				const r = Math.abs(o2 - o1) / 4;
				const a0 = Math.atan2(f.ny, f.nx);
				const mid = (o1 + o2) / 2;
				const c2 = (o2 + mid) / 2;
				const c1 = (o1 + mid) / 2;
				return [at(o2, 0), ...arcPoints(at(c2, 0), r, a0, -Math.PI), at(mid, 0), ...arcPoints(at(c1, 0), r, a0, -Math.PI), at(o1, 0)];
			}
			// A band that does not straddle the line (an Inset pen's) is capped round about its own centre line.
			const c = (o1 + o2) / 2;
			const r = Math.abs(o2 - o1) / 2;
			const centre = Math.abs(c) > 1e-9 ? at(c, 0) : p;
			const a0 = Math.atan2(f.ny, f.nx) + (o2 < c ? Math.PI : 0);
			// From the o2 side, round the front (along +u), to the o1 side.
			const sweep = o2 > c ? -Math.PI : Math.PI;
			return [at(o2, 0), ...arcPoints(centre, r, a0, sweep), at(o1, 0)];
		}
		case 3:
			if (double) {
				// The doubled pen of an Inset stroke shows no Triangle cap: the dash is cut flat where its straight part ends (measured: 46 of 48 renderings of the Inset Triangle sheet cases exact; `SetTriangleCap` would add a tip a pen width long).
				return [at(o2, 0), at(o1, 0)];
			}
			// An Inset pen draws the band along the inside of the line (o1, o2 on one side of it) with no triangle at all: the dash is just cut flat at the end of its straight part (measured: 85 pixels differ over 48 Inset Triangle-dash cases, against 11,286 with the tip).
			if (Math.abs(o1 + o2) > 1e-9) {
				return [at(o2, 0), at(o1, 0)];
			}
			return [at(o2, 0), at((o1 + o2) / 2, half), at(o1, 0)];
		default:
			return [at(o2, 0), at(o1, 0)];
	}
}

/** One side of a figure at signed offset `o`: offset points with joins, in order. */
function sidePoints(pts: Pt[], closed: boolean, o: number, pen: DevicePen): Pt[] {
	const n = pts.length;
	const out: Pt[] = [];
	const segs = closed ? n : n - 1;
	const frames = Array.from({ length: segs }, (_, i) => frame(pts[i], pts[(i + 1) % n]));
	for (let i = 0; i < n; i++) {
		checkBudgetAt(i);
		const inIdx = i - 1 >= 0 ? i - 1 : closed ? segs - 1 : -1;
		const outIdx = i < segs ? i : -1;
		if (inIdx >= 0 && outIdx >= 0) {
			out.push(...joinPoints(pts[i], frames[inIdx], frames[outIdx], o, pen, closed && !!pen.compound));
		} else {
			const f = frames[outIdx >= 0 ? outIdx : inIdx];
			out.push({ x: pts[i].x + f.nx * o, y: pts[i].y + f.ny * o });
		}
	}
	return out;
}

/** Splits a figure into its dashes (open polylines) with flags for which ends are the figure's own. */
function dashFigure(pts: Pt[], closed: boolean, pen: DevicePen, splits: ReadonlyArray<Pt> | undefined, checkDashWork: () => void): Array<{ pts: Pt[]; first: boolean; last: boolean }> {
	// With a Round or Triangle DashCap GDI+ keeps each dash's start and ends
	// its straight part a full pen width early, the caps then reaching half
	// a width beyond both ends (measured with GraphicsPath.Widen: a 12-pixel
	// dash of a 4-pixel pen is straight for 8, a 4-pixel dot for none).
	const capWidth = pen.dashCapWidth ?? 2 * pen.half;
	const shorten = pen.dashCap !== 0 ? capWidth : 0;
	const dash = (pen.dash as number[]).map((v, i) => {
		if (i % 2 === 0) {
			return Math.max(v - shorten, MIN_DASH * capWidth);
		}
		// The next dash starts one `shorten` after this dash's straight part ends, however short the dash was: a dash shorter than the cap
		// still takes the cap's whole length of the pattern (measured: the pattern 2, 1, 0.5, 1.5 of a width 2 pen repeats every 11 pixels, not 10).
		return v + shorten;
	});
	const total = dash.reduce((s, v) => s + v, 0);
	const out: Array<{ pts: Pt[]; first: boolean; last: boolean }> = [];
	if (!(total > 0)) {
		return out;
	}
	// A closed figure is dashed from its last vertex, along the closing
	// segment first (measured: a dashed rectangle's pattern starts at its
	// fourth corner).
	const path = closed ? [pts[pts.length - 1], ...pts] : pts;
	// Phase: where in the pattern the figure starts.
	// A closed figure keeps the straight part at the END of each dash (the caps then reach half a width beyond the start), the other way round
	// from an open line (measured on dashed Round and Triangle caps of closed polygons: the whole pattern sits one pen width later).
	let phase = (((pen.dashOffset - (closed ? shorten : 0)) % total) + total) % total;
	let idx = 0;
	while (phase >= dash[idx]) {
		checkDashWork();
		phase -= dash[idx];
		idx = (idx + 1) % dash.length;
	}
	let remaining = dash[idx] - phase;
	let on = idx % 2 === 0;
	let cur: Pt[] | null = on ? [path[0]] : null;
	let curFirst = on;
	const m = pen.dashMetric;
	const lengths = path.slice(1).map((b, i) => {
		const vx = b.x - path[i].x;
		const vy = b.y - path[i].y;
		return m ? Math.hypot(m[0] * vx + m[2] * vy, m[1] * vx + m[3] * vy) : Math.hypot(vx, vy);
	});
	// Length of the path after the segment `i`.
	const after = (i: number): number => lengths.slice(i + 1).reduce((sum, v) => sum + v, 0);
	for (let i = 0; i + 1 < path.length; i++) {
		const a = path[i];
		const b = path[i + 1];
		const segLen = lengths[i];
		let u0 = 0;
		let u1 = 1;
		if (pen.clip && segLen > 0) {
			const span = clipSegmentToBox(a.x, a.y, b.x, b.y, pen.clip);
			if (!span) {
				if (on && cur && cur.length > 1) {
					out.push({ pts: cur, first: curFirst, last: false });
				}
				cur = null;
				({ idx, remaining, on } = advanceDashPhase(dash, total, idx, remaining, on, segLen));
				continue;
			}
			[u0, u1] = span;
		}
		const clipped = u0 > 0 || u1 < 1;
		const pStart = u0 > 0 ? { x: a.x + (b.x - a.x) * u0, y: a.y + (b.y - a.y) * u0 } : a;
		const pEnd = u1 < 1 ? { x: a.x + (b.x - a.x) * u1, y: a.y + (b.y - a.y) * u1 } : b;
		if (u0 > 0) {
			if (on && cur && cur.length > 1) {
				out.push({ pts: cur, first: curFirst, last: false });
			}
			cur = null;
			({ idx, remaining, on } = advanceDashPhase(dash, total, idx, remaining, on, u0 * segLen));
			if (on) {
				cur = [pStart];
				curFirst = false;
			}
		}
		const subLen = clipped ? (u1 - u0) * segLen : segLen;
		let t0 = 0;
		while (subLen - t0 > remaining + 1e-9) {
			checkDashWork();
			t0 += remaining;
			const q = clipped
				? { x: pStart.x + ((pEnd.x - pStart.x) * t0) / subLen, y: pStart.y + ((pEnd.y - pStart.y) * t0) / subLen }
				: { x: a.x + ((b.x - a.x) * t0) / segLen, y: a.y + ((b.y - a.y) * t0) / segLen };
			const segDist = clipped ? u0 * segLen + t0 : t0;
			if (on && cur) {
				cur.push(q);
				// A dash of an open line whose cap would reach the line's end (the line ends within half a pen width of its straight part) is
				// the line's last dash: it ends where its straight part does, under the line's own end cap (measured: a Flat end cap there).
				out.push({ pts: cur, first: curFirst, last: !closed && shorten > 0 && segLen - segDist + after(i) <= pen.half + 1e-9 });
				cur = null;
			} else {
				cur = [q];
				// The first dash of an open line that starts within half a pen width of the line's start (its cap would reach before it) takes
				// the line's own start cap there, at the start of its straight part.
				curFirst = !closed && shorten > 0 && out.length === 0 && lengths.slice(0, i).reduce((sum, v) => sum + v, 0) + segDist <= pen.half + 1e-9;
			}
			on = !on;
			idx = (idx + 1) % dash.length;
			remaining = dash[idx];
		}
		remaining -= subLen - t0;
		if (u1 < 1) {
			if (on && cur) {
				cur.push(pEnd);
				if (cur.length > 1) {
					out.push({ pts: cur, first: curFirst, last: false });
				}
				cur = null;
			}
			({ idx, remaining, on } = advanceDashPhase(dash, total, idx, remaining, on, (1 - u1) * segLen));
		} else if (on && cur) {
			cur.push(b);
			// A degenerate Bezier in the path ends the dash that runs into it: a new one carries on from the same vertex (measured: a dash crossing the
			// zero-length curve `AddArc` leaves beside a rounded rectangle's corner is two polygons, 4 differing pixels of the Inset sheet).
			if (splits && i + 2 < path.length && splits.some((k) => Math.abs(k.x - b.x) < 1e-6 && Math.abs(k.y - b.y) < 1e-6)) {
				out.push({ pts: cur, first: curFirst, last: false });
				cur = [b];
				curFirst = false;
			}
		}
	}
	if (on && cur && cur.length > 1) {
		out.push({ pts: cur, first: curFirst, last: true });
	}
	return out.filter((d) => d.pts.length > 1);
}

/**
 * The dashes of the doubled pen of an Inset stroke with Round dash caps, cut as `getDashData` does in single precision: the pattern is
 * adjusted for the caps (even entries a pen width shorter, odd ones longer, a dash at least 0.001 of a width) and starts `dashOffset` into
 * the figure less one pen width (a closed figure).
 */
function dashPiecesSingle(raw: ReadonlyArray<number>, pen: DevicePen, checkDashWork: () => void): Array<{ pts: Pt[]; first: boolean; last: boolean }> {
	const width = down32(pen.dashCapWidth ?? 2 * pen.half);
	const least = down32(Math.fround(0.001) * width);
	const dash = (pen.dash as number[]).map((v, i) => {
		const d = down32(v);
		if (i % 2 === 1) {
			return down32(d + width);
		}
		const shortened = down32(d - width);
		return least > shortened ? least : shortened;
	});
	const pts: PointF[] = [];
	for (let i = 0; i + 1 < raw.length; i += 2) {
		pts.push({ x: Math.fround(raw[i]), y: Math.fround(raw[i + 1]) });
	}
	if (pts.length > 1 && pts[0].x === pts[pts.length - 1].x && pts[0].y === pts[pts.length - 1].y) {
		pts.pop();
	}
	return dashF32(pts, true, dash, down32(down32(pen.dashOffset) - width), checkDashWork, pen.clip).map((d) => ({ pts: d, first: false, last: false }));
}

/**
 * The double round cap at the end (`start` false) or start of a dash with unit direction `g`, flattened as GDI+ fills it (each Bezier of the
 * cap from its own first point, in the order GDI+ lists them), then listed from the `o2` side to the `o1` side like the other caps.
 */
function singleCap(p: Pt, g: { gx: number; gy: number }, o1: number, o2: number, start: boolean): Pt[] {
	const c = doubleRoundCapF32({ x: Math.fround(p.x), y: Math.fround(p.y) }, g, o2, o1, start);
	const out: Pt[] = [c[0]];
	for (const [i0, i1, i2, i3] of [
		[0, 1, 2, 3],
		[3, 4, 5, 6],
		[7, 8, 9, 10],
		[10, 11, 12, 13],
	]) {
		const flat: number[] = [];
		flattenBezierGdiplus([i0, i1, i2, i3].flatMap((i) => [toPlusFix(c[i].x), toPlusFix(c[i].y)]), flat);
		for (let k = 0; k + 1 < flat.length; k += 2) {
			out.push({ x: flat[k] / 16, y: flat[k + 1] / 16 });
		}
	}
	return out.reverse();
}

/** GDI+ `LineCapArrowAnchor`. */
const ARROW_ANCHOR = 0x14;

/** Native GDI+ centered anchor shapes, measured with GraphicsPath.Widen. */
function centeredAnchor(pp: Pt[], atEnd: boolean, half: number, cap: number): Pt[] {
	const p = atEnd ? pp[pp.length - 1] : pp[0];
	const q = atEnd ? pp[pp.length - 2] : pp[1];
	const f = frame(q, p);
	const at = (u: number, n: number): Pt => ({ x: p.x + f.ux * u + f.nx * n, y: p.y + f.uy * u + f.ny * n });
	if (cap === 0x12) return arcPoints(p, 2 * half, Math.atan2(f.uy, f.ux), 2 * Math.PI);
	if (cap === 0x13) return [at(-2 * half, 0), at(0, -2 * half), at(2 * half, 0), at(0, 2 * half)];
	const h = Math.SQRT2 * half;
	return [at(-h, -h), at(h, -h), at(h, h), at(-h, h)];
}

/**
 * The ArrowAnchor at the start (or `atEnd`) of the open polyline `pp` of a
 * pen `half` wide on each side, shortening `pp` to the arrow's base in
 * place: a triangle with its tip on the line's end point and sides at 30
 * degrees to the line, `4w / sqrt(3)` long for a pen `w` wide (so `2w`
 * deep and `4w / sqrt(3)` across; measured on `pen-custom-id`).
 */
function arrowAnchor(pp: Pt[], atEnd: boolean, half: number): Pt[] {
	const w = 2 * half;
	const tip = atEnd ? pp[pp.length - 1] : pp[0];
	const next = atEnd ? pp[pp.length - 2] : pp[1];
	const len = Math.hypot(next.x - tip.x, next.y - tip.y);
	// Unit vector from the tip back along the line, and its normal.
	const ux = (next.x - tip.x) / len;
	const uy = (next.y - tip.y) / len;
	const depth = 2 * w;
	const across = (2 * w) / Math.sqrt(3);
	const base = { x: tip.x + ux * depth, y: tip.y + uy * depth };
	if (len > depth) {
		if (atEnd) {
			pp[pp.length - 1] = base;
		} else {
			pp[0] = base;
		}
	}
	return [tip, { x: base.x - uy * across, y: base.y + ux * across }, { x: base.x + uy * across, y: base.y - ux * across }];
}

/** Shortest straight part of a dash (GDI+ keeps a zero-length dash's direction for its caps). */
const MIN_DASH = 0.001;

/** Signed area (y down: positive when the figure turns clockwise on screen). */
function signedArea(pts: Pt[]): number {
	let a = 0;
	for (let i = 0; i < pts.length; i++) {
		const p = pts[i];
		const q = pts[(i + 1) % pts.length];
		a += p.x * q.y - q.x * p.y;
	}
	return a / 2;
}

/** True when `q` lies inside the polygon `pts` (even-odd). */
function insidePolygon(pts: Pt[], q: Pt): boolean {
	let inside = false;
	for (let i = 0, j = pts.length - 1; i < pts.length; j = i++) {
		const a = pts[i];
		const b = pts[j];
		if (a.y > q.y !== b.y > q.y && q.x < ((b.x - a.x) * (q.y - a.y)) / (b.y - a.y) + a.x) {
			inside = !inside;
		}
	}
	return inside;
}

/**
 * Whether offsetting the polygon `pts` inward by `d` leaves nothing: the miter-offset polygon turns the other way round, or a vertex of it
 * has left the figure (the offset lines have crossed), as when the pen is wider than the figure.
 */
function insetCollapses(pts: Pt[], d: number): boolean {
	const sign = signedArea(pts) > 0 ? 1 : -1;
	const n = pts.length;
	const frames = Array.from({ length: n }, (_, i) => frame(pts[i], pts[(i + 1) % n]));
	const moved = pts.map((v, i) => {
		const f1 = frames[(i + n - 1) % n];
		const f2 = frames[i];
		const n1x = f1.nx * sign, n1y = f1.ny * sign, n2x = f2.nx * sign, n2y = f2.ny * sign;
		const k = 1 + n1x * n2x + n1y * n2y;
		return k < 1e-9 ? { x: v.x + n1x * d, y: v.y + n1y * d } : { x: v.x + ((n1x + n2x) * d) / k, y: v.y + ((n1y + n2y) * d) / k };
	});
	return Math.sign(signedArea(moved)) !== sign || moved.some((q) => !insidePolygon(pts, q));
}

/**
 * The inner boundary of an Inset stroke on a closed figure: the figure offset inward by `d`, where the offset lines of a convex vertex meet
 * and a reflex vertex (an outside turn of the offset) takes the pen's join.
 */
function innerBoundary(pts: Pt[], d: number, pen: DevicePen): Pt[] {
	const sign = signedArea(pts) > 0 ? 1 : -1;
	const n = pts.length;
	const frames = Array.from({ length: n }, (_, i) => frame(pts[i], pts[(i + 1) % n]));
	const out: Pt[] = [];
	for (let i = 0; i < n; i++) {
		const f1 = frames[(i + n - 1) % n];
		const f2 = frames[i];
		const o = sign * d;
		const cross = f1.ux * f2.uy - f1.uy * f2.ux;
		if (cross * o < 0) {
			out.push(...joinPoints(pts[i], f1, f2, o, pen));
		} else {
			const n1x = f1.nx * sign, n1y = f1.ny * sign, n2x = f2.nx * sign, n2y = f2.ny * sign;
			const k = 1 + n1x * n2x + n1y * n2y;
			out.push(k < 1e-9 ? { x: pts[i].x + n1x * d, y: pts[i].y + n1y * d } : { x: pts[i].x + ((n1x + n2x) * d) / k, y: pts[i].y + ((n1y + n2y) * d) / k });
		}
	}
	return out;
}

/**
 * The outline polygons (device pixels, filled nonzero) GDI+ fills for
 * stroking `figures` with `pen` (see the module doc). Pure.
 */
export function widenFigures(figures: ReadonlyArray<DeviceFigure>, pen: DevicePen): Pt[][] {
	const polys: Pt[][] = [];
	const h = pen.half;
	const checkDashWork = dashWorkGuard();
	for (const fig of figures) {
		const pts = cleanPoints(fig.pts, fig.closed);
		if (pts.length < 2) {
			continue;
		}
		const closed = fig.closed && pts.length > 2;
		// Band edges along the left normal: [lo, hi] per compound band.
		let lo = -h;
		let hi = h;
		if (pen.inset && closed && !pen.dash && !pen.compound) {
			// An Inset stroke on a closed figure is the ring between the figure itself and the figure offset inward by the whole width
			// (its corners where the offset lines meet, the pen's join at a reflex vertex); a figure the pen fills completely has no hole.
			polys.push(pts.slice());
			if (!insetCollapses(pts, 2 * h)) {
				polys.push(innerBoundary(pts, 2 * h, pen).reverse());
			}
			continue;
		}
		if (pen.inset && closed) {
			if (signedArea(pts) > 0) {
				lo = 0;
				hi = 2 * h;
			} else {
				lo = -2 * h;
				hi = 0;
			}
		}
		const bands: Array<[number, number]> = [];
		const c = pen.compound;
		if (c && c.length >= 2) {
			for (let i = 0; i + 1 < c.length; i += 2) {
				bands.push([lo + (hi - lo) * c[i], lo + (hi - lo) * c[i + 1]]);
			}
		} else {
			bands.push([lo, hi]);
		}
		// An Inset pen on a closed figure takes its dash offset in twice its
		// width (measured: offset 0.5 of an 8-pixel inset pen shifts the
		// pattern 8 pixels; the dash lengths stay in the pen's own width).
		const dashPen = pen.inset && closed ? { ...pen, dashOffset: pen.dashOffset * 2 } : pen;
		// The doubled pen of an Inset stroke with Round dash caps is cut and capped in GDI+'s single precision (`emf-plus-widen-f32.ts`).
		const single = !!pen.dash && !!pen.doubleRoundCap && pen.dashCap === 2 && closed;
		const pieces = single
			? dashPiecesSingle(fig.pts, pen, checkDashWork)
			: pen.dash
				? dashFigure(pts, closed, dashPen, fig.splits, checkDashWork)
				: [{ pts, first: true, last: true }];
		const pieceClosed = !pen.dash && closed;
		for (const piece of pieces) {
			const pp = cleanPoints(
				piece.pts.flatMap((p) => [p.x, p.y]),
				false,
			);
			if (pp.length < 2) {
				continue;
			}
			// ArrowAnchor ends: the line stops at the arrow's base and the arrow is its own polygon.
			const arrows: Pt[][] = [];
			let startCapOverride: number | null = null;
			let endCapOverride: number | null = null;
			if (!pieceClosed && !(pen.dash && closed)) {
				if (piece.first && pen.startCap >= 0x11 && pen.startCap <= 0x13) {
					arrows.push(centeredAnchor(pp, false, h, pen.startCap));
					startCapOverride = 0;
				}
				if (piece.last && pen.endCap >= 0x11 && pen.endCap <= 0x13) {
					arrows.push(centeredAnchor(pp, true, h, pen.endCap));
					endCapOverride = 0;
				}
				if (piece.first && pen.startCap === ARROW_ANCHOR) {
					arrows.push(arrowAnchor(pp, false, h));
					startCapOverride = 0;
				}
				if (piece.last && pen.endCap === ARROW_ANCHOR) {
					arrows.push(arrowAnchor(pp, true, h));
					endCapOverride = 0;
				}
			}
			for (const [o1, o2] of bands) {
				if (pieceClosed) {
					polys.push(sidePoints(pp, true, o2, pen));
					polys.push(sidePoints(pp, true, o1, pen).reverse());
					continue;
				}
				const left = sidePoints(pp, false, o2, pen);
				const right = sidePoints(pp, false, o1, pen).reverse();
				const fEnd = frame(pp[pp.length - 2], pp[pp.length - 1]);
				const f0 = frame(pp[1], pp[0]); // outward at the start (reversed direction)
				const endCap = endCapOverride ?? (piece.last && !(pen.dash && closed) ? pen.endCap : pen.dashCap);
				const startCap = startCapOverride ?? (piece.first && !(pen.dash && closed) ? pen.startCap : pen.dashCap);
				const gEnd = single ? gradientF32(pp[pp.length - 2], pp[pp.length - 1]) : null;
				const gStart = single ? gradientF32(pp[0], pp[1]) : null;
				const capEnd = gEnd ? singleCap(pp[pp.length - 1], gEnd, o1, o2, false) : capPoints(pp[pp.length - 1], fEnd, o1, o2, endCap, h, pen.doubleRoundCap);
				// At the start the outward frame is reversed, so its left normal is the
				// line's right: the band runs from -o1 (the line's o1 side) to -o2.
				const capStart = gStart ? singleCap(pp[0], gStart, o1, o2, true) : capPoints(pp[0], f0, -o2, -o1, startCap, h, pen.doubleRoundCap);
				if (gStart) {
					left[0] = offsetPointF32(pp[0], gStart, o2);
				}
				if (endCap === 0 && capEnd.length === 2 && left.length > 2 && right.length > 2) {
					// A flat end whose corner would lie behind the offset point before it (the last segment shorter than the reach of a smooth join,
					// on the inner side of the turn) ends at that point instead: measured against GraphicsPath.Widen of dashed curves, where the
					// end edge of the dash is slanted by the difference (27.89 to 27.93 pixels long for a 28 pixel pen).
					const behind = (c: Pt, q: Pt): boolean => (c.x - q.x) * fEnd.ux + (c.y - q.y) * fEnd.uy < -1e-9;
					const lq = left[left.length - 2];
					const rq = right[1];
					if (behind(capEnd[0], lq)) {
						capEnd[0] = { x: lq.x, y: lq.y };
					}
					if (behind(capEnd[1], rq)) {
						capEnd[1] = { x: rq.x, y: rq.y };
					}
				}
				// The start corner of the left side is the cap's own when the start is square.
				const poly = [...left.slice(startCap === 1 ? 1 : 0, -1), ...capEnd, ...right.slice(1, -1), ...capStart];
				polys.push(poly);
				// Same winding as the band, so the nonzero union keeps the overlap.
				const sign = Math.sign(signedArea(poly));
				for (const arrow of arrows) {
					polys.push(Math.sign(signedArea(arrow)) === sign ? arrow : arrow.slice().reverse());
				}
			}
		}
	}
	return polys;
}
