// The site's name and the path it is served under, as the server writes them at the top of the
// shell's head from SITE_NAME and BASE_PATH (crates/server/src/pages.rs, docs/CONFIG.md). Read
// once: neither changes while a page is open.

/** The name when the server says none: the dev server, or a shell served as a file. */
const DEFAULT_NAME = "rbitcoin.space";

/** What BASE_PATH may be (`config::base_path`): `/` and URL-safe segments, or nothing. */
const BASE = /^(?:\/(?!\.\.?(?:\/|$))[A-Za-z0-9._~-]+)*$/;

function meta(name: string): string | undefined {
  if (typeof document === "undefined") return undefined;
  return document.querySelector<HTMLMetaElement>(`meta[name="${name}"]`)?.content;
}

/** What the header, footer and titles call the site. */
export const SITE_NAME: string = meta("site-name") ?? DEFAULT_NAME;

/** The path every page, file and API is under: `""` at the root, else `/explorer` and the like. */
export const BASE_PATH: string = basePath(meta("base-path"));

/** A base path as the server wrote it, or the root for anything it would not have written. */
export function basePath(written: string | undefined): string {
  return written !== undefined && BASE.test(written) ? written : "";
}

/** `/x` under the base path. */
export function underBase(path: string, base = BASE_PATH): string {
  return `${base}${path}`;
}

/**
 * A browser path without the base path: `/explorer/tx/ab` → `/tx/ab`, `/explorer` → `/`. A path
 * outside it is returned as it is; the server never serves the app there.
 */
export function stripBase(pathname: string, base = BASE_PATH): string {
  if (base === "") return pathname;
  if (pathname === base) return "/";
  return pathname.startsWith(`${base}/`) ? pathname.slice(base.length) : pathname;
}
