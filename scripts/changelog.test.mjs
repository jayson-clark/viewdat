import { describe, expect, it } from "vitest";
import { cut, isDated, section } from "./changelog.mjs";

const repo = "https://example.com/r";
const changelog = `# Changelog

## [Unreleased]

### Fixed

- One thing.

## [1.0.0] - 2026-01-01

First.

[Unreleased]: ${repo}/compare/v1.0.0...HEAD
[1.0.0]: ${repo}/releases/tag/v1.0.0
`;

describe("changelog", () => {
  it("reads a section, without link definitions", () => {
    expect(section(changelog, "Unreleased")).toBe("### Fixed\n\n- One thing.");
    expect(section(changelog, "1.0.0")).toBe("First.");
    expect(section(changelog, "2.0.0")).toBeNull();
  });

  it("cuts a release from Unreleased", () => {
    const { text, notes } = cut(changelog, "1.1.0", "1.0.0", "2026-02-03");
    expect(notes).toBe("### Fixed\n\n- One thing.");
    expect(section(text, "Unreleased")).toBe("");
    expect(section(text, "1.1.0")).toBe(notes);
    expect(section(text, "1.0.0")).toBe("First.");
    expect(isDated(text, "1.1.0")).toBe(true);
    expect(text).toContain(`[Unreleased]: ${repo}/compare/v1.1.0...HEAD\n[1.1.0]: ${repo}/compare/v1.0.0...v1.1.0\n[1.0.0]: `);
    expect(() => cut(text, "1.2.0", "1.1.0", "2026-02-04")).toThrow("nothing to release");
  });
});
