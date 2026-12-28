/** Text in a font with a width of its own, on a canvas that measures the font. */
import { expect, it } from 'vitest';
import { stretchedPieces } from './emf-gdi-draw-text';
import type { CanvasContext, DrawState } from './emf-types';

/** A canvas whose font has letters of `em` times the font size each, 40 pixels high. */
const canvas = (em: number) => ({ measureText: (text: string) => ({ width: [...text].length * em * 40 }) }) as unknown as CanvasContext;
const state = { fontFamily: 'Some Font' } as DrawState;
const run = (em: number, letterWidth: number, dx: number) => stretchedPieces(canvas(em), state, 'Some text', Array<number>(9).fill(dx), letterWidth, 40);

it('leaves a font alone that is narrow by nature', () => {
	// Gill Sans MT Condensed: letters of 0.31 em, and the width GDI gives for them.
	expect(run(0.31, 12, 12.4)).toBeNull();
	expect(run(0.31, 12, 12.4 + 6)).toBeNull();
	expect(run(0.31, 12, 12.4 + 20)).toBeNull();
});

it('condenses spaced letters by the measure of the font', () => {
	const letters = run(0.5, 10, 30)!;
	expect(letters.map(({ piece }) => piece).join('')).toBe('Sometext');
	for (const { scale } of letters) expect(scale).toBeCloseTo(0.5, 6);
	const narrow = run(0.31, 6.2, 30)!;
	for (const { scale } of narrow) expect(scale).toBeCloseTo(0.5, 6);
});

it('fits words to the recorded advances where the canvas has a wider font', () => {
	expect(run(0.5, 12, 12.4)!.map(({ piece, scale }) => [piece, scale.toFixed(2)])).toEqual([['Some', '0.62'], ['text', '0.62']]);
});
