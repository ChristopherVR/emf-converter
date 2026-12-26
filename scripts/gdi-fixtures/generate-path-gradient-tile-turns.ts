/**
 * Native tiled path gradients turned or sheared by the brush or the world, held out from
 * `path-gradient-tile-rotations.json.gz`: other angles (quarter turns included), a mirrored scale, triangles and an
 * ellipse, corner colours that differ, translucent colours and all four tile modes. GDI+ fills an
 * ARGB bitmap directly. Writes straight BGRA pixels to `src/__fixtures__/gdi/path-gradient-tile-turns.json.gz`.
 *
 * Usage (Windows): bun scripts/gdi-fixtures/generate-path-gradient-tile-turns.ts
 */
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';

const W = 120;
const H = 100;
interface TurnCase {
	shape: 'rectangle' | 'triangle' | 'ellipse';
	bounds: [number, number, number, number];
	/** WrapMode: 0 Tile, 1 TileFlipX, 2 TileFlipY, 3 TileFlipXY. */
	wrap: number;
	/** The brush (or, with `world`, the world) matrix as RotateTransform and MultiplyTransform make it. */
	turn: number;
	matrix?: number[];
	world: boolean;
	center: number;
	surround: number[];
}
const WHITE = 0xffffffff;
const BLACK = 0xff000000;
const base = { wrap: 0, world: false, center: WHITE, surround: [BLACK] };
const rectangles: Array<[number, number, number, number]> = [[20, 15, 40, 30], [20.5, 15.5, 40.5, 30.25], [18.3, 9.7, 27.4, 35.6]];
const CASES: TurnCase[] = [
	...[17, 62, 90, 135, 180, 270, -35].flatMap((turn) => rectangles.map((bounds) => ({ ...base, shape: 'rectangle' as const, bounds, turn, world: turn === 62 || turn === 270 }))),
	...[1, 2, 3].flatMap((wrap) => [25, 90, 180].flatMap((turn) => rectangles.map((bounds) => ({ ...base, shape: 'rectangle' as const, bounds, turn, wrap })))),
	...[[1, 0.25, -0.4, 1.2, 3, 2], [-1, 0, 0, 1, 0, 0], [0.7, 0, 0.35, 1.4, 0, 0]].flatMap((matrix) => rectangles.map((bounds) => ({ ...base, shape: 'rectangle' as const, bounds, turn: 0, matrix }))),
	...(['triangle', 'ellipse'] as const).flatMap((shape) => [0, 25, 90].flatMap((turn) => rectangles.map((bounds) => ({ ...base, shape, bounds, turn })))),
	...[0, 25, 90].flatMap((turn) => rectangles.map((bounds) => ({ ...base, shape: 'rectangle' as const, bounds, turn, surround: [0xffff0000, 0xff00ff00, 0xff0000ff, 0xffffff00] }))),
	...[25, 90].flatMap((turn) => rectangles.map((bounds) => ({ ...base, shape: 'rectangle' as const, bounds, turn, center: 0xc0ff8020, surround: [0x402060ff] }))),
];
const CS = `using System;using System.Drawing;using System.Drawing.Drawing2D;using System.Drawing.Imaging;using System.IO;using System.Globalization;
public static class Turns{public static void Run(string input,string output){using(var file=File.Create(output))foreach(var line in File.ReadAllLines(input)){
 var f=line.Split('|');Func<string,float> n=s=>float.Parse(s,CultureInfo.InvariantCulture);var b=Array.ConvertAll(f[1].Split(','),s=>n(s));
 using(var bmp=new Bitmap(${W},${H},PixelFormat.Format32bppArgb))using(var g=Graphics.FromImage(bmp))using(var p=new GraphicsPath()){
  if(f[0]=="rectangle")p.AddPolygon(new[]{new PointF(b[0],b[1]),new PointF(b[0]+b[2],b[1]),new PointF(b[0]+b[2],b[1]+b[3]),new PointF(b[0],b[1]+b[3])});
  else if(f[0]=="triangle")p.AddPolygon(new[]{new PointF(b[0]+b[2]/2,b[1]),new PointF(b[0]+b[2],b[1]+b[3]),new PointF(b[0],b[1]+b[3])});
  else p.AddEllipse(b[0],b[1],b[2],b[3]);
  using(var br=new PathGradientBrush(p)){br.WrapMode=(WrapMode)int.Parse(f[2]);br.CenterPoint=new PointF(b[0]+b[2]/2,b[1]+b[3]/2);
   br.CenterColor=Color.FromArgb(unchecked((int)uint.Parse(f[6])));br.SurroundColors=Array.ConvertAll(f[7].Split(','),s=>Color.FromArgb(unchecked((int)uint.Parse(s))));
   var world=f[5]=="1";if(f[4]!=""){var m=Array.ConvertAll(f[4].Split(','),s=>n(s));using(var x=new Matrix(m[0],m[1],m[2],m[3],m[4],m[5])){if(world)g.MultiplyTransform(x);else br.MultiplyTransform(x);}}
   else if(n(f[3])!=0){if(world)g.RotateTransform(n(f[3]));else br.RotateTransform(n(f[3]));}
   var used=world?g.Transform.Elements:br.Transform.Elements;foreach(var e in used)file.Write(BitConverter.GetBytes(e),0,4);
   if(world){using(var region=new Region())g.FillRegion(br,region);}else g.FillRectangle(br,0,0,${W},${H});}
  var d=bmp.LockBits(new Rectangle(0,0,${W},${H}),ImageLockMode.ReadOnly,PixelFormat.Format32bppArgb);var o=new byte[${W * H * 4}];System.Runtime.InteropServices.Marshal.Copy(d.Scan0,o,0,o.Length);bmp.UnlockBits(d);file.Write(o,0,o.Length);
 }}}}`;

const dir = mkdtempSync(join(tmpdir(), 'path-gradient-turns-'));
try {
	const input = join(dir, 'cases.txt');
	const output = join(dir, 'out.bin');
	const script = join(dir, 'run.ps1');
	writeFileSync(input, CASES.map((c) => [c.shape, c.bounds, c.wrap, c.turn, c.matrix ?? '', c.world ? 1 : 0, c.center, c.surround].join('|')).join('\n'));
	writeFileSync(script, `$ErrorActionPreference='Stop'\nAdd-Type -ReferencedAssemblies System.Drawing -TypeDefinition @'\n${CS}\n'@\n[Turns]::Run('${input}','${output}')\n`);
	execFileSync('powershell', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', script], { stdio: 'inherit' });
	const bytes = readFileSync(output);
	const size = 24 + W * H * 4;
	const captures = CASES.map((c, i) => ({
		...c,
		/** The six float32 elements GDI+ holds. */
		matrix: Array.from({ length: 6 }, (_, k) => bytes.readFloatLE(i * size + k * 4)),
		bgra: bytes.subarray(i * size + 24, (i + 1) * size).toString('base64'),
	}));
	writeFileSync(new URL('../../src/__fixtures__/gdi/path-gradient-tile-turns.json.gz', import.meta.url), gzipSync(JSON.stringify({ width: W, height: H, captures }), { level: 9 }));
	console.log(`${captures.length} captures written`);
} finally {
	rmSync(dir, { recursive: true, force: true });
}
