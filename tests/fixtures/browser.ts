// Drives the web UI the way a browser without JavaScript does: cookies, CSRF tokens, form posts.
import { expect } from "bun:test";
import type { createServer } from "../../src/web/server.ts";

type Web = ReturnType<typeof createServer>;

export class Browser {
  cookie = "";
  constructor(private readonly web: Web) {}

  async get(path: string) {
    return this.web.request(path, { headers: this.cookie ? { cookie: this.cookie } : {} });
  }

  async post(path: string, fields: Record<string, string>) {
    return this.web.request(path, {
      method: "POST",
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        ...(this.cookie ? { cookie: this.cookie } : {}),
      },
      body: new URLSearchParams(fields).toString(),
    });
  }

  async csrf(path = "/"): Promise<string> {
    const html = await (await this.get(path)).text();
    const m = html.match(/name="csrf" value="([^"]+)"/);
    if (!m?.[1]) throw new Error(`no CSRF token on ${path}`);
    return m[1];
  }

  async login(token: string) {
    const res = await this.post("/login", { token });
    expect(res.status).toBe(303);
    this.cookie = (res.headers.get("set-cookie") ?? "").split(";")[0] ?? "";
    return res;
  }
}

export function flash(res: Response, kind: "ok" | "error" = "error"): string {
  return new URL(res.headers.get("location") ?? "/", "http://test").searchParams.get(kind) ?? "";
}
