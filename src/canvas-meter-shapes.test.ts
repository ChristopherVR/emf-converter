/** Drawings that users have are never stopped by an estimate: it stays below the time that the canvas takes. */
import { beforeAll, describe, expect, it } from 'vitest';

import type { Budget } from './abort-budget';
import { meterCanvas } from './canvas-meter';
import { ensureNodeCanvasModule } from './emf-canvas-helpers';
import { convertMetafile } from './emf-converter';
import type { CanvasContext } from './emf-types';
import { emf, record, rectangle, rop2, SIZE, tangle, type Points } from './work-limits.fixture-helper';

let canvas: typeof import('@napi-rs/canvas');

beforeAll(async () => {
	await ensureNodeCanvasModule();
	canvas = await import('@napi-rs/canvas');
});

const many = <T>(n: number, f: (i: number) => T): T[] => Array.from({ length: n }, (_, i) => f(i));
const noise = (i: number): number => (Math.imul(i + 1, 0x9e3779b1) >>> 8) % 1000;
const box = (x: number, y: number, w: number, h: number): Points => [[x, y], [x + w, y], [x + w, y + h], [x, y + h]];
/** The area under a line of `n` points from `from` to `to`. */
const area = (n: number, from: number, to: number, swing = 400): Points => [
	...many(n, (i): [number, number] => [Math.round(from + ((to - from) * i) / n), Math.round(700 + ((noise(i) - 500) * swing) / 500)]),
	[to, 1400],
	[from, 1400],
];
const ring = (x: number, y: number, r: number, n: number): Points =>
	many(n, (i) => [x + (r + noise(i) / 100) * Math.cos((i * 2 * Math.PI) / n), y + (r + noise(i) / 100) * Math.sin((i * 2 * Math.PI) / n)]);

const SHAPES: Record<string, () => Points[]> = {
	'an area chart of 16,000 points': () => [area(16_000, 0, SIZE)],
	'an area chart of 1,000 points': () => [area(1000, 0, SIZE)],
	'a waveform of 40,000 points in 200 pixels': () => [area(40_000, 100, 300)],
	'a chart of 100,000 points, of which 2,000 are in sight': () => [area(100_000, -73_500, SIZE)],
	'the areas of a map': () => many(400, (i) => ring(40 + (i % 20) * 72, 40 + Math.floor(i / 20) * 72, 30, 120)),
	'contour lines around each other': () => many(200, (i) => ring(750, 750, 20 + i * 3, 90)),
	'the outlines of 3,000 parts': () => many(3000, (i) => box(noise(i) * 1.4, noise(i + 7) * 1.4, 9 + (i % 60), 9 + (i % 40))),
	'hatching of 700 lines': () => many(700, (i): Points => [[i * 2, 0], [i * 2 + 1, 0], [i * 2 - 300, SIZE], [i * 2 - 301, SIZE]]),
	'a grid of 60 by 60 slanted lines': () => many(120, (i): Points => (i % 2 ? [[i * 12, 0], [i * 12 + 1, 0], [i * 12 + 6, SIZE], [i * 12 + 5, SIZE]] : [[0, i * 12], [0, i * 12 + 1], [SIZE, i * 12 + 6], [SIZE, i * 12 + 5]])),
	'a tangle': () => [tangle(1000, SIZE)],
};

const trace = (ctx: CanvasContext, shapes: Points[]): void => {
	ctx.beginPath();
	for (const [first, ...rest] of shapes) {
		ctx.moveTo(...first);
		rest.forEach((p) => ctx.lineTo(...p));
		ctx.closePath();
	}
};
const USES: Record<string, (ctx: CanvasContext, shapes: Points[]) => void> = {
	'filled 5 times': (ctx, shapes) => {
		for (let i = 0; i < 5; i++) {
			trace(ctx, shapes);
			ctx.fill('evenodd');
		}
	},
	'as a clip, with 20 fills': (ctx, shapes) => {
		trace(ctx, shapes);
		ctx.clip('evenodd');
		ctx.globalAlpha = 0.5;
		for (let i = 0; i < 20; i++) {
			ctx.fillRect(0, 0, SIZE, SIZE);
		}
	},
	'as a clip, combined with a triangle': (ctx, shapes) => {
		trace(ctx, shapes);
		ctx.clip('evenodd');
		trace(ctx, [[[10, 10], [1400, 30], [700, 1490]]]);
		ctx.clip();
		ctx.fillRect(0, 0, SIZE, SIZE);
	},
};

describe('the estimate stays below the time that the canvas takes', () => {
	const run = (use: (typeof USES)[string], shapes: Points[], budget?: Budget): number => {
		const ctx = canvas.createCanvas(SIZE, SIZE).getContext('2d') as CanvasContext;
		if (budget) {
			meterCanvas(ctx, budget, true);
		}
		const start = performance.now();
		use(ctx, shapes);
		ctx.getImageData(0, 0, 1, 1);
		return performance.now() - start;
	};

	describe.each(Object.keys(SHAPES))('%s', (name) => {
		// Two clips together of a dense chart take the canvas minutes.
		const dense = /[0-9]0,000 points|16,000 points/.test(name);
		it.each(Object.keys(USES).filter((use) => !dense || !use.includes('combined')))('%s', (use) => {
			const shapes = SHAPES[name]();
			let estimate = 0;
			run(USES[use], shapes, { fits: () => false, expect: (_since: number, ms: number) => (estimate = Math.max(estimate, ms)) } as unknown as Budget);
			expect(estimate).toBeLessThan(run(USES[use], shapes));
		}, 30_000);
	});
});

describe('a dense chart is drawn within the limit', () => {
	const polygon = (points: Points): Buffer => record(3, 0, 0, SIZE, SIZE, points.length, ...points.flat().map(Math.round));
	const charts: Array<[string, Points]> = [
		['an area chart of 16,000 points', area(16_000, 0, SIZE)],
		['a waveform of 40,000 points', area(40_000, 100, 300)],
	];

	it.each(charts)('%s and an inverted rectangle, to SVG', async (_name, points) => {
		expect(await convertMetafile(emf(polygon(points), rop2(7), rectangle(50, 50, 90, 90)), { format: 'svg', timeoutMs: 4000 })).toBeTruthy();
	}, 30_000);

	it.each(charts)('%s under a clip, to PNG', async (_name, points) => {
		expect(await convertMetafile(emf(record(30, 5, 5, 1400, 1450), polygon(points)), { format: 'png', gdiAntialias: true, timeoutMs: 4000 })).toBeTruthy();
	}, 30_000);
});
