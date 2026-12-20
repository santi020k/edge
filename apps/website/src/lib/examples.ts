import { packageVersion } from "./packages";

export const installItems = [
  {
    code: `git clone https://github.com/santi020k/edge.git ../edge
pnpm -C ../edge install --frozen-lockfile
pnpm -C ../edge run pack:local`,
    label: "1. Build",
    language: "shell",
    value: "build",
  },
  {
    code: `dir=./vendor/edge-${packageVersion}
mkdir -p "$dir"
cp ../edge/dist/${packageVersion}/*.tgz "$dir/"
npm install "$dir"/santi020k-edge.tgz hono@4 zod@4
npm install -D "$dir"/santi020k-edge-testing.tgz`,
    label: "2. Install",
    language: "shell",
    value: "install",
  },
] as const;
