import { describe, expect, it } from 'vitest';
import { flattenUnderMatrix, withDeviceBoundary } from './emf-plus-path-gradient-boundary';
import type { EmfPlusPathGradientShape } from './emf-types';
import { SvgContext } from './svg-context';

/** A circle of radius 0.5 around (0.5, 0.5) as four curves, the way Office records a round gradient. */
const k = 0.2761;
const source = {
	points: [
		[1, 0.5], [1, 0.5 + k], [0.5 + k, 1], [0.5, 1], [0.5 - k, 1], [0, 0.5 + k], [0, 0.5],
		[0, 0.5 - k], [0.5 - k, 0], [0.5, 0], [0.5 + k, 0], [1, 0.5 - k], [1, 0.5],
	].map(([x, y]) => ({ x, y })),
	types: new Uint8Array([0, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 0x83]),
};

describe('drawings recorded in very small or very large units', () => {
	it('flattens a round gradient boundary at the size it is painted', () => {
		const flat = flattenUnderMatrix(source, (p) => p);
		const shape = {
			center: { x: 0.5, y: 0.5 },
			centerArgb: 0xffffffff,
			boundary: flat,
			source,
			boundaryArgb: flat.map(() => 0xff000000),
			transform: null,
			blend: null,
			preset: null,
			focus: null,
		} as EmfPlusPathGradientShape;
		const { boundary } = withDeviceBoundary(shape, [200, 0, 0, 200, 10, 20]);
		expect(boundary.length).toBeGreaterThan(24);
		for (const p of boundary) expect(Math.hypot(p.x - 0.5, p.y - 0.5)).toBeCloseTo(0.5, 2);
	});

	it('limits the points of a boundary that is enlarged a great deal', () => {
		const rounds = Array.from({ length: 16 });
		const many = {
			points: [source.points[0], ...rounds.flatMap(() => source.points.slice(1))],
			types: new Uint8Array([0, ...rounds.flatMap(() => Array<number>(12).fill(3))]),
		};
		const flat = flattenUnderMatrix(many, ({ x, y }) => ({ x: x * 8e6, y: y * 8e6 }));
		expect(flat.length).toBeGreaterThan(20_000);
		expect(flat.length).toBeLessThan(70_000);
		for (const p of flat) if (Math.abs(Math.hypot(p.x / 8e6 - 0.5, p.y / 8e6 - 0.5) - 0.5) > 0.001) throw new Error('off the circle');
	});

	it('keeps a tiny scale in an SVG matrix', async () => {
		const ctx = new SvgContext(100, 100);
		ctx.setTransform(0.0001234, 0, 0, 0.0001234, 5, 6);
		ctx.beginPath();
		ctx.rect(0, 0, 400_000, 400_000);
		ctx.lineWidth = 9000;
		ctx.stroke();
		expect(JSON.stringify(await ctx.toTree())).toContain('matrix(0.0001234 0 0 0.0001234 5 6)');
	});
});
