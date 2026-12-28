# Limitations

The converter is tested by comparing its output pixel for pixel with what Windows itself paints for 910 test pictures. All 910 match exactly (December 2026). Narrower tests, each aimed at one feature, still find the differences below. The measurements behind each item are in [Parity notes](./parity-notes.md), and what is still being worked on is in [Outstanding work](./outstanding-work.md).

## Where output can still differ from Windows

- **GDI ClearType text.** A few small glyphs differ by a few pixels each, mostly at default quality.
- **GDI grayscale and monochrome text.** Rotated text can differ at a few small sizes and angles, by up to about 30 pixels a glyph at 9 to 14 px.
- **EMF+ (GDI+) text.** `DrawString` layout matches Windows for single-line, unrotated text under a uniform scale, with these exceptions:
  - Large smoothed text (from about 45 to 200 px, depending on the font) can differ when it is underlined, struck out, or uses a bold or italic style the font does not have.
  - Wrapped text drawn without smoothing supports horizontal alignment, but some centered and trimmed lines still differ. So can vertically aligned paragraphs, paragraphs drawn with smoothing, complex-script shaping, and rotated or non-uniformly scaled alignment.
- **EMF+ images.** Most high-quality `DrawImage` calls match to within one colour level. One case differs visibly: a rotated image reduced to about half size with half-pixel offset.
- **EMF+ path gradients.** Tiled gradients can differ by one colour level in some pixels, or slightly more on the edge of an ellipse.
- **EMF+ path gradients in enlarged units.** Where a drawing records a curved boundary in units much larger than a pixel (a circle in a unit square, say), the curve is smooth only if its edge has one colour. With several edge colours it is drawn with corners.

## Differences by design

- **Fonts.** Text matches Windows only when the metafile's fonts are passed in the `fonts` option. Without them, text is drawn by the host's canvas font engine (see [Usage](./usage.md)). GDI+ text follows Windows' arithmetic for installed fonts. Windows renders a font loaded privately (for example through a private font collection) slightly differently.
- **Playback stretch.** When Windows plays back a compatible-mode recording, it stretches recorded text by the ratio stored in the recording (about 1.0006 in the test files). Rotated text and the Segoe UI heights that react to it follow that stretch. Stretches of a few percent are not modelled: Segoe UI can hint at a different integer x size, and Georgia, Trebuchet MS and Microsoft Sans Serif follow no known rule.
- **Lossy WebP.** The lossy encoder is simple, so prefer lossless WebP (the default) for drawings. Lossy suits smooth, photo-like content.
- **PDF text without `fonts`.** Text uses the standard PDF fonts, so glyph shapes differ from the original font.
- **Condensed and widened text in SVG and PDF.** There is no font to measure, so how far to stretch the letters is worked out from the recorded advances and a table of common Windows and Office fonts. Where a program also put space between the letters, they can come out somewhat too wide or too narrow, more so with a font that is not in the table.
- **Repeating gradients in PDF.** A document can repeat gradients up to 262,144 colour stops in all. Further ones are painted once instead of repeated.
- **12-bit JPEG.** Windows refuses to decode it and draws nothing, so the converter draws nothing too.
- **Windows' own variation.** On Windows, GDI+ glyph output for a small share of glyphs changes from one process to the next. The converter reproduces one fixed state.
