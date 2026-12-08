import { describe, expect, it } from 'vitest';
import { rasterizePlusFill, toPlusFix, type DeviceFigure } from './emf-plus-raster';
import { widenFigures, type DevicePen } from './emf-plus-widen';
import { clipStraightDash } from './emf-plus-viewport-dash';

const size = { w: 24, h: 20 };
const pen: DevicePen = {
	half: 1.5,
	join: 0,
	miterLimit: 10,
	startCap: 0,
	endCap: 0,
	dashCap: 0,
	dash: [2, 3],
	dashOffset: 1,
	compound: null,
	inset: false,
};
const line = (pts: number[]): DeviceFigure => ({ pts, closed: false, curved: false });
function pixels(figure: DeviceFigure, style: DevicePen) {
	const rings = widenFigures([figure], style).map((p) =>
		p.flatMap(({ x, y }) => [toPlusFix(x), toPlusFix(y)]),
	);
	return rasterizePlusFill(rings, false, true, false, { x: 0, y: 0, ...size });
}

describe('clipping straight dashed PNG strokes', () => {
	it.each([
		{ coordinates: [-18, 8, 38, 8], dashCap: 0 },
		{ coordinates: [38, 8, -18, 8], dashCap: 0 },
		{ coordinates: [7, -14, 7, 31], dashCap: 0 },
		{ coordinates: [-11, -11, 28, 28], dashCap: 0 },
		{ coordinates: [-18, 8, 38, 8], dashCap: 2 },
	])('preserves the dash phase at the edge: $coordinates (cap $dashCap)', ({ coordinates, dashCap }) => {
		const authored = line(coordinates);
		const style = { ...pen, dashCap };
		const clipped = clipStraightDash(authored, style, size)!;
		expect(clipped.figure).not.toBeNull();
		const original = pixels(authored, style);
		expect(original.some((a) => a > 0)).toBe(true);
		expect(pixels(clipped.figure!, clipped.pen)).toEqual(original);
	});

	it('omits a line entirely beyond the raster surface', () => {
		expect(clipStraightDash(line([-4, -9, 32, -9]), pen, size)?.figure).toBeNull();
	});

	it('does not substitute a straight-line result for closed or curved geometry', () => {
		const pts = [-18, 8, 38, 8];
		expect(clipStraightDash({ ...line(pts), closed: true }, pen, size)).toBeNull();
		expect(clipStraightDash({ ...line(pts), curved: true }, pen, size)).toBeNull();
	});
});
