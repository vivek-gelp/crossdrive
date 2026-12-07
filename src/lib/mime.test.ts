import { describe, expect, it } from "vitest";
import { base64Url, buildMime, cidFor, decodeBase64Url, encodeHeaderWord, formatAddress, htmlToText, plainToHtml, renderHtml, sanitizeEmailHtml } from "./mime";

const b64 = (s: string) => Buffer.from(s, "utf8").toString("base64");

function headersOf(raw: string): Record<string, string> {
  const head = raw.split("\r\n\r\n")[0]!;
  const out: Record<string, string> = {};
  for (const line of head.split("\r\n")) {
    const i = line.indexOf(":");
    if (i > 0) out[line.slice(0, i).toLowerCase()] = line.slice(i + 1).trim();
  }
  return out;
}

describe("base64url", () => {
  it("round-trips bytes without padding or +/", () => {
    const enc = base64Url("hi there? yes/no+maybeÿþ");
    expect(enc).not.toMatch(/[+/=]/);
    expect(Buffer.from(decodeBase64Url(enc)).toString("utf8")).toBe("hi there? yes/no+maybeÿþ");
  });
});

describe("header encoding", () => {
  it("leaves ASCII alone and RFC 2047-encodes anything else", () => {
    expect(encodeHeaderWord("Plain subject")).toBe("Plain subject");
    expect(encodeHeaderWord("Ankündigung Northwind")).toBe(`=?UTF-8?B?${b64("Ankündigung Northwind")}?=`);
  });
  it("formats addresses with an optional display name", () => {
    expect(formatAddress("a@b.com")).toBe("a@b.com");
    expect(formatAddress("Alex S <a@b.com>")).toBe("Alex S <a@b.com>");
    expect(formatAddress("Jürgen Müller <j@b.com>")).toBe(`=?UTF-8?B?${b64("Jürgen Müller")}?= <j@b.com>`);
    expect(formatAddress('"Quoted, Name" <q@b.com>')).toBe('"Quoted, Name" <q@b.com>');
  });
});

