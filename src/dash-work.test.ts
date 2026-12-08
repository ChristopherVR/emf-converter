import { describe, expect, it } from 'vitest';
import { advanceDashPhase, clipBoxFromRect, clipSegmentToBox, dashWorkGuard } from './dash-work';

describe('software dash work budget', () => {
	it('rejects further work after the allowance is spent', () => {
		const work = dashWorkGuard(2);
		work();
		work();
		expect(work).toThrow(RangeError);
		expect(work).toThrow(RangeError);
		expect(dashWorkGuard(2)).not.toThrow();
	});

	it('clips segments to a bounding box accurately', () => {
		const box = { minX: 0, minY: 0, maxX: 100, maxY: 50 };
		expect(clipSegmentToBox(10, 10, 20, 20, box)).toEqual([0, 1]);
		expect(clipSegmentToBox(-100, -10, -50, -10, box)).toBeNull();
		const diag = clipSegmentToBox(-1e9, -1e9, 1e9, 1e9, box);
		expect(diag).not.toBeNull();
		const [t0, t1] = diag!;
		expect(-1e9 + 2e9 * t0).toBeCloseTo(0, 4);
		expect(-1e9 + 2e9 * t1).toBeCloseTo(50, 4);
	});

	it('advances even and odd dash patterns in O(1) time', () => {
		// Even pattern [3, 2], period 5
		const even = advanceDashPhase([3, 2], 5, 0, 3, true, 5 * 1e9 + 4);
		expect(even.idx).toBe(1);
		expect(even.on).toBe(false);
		expect(even.remaining).toBeCloseTo(1, 9);

		// Odd pattern [1, 2, 3], total 6, full on/off period 12
		const odd = advanceDashPhase([1, 2, 3], 6, 0, 1, true, 12 * 1e9 + 7);
		expect(odd.idx).toBe(1);
		expect(odd.on).toBe(true);
		expect(odd.remaining).toBeCloseTo(2, 9);
	});

	it('maps a device rectangle into dash space with margin', () => {
		const box = clipBoxFromRect(400, 300, [0.5, 0, 0, 0.5, 0, 0], 10);
		expect(box).toEqual({ minX: -10, minY: -10, maxX: 210, maxY: 160 });
		expect(clipBoxFromRect(400, 300, null, 10)).toBeUndefined();
	});
});
