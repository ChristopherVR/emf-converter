/**
 * What the work limits must not change: the picture. Each case is a drawing
 * whose output differed from the release before the limits, or that a limit
 * for one record made fail as a whole.
 */
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

import { decodeDeferredImageBytes, ensureNodeCanvasModule } from './emf-canvas-helpers';
import { convertMetafile, type ConvertOptions } from './emf-converter';
import { axisSamples, BLACKONWHITE, stretchGdi } from './emf-gdi-stretch';
import { regionPixelMask } from './emf-plus-region-mask';
import type { EmfPlusRegionNode } from './emf-types';
import { readFiniteFloats, readFloat, readFloatRect } from './read-float';
import { emf, float, hatchBrush, pen, plus, plusHeader, plusRecord, png, polygon16, record, rectangle, SIZE, tangle, VERSION, type Points } from './work-limits.fixture-helper';

let canvas: typeof import('@napi-rs/canvas');

beforeAll(async () => {
	await ensureNodeCanvasModule();
	canvas = await import('@napi-rs/canvas');
});

afterEach(() => {
	vi.restoreAllMocks();
});

const convert = async (file: ArrayBuffer, options: ConvertOptions): Promise<Buffer> => Buffer.from((await convertMetafile(file, options))!.data);

async function pixels(file: ArrayBuffer): Promise<Uint8ClampedArray> {
	const image = await canvas.loadImage(await convert(file, { format: 'png' }));
	const ctx = canvas.createCanvas(image.width, image.height).getContext('2d');
	ctx.drawImage(image, 0, 0);
	return ctx.getImageData(0, 0, image.width, image.height).data;
}

const clipPath = (points: Points): Buffer[] => [record(59), polygon16(points), record(60), record(67, 1)];
const offsetClip = (x: number, y: number): Buffer => record(26, x, y);
const polyline = (points: Points): Buffer => record(4, 0, 0, SIZE, SIZE, points.length, ...points.flat());
const clipRect = (l: number, t: number, r: number, b: number): Buffer => record(30, l, t, r, b);
/** SelectClipPath with RGN_DIFF. */
const cutOut = (points: Points): Buffer[] => [record(59), polygon16(points), record(60), record(67, 4)];
/** A 24-bit picture of `w` by `h` pixels, stretched by StretchDIBits. */
function stretchDib(w: number, h: number, bgr: Buffer, x: number, y: number, dw: number, dh: number): Buffer {
	const info = [40, w, h, 1 | (24 << 16), 0, 0, 0, 0, 0, 0];
	const head = record(81, 0, 0, SIZE, SIZE, x, y, 0, 0, w, h, 80, 40, 120, bgr.length, 0, 0xcc0020, dw, dh, ...info);
	head.writeUInt32LE(head.length + bgr.length, 4);
	return Buffer.concat([head, bgr]);
}
/** Rectangles of changing colours with small pictures between them. */
const pictures = (n: number): Buffer[] => Array.from({ length: n }, (_, i) => [
	record(39, 1, 0, (i * 0x123457) & 0xffffff, 0), record(37, 1), rectangle(i * 7, i * 5, SIZE - i * 3, SIZE - i * 11), record(40, 1),
	stretchDib(8, 8, Buffer.alloc(192, i * 37), (i * 9) % SIZE, (i * 53) % SIZE, 225, 175),
]).flat();
const nullPen = record(37, 0x80000008);

