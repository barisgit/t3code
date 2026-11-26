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
    // lume's nested layout: packages/<layer>/<name>.
    const testing = { "./testing": {} };
    for (const [dir, dependencies, extra] of [
      [
        "4b-connection/session-client",
        { "@repo/wire": "workspace:*", "@repo/transcript": "workspace:*" },
        {},
      ],
      ["4b-connection/wire", { "@repo/data": "workspace:*" }, { "./serve": {}, ...testing }],
      ["3-session/transcript", { "@repo/data": "workspace:*" }, testing],
      ["0-leaves/data", {}, {}],
      ["0-leaves/unused", {}, {}],
    ]) {
      const path = NodePath.join(source, "packages", dir);
      const name = NodePath.basename(dir);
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
          exports: {
            ".": { default: "./src/index.ts" },
            ...Object.fromEntries(
              Object.keys(extra).map((subpath) => [subpath, { default: "./src/index.ts" }]),
            ),
          },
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
      NodePath.join(source, "packages/4b-connection/session-client/src/index.ts"),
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
      NodePath.join(source, "packages/4b-connection/session-client/src/index.ts"),
      'export const committed = "dirty";\n',
    );
    NodeFS.writeFileSync(
      NodePath.join(source, "packages/4b-connection/session-client/src/private.ts"),
      "uncommitted\n",
    );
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
    expect(metadata.packages).toEqual([
      "@repo/data",
      "@repo/session-client",
      "@repo/transcript",
      "@repo/wire",
    ]);
    expect(
      NodeFS.readFileSync(
        NodePath.join(target, "packages/lume-session-client/vendor/src/index.ts"),
        "utf8",
      ),
    ).toContain('"original"');
    expect(() =>
      NodeFS.readFileSync(
        NodePath.join(target, "packages/lume-session-client/vendor/src/private.ts"),
      ),
    ).toThrow();
    const manifest = NodeFS.readFileSync(
      NodePath.join(target, "packages/lume-session-client/package.json"),
      "utf8",
    );
    expect(manifest).not.toContain("@repo/not-needed");
    sync();
    expect(
      NodeFS.readFileSync(
        NodePath.join(target, "packages/lume-session-client/package.json"),
        "utf8",
      ),
    ).toBe(manifest);
  } finally {
    NodeFS.rmSync(temp, { recursive: true, force: true });
  }
});
