import { afterEach, describe, expect, it } from "vitest";
import { closeApp, loadApp } from "../helpers/app";

afterEach(() => closeApp());

describe("PLAID_CLIENT_ID / PLAID_SECRET (lib/env.ts)", () => {
  it("drops surrounding whitespace pasted into a dashboard", async () => {
    await loadApp({ PLAID_CLIENT_ID: " client-abc\n", PLAID_SECRET: "secret-xyz \n" });
    const { env } = await import("@/lib/env");
    expect(env.PLAID_CLIENT_ID).toBe("client-abc");
    expect(env.PLAID_SECRET).toBe("secret-xyz");
  });

  it("still refuses a blank value", async () => {
    await expect(loadApp({ PLAID_SECRET: "   " })).rejects.toThrow(/PLAID_SECRET/);
  });
});
