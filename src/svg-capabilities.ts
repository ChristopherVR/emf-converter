import type { CanvasContext, DrawState } from './emf-types';
import type { SvgContext } from './svg-context';

export const SVG_CONTEXT = Symbol('SvgContext');
const PS_NULL = 5;

export function isSvgContext(ctx: unknown): ctx is SvgContext {
	return typeof ctx === 'object' && ctx !== null && SVG_CONTEXT in ctx;
}

/** A pen recorded with width zero stays a pixel wide when the SVG is enlarged. */
export function applyCosmeticWidth(ctx: CanvasContext, state: DrawState): void {
	if (state.penWidth === 0 && state.penStyle !== PS_NULL && isSvgContext(ctx)) {
		ctx.setHairline();
	} else {
		ctx.lineWidth = 1;
	}
}

export function canReadBack(ctx: unknown): boolean {
	return !isSvgContext(ctx) || ctx.canReadPixels;
}
