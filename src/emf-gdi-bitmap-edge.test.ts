import { describe, it, expect } from 'vitest';

import { ensureNodeCanvasModule } from './emf-canvas-helpers';
import { convertMetafileToDataUrl } from './index';

// EMR_STRETCHDIBITS whose source rect reaches over a 4 x 3 bitmap. Played by GDI, the part of the
// destination that has no source keeps what was there; each source pixel here covers 10 x 10.

const W = 4;
const H = 3;

function metafile(sx: number, sy: number, sw: number, sh: number): ArrayBuffer {
	const width = sw * 10;
	const height = sh * 10;
	const bits = Buffer.alloc(W * H * 4);
	for (let k = 0; k < W * H; k++) {
		bits[k * 4 + 2] = 0xff;
	}
	const file = Buffer.alloc(108 + 120 + bits.length + 20);
	const ints = (at: number, ...values: number[]): void =>
		values.forEach((v, k) => file.writeInt32LE(v, at + k * 4));
	const mm = (px: number): number => Math.round((px * 2540) / 96);
	ints(0, 1, 108, 0, 0, width - 1, height - 1, 0, 0, mm(width), mm(height));
	ints(40, 0x464d4520, 0x10000, file.length, 3, 1, 0, 0, 0, 1920, 1080, 508, 286);
	const r = 108;
	ints(r, 81, 120 + bits.length, 0, 0, width - 1, height - 1, 0, 0, sx, sy, sw, sh);
	ints(r + 48, 80, 40, 120, bits.length, 0, 0x00cc0020, width, height);
	ints(r + 80, 40, W, H, 1 | (32 << 16), 0, bits.length);
	bits.copy(file, r + 120);
	ints(r + 120 + bits.length, 14, 20, 0, 16, 20);
	return file.buffer.slice(file.byteOffset, file.byteOffset + file.byteLength) as ArrayBuffer;
}

/** The painted box as [left, top, right, bottom], and whether anything but red is in it. */
async function painted(buf: ArrayBuffer): Promise<{ box: number[] | null; onlyRed: boolean }> {
	const { createCanvas, loadImage } = await import('@napi-rs/canvas');
	const url = (await convertMetafileToDataUrl(buf, { dpiScale: 1 }))!;
	const img = await loadImage(Buffer.from(url.slice(url.indexOf(',') + 1), 'base64'));
	const g = createCanvas(img.width, img.height).getContext('2d');
	g.drawImage(img, 0, 0);
	const { data } = g.getImageData(0, 0, img.width, img.height);
	const box = [Infinity, Infinity, -1, -1];
	let onlyRed = true;
	for (let y = 0; y < img.height; y++) {
		for (let x = 0; x < img.width; x++) {
			const o = (y * img.width + x) * 4;
			if (data[o + 3] === 0) {
				continue;
			}
			box[0] = Math.min(box[0], x);
			box[1] = Math.min(box[1], y);
			box[2] = Math.max(box[2], x + 1);
			box[3] = Math.max(box[3], y + 1);
			onlyRed &&= data[o] === 255 && data[o + 1] === 0 && data[o + 2] === 0;
		}
	}
	return { box: box[2] < 0 ? null : box, onlyRed };
}

describe('a source rect that reaches over the bitmap', () => {
	it.each([
		['fits', [0, 0, 4, 3], [0, 0, 40, 30]],
		['is wider', [0, 0, 5, 3], [0, 0, 40, 30]],
		['starts left of it', [-1, 0, 5, 3], [10, 0, 50, 30]],
		// Counted from the lower left corner of the bitmap.
		['is higher', [0, 0, 4, 4], [0, 10, 40, 40]],
		['starts below it', [0, -1, 4, 4], [0, 0, 40, 30]],
		['lies beside it', [4, 0, 2, 3], null],
	] as const)('%s', async (_name, [sx, sy, sw, sh], box) => {
		await ensureNodeCanvasModule();
		await expect(painted(metafile(sx, sy, sw, sh))).resolves.toEqual({ box, onlyRed: true });
	});
});
