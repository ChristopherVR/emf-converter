/**
 * Estimates how long the canvas will take for what it is asked to draw, and
 * stops a conversion whose time limit that cannot meet.
 *
 * A canvas backend puts drawing off and then does all of it in one call that
 * nothing can interrupt. Where the pixels may be read back in between, that
 * keeps each call short (see `drawing-poll.ts`). Under a clip a read changes
 * pixels, so there the work is estimated before it is done.
 *
 * An estimate that is wrong must err towards drawing: a picture that a user
 * could have had is worse to lose than some seconds. So the figures below are
 * the least that any shape of a kind took (charts, waveforms, maps, hatching,
 * outlines, tangles), what may be hidden or cancel out is not counted, the
 * result is compared with a small drawing timed on the computer at hand, and
 * only half of it counts. A shape made to be slow can take many times longer.
 *
 * Only a conversion with a `timeoutMs` is measured.
 *
 * @module canvas-meter
 */

import type { Budget } from './abort-budget';
import { createTempCanvas, isNodeCanvasBackendReady, usingSoftwareCanvas } from './emf-canvas-helpers';
import type { CanvasContext } from './emf-types';
import { areaOf, measurePath, type Box, type Matrix, type Shape } from './path-measure';

// Milliseconds on a desktop computer of 2024.
/** Per pixel: an opaque colour, a picture, anything that is blended, and what a clip that is no rectangle adds. */
const SOLID = 3e-8;
const PICTURE = 4e-7;
const BLEND = 4e-7;
const MASKED = 2e-7;
/** Per pixel row that a slanted edge crosses: of a filled shape or a clip, of a line, and of a clip for each drawing under it. */
const FILL_ROW = 2.2e-5;
const LINE_ROW = 5e-6;
const CLIP_ROW = 8e-6;
/** `@napi-rs/canvas` computes the outline of two clips: per pair of figures, and per place where two edges cross. */
const FIGURES = 1e-5;
const CROSSING = 8e-4;

/** The part of an estimate that counts. */
const CERTAIN = 1 / 2;
/** How much faster and slower than the figures above a computer is believed to be. */
const FASTEST = 1 / 4;
const SLOWEST = 4;
/** Milliseconds that the two drawings of {@link timeSample} took there. */
const BLEND_SAMPLE_MS = 0.5;
const FAN_SAMPLE_MS = 0.57;
/** Milliseconds that have to be left for {@link timeSample}. */
const SAMPLE_MS = 25;

type Method = (...args: never[]) => unknown;
type Speed = [pixels: number, edges: number];

interface Clip extends Shape {
	/** False for a rectangle. */
	masks: boolean;
	figures: number;
	crossings: number;
	/** Milliseconds it adds to a drawing over all of it. */
	each: number;
	/** Milliseconds for its own edges, counted once something is drawn under it. */
	once: number;
	counted: boolean;
	/** The clip that it narrows. */
	under: Clip | null;
}

const meters = new WeakMap<object, () => void>();
let speed: Speed | null = null;

/** Says that the calls made on `ctx` from here to its next read will be drawn. */
export function expectRead(ctx: CanvasContext): void {
	meters.get(ctx)?.();
}

