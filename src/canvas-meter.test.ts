/**
 * Small files with a clip that keep the canvas busy for many seconds in one
 * call: the work is estimated, and the conversion stops before it is begun.
 */
import { beforeAll, describe, expect, it } from 'vitest';

import type { Budget } from './abort-budget';
import { expectRead, meterCanvas } from './canvas-meter';
import { ensureNodeCanvasModule } from './emf-canvas-helpers';
import { convertMetafile } from './emf-converter';
import type { CanvasContext } from './emf-types';
import { emf, float, plus, plusHeader, plusRecord, polygon16, record, rectangle, SIZE, tangle, VERSION, words, type Points } from './work-limits.fixture-helper';

let canvas: typeof import('@napi-rs/canvas');

beforeAll(async () => {
	await ensureNodeCanvasModule();
	canvas = await import('@napi-rs/canvas');
});

/** SelectClipPath with RGN_AND (1) or RGN_XOR (3). */
const clipPath = (points: Points, mode: number): Buffer[] => [record(59), polygon16(points), record(60), record(67, mode)];
const invert = record(76, 0, 0, SIZE, SIZE, 0, 0, SIZE, SIZE, 0x550009, 0, 0, float(1), 0, 0, float(1), 0, 0, 0, 0, 0, 0, 0, 0);
const plusTangle = (points: Points): number[] =>
	plusRecord(0x4008, 0x303, [VERSION, points.length, 0, ...points.flat().map(float), ...words(Buffer.alloc(Math.ceil(points.length / 4) * 4, 1).fill(0, 0, 1))]);
const fillAll = plusRecord(0x400a, 0x8000, [0xff336699, 1, 0, 0, float(SIZE), float(SIZE)]);

const FILES: Record<string, () => ArrayBuffer> = {
	'40,000 inversions of the picture under a clip': () => emf(record(30, 10, 10, 1400, 1400), ...Array.from({ length: 40_000 }, () => invert)),
	'a clip of tens of thousands of rectangles, combined with a triangle': () =>
		emf(...clipPath(tangle(70, SIZE), 1), ...clipPath(tangle(70, SIZE).reverse().slice(9), 3), record(26, 3, 5), ...clipPath([[10, 10], [1400, 30], [700, 1490]], 1), rectangle(0, 0, SIZE, SIZE)),
	'a hundred clip paths with a fill under each': () =>
		emf(plus(plusHeader, plusTangle(tangle(2000, SIZE)), ...Array.from({ length: 100 }, () => [plusRecord(0x4033, 0x303, []), fillAll]).flat())),
};

describe('a file whose clip the canvas is busy with', () => {
	describe.each(Object.keys(FILES))('%s', (name) => {
		it.each(['png', 'svg'] as const)('is drawn or stopped in time (%s)', async (format) => {
			const file = FILES[name]();
			const start = performance.now();
			const error = await convertMetafile(file, { format, timeoutMs: 3000 }).then(
				() => null,
				(e: Error) => e.name,
			);
			expect(error === null || error === 'TimeoutError', String(error)).toBe(true);
			expect(performance.now() - start).toBeLessThan(9000);
		}, 90_000);
	});
});

