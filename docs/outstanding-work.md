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

A small file can still take more than 2 GB, or run past `timeoutMs`. Measured on Windows with Node 24 and `timeoutMs: 2000`; the times vary by about a third. A canvas call cannot be interrupted, so users of untrusted files need a worker or process they can stop.

- **Drawing under a clip, and SVG with a raster operation.** What the canvas puts off is estimated (`canvas-meter.ts`). The estimate is the least that any shape of a kind took, and only half of it counts, so that no chart, map or outline is refused: none that we tried was taken for more than a fifth of its time. What is slower than that gets past the limit, as it did before there was an estimate: one tangled shape of 16,000 points (64 KB) takes 12 seconds and four of them 49, 16,000 large letters in one place (94 KB) take 7 at a limit of 1 (6,000 large words, 0.7 MB, take 16), and 1,500 clip paths inside each other (0.3 MB) take 8. 5,000 inverting `PatBlt` records and a clip (0.5 MB) take 3.6; 20,000 stop after 0.2. Text, `strokeRect` and a browser's own `clip()` are not estimated. Counting where edges cross does not help: a grid of 700 by 700 lines has about as many crossings as a tangle of 4,000 points and is drawn 10 times faster. Reading the canvas back under a clip would be exact, but it splits the recording, which changes edge pixels.
- **Canvases of 8192 by 8192 pixels.** One raster operation takes 1.9 GB as PNG and 3.0 GB as SVG (156 bytes), and 300 of them 2.4 GB and 3.0 GB. Each needs several copies of 256 MB, and the canvas frees what one record has read back only after that record. To settle: work in bands.
- **SVG with pictures.** The raster copy behind an SVG is drawn only when something reads it, but every picture counts as a read. A file with many slow drawings and a picture still has them drawn.
- **Clips that are drawn under, in a browser.** Clips that nothing is drawn under are left out, which took 10,000 pairs of `SaveDC` and a clip from more than 6 GB to 0.5. With a drawing under each of some thousand clips that all add a shape, all shapes are still applied again for each. Without `timeoutMs` that takes minutes. To settle: add only the new shape to the canvas's clip, which must not change how `@napi-rs/canvas` splits its recording.
- **PDF.** `timeoutMs` stops the writing of a PDF between two paths or objects, not inside the compression of one.

## Tooling

- Regenerating existing fixture groups on the Windows runner can change their PNGs, because the runner's OS, fonts and DPI differ. Compare before replacing committed fixtures; the `environment-*.json` manifests record the versions.
- Write new measurements in the [Parity log](./parity-log.md). Keep this page and [Limitations](./limitations.md) short.
