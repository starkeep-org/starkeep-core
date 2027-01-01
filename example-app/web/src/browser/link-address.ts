/**
 * The path of a public link. Its last segment is the title, so a recipient sees
 * what the link opens. The platform reads nothing from it. A cloud can refuse an
 * address with an encoded slash, backslash or `%`, so a hyphen stands in.
 */
export function linkPath(linkToken: string, title: string): string {
  const name = title.replace(/[\u0000-\u001f\u007f/\\%]/g, "-").trim();
  return `/public-shares/${linkToken}/file/${encodeURIComponent(name || "file")}`;
}
