import { describe, expect, it } from 'vitest';
import type { Matrix, Polyline } from './canvas-path';
import { dashF32 } from './emf-plus-widen-f32';
import { widenFigures } from './emf-plus-widen';
import { GdiRasterPath } from './gdi-raster';
import { widenPath } from './gdi-raster-widen';
import { strokeCenterlines, strokeToRings, type StrokeParams } from './software-raster-stroke';

const identity: Matrix = [1, 0, 0, 1, 0, 0];
const line: Polyline = { pts: [0, 0, 12, 0], smooth: [false, false], closed: false };
const params: StrokeParams = {
	lineDash: [3, 2],
	lineDashOffset: 1,
	lineWidth: 2,
	lineCap: 'butt',
	lineJoin: 'miter',
	miterLimit: 10,
};

describe('software dash expansion', () => {
	it('keeps normal phase offsets across independent subpaths', () => {
		const second = { ...line, pts: [0, 4, 12, 4] };
		expect(strokeCenterlines([line, second], identity, params).map(({ pts }) => pts)).toEqual([
			[0, 0, 2, 0], [4, 0, 7, 0], [9, 0, 12, 0],
			[0, 4, 2, 4], [4, 4, 7, 4], [9, 4, 12, 4],
		]);
	});

	it('produces an outline for each ordinary dash', () => {
		const rings = strokeToRings([line], identity, params, 0.25);
		expect(rings).toHaveLength(3);
		expect(rings.every((ring) => ring.every(Number.isFinite))).toBe(true);
	});
});

describe('GDI and EMF+ software widening', () => {
	it('widens a short GDI path into several bounded rings', () => {
		const path = new GdiRasterPath();
		path.moveTo(0, 0);
		path.lineTo(12 * 16, 0);
		const rings = widenPath(path, {
			width: 32,
			cap: 'flat',
			join: 'miter',
			miterLimit: 10,
			dashes: [48, 32],
		});
		expect(rings).toHaveLength(3);
		expect(rings.every((ring) => ring.every(Number.isFinite))).toBe(true);
	});

	it('widens a short EMF+ path into several bounded rings', () => {
		const rings = widenFigures(
			[{ pts: line.pts, closed: false, curved: false }],
			{
				half: 1, join: 0, miterLimit: 10, startCap: 0, endCap: 0, dashCap: 0,
				dash: [3, 2], dashOffset: 1, compound: null, inset: false,
			},
		);
		expect(rings).toHaveLength(3);
		expect(rings.flat().every(({ x, y }) => Number.isFinite(x) && Number.isFinite(y))).toBe(true);
	});

	it('keeps ordinary single-precision dash runs', () => {
		const runs = dashF32([{ x: 0, y: 0 }, { x: 12, y: 0 }], false, [3, 2], 1);
		expect(runs.map((run) => run.map(({ x }) => Math.round(x)))).toEqual([[0, 2], [4, 7], [9, 12]]);
	});
});
