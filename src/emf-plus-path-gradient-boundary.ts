/**
 * The curved boundary of a path gradient, flattened under the matrix it is painted with.
 *
 * @module emf-plus-path-gradient-boundary
 */

import { flattenBezierGdiplus, gdiplusFix } from './emf-plus-bezier';
import type { EmfPlusPathGradientShape, TransformMatrix } from './emf-types';

/**
 * The boundary path flattened the way GDI+ flattens it: under the transform that carries it to the pixels it is
 * painted on (`toTile`: the device, or the bitmap of a tile), so the vertices of a curve are quantised to 28.4 after the transform.
 */
export function flattenUnderMatrix(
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
