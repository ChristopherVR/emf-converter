/** Buffers as large as the canvas (256 MB for 8192 by 8192 pixels) are let go as soon as they have been used. */
import { inflateSync } from 'node:zlib';
import { beforeAll, describe, expect, it, vi } from 'vitest';

import { countPixels, runSliced } from './abort-budget';
import { createImageDataCompat, createTempCanvas, ensureNodeCanvasModule } from './emf-canvas-helpers';
import { acquireScratch, compositeOverlay } from './emf-rop2-exact';
import { zlibDeflate } from './png-encoder';

beforeAll(async () => {
	await ensureNodeCanvasModule();
});

describe('memory of a large canvas', () => {
	it.each([
		[1200, 1000, 1],
		[200, 100, 256],
	])('a scratch canvas for %i x %i pixels is kept only when it is small', (w, h, side) => {
		const { ctx } = createTempCanvas(w, h)!;
		const scratch = acquireScratch(w, h)!;
		const pixels = new Uint8ClampedArray(w * h * 4);
		pixels.set([10, 20, 30, 255], (w * h - 1) * 4);
		compositeOverlay(ctx, { x: 0, y: 0, w, h }, scratch, createImageDataCompat(pixels, w, h));
		expect((scratch.canvas as HTMLCanvasElement).width).toBe(side);
		expect([...ctx.getImageData(w - 1, h - 1, 1, 1).data]).toEqual([10, 20, 30, 255]);
	});

	it('the event loop turns before the result of a replay with large buffers is used', async () => {
		let turned = false;
		setTimeout(() => (turned = true), 0);
		const replay = function* (): Generator<void, string> {
			countPixels(65 * 1024 * 1024);
			return 'done';
		};
		expect(await runSliced(null, replay())).toBe('done');
		expect(turned).toBe(true);
	});

	it('pixels are compressed without a copy of them all', async () => {
		const blob = vi.spyOn(globalThis, 'Blob');
		try {
			for (const size of [0, 1, 65_536, 200_001]) {
				const raw = Uint8Array.from({ length: size }, (_, i) => (i * i) >> 7);
				expect(new Uint8Array(inflateSync(await zlibDeflate(raw)))).toEqual(raw);
			}
			expect(blob).not.toHaveBeenCalled();
		} finally {
			blob.mockRestore();
		}
	});
});