describe("buildMime", () => {
  const base = { from: "alex@acme.example", to: ["a@b.com"], subject: "Hello", text: "Body line 1\n\nBody line 2" };

  it("builds a single-part text/plain message with CRLF, Date and MIME-Version", () => {
    const raw = buildMime(base);
    expect(raw).not.toMatch(/[^\r]\n/);
    const h = headersOf(raw);
    expect(h.from).toBe("alex@acme.example");
    expect(h.to).toBe("a@b.com");
    expect(h.subject).toBe("Hello");
    expect(h["mime-version"]).toBe("1.0");
    expect(h.date).toMatch(/\d{4}/);
    expect(h["content-type"]).toBe('text/plain; charset="UTF-8"');
    expect(h["content-transfer-encoding"]).toBe("base64");
    const body = raw.split("\r\n\r\n")[1]!.replace(/\r\n/g, "");
    expect(Buffer.from(body, "base64").toString("utf8")).toBe("Body line 1\r\n\r\nBody line 2");
  });

  it("puts cc and bcc in headers and encodes a UTF-8 subject", () => {
    const h = headersOf(buildMime({ ...base, cc: ["c@b.com", "d@b.com"], bcc: ["e@b.com"], subject: "Über uns" }));
    expect(h.cc).toBe("c@b.com, d@b.com");
    expect(h.bcc).toBe("e@b.com");
    expect(h.subject).toBe(`=?UTF-8?B?${b64("Über uns")}?=`);
  });

  it("adds In-Reply-To and References for replies", () => {
    const h = headersOf(buildMime({ ...base, inReplyTo: "<m1@mail.gmail.com>", references: "<m0@mail.gmail.com> <m1@mail.gmail.com>" }));
    expect(h["in-reply-to"]).toBe("<m1@mail.gmail.com>");
    expect(h.references).toBe("<m0@mail.gmail.com> <m1@mail.gmail.com>");
  });

  it("emits multipart/alternative when an html part is given", () => {
    const raw = buildMime({ ...base, html: "<p>Body</p>" });
    const h = headersOf(raw);
    expect(h["content-type"]).toMatch(/^multipart\/alternative; boundary="([^"]+)"$/);
    const boundary = /boundary="([^"]+)"/.exec(h["content-type"]!)![1]!;
    const parts = raw.split(`--${boundary}`);
    expect(parts).toHaveLength(4); // preamble, text, html, closing
    expect(parts[1]).toContain('Content-Type: text/plain; charset="UTF-8"');
    expect(parts[2]).toContain('Content-Type: text/html; charset="UTF-8"');
    expect(parts[3]!.startsWith("--")).toBe(true);
  });

  it("wraps attachments in multipart/mixed with base64 lines of at most 76 chars and RFC 2231 filenames", () => {
    const bytes = new Uint8Array(200).map((_, i) => i);
    const raw = buildMime({
      ...base,
      html: "<p>Body</p>",
      attachments: [
        { filename: "2026-01-05_Acme_Report.pdf", mimeType: "application/pdf", bytes },
        { filename: "Übersicht.xlsx", mimeType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", bytes },
      ],
    });
    const h = headersOf(raw);
    expect(h["content-type"]).toMatch(/^multipart\/mixed; boundary="([^"]+)"$/);
    const outer = /boundary="([^"]+)"/.exec(h["content-type"]!)![1]!;
    const parts = raw.split(`--${outer}`);
    expect(parts).toHaveLength(5); // preamble, alternative, att1, att2, closing
    expect(parts[1]).toMatch(/Content-Type: multipart\/alternative; boundary="[^"]+"/);
    expect(parts[2]).toContain('Content-Type: application/pdf; name="2026-01-05_Acme_Report.pdf"');
    expect(parts[2]).toContain('Content-Disposition: attachment; filename="2026-01-05_Acme_Report.pdf"');
    expect(parts[2]).toContain("Content-Transfer-Encoding: base64");
    expect(parts[3]).toContain("filename*=UTF-8''%C3%9Cbersicht.xlsx");
    const attBody = parts[2]!.split("\r\n\r\n")[1]!.trim();
    for (const line of attBody.split("\r\n")) expect(line.length).toBeLessThanOrEqual(76);
    expect(Buffer.from(attBody.replace(/\r\n/g, ""), "base64")).toEqual(Buffer.from(bytes));
  });

  it("refuses a message without recipients", () => {
    expect(() => buildMime({ ...base, to: [] })).toThrow(/recipient/);
  });

  it("nests inline images as mixed > [alternative > [plain, related > [html, images]], attachments]", () => {
    const img = new Uint8Array([137, 80, 78, 71]);
    const raw = buildMime({
      ...base,
      html: '<p>Chart: <img src="cid:chart.png"></p>',
      attachments: [
        { filename: "chart.png", mimeType: "image/png", bytes: img, inline: true, contentId: "chart.png" },
        { filename: "data.csv", mimeType: "text/csv", bytes: new Uint8Array([97]) },
      ],
    });
    const h = headersOf(raw);
    const outer = /^multipart\/mixed; boundary="([^"]+)"$/.exec(h["content-type"]!)![1]!;
    const top = raw.split(`--${outer}`);
    expect(top).toHaveLength(4); // preamble, alternative, csv, closing
    expect(top[1]).toMatch(/^\r\nContent-Type: multipart\/alternative; boundary="([^"]+)"/);
    const alt = /boundary="([^"]+)"/.exec(top[1]!)![1]!;
    const altParts = top[1]!.split(`--${alt}`);
    expect(altParts[1]).toContain("Content-Type: text/plain");
    expect(altParts[2]).toMatch(/^\r\nContent-Type: multipart\/related; boundary="([^"]+)"; type="text\/html"/);
    const rel = /boundary="([^"]+)"/.exec(altParts[2]!)![1]!;
    const relParts = top[1]!.split(`--${rel}`);
    expect(relParts[1]).toContain("Content-Type: text/html");
    expect(relParts[2]).toContain('Content-Disposition: inline; filename="chart.png"\r\nContent-ID: <chart.png>');
    expect(top[2]).toContain('Content-Disposition: attachment; filename="data.csv"');
  });

  it("uses related without mixed when every part is inline, and refuses inline parts without html or with a bad cid", () => {
    const img = { filename: "logo.gif", mimeType: "image/gif", bytes: new Uint8Array([1]), inline: true, contentId: "logo" };
    expect(headersOf(buildMime({ ...base, html: '<img src="cid:logo">', attachments: [img] }))["content-type"]).toMatch(/^multipart\/alternative/);
    expect(() => buildMime({ ...base, attachments: [img] })).toThrow(/Inline images need an HTML part/);
    expect(() => buildMime({ ...base, html: "<p>x</p>", attachments: [{ ...img, contentId: "a>b\r\nX: y" }] })).toThrow(/needs a cid/);
  });

  it("never lets a filename or MIME type break the part headers", () => {
    const raw = buildMime({ ...base, attachments: [{ filename: "a\r\nX-Evil: 1.txt", mimeType: "text/plain\r\nX-Evil: 1", bytes: new Uint8Array([1]) }] });
    expect(raw).not.toMatch(/\r\nX-Evil/);
    expect(raw).toContain("Content-Type: application/octet-stream;");
  });
});

