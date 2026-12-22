#!/usr/bin/env node
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

const root = NodePath.resolve(NodePath.dirname(NodeURL.fileURLToPath(import.meta.url)), "..");
const [source = NodePath.join(NodeOS.homedir(), "code/lume"), ref = "origin/main"] =
  process.argv.slice(2);
if (process.argv.includes("--help")) {
  console.log("Usage: node scripts/sync-lume-client.mjs [lume-checkout] [ref=origin/main]");
  process.exit(0);
}
const commit = NodeChildProcess.execFileSync(
  "git",
  ["-C", source, "rev-parse", "--verify", `${ref}^{commit}`],
  {
    encoding: "utf8",
  },
).trim();
// The client T3 imports; the closure follows its runtime workspace dependencies.
const ROOTS = ["@repo/session-client"];
// Subpaths the provider imports from packages in the closure.
const REQUIRED_EXPORTS = {
  "@repo/wire": ["./serve", "./testing"],
  "@repo/transcript": ["./testing"],
};
const staging = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-lume-client-"));
const json = (path, value) => NodeFS.writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`);

try {
  const archive = NodeChildProcess.execFileSync(
    "git",
    ["-C", source, "archive", commit, "packages"],
    {
      maxBuffer: 128 * 1024 * 1024,
    },
  );
  NodeChildProcess.execFileSync("tar", ["-x", "-C", staging], { input: archive });
  // lume nests workspaces by layer (`packages/<layer>/<name>`); a flat `packages/<name>` also counts.
  const workspaceDirs = (dir, depth) =>
    NodeFS.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
      if (!entry.isDirectory()) return [];
      const path = NodePath.join(dir, entry.name);
      if (NodeFS.existsSync(NodePath.join(path, "package.json"))) return [path];
      return depth > 0 ? workspaceDirs(path, depth - 1) : [];
    });
  const available = new Map(
    workspaceDirs(NodePath.join(staging, "packages"), 1).map((path) => [
      JSON.parse(NodeFS.readFileSync(NodePath.join(path, "package.json"), "utf8")).name,
      path,
    ]),
  );
  const selected = new Map();
  const visit = (name) => {
    if (selected.has(name)) return;
    const path = available.get(name);
    if (!path) throw new Error(`Missing lume workspace dependency: ${name}`);
    const manifest = JSON.parse(NodeFS.readFileSync(NodePath.join(path, "package.json"), "utf8"));
    selected.set(name, { path, manifest });
    for (const [dependency, version] of Object.entries({
      ...manifest.dependencies,
      ...manifest.optionalDependencies,
      ...manifest.peerDependencies,
    })) {
      if (String(version).startsWith("workspace:")) visit(dependency);
    }
  };
  for (const root of ROOTS) visit(root);
  for (const [name, subpaths] of Object.entries(REQUIRED_EXPORTS)) {
    const exports = selected.get(name)?.manifest.exports ?? {};
    for (const subpath of subpaths)
      if (!(subpath in exports)) throw new Error(`lume's ${name} no longer exports ${subpath}`);
  }
  // Generated workspaces are named by directory, so two selected packages must not share one.
  const dirs = new Map();
  for (const [name, { path }] of selected) {
    const dir = `lume-${NodePath.basename(path)}`;
    if (dirs.has(dir)) throw new Error(`${name} and ${dirs.get(dir)} both generate ${dir}`);
    dirs.set(dir, name);
  }

  for (const [name, { path, manifest }] of selected) {
    const destination = NodePath.join(staging, `lume-${NodePath.basename(path)}`);
    NodeFS.mkdirSync(NodePath.join(destination, "vendor"), { recursive: true });
    for (const dir of ["src", "schema", "schemas"]) {
      if (NodeFS.existsSync(NodePath.join(path, dir)))
        NodeFS.cpSync(NodePath.join(path, dir), NodePath.join(destination, "vendor", dir), {
          recursive: true,
        });
    }
    const entries = {};
    const exports = {};
    for (const [subpath, value] of Object.entries(manifest.exports)) {
      const target = typeof value === "string" ? value : value.default;
      if (!target.startsWith("./src/")) {
        exports[subpath] = `./vendor/${target.slice(2)}`;
        continue;
      }
      const entry = subpath === "." ? "index" : subpath.slice(2);
      entries[entry] = `vendor/${target.slice(2)}`;
      exports[subpath] = { types: `./dist/${entry}.d.mts`, import: `./dist/${entry}.mjs` };
    }
    json(NodePath.join(destination, "package.json"), {
      name,
      version: manifest.version,
      private: true,
      type: "module",
      exports,
      ...(manifest.dependencies ? { dependencies: manifest.dependencies } : {}),
      ...(manifest.optionalDependencies
        ? { optionalDependencies: manifest.optionalDependencies }
        : {}),
      ...(manifest.peerDependencies ? { peerDependencies: manifest.peerDependencies } : {}),
      devDependencies: {
        "@types/node": "catalog:",
        "vite-plus": "catalog:",
      },
    });
    json(NodePath.join(destination, "tsconfig.json"), {
      compilerOptions: {
        target: "ES2023",
        lib: ["ES2024", "DOM", "DOM.Iterable"],
        module: "Preserve",
        moduleResolution: "Bundler",
        strict: true,
        noUncheckedIndexedAccess: true,
        exactOptionalPropertyTypes: true,
        noImplicitOverride: true,
        skipLibCheck: true,
        verbatimModuleSyntax: true,
        resolveJsonModule: true,
        types: ["node"],
        noEmit: true,
      },
      include: ["vendor/src"],
    });
    const builds = Object.keys({
      ...manifest.dependencies,
      ...manifest.optionalDependencies,
      ...manifest.peerDependencies,
    })
      .filter((dependency) => selected.has(dependency))
      .map((dependency) => `${dependency}#build`);
    // The Go checker, as upstream's tsc 7 does: tsrs 0.67 reports implicit-any on contextually typed
    // destructuring that both accept (session-client's `extension.call`).
    const config = {
      run: {
        tasks: {
          build: { command: "vp pack", dependsOn: builds },
          typecheck: { command: "effect-tsgo tsc --noEmit", dependsOn: builds },
        },
      },
      pack: {
        entry: entries,
        platform: "node",
        target: "node26",
        dts: true,
        clean: true,
        // The server keeps zod external for Cursor, and its executable cannot import a package.
        ...(manifest.dependencies?.zod ? { deps: { alwaysBundle: ["zod"] } } : {}),
      },
    };
    NodeFS.writeFileSync(
      NodePath.join(destination, "vite.config.ts"),
      `// Generated by scripts/sync-lume-client.mjs; edit the sync script instead.\nimport { defineConfig } from "vite-plus";\n\nexport default defineConfig(${JSON.stringify(config, null, 2)});\n`,
    );
  }
  // Replace only this script's generated packages, after resolving the full closure.
  for (const { path } of selected.values()) {
    const dir = `lume-${NodePath.basename(path)}`;
    const destination = NodePath.join(root, "packages", dir);
    NodeFS.rmSync(NodePath.join(destination, "vendor"), { recursive: true, force: true });
    NodeFS.rmSync(NodePath.join(destination, "dist"), { recursive: true, force: true });
    NodeFS.cpSync(NodePath.join(staging, dir), destination, { recursive: true });
  }
  json(NodePath.join(root, "packages", "lume-source.json"), {
    version: 1,
    commit,
    packages: [...selected.keys()].sort(),
  });
  console.log(
    `Synced ${selected.size} lume packages at ${commit}. Run vp i, then vp run build:lume-client.`,
  );
} finally {
  NodeFS.rmSync(staging, { recursive: true, force: true });
}
