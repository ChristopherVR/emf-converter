/**
 * Unit tests for the WMF player: the playback device and map modes
 * (`wmf-mapping.ts`), the object table, palettes and colour references
 * (`wmf-objects.ts`), the embedded-EMF reassembly (`wmf-embedded-emf.ts`),
 * the EMF record writer (`wmf-emf-bridge.ts`), ANSI decoding (`wmf-text.ts`)
 * and whole records played onto the pure-JavaScript raster
 * (`wmf-replay.ts`). Pixel exactness against Windows itself is proven by the
 * `wmf-*` fixtures in `gdi-parity.fixture.test.ts`.
 */
import { describe, it, expect } from 'vitest';

import { parseWmfHeader } from './emf-header-parser';
import { SoftwareRasterCanvas } from './software-raster';
import { EmfRecordWriter } from './wmf-emf-bridge';
import { extractEmbeddedEmf } from './wmf-embedded-emf';
import {
	MM_ANISOTROPIC,
	MM_ISOTROPIC,
	MM_LOMETRIC,
	MM_TEXT,
	MM_TWIPS,
	scaleWindowExt,
	setMapMode,
	setViewportExt,
	setWindowExt,
	wmfPlayback,
	type WmfMapping,
} from './wmf-mapping';
import { DEFAULT_PALETTE, resolveColorRef, createFont } from './wmf-objects';
import { createWmfPlayer, replayWmfRecords } from './wmf-replay';
import { ansiToCode, wmfExtTextOut } from './wmf-text';
import { convertMetafileToSvg } from './emf-converter';
import { SvgContext } from './svg-context';
import { svgTreeToString } from './svg-tree';

// ---------------------------------------------------------------------------
// WMF builder
// ---------------------------------------------------------------------------

/** One record: its function number and 16-bit parameters in file order (or raw bytes). */
type Rec = [number, number[] | Uint8Array];

describe('WMF reference device density', () => {
	it('sizes placeable output and physical map modes using both device axes', async () => {
		const buffer = buildWmf([], [0, 0, 96, 96]);
		const view = new DataView(buffer);
		const playback = wmfPlayback(view, parseWmfHeader(view)!, { x: 120, y: 144 });
		expect([playback.width, playback.height]).toEqual([120, 144]);
		setMapMode(playback.mapping, MM_TWIPS);
		expect(playback.mapping.winExt).toEqual({ cx: 1440, cy: 1440 });
		expect(playback.mapping.vpExt).toEqual({ cx: 120, cy: -144 });
		const svg = await convertMetafileToSvg(buffer, { wmfReferenceDpi: { x: 120, y: 144 } });
		expect(svg).toContain('width="120"');
		expect(svg).toContain('height="144"');
	});
	it.each([0, -1, NaN, Infinity])('defaults invalid density %s to 96 dpi', (dpi) => {
		const view = new DataView(buildWmf([], [0, 0, 96, 96]));
		expect(wmfPlayback(view, parseWmfHeader(view)!, dpi)).toMatchObject({ width: 96, height: 96 });
	});
});

/** Builds a WMF (placeable when `bounds` is given) from records; META_EOF is appended. */
function buildWmf(records: Rec[], bounds?: [number, number, number, number], inch = 96): ArrayBuffer {
	const parts: number[] = [];
	const u16 = (v: number) => parts.push(v & 0xff, (v >> 8) & 0xff);
	const u32 = (v: number) => {
		u16(v & 0xffff);
		u16((v >>> 16) & 0xffff);
	};
	if (bounds) {
		u32(0x9ac6cdd7);
		u16(0);
		bounds.forEach((b) => u16(b));
		u16(inch);
		u32(0);
		let sum = 0;
		for (let i = 0; i < 20; i += 2) {
			sum ^= parts[i] | (parts[i + 1] << 8);
		}
		u16(sum);
	}
	u16(1);
	u16(9);
	u16(0x300);
	u32(0);
	u16(8);
	u32(0);
	u16(0);
	for (const [fn, params] of [...records, [0, []] as Rec]) {
		const bytes = params instanceof Uint8Array ? Array.from(params) : params.flatMap((w) => [w & 0xff, (w >> 8) & 0xff]);
		if (bytes.length % 2) {
			bytes.push(0);
		}
		u32(3 + bytes.length / 2);
		u16(fn);
		parts.push(...bytes);
	}
	return new Uint8Array(parts).buffer;
}

