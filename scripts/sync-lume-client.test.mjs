import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { expect, it } from "vite-plus/test";

it("exports the selected commit and transitive runtime closure without dirty source or dev tools", () => {
  const temp = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-sync-lume-"));
  try {
    const source = NodePath.join(temp, "source");
    const target = NodePath.join(temp, "target");
    NodeFS.mkdirSync(NodePath.join(target, "scripts"), { recursive: true });
    NodeFS.mkdirSync(NodePath.join(target, "packages"));
    NodeFS.copyFileSync(
      new URL("./sync-lume-client.mjs", import.meta.url),
      NodePath.join(target, "scripts/sync-lume-client.mjs"),
    );
    const git = (...args) =>
      NodeChildProcess.execFileSync("git", ["-C", source, ...args], { encoding: "utf8" }).trim();
    for (const [name, dependencies] of [
      ["client", { "@repo/middle": "workspace:*" }],
      ["middle", { "@repo/protocol": "workspace:*" }],
      ["protocol", {}],
    ]) {
      const path = NodePath.join(source, "packages", name);
      NodeFS.mkdirSync(NodePath.join(path, "src"), { recursive: true });
      NodeFS.writeFileSync(
        NodePath.join(path, "src/index.ts"),
        'export const committed = "original";\n',
      );
      NodeFS.writeFileSync(
        NodePath.join(path, "package.json"),
        JSON.stringify({
          name: `@repo/${name}`,
          version: "0.0.0",
          exports: { ".": { default: "./src/index.ts" } },
          dependencies,
          devDependencies: { "@repo/not-needed": "workspace:*" },
        }),
      );
    }
    git("init", "-q");
    git("add", ".");
    git(
      "-c",
      "user.name=Fixture",
      "-c",
      "user.email=fixture@example.invalid",
      "commit",
      "-qm",
      "fixture",
    );
    const commit = git("rev-parse", "HEAD");
    NodeFS.writeFileSync(
      NodePath.join(source, "packages/client/src/index.ts"),
      'export const committed = "later";\n',
    );
    git("add", ".");
    git(
      "-c",
      "user.name=Fixture",
      "-c",
      "user.email=fixture@example.invalid",
      "commit",
      "-qm",
      "later",
    );
    NodeFS.writeFileSync(
      NodePath.join(source, "packages/client/src/index.ts"),
      'export const committed = "dirty";\n',
    );
    NodeFS.writeFileSync(NodePath.join(source, "packages/client/src/private.ts"), "uncommitted\n");
    const sync = () =>
      NodeChildProcess.execFileSync(process.execPath, [
        NodePath.join(target, "scripts/sync-lume-client.mjs"),
        source,
        commit,
      ]);
    sync();
    const metadata = JSON.parse(
      NodeFS.readFileSync(NodePath.join(target, "packages/lume-source.json"), "utf8"),
    );
    expect(metadata.commit).toBe(commit);
    expect(metadata.packages).toEqual(["@repo/client", "@repo/middle", "@repo/protocol"]);
    expect(
      NodeFS.readFileSync(
        NodePath.join(target, "packages/lume-client/vendor/src/index.ts"),
        "utf8",
      ),
    ).toContain('"original"');
    expect(() =>
      NodeFS.readFileSync(NodePath.join(target, "packages/lume-client/vendor/src/private.ts")),
    ).toThrow();
    const manifest = NodeFS.readFileSync(
      NodePath.join(target, "packages/lume-client/package.json"),
      "utf8",
    );
    expect(manifest).not.toContain("@repo/not-needed");
    sync();
    expect(
      NodeFS.readFileSync(NodePath.join(target, "packages/lume-client/package.json"), "utf8"),
    ).toBe(manifest);
  } finally {
    NodeFS.rmSync(temp, { recursive: true, force: true });
  }
});
