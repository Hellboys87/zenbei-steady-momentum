// Zenbei Steady Momentum — make.fun sandbox entrypoint.
//
// The sandbox only scores the bind receipt: this program copies
// PREDICTED.json from the bot directory into the output directory,
// byte for byte, and does nothing else. The live trading bot is
// bot.mjs, which runs on the entrant's own machine during the race.
//
// Written as plain JavaScript-compatible TypeScript so Node 22 type
// stripping runs it directly (no enums, namespaces, or parameter
// properties).

import { copyFileSync, existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";

const RECEIPT_NAME = "PREDICTED.json";

// The harness mounts the repository at /bot and collects /output.
// Environment overrides let the same code be smoke-tested locally,
// and the working directory is the final fallback for the source.
function sourceDir(): string {
  const fromEnv = process.env.MAKEFUN_BOT_DIR;
  if (fromEnv && existsSync(join(fromEnv, RECEIPT_NAME))) {
    return fromEnv;
  }
  if (existsSync(join("/bot", RECEIPT_NAME))) {
    return "/bot";
  }
  if (fromEnv) {
    return fromEnv;
  }
  return process.cwd();
}

function outputDir(): string {
  const fromEnv = process.env.MAKEFUN_OUTPUT_DIR;
  if (fromEnv && fromEnv.length > 0) {
    return fromEnv;
  }
  return "/output";
}

function main(): void {
  const src = join(sourceDir(), RECEIPT_NAME);
  if (!existsSync(src)) {
    console.error(
      `error: ${RECEIPT_NAME} not found at ${src}; ` +
        "the bind receipt must ship at the repository root",
    );
    process.exit(1);
  }
  const destDir = outputDir();
  mkdirSync(destDir, { recursive: true });
  const dest = join(destDir, RECEIPT_NAME);
  copyFileSync(src, dest);
  console.log(`copied ${src} -> ${dest}`);
}

main();