describe('the estimate', () => {
	/** Milliseconds that the calls `draw` makes are taken for. */
	const estimate = (draw: (ctx: CanvasContext) => void, shown = true): number => {
		const ctx = canvas.createCanvas(SIZE, SIZE).getContext('2d') as CanvasContext;
		let most = 0;
		const budget = { fits: () => false, expect: (_since: number, ms: number) => (most = Math.max(most, ms)) };
		meterCanvas(ctx, budget as unknown as Budget, shown);
		draw(ctx);
		return most;
	};
	const blend = (ctx: CanvasContext, x = 0, y = 0, w = SIZE, h = SIZE): void => {
		ctx.globalCompositeOperation = 'difference';
		ctx.fillStyle = '#ffffff';
		for (let i = 0; i < 100; i++) {
			ctx.fillRect(x, y, w, h);
		}
	};
	const clip = (ctx: CanvasContext, ...points: Points): void => {
		ctx.beginPath();
		points.forEach(([x, y]) => ctx.lineTo(x, y));
		ctx.clip();
	};

	it('is for the part of a drawing that shows', () => {
		const whole = estimate((ctx) => blend(ctx));
		expect(whole).toBeGreaterThan(2);
		expect(estimate((ctx) => blend(ctx, -1e7, -1e7, 2e7, 2e7))).toBeLessThan(whole * 4);
		expect(estimate((ctx) => blend(ctx, 0, 0, 30, 30))).toBeLessThan(whole / 100);
		const clipped = estimate((ctx) => {
			clip(ctx, [100, 100], [130, 100], [130, 130], [100, 130]);
			blend(ctx);
		});
		expect(clipped).toBeLessThan(whole / 100);
	});

	it('is nothing for transparent fills, and small for opaque ones whatever their notation', () => {
		const fill = (style: string) => estimate((ctx) => {
			ctx.fillStyle = style;
			for (let i = 0; i < 1000; i++) {
				ctx.fillRect(0, 0, SIZE, SIZE);
			}
		});
		const blended = fill('rgba(10,20,30,0.500)');
		expect(blended).toBeGreaterThan(20);
		expect(fill('rgba(10,20,30,0.000)')).toBe(0);
		expect(fill('rgba(10,20,30,1.000)')).toBeLessThan(blended / 3);
	});

	it('does not take a drawing for less because one of its corners is far away', () => {
		const fill = (...far: Points) => estimate((ctx) => {
			ctx.beginPath();
			[...tangle(3000, SIZE), ...far].forEach(([x, y]) => ctx.lineTo(x, y));
			ctx.fill('evenodd');
		});
		expect(fill([1e8, 1e8])).toBeGreaterThan(fill() / 2);
	});

	it('leaves out a clip that nothing is drawn under, and starts again after a read', () => {
		const costly = tangle(3000, SIZE);
		const unused = (ctx: CanvasContext): void => {
			ctx.save();
			clip(ctx, ...costly);
			ctx.restore();
			ctx.fillRect(0, 0, 1, 1);
		};
		const used = (ctx: CanvasContext): void => {
			ctx.save();
			clip(ctx, ...costly);
			ctx.fillRect(0, 0, 1, 1);
			ctx.restore();
		};
		expect(estimate(unused)).toBeLessThan(estimate(used) / 100);
		let before = 0;
		const after = estimate((ctx) => {
			blend(ctx);
			ctx.getImageData(0, 0, 1, 1);
			before = 1;
		});
		expect(before).toBe(1);
		expect(after).toBeLessThan(estimate((ctx) => {
			blend(ctx);
			ctx.getImageData(0, 0, 1, 1);
			blend(ctx);
			blend(ctx);
			blend(ctx);
			blend(ctx);
		}));
	});

	it('is small for a clip that an ordinary drawing has, and large for one that takes seconds', () => {
		const rows = (n: number) => (ctx: CanvasContext): void => {
			ctx.beginPath();
			for (let i = 0; i < n; i++) {
				ctx.rect(i % 90, (i * SIZE) / n, 700, SIZE / n / 2);
			}
			ctx.clip();
			clip(ctx, [10, 10], [1400, 30], [700, 1490]);
		};
		expect(estimate(rows(300))).toBeLessThan(100);
		expect(estimate(rows(20_000))).toBeGreaterThan(estimate(rows(300)) * 500);
	});

	it('of a copy that may never be read counts only when it is', () => {
		expect(estimate((ctx) => blend(ctx), false)).toBe(0);
		expect(estimate((ctx) => {
			expectRead(ctx);
			blend(ctx);
		}, false)).toBeGreaterThan(2);
	});
});
