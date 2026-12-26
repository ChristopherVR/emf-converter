import { readFileSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import { pathGradientSampler } from './emf-plus-exact-fill';
import { rotateWorldTransform } from './emf-plus-state-handlers';
import type { EmfPlusPathGradientShape, TransformMatrix } from './emf-types';

/**
 * Tiled path gradients under a rotation, shear or scale of the brush or the world (`PathGradientTileRotateProbe.cs`,
 * `path-gradient-tile-rotations.json.gz`): the white-to-black rectangles of `path-gradient-tiles` (40 x 30 at (20, 15),
 * 40.5 x 30.25 at (20.5, 15.5), 24 x 24 at (20.3, 15.7)) in Tile and TileFlipX over a 200 x 160 canvas, through a brush
 * rotation of 10, 30, 45, 90 and -20 degrees, a brush shear, a brush scale of 1.5 with a rotation of 30 degrees and a world
 * rotation of 30 and 90 degrees (192,000 pixels per transform).
 *
 * Native renders the unturned gradient into a bitmap the size of the tile's device bounds and draws that bitmap through the
 * brush and world matrices with a bilinear filter (`tileBitmapSampler`): every pixel is within one level.
 */
interface Capture {
	name: string;
	kind: string;
	wrap: number;
	w: number;
	h: number;
	bounds: [number, number, number, number];
	ra: string;
}

const captures: Capture[] = JSON.parse(gunzipSync(readFileSync(new URL('./__fixtures__/gdi/path-gradient-tile-rotations.json.gz', import.meta.url))).toString());

const IDENTITY: TransformMatrix = [1, 0, 0, 1, 0, 0];
/** The float32 matrix `RotateTransform` makes; at 90 degrees its residue decides on which side of a half pixel a tile's edge falls. */
const rotation = (degrees: number): TransformMatrix => rotateWorldTransform(IDENTITY, degrees, false);
const kinds: Record<string, { brush: TransformMatrix | null; world: TransformMatrix }> = {
	brot10: { brush: rotation(10), world: IDENTITY },
	brot30: { brush: rotation(30), world: IDENTITY },
	brot45: { brush: rotation(45), world: IDENTITY },
	brot90: { brush: rotation(90), world: IDENTITY },
	'brot-20': { brush: rotation(-20), world: IDENTITY },
	bshear: { brush: [1, 0, 0.3, 1, 0, 0], world: IDENTITY },
	bscalerot: { brush: rotation(30).map((v, i) => (i < 4 ? v * 1.5 : v)) as TransformMatrix, world: IDENTITY },
	wrot30: { brush: null, world: rotation(30) },
	wrot90: { brush: null, world: rotation(90) },
};
const wraps = ['tile', 'tile-flip-x', 'tile-flip-y', 'tile-flip-xy'] as const;

function shapeOf(c: Capture, transform: TransformMatrix | null): EmfPlusPathGradientShape {
	const [x, y, w, h] = c.bounds;
	return {
		boundary: [{ x, y }, { x: x + w, y }, { x: x + w, y: y + h }, { x, y: y + h }],
		center: { x: x + w / 2, y: y + h / 2 },
		centerArgb: 0xffffffff,
		boundaryArgb: [0xff000000, 0xff000000, 0xff000000, 0xff000000],
		focus: null,
		blend: null,
		preset: null,
		transform,
	};
}

describe('tiled path gradients under a rotation', () => {
	it('draws every transform within one level', () => {
		// [pixels, exact floor] per transform, over 6 captures each.
		const expected: Record<string, [number, number]> = {
			brot10: [192000, 191923],
			brot30: [192000, 191955],
			brot45: [192000, 191976],
			brot90: [192000, 192000],
			'brot-20': [192000, 191913],
			bshear: [192000, 191992],
			bscalerot: [192000, 191746],
			wrot30: [192000, 191973],
			wrot90: [192000, 192000],
		};
		const totals: Record<string, [number, number, number]> = {};
		for (const c of captures) {
			const km = kinds[c.kind];
			const sampler = pathGradientSampler(shapeOf(c, km.brush), wraps[c.wrap], km.world);
			const rgba = new Uint8ClampedArray(c.w * c.h * 4);
			sampler?.(0, 0, c.w, c.h, rgba);
			const native = Buffer.from(c.ra, 'base64');
			const t = (totals[c.kind] ??= [0, 0, 0]);
			for (let p = 0; p < c.w * c.h; p++) {
				if (native[p * 2 + 1] === 0) continue;
				t[0]++;
				const d = Math.abs(rgba[p * 4] - native[p * 2]);
				if (rgba[p * 4 + 3] && d === 0) t[1]++;
				if (rgba[p * 4 + 3] && d <= 1) t[2]++;
			}
		}
		expect(Object.keys(totals).sort()).toEqual(Object.keys(expected).sort());
		for (const [kind, [pixels, exact]] of Object.entries(expected)) {
			expect(totals[kind][0], kind).toBe(pixels);
			expect(totals[kind][1], kind).toBeGreaterThanOrEqual(exact);
			expect(totals[kind][2], kind).toBe(pixels);
		}
	});
});
