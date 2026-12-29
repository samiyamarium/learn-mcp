import type { ClientMetadataResourceFetch } from "@better-auth/oauth-provider";

/**
 * The network transport Better Auth's CIMD plugin uses to fetch a client's
 * Client ID Metadata Document (and any `jwks_uri` that document names).
 *
 * Kept, but not wired in right now: src/auth.ts leaves the `cimd` plugin
 * commented out because ChatGPT's metadata document is fetched from
 * https://chatgpt.com/oauth/client.json, which OpenAI's bot protection refuses
 * to serve to the Workers runtime. Clients therefore use Dynamic Client
 * Registration. This file is the transport to pass to the plugin if that ever
 * changes; NOTES.md explains the trade-off.
 *
 * The CIMD security boundary requires the hostname to be resolved once and the
 * connection pinned to the approved address, which a plain `fetch()` wrapper
 * cannot guarantee. On Cloudflare Workers the runtime already provides that
 * guarantee at its network boundary: Workers cannot reach loopback, private or
 * link-local addresses. This transport adds the portable checks the plugin
 * expects (HTTPS only, no credentials, no fragment, GET/HEAD only, no
 * redirects) and leaves address pinning to the Workers runtime.
 */
export const fetchClientMetadataResource: ClientMetadataResourceFetch = async (
  input,
  init,
) => {
  const url =
    input instanceof Request
      ? new URL(input.url)
      : input instanceof URL
        ? new URL(input.href)
        : new URL(input);

  assertPublicHttpsUrl(url);

  const method = (init?.method ?? "GET").toUpperCase();
  if (method !== "GET" && method !== "HEAD") {
    throw new Error(
      `CIMD metadata pulls only support GET and HEAD, not ${method}.`,
    );
  }

  const response = await globalThis.fetch(url, {
    ...init,
    method,
    // A redirect could send the validated URL somewhere else after our checks.
    redirect: "manual",
  });

  // 304 is not a redirect: the CIMD plugin revalidates a cached document with
  // If-None-Match and handles "not modified" itself. Only real redirects are
  // refused here.
  if (
    response.status >= 300 &&
    response.status < 400 &&
    response.status !== 304
  ) {
    throw new Error("CIMD metadata fetches must not redirect.");
  }

  return response;
};

function assertPublicHttpsUrl(url: URL): void {
  if (url.protocol !== "https:") {
    throw new Error("CIMD metadata URLs must use HTTPS.");
  }
  if (url.username !== "" || url.password !== "") {
    throw new Error("CIMD metadata URLs must not contain credentials.");
  }
  if (url.hash !== "") {
    throw new Error("CIMD metadata URLs must not contain a fragment.");
  }

  const hostname = url.hostname.toLowerCase();
  if (
    hostname === "localhost" ||
    hostname.endsWith(".localhost") ||
    hostname.endsWith(".local") ||
    hostname.endsWith(".internal") ||
    hostname.endsWith(".home.arpa")
  ) {
    throw new Error(`CIMD metadata host "${hostname}" is not public.`);
  }

  if (isPrivateAddress(hostname)) {
    throw new Error(`CIMD metadata host "${hostname}" is not public.`);
  }
}

/** Rejects literal addresses that point at a local or special-use network. */
function isPrivateAddress(hostname: string): boolean {
  const ipv6 = hostname.startsWith("[") && hostname.endsWith("]");
  const address = ipv6 ? hostname.slice(1, -1) : hostname;

  if (ipv6) {
    const lower = address.toLowerCase();
    return (
      lower === "::" ||
      lower === "::1" ||
      lower.startsWith("fc") ||
      lower.startsWith("fd") ||
      lower.startsWith("fe8") ||
      lower.startsWith("fe9") ||
      lower.startsWith("fea") ||
      lower.startsWith("feb") ||
      lower.startsWith("ff") ||
      lower.startsWith("::ffff:127.") ||
      lower.startsWith("::ffff:10.") ||
      lower.startsWith("::ffff:192.168.")
    );
  }

  const octets = address.split(".");
  if (octets.length !== 4 || octets.some((part) => !/^\d{1,3}$/.test(part))) {
    return false; // A hostname, not an IPv4 literal.
  }

  const [a, b] = octets.map(Number) as [number, number, number, number];
  return (
    a === 0 ||
    a === 10 ||
    a === 127 ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    (a === 100 && b >= 64 && b <= 127) ||
    (a === 192 && b === 0) ||
    (a === 198 && (b === 18 || b === 19)) ||
    a >= 224
  );
}
