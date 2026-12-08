import type { DeviceFigure } from './emf-plus-raster';
import type { DevicePen } from './emf-plus-widen';

/**
 * Trim an open, two-point device-space stroke to a padded raster surface.
 * The padding keeps the ends introduced by clipping (and their dash caps)
 * beyond the last covered pixel. Keep the authored dash phase by accounting
 * for the distance from the original first point to the clipped first point.
 */
export function clipStraightDash(
	figure: DeviceFigure,
	pen: DevicePen,
	size: { w: number; h: number },
): { figure: DeviceFigure | null; pen: DevicePen } | null {
	if (
		figure.closed || figure.curved || figure.pts.length !== 4 || figure.splits?.length ||
		!pen.dash || pen.dashMetric || pen.compound || pen.inset ||
		pen.startCap !== 0 || pen.endCap !== 0 || (pen.dashCap !== 0 && pen.dashCap !== 2)
	) {
		return null;
	}
	const [x, y, endX, endY] = figure.pts;
	const dx = endX - x;
	const dy = endY - y;
	const length = Math.hypot(dx, dy);
	const pad = pen.half + 2;
	if (!(length > 0) || !Number.isFinite(length) || !Number.isFinite(pad)) return null;
	let near = 0;
	let far = 1;
	for (const [start, step, max] of [[x, dx, size.w], [y, dy, size.h]]) {
		if (step === 0) {
			if (start < -pad || start > max + pad) return { figure: null, pen };
			continue;
		}
		const a = (-pad - start) / step;
		const b = (max + pad - start) / step;
		near = Math.max(near, Math.min(a, b));
		far = Math.min(far, Math.max(a, b));
		if (near >= far) return { figure: null, pen };
	}
	if (near === 0 && far === 1) return null;
	const dashOffset = pen.dashOffset + near * length;
	if (!Number.isFinite(dashOffset)) return null;
	return {
		figure: { ...figure, pts: [x + near * dx, y + near * dy, x + far * dx, y + far * dy] },
		pen: { ...pen, dashOffset },
	};
}
