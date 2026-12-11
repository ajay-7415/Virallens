import { afterEach, describe, expect, it, vi } from "vitest";
import { ApiError, api, setUnauthorizedHandler } from "./api";

function respond(status: number, body: unknown) {
  vi.stubGlobal("fetch", vi.fn(async () => new Response(typeof body === "string" ? body : JSON.stringify(body), { status })));
}
afterEach(() => vi.unstubAllGlobals());

describe("api: session expiry and unreachable server", () => {
  it("a 401 from a normal endpoint signs the user out through the one handler", async () => {
    const handler = vi.fn();
    const off = setUnauthorizedHandler(handler);
    respond(401, { error: { code: "unauthorized", message: "Sign in" } });
    await expect(api.documents()).rejects.toBeInstanceOf(ApiError);
    expect(handler).toHaveBeenCalledOnce();
    off();
  });

  it("a 401 from /api/auth/* (wrong password) does not sign anyone out", async () => {
    const handler = vi.fn();
    const off = setUnauthorizedHandler(handler);
    respond(401, { error: { code: "bad_credentials", message: "Wrong email or password." } });
    await expect(api.login("a@example.com", "nope")).rejects.toMatchObject({ status: 401 });
    await expect(api.deleteAccount("nope")).rejects.toMatchObject({ status: 401 });
    expect(handler).not.toHaveBeenCalled();
    off();
  });

  it("a 5xx without the API's error envelope means the proxy couldn't reach the API", async () => {
    respond(500, "Internal Server Error");
    await expect(api.me()).rejects.toMatchObject({ status: 0, code: "network" });
  });

  it("a 5xx with the API's envelope is a real server error", async () => {
    respond(500, { error: { code: "internal", message: "Something went wrong on our side." } });
    await expect(api.me()).rejects.toMatchObject({ status: 500, code: "internal" });
  });
});
