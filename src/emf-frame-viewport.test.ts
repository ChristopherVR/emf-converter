import { createCanvas, loadImage } from '@napi-rs/canvas';
import { describe, expect, it } from 'vitest';
import { getEmfFrameBounds } from './emf-header-parser';
import { convertMetafile, convertMetafileToDataUrl, convertMetafileToPdf, convertMetafileToSvgTree, type EmfConvertOptions } from './index';

type Rect = [number, number, number, number];

/** The header of issue #46: a 400 x 350 px GDI+ recording whose pen spills past the top-left. */
const HEADER = {
	bounds: [-5, -10, 377, 337] as Rect,
	frame: [0, 0, 10863, 9501] as Rect,
	device: [2560, 1440],
	mm: [697, 392],
};

/** A synthetic EMF filling one red rectangle, `ink`, in device pixels. */
function emf(header: Partial<typeof HEADER> = {}, ink: Rect = [20, 20, 60, 50]): ArrayBuffer {
	const { bounds, frame, device, mm } = { ...HEADER, ...header };
	const records = [
		[39, 24, 1, 0, 0xff, 0], // EMR_CREATEBRUSHINDIRECT, red
		[37, 12, 1],
		[37, 12, 0x80000008], // NULL_PEN
		[43, 24, ...ink],
		[14, 20, 0, 16, 20],
	].flat();
	const size = 108 + records.length * 4;
	const words = [1, 108, ...bounds, ...frame, 0x464d4520, 0x10000, size, 6, 2, 0, 0, 0, ...device, ...mm, 0, 0, 0, 0, 0, ...records];
	return new Int32Array(words).buffer;
}

/** Output size and the red ink's edges (right and bottom exclusive). */
async function render(input: ArrayBuffer, options: EmfConvertOptions) {
	const image = await loadImage((await convertMetafileToDataUrl(input, options))!);
	const ctx = createCanvas(image.width, image.height).getContext('2d');
	ctx.drawImage(image, 0, 0);
	const { data } = ctx.getImageData(0, 0, image.width, image.height);
	const ink = [image.width, image.height, 0, 0];
	for (let i = 0; i < data.length; i += 4) {
		if (data[i + 3] > 127) {
			const x = (i / 4) % image.width;
			const y = Math.floor(i / 4 / image.width);
			ink[0] = Math.min(ink[0], x);
			ink[1] = Math.min(ink[1], y);
			ink[2] = Math.max(ink[2], x + 1);
			ink[3] = Math.max(ink[3], y + 1);
		}
	}
	return { size: [image.width, image.height], ink };
}

describe('getEmfFrameBounds', () => {
	const frameOf = (header: Partial<typeof HEADER>) => getEmfFrameBounds(new DataView(emf(header)));

	it('puts edges within .01 mm of a pixel on it', () => {
		expect(frameOf({})).toEqual({ left: 0, top: 0, right: 399, bottom: 349 });
	});

	// Origin and size GDI and GDI+ were measured to map onto an 8000 px box (within .1 px).
	it.each<[Rect, number, number, number, number]>([
		[[300, 300, 10000, 9000], 11, 11.01, 356.3, 319.6],
		[[-613, -277, 10863, 9501], -22.52, -10.17, 421.5, 359.2],
		[[0, 0, 10877, 9515], 0, 0, 399.5, 349.55],
	])('keeps the fraction Windows keeps: %j', (frame, left, top, width, height) => {
		const got = frameOf({ frame })!;
		expect(Math.abs(got.left - left)).toBeLessThan(0.1);
		expect(Math.abs(got.top - top)).toBeLessThan(0.1);
		expect(Math.abs(got.right - got.left - width)).toBeLessThan(0.1);
		expect(Math.abs(got.bottom - got.top - height)).toBeLessThan(0.1);
	});

	it.each([
		['an empty frame', { frame: [0, 0, 0, 0] as Rect }],
		['an inverted frame', { frame: [10863, 9501, 0, 0] as Rect }],
		['no device size', { device: [0, 0] }],
		['no physical size', { mm: [0, 0] }],
	])('rejects %s', (_name, header) => {
		expect(frameOf(header)).toBeNull();
	});
});

describe('viewport option', () => {
	it('crops to the ink bounds by default', async () => {
		const expected = { size: [383, 348], ink: [25, 30, 65, 60] };
		expect(await render(emf(), {})).toEqual(expected);
		expect(await render(emf(), { viewport: 'bounds' })).toEqual(expected);
	});

	it("covers the header's frame with 'frame'", async () => {
		expect(await render(emf(), { viewport: 'frame' })).toEqual({ size: [399, 349], ink: [20, 20, 60, 50] });
		expect(await render(emf(), { viewport: 'frame', dpiScale: 2 })).toEqual({ size: [798, 698], ink: [40, 40, 120, 100] });
	});

	it('offsets by a frame that does not start at 0', async () => {
		// Starts at (11, 11) px and is 356.3 x 319.6 px. Native playback into 356 x 320 puts the ink at (9, 9).
		const { size, ink } = await render(emf({ frame: [300, 300, 10000, 9000] }), { viewport: 'frame' });
		expect(size).toEqual([356, 320]);
		expect(ink.slice(0, 2)).toEqual([9, 9]);
	});

	it('cuts off ink outside the frame', async () => {
		expect((await render(emf({}, [-5, -10, 30, 40]), { viewport: 'frame' })).ink).toEqual([0, 0, 30, 40]);
	});

	it('falls back to the bounds without a usable frame', async () => {
		expect((await render(emf({ frame: [0, 0, 0, 0] }), { viewport: 'frame' })).size).toEqual([383, 348]);
	});

	it('applies to SVG, PDF and convertMetafile', async () => {
		const svg = await convertMetafileToSvgTree(emf(), { viewport: 'frame' });
		expect(svg?.attrs).toMatchObject({ width: 399, height: 349, viewBox: '0 0 399 349' });
		expect(await convertMetafile(emf(), { format: 'webp', viewport: 'frame' })).toMatchObject({ width: 399, height: 349 });
		const [bounds, frame] = await Promise.all([convertMetafileToPdf(emf()), convertMetafileToPdf(emf(), { viewport: 'frame' })]);
		const mediaBox = (pdf: Uint8Array | null) => /\/MediaBox\s*\[[^\]]*\]/.exec(new TextDecoder('latin1').decode(pdf!))?.[0];
		expect(mediaBox(frame)).toBeDefined();
		expect(mediaBox(frame)).not.toBe(mediaBox(bounds));
	});
});
