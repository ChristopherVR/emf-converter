/** How the canvas meter finds out the speed of the computer, which must not use up a short time limit. */
import { beforeAll, describe, expect, it, vi } from 'vitest';

import type { Budget } from './abort-budget';
import { meterCanvas } from './canvas-meter';
import * as helpers from './emf-canvas-helpers';
import type { CanvasContext } from './emf-types';
import { SIZE } from './work-limits.fixture-helper';

vi.mock('./emf-canvas-helpers', async (original) => {
	const real = await original<typeof helpers>();
	return {
		...real,
		createTempCanvas: vi.fn((...size: Parameters<typeof real.createTempCanvas>) => {
			const made = real.createTempCanvas(...size);
			if (made) {
				(made.ctx as { getImageData: unknown }).getImageData = () => {
					for (const end = performance.now() + drawingMs; performance.now() < end; );
				};
			}
			return made;
		}),
	};
});

/** How long this computer takes for each small drawing, so that the test does not depend on the real one. */
let drawingMs = 0;

let canvas: typeof import('@napi-rs/canvas');
const sample = vi.mocked(helpers.createTempCanvas);

beforeAll(async () => {
	await helpers.ensureNodeCanvasModule();
	canvas = await import('@napi-rs/canvas');
});

/** Draws 60 inversions of the whole canvas, `left` milliseconds before the time is up, and gives whether that was stopped. */
function invert(left: number): boolean {
	const ctx = canvas.createCanvas(SIZE, SIZE).getContext('2d') as CanvasContext;
	let stopped = false;
	const fits = (_since: number, ms: number): boolean => ms <= left;
	meterCanvas(ctx, { fits, expect: (since: number, ms: number) => (stopped ||= !fits(since, ms)) } as unknown as Budget, true);
	ctx.globalCompositeOperation = 'difference';
	for (let i = 0; i < 60 && !stopped; i++) {
		ctx.fillRect(0, 0, SIZE, SIZE);
	}
	return stopped;
}

describe('the speed of the computer', () => {
	it('is measured on a small canvas, and only when there is time for it', () => {
		expect(invert(10_000)).toBe(false);
		expect(invert(20)).toBe(false);
		expect(sample).not.toHaveBeenCalled();
	});

	it('is measured again before a drawing is stopped, as the computer may have been busy', () => {
		drawingMs = 3;
		expect(invert(60)).toBe(true);
		expect(sample).toHaveBeenCalledTimes(2);
		const [width, height] = sample.mock.calls[0];
		expect(width * height).toBeLessThan(100_000);

		drawingMs = 0;
		expect(invert(60)).toBe(false);
		expect(sample).toHaveBeenCalledTimes(3);
	});

	it('is kept for the drawings after it', () => {
		expect(invert(60)).toBe(false);
		expect(sample).not.toHaveBeenCalled();
	});

	it('is not needed to stop what no computer could draw in time', () => {
		expect(invert(1)).toBe(true);
	});
});
