import { describe, expect, it } from "vitest";
import { github } from "./github/service";
import { assertServiceShape } from "./index";
import { accountOptions, assertToolOption, normaliseOptions, optionWords } from "./options";
import type { ServiceDef } from "./types";

describe("service options", () => {
  it("the shape check refuses a tool that names an undeclared option, and bad or duplicate option ids", () => {
    const merge = github.tools.find((t) => t.name === "github_pull_merge")!;
    expect(() => assertServiceShape({ ...github, options: [] } as ServiceDef)).toThrow(/does not declare/);
    expect(() => assertServiceShape({ ...github, tools: [merge], options: [...github.options!, github.options![1]!] } as ServiceDef)).toThrow(/duplicate option/);
    expect(() => assertServiceShape({ ...github, tools: [], options: [{ id: "Bad Id", title: "x", description: "y" }] } as ServiceDef)).toThrow(/option id/);
    expect(() => assertServiceShape(github)).not.toThrow();
  });

  it("only declared options count; stored unknown ids are ignored, never trusted", () => {
    expect(accountOptions(github, { options: ["merge", "root-access", "merge"] })).toEqual(["merge"]);
    expect(optionWords(github, { options: ["actions"] })).toBe("options: Run GitHub Actions");
    expect(optionWords(github, {})).toBe("");
    expect(normaliseOptions(github, ["actions", "merge"])).toEqual(["merge", "actions"]);
    expect(() => normaliseOptions(github, ["root-access"])).toThrow(/no option/);
    const merge = github.tools.find((t) => t.name === "github_pull_merge")!;
    expect(() => assertToolOption(github, merge, { label: "code", options: ["root-access"] })).toThrow(/"Merge and approve pull requests" option, which is off for code/);
    expect(() => assertToolOption(github, merge, { label: "code", options: ["merge"] })).not.toThrow();
  });
});
