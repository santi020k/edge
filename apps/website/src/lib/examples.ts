import { packageVersion } from "./packages";

export const installItems = [
  {
    code: `npm install @santi020k/edge hono@4 zod@4
npm install -D @santi020k/edge-testing`,
    label: "npm",
    language: "shell",
    value: "npm",
  },
  {
    code: `(cd ../edge && pnpm install --frozen-lockfile && pnpm run pack:local)
dir=./vendor/edge-${packageVersion}
mkdir -p "$dir"
cp ../edge/dist/${packageVersion}/*.tgz "$dir/"
npm install "$dir"/santi020k-edge.tgz hono@4 zod@4
npm install -D "$dir"/santi020k-edge-testing.tgz`,
    label: "Local build",
    language: "shell",
    value: "local",
  },
] as const;
