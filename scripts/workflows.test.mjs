// The shell in the release workflows, run against stand-ins for `gh`, `cargo` and `curl`: the workflows themselves only
// run on a real release.
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

const root = join(import.meta.dirname, "..");

/** The `run: |` block of the step called `name`. */
function step(workflow, name) {
  const lines = readFileSync(join(root, ".github/workflows", workflow), "utf8").split("\n");
  const at = lines.findIndex((l) => l.trim() === `- name: ${name}`);
  const run = lines.findIndex((l, i) => i > at && l.trim().startsWith("run: "));
  if (at === -1 || run === -1) throw new Error(`${workflow} has no step "${name}" with a script`);
  if (lines[run].trim() !== "run: |") return lines[run].trim().slice("run: ".length);
  const indent = lines[run].indexOf("run:") + 2;
  const body = [];
  for (const line of lines.slice(run + 1)) {
    if (line.trim() && line.search(/\S/) < indent) break;
    body.push(line.slice(indent));
  }
  return body.join("\n");
}

const temps = [];
afterEach(() => {
  for (const dir of temps.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** Runs a script as Actions does (`bash -e`) in `cwd`, with each stub a shell script first on PATH. */
function sh(script, { cwd, stubs = {}, env = {} }) {
  const bin = mkdtempSync(join(tmpdir(), "viewdat-bin-"));
  temps.push(bin);
  for (const [name, body] of Object.entries(stubs)) {
    writeFileSync(join(bin, name), `#!/bin/sh\necho "${name} $*" >> "${bin}/calls"\n${body}\n`);
    chmodSync(join(bin, name), 0o755);
  }
  for (const f of ["calls", "output", "summary"]) writeFileSync(join(bin, f), "");
  const r = spawnSync("bash", ["-e", "-c", script], {
    cwd,
    encoding: "utf8",
    env: {
      ...process.env,
      PATH: `${bin}:${process.env.PATH}`,
      GITHUB_OUTPUT: join(bin, "output"),
      GITHUB_STEP_SUMMARY: join(bin, "summary"),
      RUNNER_TEMP: bin,
      ...env,
    },
  });
  const read = (f) => readFileSync(join(bin, f), "utf8");
  return { status: r.status, out: r.stdout + r.stderr, output: read("output"), calls: read("calls").split("\n").filter(Boolean) };
}

describe("cut-release", () => {
  /** A repo whose last commit changed VERSION to 1.2.3. */
  function releaseCommit() {
    const dir = mkdtempSync(join(tmpdir(), "viewdat-repo-"));
    temps.push(dir);
    mkdirSync(join(dir, "scripts"));
    const git = (...args) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", ...args], { cwd: dir });
    git("init", "-q");
    for (const version of ["1.2.2", "1.2.3"]) {
      writeFileSync(join(dir, "VERSION"), `${version}\n`);
      writeFileSync(join(dir, "CHANGELOG.md"), `## [${version}] - 2026-01-01\n\n- Something.\n`);
      git("add", ".");
      git("commit", "-qm", version);
    }
    return dir;
  }

  const SHA = "a".repeat(40);
  /** `gh` for a repository where the tag is on `tag` (if set), with `runs` release runs and maybe a GitHub release. */
  const gh = ({ tag, runs = 0, released = false }) => `case "$*" in
  *commits/tags/*) ${tag ? `echo ${tag}` : "echo 'Not Found'; exit 1"} ;;
  *release.yml/runs*) echo ${runs} ;;
  *releases/tags/*) exit ${released ? 0 : 1} ;;
esac`;

  // A version the repository's own changelog has, for the step that reads it.
  const version = readFileSync(join(root, "VERSION"), "utf8").trim();

  /** The workflow's steps, chained as it chains them. */
  function cut(state) {
    const cwd = releaseCommit();
    const env = { GITHUB_REPOSITORY: "o/r", SHA };
    const check = sh(step("cut-release.yml", "Is this a release commit?"), { cwd, env, stubs: { gh: gh(state) } });
    expect(check.status, check.out).toBe(0);
    const outputs = Object.fromEntries(
      check.output
        .split("\n")
        .filter(Boolean)
        .map((l) => l.split("=")),
    );
    if (!outputs.tag) return { out: check.out, did: [] };
    const entry = sh(step("cut-release.yml", "The CHANGELOG has an entry for this version"), { cwd: root, env: { TAG: `v${version}` } });
    expect(entry.status, entry.out).toBe(0);
    const run = sh(step("cut-release.yml", "Tag the commit and dispatch the release"), {
      cwd,
      env: { ...env, TAG: outputs.tag, TAGGED: outputs.tagged ?? "" },
      stubs: { gh: "" },
    });
    expect(run.status, run.out).toBe(0);
    return { out: check.out, did: run.calls.map((c) => (c.includes("git/refs") ? "tag" : c.includes("workflow run") ? "dispatch" : c)) };
  }

  it("tags and dispatches a new version", () => {
    expect(cut({}).did).toEqual(["tag", "dispatch"]);
  });

  it("dispatches again when the tag is on this commit and nothing came of it", () => {
    expect(cut({ tag: SHA }).did).toEqual(["dispatch"]);
  });

  it("leaves a tag that has a release run or a GitHub release", () => {
    expect(cut({ tag: SHA, runs: 1 }).did).toEqual([]);
    expect(cut({ tag: SHA, released: true }).did).toEqual([]);
  });

  it("says when the tag is on another commit", () => {
    const { did, out } = cut({ tag: "b".repeat(40) });
    expect(did).toEqual([]);
    expect(out).toContain(`already exists on ${"b".repeat(40)}`);
  });
});

describe("release, run twice", () => {
  const publish = (status) =>
    sh(step("release.yml", "cargo publish"), { cwd: root, env: { RELEASE_TAG: "v1.2.3" }, stubs: { curl: `printf ${status}`, cargo: "" } });
  const published = (r) => r.calls.some((c) => c.startsWith("cargo publish"));

  it("publishes a crate version only when crates.io doesn't have it", () => {
    expect(published(publish(404))).toBe(true);
    const again = publish(200);
    expect([again.status, published(again)]).toEqual([0, false]);
    const down = publish(503);
    expect([down.status, published(down)]).toEqual([1, false]);
  });

  it("creates a GitHub release only when there is none", () => {
    const create = (exists) =>
      sh(step("release.yml", "Create the release"), {
        cwd: root,
        env: { TAG: "v1.2.3" },
        stubs: { gh: `case "$2" in view) exit ${exists ? 0 : 1} ;; esac` },
      });
    const created = (r) => r.calls.some((c) => c.startsWith("gh release create"));
    expect(created(create(false))).toBe(true);
    const again = create(true);
    expect([again.status, created(again)]).toEqual([0, false]);
  });
});
