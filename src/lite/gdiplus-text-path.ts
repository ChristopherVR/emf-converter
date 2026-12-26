/** Lite stand-in: path text needs the TrueType engine's outlines, which the lite build leaves out. */
export type { PlacedGlyph } from '../gdiplus-text-path';

export function plusTextIsPath(): boolean {
	return false;
}

export function layoutPlusTextPath(): never {
	throw new Error('path text is not in the lite build');
}

export const plusTextPath = layoutPlusTextPath;
