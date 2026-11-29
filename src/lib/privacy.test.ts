import type { ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it } from "vitest";
import { SERVICES } from "./services/index";

const { default: Privacy } = await import("../../app/privacy/page");
const { default: Terms } = await import("../../app/terms/page");

const html = () => renderToStaticMarkup(Privacy() as ReactElement);
const unescape = (s: string) => s.replace(/&amp;/g, "&").replace(/&#x27;/g, "'").replace(/&quot;/g, '"');

afterEach(() => {
  delete process.env.CROSSDRIVE_OPERATOR;
  delete process.env.CROSSDRIVE_CONTACT;
});

describe("/privacy", () => {
  it("names every registered service with what it reads and, when it has write tools, what it may write", () => {
    const page = unescape(html());
    for (const s of SERVICES) {
      expect(page, s.id).toContain(`${s.name}:`);
      expect(page, s.id).toContain(unescape(s.levels.read));
      if (s.tools.some((t) => t.level === "write")) expect(page, s.id).toContain(unescape(s.levels.write));
    }
  });

  it("states storage, retention, sharing and deletion, with a stable data-deletion anchor", () => {
    const page = unescape(html());
    expect(page).toContain('id="data-deletion"');
    expect(page).toContain('id="services"');
    for (const phrase of ["expire after 7 days", "at most 500 of each per label and for 7 days", "not used to develop, improve or train", "does not use any data to train", "permanently deletes", "Disconnect"]) {
      expect(page).toContain(phrase);
    }
  });

  it("shows the operator's name and contact only from configuration", () => {
    expect(html()).toContain("has not published contact details");
    process.env.CROSSDRIVE_OPERATOR = "Example Operator";
    process.env.CROSSDRIVE_CONTACT = "privacy@example.com";
    const page = html();
    expect(page).toContain("Example Operator");
    expect(page).toContain('href="mailto:privacy@example.com"');
  });

  it("terms point to the service list and the approval queue", () => {
    const t = renderToStaticMarkup(Terms() as ReactElement);
    expect(t).toContain('href="/privacy#services"');
    expect(t).toContain("Ask me first");
  });
});
