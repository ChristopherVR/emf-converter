/** Lite stand-in: DrawString lines are laid out only for the TrueType engine, which the lite build leaves out. */
export const STRING_FORMAT_NO_WRAP = 0x1000;
export const STRING_FORMAT_LINE_LIMIT = 0x2000;
export const STRING_FORMAT_NO_CLIP = 0x4000;

export function layoutPlusLines(): never {
	throw new Error('DrawString layout is not in the lite build');
}

export const trimPlusLines = layoutPlusLines;
