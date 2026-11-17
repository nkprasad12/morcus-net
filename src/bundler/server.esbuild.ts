/* istanbul ignore file */

import esbuild from "esbuild";
import { BundleOptions } from "@/bundler/utils";
import { printStatsPlugin, typeCheckPlugin } from "@/bundler/esbuild_plugins";
import { runBundler } from "@/bundler/run_esbuild";

const OUT_DIR = "build";

const envOptions = BundleOptions.get();

const options: esbuild.BuildOptions = {
  entryPoints: {
    server: "src/start_server.ts",
    telemetry_drain: "src/web/telemetry/telemetry_drain.ts",
  },
  bundle: true,
  platform: "node",
  external: ["bun:sqlite"],
  outdir: OUT_DIR,
  define: {
    "process.env.MAIN": '"start"',
  },
  plugins: [printStatsPlugin(envOptions)].concat(
    envOptions.typeCheck ? typeCheckPlugin(envOptions) : []
  ),
};

runBundler(options, envOptions);
