/**
 * High-quality DrawImagePoints with an ImageAttributes WrapMode against native draws (`hq-wrap.json.gz`; probe
 * `HighQualityWrapProbe.cs`, mode `hq-wrap`): a 12 x 12 noise image (opaque and alpha) drawn rotated 25 and 45 degrees,
 * sheared and axis-aligned, at 1.55x, 2.25x, 0.625x and 2.35 x 1.55, without attributes and under Clamp (transparent
 * and opaque red), Tile, TileFlipX, TileFlipY and TileFlipXY.
 *
 * - Clamp to a transparent colour is no WrapMode: every native draw equals the draw without attributes, pixel for pixel.
 * - Under the other modes the draw changes only in a ring about two pixels wide along the quad's edge, where the
 *   kernel overhang reads the wrapped (or clamp-coloured) texels instead of fading out.
 * - An axis-aligned draw takes those wrapped texels through the same weights: exact at 2.25x in every mode.
 * - A rotated draw is the two-stage draw with the wrap applied to the source in the pre-scale only: the intermediate is
 *   drawn without it. Every rotated and sheared draw is within one level, and most are exact.
 */
import { readFileSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import { resampleImage } from './emf-plus-image-resample';

interface Capture {
	kernel: number;
	wrap: number;
	deg: number;
	sx: number;
	sy: number;
	shear: number;
	pattern: number;
	p: number[];
	srcBgra: string;
	bgra: string;
}

const captures = JSON.parse(gunzipSync(readFileSync(new URL('./__fixtures__/gdi/hq-wrap.json.gz', import.meta.url))).toString()) as Capture[];
const N = 12;
const E = 96;
const WRAPS = [undefined, 'clamp', 'clamp', 'tile', 'tile-flip-x', 'tile-flip-y', 'tile-flip-xy'] as const;
const WRAP_NAMES = ['none', 'clamp transparent', 'clamp red', 'tile', 'flip x', 'flip y', 'flip xy'];

const rotated = (c: Capture): boolean => c.deg !== 0 || c.shear !== 0;

/** Pixels whose colour or alpha differ from the native draw by more than `threshold`, and the largest difference. */
function compare(c: Capture, threshold: number): { px: number; max: number } {
	const s = Buffer.from(c.srcBgra, 'base64');
	const rgba = new Uint8ClampedArray(s.length);
	for (let p = 0; p < s.length; p += 4) {
		rgba[p] = s[p + 2];
		rgba[p + 1] = s[p + 1];
		rgba[p + 2] = s[p];
		rgba[p + 3] = s[p + 3];
	}
	const [x0, y0, x1, y1, x2, y2] = c.p;
	const block = resampleImage(
		rgba,
		N,
		N,
		{
			srcX: 0,
			srcY: 0,
			srcW: N,
			srcH: N,
			toDevice: [(x1 - x0) / N, (y1 - y0) / N, (x2 - x0) / N, (y2 - y0) / N, x0, y0],
			kernel: c.kernel === 7 ? 'hq-bicubic' : 'hq-bilinear',
			halfPixelOffset: false,
			wrap: WRAPS[c.wrap],
			clampArgb: c.wrap === 2 ? 0xffff0000 : 0,
			...(rotated(c) ? { pointsForm: true, worldPoints: c.p, worldMatrix: [1, 0, 0, 1, 0, 0] as [number, number, number, number, number, number] } : {}),
		},
		{ w: E, h: E },
	);
	const native = Buffer.from(c.bgra, 'base64');
	let px = 0;
	let max = 0;
	for (let y = 0; y < E; y++) {
		for (let x = 0; x < E; x++) {
			const inside = !!block && x >= block.x && x < block.x + block.w && y >= block.y && y < block.y + block.h;
			const o = inside ? ((y - block.y) * block.w + x - block.x) * 4 : 0;
			let d = 0;
			for (let ch = 0; ch < 4; ch++) {
				const alpha = inside ? block.rgba[o + 3] : 0;
				const mine = inside ? (ch === 3 ? alpha : Math.round((block.rgba[o + ch] * alpha) / 255)) : 0;
				d = Math.max(d, Math.abs(mine - native[(y * E + x) * 4 + (ch === 3 ? 3 : 2 - ch)]));
			}
			if (d > threshold) {
				px++;
				max = Math.max(max, d);
			}
		}
	}
	return { px, max };
}

const shapeOf = (c: Capture): string => `${c.deg} deg ${c.sx}x${c.sy}${c.shear ? ' sheared' : ''}`;

describe('high-quality draws under an ImageAttributes WrapMode (native captures)', () => {
	it('draws Clamp to a transparent colour exactly as no attributes', () => {
		expect(captures).toHaveLength(2 * 2 * 7 * 7);
		const key = (c: Capture): string => `${c.kernel}|${shapeOf(c)}|${c.pattern}`;
		const none = new Map(captures.filter((c) => c.wrap === 0).map((c) => [key(c), c.bgra]));
		const clamp = captures.filter((c) => c.wrap === 1);
		expect(clamp).toHaveLength(28);
		for (const c of clamp) {
			expect(c.bgra === none.get(key(c)), key(c)).toBe(true);
		}
	});

	it('differs from the unwrapped native draw only along the edge ring under Tile and the flips', () => {
		let ring = 0;
		for (const c of captures.filter((q) => q.wrap >= 2)) {
			const base = captures.find((q) => q.wrap === 0 && q.kernel === c.kernel && q.pattern === c.pattern && shapeOf(q) === shapeOf(c))!;
			const a = Buffer.from(c.bgra, 'base64');
			const b = Buffer.from(base.bgra, 'base64');
			for (let i = 0; i < E * E; i++) {
				let differs = false;
				for (let ch = 0; ch < 4; ch++) differs ||= a[i * 4 + ch] !== b[i * 4 + ch];
				if (differs) ring++;
			}
		}
		expect(ring).toBe(24523);
	});

	it('draws every rotated and sheared capture within one level (exact captures and differing pixels per wrap mode)', () => {
		const tally: Record<string, [number, number]> = {};
		for (const c of captures.filter(rotated)) {
			const { px, max } = compare(c, 0);
			expect(max).toBeLessThanOrEqual(1);
			const t = (tally[WRAP_NAMES[c.wrap]] ??= [0, 0]);
			if (px === 0) t[0]++;
			t[1] += px;
		}
		expect(tally).toEqual({
			none: [10, 6],
			'clamp transparent': [10, 6],
			'clamp red': [7, 10],
			tile: [10, 6],
			'flip x': [9, 8],
			'flip y': [10, 6],
			'flip xy': [9, 8],
		});
	});

	it('draws every axis-aligned capture within three levels', () => {
		for (const c of captures.filter((q) => !rotated(q))) {
			expect(compare(c, 3).px, `${WRAP_NAMES[c.wrap]} / ${shapeOf(c)}`).toBe(0);
		}
	});
});
