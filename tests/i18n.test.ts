import { readdirSync, readFileSync } from "node:fs";
import { expect, it, vi } from "vitest";
import { en } from "@/i18n/en";
import { hi } from "@/i18n/hi";

vi.mock("server-only", () => ({}));

it("has matching translation keys and no missing or blank strings", () => {
  function keys(value: unknown, path: string): string[] {
    if (Array.isArray(value)) {
      expect(value.length, path).toBeGreaterThan(0);
      // Hindi divides the day into more periods than English.
      return value.flatMap((item, i) => keys(item, path === "date.times" ? path + "[]" : path + i));
    }
    if (value && typeof value === "object") {
      return Object.entries(value).flatMap(([key, item]) => keys(item, path ? path + "." + key : key));
    }
    if (typeof value === "number") return [path + ":number"];
    expect(value, path).toBeTypeOf("string");
    expect(String(value).trim(), path).not.toBe("");
    return [path];
  }
  expect(new Set(keys(hi, ""))).toEqual(new Set(keys(en, "")));
});

it("keeps dictionary imports out of client components", () => {
  for (const file of readdirSync("src", { recursive: true, encoding: "utf8" })) {
    if (!/\.tsx?$/.test(file)) continue;
    const source = readFileSync("src/" + file, "utf8");
    if (!/^["']use client["']/m.test(source)) continue;
    expect(source, file).not.toMatch(/import\s+(?!type\b)[^;]*?from\s+["'](?:.*\/)?(?:i18n\/)?(?:en|hi|messages)["']/);
  }
});
