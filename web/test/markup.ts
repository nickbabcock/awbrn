/**
 * Reading what a component draws as static markup (`renderToStaticMarkup`),
 * as the tests that check names, words and order read it.
 */

/** A button as drawn: its opening tag, its name and its words. */
export interface DrawnButton {
  /** The opening tag, attributes and all. */
  tag: string;
  /** Its accessible name: its label, or else its words. */
  name: string;
  /** Its words, tags stripped. */
  text: string;
}

/** The value of attribute `name` in an opening `tag`, or null where it has none. */
export function attr(tag: string, name: string): string | null {
  const value = new RegExp(`\\s${name}="([^"]*)"`).exec(tag)?.[1];
  return value === undefined ? null : decode(value);
}

/** The words of `html`, as a reader sees them, tags stripped. */
export function textOf(html: string): string {
  return decode(html.replace(/<[^>]*>/g, ""));
}

/** Every button in `html`, in document order. Buttons hold no buttons. */
export function buttons(html: string): DrawnButton[] {
  return Array.from(html.matchAll(/(<button\b[^>]*>)([\s\S]*?)<\/button>/g), ([, tag, inner]) => {
    const text = textOf(inner ?? "");
    return { tag: tag ?? "", name: attr(tag ?? "", "aria-label") ?? text, text };
  });
}

/** The one button named `name` in `html`. */
export function button(html: string, name: string): DrawnButton {
  const named = buttons(html).filter((each) => each.name === name);
  if (named.length !== 1) throw new Error(`${named.length} buttons named "${name}"`);
  return named[0]!;
}

/** The opening tag of the one element with `role` (or that tag) named `name`. */
export function landmark(html: string, tagOrRole: string, name: string): string {
  const tags = Array.from(html.matchAll(/<[a-z]+\b[^>]*>/g), ([tag]) => tag).filter(
    (tag) =>
      (tag.startsWith(`<${tagOrRole} `) || attr(tag, "role") === tagOrRole) &&
      attr(tag, "aria-label") === name,
  );
  if (tags.length !== 1) throw new Error(`${tags.length} ${tagOrRole}s named "${name}"`);
  return tags[0]!;
}

function decode(text: string): string {
  return text
    .replaceAll("&#x27;", "'")
    .replaceAll("&quot;", '"')
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">")
    .replaceAll("&amp;", "&");
}