/** Plays `records` on a `w` x `h` placeable picture at 96 dpi; returns the RGBA pixels. */
function play(records: Rec[], w = 20, h = 20, bounds?: [number, number, number, number]): Uint8ClampedArray {
	const buf = buildWmf(records, bounds ?? [0, 0, w, h]);
	const view = new DataView(buf);
	const header = parseWmfHeader(view)!;
	const canvas = new SoftwareRasterCanvas(w, h);
	replayWmfRecords(view, canvas.ctx as never, header, w, h, { gdiAntialias: false });
	return canvas.ctx.getImageData(0, 0, w, h).data;
}

/** `0xRRGGBB` of pixel (`x`, `y`), or -1 when unpainted. */
function px(data: Uint8ClampedArray, w: number, x: number, y: number): number {
	const i = (y * w + x) * 4;
	return data[i + 3] === 0 ? -1 : (data[i] << 16) | (data[i + 1] << 8) | data[i + 2];
}

/** COLORREF words (low, high) for `0xRRGGBB`. */
function cref(rgb: number): [number, number] {
	const r = (rgb >> 16) & 0xff;
	const g = (rgb >> 8) & 0xff;
	const b = rgb & 0xff;
	const v = r | (g << 8) | (b << 16);
	return [v & 0xffff, v >>> 16];
}

const brush = (rgb: number): Rec => [0x02fc, [0, ...cref(rgb), 0]];
const nullPen: Rec = [0x02fa, [5, 0, 0, 0, 0]];
const select = (slot: number): Rec => [0x012d, [slot]];
const del = (slot: number): Rec => [0x01f0, [slot]];
/** META_RECTANGLE (params bottom, right, top, left). */
const rect = (l: number, t: number, r: number, b: number): Rec => [0x041b, [b, r, t, l]];

// ---------------------------------------------------------------------------
// Mapping
// ---------------------------------------------------------------------------

function mapping(): WmfMapping {
	return { mode: MM_ANISOTROPIC, winOrg: { x: 0, y: 0 }, winExt: { cx: 1, cy: 1 }, vpOrg: { x: 0, y: 0 }, vpExt: { cx: 1, cy: 1 } };
}

