/**
 * How many edges of a path cross each other, from a random part of them.
 *
 * `@napi-rs/canvas` computes the outline of two clips together, which takes
 * time for every crossing. A browser does not, so the lite build leaves this
 * out (`lite/edge-crossings.ts`).
 *
 * @module edge-crossings
 */

import { isNodeCanvasBackendReady } from './emf-canvas-helpers';

/** Edges that are kept, and the pairs of them looked at. */
const KEPT = 512;
const PAIRS = 4000;

export class EdgeCrossings {
	private readonly used = isNodeCanvasBackendReady();
	private count = 0;
	private kept: number[][] = [];
	private mask = 0;

	clear(): void {
		if (this.count > 0) {
			this.count = this.mask = 0;
			this.kept = [];
		}
	}

	add(x: number, y: number, toX: number, toY: number): void {
		if (!this.used || (toX === x && toY === y)) {
			return;
		}
		// A random part, so that no pattern in the edges can mislead.
		const chance = Math.imul(++this.count, 0x9e3779b1) >>> 12;
		if ((chance & this.mask) === 0) {
			this.kept.push([x, y, toX, toY, chance]);
			if (this.kept.length > KEPT) {
				this.mask = 2 * this.mask + 1;
				this.kept = this.kept.filter((edge) => (edge[4] & this.mask) === 0);
			}
		}
	}

	/** 0 when only a few of them do. */
	estimate(): number {
		const { kept, count } = this;
		let found = 0;
		if (kept.length > 20) {
			for (let i = 0; i < PAIRS; i++) {
				const [a, b, c, d] = kept[(i * 7919) % kept.length];
				const [e, f, g, h] = kept[(Math.imul(i + 1, 0x9e3779b1) >>> 8) % kept.length];
				const side = (px: number, py: number): number => (c - a) * (py - b) - (d - b) * (px - a);
				const other = (px: number, py: number): number => (g - e) * (py - f) - (h - f) * (px - e);
				if (side(e, f) * side(g, h) < 0 && other(a, b) * other(c, d) < 0) {
					found++;
				}
			}
		}
		return found < 40 ? 0 : (found / PAIRS) * (count ** 2 / 2);
	}
}
