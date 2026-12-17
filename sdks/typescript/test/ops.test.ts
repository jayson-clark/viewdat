import { expect, it } from "vitest";
import { ops } from "@viewdat/server";

it("formErrors sets the given errors and clears every other field's", () => {
  expect(ops.formErrors("signup", ["email", "password", "name"], { email: "That email is already registered.", name: null })).toEqual({
    op: "setState",
    values: { "signup.error.email": "That email is already registered.", "signup.error.password": null, "signup.error.name": null },
  });
});

it("formErrors with no errors clears them all, and sets an error for a field it wasn't told about", () => {
  expect(ops.formErrors("f", ["a", "b"])).toEqual({ op: "setState", values: { "f.error.a": null, "f.error.b": null } });
  expect(ops.formErrors("f", ["a"], { c: "x" })).toEqual({ op: "setState", values: { "f.error.a": null, "f.error.c": "x" } });
});