describe('a time limit', () => {
	it('does not change a pixel under two crossing clip paths', async () => {
		const file = emf(
			...clipPath([[150, 150], [1350, 495], [600, 1425]]),
			offsetClip(3, 5),
			...clipPath([[1350, 75], [75, 600], [1200, 1350]]),
			offsetClip(2, 7),
			...Array.from({ length: 40 }, (_, i) => [record(39, 1, 0, (i * 0x123457) & 0xffffff, 0), record(37, 1), rectangle(i * 7, i * 5, SIZE - i * 3, SIZE - i * 11), record(40, 1)]).flat(),
		);
		// At this scale the moved clips have fractional edges, which a canvas blends anew each time it is read back.
		const options = { format: 'png', maxWidth: 640, maxHeight: 640 } as const;
		const plain = await convert(file, options);
		expect((await convert(file, { ...options, timeoutMs: 60_000 })).equals(plain)).toBe(true);
		expect((await convert(file, { ...options, signal: new AbortController().signal })).equals(plain)).toBe(true);
	}, 30_000);

	it.each([
		['one rectangle with fractional edges', { maxWidth: 440, maxHeight: 440 }, [clipRect(200, 250, 950, 1050)], 120],
		['two nested clips of many whole pixels', {}, [...cutOut([[340, 390], [1200, 230], [530, 1370]]), offsetClip(-23, 58), ...cutOut([[1310, 200], [160, 480], [1100, 1330]])], 20],
	])('does not change a pixel under %s', async (_, size, clips, n) => {
		const file = emf(...clips, ...pictures(n));
		const options = { format: 'png', ...size } as const;
		const plain = await convert(file, options);
		expect((await convert(file, { ...options, timeoutMs: 60_000 })).equals(plain)).toBe(true);
	}, 30_000);

	// A read moves the places where the canvas splits its recording, and with them what is drawn under a later clip.
	it.each<[string, Buffer[], boolean]>([
		['no clip', [], true],
		['a clip at the end', [clipRect(100, 100, 900, 900)], false],
		['an EMF+ clip at the end', [plus(plusHeader, plusRecord(0x4032, 0, [100, 100, 900, 900].map(float)))], false],
	])('reads its canvas back only when nothing is clipped anywhere: %s', async (_, last, reads) => {
		const context = Object.getPrototypeOf(canvas.createCanvas(1, 1).getContext('2d')) as CanvasRenderingContext2D;
		const read = vi.spyOn(context, 'getImageData');
		await convert(emf(...pictures(40), ...last), { format: 'png', timeoutMs: 60_000 });
		expect(read.mock.calls.some((call) => call.join() === '0,0,1,1')).toBe(reads);
	}, 30_000);

	it('does not make SVG output read its pixels back', async () => {
		const context = Object.getPrototypeOf(canvas.createCanvas(1, 1).getContext('2d')) as CanvasRenderingContext2D;
		const read = vi.spyOn(context, 'getImageData');
		const file = emf(...hatchBrush, ...Array.from({ length: 200 }, (_, i) => rectangle(i, i, SIZE - i, SIZE - i)));
		const plain = await convert(file, { format: 'svg', idPrefix: 'x' });
		expect(read).not.toHaveBeenCalled();
		expect((await convert(file, { format: 'svg', idPrefix: 'x', timeoutMs: 60_000 })).equals(plain)).toBe(true);
		expect(read).not.toHaveBeenCalled();
	}, 30_000);
});

describe('a HALFTONE stretch', () => {
	it('of more than 64 megapixels shows the part of the picture that is on the canvas', async () => {
		const [side, to, at] = [600, 8200, -3000];
		const bgr = Buffer.alloc(side * side * 3);
		for (let y = 0; y < side; y++) {
			for (let x = 0; x < side; x++) {
				// Bottom row first; red runs from left to right and green from top to bottom.
				bgr[(y * side + x) * 3 + 1] = Math.floor(((side - 1 - y) * 255) / side);
				bgr[(y * side + x) * 3 + 2] = Math.floor((x * 255) / side);
			}
		}
		const px = await pixels(emf(record(21, 4), stretchDib(side, side, bgr, at, at, to, to)));
		let off = 0;
		for (let y = 0; y < SIZE; y += 50) {
			for (let x = 0; x < SIZE; x += 50) {
				const i = (y * SIZE + x) * 4;
				off = Math.max(off, Math.abs(px[i] - ((x - at) * 255) / to), Math.abs(px[i + 1] - ((y - at) * 255) / to));
			}
		}
		expect(off).toBeLessThan(4);
	}, 60_000);

	it('above 100 megapixels gives way to the nearest pixel, with a warning', async () => {
		const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
		const file = (mode: number): ArrayBuffer => {
			const stretch = stretchDib(4, 4, Buffer.from(Array.from({ length: 48 }, (_, i) => i * 5)), -3000, -3000, 11000, 11000);
			return emf(record(21, mode), stretch, stretch);
		};
		const smooth = await convert(file(4), { format: 'png' });
		expect(warn.mock.calls.filter(([text]) => String(text).includes('nearest pixels'))).toHaveLength(1);
		expect(smooth.equals(await convert(file(3), { format: 'png' }))).toBe(true);
	}, 30_000);
});

