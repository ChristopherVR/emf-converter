# Outstanding work

What is still open, and what would settle each item. Current behaviour for users is in [Limitations](./limitations.md). The measurements and everything already ruled out are in the [Parity log](./parity-log.md).

On 27 December 2026 (v5.1.0), all 910 report comparisons match Windows RGB exactly and cover all painted pixels on both sides (`bun scripts/gdi-fixtures/report.ts`).

## Text

- **Rotated GDI text.** At a few sizes and angles (a line of 9 to 14 px text, say) GDI hints a rotated glyph at a neighbouring whole-pixel size, and the choice is not a function of the exact size alone when that is within a fiftieth of a half pixel. To settle: capture the size and matrix GDI hands to the scaler for those angles.
- **GDI+ AntiAlias rasteriser.** Collections of private fonts still use the old scan converter, because the native one loses two private diagonal-coverage controls.
- **Playback stretch.** For stretches of a few percent, Segoe UI hints at a different integer x ppem, which is not modelled. Georgia, Trebuchet MS and Microsoft Sans Serif follow neither known stretch rule.

## EMF+ drawing

- **`DrawImage` points form and the other high-quality cases.** 19 of 124 float32 flips of the JPEG geometry and 36 horizontal sweep flips are still 1 to 3 float32 units off (plain Bilinear). Unit-height HighQualityBilinear rectangle crops match the native alpha and coverage sweep. Other crop, wrap, mirror, and half-pixel cases still differ. The stretch span still needs the visible-clip crop.
- **Rotated images with a wrap mode.** A rotated or sheared high-quality `DrawImage` with Tile, a flip or an opaque Clamp colour is wrong in a ring about two pixels wide along the edge, up to the full colour range. Axis-aligned draws are exact. To settle: how native wraps the pre-scaled intermediate.
- **Rotated reductions with half-pixel offset.** At 0.5x these differ by up to 30 levels. Without the offset they are exact.
- **Rotated tiled path gradients.** 40 to 57% of pixels are exact and 88 to 95% are within two levels. Native resamples a tile bitmap. At exactly 90 degrees it stretches that bitmap onto the rotated bounds, which reproduces whole-pixel tiles almost exactly but is not shipped. To settle: the bitmap's size and sampling at other angles.
- **Path gradients.** The 120 colour and 240 alpha controls are exact. The independent fractional tile captures still have isolated colour and alpha differences of one level.

- **GDI+ single-bit glyphs.** Hinted with GDI's arithmetic, 1,658 of 1,680 native probe glyphs are exact. GDI+'s own arithmetic sits between GDI's and the previous one: 15 glyphs in that probe are exact only with the previous arithmetic, and no subset of GDI's projection, movement and ISECT rules gets both. Italic faces keep the previous arithmetic. To settle: read GDI+'s interpreter arithmetic. Native has two states for these glyphs, one pixel apart in many of them. The converter matches the one seen in 18 of 19 fresh processes.
- **Courier New DrawString advances.** Single-bit "HxH" is exact at 10 of 73 Courier New sizes: the second and third glyphs sit a pixel off. The other four faces are exact at 71 to 73 of 73.
- **DrawString paragraphs.** Center and far alignment work line by line for single-bit grid-fitted text with a top-aligned layout box. One centered Arial line still starts one pixel off, and Courier New has advance differences. The 24 px character-trimmed Arial case still differs inside the last line. Vertical alignment, overflow with horizontal alignment, and smoothed paragraph hints need native controls.
- **Large grayscale DrawString.** AntiAlias and AntiAliasGridFit text stops matching at one size and stays different above it: from em 74 in Arial and em 76 in Times New Roman (measured to 88). It lands 1 to 2 px off, with slightly different glyphs.

## Images and colour

- **Red-eye.** A direct call made after earlier calls in the same process differs. A stateless converter reproduces a fresh process, so this is not planned.

## Tooling

- Regenerating existing fixture groups on the Windows runner can change their PNGs, because the runner's OS, fonts and DPI differ. Compare before replacing committed fixtures; the `environment-*.json` manifests record the versions.
- Write new measurements in the [Parity log](./parity-log.md). Keep this page and [Limitations](./limitations.md) short.
