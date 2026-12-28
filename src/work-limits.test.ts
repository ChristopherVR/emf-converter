/**
 * Small metafiles that ask for a great deal of work: each must be drawn
 * quickly or stop near `timeoutMs`, and must not take the memory it claims.
 * Before the limits these files ran for 9 seconds to several minutes, or used
 * several gigabytes, whatever the timeout.
 */
import { beforeAll, describe, expect, it, vi } from 'vitest';

import { ensureNodeCanvasModule } from './emf-canvas-helpers';
import { convertMetafile, convertMetafileToSvgTree } from './emf-converter';
import { parseEmfPlusBrushObject } from './emf-plus-brush-parser';
import { createContinuationAccumulator, feedEmfPlusObjectRecord } from './emf-plus-continuation';
import { preDecodeEmfPlusImages } from './emf-plus-image-predecode';
import { predecodeLimits, preDecodeEmfPlusTextures } from './emf-plus-texture-predecode';
import type { EmfPlusPathGradientShape } from './emf-types';
import { SIZE, VERSION, drawImage, emf, float, hatchBrush, pen, plus, plusHeader, plusImage, plusRecord, plusTexture, png, polygon16, record, rectangle, rop2, tangle, words } from './work-limits.fixture-helper';

beforeAll(async () => {
	await ensureNodeCanvasModule();
});

const gradientTriangle = (size: number): Buffer =>
	record(118, 0, 0, SIZE, SIZE, 3, 1, 2, 0, 0, 0xff00, 0xff000000, size, 0, 0xff00, 0, 0, size, 0, 0xff00, 0, 1, 2);
const gradientFan = (count: number): Buffer => {
	const corners = Array.from({ length: count }, (_, i) => [[0, 0], [SIZE, i % SIZE], [i % SIZE, SIZE]]).flat();
	return record(118, 0, 0, SIZE, SIZE, corners.length, count, 2, ...corners.flatMap(([x, y]) => [x, y, 0xff00, 0xff000000]), ...corners.map((_, i) => i));
};
/** A full-canvas path gradient of `n` boundary colours. */
const pathGradient = (n: number, size: number): number[] => {
	const at = (i: number) => (i / n) * 2 * Math.PI;
	const points = Array.from({ length: n }, (_, i) => [float(750 + size * Math.cos(at(i))), float(750 + size * Math.sin(at(i)))]).flat();
	const colors = Array.from({ length: n }, (_, i) => 0xff000000 | (i * 99991));
	return plusRecord(0x4008, 0x100, [VERSION, 3, 0, 0, 0xffffffff, float(750), float(750), n, ...colors, n, ...points]);
};
/** A path gradient whose boundary is `n` curves of about `size` units. */
const curvedGradient = (n: number, size: number): number[] => {
	const points = Array.from({ length: n * 3 + 1 }, (_, i) => [float(size * Math.cos(i * 2.399)), float(size * Math.sin(i * 2.399))]).flat();
	const types = Buffer.alloc(Math.ceil((n * 3 + 1) / 4) * 4, 3);
	types[0] = 0;
	const path = [VERSION, n * 3 + 1, 0, ...points, ...words(types)];
	return plusRecord(0x4008, 0x100, [VERSION, 3, 1, 4, 0xffffffff, 0, 0, 1, 0xff112233, path.length * 4, ...path]);
};
/** One text of `count` letters in Arial with a width of its own, with space between them. */
const spacedText = (count: number): Buffer[] => {
	const font = record(82, 1, -40, 7, 0, 0, 400, ...Array<number>(75).fill(0));
	font.write('Arial', 40, 'utf16le');
	const text = Buffer.alloc(76 + count * 6);
	record(84, 0, 0, SIZE, SIZE, 1, float(1), float(1), 10, 200, count, 76, 0, 0, 0, 0, 0, 76 + count * 2).copy(text);
	text.writeUInt32LE(text.length, 4);
	text.fill('A', 76, 76 + count * 2, 'utf16le');
	text.fill(Buffer.from([40, 0, 0, 0]), 76 + count * 2);
	return [font, record(37, 1), text];
};
const plusFillRect = plusRecord(0x400a, 0x4000, [0, 1, 0, SIZE | (SIZE << 16)]);

