import { describe, expect, it } from 'vitest';
import type { Matrix, Polyline } from './canvas-path';
import { convertMetafile } from './index';
import { dashF32 } from './emf-plus-widen-f32';
import { widenFigures } from './emf-plus-widen';
import { GdiRasterPath } from './gdi-raster';
import { widenPath } from './gdi-raster-widen';
import { decodePng } from './png-decoder';
import { strokeCenterlines, strokeToRings, type StrokeParams } from './software-raster-stroke';

// Fixture from https://github.com/ChristopherVR/emf-converter/issues/40:
// EMF+ header, width-1 DashStyleDot pen, EmfPlusDrawLines (-1e9, -1e9) -> (1e9, 1e9), 400x300 frame.
const ISSUE_40_EMF_BASE64 =
	'AQAAAGwAAAAAAAAAAAAAAI8BAAArAQAAAAAAAAAAAABWKQAAAR8AACBFTUYAAAEAKAEAAAUAAAAI' +
	'AAAAAAAAAAAAAAAAAAAAgAcAADgEAAD8AQAAHgEAAAAAAAAAAAAAAAAAAGDABwAwXQQARgAAACwA' +
	'AAAgAAAARU1GKwFAAAAcAAAAEAAAAAIQwNsBAAAAYAAAAGAAAABGAAAAYAAAAFQAAABFTUYrCEAA' +
	'AjAAAAAkAAAAAhDA2wAAAAAgAAAAAAAAAAAAgD8CAAAAAhDA2wAAAAAAAAD/DUAAACAAAAAUAAAA' +
	'AgAAAChrbs4oa27OKGtuTihrbk5GAAAAHAAAABAAAABFTUYrAkAAAAwAAAAAAAAADgAAABQAAAA=';

const identity: Matrix = [1, 0, 0, 1, 0, 0];
const line: Polyline = { pts: [0, 0, 12, 0], smooth: [false, false], closed: false };
const params: StrokeParams = {
	lineDash: [3, 2],
	lineDashOffset: 1,
	lineWidth: 2,
	lineCap: 'butt',
	lineJoin: 'miter',
	miterLimit: 10,
};

describe('software dash expansion', () => {
	it('keeps normal phase offsets across independent subpaths', () => {
		const second = { ...line, pts: [0, 4, 12, 4] };
		expect(strokeCenterlines([line, second], identity, params).map(({ pts }) => pts)).toEqual([
			[0, 0, 2, 0], [4, 0, 7, 0], [9, 0, 12, 0],
			[0, 4, 2, 4], [4, 4, 7, 4], [9, 4, 12, 4],
		]);
	});

	it('produces an outline for each ordinary dash', () => {
		const rings = strokeToRings([line], identity, params, 0.25);
		expect(rings).toHaveLength(3);
		expect(rings.every((ring) => ring.every(Number.isFinite))).toBe(true);
	});

	it('clips huge dashed segments to the viewport while preserving dash phase', () => {
		const huge: Polyline = { pts: [-1e9, -1e9, 1e9, 1e9], smooth: [false, false], closed: false };
		const dotParams: StrokeParams = { ...params, lineDash: [1, 1], lineDashOffset: 0, lineWidth: 1 };
		const clip = { minX: 0, minY: 0, maxX: 400, maxY: 300 };
		const lines = strokeCenterlines([huge], identity, dotParams, clip);
		expect(lines.length).toBeGreaterThan(100);
		expect(lines.length).toBeLessThan(500);
		const rings = strokeToRings([huge], identity, dotParams, 0.25, clip);
		expect(rings.length).toBe(lines.length);
		expect(rings.every((ring) => ring.every(Number.isFinite))).toBe(true);
	});

	it('still bounds pathological sub-pixel dashes inside the viewport', () => {
		const inView: Polyline = { pts: [0, 0, 400, 0], smooth: [false, false], closed: false };
		const tinyDash: StrokeParams = { ...params, lineDash: [0.0001, 0.0001], lineDashOffset: 0 };
		const clip = { minX: 0, minY: 0, maxX: 400, maxY: 300 };
		expect(() => strokeCenterlines([inView], identity, tinyDash, clip)).toThrow(RangeError);
	});
});

