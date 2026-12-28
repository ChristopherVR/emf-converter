# Outstanding work

What is still open, and what would settle each item. Current behaviour for users is in [Limitations](./limitations.md). The measurements and everything already ruled out are in the [Parity log](./parity-log.md).

On 27 December 2026 (v5.1.0), all 910 report comparisons match Windows RGB exactly and cover all painted pixels on both sides (`bun scripts/gdi-fixtures/report.ts`).

## Text

- **Rotated GDI text.** At a few sizes and angles (a line of 9 to 14 px text, say) GDI hints a rotated glyph at a neighbouring whole-pixel size, and the choice is not a function of the exact size alone when that is within a fiftieth of a half pixel. To settle: capture the size and matrix GDI hands to the scaler for those angles.
- **GDI+ AntiAlias rasteriser.** Collections of private fonts still use the old scan converter, because the native one loses two private diagonal-coverage controls.
- **Playback stretch.** For stretches of a few percent, Segoe UI hints at a different integer x ppem, which is not modelled. Georgia, Trebuchet MS and Microsoft Sans Serif follow neither known stretch rule.
- **Letter width without `fonts`.** `lfWidth` asks for an average letter width. A canvas measures the font. SVG and PDF compare the recorded advances with a rough measure of the text and the average widths of 65 fonts (`src/font-letter-width.ts`). In a probe of 17,000 GDI texts, 24 % of the runs have letters more than 18 % too wide or too narrow. Most are condensed or widened text with extra space between the letters. Fonts at their natural width are right when they are in the table. To settle: the widths of single letters of the common fonts, at a cost in package size.

## EMF+ drawing

- **`DrawImage` points form and the other high-quality cases.** 19 of 124 float32 flips of the JPEG geometry and 36 horizontal sweep flips are still 1 to 3 float32 units off (plain Bilinear). Unit-height HighQualityBilinear rectangle crops match the native alpha and coverage sweep. Other crop, wrap, mirror, and half-pixel cases still differ. The stretch span still needs the visible-clip crop.
- **Rotated reductions with half-pixel offset.** At 0.5x these differ by up to 30 levels. Without the offset they are exact.
- **Path gradients.** The 120 colour and 240 alpha controls are exact. Tiles, turned or not, still have isolated colour and alpha differences of one level, most often on ellipses, triangles and translucent colours.
- **Path gradients in enlarged units.** A curved boundary recorded in units much larger than a pixel is flattened again at the size it is painted, but only with one surround colour. With several, the colours belong to the points of the first flattening, so the outline keeps its corners. To settle: carry the colours over to the new points, and check how GDI+ spreads them along a curve.

- **GDI+ single-bit glyphs.** Hinted with GDI's arithmetic, 1,658 of 1,680 native probe glyphs are exact. GDI+'s own arithmetic sits between GDI's and the previous one: 15 glyphs in that probe are exact only with the previous arithmetic, and no subset of GDI's projection, movement and ISECT rules gets both. Italic faces keep the previous arithmetic. To settle: read GDI+'s interpreter arithmetic. Native has two states for these glyphs, one pixel apart in many of them. The converter matches the one seen in 18 of 19 fresh processes.
- **Fixed-pitch ClearType DrawString.** Courier New and Consolas are within a few pixels of native, except the default format at some sizes (Consolas differs by 47 px at one of 14). To settle: how native rounds a pen position that falls between two sixths of a pixel.
- **DrawString paragraphs.** Center and far alignment work line by line for single-bit grid-fitted text with a top-aligned layout box. One centered Arial line still starts one pixel off. The 24 px character-trimmed Arial case still differs inside the last line. Vertical alignment, overflow with horizontal alignment, and smoothed paragraph hints need native controls.
- **Large smoothed text.** GDI+ fills text above a size set by the font as a path, and the converter does the same. Bold or italic styles the font lacks, underlined or struck-out text, and rotated or unevenly scaled text are not measured at those sizes and keep the previous drawing.

## Images and colour

- **Red-eye.** A direct call made after earlier calls in the same process differs. A stateless converter reproduces a fresh process, so this is not planned.

## Hostile files

A small file can still keep the converter busy past `timeoutMs`, or take more than 2 GB. Measured on Windows with Node 24 and `timeoutMs: 2000`; the times vary by about a third. Most of the overrun is inside one canvas call, which cannot be interrupted, so users of untrusted files need a worker or process they can stop.

- **EMF+ clip paths with fills, SVG.** 23 KB runs for more than 20 seconds. The raster copy behind the SVG applies thousands of clip paths in one read. To settle: intersect the clips in our own code, with the same antialiasing as the canvas.
- **Nested `SelectClipPath`.** 764 bytes take 4.5 to 5.5 seconds, and 34 KB up to 6.3 seconds and 1.9 GB. The first clip is thousands of rectangles with fractional edges, and combining it with the next is one canvas call. Dropping or merging rectangles changes edge pixels.
- **Many drawings on the raster copy, SVG.** 20 by 20 nested metafiles (9.5 KB) take 5.5 to 8 seconds and 50,000 WMF ellipses (700 KB) take 7 to 9. The canvas draws everything it has put off at one `save()` or read. Reading it back earlier would make ordinary SVG output with a time limit many times slower.
- **Many slow drawings and a clip, PNG.** 5,000 inverting `PatBlt` records (0.5 MB) with one clip record take 6 to 7 seconds, and 20,000 (2 MB) about 30, as in 5.1.1; without a clip both stop on time. The canvas draws up to 32 MB of recorded calls at once. Reading it back sooner splits the recording elsewhere, which changes edge pixels under a clip and, with nested clips, can draw outside them, so a drawing with a clip record is not read back. To settle: a canvas that applies clips the same way wherever its recording is split.
- **Canvases of 8192 by 8192 pixels.** Raster operations on one take 2.2 GB as PNG and 3.9 GB as SVG (7 KB). Each needs several copies of 256 MB. To settle: work in bands.
- **Saved clips in a browser.** 4,000 clip paths in 0.75 MB take 2.6 GB in a browser, and 200,000 pairs of `SaveDC` and a clip 1.8 GB. To settle: share the saved clips.
- **PDF.** `timeoutMs` covers reading and drawing the metafile, not writing the PDF afterwards. The stops of repeating gradients are limited there, other work is not.

## Tooling

- Regenerating existing fixture groups on the Windows runner can change their PNGs, because the runner's OS, fonts and DPI differ. Compare before replacing committed fixtures; the `environment-*.json` manifests record the versions.
- Write new measurements in the [Parity log](./parity-log.md). Keep this page and [Limitations](./limitations.md) short.
