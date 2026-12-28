/** In a browser a conversion leaves out the clips that nothing is drawn under. */
import { createCanvas, ImageData } from '@napi-rs/canvas';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { convertMetafile } from './emf-converter';
import { emf, record, rectangle } from './work-limits.fixture-helper';

describe('a conversion in a browser', () => {
	afterEach(() => {
		vi.unstubAllGlobals();
	});

	it.each([undefined, 20_000])('applies only the clips that are drawn under (timeoutMs %s)', async (timeoutMs) => {
		let clips = 0;
		class Offscreen {
			constructor(width: number, height: number) {
				const canvas = createCanvas(width, height);
				const ctx = canvas.getContext('2d') as unknown as { clip: (rule?: string) => void };
				const clip = ctx.clip;
				ctx.clip = (rule) => {
					clips++;
					clip.call(ctx, rule);
				};
				return Object.assign(canvas, { convertToBlob: async () => new Blob([new Uint8Array(canvas.toBuffer('image/png'))]) }) as never;
			}
		}
		vi.stubGlobal('OffscreenCanvas', Offscreen);
		vi.stubGlobal('ImageData', ImageData);
		const idle = Array.from({ length: 200 }, (_, i) => [record(33), record(30, i % 90, 5, 1400, 1400), record(34, -1)]).flat();
		const file = emf(...idle, record(33), record(30, 9, 9, 900, 900), rectangle(0, 0, 1000, 1000), record(34, -1));
		expect(await convertMetafile(file, { format: 'png', ...(timeoutMs ? { timeoutMs } : {}) })).toBeTruthy();
		expect(clips).toBeGreaterThan(0);
		expect(clips).toBeLessThan(10);
	});
});