const FILES: Record<string, () => ArrayBuffer> = {
	'a dotted line to x = 2e9': () => emf(...pen(2), record(27, 0, 700), record(54, 2e9, 700)),
	'the same line in XOR mode': () => emf(rop2(7), ...pen(2), record(27, 0, 700), record(54, 2e9, 700)),
	'a hatched rectangle of 1e7 units': () => emf(...hatchBrush, rectangle(0, 0, 1e7, 1e7)),
	'a hatched polygon far larger than the picture': () => emf(...hatchBrush, polygon16(tangle(300, 30000))),
	'hatched points at world scale 10': () => emf(record(35, float(10), 0, 0, float(10), 0, 0), ...hatchBrush, polygon16(tangle(1500, 30000))),
	'a gradient triangle of 1e8 units': () => emf(gradientTriangle(1e8)),
	'gradient triangles that cover the picture': () => emf(gradientFan(4000)),
	'a tangle as clip path': () => emf(record(59), polygon16(tangle(16000, SIZE)), record(60), record(67, 1), rectangle(0, 0, SIZE, SIZE)),
	'a hatched tangle': () => emf(...hatchBrush, polygon16(tangle(16000, SIZE))),
	'large XOR rectangles': () => emf(rop2(7), ...Array.from({ length: 3000 }, (_, i) => rectangle(i % 50, i % 70, 1400, 1400))),
	'a path gradient of many colours': () => emf(plus(plusHeader, pathGradient(3000, 1e7), plusFillRect)),
	'a path gradient of enlarged curves': () =>
		emf(plus(plusHeader, plusRecord(0x402a, 0, [float(1e4), 0, 0, float(1e4), float(700), float(700)]), curvedGradient(3000, 10), plusFillRect)),
	'a path gradient of large curves': () => emf(plus(plusHeader, curvedGradient(3000, 1e5), plusFillRect)),
	'a text of 600,000 letters, each placed by itself': () => emf(...spacedText(600_000)),
};

const TIMEOUT = 400;
/** The time over the limit is far smaller on an idle computer; a loaded test runner needs the room. */
const MOST = TIMEOUT + 2600;

describe('files that ask for too much work', () => {
	it('stop while the canvas draws what it has put off, for PNG', async () => {
		// Inverting the canvas is recorded at once and takes a millisecond when it is drawn.
		const invert = record(76, 0, 0, SIZE, SIZE, 0, 0, SIZE, SIZE, 0x550009, 0, 0, float(1), 0, 0, float(1), 0, 0, 0, 0, 0, 0, 0, 0);
		const file = emf(...Array.from({ length: 8000 }, () => invert));
		const start = performance.now();
		await expect(convertMetafile(file, { format: 'png', timeoutMs: 1000 })).rejects.toThrow(expect.objectContaining({ name: 'TimeoutError' }));
		expect(performance.now() - start).toBeLessThan(3000);
	}, 30_000);

	describe.each(Object.keys(FILES))('%s', (name) => {
		it.each(['tree', 'png'] as const)('is drawn or stopped in time (%s)', async (mode) => {
			const file = FILES[name]();
			const start = performance.now();
			const stopped = await (
				mode === 'tree' ? convertMetafileToSvgTree(file, { timeoutMs: TIMEOUT }) : convertMetafile(file, { format: 'png', timeoutMs: TIMEOUT })
			).then(
				(result) => (result ? null : 'null'),
				(error: Error) => error.name,
			);
			expect(stopped === null || stopped === 'TimeoutError', String(stopped)).toBe(true);
			expect(performance.now() - start).toBeLessThan(MOST);
		});
	});

	it('draws the part of a huge shape that shows', async () => {
		const huge = await convertMetafile(emf(...hatchBrush, rectangle(0, 0, 1e6, 1e6)), { format: 'png', timeoutMs: 5000 });
		const enough = await convertMetafile(emf(...hatchBrush, rectangle(0, 0, SIZE * 2, SIZE * 2)), { format: 'png' });
		expect(Buffer.from(huge!.data).equals(Buffer.from(enough!.data))).toBe(true);
	});
});

describe('the boundary of a path gradient', () => {
	it('has a limited number of points, however large its curves are', () => {
		const data = curvedGradient(1000, 1e5).slice(3);
		const brush = parseEmfPlusBrushObject(new DataView(Int32Array.from(data).buffer), 0, data.length * 4);
		const { boundary, boundaryArgb } = (brush as { gradient: { shape: EmfPlusPathGradientShape } }).gradient.shape;
		expect(boundary.length).toBeGreaterThan(20_000);
		expect(boundary.length).toBeLessThan(70_000);
		expect(boundaryArgb).toHaveLength(boundary.length);
	});
});

