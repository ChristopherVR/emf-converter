/**
 * Measures a canvas path while it is built, for `canvas-meter.ts`: how many
 * pixel rows its slanted edges cross, and the least that it covers.
 *
 * @module path-measure
 */

import { EdgeCrossings } from './edge-crossings';
import type { CanvasContext } from './emf-types';

export type Matrix = ReturnType<CanvasContext['getTransform']>;
export type Box = [left: number, top: number, right: number, bottom: number];

export interface Shape {
	/** In pixels. */
	box: Box;
	/** The least it covers of the box. */
	area: number;
}

export const areaOf = (box: Box): number => Math.max(0, box[2] - box[0]) * Math.max(0, box[3] - box[1]);

/**
 * A point outside `clip` counts as one on its edge, so that lines beside it
 * have no height or are upright.
 */
export function measurePath(matrix: () => Matrix, clip: () => Box) {
	let figures = 0;
	/** Rows that slanted edges cross. An upright one may be cancelled by another in its place. */
	let rows = 0;
	const crossings = new EdgeCrossings();
	let box: Box = [0, 0, 0, 0];
	let [x, y, x0, y0] = [0, 0, 0, 0];
	/** Of the figure being built: twice its area, and how often it turns back sideways. */
	let turn = 0;
	let way = 0;
	let turns = 0;
	let slanted = false;
	/** Whether a corner had to be brought into the clip. A slanted edge to it is another one than the real. */
	let cut = false;
	/** Of the figures so far: the largest area, and all; not a number when one could wind twice around something. */
	let largest = 0;
	let area = 0;

	/** The pixel of the last point given to {@link toPixel}: without a list, as there may be millions. */
	let atX = 0;
	let atY = 0;
	const toPixel = (px: number, py: number): void => {
		const m = matrix();
		const within = clip();
		const u = m.a * px + m.c * py + m.e;
		const v = m.b * px + m.d * py + m.f;
		atX = u < within[0] ? within[0] : u > within[2] ? within[2] : u;
		atY = v < within[1] ? within[1] : v > within[3] ? within[3] : v;
		cut ||= atX !== u || atY !== v;
	};
	const pixel = (px: number, py: number): [number, number] => {
		toPixel(px, py);
		return [atX, atY];
	};
	const reach = (toX: number, toY: number): void => {
		if (toX < box[0] || toX > box[2] || toY < box[1] || toY > box[3]) {
			box = [Math.min(box[0], toX), Math.min(box[1], toY), Math.max(box[2], toX), Math.max(box[3], toY)];
		}
	};
	const line = (toX: number, toY: number): void => {
		if (toX !== x) {
			rows += Math.abs(toY - y);
			if (way === 0 || toX > x !== way > 0) {
				turns++;
				way = toX - x;
			}
			slanted ||= toY !== y;
		}
		if (!cut) {
			crossings.add(x, y, toX, toY);
		}
		turn += x * toY - toX * y;
		x = toX;
		y = toY;
		reach(x, y);
	};
	const add = (size: number): void => {
		largest = Math.max(largest, size);
		area += size;
	};
	const close = (): void => {
		line(x0, y0);
		add(turns > 3 || (cut && slanted) ? NaN : Math.abs(turn) / 2);
		turn = way = turns = 0;
		slanted = cut = false;
	};
	const move = (px: number, py: number): void => {
		close();
		toPixel(px, py);
		x = x0 = atX;
		y = y0 = atY;
		if (figures++ === 0) {
			box = [x, y, x, y];
		}
		reach(x, y);
	};
	const lineTo = (px: number, py: number): void => {
		if (figures === 0) {
			move(px, py);
		}
		toPixel(px, py);
		line(atX, atY);
	};
	const boxOf = (l: number, t: number, w: number, h: number): Box => {
		const at = [pixel(l, t), pixel(l + w, t), pixel(l + w, t + h), pixel(l, t + h)];
		const xs = at.map((p) => p[0]);
		const ys = at.map((p) => p[1]);
		return [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)];
	};

	return {
		move,
		lineTo,
		close,
		clear(): void {
			figures = rows = turn = way = turns = largest = area = x = y = x0 = y0 = 0;
			slanted = cut = false;
			box = [0, 0, 0, 0];
			crossings.clear();
		},
		/** A curve, which is at least as long as a line from where it starts to its last point. */
		curve(...points: number[]): void {
			if (figures === 0) {
				move(points[0], points[1]);
			}
			lineTo(points[points.length - 2], points[points.length - 1]);
			turn = NaN;
		},
		rect(l: number, t: number, w: number, h: number): void {
			move(l, t);
			lineTo(l + w, t);
			lineTo(l + w, t + h);
			lineTo(l, t + h);
		},
		ellipse(cx: number, cy: number, rx: number, ry: number, turned: number, from: number, end: number): void {
			move(cx, cy);
			const [l, t, r, b] = boxOf(cx - rx, cy - ry, 2 * rx, 2 * ry);
			reach(l, t);
			reach(r, b);
			const { a, b: skewX, c: skewY, d } = matrix();
			const whole = turned === 0 && skewX === 0 && skewY === 0 && Math.abs(end - from) >= 6.28;
			rows += whole ? b - t : 0;
			add(whole ? Math.max(0, (r - l) * (b - t) - (4 - Math.PI) * rx * ry * Math.abs(a * d)) : NaN);
			cut = false;
		},
		/**
		 * The path so far. Its figures may leave each other open, so of several
		 * only what is left of the largest is sure.
		 */
		read: (): Shape & { figures: number; rows: number } => ({ box, area: Math.min(areaOf(box), Math.max(0, 2 * largest - area) || 0), figures, rows }),
		crossings: (): number => crossings.estimate(),
		/** What a `fillRect` or a picture covers. */
		rectangle(l: number, t: number, w: number, h: number): Shape {
			const at = boxOf(l, t, w, h);
			const { a, b, c, d } = matrix();
			// Turned, its corners were brought into the clip one by one: nothing is sure.
			return { box: at, area: (b === 0 && c === 0) || (a === 0 && d === 0) ? areaOf(at) : 0 };
		},
	};
}