describe('wmf-mapping', () => {
	it('gives the metric modes their 96 dpi extents (y up)', () => {
		const m = mapping();
		setMapMode(m, MM_LOMETRIC);
		expect(m.winExt).toStrictEqual({ cx: 254, cy: 254 });
		expect(m.vpExt).toStrictEqual({ cx: 96, cy: -96 });
		setMapMode(m, MM_TWIPS);
		expect(m.winExt).toStrictEqual({ cx: 1440, cy: 1440 });
	});

	it('ignores extents outside the scalable modes and resets them for MM_TEXT', () => {
		const m = mapping();
		setMapMode(m, MM_TEXT);
		setWindowExt(m, 500, 500);
		expect(m.winExt).toStrictEqual({ cx: 1, cy: 1 });
		setMapMode(m, MM_ANISOTROPIC);
		setWindowExt(m, 500, 0);
		expect(m.winExt).toStrictEqual({ cx: 1, cy: 1 });
		setWindowExt(m, 500, 400);
		expect(m.winExt).toStrictEqual({ cx: 500, cy: 400 });
	});

	it('shrinks the isotropic viewport on the axis with the larger scale', () => {
		const m = mapping();
		setMapMode(m, MM_ISOTROPIC);
		setWindowExt(m, 300, 100);
		setViewportExt(m, 260, 180);
		// x scale 260/300 < y scale 180/100: y shrinks to 100 * 260/300.
		expect(m.vpExt).toStrictEqual({ cx: 260, cy: 87 });
	});

	it('scales extents with truncation', () => {
		const m = mapping();
		setWindowExt(m, 100, 101);
		scaleWindowExt(m, 3, 2, 1, 3);
		expect(m.winExt).toStrictEqual({ cx: 150, cy: 33 });
	});

	it('sizes a placeable picture by its bounds at its units per inch', () => {
		const view = new DataView(buildWmf([], [0, 0, 2880, 1440], 1440));
		const p = wmfPlayback(view, parseWmfHeader(view)!);
		expect([p.width, p.height]).toStrictEqual([192, 96]);
		expect(p.mapping.winExt).toStrictEqual({ cx: 2880, cy: 1440 });
		expect(p.mapping.vpExt).toStrictEqual({ cx: 192, cy: 96 });
	});

	it('sizes a non-placeable picture by its window extent, or its own anisotropic viewport', () => {
		const a = new DataView(buildWmf([[0x020c, [-200, 300]]]));
		expect(wmfPlayback(a, parseWmfHeader(a)!)).toMatchObject({ width: 300, height: 200 });
		const b = new DataView(buildWmf([[0x0103, [8]], [0x020c, [400, 600]], [0x020e, [150, 200]]]));
		expect(wmfPlayback(b, parseWmfHeader(b)!)).toMatchObject({ width: 200, height: 150 });
		expect(parseWmfHeader(b)!.placeable).toBe(false);
	});
});

// ---------------------------------------------------------------------------
// Objects, palettes and colours
// ---------------------------------------------------------------------------

describe('wmf-objects', () => {
	it('resolves PALETTEINDEX through the default palette, out-of-range to entry 0', () => {
		expect(resolveColorRef(0x01000000 | 13, null)).toBe(0xff0000);
		expect(resolveColorRef(0x01000000 | 99, null)).toBe(DEFAULT_PALETTE[0]);
		expect(resolveColorRef(0x02102030, null)).toBe(0x302010);
		expect(resolveColorRef(0x00ffeedd, null)).toBe(0xddeeff);
	});

	it('resolves PALETTEINDEX through a selected palette', () => {
		const pal = { kind: 'palette' as const, entries: [0x000000ff, 0x0000ff00] };
		expect(resolveColorRef(0x01000001, pal)).toBe(0x00ff00);
		expect(resolveColorRef(0x01000005, pal)).toBe(0xff0000);
	});

	it('puts each object in the lowest free slot', () => {
		// Brushes 0 (red), 1 (green); delete 0; brush (blue) reuses slot 0.
		const data = play([brush(0xff0000), brush(0x00ff00), del(0), brush(0x0000ff), nullPen, select(2), select(0), rect(0, 0, 10, 10), select(1), rect(10, 0, 20, 10)]);
		expect(px(data, 20, 2, 2)).toBe(0x0000ff);
		expect(px(data, 20, 12, 2)).toBe(0x00ff00);
	});

	it('keeps a deleted selected brush in use', () => {
		const data = play([brush(0x123456), nullPen, select(0), select(1), del(0), rect(0, 0, 10, 10)]);
		expect(px(data, 20, 3, 3)).toBe(0x123456);
	});

	it('re-colours the selected brush when palette entries change', () => {
		const palette = new Uint8Array([0x00, 0x03, 2, 0, 0xff, 0, 0, 1, 0, 0xff, 0, 1]); // version, 2 entries: red, green (PC_RESERVED)
		const entries = new Uint8Array([0, 0, 1, 0, 0, 0, 0xff, 1]); // start 0, 1 entry: blue
		const data = play([
			[0x00f7, palette],
			[0x0234, [0]],
			[0x02fc, [0, 0, 0x0100, 0]], // PALETTEINDEX(0)
			nullPen,
			select(1),
			select(2),
			rect(0, 0, 10, 10),
			[0x0037, entries],
			rect(10, 0, 20, 10),
		]);
		expect(px(data, 20, 3, 3)).toBe(0xff0000);
		expect(px(data, 20, 13, 3)).toBe(0x0000ff);
	});
});

