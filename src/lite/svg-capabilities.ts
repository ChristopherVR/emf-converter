import type { CanvasContext, DrawState } from '../emf-types';
import type { SvgContext } from '../svg-context';

export function isSvgContext(_ctx: unknown): _ctx is SvgContext {
	return false;
}

export function applyCosmeticWidth(ctx: CanvasContext, _state: DrawState): void {
	ctx.lineWidth = 1;
}

export function canReadBack(_ctx: unknown): boolean {
	return true;
}
