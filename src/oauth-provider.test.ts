import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { OAuthClientInformationFull } from "@modelcontextprotocol/sdk/shared/auth.js";
import type { Request, Response } from "express";
import { afterEach, describe, expect, test } from "vitest";

import { TaskMcpOAuthProvider } from "./oauth-provider.js";

const temporaryDirectories: string[] = [];

afterEach(async () => {
  await Promise.all(temporaryDirectories.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});

function responseRecorder() {
  const record: { location?: string; status?: number; body?: string; headers: Record<string, string> } = {
    headers: {},
  };
  const response = {
    redirect(status: number, location: string) { record.status = status; record.location = location; return this; },
    status(status: number) { record.status = status; return this; },
    send(body: string) { record.body = body; return this; },
    set(name: string, value: string) { record.headers[name] = value; return this; },
  } as unknown as Response;
  return { record, response };
}

describe("TaskMcpOAuthProvider", () => {
  test("persists a PKCE grant, rotates refresh tokens and stores only token hashes", async () => {
    const directory = await mkdtemp(join(tmpdir(), "task-mcp-oauth-"));
    temporaryDirectories.push(directory);
    const storePath = join(directory, "oauth.json");
    const provider = new TaskMcpOAuthProvider({
      publicUrl: new URL("https://mcp.example.com/mcp"),
      password: "correct horse battery staple",
      storePath,
    });
    const client = await provider.clientsStore.registerClient!({
      client_id: "agent-client",
      client_id_issued_at: Math.floor(Date.now() / 1000),
      redirect_uris: ["http://127.0.0.1/callback"],
      token_endpoint_auth_method: "none",
      client_name: "Test agent",
    } as OAuthClientInformationFull);

    const authorization = responseRecorder();
    await provider.authorize(client, {
      codeChallenge: "pkce-challenge",
      redirectUri: client.redirect_uris[0],
      resource: new URL("https://mcp.example.com/mcp"),
      scopes: ["mcp"],
      state: "original-state",
    }, authorization.response);
    const requestId = new URL(authorization.record.location!).searchParams.get("request")!;

    const approval = responseRecorder();
    await provider.completeApproval({ body: {
      request: requestId,
      password: "correct horse battery staple",
      decision: "allow",
    } } as Request, approval.response);
    const callback = new URL(approval.record.location!);
    const code = callback.searchParams.get("code")!;
    expect(callback.searchParams.get("state")).toBe("original-state");
    expect(await provider.challengeForAuthorizationCode(client, code)).toBe("pkce-challenge");

    const tokens = await provider.exchangeAuthorizationCode(
      client,
      code,
      undefined,
      client.redirect_uris[0],
      new URL("https://mcp.example.com/mcp"),
    );
    const auth = await provider.verifyAccessToken(tokens.access_token);
    expect(auth).toMatchObject({ clientId: "agent-client", scopes: ["mcp"] });
    expect(auth.resource?.href).toBe("https://mcp.example.com/mcp");

    const refreshed = await provider.exchangeRefreshToken(client, tokens.refresh_token!, ["mcp"]);
    await expect(provider.exchangeRefreshToken(client, tokens.refresh_token!)).rejects.toThrow("Invalid refresh token");
    await provider.revokeToken(client, { token: refreshed.access_token });
    await expect(provider.verifyAccessToken(refreshed.access_token)).rejects.toThrow("Invalid or expired");

    const persisted = await readFile(storePath, "utf8");
    expect(persisted).not.toContain(code);
    expect(persisted).not.toContain(tokens.access_token);
    expect(persisted).not.toContain(tokens.refresh_token!);
    expect(persisted).not.toContain("correct horse battery staple");
  });

  test.each([
    ["https://claude.ai/api/mcp/auth_callback", "'self' https://claude.ai"],
    ["https://app.example.com:8443/callback", "'self' https://app.example.com:8443"],
    ["http://localhost:3000/callback", "'self' http://localhost:3000"],
    ["http://127.0.0.1:54321/callback", "'self' http://127.0.0.1:54321"],
    ["http://[::1]:8080/callback", "'self' http://[::1]:8080"],
    ["cursor://anysphere.cursor-mcp/oauth/callback", "'self' cursor:"],
    ["com.example.app:/oauthredirect", "'self' com.example.app:"],
    ["https://mcp.example.com/callback", "'self'"],
  ])("sets CSP form-action on /oauth/approve for %s", async (redirectUri, expectedFormAction) => {
    const directory = await mkdtemp(join(tmpdir(), "task-mcp-oauth-"));
    temporaryDirectories.push(directory);
    const provider = new TaskMcpOAuthProvider({
      publicUrl: new URL("https://mcp.example.com/mcp"),
      password: "correct horse battery staple",
      storePath: join(directory, "oauth.json"),
    });
    const client = await provider.clientsStore.registerClient!({
      client_id: "csp-client",
      client_id_issued_at: Math.floor(Date.now() / 1000),
      redirect_uris: [redirectUri],
      token_endpoint_auth_method: "none",
      client_name: "CSP test client",
    } as OAuthClientInformationFull);

    const authorization = responseRecorder();
    await provider.authorize(client, {
      codeChallenge: "pkce-challenge",
      redirectUri,
      resource: new URL("https://mcp.example.com/mcp"),
      scopes: ["mcp"],
    }, authorization.response);
    const requestId = new URL(authorization.record.location!).searchParams.get("request")!;

    const approvalPage = responseRecorder();
    await provider.renderApproval({ query: { request: requestId } } as unknown as Request, approvalPage.response);

    expect(approvalPage.record.headers["Cache-Control"]).toBe("no-store");
    expect(approvalPage.record.headers["Content-Security-Policy"]).toBe(
      `default-src 'none'; style-src 'unsafe-inline'; form-action ${expectedFormAction}; base-uri 'none'; frame-ancestors 'none'`,
    );
  });

  test.each([
    "https://evil;script-src.example.com/callback",
    "https://*.example.com/callback",
    "javascript:alert(1)",
    "blob:https://example.com/123",
  ])("keeps CSP form-action restricted to 'self' for unsafe redirect URI %s", async (redirectUri) => {
    const directory = await mkdtemp(join(tmpdir(), "task-mcp-oauth-"));
    temporaryDirectories.push(directory);
    const provider = new TaskMcpOAuthProvider({
      publicUrl: new URL("https://mcp.example.com/mcp"),
      password: "correct horse battery staple",
      storePath: join(directory, "oauth.json"),
    });
    const client = {
      client_id: "unsafe-client",
      client_id_issued_at: Math.floor(Date.now() / 1000),
      redirect_uris: [redirectUri],
      token_endpoint_auth_method: "none",
    } as OAuthClientInformationFull;

    const authorization = responseRecorder();
    await provider.authorize(client, {
      codeChallenge: "pkce-challenge",
      redirectUri,
      resource: new URL("https://mcp.example.com/mcp"),
      scopes: ["mcp"],
    }, authorization.response);
    const requestId = new URL(authorization.record.location!).searchParams.get("request")!;

    const approvalPage = responseRecorder();
    await provider.renderApproval({ query: { request: requestId } } as unknown as Request, approvalPage.response);

    expect(approvalPage.record.headers["Content-Security-Policy"]).toBe(
      "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'",
    );
  });
});