describe('continued EMF+ objects', () => {
	it('take memory for what arrived, not for the size they claim', () => {
		const view = new DataView(new ArrayBuffer(8));
		view.setUint32(0, 16_000_000, true);
		const acc = createContinuationAccumulator();
		const before = process.memoryUsage().arrayBuffers;
		let sizes = 0;
		for (let i = 0; i < 2000; i++) {
			// A new object id ends the run of the other one.
			const object = feedEmfPlusObjectRecord(acc, view, 0x8000 | 0x100 | (i & 1), 0, 8);
			sizes += object?.dataSize ?? 0;
		}
		expect(sizes).toBeLessThan(2000 * 8 + 1);
		expect(process.memoryUsage().arrayBuffers - before).toBeLessThan(16_000_000);
	});

	it('keep the announced size of a run that mostly arrived', () => {
		const view = new DataView(new ArrayBuffer(32));
		view.setUint32(0, 12, true);
		view.setUint8(4, 9);
		const acc = createContinuationAccumulator();
		feedEmfPlusObjectRecord(acc, view, 0x8101, 0, 12);
		const object = feedEmfPlusObjectRecord(acc, view, 0x101, 12, 0);
		expect(object?.dataSize).toBe(12);
		expect(object?.view.getUint8(0)).toBe(9);
	});
});

describe('images decoded ahead of replay', () => {
	const view = (...records: number[][]) => new DataView(emf(plus(plusHeader, ...records)));

	it('share one pixel limit over pictures and textures', async () => {
		const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
		const image = png(1000, 1000);
		const limits = { pixelsLeft: 2_500_000 };
		const textures = await preDecodeEmfPlusTextures(view(plusTexture(0, image), plusFillRect), limits);
		const pictures = await preDecodeEmfPlusImages(
			view(plusImage(1, image), drawImage(1, 1000), plusImage(2, image), drawImage(2, 1000)),
			0,
			undefined,
			limits,
		);
		warn.mockRestore();
		expect([textures.size, pictures.size]).toEqual([1, 1]);
		expect(limits.pixelsLeft).toBe(500_000);
	});

	it('leave out a picture nothing draws', async () => {
		const image = png(64, 64);
		const cache = await preDecodeEmfPlusImages(view(plusImage(1, image), plusImage(2, image), drawImage(2, 64)));
		expect(cache.size).toBe(1);
	});

	it('leave out a texture nothing is painted with, which takes nothing from the limit', async () => {
		const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
		const image = png(1000, 1000);
		const limits = { pixelsLeft: 1_500_000 };
		// Brush 0 is replaced before the rectangle is painted with it; brush 1 is never used.
		const textures = await preDecodeEmfPlusTextures(view(plusTexture(1, image), plusTexture(0, image), plusTexture(0, image), plusFillRect), limits);
		expect(textures.size).toBe(1);
		expect(limits.pixelsLeft).toBe(500_000);
		expect(warn).not.toHaveBeenCalled();
		await preDecodeEmfPlusTextures(view(plusTexture(0, image), plusFillRect), limits);
		expect(warn).toHaveBeenCalledWith(expect.stringContaining('1000x1000 texture is too large'));
		warn.mockRestore();
	});

	it('refuse a size stated in the header before decoding it', async () => {
		const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
		const limits = predecodeLimits();
		const cache = await preDecodeEmfPlusImages(view(plusImage(1, png(30000, 8)), drawImage(1, 8)), 0, undefined, limits);
		warn.mockRestore();
		expect(cache.size).toBe(0);
		expect(limits.pixelsLeft).toBe(predecodeLimits().pixelsLeft);
	});

	it('stop between two pictures once the time is up', async () => {
		const image = png(64, 64);
		let checks = 0;
		const budget = {
			check: () => {
				if (++checks > 2) throw new DOMException('late', 'TimeoutError');
			},
		};
		const limits = { ...predecodeLimits(), budget: budget as never };
		const many = Array.from({ length: 8 }, (_, i) => [plusImage(i, image), drawImage(i, 64)]).flat();
		await expect(preDecodeEmfPlusImages(view(...many), 0, undefined, limits)).rejects.toMatchObject({ name: 'TimeoutError' });
		expect(checks).toBe(3);
	});

	it('draw many large pictures one after the other', async () => {
		const image = png(4000, 4000);
		const many = Array.from({ length: 20 }, (_, i) => [plusImage(i, image), drawImage(i, 4000)]).flat();
		const tree = await convertMetafileToSvgTree(emf(plus(plusHeader, ...many)), {});
		expect(JSON.stringify(tree).match(/"image"/g)?.length).toBeGreaterThan(0);
	}, 30_000);
});
