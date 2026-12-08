import { expect, it, vi } from 'vitest';
import { strokePlusGeometry } from './emf-plus-stroke';
import type { CanvasContext, EmfPlusPen, EmfPlusReplayCtx } from './emf-types';
import { SoftwareRasterCanvas } from './software-raster';

const settings = vi.hoisted(() => ({
	limit: undefined as number | undefined,
	failure: undefined as Error | undefined,
	guards: 0,
	exhausted: 0,
}));

vi.mock('./dash-work', async (importOriginal) => {
	const actual = await importOriginal<typeof import('./dash-work')>();
	return {
		...actual,
		dashWorkGuard: () => {
			settings.guards++;
			const charge = actual.dashWorkGuard(settings.limit);
			return () => {
				if (settings.failure) throw settings.failure;
				try {
					charge();
				} catch (error) {
					settings.exhausted++;
					throw error;
				}
			};
		},
	};
});
const pen: EmfPlusPen = { kind: 'plus-pen', color: '#000000', width: 2, dashStyle: 2, dashOffset: 0.5 };
const size = { w: 24, h: 20 };

function rasterStroke() {
	const canvas = new SoftwareRasterCanvas(size.w, size.h);
	const ctx = canvas.ctx as unknown as CanvasContext;
	const replay = {
		ctx, worldTransform: [1, 0, 0, 1, 0, 0], pageUnit: 2, pageScale: 1,
		dpiScale: 1, objectTable: new Map(), antiAlias: true,
	} as unknown as EmfPlusReplayCtx;
	strokePlusGeometry(replay, pen, (p) => {
		p.moveTo(-18, 8);
		p.lineTo(38, 8);
	}, null);
	return canvas.ctx.getImageData(0, 0, size.w, size.h).data;
}

it('retries a clipped dotted line after the EMF+ raster stroke hits its dash-work cap', () => {
	const expected = rasterStroke();
	expect(settings.guards).toBe(1);
	expect(expected.some((value) => value !== 0)).toBe(true);
	settings.limit = 18;
	settings.guards = 0;
	try {
		expect(rasterStroke()).toEqual(expected);
		expect(settings.guards).toBe(2);
		expect(settings.exhausted).toBe(1);
	} finally {
		settings.limit = undefined;
		settings.guards = 0;
		settings.exhausted = 0;
	}
});

it('does not retry after unrelated range errors or cancellation', () => {
	try {
		for (const error of [new RangeError('unrelated range error'), new DOMException('test cancelled', 'AbortError')]) {
			settings.guards = 0;
			settings.failure = error;
			expect(rasterStroke).toThrow(error);
			expect(settings.guards).toBe(1);
		}
	} finally {
		settings.failure = undefined;
		settings.guards = 0;
	}
});
