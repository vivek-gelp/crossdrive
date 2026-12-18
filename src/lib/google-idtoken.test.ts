import { describe, expect, it } from "vitest";
import { emailFromIdTokenPayload } from "./google";

describe("emailFromIdTokenPayload", () => {
  it("needs email_verified to be exactly true", () => {
    expect(emailFromIdTokenPayload({ email: "Alex@Example.com", email_verified: true, sub: "1" })).toEqual({ email: "alex@example.com", sub: "1" });
    for (const v of [undefined, false, "true", 1]) {
      expect(() => emailFromIdTokenPayload({ email: "alex@example.com", email_verified: v, sub: "1" }), String(v)).toThrow(/verified/);
    }
    expect(() => emailFromIdTokenPayload({ email_verified: true, sub: "1" })).toThrow(/verified/);
  });
});
