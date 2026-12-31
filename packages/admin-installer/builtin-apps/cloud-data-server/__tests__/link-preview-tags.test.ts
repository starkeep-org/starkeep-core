/**
 * What a chat app reads from a public link's page, and that no title becomes
 * markup. `browser/link-page.spec.ts` opens the same titles in real browsers.
 */
import { describe, expect, it } from "vitest";
import { withLinkPreview } from "../src/link-preview-tags.js";
import { HOSTILE_TITLES, PAGE } from "./link-page-fixture.js";

const URL_OF_LINK = "https://cloud.example.com/apps/photos/p/abcdefghijklmnopqrstuv";
const base = { appName: "Photos", url: URL_OF_LINK, picture: null };

/** Everything that the preview put in the place of the page's title. */
function headOf(html: string): string {
  const [before, after] = PAGE.split("<title>Photos</title>") as [string, string];
  expect(html.startsWith(before) && html.endsWith(after)).toBe(true);
  return html.slice(before.length, html.length - after.length);
}

const ENTITIES: Record<string, string> = { lt: "<", gt: ">", quot: '"', "#39": "'", amp: "&" };
const read = (html: string) =>
  html.replace(/&(lt|gt|quot|#39|amp);/g, (_, e: string) => ENTITIES[e]!);

/** The tags, held to the one form that the cloud writes, with each value as a reader gets it. */
function tagsOf(head: string): Record<string, string> {
  const [title, ...metas] = head.split("\n    ");
  const tags: Record<string, string> = {};
  tags["title"] = read(/^<title>([^<>"']*)<\/title>$/.exec(title!)![1]!);
  for (const meta of metas) {
    const m = /^<meta (?:property|name)="([a-z:_]+)" content="([^<>"']*)" \/>$/.exec(meta);
    expect(m, meta).not.toBeNull();
    tags[m![1]!] = read(m![2]!);
  }
  return tags;
}

describe("the head of a public link's page", () => {
  it("names the title, the app, the link and the picture", () => {
    const picture = { url: `https://x/1.png`, type: "image/png", width: 1200, height: 900 };
    expect(tagsOf(headOf(withLinkPreview(PAGE, { ...base, title: "Beach", picture })))).toEqual({
      title: "Beach",
      "og:title": "Beach",
      "og:url": URL_OF_LINK,
      "og:type": "website",
      "og:site_name": "Photos",
      "og:description": "Photos",
      "og:image": "https://x/1.png",
      "og:image:type": "image/png",
      "og:image:width": "1200",
      "og:image:height": "900",
      "twitter:card": "summary_large_image",
    });
    expect(tagsOf(headOf(withLinkPreview(PAGE, { ...base, title: "Beach" })))).not.toHaveProperty(
      "og:image",
    );
  });

  it.each([
    ...HOSTILE_TITLES,
    `Mum & Dad's "best" <b>day</b>`,
    "$& $` $' $1 $$",
    "&amp; &lt;b&gt;",
    "<!-- --> ]]>",
    "Ferien 2026 🏖️ 海",
    "x".repeat(200),
  ])("keeps the title a text: %s", (title) => {
    const tags = tagsOf(headOf(withLinkPreview(PAGE, { ...base, title, appName: title })));
    for (const key of ["title", "og:title", "og:site_name", "og:description"]) {
      expect(tags[key]).toBe(title);
    }
  });

  it("puts a space in the place of each control character", () => {
    const title = "a\0b\nc\u001bd\u0085e";
    expect(tagsOf(headOf(withLinkPreview(PAGE, { ...base, title })))["title"]).toBe("a b c d e");
  });
});
