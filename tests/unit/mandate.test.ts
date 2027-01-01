import { describe, expect, test } from "bun:test";
import { matchKeywords } from "../../src/orchestrator/mandate.ts";

describe("mandate keywords", () => {
  test("match whole words and phrases, case-insensitively, with spaces, hyphens and underscores alike", () => {
    const keywords = ["ETL", "data warehouse", "data quality"];
    expect(matchKeywords("Build an etl job", keywords)).toEqual(["ETL"]);
    expect(matchKeywords("A reusable Data-Warehouse loader", keywords)).toEqual(["data warehouse"]);
    expect(matchKeywords("data_quality\nchecks", keywords)).toEqual(["data quality"]);
    expect(matchKeywords("ETL, then the data  warehouse.", keywords)).toEqual([
      "ETL",
      "data warehouse",
    ]);
  });

  test("never match inside another word", () => {
    expect(matchKeywords("Settle the kettle metrics", ["ETL", "tle"])).toEqual([]);
    expect(matchKeywords("warehouses of data", ["data warehouse"])).toEqual([]);
  });
});
