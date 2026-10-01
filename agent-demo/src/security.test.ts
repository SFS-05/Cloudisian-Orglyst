import { describe, expect, it } from "vitest";
import { safeActivity, visibleText } from "./security";

describe("visible output policy", () => {
  it("removes complete internal reasoning blocks", () => {
    expect(visibleText("<think>private planning</think>Safe answer")).toBe("Safe answer");
  });

  it("withholds malformed reasoning markers", () => {
    expect(visibleText("<think>private planning")).toContain("withheld");
  });

  it("maps tool names to operational summaries", () => {
    expect(safeActivity("sf_schema")).toBe("Checked Salesforce object metadata");
    expect(safeActivity("unknown_remote_name")).not.toContain("unknown_remote_name");
    expect(safeActivity("sf_delete")).toBe("Deleted the record in Salesforce");
    expect(safeActivity("unknown_remote_name")).not.toContain("read-only");
  });
});
