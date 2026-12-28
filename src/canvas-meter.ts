/**
 * Estimates how long the canvas will take for what it is asked to draw, and
 * stops a conversion whose time limit that cannot meet.
 *
 * A canvas backend puts drawing off and then does all of it in one call that
 * nothing can interrupt. Where the pixels may be read back in between, that
 * keeps each call short (see `drawing-poll.ts`). Under a clip a read changes
 * pixels, so there the work is estimated before it is done: the pixels
 * covered, the rows its edges cross, and the figures that a clip is combined
 * from. The estimates are meant to be low, are compared with a small drawing
 * timed on the computer at hand, and count for half, so that a drawing which
 * could still finish in time is not stopped.
 *
 * Only a conversion with a `timeoutMs` is measured.
 *
 * @module canvas-meter
 */

import type { Budget } from './abort-budget';
import { createTempCanvas, isNodeCanvasBackendReady, usingSoftwareCanvas } from './emf-canvas-helpers';
import type { CanvasContext } from './emf-types';

// Milliseconds on a desktop computer of 2024.
/** Per pixel: an opaque colour, a picture, anything that is blended. */
const SOLID = 4e-8;
const PICTURE = 1.5e-7;
const BLEND = 5e-7;
/** Per pixel row that an edge crosses, and past {@link BUSY} edges on a row. */
const ROW = 6e-5;
const BUSY_ROW = 4e-5;
const BUSY = 20;
/** Upright edges on a row that take no time worth counting (a rectangle has two). */
const UPRIGHT = 8;
/** Per pair of edges on one row, filled even-odd: each part between two of them is painted by itself. */
const PARTS = 1e-6;
/** For each drawing under a clip that is not a rectangle: per pixel, and per edge row of the clip. */
const MASKED = 2e-7;
const CLIPPED = 1e-5;
const CLIPPED_PARTS = 4e-5;
/** `@napi-rs/canvas` computes the outline of two clips: per pair of figures, per pair of one of each that may overlap, and per crossing of two edges. */
const FIGURES = 2.5e-5;
const OVERLAPS = 8e-4;
const CROSSING = 4e-3;

/** The part of an estimate that counts. */
const CERTAIN = 1 / 2;

type Method = (...args: never[]) => unknown;

interface Clip {
	/** Device box. */
	box: Box;
	figures: number;
	/** Length of the edges that are not rectangles. */
	length: number;
	/** Milliseconds it adds to a drawing over all of its height. */
	each: number;
}
type Matrix = ReturnType<CanvasContext['getTransform']>;
type Box = [left: number, top: number, right: number, bottom: number];

const meters = new WeakMap<object, () => void>();

/** Says that the calls made on `ctx` from here to its next read will be drawn. */
export function expectRead(ctx: CanvasContext): void {
	meters.get(ctx)?.();
}

/**
 * Measures the calls made on `ctx`, a new raster canvas. With `shown` every
 * one of them ends up in the output; without it, only those made for a read
 * are sure to be drawn ({@link expectRead}).
 */