describe('GDI and EMF+ software widening', () => {
	it('widens a short GDI path into several bounded rings', () => {
		const path = new GdiRasterPath();
		path.moveTo(0, 0);
		path.lineTo(12 * 16, 0);
		const rings = widenPath(path, {
			width: 32,
			cap: 'flat',
			join: 'miter',
			miterLimit: 10,
			dashes: [48, 32],
		});
		expect(rings).toHaveLength(3);
		expect(rings.every((ring) => ring.every(Number.isFinite))).toBe(true);
	});

	it('clips huge GDI dashed lines to the viewport and draws visible dashes', () => {
		const path = new GdiRasterPath();
		path.moveTo(-1e9 * 16, -1e9 * 16);
		path.lineTo(1e9 * 16, 1e9 * 16);
		const rings = widenPath(path, {
			width: 16,
			cap: 'flat',
			join: 'miter',
			miterLimit: 10,
			dashes: [16, 16],
			clip: { minX: 0, minY: 0, maxX: 400 * 16, maxY: 300 * 16 },
		});
		expect(rings.length).toBeGreaterThan(100);
		expect(rings.length).toBeLessThan(500);
		expect(rings.every((ring) => ring.every(Number.isFinite))).toBe(true);
	});

	it('widens a short EMF+ path into several bounded rings', () => {
		const rings = widenFigures(
			[{ pts: line.pts, closed: false, curved: false }],
			{
				half: 1, join: 0, miterLimit: 10, startCap: 0, endCap: 0, dashCap: 0,
				dash: [3, 2], dashOffset: 1, compound: null, inset: false,
			},
		);
		expect(rings).toHaveLength(3);
		expect(rings.flat().every(({ x, y }) => Number.isFinite(x) && Number.isFinite(y))).toBe(true);
	});

	it('clips huge EMF+ dashed lines to the viewport and widens visible dashes', () => {
		const rings = widenFigures(
			[{ pts: [-1e9, -1e9, 1e9, 1e9], closed: false, curved: false }],
			{
				half: 0.5, join: 0, miterLimit: 10, startCap: 0, endCap: 0, dashCap: 0,
				dash: [1, 1], dashOffset: 0, compound: null, inset: false,
				clip: { minX: -10, minY: -10, maxX: 410, maxY: 310 },
			},
		);
		expect(rings.length).toBeGreaterThan(100);
		expect(rings.length).toBeLessThan(500);
		expect(rings.flat().every(({ x, y }) => Number.isFinite(x) && Number.isFinite(y))).toBe(true);
	});

	it('keeps ordinary single-precision dash runs and clips huge ones', () => {
		const runs = dashF32([{ x: 0, y: 0 }, { x: 12, y: 0 }], false, [3, 2], 1);
		expect(runs.map((run) => run.map(({ x }) => Math.round(x)))).toEqual([[0, 2], [4, 7], [9, 12]]);

		const clipped = dashF32(
			[{ x: -1e9, y: -1e9 }, { x: 1e9, y: 1e9 }],
			false,
			[1, 1],
			0,
			undefined,
			{ minX: -10, minY: -10, maxX: 410, maxY: 310 },
		);
		expect(clipped.length).toBeGreaterThan(100);
		expect(clipped.length).toBeLessThan(500);
	});

	it('renders the issue #40 dotted diagonal EMF+ fixture without exhausting memory', async () => {
		const bytes = Buffer.from(ISSUE_40_EMF_BASE64, 'base64');
		const result = await convertMetafile(bytes, {
			format: 'png',
			maxWidth: 2048,
			maxHeight: 2048,
			timeoutMs: 12000,
		});
		expect(result).not.toBeNull();
		expect(result!.width).toBe(400);
		expect(result!.height).toBe(300);

		const png = await decodePng(result!.data);
		let dark = 0;
		let offDiagonal = 0;
		let minX = png.width;
		let maxX = -1;
		for (let y = 0; y < png.height; y++) {
			for (let x = 0; x < png.width; x++) {
				const i = (y * png.width + x) * 4;
				if (png.data[i + 3] > 0 && png.data[i] < 250) {
					dark++;
					if (x < minX) minX = x;
					if (x > maxX) maxX = x;
					if (Math.abs(x - y) > 2) offDiagonal++;
				}
			}
		}
		// Dotted 1-on/1-off diagonal across a 400x300 surface: ~150 dark pixels along y = x, none off-diagonal.
		expect(dark).toBeGreaterThan(100);
		expect(dark).toBeLessThan(220);
		expect(offDiagonal).toBe(0);
		expect(minX).toBeLessThanOrEqual(2);
		expect(maxX).toBeGreaterThanOrEqual(295);
	});
});
