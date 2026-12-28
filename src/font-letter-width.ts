/**
 * How far a LOGFONT with a width of its own (`lfWidth`) stretches its letters, for SVG output, which has no font to measure.
 *
 * @module font-letter-width
 */

import type { DrawState } from './emf-types';

/** The average letter of an ordinary font, in ems, for a font that is not in the table. */
const AVERAGE_LETTER = 0.45;

/** `tmAveCharWidth` at 1000 pixels per em, regular and (where it differs) bold, as `GetTextMetricsW` reports it. */
const WIDTHS = new Map(
	(
		'agency fb 316 342,arial 441 479,arial black 552,arial narrow 362 392,bahnschrift 571,bahnschrift condensed 571,' +
		'bernard mt condensed 387,bodoni mt condensed 284 336,book antiqua 445 459,bookman old style 492 527,brush script mt 319,' +
		'calibri 521 536,calibri light 520,cambria 615 600,candara 521,century 464,century gothic 486,comic sans ms 468 495,' +
		'consolas 550,constantia 542 574,corbel 529 552,courier new 600,edwardian script itc 255,franklin gothic book 421,' +
		'franklin gothic demi cond 375,franklin gothic medium 429,franklin gothic medium cond 361,freestyle script 258,' +
		'french script mt 279,garamond 387 422,georgia 440 513,gill sans mt 407 467,gill sans mt condensed 304,' +
		'gill sans mt ext condensed bold 229,gloucester mt extra condensed 276,haettenschweiler 312,helvetica 441 479,impact 597,' +
		'juice itc 292,kunstler script 246,lucida console 603,lucida sans unicode 490,microsoft sans serif 440,niagara engraved 237,' +
		'niagara solid 237,onyx 239,palace script mt 224,palatino linotype 445 459,perpetua 360 426,playbill 246,rage italic 352,' +
		'rockwell condensed 335 414,segoe ui 539 590,segoe ui light 527,segoe ui semibold 565,symbol 600,tahoma 444 506,' +
		'times new roman 401 427,trebuchet ms 454 474,tw cen mt 399 420,tw cen mt condensed 301 354,verdana 508 568,vivaldi 295,' +
		'webdings 971,wingdings 890'
	)
		.split(',')
		.map((entry) => {
			const [, face, regular, bold = regular] = /^(.+?) (\d+)(?: (\d+))?$/.exec(entry)!;
			return [face, [Number(regular) / 1000, Number(bold) / 1000]] as const;
		}),
);

/** Scripts that Windows takes from another font than the one named. */
const OTHER_FONT = /[\u0590-\u1fff\u2e80-\udfff\uf900-\uffff]/;

/**
 * How far letters are stretched whose average shall be `letterWidth` pixels wide in a font of `size` pixels: 1 at the font's
 * natural width, which a program often writes out. The second number is what to compare the room of a text with, by the
 * rough measure of a text that SVG output has.
 */
export function letterScales(
	state: Pick<DrawState, 'fontFamily' | 'fontWeight' | 'fontHeight' | 'fontDetails'>,
	text: string,
	letterWidth: number,
	size: number,
): [scale: number, room: number] {
	const ordinary = letterWidth / (AVERAGE_LETTER * size);
	const average = WIDTHS.get(state.fontFamily.trim().toLowerCase())?.[state.fontWeight >= 600 ? 1 : 0];
	if (!average) {
		return [ordinary, ordinary];
	}
	const scale = letterWidth / (average * size);
	// `lfWidth` is a whole number of units, and `size` is a guess where the LOGFONT gives the height of the line.
	const exact = Math.max(state.fontHeight < 0 ? 0.03 : 0.1, (0.6 * scale) / Math.abs(state.fontDetails!.width));
	return Math.abs(scale - 1) < exact && !OTHER_FONT.test(text) ? [1, 1] : [scale, Math.min(scale, ordinary)];
}
