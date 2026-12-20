import process from "node:process";
import { fileURLToPath } from "node:url";
import { createStaticPreviewServer } from "@santi020k/site/verify";

const root = fileURLToPath(new URL("../dist/", import.meta.url));
const port = Number.parseInt(process.env.PORT ?? "4396", 10);
const server = createStaticPreviewServer(root);

server.listen(port, "127.0.0.1", () => {
  process.stdout.write(`Static preview ready at http://127.0.0.1:${port}\n`);
});

const shutdown = () => {
  server.close(() => process.exit(0));
};
process.once("SIGINT", shutdown);
process.once("SIGTERM", shutdown);
