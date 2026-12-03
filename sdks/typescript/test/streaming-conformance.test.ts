import { describe, expect, it } from "vitest";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { jcs } from "../src/jcs.js";
import { runProgressive, runStream } from "./streaming-fixtures.js";

const base = join(import.meta.dirname, "../../../spec/conformance/fixtures");
const load = (kind: string) =>
  readdirSync(join(base, kind))
    .filter((f) => f.endsWith(".json"))
    .flatMap((file) => {
      const data = JSON.parse(readFileSync(join(base, kind, file), "utf8"));
      return (Array.isArray(data) ? data : [data]).map((fx: any) => ({ file, fx }));
    });

/** Exact comparison of canonical JSON (RFC 8785), line by line or message by message. */
const canon = (v: unknown) => JSON.parse(jcs(v));

describe("progressive conformance fixtures", () => {
  for (const { file, fx } of load("progressive")) {
    it(`${file}: ${fx.description}`, async () => {
      const r = await runProgressive(fx);
      expect(canon(r.progressive)).toEqual(canon(fx.expect.progressive));
      expect(canon(r.plain)).toEqual(canon(fx.expect.plain));
    });
  }
});

describe("stream conformance fixtures", () => {
  for (const { file, fx } of load("stream")) {
    it(`${file}: ${fx.description}`, async () => {
      const r = await runStream(fx);
      expect(Object.keys(r.hello).filter((k) => k !== "recoveryWindow")).toEqual([]);
      expect(canon(r.expect)).toEqual(canon(fx.expect));
      expect(canon(r.others)).toEqual(canon(fx.others ?? []));
      expect(canon(r.steps)).toEqual(canon(fx.steps ?? []));
    });
  }
});

describe("the streaming runners can fail", () => {
  it("detects wrong expectations", async () => {
    const prog = load("progressive").find((f) => f.file === "completion-order.json")!.fx;
    const swapped = structuredClone(prog);
    swapped.expect.progressive.lines.push(swapped.expect.progressive.lines.splice(1, 1)[0]);
    expect(canon((await runProgressive(swapped)).progressive)).not.toEqual(canon(swapped.expect.progressive));
    const st = structuredClone(load("stream").find((f) => f.file === "replay-edges.json")!.fx);
    st.expect.pop();
    expect(canon((await runStream(st)).expect)).not.toEqual(canon(st.expect));
  });
});