describe('a shape of very many spans', () => {
	it('keeps every dash above the gaps of an opaque dashed line', async () => {
		const zigzag = Array.from({ length: 400 }, (_, i): [number, number] => [Math.floor(i * 3.75), i & 1 ? 20 : SIZE - 20]);
		const [opaque, dashes] = [2, 1].map((mode) => emf(record(18, mode), record(25, 0xffffff), ...pen(1), polyline(zigzag)));
		const [all, on] = [await pixels(opaque), await pixels(dashes)];
		let dashed = 0;
		let covered = 0;
		for (let i = 0; i < on.length; i += 4) {
			if (on[i + 3] === 255) {
				dashed++;
				covered += all[i] === on[i] ? 0 : 1;
			}
		}
		expect(dashed).toBeGreaterThan(100_000);
		expect(covered).toBe(0);
	});

	it('stays one path while its rows merge to few rectangles', async () => {
		const teeth = Array.from({ length: 150 }, (_, i): Points => [[i * 10, 0], [i * 10, SIZE], [i * 10 + 5, SIZE], [i * 10 + 5, 0]]).flat();
		const svg = (await convert(emf(...hatchBrush, nullPen, polygon16(teeth)), { format: 'svg', gdiAntialias: false })).toString();
		expect(svg.match(/<path[^>]*fill="url/g)).toHaveLength(1);
	});
});

describe('one record that asks for too much', () => {
	it.each([
		['a filled path of huge curves', () => [record(59), record(2, 0, 0, 9, 9, 6001, ...tangle(6000, 1e8).concat([[1, 1]]).flat()), record(60), record(62, 0, 0, SIZE, SIZE)]],
		['an arc of 1e30 degrees', () => [record(41, 750, 750, 1e8, float(0), float(1e30))]],
	])('leaves the rest of the drawing: %s', async (_, records) => {
		const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
		const file = emf(...records(), ...hatchBrush, rectangle(100, 200, 300, 400));
		const alone = await pixels(emf(...hatchBrush, rectangle(100, 200, 300, 400)));
		const drawn = await pixels(file);
		const at = (250 * SIZE + 101) * 4;
		expect([...drawn.subarray(at, at + 800)]).toEqual([...alone.subarray(at, at + 800)]);
		expect((await convert(file, { format: 'svg' })).toString()).toContain('fill="url');
		expect(warn).toHaveBeenCalled();
	});
});

describe('large pictures', () => {
	/** The PNG header is enough: the size is looked at before the pixels. */
	const header = (width: number, height: number) => {
		const file = png(8, 8);
		file.writeUInt32BE(width, 16);
		file.writeUInt32BE(height, 20);
		return new Uint8Array(file).buffer;
	};

	it('are decoded up to 256 megapixels, and leaving one out is said', async () => {
		const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
		// An A0 page at 300 dpi.
		await decodeDeferredImageBytes(header(9933, 14043)).catch(() => null);
		expect(warn.mock.calls.flat().join()).not.toContain('too large');
		expect(await decodeDeferredImageBytes(header(16384, 16385))).toBeNull();
		expect(warn).toHaveBeenCalledWith(expect.stringContaining('16384x16385 picture is too large'));
	});
});

describe('floats of a record', () => {
	const view = (...values: number[]) => new DataView(new Float32Array(values).buffer);

	it('are limited to what a device can have', () => {
		expect([NaN, Infinity, -Infinity, 3.4e38, 12.5].map((v) => readFloat(view(v), 0))).toEqual([0, 1e9, -1e9, 1e9, 12.5]);
		expect(readFiniteFloats(view(1, NaN), 0, 2)).toBeNull();
		expect(readFiniteFloats(view(1, 3e38), 0, 2)).toEqual([1, 1e9]);
	});

	it('keep the edges of a rectangle that is far too large', () => {
		expect(readFloatRect(view(5, 6, 7, 8), 0)).toEqual({ x: 5, y: 6, w: 7, h: 8 });
		expect(readFloatRect(view(-3e38, 0, 6e38, NaN), 0)).toEqual({ x: -1e9, y: 0, w: 2e9, h: 0 });
	});

	it.each(['svg', 'png'] as const)('do not stop a conversion (%s)', async (format) => {
		for (const v of [NaN, Infinity, -3.4e38, 1e30]) {
			const f = float(v);
			const file = emf(
				plus(
					plusHeader,
					plusRecord(0x402a, 0, [f, 0, 0, float(1), 0, f]),
					plusRecord(0x400a, 0x8000, [0xff336699, 1, f, float(10), f, float(500)]),
					plusRecord(0x4008, 0x200, [VERSION, 0, 0, 2, float(7), VERSION, 0, 0xff000000]),
					plusRecord(0x400f, 0, [float(10), f, float(900), f]),
				),
			);
			const start = performance.now();
			expect(await convertMetafile(file, { format, timeoutMs: 2000 })).not.toBeNull();
			expect(performance.now() - start).toBeLessThan(4000);
		}
	});
});

describe('a stretch to an extreme size', () => {
	const src = { width: 5, height: 4, data: Uint8ClampedArray.from({ length: 80 }, (_, i) => (i * 37) & 0xff) };

	it('gives the same pixels when only a part is computed', () => {
		for (const dw of [23, -23, 3, -3]) {
			const whole = stretchGdi(src, 0, 0, 5, 4, dw, 9, BLACKONWHITE);
			const part = stretchGdi(src, 0, 0, 5, 4, dw, 9, BLACKONWHITE, { x: 1, y: 2, w: 2, h: 5 });
			for (let y = 0; y < 5; y++) {
				const from = ((y + 2) * whole.width + 1) * 4;
				expect([...part.data.subarray(y * 8, y * 8 + 8)]).toEqual([...whole.data.subarray(from, from + 8)]);
			}
		}
	});

	it('takes one black pixel for all those outside the bitmap', () => {
		expect(axisSamples(-2, 1e9, 1, false, true, 5)).toEqual([[-1, 0, 1, 2, 3, 4]]);
		expect(axisSamples(3, 4, 2, true, true, 5)).toEqual([[-1], [4, 3]]);
	});
});

it('evaluates a region tree in either order alike', () => {
	const rect = (x: number, y: number, width: number, height: number): EmfPlusRegionNode => ({ type: 'rect', x, y, width, height });
	const combine = (combineMode: number, left: EmfPlusRegionNode, right: EmfPlusRegionNode): EmfPlusRegionNode => ({ type: 'combine', combineMode, left, right }) as EmfPlusRegionNode;
	const box = { x: 0, y: 0, w: 12, h: 10 };
	const mask = (node: EmfPlusRegionNode) => [...regionPixelMask(node, [1, 0, 0, 1, 0, 0], box, false)!];
	const [a, b, c] = [rect(1, 1, 7, 7), rect(4, 3, 7, 5), rect(2, 0, 4, 9)];
	const xor = mask(combine(3, b, c));
	const inside = mask(a);
	expect(mask(combine(4, a, combine(3, b, c)))).toEqual(inside.map((v, i) => v & (xor[i] ^ 1)));
	expect(mask(combine(5, combine(3, b, c), a))).toEqual(inside.map((v, i) => v & (xor[i] ^ 1)));
});

describe('a WMF region', () => {
	const words = (...values: number[]): Buffer => {
		const b = Buffer.alloc(values.length * 2);
		values.forEach((v, i) => b.writeUInt16LE(v & 0xffff, i * 2));
		return b;
	};
	const wmfRecord = (type: number, ...values: number[]): Buffer => words(3 + values.length, 0, type, ...values);
	/** Each scan is `[top, bottom, left, right]`. */
	const region = (scans: number[][]): Buffer =>
		wmfRecord(0x6ff, 0, 6, 0, 0, 22 + scans.length * 12, scans.length, 2, 0, 0, 32767, 32767, ...scans.flatMap(([t, b, l, r]) => [2, t, b, l, r, 2]));
	const wmf = (...records: Buffer[]): ArrayBuffer => {
		const placeable = words(0xcdd7, 0x9ac6, 0, 0, 0, 600, 600, 96, 0, 0, 0);
		placeable.writeUInt16LE([0, 2, 4, 6, 8, 10, 12, 14, 16, 18].reduce((sum, at) => sum ^ placeable.readUInt16LE(at), 0), 20);
		const body = Buffer.concat([...records, wmfRecord(0)]);
		const size = 9 + body.length / 2;
		return new Uint8Array(Buffer.concat([placeable, words(1, 9, 0x300, size & 0xffff, size >>> 16, 4, 3000, 0, 0), body])).buffer;
	};
	const brush = wmfRecord(0x2fc, 0, 0x99, 0x33, 0);
	const draw = (scans: number[][], ...record: Buffer[]) => convert(wmf(brush, wmfRecord(0x12d, 0), region(scans), ...record), { format: 'png', timeoutMs: 4000 });

	it.each([
		['painted', wmfRecord(0x12b, 1)],
		['inverted', wmfRecord(0x12a, 1)],
	])('far larger than the picture is %s as the part that shows', async (_, record) => {
		const many = Array.from({ length: 2000 }, (_v, i) => [-32000, 32000, 0, 1000 + i]);
		expect((await draw(many, record)).equals(await draw([[0, 600, 0, 600]], record))).toBe(true);
	});

	it('is framed once however often its rectangles overlap', async () => {
		const frame = wmfRecord(0x429, 1, 0, 5, 9);
		const one = await draw([[50, 500, 60, 560]], frame);
		expect((await draw(Array.from({ length: 2000 }, () => [50, 500, 60, 560]), frame)).equals(one)).toBe(true);
		expect(one.equals(await draw([[50, 500, 60, 560]]))).toBe(false);
	});
});

describe('a mesh of gradient rectangles', () => {
	/** GRADIENT_FILL_RECT_H (0) or _V (1); each rectangle is `[l, t, r, b]`. */
	const mesh = (mode: number, rects: number[][]): Buffer => {
		const vertices = rects.flatMap(([l, t, r, b], i) => [l, t, (0x2000 + i * 0x700) | (0x4000 << 16), 0x9000, r, b, 0xe000 | ((i * 0x500) << 16), 0x1000]);
		return record(118, 0, 0, SIZE, SIZE, rects.length * 2, rects.length, mode, ...vertices, ...rects.flatMap((_, i) => [i * 2, i * 2 + 1]));
	};

	it.each([
		[0, []],
		[1, []],
		[0, [record(30, 90, 80, 1400, 1300)]],
	])('that covers the picture many times looks as if painted one by one (mode %d, clip %j)', async (mode, clip) => {
		const rects = Array.from({ length: 24 }, (_, i) => [i * 3 - 20, i * 5 - 30, SIZE - i * 7, SIZE - i * 4]);
		const options = { format: 'png', maxWidth: 700, maxHeight: 700 } as const;
		const together = await convert(emf(...clip, mesh(mode, rects)), options);
		// Painted alone, a rectangle keeps the colours it has at its place in the mesh.
		const alone = rects.map((r, i) => mesh(mode, rects.map((o, k) => (k === i ? r : [0, 0, 0, 0]))));
		expect(together.equals(await convert(emf(...clip, ...alone), options))).toBe(true);
		expect(together.equals(await convert(emf(...clip), options))).toBe(false);
	});
});
