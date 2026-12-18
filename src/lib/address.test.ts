import { describe, expect, it } from "vitest";
import { buildMime, formatAddress, parseMailbox } from "./mime";
import { bareAddress, recipientAllowed } from "./access";

describe("parseMailbox (one strict mailbox)", () => {
  it("accepts bare addresses and Name <address>", () => {
    expect(parseMailbox("a@b.com")).toEqual({ address: "a@b.com" });
    expect(parseMailbox("  Alex S <a@b.com> ")).toEqual({ name: "Alex S", address: "a@b.com" });
    expect(parseMailbox("<a@b.com>")).toEqual({ address: "a@b.com" });
    expect(parseMailbox('"Doe, John" <j@b.com>')).toEqual({ name: "Doe, John", address: "j@b.com" });
    expect(parseMailbox('"Vivek \\"V\\"" <v@b.com>')).toEqual({ name: 'Vivek "V"', address: "v@b.com" });
    expect(parseMailbox("Jürgen Müller <j@b.com>")).toEqual({ name: "Jürgen Müller", address: "j@b.com" });
  });

  it("refuses lists, header injection and junk", () => {
    for (const bad of [
      "evil@x.com, <ok@allowed.com>",
      "evil@x.com <ok@allowed.com>, x",
      "x\r\nBcc: evil@x.com\r\nX: <ok@allowed.com>",
      "Name\n <ok@allowed.com>",
      "a@b.com\r\nBcc: e@x.com",
      "Evil; <ok@allowed.com>",
      "<evil@x.com> <ok@allowed.com>",
      'Bad "name <ok@allowed.com>',
      "a@b.com\u0000",
      "a,b@c.com",
      "not an address",
      "@b.com",
      "a@b",
      '"unterminated <ok@allowed.com>',
    ]) {
      expect(parseMailbox(bad), JSON.stringify(bad)).toBeNull();
    }
  });
});

describe("formatAddress / buildMime refuse what is not one mailbox", () => {
  it("throws instead of passing a raw string through", () => {
    expect(() => formatAddress("x\r\nBcc: evil@x.com\r\nX: <ok@allowed.com>")).toThrow(/address/);
    expect(() => buildMime({ from: "me@b.com", to: ["evil@x.com, <ok@allowed.com>"], subject: "s", text: "t" })).toThrow(/address/);
    expect(() => buildMime({ from: "me@b.com", to: ["ok@b.com"], bcc: ["a@b.com\r\nX: y"], subject: "s", text: "t" })).toThrow(/address/);
  });

  it("quotes names with specials", () => {
    expect(formatAddress('"Doe, John" <j@b.com>')).toBe('"Doe, John" <j@b.com>');
    expect(formatAddress('"Vivek \\"V\\"" <v@b.com>')).toBe('"Vivek \\"V\\"" <v@b.com>');
  });
});

describe("allowlist checks the parsed address", () => {
  const allow = ["@allowed.com"];
  it("refuses smuggled lists", () => {
    expect(recipientAllowed("evil@x.com, <ok@allowed.com>", allow)).toBe(false);
    expect(recipientAllowed("x\r\nBcc: evil@x.com\r\nX: <ok@allowed.com>", allow)).toBe(false);
    expect(recipientAllowed("Ok <ok@allowed.com>", allow)).toBe(true);
    expect(recipientAllowed('"Doe, John" <j@allowed.com>', allow)).toBe(true);
  });
  it("bareAddress uses the parser", () => {
    expect(bareAddress("Ok <OK@allowed.com>")).toBe("ok@allowed.com");
  });
});
