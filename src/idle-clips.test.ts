import { describe, expect, it } from 'vitest';

import type { CanvasContext } from './emf-types';
import { dropIdleClips } from './idle-clips';

/** What a canvas has to remember, and with what of it each drawing was made. */
class Model {
	drawn: string[] = [];
	private state = { at: 0, clips: [] as string[], style: 0 };
	private path: string[] = [];
	private saved: Array<typeof this.state> = [];

	get fillStyle(): number {
		return this.state.style;
	}
	set fillStyle(value: number) {
		this.state.style = value;
	}
	save(_: number): void {
		this.saved.push({ ...this.state });
	}
	restore(_: number): void {
		this.state = this.saved.pop() ?? this.state;
	}
	translate(by: number): void {
		this.state.at += by;
	}
	beginPath(_: number): void {
		this.path = [];
	}
	rect(value: number): void {
		this.path.push(`rect ${value + this.state.at}`);
	}
	lineTo(value: number): void {
		this.path.push(`line ${value + this.state.at}`);
	}
	closePath(_: number): void {
		this.path.push('close');
	}
	clip(_: number): void {
		this.state.clips = [...this.state.clips, this.path.join()];
	}
	fill(_: number): void {
		this.drawn.push(JSON.stringify([this.state, this.path]));
	}
	fillRect(value: number): void {
		this.drawn.push(JSON.stringify([this.state, value]));
	}
}

/** A context that counts the calls of each method that reach it. */
function counted(): { ctx: CanvasContext; calls: Record<string, number> } {
	const calls: Record<string, number> = {};
	const names = ['save', 'restore', 'beginPath', 'rect', 'clip', 'setTransform', 'fillRect', 'getTransform'];
	const ctx = Object.fromEntries(names.map((name) => [name, () => void (calls[name] = (calls[name] ?? 0) + 1)]));
	return { ctx: ctx as unknown as CanvasContext, calls };
}

describe('dropIdleClips', () => {
	it('leaves out clips that nothing is drawn under', () => {
		const { ctx, calls } = counted();
		dropIdleClips(ctx);
		const clipTo = (shapes: number): void => {
			ctx.save();
			for (let i = 0; i < shapes; i++) {
				ctx.beginPath();
				ctx.rect(i, i, 100, 100);
				ctx.clip();
			}
		};
		for (let shapes = 1; shapes <= 500; shapes++) {
			clipTo(shapes);
			ctx.restore();
			ctx.save();
		}
		clipTo(3);
		ctx.fillRect(0, 0, 9, 9);
		expect(calls).toEqual({ save: 501, beginPath: 3, rect: 3, clip: 3, fillRect: 1 });
	});

	it('draws the same as without it', () => {
		let seed = 11;
		const next = (n: number): number => ((seed = (Math.imul(seed, 1103515245) + 12345) & 0x7fffffff) >> 8) % n;
		const names = ['save', 'save', 'save', 'restore', 'restore', 'restore', 'beginPath', 'rect', 'lineTo', 'closePath', 'clip', 'clip', 'translate', 'fillStyle', 'fill', 'fillRect'] as const;
		for (let round = 0; round < 3000; round++) {
			const steps = Array.from({ length: 60 }, () => [names[next(names.length)], next(100)] as const);
			const [plain, dropped] = [new Model(), new Model()];
			dropIdleClips(dropped as unknown as CanvasContext);
			for (const ctx of [plain, dropped]) {
				for (const [name, value] of steps) {
					if (name === 'fillStyle') {
						ctx.fillStyle = value;
					} else {
						ctx[name](value);
					}
				}
				ctx.fill(0);
			}
			expect(dropped.drawn).toEqual(plain.drawn);
		}
	});
});
