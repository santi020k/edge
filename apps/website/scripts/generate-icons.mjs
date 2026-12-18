import { readFile, writeFile } from "node:fs/promises";
import sharp from "sharp";

const source = await readFile(new URL("../public/favicon.svg", import.meta.url), "utf8");
const tile = /\s*<rect id="tile"[^>]*fill="(#[\da-f]{6})"[^>]*\/>/iu;
const geometry = source.replace(tile, "");
if (geometry === source) {
  throw new Error("The icon is missing its named background tile");
}

const monochrome = geometry.replace(/fill="#[\da-f]{6}"/giu, 'fill="#000000"');
await writeFile(new URL("../public/mask-icon.svg", import.meta.url), monochrome);

const maskable = source
  .replace('viewBox="0 0 56 56"', 'viewBox="-4 -4 64 64"')
  .replace(tile, '\n  <rect x="-4" y="-4" width="64" height="64" fill="$1"/>');
await writeFile(new URL("../public/maskable-icon.svg", import.meta.url), maskable);

const appleTouchIcon = await sharp(Buffer.from(maskable)).resize(180, 180).png().toBuffer();
await writeFile(new URL("../public/apple-touch-icon.png", import.meta.url), appleTouchIcon);
