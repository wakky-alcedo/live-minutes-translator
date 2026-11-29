/* Cloudflare Access JWT validation.
   Per https://developers.cloudflare.com/cloudflare-one/access-controls/applications/http-apps/authorization-cookie/validating-json/
   - token: the Cf-Access-Jwt-Assertion request header (the CF_Authorization cookie is not guaranteed, so it is not used)
   - keys:  https://<team>.cloudflareaccess.com/cdn-cgi/access/certs
   - checks: RS256 signature, iss = team domain, aud = application AUD tag, exp (required)            */
import { createRemoteJWKSet, jwtVerify } from "jose";
import { createHash } from "node:crypto";

export const JWT_HEADER = "cf-access-jwt-assertion";

export function makeVerifier({ teamDomain, aud }, { keys } = {}) {
  const jwks = keys || createRemoteJWKSet(new URL("/cdn-cgi/access/certs", teamDomain), {
    cooldownDuration: 30_000,          // refetch at most every 30 s on an unknown kid (key rotation)
    cacheMaxAge: 10 * 60_000,
  });
  return async function verify(headers) {
    const raw = headers[JWT_HEADER];
    const token = Array.isArray(raw) ? null : raw;
    if (typeof token !== "string" || !token || token.length > 8192) throw new Error("no token");
    const { payload } = await jwtVerify(token, jwks, {
      issuer: teamDomain,
      audience: aud,
      algorithms: ["RS256"],
      requiredClaims: ["exp"],
      clockTolerance: 30,
    });
    const sub = typeof payload.sub === "string" && payload.sub ? payload.sub
      : typeof payload.email === "string" ? payload.email : "";
    if (!sub) throw new Error("no subject");
    const email = typeof payload.email === "string" ? payload.email : "";
    return { sub, email, name: nameFrom(email || sub), exp: payload.exp };
  };
}

/* the name shown to the others (presence, version history): the part of the login before "@".
   The whole address is never shown or sent to other people. */
export function nameFrom(login) {
  const s = String(login || "").split("@")[0].replace(/[\u0000-\u001f\u007f<>]/g, "").trim().slice(0, 32);
  return s || "?";
}

/* the WebSocket upgrade must come from our own page */
export function originOk(headers, hostname) {
  const o = headers.origin;
  if (typeof o !== "string") return false;
  try {
    const u = new URL(o);
    return u.protocol === "https:" && u.hostname === hostname && (u.port === "" || u.port === "443");
  } catch { return false; }
}

/* short, salted id for logs: never log e-mail addresses or names */
export function logId(sub, salt) {
  return createHash("sha256").update(salt + "\0" + sub).digest("hex").slice(0, 8);
}

/* requests that came through Cloudflare carry these; the dev listener refuses them */
export function viaCloudflare(headers) {
  return !!(headers["cf-ray"] || headers["cf-connecting-ip"] || headers[JWT_HEADER] || headers["cf-visitor"]);
}

/* identity added by `tailscale serve`; absent for tagged devices and for anything not proxied by serve */
export function tailscaleIdent(headers, allowed = []) {
  const login = headers["tailscale-user-login"];
  if (typeof login !== "string" || !login || login.length > 320) return null;
  const l = login.trim().toLowerCase();
  if (allowed.length && !allowed.includes(l)) return null;
  return { sub: "ts:" + l, name: nameFrom(l), exp: 0 };
}

export function originIs(headers, hostname, scheme = "https:") {
  const o = headers.origin;
  if (typeof o !== "string") return false;
  try { const u = new URL(o); return u.protocol === scheme && u.hostname === hostname && (u.port === "" || u.port === (scheme === "https:" ? "443" : "80")); }
  catch { return false; }
}
