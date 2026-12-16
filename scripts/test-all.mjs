import { spawnSync } from "node:child_process";
// Runs the "test" script of every workspace package that has one.
import { readdirSync, readFileSync, existsSync } from "node:fs";
import { join } from "node:path";
const failed = [];
for (const n of readdirSync("packages")) {
  const f = join("packages", n, "package.json");
  if (!existsSync(f) || !JSON.parse(readFileSync(f, "utf8")).scripts?.test) {
    continue;
  }
  console.log(`\n=== ${n}`);
  const r = spawnSync("npm", ["test"], { cwd: join("packages", n), stdio: "inherit" });
  if (r.status !== 0) {
    failed.push(n);
  }
}
console.log(failed.length ? `\nFAILED: ${failed.join(", ")}` : "\nAll packages passed");
process.exit(failed.length ? 1 : 0);