// ---------------------------------------------------------------------------
// Records played onto the raster
// ---------------------------------------------------------------------------

describe('wmf-replay', () => {
	it('distinguishes a zero-width outline from a one-unit outline when resizing SVG', async () => {
		const outline = (width: number): Rec => [0x02fa, [0, width, 0, 0, 0]];
		const buffer = buildWmf(
			[outline(0), outline(1), select(0), rect(2, 2, 8, 8), select(1), rect(10, 2, 16, 8)],
			[0, 0, 20, 20],
		);
		const svg = await convertMetafileToSvg(buffer, { dpiScale: 1, exactRasterOps: false, nonScalingHairlines: true });
		const strokes = svg!.match(/<path [^>]*stroke="#000000"[^>]*>/g)!;
		expect(strokes).toHaveLength(2);
		expect(strokes[0]).toContain('vector-effect="non-scaling-stroke"');
		expect(strokes[1]).not.toContain('vector-effect');
	});

	it('excludes the right and bottom device pixel of a Rectangle (GM_COMPATIBLE)', () => {
		const data = play([brush(0x808080), nullPen, select(0), select(1), rect(2, 2, 8, 8)]);
		// A null-pen rectangle fills left..right-2 (one pixel smaller again).
		expect(px(data, 20, 2, 2)).toBe(0x808080);
		expect(px(data, 20, 6, 6)).toBe(0x808080);
		expect(px(data, 20, 7, 7)).toBe(-1);
	});

	it('plays a placeable picture with two zero bytes between its Aldus and standard headers', async () => {
		const plain = new Uint8Array(buildWmf([nullPen, select(0), brush(0xff0000), select(1), rect(0, 0, 20, 20)], [0, 0, 20, 20]));
		const padded = new Uint8Array(plain.length + 2);
		padded.set(plain.subarray(0, 22));
		padded.set(plain.subarray(22), 24);
		const view = new DataView(padded.buffer);
		const header = parseWmfHeader(view)!;
		const canvas = new SoftwareRasterCanvas(20, 20);
		replayWmfRecords(view, canvas.ctx as never, header, 20, 20, { gdiAntialias: false });
		expect(px(canvas.ctx.getImageData(0, 0, 20, 20).data, 20, 10, 10)).toBe(0xff0000);
		expect(await convertMetafileToSvg(padded.buffer)).not.toBeNull();
	});

	it('maps through the placeable bounds and a window origin record', () => {
		const data = play([[0x020b, [-5, -5]], brush(0xff00ff), nullPen, select(0), select(1), rect(0, 0, 5, 5)], 20, 20);
		expect(px(data, 20, 5, 5)).toBe(0xff00ff);
		expect(px(data, 20, 4, 4)).toBe(-1);
	});

	it('clips to IntersectClipRect and a selected region, and restores the clip on RestoreDC', () => {
		const region = new Uint8Array(
			new Uint16Array([0, 6, 0, 0, 0, 1, 2, 0, 0, 10, 10, 2, 0, 10, 0, 10, 2]).buffer,
		);
		const data = play([
			brush(0x00ff00),
			nullPen,
			select(0),
			select(1),
			[0x001e, []],
			[0x0416, [10, 10, 0, 0]], // IntersectClipRect 0,0,10,10 (params b, r, t, l)
			rect(0, 0, 21, 21),
			[0x0127, [-1]],
			[0x06ff, region],
			[0x012c, [2]],
			brush(0x0000ff),
			select(3),
			rect(0, 0, 21, 21),
		]);
		expect(px(data, 20, 5, 5)).toBe(0x0000ff);
		expect(px(data, 20, 15, 5)).toBe(-1);
	});

	it('paints FillRgn with the named brush and inverts InvertRgn', () => {
		const region = new Uint8Array(new Uint16Array([0, 6, 0, 0, 0, 1, 2, 0, 0, 4, 4, 2, 0, 4, 0, 4, 2]).buffer);
		const data = play([[0x06ff, region], brush(0x204060), [0x0228, [0, 1]], [0x012a, [0]]]);
		expect(px(data, 20, 1, 1)).toBe(0xdfbf9f);
		expect(px(data, 20, 5, 5)).toBe(-1);
	});

	it('plays a pattern-only META_PATBLT with the brush', () => {
		const data = play([brush(0x445566), select(0), [0x061d, [0x0021, 0x00f0, 4, 6, 1, 2]]]);
		expect(px(data, 20, 2, 1)).toBe(0x445566);
		expect(px(data, 20, 7, 4)).toBe(0x445566);
		expect(px(data, 20, 8, 1)).toBe(-1);
	});

	it('sets one pixel with META_SETPIXEL', () => {
		const data = play([[0x041f, [...cref(0xabcdef), 3, 4]]]);
		expect(px(data, 20, 4, 3)).toBe(0xabcdef);
	});

	it('mirrors drawing after SETLAYOUT(LAYOUT_RTL)', () => {
		const data = play([[0x0149, [1, 0]], brush(0x111111), nullPen, select(0), select(1), rect(0, 0, 4, 4)]);
		expect(px(data, 20, 18, 1)).toBe(0x111111);
		expect(px(data, 20, 1, 1)).toBe(-1);
	});

	it('mirrors the destination of META_SETDIBTODEV under LAYOUT_RTL but not its bits', () => {
		// Windows (Wine gdi32/tests/bitmap.c, test_SetDIBitsToDevice): on an
		// 8-pixel-wide RTL device, 3 columns drawn at x = 1 land in columns
		// 4..6, source column 1 in column 4.
		const dib: number[] = [];
		const u32 = (v: number) => dib.push(v & 0xff, (v >> 8) & 0xff, (v >> 16) & 0xff, (v >>> 24) & 0xff);
		[40, 8, 8].forEach(u32);
		dib.push(1, 0, 32, 0);
		[0, 0, 0, 0, 0, 0].forEach(u32);
		for (let i = 0; i < 64; i++) {
			u32(0x800000 + i); // bottom-up: pixel (column c, row r from the bottom) is 8r + c
		}
		// Colour usage, scan count, start scan, src y, src x, height, width, dest y, dest x.
		const words = [0, 8, 0, 2, 1, 2, 3, 2, 1];
		const params = new Uint8Array(words.length * 2 + dib.length);
		words.forEach((w, i) => params.set([w & 0xff, w >> 8], 2 * i));
		params.set(dib, words.length * 2);
		const data = play([[0x0149, [1, 0]], [0x0d33, params]], 8, 8);
		// Source rows 2..3 (bottom-up) are device rows 3 and 2.
		expect([3, 4, 5, 6, 7].map((x) => px(data, 8, x, 3))).toEqual([-1, 0x800011, 0x800012, 0x800013, -1]);
		expect([4, 5, 6].map((x) => px(data, 8, x, 2))).toEqual([0x800019, 0x80001a, 0x80001b]);
	});

	it('ignores the Win16 device-bitmap records Windows no longer plays', () => {
		const pattern = new Uint8Array(48);
		pattern.set([0, 0, 8, 0, 8, 0, 2, 0, 1, 1]);
		const data = play([[0x01f9, pattern], brush(0x010203), select(0), rect(0, 0, 5, 5)]);
		// The pattern brush took no slot: the solid brush is in slot 0.
		expect(px(data, 20, 1, 1)).toBe(0x010203);
	});
});

