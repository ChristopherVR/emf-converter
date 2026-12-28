import { beforeAll, describe, expect, it, vi } from 'vitest';

import { ensureNodeCanvasModule } from './emf-canvas-helpers';
import { convertMetafile, convertMetafileToSvgTree } from './emf-converter';
import type { CanvasContext } from './emf-types';
import { lazyCanvas } from './lazy-canvas';
import { emf, record, rectangle, rop2, SIZE } from './work-limits.fixture-helper';

let canvas: typeof import('@napi-rs/canvas');

beforeAll(async () => {
	await ensureNodeCanvasModule();
	canvas = await import('@napi-rs/canvas');
});

const context = (size = 40) => canvas.createCanvas(size, size).getContext('2d') as CanvasContext;
const lazy = (real: CanvasContext) => lazyCanvas(real, () => context(1));
const pixels = (ctx: CanvasContext) => [...ctx.getImageData(0, 0, 40, 40).data];

/** Everything the raster copy of an SVG is asked for, with a gradient and a pattern that change after use. */
function draw(ctx: CanvasContext): void {
	const gradient = ctx.createLinearGradient(0, 0, 40, 0);
	gradient.addColorStop(0, '#ff0000');
	gradient.addColorStop(1, '#0000ff');
	ctx.fillStyle = gradient;
	ctx.fillRect(0, 0, 40, 10);
	gradient.addColorStop(0.5, '#00ff00');
	const tile = context(4);
	tile.fillStyle = '#123456';
	tile.fillRect(0, 0, 2, 2);
	const pattern = (ctx as CanvasRenderingContext2D).createPattern(tile.canvas as never, 'repeat')!;
	ctx.fillStyle = pattern;
	ctx.fillRect(0, 10, 40, 10);
	pattern.setTransform({ a: 2, b: 0, c: 0, d: 2, e: 1, f: 1 });
	ctx.save();
	ctx.beginPath();
	ctx.moveTo(3.5, 20);
	ctx.lineTo(39, 25);
	ctx.bezierCurveTo(30, 30, 20, 40, 3, 39);
	ctx.closePath();
	ctx.clip('evenodd');
	ctx.fillRect(0, 20, 40, 20);
	const dash = [3, 2];
	ctx.setLineDash(dash);
	dash[0] = 9;
	ctx.lineWidth = 3;
	ctx.strokeStyle = 'rgba(200, 10, 10, 0.5)';
	ctx.setTransform(1, 0.2, 0, 1, 0, 0);
	ctx.strokeRect(5, 18, 25, 10);
	ctx.restore();
	(ctx as CanvasRenderingContext2D).drawImage(tile.canvas as never, 30, 30);
	tile.fillStyle = '#ffffff';
	tile.fillRect(0, 0, 4, 4);
	ctx.globalCompositeOperation = 'difference';
	ctx.fillStyle = '#ffffff';
	ctx.fillRect(10, 5, 20, 30);
}

describe('a canvas that waits for the first read', () => {
	it('gives the pixels of one that is called at once', () => {
		const [direct, real] = [context(), context()];
		draw(direct);
		const late = lazy(real);
		draw(late);
		expect(pixels(late)).toEqual(pixels(direct));
		expect(new Set(pixels(direct)).size).toBeGreaterThan(20);
	});

	it('makes no call before that, and each one once', () => {
		const real = context();
		const fill = vi.spyOn(real, 'fillRect');
		const late = lazy(real);
		late.fillRect(0, 0, 5, 5);
		expect(fill).not.toHaveBeenCalled();
		pixels(late);
		pixels(late);
		expect(fill).toHaveBeenCalledOnce();
	});

	it('keeps a million calls in little memory, and makes them when there are more', () => {
		let made = 0;
		const real = context();
		real.lineTo = () => void made++;
		const ctx = lazy(real);
		const used = (): number => process.memoryUsage().heapUsed + process.memoryUsage().arrayBuffers;
		const before = used();
		for (let i = 0; i < 1_900_000; i++) {
			ctx.lineTo(i / 7, i / 3);
		}
		expect(made).toBe(0);
		expect(used() - before).toBeLessThan(80e6);
		for (let i = 0; i < 200_000; i++) {
			ctx.lineTo(i / 7, i / 3);
		}
		expect(made).toBeGreaterThan(1_900_000);
	}, 30_000);

	it('refuses a font where it is set', () => {
		const set = (ctx: CanvasContext) => () => {
			ctx.font = 'no font at all';
		};
		expect(set(context())).toThrow();
		expect(set(lazy(context()))).toThrow();
		expect(set(lazy(context()))).toThrow();
	});
});

describe('SVG output', () => {
	const ellipses = Array.from({ length: 20_000 }, (_, i) => record(42, 0, 0, SIZE, SIZE - (i % 9)));

	it('does not draw tens of thousands of shapes that nothing reads', async () => {
		const context = Object.getPrototypeOf(canvas.createCanvas(1, 1).getContext('2d')) as CanvasRenderingContext2D;
		const fill = vi.spyOn(context, 'fill');
		const result = await convertMetafile(emf(...ellipses), { format: 'svg' });
		expect(fill).not.toHaveBeenCalled();
		fill.mockRestore();
		expect(result!.data.length).toBeGreaterThan(1e6);
	}, 30_000);

	it('draws them for a raster operation that does', async () => {
		const some = ellipses.slice(0, 20);
		const tree = await convertMetafileToSvgTree(emf(...some, rop2(7), rectangle(100, 100, 300, 300)));
		expect(JSON.stringify(tree)).toContain('data:image/png');
	});
});