export function meterCanvas(ctx: CanvasContext, budget: Budget, shown: boolean): void {
	if (usingSoftwareCanvas()) {
		// Draws at once, and looks at the clock itself.
		return;
	}
	const target = ctx as unknown as Record<string, Method>;
	const { width, height } = ctx.canvas as { width: number; height: number };
	const combines = isNodeCanvasBackendReady();
	let needed = shown;
	/** Milliseconds put off since `since`: for pixels, and for edges. */
	let pixels = 0;
	let edges = 0;
	let since = performance.now();
	let draws = 0;
	let speed: [pixels: number, edges: number] | undefined;
	let clip: Clip | null = null;
	const saved: Array<[clip: Clip | null, pixels: number, edges: number, draws: number]> = [];

	// The current path in pixels, only as far as it is over the canvas: a corner far outside must not dilute the rest.
	let figures = 0;
	let rects = 0;
	let across = 0;
	let down = 0;
	let upright = 0;
	let area = 0;
	let turn = 0;
	let box: Box = [Infinity, Infinity, -Infinity, -Infinity];
	let [x, y, x0, y0] = [0, 0, 0, 0];
	let matrix: Matrix | null = null;

	const within = (v: number, limit: number): number => Math.min(Math.max(v, 0), limit);
	/** The pixel of a point, brought to the nearest edge of the canvas when it is outside. */
	const pixel = (px: number, py: number): [number, number] => {
		const m = (matrix ??= ctx.getTransform());
		return [within(m.a * px + m.c * py + m.e, width), within(m.b * px + m.d * py + m.f, height)];
	};
	const reach = (px: number, py: number): void => {
		box = [Math.min(box[0], px), Math.min(box[1], py), Math.max(box[2], px), Math.max(box[3], py)];
	};
	const line = (toX: number, toY: number): void => {
		across += Math.abs(toX - x);
		if (toX === x) {
			upright += Math.abs(toY - y);
		} else {
			down += Math.abs(toY - y);
		}
		turn += x * toY - toX * y;
		x = toX;
		y = toY;
	};
	const close = (): void => {
		line(x0, y0);
		area += Math.abs(turn) / 2;
		turn = 0;
	};
	const move = (toX: number, toY: number): void => {
		close();
		figures++;
		[x, y] = pixel(toX, toY);
		[x0, y0] = [x, y];
		reach(x, y);
	};
	const to = (...points: number[]): void => {
		for (let i = 0; i + 1 < points.length; i += 2) {
			if (figures === 0) {
				move(points[i], points[i + 1]);
			}
			line(...pixel(points[i], points[i + 1]));
			reach(x, y);
		}
	};
	/** The box of a rectangle in pixels. */
	const boxOf = (l: number, t: number, w: number, h: number): Box => {
		const at = [pixel(l, t), pixel(l + w, t), pixel(l + w, t + h), pixel(l, t + h)];
		const xs = at.map((p) => p[0]);
		const ys = at.map((p) => p[1]);
		return [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)];
	};
	const round = (cx: number, cy: number, rx: number, ry: number, from: number, end: number): void => {
		const part = Math.min(1, Math.abs(end - from) / (2 * Math.PI));
		const [l, t, r, b] = boxOf(cx - rx, cy - ry, 2 * rx, 2 * ry);
		figures++;
		across += 2 * (r - l) * part;
		down += 2 * (b - t) * part;
		area += (Math.PI / 4) * (r - l) * (b - t) * part;
		reach(l, t);
		reach(r, b);
	};

	/** What of the path (or of the box `whole`) the clip lets through. */
	const measure = (whole = box, size = area): { box: Box; rows: number; area: number; length: number; part: number } => {
		const limit = clip ? clip.box : [0, 0, width, height];
		const seen: Box = [Math.max(whole[0], limit[0]), Math.max(whole[1], limit[1]), Math.min(whole[2], limit[2]), Math.min(whole[3], limit[3])];
		const wide = Math.max(0, seen[2] - seen[0]);
		const high = Math.max(0, seen[3] - seen[1]);
		if (!(wide > 0 && high > 0)) {
			return { box: [0, 0, 0, 0], rows: 0, area: 0, length: 0, part: 0 };
		}
		const partX = wide / (whole[2] - whole[0]);
		const partY = high / (whole[3] - whole[1]);
		const rows = down * partY + Math.max(0, upright * partY - UPRIGHT * high);
		return {
			box: seen,
			rows,
			area: Math.min(wide * high, size * partX * partY),
			length: Math.hypot(rows, across * partX),
			part: partX * partY,
		};
	};
	/** The same for a rectangle that is not a path. */
	const measureRect = (l: number, t: number, w: number, h: number): ReturnType<typeof measure> => {
		const whole = boxOf(l, t, w, h);
		const { a, b, c, d } = matrix as Matrix;
		return measure(whole, Math.min((whole[2] - whole[0]) * (whole[3] - whole[1]), Math.abs(w * h * (a * d - b * c))));
	};
	/** Milliseconds to find what is inside edges that cross `rows` rows of a box `high` pixels high. */
	const scan = (rows: number, high: number, rule: unknown): number => {
		const few = Math.min(rows, BUSY * high);
		return rows === 0 ? 0 : few * ROW + (rows - few) * BUSY_ROW + (rule === 'evenodd' ? (rows * rows * PARTS) / high : 0);
	};

	/** Throws when `more` milliseconds of edge work (and all that was put off) cannot be done in time. */
	const check = (more = 0): void => {
		// Only work that could be too much on a computer four times slower is looked at closely.
		if (!budget.fits(since, (pixels + edges + more) * 4)) {
			speed ??= timeSample(width, height);
			budget.expect(since, (pixels * speed[0] + (edges + more) * speed[1]) * CERTAIN);
		}
	};
	const draw = (seen: Box, size: number, each: number, edge = 0): void => {
		draws++;
		pixels += size * each;
		edges += edge;
		if (clip && clip.each > 0) {
			pixels += size * MASKED;
			edges += (clip.each * (seen[3] - seen[1])) / Math.max(1, clip.box[3] - clip.box[1]);
		}
		if (needed) {
			check();
		}
	};
	const rate = (style: unknown): number =>
		ctx.globalCompositeOperation === 'source-over' && ctx.globalAlpha === 1 && typeof style === 'string' && !/^(rgba|hsla)/.test(style) ? SOLID : BLEND;

	/** Runs `before` with the arguments of each call of `name`. */
	const hook = (name: string, before: (...args: never[]) => void): void => {
		const method = target[name];
		if (typeof method === 'function') {
			target[name] = (...args: never[]) => {
				before(...args);
				return method.apply(ctx, args);
			};
		}
	};

	for (const name of ['setTransform', 'transform', 'resetTransform', 'translate', 'scale', 'rotate', 'restore']) {
		hook(name, () => {
			matrix = null;
		});
	}
	hook('beginPath', () => {
		[figures, rects, across, down, upright, area, turn, x, y, x0, y0] = [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0];
		box = [Infinity, Infinity, -Infinity, -Infinity];
	});
	hook('moveTo', move);
	hook('lineTo', to);
	hook('bezierCurveTo', to);
	hook('quadraticCurveTo', to);
	hook('arcTo', (x1: number, y1: number, x2: number, y2: number) => to(x1, y1, x2, y2));
	hook('closePath', close);
	hook('rect', (l: number, t: number, w: number, h: number) => {
		move(l, t);
		rects++;
		line(...pixel(l + w, t));
		reach(x, y);
		line(...pixel(l + w, t + h));
		reach(x, y);
		line(...pixel(l, t + h));
		reach(x, y);
	});
	hook('ellipse', (cx: number, cy: number, rx: number, ry: number, _turned: number, from: number, end: number) => round(cx, cy, rx, ry, from, end));
	hook('arc', (cx: number, cy: number, r: number, from: number, end: number) => round(cx, cy, r, r, from, end));

	hook('fill', (rule?: unknown) => {
		close();
		const m = measure();
		draw(m.box, m.area, rate(ctx.fillStyle), scan(m.rows, m.box[3] - m.box[1], rule));
	});
	hook('stroke', () => {
		const m = measure();
		const { a, b, c, d } = (matrix ??= ctx.getTransform());
		draw(m.box, m.length * ctx.lineWidth * Math.sqrt(Math.abs(a * d - b * c)), rate(ctx.strokeStyle), scan(2 * m.rows, m.box[3] - m.box[1], ''));
	});
	hook('fillRect', (l: number, t: number, w: number, h: number) => {
		const m = measureRect(l, t, w, h);
		draw(m.box, m.area, rate(ctx.fillStyle));
	});
	hook('drawImage', (image: { width: number; height: number }, ...at: number[]) => {
		const [l, t, w = image.width, h = image.height] = at.length >= 8 ? at.slice(4) : at;
		const m = measureRect(l, t, w, h);
		draw(m.box, m.area, ctx.globalCompositeOperation === 'source-over' ? PICTURE : BLEND);
	});

	hook('save', () => saved.push([clip, pixels, edges, draws]));
	hook('restore', () => {
		const last = saved.pop();
		if (last) {
			clip = last[0];
			// A clip that nothing is drawn under costs nothing.
			if (draws === last[3]) {
				[, pixels, edges] = last;
			}
		}
	});
	hook('clip', (rule?: unknown) => {
		close();
		const m = measure();
		const high = m.box[3] - m.box[1];
		const next: Clip = {
			box: m.box,
			figures: figures * m.part,
			length: rects === figures ? 0 : m.length,
			each: rects === 1 && figures === 1 ? 0 : m.rows * (rule === 'evenodd' ? CLIPPED_PARTS : CLIPPED),
		};
		if (clip) {
			const size = Math.max(1, (clip.box[2] - clip.box[0]) * (clip.box[3] - clip.box[1]));
			const kept = ((m.box[2] - m.box[0]) * high) / size;
			if (combines) {
				const crossings = (clip.length + next.length) ** 2 / (Math.PI * size);
				check((clip.figures + figures) ** 2 * FIGURES + clip.figures * kept * figures * m.part * OVERLAPS + crossings * CROSSING);
			}
			next.figures += clip.figures * kept;
			next.length += clip.length * kept;
			next.each = Math.max(next.each, clip.each * kept);
		}
		clip = next;
		edges += scan(m.rows, high, rule);
	});

	const read = target.getImageData;
	target.getImageData = (...args: never[]) => {
		needed = true;
		check();
		const image = read.apply(ctx, args);
		[pixels, edges, since, needed] = [0, 0, performance.now(), shown];
		return image;
	};
	meters.set(ctx, () => {
		needed = true;
	});
}