// ---------------------------------------------------------------------------
// Embedded EMF, record writer, ANSI text
// ---------------------------------------------------------------------------

/** META_ESCAPE MFCOMMENT chunks carrying `emf` in pieces of `chunk` bytes. */
function emfChunks(emf: Uint8Array, chunk: number, mutate?: (i: number, d: DataView) => void): Rec[] {
	const n = Math.ceil(emf.length / chunk);
	const out: Rec[] = [];
	for (let i = 0; i < n; i++) {
		const part = emf.subarray(i * chunk, Math.min(emf.length, (i + 1) * chunk));
		const d = new DataView(new ArrayBuffer(4 + 34 + part.length));
		d.setUint16(0, 0x000f, true);
		d.setUint16(2, 34 + part.length, true);
		d.setUint32(4, 0x43464d57, true);
		d.setUint32(8, 1, true);
		d.setUint32(12, 0x10000, true);
		d.setUint32(22, n, true);
		d.setUint32(26, part.length, true);
		d.setUint32(30, emf.length - (i * chunk + part.length), true);
		d.setUint32(34, emf.length, true);
		new Uint8Array(d.buffer).set(part, 38);
		mutate?.(i, d);
		out.push([0x0626, new Uint8Array(d.buffer)]);
	}
	return out;
}

