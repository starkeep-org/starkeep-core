/**
 * What a chat app reads from a public link's page.
 *
 * The programs that draw a preview run no JavaScript, so the cloud writes the
 * link's title and the address of its picture into the head of the page.
 *
 * **The title is free text, and the page opens at the address where members are
 * signed in.** A title that became markup could act as the member in every app
 * there. Two locks stand in front of that: {@link escapeHtml} keeps the title
 * a text, and {@link LINK_PAGE_CONTENT_POLICY} keeps the browser from running
 * any script that is not a file of the cloud's own address. Pure functions with no
 * import, so that a browser test runs them as they are.
 */

export interface LinkPreview {
  readonly title: string;
  /** The app's name. */
  readonly appName: string;
  /** The link's absolute address. */
  readonly url: string;
  readonly picture: {
    readonly url: string;
    readonly type: string;
    readonly width: number;
    readonly height: number;
  } | null;
}

/**
 * The second lock. A script in the markup, an event handler and a
 * `javascript:` address do not run. `base-uri` keeps a `<base>` from leading
 * the page's own relative addresses elsewhere. Style, pictures and requests stay
 * as they are, because the visitor's page needs them.
 */
export const LINK_PAGE_CONTENT_POLICY = "script-src 'self'; object-src 'none'; base-uri 'none'";

const ENTITIES: Record<string, string> = {
  "&": "&amp;",
  "<": "&lt;",
  ">": "&gt;",
  '"': "&quot;",
  "'": "&#39;",
};

/**
 * Text that stays text, both between tags and inside a quoted attribute. A
 * control character becomes a space: none has a meaning in a title, and a
 * browser reads some of them in ways of its own.
 */
export function escapeHtml(text: string): string {
  const plain = text.replace(/[\u0000-\u001f\u007f-\u009f]/g, " ");
  return plain.replace(/[&<>"']/g, (c) => ENTITIES[c]!);
}

/**
 * The page with the preview in the place of its title. The installer checked
 * that the page holds exactly one title (`readPublicLinkPage`). `escape` is a
 * parameter for the test that opens a page without the first lock.
 */
export function withLinkPreview(page: string, preview: LinkPreview, escape = escapeHtml): string {
  const { title, appName, url, picture } = preview;
  const tags: Array<[attribute: "property" | "name", key: string, content: string]> = [
    ["property", "og:title", title],
    ["property", "og:url", url],
    ["property", "og:type", "website"],
    ["property", "og:site_name", appName],
    // WhatsApp wants a description that is not empty.
    ["property", "og:description", appName],
  ];
  if (picture) {
    tags.push(
      ["property", "og:image", picture.url],
      ["property", "og:image:type", picture.type],
      ["property", "og:image:width", String(picture.width)],
      ["property", "og:image:height", String(picture.height)],
      ["name", "twitter:card", "summary_large_image"],
    );
  }
  const head = [
    `<title>${escape(title)}</title>`,
    ...tags.map(([attribute, key, content]) => {
      return `<meta ${attribute}="${key}" content="${escape(content)}" />`;
    }),
  ].join("\n    ");
  // A function, because a replacement string would read "$&" in a title as a pattern.
  return page.replace(/<title>[^<]*<\/title>/, () => head);
}
