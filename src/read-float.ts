/**
 * Reads the floats of metafile records.
 *
 * A damaged or hostile record can hold NaN, infinity or 1e38. Such a number
 * crashes a canvas backend, or makes a loop over pixels run for years, so
 * every float is limited here, once, before anything computes with it.
 *
 * @module read-float
 */

/** Far beyond any coordinate, size or scale a device has (GDI+ fails above 1e8 pixels). */
const MAX_FLOAT = 1e9;
/** The largest device coordinate in 1/16 pixel: 4.3e9 pixels, more than any 32-bit coordinate. */
const MAX_FIX = 2 ** 36;

function limit(v: number, most: number): number {
	return v >= -most && v <= most ? v : v > 0 ? most : v < 0 ? -most : 0;
}

/** The little-endian float at `offset`, at most 1e9 either way; NaN reads as 0. */
export function readFloat(view: DataView, offset: number): number {
	return limit(view.getFloat32(offset, true), MAX_FLOAT);
}

/**
 * `count` floats from `offset` on, limited like {@link readFloat}, or `null`
 * when one of them is NaN or infinite, for a record that then does nothing.
 */
export function readFiniteFloats(view: DataView, offset: number, count: number): number[] | null {
	const values = Array.from({ length: count }, (_, i) => view.getFloat32(offset + i * 4, true));
	return values.every(Number.isFinite) ? values.map((v) => limit(v, MAX_FLOAT)) : null;
}

/** The rectangle (x, y, width, height as floats) at `offset`, each of its edges limited as {@link readFloat} does. */
export function readFloatRect(view: DataView, offset: number): { x: number; y: number; w: number; h: number } {
	const axis = (at: number): [number, number] => {
		const start = view.getFloat32(offset + at, true);
		const size = view.getFloat32(offset + at + 8, true);
		if (Math.abs(start) <= MAX_FLOAT && Math.abs(size) <= MAX_FLOAT) {
			return [start, size];
		}
		const from = limit(start, MAX_FLOAT);
		return [from, limit(start + size, MAX_FLOAT) - from];
	};
	const [x, w] = axis(0);
	const [y, h] = axis(4);
	return { x, y, w, h };
}

/** A device coordinate in 1/16 pixel, limited to a size exact scan conversion can work with. */
export function limitFix(v: number): number {
	return limit(v, MAX_FIX);
}