describe("cidFor and plainToHtml", () => {
  it("derives a Content-ID from a filename and renders a plain signature line by line", () => {
    expect(cidFor("Q3 chart (final).png")).toBe("Q3_chart__final_.png");
    expect(plainToHtml("Alex <CEO>\nAcme & Co")).toBe("Alex &lt;CEO&gt;<br>Acme &amp; Co");
  });
});

describe("renderHtml", () => {
  it("escapes html, makes paragraphs, line breaks, links and bold", () => {
    const html = renderHtml("Hi <b>there</b>,\nsee https://example.com/a?b=1 and [the doc](https://docs.example.com).\n\n**Thanks**\nAlex");
    expect(html).toBe(
      "<p>Hi &lt;b&gt;there&lt;/b&gt;,<br>see <a href=\"https://example.com/a?b=1\">https://example.com/a?b=1</a> and <a href=\"https://docs.example.com\">the doc</a>.</p>" +
        "<p><b>Thanks</b><br>Alex</p>",
    );
  });
  it("renders - and * bullet lines as a list", () => {
    expect(renderHtml("Items:\n- one\n- two")).toBe("<p>Items:</p><ul><li>one</li><li>two</li></ul>");
  });
  const TABLE = '<table cellpadding="6" cellspacing="0" border="1" style="border-collapse:collapse;border:1px solid #ccc">';
  it("renders a pipe table with alignment, escaping and inline links and bold in cells", () => {
    const html = renderHtml("Quotes:\n| Site | kW | Note |\n|:---|:---:|---:|\n| Neppathur | 250 | **ok** <b> |\n| [Plan](https://x.example/p) | 5 \\| 6 |");
    expect(html).toBe(
      "<p>Quotes:</p>" +
        TABLE +
        '<thead><tr><th style="background:#f2f2f2;text-align:left">Site</th><th style="background:#f2f2f2;text-align:center">kW</th><th style="background:#f2f2f2;text-align:right">Note</th></tr></thead>' +
        '<tbody><tr><td style="text-align:left">Neppathur</td><td style="text-align:center">250</td><td style="text-align:right"><b>ok</b> &lt;b&gt;</td></tr>' +
        '<tr><td style="text-align:left"><a href="https://x.example/p">Plan</a></td><td style="text-align:center">5 | 6</td><td style="text-align:right"></td></tr></tbody></table>',
    );
  });
  it("accepts tables without outer pipes and text after them in the same block", () => {
    expect(renderHtml("a | b\n--- | ---\n1 | 2\nThanks")).toBe(
      TABLE + '<thead><tr><th style="background:#f2f2f2;text-align:left">a</th><th style="background:#f2f2f2;text-align:left">b</th></tr></thead><tbody><tr><td>1</td><td>2</td></tr></tbody></table>' +
        "<p>Thanks</p>",
    );
  });
  it("keeps lines with a pipe but no separator row as text", () => {
    expect(renderHtml("Plan A | Plan B\nboth fine")).toBe("<p>Plan A | Plan B<br>both fine</p>");
    expect(renderHtml("| a | b |\n| 1 | 2 |")).toBe("<p>| a | b |<br>| 1 | 2 |</p>");
    expect(renderHtml("| a | b |\n|---|")).toBe("<p>| a | b |<br>|---|</p>");
  });
  it("renders # to ### headings and leaves #tags alone", () => {
    expect(renderHtml("# Title\n## Part <2>\n### Sub\n#tag\n#### four")).toBe("<h1>Title</h1><h2>Part &lt;2&gt;</h2><h3>Sub</h3><p>#tag<br>#### four</p>");
  });
});

