/**
 * A tiny element description the views return, and the one function that turns it into DOM. Text is
 * only ever a text node, never parsed as HTML; tags and attributes come from short allowlists, so no
 * value can become a link, an image, a script or an event handler.
 */
export interface VNode {
  tag: string;
  attrs: Record<string, string>;
  children: Child[];
}
export type Child = VNode | string | false | null | undefined;

export const ALLOWED_TAGS = new Set(["div", "span", "b", "button", "kbd", "pre", "code", "input", "textarea", "ol", "ul", "li", "h1", "h2", "p", "time"]);
const ALLOWED_ATTR = /^(?:class|title|type|tabindex|disabled|hidden|value|placeholder|maxlength|rows|datetime|role|aria-[a-z]+|data-[a-z]+(?:-[a-z]+)*)$/;

export function h(tag: string, attrs: Record<string, string> = {}, ...children: Child[]): VNode {
  return { tag, attrs, children };
}

/**
 * An attachment's preview. Not an `img` in general (that tag stays refused): only this node becomes
 * one, and only for a PNG `data:` URL of at most `MAX_THUMBNAIL_URL` characters, made by the host from
 * the file (main/attach.ts). The page's CSP allows `data:` images and nothing else remote.
 */
export const THUMBNAIL_TAG = "coop-thumbnail";
export const MAX_THUMBNAIL_URL = 24 * 1024;
const THUMBNAIL_URL = /^data:image\/png;base64,[A-Za-z0-9+/]+={0,2}$/;

export function thumbnail(url: string): VNode | null {
  return typeof url === "string" && url.length <= MAX_THUMBNAIL_URL && THUMBNAIL_URL.test(url) ? h(THUMBNAIL_TAG, { src: url }) : null;
}

/** The part of `Document` `mount` uses (a test passes a recording fake). */
export interface DocLike {
  createElement(tag: string): Element;
  createTextNode(text: string): Text;
}

export function mount(doc: DocLike, node: VNode | string): Element | Text {
  if (typeof node === "string") return doc.createTextNode(node);
  if (node.tag === THUMBNAIL_TAG) {
    const src = node.attrs.src ?? "";
    if (Object.keys(node.attrs).length !== 1 || node.children.length > 0 || src.length > MAX_THUMBNAIL_URL || !THUMBNAIL_URL.test(src)) {
      throw new Error("Thumbnail not allowed");
    }
    const img = doc.createElement("img");
    img.setAttribute("class", "th");
    img.setAttribute("alt", "");
    img.setAttribute("src", src);
    return img;
  }
  if (!ALLOWED_TAGS.has(node.tag)) throw new Error(`Tag not allowed: ${node.tag}`);
  const el = doc.createElement(node.tag);
  for (const [name, value] of Object.entries(node.attrs)) {
    if (!ALLOWED_ATTR.test(name)) throw new Error(`Attribute not allowed: ${name}`);
    el.setAttribute(name, value);
  }
  for (const child of node.children) {
    if (child === false || child === null || child === undefined || child === "") continue;
    el.appendChild(mount(doc, child));
  }
  return el;
}

/** Replaces `parent`'s children with `nodes`. */
export function draw(doc: DocLike, parent: Element, nodes: VNode[]): void {
  parent.replaceChildren(...nodes.map((n) => mount(doc, n)));
}
