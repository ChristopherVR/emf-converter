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

	it('many pixels are compressed without a copy of them all', async () => {
		const blob = vi.spyOn(globalThis, 'Blob');
		try {
			const raw = new Uint8Array((1 << 26) + 70_001);
			raw.forEach((_, i) => i % 9973 === 0 && (raw[i] = i >> 7));
			expect(Buffer.compare(inflateSync(await zlibDeflate(raw)), raw)).toBe(0);
			expect(blob).not.toHaveBeenCalled();
		} finally {
			blob.mockRestore();
		}
	}, 20_000);
});
