import { fileURLToPath } from "node:url";
import { writeIconSet } from "@santi020k/site/brand";

await writeIconSet({
  faviconPath: fileURLToPath(new URL("../public/favicon.svg", import.meta.url)),
  outputDir: fileURLToPath(new URL("../public", import.meta.url)),
});
