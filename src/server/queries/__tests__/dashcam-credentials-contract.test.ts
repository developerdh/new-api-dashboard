import { readFile } from "node:fs/promises";

import { describe, expect, it } from "vitest";

import { fingerprintOfKey } from "@/server/queries/dashcam-tokens";

interface CredentialContract {
  description: string;
  cases: Array<{ key: string; prefixes: Record<string, string> }>;
}

const contractPath = new URL(
  "../../../../dashcam/testdata/credentials/contract.json",
  import.meta.url,
);

describe("采集/看板指纹契约（与 dashcam/credentials_contract_test.go 共用样例）", () => {
  it("同一 token 各形态指纹逐字节一致", async () => {
    const contract = JSON.parse(await readFile(contractPath, "utf8")) as CredentialContract;
    expect(contract.cases.length).toBeGreaterThan(0);
    for (const row of contract.cases) {
      for (const [prefix, want] of Object.entries(row.prefixes)) {
        expect(fingerprintOfKey(row.key, prefix), `${row.key} / ${prefix}`).toBe(want);
      }
    }
  });
});
