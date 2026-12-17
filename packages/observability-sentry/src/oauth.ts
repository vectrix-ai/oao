import { createHash, randomBytes } from "node:crypto";
import { parseDsn } from "./sentry.js";

export interface SentryOAuthOptions {
  clientId: string;
  clientSecret: string;
  redirectUri: string;
  fetch?: typeof fetch;
}
const slug = /^[a-zA-Z0-9_-]{1,128}$/u;
export class SentryOAuth {
  constructor(private readonly config: SentryOAuthOptions) {}
  start() {
    const state = randomBytes(32).toString("base64url");
    const verifier = randomBytes(32).toString("base64url");
    const url = new URL("https://sentry.io/oauth/authorize/");
    url.search = new URLSearchParams({
      response_type: "code",
      client_id: this.config.clientId,
      redirect_uri: this.config.redirectUri,
      scope: "org:read project:read",
      state,
      code_challenge_method: "S256",
      code_challenge: createHash("sha256").update(verifier).digest("base64url"),
    }).toString();
    return { state, verifier, url: url.href };
  }
  private async request(path: string, init: RequestInit) {
    const response = await (this.config.fetch ?? fetch)(
      "https://sentry.io" + path,
      { ...init, redirect: "error", signal: AbortSignal.timeout(8000) },
    );
    if (!response.ok) throw new Error("Sentry request failed");
    return response;
  }
  async exchange(code: string, verifier: string) {
    const response = await this.request("/oauth/token/", {
      method: "POST",
      body: new URLSearchParams({
        client_id: this.config.clientId,
        client_secret: this.config.clientSecret,
        grant_type: "authorization_code",
        redirect_uri: this.config.redirectUri,
        code,
        code_verifier: verifier,
      }),
    });
    const data = (await response.json()) as { access_token?: unknown };
    if (typeof data.access_token !== "string" || !data.access_token)
      throw new Error("Missing token");
    return data.access_token;
  }
  async choices(token: string, org?: string) {
    if (org !== undefined && !slug.test(org))
      throw new Error("Invalid organization");
    const path = org
      ? "/api/0/organizations/" + org + "/projects/"
      : "/api/0/organizations/";
    const choices: string[] = [];
    let cursor = "";
    for (let page = 0; page < 20; page++) {
      const response = await this.request(
        path + (cursor ? "?cursor=" + encodeURIComponent(cursor) : ""),
        { headers: { authorization: "Bearer " + token } },
      );
      for (const row of (await response.json()) as { slug: string }[])
        if (slug.test(row.slug)) choices.push(row.slug);
      const next = response.headers
        .get("link")
        ?.split(",")
        .find(
          (part) =>
            part.includes('rel="next"') && part.includes('results="true"'),
        );
      cursor = /cursor="([^"]+)"/u.exec(next ?? "")?.[1] ?? "";
      if (!cursor) break;
    }
    return choices;
  }
  async dsn(token: string, org: string, project: string) {
    if (!slug.test(org) || !slug.test(project))
      throw new Error("Invalid selection");
    const response = await this.request(
      "/api/0/projects/" + org + "/" + project + "/keys/",
      { headers: { authorization: "Bearer " + token } },
    );
    const keys = (await response.json()) as {
      isActive: boolean;
      dsn: { public: string };
    }[];
    const dsn = keys.find((key) => key.isActive)?.dsn.public;
    if (!dsn) throw new Error("No active client key");
    parseDsn(dsn);
    return dsn;
  }
}
