import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { createStaticPreviewServer } from "@santi020k/site/verify";

describe("edge website static server", () => {
  it("serves index and 404 fallback cleanly", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "edge-static-"));
    await writeFile(path.join(dir, "index.html"), "<h1>Edge</h1>");
    await writeFile(path.join(dir, "404.html"), "<h1>Not Found</h1>");

    const server = createStaticPreviewServer(dir);
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    const port = typeof address === "object" && address ? address.port : 0;

    try {
      const ok = await fetch(`http://127.0.0.1:${port}/`);
      assert.equal(ok.status, 200);
      assert.match(await ok.text(), /Edge/u);

      const missing = await fetch(`http://127.0.0.1:${port}/missing`);
      assert.equal(missing.status, 404);
      assert.match(await missing.text(), /Not Found/u);
    } finally {
      await new Promise((resolve) => server.close(resolve));
      await rm(dir, { force: true, recursive: true });
    }
  });
});
