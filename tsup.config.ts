import { defineConfig } from "tsup";

export default defineConfig([
  {
    entry: { index: "src/index.ts" },
    format: ["esm"],
    dts: false,
    clean: true,
    target: "node20",
    banner: { js: "#!/usr/bin/env node" },
  },
  {
    entry: { server: "src/server.ts" },
    format: ["esm"],
    // Declarations come from `tsc -p tsconfig.build.json` in the build script,
    // not from tsup: neither of tsup 9.0.0's dts engines can drive TypeScript 7
    // (re-measured 2026-12-20). See tsconfig.build.json for the exact error.
    dts: false,
    clean: false,
    target: "node20",
  },
]);
