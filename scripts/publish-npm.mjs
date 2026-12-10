#!/usr/bin/env node
// Publish the public @interocitor packages to npm in dependency order.
//
// `yarn pack` rewrites `workspace:` ranges into real semver ranges; `npm publish`
// then uploads the tarball using the npm CLI login (including its browser or OTP
// two-factor prompt). Versions already on the registry are skipped, so a partly
// failed run can be re-run safely.
//
// Usage: yarn publish:npm [--dry-run]

import { spawnSync } from "node:child_process";
import { readFileSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";

const REGISTRY = "https://registry.npmjs.org";
const PACKAGES = ["core", "web", "react", "workers"];
const root = resolve(import.meta.dirname, "..");
const dryRun = process.argv.includes("--dry-run");

function run(command, args, options = {}) {
  const result = spawnSync(command, args, { stdio: "inherit", ...options });
  if (result.status !== 0) {
    throw new Error(`${command} ${args.join(" ")} failed (exit ${result.status})`);
  }
  return result;
}

function isPublished(name, version) {
  const result = spawnSync(
    "npm",
    ["view", `${name}@${version}`, "version", "--registry", REGISTRY],
    { encoding: "utf8" },
  );
  return result.status === 0 && result.stdout.trim() === version;
}

process.on("uncaughtException", (error) => {
  console.error(`\n✗ ${error.message}`);
  process.exit(1);
});

run("npm", ["whoami", "--registry", REGISTRY]);
run("yarn", ["build:all"], { cwd: root });

for (const dir of PACKAGES) {
  const cwd = join(root, "packages", dir);
  const { name, version } = JSON.parse(readFileSync(join(cwd, "package.json"), "utf8"));

  if (isPublished(name, version)) {
    console.log(`• ${name}@${version} is already on npm, skipping`);
    continue;
  }

  const tarball = join(cwd, "package.tgz");
  console.log(`\n▶ ${name}@${version}`);
  try {
    run("yarn", ["pack", "--out", tarball], { cwd });
    const args = ["publish", tarball, "--access", "public", "--registry", REGISTRY];
    if (dryRun) args.push("--dry-run");
    run("npm", args, { cwd });
  } finally {
    rmSync(tarball, { force: true });
  }
}

console.log(dryRun ? "\nDry run complete." : "\nAll packages published.");