const overlap = (a: Box, b: Box): Box => [Math.max(a[0], b[0]), Math.max(a[1], b[1]), Math.min(a[2], b[2]), Math.min(a[3], b[3])];
/** The least that two shapes cover together: where their boxes meet, less all that either leaves open of its own. */
const covered = (a: Shape, b: Shape): number => Math.max(0, areaOf(overlap(a.box, b.box)) - (areaOf(a.box) - a.area) - (areaOf(b.box) - b.area));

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
	const whole: Clip = { box: [0, 0, width, height], area: width * height, masks: false, figures: 0, crossings: 0, each: 0, once: 0, counted: true, under: null };
	const combines = isNodeCanvasBackendReady();
	let needed = shown;
	/** Milliseconds put off since `since`: for pixels, and for edges. */
	let pixels = 0;
	let edges = 0;
	let since = performance.now();
	let clip = whole;
	const saved: Clip[] = [];

	let matrix: Matrix | null = null;
	const path = measurePath(
		() => (matrix ??= ctx.getTransform()),
		() => clip.box,
	);

	/** Throws when `more` milliseconds of edge work (and all that was put off) cannot be done in time. */
	const check = (more = 0): void => {
		const late = ([forPixels, forEdges]: Speed): boolean => !budget.fits(since, (pixels * forPixels + (edges + more) * forEdges) * CERTAIN);
		if (!late([SLOWEST, SLOWEST])) {
			return;
		}
		const spare = (): boolean => budget.fits(performance.now(), SAMPLE_MS);
		if (!speed && spare()) {
			speed = timeSample();
		}
		if (late(speed ?? [FASTEST, FASTEST])) {
			if (speed && spare()) {
				// The computer may have been busy the last time.
				const now = timeSample();
				speed = [Math.min(speed[0], now[0]), Math.min(speed[1], now[1])];
			}
			const [forPixels, forEdges] = speed ?? [FASTEST, FASTEST];
			budget.expect(since, (pixels * forPixels + (edges + more) * forEdges) * CERTAIN);
		}
	};
	const draw = (drawn: Shape, size: number, each: number, edge = 0): void => {
		if (each === 0) {
			return;
		}
		// What has a point that is not finite is not drawn, or not known.
		pixels += size * (each + (clip.masks ? MASKED : 0)) || 0;
		edges += edge + clip.each * Math.min(1, drawn.area / Math.max(1, areaOf(clip.box))) || 0;
		for (let at: Clip | null = clip; at && !at.counted; at = at.under) {
			edges += at.once || 0;
			at.counted = true;
		}
		if (needed) {
			check();
		}
	};
	/** Milliseconds per pixel, 0 for what is transparent. */
	const rate = (style: unknown): number => {
		const name = typeof style === 'string' ? style : '';
		const alpha = ctx.globalAlpha * (/^(rgb|hsl)a/.test(name) ? parseFloat(name.slice(name.lastIndexOf(',') + 1)) : 1);
		return !(alpha > 0) ? 0 : name && alpha === 1 && ctx.globalCompositeOperation === 'source-over' ? SOLID : BLEND;
	};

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
	hook('beginPath', path.clear);
	hook('moveTo', path.move);
	hook('closePath', path.close);
	hook('rect', path.rect);
	hook('ellipse', path.ellipse);
	hook('bezierCurveTo', path.curve);
	hook('quadraticCurveTo', path.curve);
	hook('arcTo', (x1: number, y1: number) => path.curve(x1, y1));
	hook('arc', (x: number, y: number, r: number, from: number, end: number) => path.ellipse(x, y, r, r, 0, from, end));
	// By far the most frequent call, so without lists of arguments.
	const lineTo = target.lineTo as unknown as (this: CanvasContext, x: number, y: number) => void;
	target.lineTo = ((x: number, y: number) => {
		path.lineTo(x, y);
		lineTo.call(ctx, x, y);
	}) as unknown as Method;

	hook('fill', () => {
		path.close();
		const drawn = path.read();
		draw(drawn, covered(drawn, clip), rate(ctx.fillStyle), drawn.rows * FILL_ROW);
	});
	hook('stroke', () => {
		const { a, b, c, d } = (matrix ??= ctx.getTransform());
		const { box, rows } = path.read();
		// Lines may lie on each other, so only one along the box is sure.
		const long = Math.max(box[2] - box[0], box[3] - box[1]) * ctx.lineWidth * Math.sqrt(Math.abs(a * d - b * c));
		draw({ box, area: 0 }, Math.max(0, Math.min(long, areaOf(box)) - (areaOf(clip.box) - clip.area)), rate(ctx.strokeStyle), rows * LINE_ROW);
	});
	hook('fillRect', (l: number, t: number, w: number, h: number) => {
		const drawn = path.rectangle(l, t, w, h);
		draw(drawn, covered(drawn, clip), rate(ctx.fillStyle));
	});
	hook('drawImage', (image: { width: number; height: number }, ...at: number[]) => {
		const [l, t, w = image.width, h = image.height] = at.length >= 8 ? at.slice(4) : at;
		const drawn = path.rectangle(l, t, w, h);
		draw(drawn, covered(drawn, clip), ctx.globalAlpha === 0 ? 0 : PICTURE);
	});

	hook('save', () => saved.push(clip));
	hook('restore', () => {
		clip = saved.pop() ?? clip;
	});
	hook('clip', (rule?: unknown) => {
		path.close();
		const next = path.read();
		const { box, figures, rows } = next;
		const masks = figures !== 1 || next.area < areaOf(box) * 0.999;
		const joined = areaOf(overlap(box, clip.box)) > 0 ? overlap(box, clip.box) : ([0, 0, 0, 0] as Box);
		const own: Clip = {
			box: joined,
			area: covered(next, clip),
			masks: masks || clip.masks,
			figures,
			crossings: masks ? path.crossings() : 0,
			// Filled nonzero, figures on each other may leave few edges.
			each: masks && rule === 'evenodd' ? Math.min(rows, areaOf(box)) * CLIP_ROW : 0,
			once: rows * FILL_ROW,
			counted: false,
			under: clip,
		};
		if (clip !== whole) {
			if (combines) {
				check((clip.figures + own.figures) ** 2 * FIGURES + (clip.crossings + own.crossings) * CROSSING || 0);
			}
			const part = areaOf(joined) / Math.max(1, areaOf(clip.box));
			own.figures += clip.figures * part;
			own.each = Math.max(own.each, clip.each * part);
			own.crossings = 0;
		}
		clip = own;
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

/** How much slower than the figures above this computer is, for pixels and for edges, from a few milliseconds of drawing. */
function timeSample(): Speed {
	const side = 256;
	const ctx = createTempCanvas(side, side)?.ctx;
	if (!ctx) {
		return [FASTEST, FASTEST];
	}
	const time = (draw: () => void): number => {
		draw();
		const start = performance.now();
		ctx.getImageData(0, 0, 1, 1);
		return performance.now() - start;
	};
	ctx.fillStyle = '#ffffff';
	ctx.globalCompositeOperation = 'difference';
	const blend = (): void => {
		for (let i = 0; i < 16; i++) {
			ctx.fillRect(0, 0, side, side);
		}
	};
	const fan = (): void => {
		ctx.beginPath();
		for (let i = 0; i < 40; i++) {
			ctx.lineTo(i * 6.4, i % 2 ? side : (i * 7) % 60);
		}
		ctx.fill();
	};
	// The first drawing also waits for the canvas's memory.
	time(blend);
	const [forBlend, forFan] = [blend, fan].map((draw) => Math.min(time(draw), time(draw), time(draw)));
	const limited = (factor: number): number => Math.min(Math.max(factor, FASTEST), SLOWEST);
	return [limited(forBlend / BLEND_SAMPLE_MS), limited(forFan / FAN_SAMPLE_MS)];
}