describe('wmf-embedded-emf', () => {
	const emf = new Uint8Array(100);
	new DataView(emf.buffer).setUint32(0, 1, true); // EMR_HEADER

	it('reassembles the chunks in order', () => {
		const view = new DataView(buildWmf(emfChunks(emf, 30)));
		const got = extractEmbeddedEmf(view, 18);
		expect(got && new Uint8Array(got)).toStrictEqual(emf);
	});

	it('rejects a missing chunk or an inconsistent count', () => {
		const chunks = emfChunks(emf, 30);
		expect(extractEmbeddedEmf(new DataView(buildWmf(chunks.slice(0, 2))), 18)).toBeNull();
		const bad = emfChunks(emf, 30, (i, d) => i === 1 && d.setUint32(30, 0, true));
		expect(extractEmbeddedEmf(new DataView(buildWmf(bad)), 18)).toBeNull();
		expect(extractEmbeddedEmf(new DataView(buildWmf([])), 18)).toBeNull();
	});
});

describe('wmf-emf-bridge', () => {
	it('writes a record with its type and padded size', () => {
		const rec = new EmfRecordWriter(22, 8).u32(5).i16(-1).finish();
		expect(rec.getUint32(0, true)).toBe(22);
		expect(rec.getUint32(4, true)).toBe(16);
		expect(rec.getUint32(8, true)).toBe(5);
		expect(rec.getInt16(12, true)).toBe(-1);
	});
});