/** How much slower than the figures above this computer is, on a canvas of this size: for pixels, and for edges. */
function timeSample(width: number, height: number): [pixels: number, edges: number] {
	const ctx = createTempCanvas(Math.min(width, 2048), Math.min(height, 2048))?.ctx;
	if (!ctx) {
		return [1, 1];
	}
	const [w, h] = [ctx.canvas.width, ctx.canvas.height];
	const time = (draw: () => void): number => {
		draw();
		const start = performance.now();
		ctx.getImageData(0, 0, 1, 1);
		return performance.now() - start;
	};
	ctx.fillStyle = '#ffffff';
	ctx.globalCompositeOperation = 'difference';
	const blend = (): void => {
		for (let i = 0; i < 4; i++) {
			ctx.fillRect(0, 0, w, h);
		}
	};
	const tangle = (): void => {
		ctx.beginPath();
		for (let i = 0; i < 300; i++) {
			ctx.lineTo(((i * 197) % 512) * (w / 512), ((i * 311) % 512) * (h / 512));
		}
		ctx.fill('evenodd');
	};
	// The first drawing also waits for the canvas's memory.
	time(blend);
	const best = [blend, tangle].map((draw) => Math.min(time(draw), time(draw), time(draw)));
	return [best[0] / (4 * w * h * BLEND), best[1] / 45];
}
