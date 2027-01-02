import { describe, it, expect } from 'vitest';

import { ensureNodeCanvasModule } from './emf-canvas-helpers';
import { convertMetafileToDataUrl } from './index';

// EMR_STRETCHDIBITS whose source rect reaches over a red 4 x 3 bitmap. Played by GDI, the part of the
// destination that has no source keeps what was there, but only for SRCCOPY outside HALFTONE. All boxes
// here are those of StretchDIBits on Windows 11.

const W = 4;
const H = 3;
const SRCCOPY = 0x00cc0020;
const PATCOPY = 0x00f00021;
const NOTSRCCOPY = 0x00330008;
const SRCPAINT = 0x00ee0086;
const HALFTONE = 4;

interface Options {
	/** Size of the destination: ten times the source unless told. */
	size?: readonly [number, number];
	mode?: number;
	rop?: number;
	/** Whether the rows are stored from the top, the upper one blue. */
	topDown?: boolean;
}

function metafile([sx, sy, sw, sh]: readonly number[], { size, mode = 1, rop = SRCCOPY, topDown = false }: Options = {}): ArrayBuffer {
	const [width, height] = size ?? [sw * 10, sh * 10];
	const bits = Buffer.alloc(W * H * 4);
	for (let k = 0; k < W * H; k++) {
		bits[k * 4 + (topDown && k < W ? 0 : 2)] = 0xff;
	}
	const file = Buffer.alloc(108 + 12 + 120 + bits.length + 20);
	const ints = (at: number, ...values: number[]): void =>
		values.forEach((v, k) => file.writeInt32LE(v, at + k * 4));
	const mm = (px: number): number => Math.round((px * 2540) / 96);
	ints(0, 1, 108, 0, 0, width - 1, height - 1, 0, 0, mm(width), mm(height));
	ints(40, 0x464d4520, 0x10000, file.length, 4, 1, 0, 0, 0, 1920, 1080, 508, 286);
	ints(108, 21, 12, mode);
	const r = 120;
	ints(r, 81, 120 + bits.length, 0, 0, width - 1, height - 1, 0, 0, sx, sy, sw, sh);
	ints(r + 48, 80, 40, 120, bits.length, 0, rop, width, height);
	ints(r + 80, 40, W, topDown ? -H : H, 1 | (32 << 16), 0, bits.length);
	bits.copy(file, r + 120);
	ints(r + 120 + bits.length, 14, 20, 0, 16, 20);
	return file.buffer.slice(file.byteOffset, file.byteOffset + file.byteLength) as ArrayBuffer;
}

/** The painted box as [left, top, right, bottom], and the box of what is red in it. */
async function painted(buf: ArrayBuffer): Promise<{ box: number[] | null; red: number[] | null }> {
	const { createCanvas, loadImage } = await import('@napi-rs/canvas');
	const url = (await convertMetafileToDataUrl(buf, { dpiScale: 1 }))!;
	const img = await loadImage(Buffer.from(url.slice(url.indexOf(',') + 1), 'base64'));
	const g = createCanvas(img.width, img.height).getContext('2d');
	g.drawImage(img, 0, 0);
	const { data } = g.getImageData(0, 0, img.width, img.height);
	const box = [Infinity, Infinity, -1, -1];
	const red = [...box];
	const add = (to: number[], x: number, y: number): void => {
		to.splice(0, 4, Math.min(to[0], x), Math.min(to[1], y), Math.max(to[2], x + 1), Math.max(to[3], y + 1));
	};
	for (let y = 0; y < img.height; y++) {
		for (let x = 0; x < img.width; x++) {
			const o = (y * img.width + x) * 4;
			if (data[o + 3] === 0) {
				continue;
			}
			add(box, x, y);
			if (data[o] === 255 && data[o + 1] === 0 && data[o + 2] === 0) {
				add(red, x, y);
			}
		}
	}
	return { box: box[2] < 0 ? null : box, red: red[2] < 0 ? null : red };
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
	] as const)('%s', async (_name, source, box) => {
		await ensureNodeCanvasModule();
		await expect(painted(metafile(source))).resolves.toEqual({ box, red: box });
	});

	it('keeps to the destination at a scale that is not a whole number', async () => {
		await ensureNodeCanvasModule();
		const box = [2, 0, 5, 3];
		await expect(painted(metafile([-1, 0, 2, 3], { size: [5, 3] }))).resolves.toEqual({ box, red: box });
	});

	it('is black there in HALFTONE, and nothing is painted without any source', async () => {
		await ensureNodeCanvasModule();
		const { box, red } = await painted(metafile([0, 0, 8, 3], { mode: HALFTONE }));
		expect(box).toEqual([0, 0, 80, 30]);
		expect(red![2]).toBeLessThan(50);
		await expect(painted(metafile([4, 0, 2, 3], { mode: HALFTONE }))).resolves.toEqual({ box: null, red: null });
	});

	it.each([
		['PATCOPY', PATCOPY],
		['NOTSRCCOPY', NOTSRCCOPY],
	])('is painted whole by %s', async (_name, rop) => {
		await ensureNodeCanvasModule();
		for (const source of [[0, 0, 5, 3], [4, 0, 2, 3]]) {
			const { box } = await painted(metafile(source, { rop }));
			expect(box).toEqual([0, 0, source[2] * 10, 30]);
		}
	});

	// Of rows stored from the top GDI counts those of a plain copy from below when some do not exist, and of no other operation.
	it.each([
		['SRCCOPY', SRCCOPY, [0, 20, 40, 40]],
		['SRCPAINT', SRCPAINT, [0, 10, 40, 30]],
	] as const)('takes the rows of a top-down bitmap as GDI does for %s', async (_name, rop, red) => {
		await ensureNodeCanvasModule();
		expect((await painted(metafile([0, 0, 4, 4], { rop, topDown: true }))).red).toEqual(red);
	});
});
