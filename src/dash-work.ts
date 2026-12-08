import { checkBudget } from './abort-budget';

// Software widening materializes the pieces. Bound this work independently of
// raster dimensions and the optional conversion timeout, across a whole stroke.
const MAX_DASH_TRANSITIONS = 100_000;

export class DashExpansionLimit extends RangeError {}

export function dashWorkGuard(limit = MAX_DASH_TRANSITIONS): () => void {
	let transitions = 0;
	return () => {
		if (++transitions > limit) {
			throw new DashExpansionLimit('Software stroke exceeds dash expansion limit');
		}
		if (transitions % 256 === 1) {
			checkBudget();
		}
	};
}

/** Axis-aligned clip bounds in the coordinate space where dashing runs. */
export interface ClipBox {
	minX: number;
	minY: number;
	maxX: number;
	maxY: number;
}

/**
 * Maps `box` through the affine matrix `inv` (`[a, b, c, d, e, f]`) and expands
 * the resulting axis-aligned bounding box by `margin`.
 * Returns `undefined` when `inv` is null or any resulting bound is non-finite.
 */
export function transformClipBox(
	box: ClipBox,
	inv: readonly [number, number, number, number, number, number] | null,
	margin = 0,
): ClipBox | undefined {
	if (!inv || !Number.isFinite(margin)) {
		return undefined;
	}
	const [a, b, c, d, e, f] = inv;
	const x0 = a * box.minX + c * box.minY + e;
	const y0 = b * box.minX + d * box.minY + f;
	const x1 = a * box.maxX + c * box.minY + e;
	const y1 = b * box.maxX + d * box.minY + f;
	const x2 = a * box.minX + c * box.maxY + e;
	const y2 = b * box.minX + d * box.maxY + f;
	const x3 = a * box.maxX + c * box.maxY + e;
	const y3 = b * box.maxX + d * box.maxY + f;
	const minX = Math.min(x0, x1, x2, x3) - margin;
	const maxX = Math.max(x0, x1, x2, x3) + margin;
	const minY = Math.min(y0, y1, y2, y3) - margin;
	const maxY = Math.max(y0, y1, y2, y3) + margin;
	if (!Number.isFinite(minX) || !Number.isFinite(maxX) || !Number.isFinite(minY) || !Number.isFinite(maxY)) {
		return undefined;
	}
	return { minX, minY, maxX, maxY };
}

/**
 * Maps the device-space rectangle `[0, w] x [0, h]` through `inv` (device -> dash space)
 * and expands the resulting axis-aligned bounding box by `margin`.
 */
export function clipBoxFromRect(
	w: number,
	h: number,
	inv: readonly [number, number, number, number, number, number] | null,
	margin: number,
): ClipBox | undefined {
	if (!(w > 0) || !(h > 0)) {
		return undefined;
	}
	return transformClipBox({ minX: 0, minY: 0, maxX: w, maxY: h }, inv, margin);
}

/**
 * Clips the segment `(ax, ay) -> (bx, by)` to `box` (Liang-Barsky).
 * Returns `[t0, t1]` with `0 <= t0 <= t1 <= 1`, or `null` if wholly outside.
 */
export function clipSegmentToBox(
	ax: number,
	ay: number,
	bx: number,
	by: number,
	box: ClipBox,
): [number, number] | null {
	if (
		ax >= box.minX && ax <= box.maxX && ay >= box.minY && ay <= box.maxY &&
		bx >= box.minX && bx <= box.maxX && by >= box.minY && by <= box.maxY
	) {
		return [0, 1];
	}
	const dx = bx - ax;
	const dy = by - ay;
	if (!Number.isFinite(dx) || !Number.isFinite(dy)) {
		return null;
	}
	let t0 = 0;
	let t1 = 1;
	const p0 = -dx;
	const p1 = dx;
	const p2 = -dy;
	const p3 = dy;
	const q0 = ax - box.minX;
	const q1 = box.maxX - ax;
	const q2 = ay - box.minY;
	const q3 = box.maxY - ay;
	for (let i = 0; i < 4; i++) {
		const pi = i === 0 ? p0 : i === 1 ? p1 : i === 2 ? p2 : p3;
		const qi = i === 0 ? q0 : i === 1 ? q1 : i === 2 ? q2 : q3;
		if (pi === 0) {
			if (qi < 0) {
				return null;
			}
		} else {
			const r = qi / pi;
			if (pi < 0) {
				if (r > t1) {
					return null;
				}
				if (r > t0) {
					t0 = r;
				}
			} else {
				if (r < t0) {
					return null;
				}
				if (r < t1) {
					t1 = r;
				}
			}
		}
	}
	return t0 <= t1 ? [t0, t1] : null;
}

/**
 * Advances a repeating dash pattern by `skip >= 0` in O(dash.length) time.
 * `total` is the sum of `dash` (> 0). Handles both even- and odd-length patterns.
 */
export function advanceDashPhase(
	dash: ReadonlyArray<number>,
	total: number,
	idx: number,
	remaining: number,
	on: boolean,
	skip: number,
): { idx: number; remaining: number; on: boolean } {
	if (!(skip > 0) || !Number.isFinite(skip) || !(total > 0)) {
		return { idx, remaining, on };
	}
	const period = dash.length % 2 === 0 ? total : 2 * total;
	let rem = skip % period;
	const limit = 2 * dash.length + 2;
	let steps = 0;
	while (rem > 0 && rem >= remaining && steps++ < limit) {
		rem -= remaining;
		on = !on;
		idx = (idx + 1) % dash.length;
		remaining = dash[idx];
	}
	remaining -= rem;
	if (remaining < 0) {
		remaining = 0;
	}
	return { idx, remaining, on };
}
