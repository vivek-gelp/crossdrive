import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { HomeView } from "../../app/home-view";
import { PAID_FROM, PRICING } from "./home";

const render = (site: boolean, news: boolean) =>
  renderToStaticMarkup(createElement(HomeView, { site, endpoint: "https://instance.test/api/mcp", news: news ? createElement("section", { id: "news" }) : null }));

describe("pricing on the public site", () => {
  it("shows every option, the free self-host plan and the date paid options open", () => {
    const html = render(true, true);
    expect(html).toContain('id="pricing"');
    for (const p of PRICING) expect(html).toContain(p.name);
    expect(html).toContain(`Paid options open on ${PAID_FROM}`);
    expect(html).toContain('href="#news"');
    expect(html).toContain("USD 5");
  });

  it("is not on a self-hosted instance's own home page", () => {
    const html = render(false, true);
    expect(html).not.toContain('id="pricing"');
    expect(html).not.toContain("USD 49");
  });

  it("drops the news link when the sign-up is off", () => {
    expect(render(true, false)).not.toContain("Want to hear when paid options open");
  });
});
