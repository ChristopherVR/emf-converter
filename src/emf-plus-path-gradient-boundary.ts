/**
 * The curved boundary of a path gradient, flattened under the matrix it is painted with.
 *
 * @module emf-plus-path-gradient-boundary
 */

import { checkBudget } from './abort-budget';
import { flattenBezierGdiplus, gdiplusFix } from './emf-plus-bezier';
import type { EmfPlusPathGradientShape, TransformMatrix } from './emf-types';

interface Point {
	x: number;
	y: number;
}

/** The most points a boundary is flattened to. No picture shows more, and a hostile one would fill the memory. */
const MAX_BOUNDARY_POINTS = 1 << 16;

/**
 * The boundary path flattened the way GDI+ flattens it: under the transform that carries it to the pixels it is
 * painted on (`toTile`: the device, or the bitmap of a tile), so the vertices of a curve are quantised to 28.4 after the transform.
 * Where that takes more than {@link MAX_BOUNDARY_POINTS}, every curve becomes the same number of `parts` instead.
 */
export function flattenUnderMatrix(
	source: NonNullable<EmfPlusPathGradientShape['source']>,
	toTile: (point: Point) => Point,
	parts = 0,
): Point[] {
	const points = source.points.map(toTile);
	const out: Point[] = [];
	for (let k = 0; k < points.length; k++) {
		if ((source.types[k] & 7) === 3 && k > 0 && k + 2 < points.length) {
			checkBudget();
			const curve = points.slice(k - 1, k + 3).flatMap((p) => [gdiplusFix(p.x), gdiplusFix(p.y)]);
			out[out.length - 1] = { x: curve[0] / 16, y: curve[1] / 16 };
			const flat: number[] = [];
			if (parts) {
				splitCurve(curve, parts, flat);
			} else {
				flattenBezierGdiplus(curve, flat);
			}
			for (let q = 0; q < flat.length; q += 2) out.push({ x: flat[q] / 16, y: flat[q + 1] / 16 });
			if (!parts && out.length > MAX_BOUNDARY_POINTS) {
				return flattenUnderMatrix(source, toTile, Math.ceil(MAX_BOUNDARY_POINTS / points.length));
			}
			k += 2;
		} else {
			out.push(points[k]);
		}
	}
	const n = out.length;
	if (n > 1 && out[0].x === out[n - 1].x && out[0].y === out[n - 1].y) out.pop();
	return out;
}

/** Appends `parts` points at even steps of the parameter of a cubic Bezier `p` (four x, y pairs) to `out`. */
function splitCurve(p: readonly number[], parts: number, out: number[]): void {
	for (let i = 1; i <= parts; i++) {
		const t = i / parts;
		const u = 1 - t;
		for (const c of [0, 1]) {
			out.push(u * u * u * p[c] + 3 * u * t * (u * p[c + 2] + t * p[c + 4]) + t * t * t * p[c + 6]);
		}
	}
}

/**
 * `shape` with its curves flattened in device space. The parser flattens them in brush space, before the transforms are known,
 * where vertices snap to sixteenths of a unit: a boundary recorded in a unit square and enlarged by the world transform, as
 * Office writes it, kept only the ends of its curves. Vertices with colours of their own keep the parser's flattening.
 */
export function withDeviceBoundary(shape: EmfPlusPathGradientShape, full: TransformMatrix): EmfPlusPathGradientShape {
	const [a, b, c, d, e, f] = full;
	const det = a * d - b * c;
	const [argb] = shape.boundaryArgb;
	if (!shape.source || !det || shape.boundaryArgb.some((color) => color !== argb)) return shape;
	const boundary = flattenUnderMatrix(shape.source, ({ x, y }) => ({ x: a * x + c * y + e, y: b * x + d * y + f })).map(({ x, y }) => (
		{ x: (d * (x - e) - c * (y - f)) / det, y: (a * (y - f) - b * (x - e)) / det }
	));
	return boundary.length < 3 ? shape : { ...shape, boundary, boundaryArgb: boundary.map(() => argb) };
}