describe("sanitizeEmailHtml", () => {
  it("keeps cid: image sources for inline parts", () => {
    expect(sanitizeEmailHtml('<img src="cid:chart.png" alt="c">')).toBe('<img src="cid:chart.png" alt="c">');
  });
  it("removes scripts, frames, plug-ins, forms and svg", () => {
    const out = sanitizeEmailHtml(
      '<p>Hi</p><script>alert(1)</script><SCRIPT src="x.js"></SCRIPT><iframe src="https://x.example"></iframe><object data="x"></object><embed src="x">' +
        '<form action="https://x.example"><input name="q"><button>Go</button></form><svg><script>alert(2)</script></svg><scr<script>x</script>ipt>alert(3)</script><p>Bye</p>',
    );
    expect(out).not.toMatch(/<script|<iframe|<object|<embed|<form|<input|<button|<svg|alert\([12]\)/i);
    expect(out).toContain("<p>Hi</p>");
    expect(out).toContain("<p>Bye</p>");
  });
  it("strips event handlers and script URLs, keeps safe links and images", () => {
    const out = sanitizeEmailHtml(
      '<a href="javascript:alert(1)" onclick="x()">a</a><a HREF=" JaVa&#x09;script&colon;alert(1)">b</a><img src=x onerror=alert(1)><img/src="x"/onload="y()">' +
        '<a href="vbscript:x">c</a><a href="data:text/html,<b>">d</a><img src="data:image/png;base64,AAAA"><a href="https://ok.example/?a=1&amp;b=2">e</a><a href="mailto:a@b.com">f</a>',
    );
    expect(out).not.toMatch(/javascript|vbscript|data:text|onclick|onerror|onload/i);
    expect(out).toContain('<img src="data:image/png;base64,AAAA">');
    expect(out).toContain('<a href="https://ok.example/?a=1&amp;b=2">e</a>');
    expect(out).toContain('<a href="mailto:a@b.com">f</a>');
    expect(out).toContain('<a>a</a>');
  });
  it("keeps tables, inline styles and <style>, cleaning dangerous CSS", () => {
    const html =
      '<html><head><style>@import url(https://x.example/a.css); td{color:#333;background:url(javascript:alert(1))} p{width:expression(alert(1))}</style></head>' +
      '<body><table border="1" style="border-collapse:collapse"><tr><th style="background:#eee">A</th><td style="text-align:right">1</td></tr></table>' +
      '<p style="width:expression(alert(1))">x</p></body></html>';
    const out = sanitizeEmailHtml(html);
    expect(out).toContain('<table border="1" style="border-collapse:collapse"><tr><th style="background:#eee">A</th><td style="text-align:right">1</td></tr></table>');
    expect(out).toMatch(/<style>.*td\{color:#333;background:none\}.*<\/style>/);
    expect(out).not.toMatch(/@import|javascript|expression\(/i);
    expect(out).toContain("<p>x</p>");
  });
  it("does not let comments or style text hide live markup", () => {
    const a = sanitizeEmailHtml('<!-- c --><p title="--><img src=x onerror=alert(1)>">t</p><style><!--</style><img src=x onerror=alert(2)>-->');
    expect(a).not.toMatch(/<img[^>]*onerror/);
    expect(a).toContain('<!-- c --><p title="--&gt;&lt;img src=x onerror=alert(1)&gt;">t</p><style>!--</style><img src="x">');
    expect(sanitizeEmailHtml('<img src=x onerror="alert(1)" title=\'a')).not.toMatch(/onerror/);
  });
});

describe("htmlToText", () => {
  it("drops tags, scripts and styles, keeps block structure and decodes entities", () => {
    const text = htmlToText(
      '<html><head><style>p{color:red}</style><script>x()</script></head><body><div>Hello&nbsp;<b>Alex</b>,</div><p>Line&amp;one<br>two</p><ul><li>A &lt; B</li><li>C</li></ul><a href="https://x.y/z">link</a></body></html>',
    );
    expect(text).toBe("Hello Alex,\n\nLine&one\ntwo\n\n- A < B\n- C\n\nlink (https://x.y/z)");
  });
  it("collapses runs of blank lines and trims", () => {
    expect(htmlToText("<p></p><p>  a  </p><p></p><p></p><p>b</p>  ")).toBe("a\n\nb");
  });
  it("does not repeat the url when the anchor text is the url", () => {
    expect(htmlToText('<a href="https://x.y">https://x.y</a>')).toBe("https://x.y");
  });
});