describe('wmf-text', () => {
	function ansiFont(charset: number, family: number[] = Array.from(new TextEncoder().encode('Times New Roman'))): Uint8Array {
		const bytes = new Uint8Array(50);
		const view = new DataView(bytes.buffer);
		view.setInt16(0, -20, true);
		view.setInt16(8, 400, true);
		bytes[13] = charset;
		bytes.set(family, 18);
		return bytes;
	}
	it.each([0, 1, 134, 2])('decodes the ANSI font face independently of charset %s', (charset) => {
		const view = new DataView(buildWmf([], [0, 0, 100, 50]));
		const ctx = new SvgContext(100, 50);
		const p = createWmfPlayer(view, ctx, parseWmfHeader(view)!, 100, 50, { wmfAnsiCodePage: 936 });
		p.view = new DataView(ansiFont(charset, [0xcb, 0xce, 0xcc, 0xe5]).buffer); // 宋体
		createFont(p, 0, 56, 50);
		expect(p.objects[0]).toMatchObject({ kind: 'font', font: { family: '宋体', details: { charSet: charset } } });
	});
	it.each([0, 1])('threads the public WMF device code page into TextOut for charset %s', async (charset) => {
		const text = new Uint8Array([4, 0, 0xd6, 0xd0, 0xce, 0xc4, 10, 0, 10, 0]);
		const buffer = buildWmf([[0x02fb, ansiFont(charset)], select(0), [0x0521, text]], [0, 0, 100, 50]);
		const original = new Uint8Array(buffer).slice();
		const defaultSvg = await convertMetafileToSvg(buffer);
		const svg = await convertMetafileToSvg(buffer, { wmfAnsiCodePage: 936 });
		expect(svg).toContain('中');
		expect(svg).toContain('文');
		expect(defaultSvg).not.toContain('中');
		expect(defaultSvg).toContain('Ö');
		expect(new Uint8Array(buffer)).toEqual(original);
	});
	it('applies the generic device code pages to WMF text, with wmfAnsiCodePage taking precedence', async () => {
		const text = new Uint8Array([2, 0, 0xd6, 0xd0, 10, 0, 10, 0]);
		const ansi = buildWmf([[0x02fb, ansiFont(1)], select(0), [0x0521, text]], [0, 0, 100, 50]);
		expect(await convertMetafileToSvg(ansi, { ansiCodePage: 936 })).toContain('中');
		expect(await convertMetafileToSvg(ansi, { ansiCodePage: 936, wmfAnsiCodePage: 1252 })).toContain('ÖÐ');
		const oem = buildWmf([[0x02fb, ansiFont(255)], select(0), [0x0521, new Uint8Array([2, 0, 0x8f, 0xe0, 10, 0, 10, 0])]], [0, 0, 100, 50]);
		expect(await convertMetafileToSvg(oem, { oemCodePage: 866 })).toContain('Пр');
		expect(await convertMetafileToSvg(oem)).toContain('Åα');
	});
	it('sums ExtTextOut advances per decoded character and keeps the device page after RestoreDC', async () => {
		const text = new Uint8Array([10, 0, 10, 0, 4, 0, 0, 0, 0xd6, 0xd0, 0xce, 0xc4, 14, 0, 16, 0, 18, 0, 22, 0]);
		const buffer = buildWmf([[0x02fb, ansiFont(1)], select(0), [0x001e, []], [0x02fb, ansiFont(128)], select(1), [0x0127, [0xffff]], [0x0a32, text]], [0, 0, 100, 50]);
		const svg = await convertMetafileToSvg(buffer, { wmfAnsiCodePage: 936, textPositionLists: true });
		expect(svg).toMatch(/<text x="10 40"[^>]*>中文</);
	});
	it('decodes a multibyte Johab run and sums byte advances per character', async () => {
		const buffer = buildWmf([], [0, 0, 100, 50]);
		const view = new DataView(buffer);
		const ctx = new SvgContext(100, 50, { textPositionLists: true });
		const p = createWmfPlayer(view, ctx, parseWmfHeader(view)!, 100, 50);
		p.rCtx.state.fontDetails = { ...p.rCtx.state.fontDetails!, charSet: 130 };
		const record = new DataView(new ArrayBuffer(18));
		record.setInt16(0, 20, true);
		record.setInt16(2, 10, true);
		record.setInt16(4, 3, true);
		new Uint8Array(record.buffer).set([0x88, 0x61, 0x41, 0], 8); // 가A
		record.setInt16(12, 7, true);
		record.setInt16(14, 8, true);
		record.setInt16(16, 9, true);
		p.view = record;
		wmfExtTextOut(p, 0, 18);
		const markup = svgTreeToString(await ctx.toTree());
		expect(markup).toMatch(/<text x="10 25"[^>]*>가A</);
	});
	it('decodes ANSI bytes as Windows-1252, symbol fonts byte for byte', () => {
		expect(ansiToCode(0x41, 0)).toBe(0x41);
		expect(ansiToCode(0x80, 0)).toBe(0x20ac);
		expect(ansiToCode(0x93, 1)).toBe(0x201c);
		expect(ansiToCode(0x80, 2)).toBe(0x80);
		expect(ansiToCode(0xe9, 0)).toBe(0xe9);
	});
});
