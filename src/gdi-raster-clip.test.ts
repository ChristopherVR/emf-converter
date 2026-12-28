/**
 * The clipped forms of the GDI rasterisers against the unclipped ones: what
 * lies in the box, and where a dash pattern stands after it, is the same.
 */
import { describe, expect, it, vi } from 'vitest';

import { Budget, runSync } from './abort-budget';
import { cosmeticLine, fillPolygonSpans, flattenBezier, GdiRasterPath, SpanList, strokeCosmetic, type DeviceBox } from './gdi-raster';

const BOX: DeviceBox = { x0: 10, y0: 20, x1: 70, y1: 60 };
const inside = (x: number, y: number) => x >= BOX.x0 && x < BOX.x1 && y >= BOX.y0 && y < BOX.y1;

let seed = 11;
const random = (from: number, to: number) => from + (((seed = (Math.imul(seed, 1103515245) + 12345) & 0x7fffffff) >> 8) % (to - from));

/** The pixels of `spans` in the box, as `x,y` strings. */
function pixels(spans: SpanList): Set<string> {
	const out = new Set<string>();
	for (let i = 0; i < spans.length * 3; i += 3) {
		for (let x = spans.data[i + 1]; x < spans.data[i + 2]; x++) {
			if (inside(x, spans.data[i])) {
				out.add(`${x},${spans.data[i]}`);
			}
		}
	}
	return out;
}

describe('cosmeticLine with a clip box', () => {
	it('plots the same pixels in the box and counts all others', () => {
		for (let i = 0; i < 3000; i++) {
			const [x0, y0] = [random(-3000, 4000), random(-3000, 4000)];
			let [x1, y1] = [random(-3000, 4000), random(-3000, 4000)];
			if (i % 5 === 0) {
				y1 = y0 + (i % 2 ? x1 - x0 : x0 - x1);
			} else if (i % 7 === 0) {
				[x1, y1] = i % 2 ? [x0, y1] : [x1, y0];
			}
			const all: string[] = [];
			const some: string[] = [];
			let skipped = 0;
			let before = 0;
			let first = -1;
			cosmeticLine(x0, y0, x1, y1, (x, y) => all.push(`${x},${y}`));
			cosmeticLine(
				x0,
				y0,
				x1,
				y1,
				(x, y) => {
					if (first < 0 && inside(x, y)) {
						first = before;
					}
					before++;
					some.push(`${x},${y}`);
				},
				BOX,
				(n) => {
					skipped += n;
					before += n;
				},
			);
			const where = `${x0},${y0} to ${x1},${y1}`;
			const visible = all.filter((p) => inside(...(p.split(',').map(Number) as [number, number])));
			expect(some.filter((p) => inside(...(p.split(',').map(Number) as [number, number]))), where).toEqual(visible);
			expect(some.length + skipped, where).toBe(all.length);
			if (visible.length) {
				expect(first, where).toBe(all.indexOf(visible[0]));
			}
		}
	});

	it('keeps the dash pattern in place', () => {
		for (let i = 0; i < 200; i++) {
			const path = new GdiRasterPath();
			path.moveTo(random(-3000, 4000), random(-3000, 4000));
			for (let k = 0; k < 5; k++) {
				path.lineTo(random(-3000, 4000), random(-3000, 4000));
			}
			const run = (clip?: DeviceBox) => {
				const on = new SpanList();
				const off = new SpanList();
				const style = { pos: 3 };
				strokeCosmetic(path, on, off, [9, 5, 2, 5], style, clip);
				return [pixels(on), pixels(off), style.pos % 21];
			};
			expect(run(BOX)).toEqual(run());
		}
	});
});

describe('fillPolygonSpans with a clip box', () => {
	it.each([true, false])('covers the same pixels in the box (winding %s)', (winding) => {
		for (let i = 0; i < 150; i++) {
			const polys = Array.from({ length: 1 + (i % 3) }, () => Array.from({ length: 6 + 2 * random(0, 40) }, () => random(-2000, 3000)));
			expect(pixels(fillPolygonSpans(polys, winding, new SpanList(), BOX))).toEqual(pixels(fillPolygonSpans(polys, winding)));
		}
	});

	it('agrees with the crossing test of every pixel centre', () => {
		for (let i = 0; i < 20; i++) {
			const poly = Array.from({ length: 60 }, () => random(-500, 1800));
			const filled = pixels(fillPolygonSpans([poly], false, new SpanList(), BOX));
			for (let y = BOX.y0; y < BOX.y1; y++) {
				for (let x = BOX.x0; x < BOX.x1; x++) {
					let odd = false;
					for (let k = 0; k < poly.length; k += 2) {
						const [xa, ya] = [poly[k], poly[k + 1]];
						const [xb, yb] = [poly[(k + 2) % poly.length], poly[(k + 3) % poly.length]];
						if (ya <= y * 16 !== yb <= y * 16 && xa + ((y * 16 - ya) * (xb - xa)) / (yb - ya) <= x * 16) {
							odd = !odd;
						}
					}
					expect(filled.has(`${x},${y}`), `${x},${y} of polygon ${i}`).toBe(odd);
				}
			}
		}
	});
});

describe('SpanList', () => {
	it('hands a full list over in parts', () => {
		const parts: number[] = [];
		const list = new SpanList((s) => parts.push(s.length), 1000);
		for (let y = 0; y < 2500; y++) {
			list.add(y, 0, 4);
		}
		expect(parts).toEqual([1000, 1000]);
		expect(list.length).toBe(500);
		expect(list.data[0]).toBe(2000);
	});

	it('is left empty, with a warning, when it is full and cannot', () => {
		const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
		const list = new SpanList(undefined, 100);
		for (let y = 0; y < 300; y++) {
			list.add(y, 0, 4);
		}
		expect([list.overflow, list.length, warn.mock.calls.length]).toEqual([true, 0, 1]);
		warn.mockRestore();
	});
});

it('flattening a curve looks at the time limit', () => {
	const budget = new Budget({ timeoutMs: 0 });
	const end = performance.now() + 5;
	while (performance.now() < end);
	const out: number[] = [];
	expect(() => runSync(budget, () => flattenBezier(0, 0, 1e9, 9e8, -8e8, 1e9, 1e9, 0, out))).toThrow(expect.objectContaining({ name: 'TimeoutError' }));
	expect(out.length).toBeLessThan(5000);
});
