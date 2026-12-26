# Limitations

The converter is tested by comparing its output pixel for pixel with what Windows itself paints for 910 test pictures. All 910 match exactly (December 2026). Narrower tests, each aimed at one feature, still find the differences below. The measurements behind each item are in [Parity notes](./parity-notes.md), and what is still being worked on is in [Outstanding work](./outstanding-work.md).

## Where output can still differ from Windows

- **GDI ClearType text.** A few small glyphs differ by a few pixels each, mostly at default quality.
- **GDI grayscale and monochrome text.** Rotated text can differ at a few small sizes and angles, by up to about 30 pixels a glyph at 9 to 14 px.
- **EMF+ (GDI+) text.** `DrawString` layout matches Windows for single-line, unrotated text under a uniform scale, with these exceptions:
  - Courier New drawn without smoothing can place letters a pixel off at most sizes.
  - Smoothed text from about 74 px up can sit 1 to 2 pixels off, with slightly different edges.
  - Wrapped text drawn without smoothing supports horizontal alignment, but some centered and trimmed lines still differ. So can vertically aligned paragraphs, paragraphs drawn with smoothing, complex-script shaping, and rotated or non-uniformly scaled alignment.
- **EMF+ images.** Most high-quality `DrawImage` calls match to within one colour level. Two cases differ visibly: a rotated or sheared image with a wrap mode, along its edges, and a rotated image reduced to about half size with half-pixel offset.
- **EMF+ path gradients.** Tiled gradients under a rotation or shear are only approximate: most pixels are within two colour levels, but the creases between tiles can differ by more. Unrotated tiles can differ by one level in a few pixels, or slightly more on the edge of an ellipse.

## Differences by design

- **Fonts.** Text matches Windows only when the metafile's fonts are passed in the `fonts` option. Without them, text is drawn by the host's canvas font engine (see [Usage](./usage.md)). GDI+ text follows Windows' arithmetic for installed fonts. Windows renders a font loaded privately (for example through a private font collection) slightly differently.
- **Playback stretch.** When Windows plays back a compatible-mode recording, it stretches recorded text by the ratio stored in the recording (about 1.0006 in the test files). Rotated text and the Segoe UI heights that react to it follow that stretch. Stretches of a few percent are not modelled: Segoe UI can hint at a different integer x size, and Georgia, Trebuchet MS and Microsoft Sans Serif follow no known rule.
- **Lossy WebP.** The lossy encoder is simple, so prefer lossless WebP (the default) for drawings. Lossy suits smooth, photo-like content.
- **PDF text without `fonts`.** Text uses the standard PDF fonts, so glyph shapes differ from the original font.
- **12-bit JPEG.** Windows refuses to decode it and draws nothing, so the converter draws nothing too.
- **Windows' own variation.** On Windows, GDI+ glyph output for a small share of glyphs changes from one process to the next. The converter reproduces one fixed state.
