export function validateTitle(rawTitle: string): string {
  if (typeof rawTitle !== "string") {
    throw new Error("Title must be a string");
  }
  if (rawTitle.length === 0 || rawTitle.length > 200) {
    throw new Error("Title length must be between 1 and 200 characters");
  }
  if (rawTitle !== rawTitle.trim()) {
    throw new Error("Title must not have leading or trailing whitespace");
  }
  if (/[\r\n\u0000-\u001F\u007F]/.test(rawTitle)) {
    throw new Error("Title must not contain newlines or control characters");
  }
  if (rawTitle === "." || rawTitle === "..") {
    throw new Error("Title must not be '.' or '..'");
  }
  return rawTitle;
}

export function normalizeLineEndings(text: string): string {
  if (text.includes("\u0000")) {
    throw new Error("Text must not contain NUL bytes");
  }
  return text.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
}

export function encodePathSegment(segment: string): string {
  return encodeURIComponent(segment.toWellFormed()).replace(
    /[!'()*]/g,
    (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`,
  );
}

/**
 * Cosense URL convention: ASCII spaces are converted to underscores before percent-encoding.
 */
export function encodeTitleForUrl(title: string): string {
  return encodePathSegment(title.replace(/ /g, "_"));
}

export function encodeTitleForReadableLink(title: string): string {
  return title
    .replace(/ /g, "_")
    .replace(/[/%?#\\<>\p{Cc}]|\s/gu, (c) => encodeURIComponent(c))
    .replace(/'/g, "%27");
}

export function buildPageUrl(origin: string, project: string, title: string): string {
  const cleanOrigin = origin.replace(/\/+$/, "");
  return `${cleanOrigin}/${encodePathSegment(project)}/${encodeTitleForUrl(title)}`;
}
