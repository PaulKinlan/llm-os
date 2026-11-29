import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function collect(dir) {
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === "node_modules" || entry.name.startsWith(".")) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...collect(full));
    else if (entry.name.endsWith(".mjs") || entry.name.endsWith(".js")) out.push(full);
  }
  return out;
}

const files = collect(root).sort();
let failures = 0;
for (const file of files) {
  const res = spawnSync(process.execPath, ["--check", file], { encoding: "utf8" });
  if (res.status !== 0) {
    failures++;
    process.stderr.write(res.stderr || `Syntax check failed: ${file}\n`);
  }
}

if (failures > 0) process.exit(1);
console.log(`check: OK (${files.length} files syntax-checked)`);
