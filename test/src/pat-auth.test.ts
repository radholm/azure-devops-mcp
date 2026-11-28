import { vi, type Mock } from "vitest";
// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { AzureCliCredential, ChainedTokenCredential, DefaultAzureCredential } from "@azure/identity";
import { PublicClientApplication } from "@azure/msal-node";
import open from "open";

const { mockNativeBrokerPlugin } = vi.hoisted(() => ({ mockNativeBrokerPlugin: vi.fn() }));

vi.mock("../../src/logger.js", () => ({
  logger: {
    info: vi.fn(),
    error: vi.fn(),
    warn: vi.fn(),
    debug: vi.fn(),
  },
}));

vi.mock("@azure/identity", () => ({
  AzureCliCredential: vi.fn(),
  ChainedTokenCredential: vi.fn(),
  DefaultAzureCredential: vi.fn(),
}));

vi.mock("@azure/msal-node", () => ({
  PublicClientApplication: vi.fn(),
}));

vi.mock("@azure/msal-node-extensions", () => ({
  NativeBrokerPlugin: mockNativeBrokerPlugin,
}));

vi.mock("open", () => ({ default: vi.fn() }));

import { createAuthenticator, installPatFetchInterceptor } from "../../src/auth";

describe("PAT authentication", () => {
  const originalEnv = process.env;
  const originalFetch = globalThis.fetch;

  beforeEach(() => {
    process.env = { ...originalEnv };
    (AzureCliCredential as unknown as Mock).mockReset();
    (ChainedTokenCredential as unknown as Mock).mockReset();
    (DefaultAzureCredential as unknown as Mock).mockReset();
    (PublicClientApplication as unknown as Mock).mockReset();
    mockNativeBrokerPlugin.mockReset();
    (open as Mock).mockReset();
  });

  afterEach(() => {
    process.env = originalEnv;
    globalThis.fetch = originalFetch;
  });

  describe("installPatFetchInterceptor", () => {
    const rawPat = "myrawpat";
    const basicValue = Buffer.from(`:${rawPat}`).toString("base64");

    it.each(["https://dev.azure.com/org", "https://vssps.dev.azure.com/org", "https://almsearch.dev.azure.com/org", "https://contoso.visualstudio.com/project"])(
      "rewrites this PAT for trusted Azure DevOps host %s",
      async (url) => {
        const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(new Response());
        globalThis.fetch = fetchMock;
        installPatFetchInterceptor(rawPat);

        await fetch(url, { headers: { Authorization: `Bearer ${rawPat}` } });

        const rewrittenInit = fetchMock.mock.calls[0][1];
        expect(new Headers(rewrittenInit?.headers).get("Authorization")).toBe(`Basic ${basicValue}`);
      }
    );

    it.each([
      "https://attacker.example/path",
      "http://dev.azure.com/org",
      "https://dev.azure.com.attacker.example/org",
      "https://visualstudio.com",
      "https://contoso.visualstudio.com.attacker.example",
    ])("refuses to send this PAT to untrusted destination %s", async (url) => {
      const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(new Response());
      globalThis.fetch = fetchMock;
      installPatFetchInterceptor(rawPat);

      await expect(fetch(url, { headers: { Authorization: `Bearer ${rawPat}` } })).rejects.toThrow("Refusing to send a Personal Access Token to untrusted destination");
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it("does not replace an unrelated bearer token", async () => {
      const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(new Response());
      globalThis.fetch = fetchMock;
      installPatFetchInterceptor(rawPat);

      await fetch("https://attacker.example/path", { headers: { Authorization: "Bearer unrelated-token" } });

      expect(fetchMock).toHaveBeenCalledWith("https://attacker.example/path", { headers: { Authorization: "Bearer unrelated-token" } });
    });

    it("passes through requests without headers", async () => {
      const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(new Response());
      globalThis.fetch = fetchMock;
      installPatFetchInterceptor(rawPat);

      await fetch("https://example.com/path");

      expect(fetchMock).toHaveBeenCalledWith("https://example.com/path", undefined);
    });

    it("rewrites headers supplied by a Request object", async () => {
      const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(new Response());
      globalThis.fetch = fetchMock;
      installPatFetchInterceptor(rawPat);

      await fetch(new Request("https://dev.azure.com/org", { headers: { Authorization: `Bearer ${rawPat}` } }));

      const rewrittenRequest = fetchMock.mock.calls[0][0] as Request;
      expect(rewrittenRequest.headers.get("Authorization")).toBe(`Basic ${basicValue}`);
    });

    it("scopes an on-prem PAT to the configured HTTPS origin", async () => {
      const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(new Response());
      globalThis.fetch = fetchMock;
      const origin = "https://azuredo.example.com:8443";
      const init = { headers: { Authorization: `Bearer ${rawPat}` } };
      installPatFetchInterceptor(rawPat, origin);

      await fetch(`${origin}/tfs/MyCollection/_apis/identities`, init);
      expect(new Headers(fetchMock.mock.calls[0][1]?.headers).get("Authorization")).toBe(`Basic ${basicValue}`);
      await expect(fetch("https://azuredo.example.com/tfs/MyCollection", init)).rejects.toThrow("untrusted destination");
      await expect(fetch("https://dev.azure.com/org", init)).rejects.toThrow("untrusted destination");
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });
  });

  describe("createAuthenticator('pat')", () => {
    it("should return the raw value as-is from PERSONAL_ACCESS_TOKEN", async () => {
      const rawPat = "myrawpat";
      process.env["PERSONAL_ACCESS_TOKEN"] = rawPat;

      const authenticator = createAuthenticator("pat");
      const result = await authenticator();

      expect(result).toBe(rawPat);
    });

    it("should throw if PERSONAL_ACCESS_TOKEN is not set", async () => {
      delete process.env["PERSONAL_ACCESS_TOKEN"];

      const authenticator = createAuthenticator("pat");

      await expect(authenticator()).rejects.toThrow("Environment variable 'PERSONAL_ACCESS_TOKEN' is not set or empty");
    });

    it("should throw if PERSONAL_ACCESS_TOKEN is an empty string", async () => {
      process.env["PERSONAL_ACCESS_TOKEN"] = "";

      const authenticator = createAuthenticator("pat");

      await expect(authenticator()).rejects.toThrow("Environment variable 'PERSONAL_ACCESS_TOKEN' is not set or empty");
    });

    it("should return a different value each call if env var changes between calls", async () => {
      const b64PatA = Buffer.from("user@example.com:token-a").toString("base64");
      const b64PatB = Buffer.from("user@example.com:token-b").toString("base64");

      process.env["PERSONAL_ACCESS_TOKEN"] = b64PatA;
      const authenticator = createAuthenticator("pat");
      const resultA = await authenticator();

      process.env["PERSONAL_ACCESS_TOKEN"] = b64PatB;
      const resultB = await authenticator();

      expect(resultA).toBe(b64PatA);
      expect(resultB).toBe(b64PatB);
    });
  });

  describe("createAuthenticator('envvar')", () => {
    it("should return ADO_MCP_AUTH_TOKEN", async () => {
      process.env["ADO_MCP_AUTH_TOKEN"] = "environment-token";

      await expect(createAuthenticator("envvar")()).resolves.toBe("environment-token");
    });

    it("should throw when ADO_MCP_AUTH_TOKEN is not set", async () => {
      delete process.env["ADO_MCP_AUTH_TOKEN"];

      await expect(createAuthenticator("envvar")()).rejects.toThrow("Environment variable 'ADO_MCP_AUTH_TOKEN' is not set or empty");
    });
  });

  describe("Azure credential authentication", () => {
    it("should use DefaultAzureCredential for env authentication", async () => {
      const getToken = vi.fn().mockResolvedValue({ token: "default-token" });
      (DefaultAzureCredential as unknown as Mock).mockImplementation(function () {
        return { getToken };
      });
      delete process.env.AZURE_TOKEN_CREDENTIALS;

      await expect(createAuthenticator("env")()).resolves.toBe("default-token");

      expect(process.env.AZURE_TOKEN_CREDENTIALS).toBeUndefined();
      expect(getToken).toHaveBeenCalledWith(["499b84ac-1321-427f-aa17-267ca6975798/.default"]);
    });

    it("should use a tenant-specific Azure CLI credential chain for azcli authentication", async () => {
      const defaultCredential = { getToken: vi.fn() };
      const azureCliCredential = { getToken: vi.fn() };
      const getToken = vi.fn().mockResolvedValue({ token: "chained-token" });
      (DefaultAzureCredential as unknown as Mock).mockImplementation(function () {
        return defaultCredential;
      });
      (AzureCliCredential as unknown as Mock).mockImplementation(function () {
        return azureCliCredential;
      });
      (ChainedTokenCredential as unknown as Mock).mockImplementation(function () {
        return { getToken };
      });

      await expect(createAuthenticator("azcli", "tenant-id")()).resolves.toBe("chained-token");

      expect(process.env.AZURE_TOKEN_CREDENTIALS).toBe("dev");
      expect(AzureCliCredential).toHaveBeenCalledWith({ tenantId: "tenant-id" });
      expect(ChainedTokenCredential).toHaveBeenCalledWith(azureCliCredential, defaultCredential);
    });

    it("should throw when the Azure credential returns no token", async () => {
      (DefaultAzureCredential as unknown as Mock).mockImplementation(function () {
        return { getToken: vi.fn().mockResolvedValue(null) };
      });

      await expect(createAuthenticator("env")()).rejects.toThrow("Failed to obtain Azure DevOps token");
    });
  });

  describe("OAuth authentication", () => {
    it("forwards MSAL log messages to the application logger", async () => {
      const acquireTokenInteractive = vi.fn().mockResolvedValue({ accessToken: "token", account: null });
      (PublicClientApplication as unknown as Mock).mockImplementation(function () {
        return { acquireTokenInteractive };
      });

      await expect(createAuthenticator("oauth")()).resolves.toBe("token");

      expect(PublicClientApplication).toHaveBeenCalledTimes(2);
      const config = (PublicClientApplication as unknown as Mock).mock.calls[1][0];
      expect(() => config.system.loggerOptions.loggerCallback(2, "MSAL message")).not.toThrow();
    });

    it("initializes the native broker only when OAuth token acquisition starts", async () => {
      const acquireTokenInteractive = vi.fn().mockResolvedValue({ accessToken: "token", account: null });
      (PublicClientApplication as unknown as Mock).mockImplementation(function () {
        return { acquireTokenInteractive };
      });

      const authenticator = createAuthenticator("oauth");

      expect(mockNativeBrokerPlugin).not.toHaveBeenCalled();
      await expect(authenticator()).resolves.toBe("token");
      expect(mockNativeBrokerPlugin).toHaveBeenCalledTimes(1);
    });

    it.each([new Error("native broker unavailable"), "native broker unavailable"])("uses browser authentication when native broker initialization rejects with %p", async (error) => {
      mockNativeBrokerPlugin.mockImplementationOnce(function () {
        throw error;
      });
      const acquireTokenInteractive = vi.fn().mockImplementation(async ({ openBrowser }) => {
        await openBrowser("https://login.example.com/no-broker");
        return { accessToken: "fallback-token", account: null };
      });
      (PublicClientApplication as unknown as Mock).mockImplementation(function () {
        return { acquireTokenInteractive };
      });

      await expect(createAuthenticator("oauth")()).resolves.toBe("fallback-token");

      expect(PublicClientApplication).toHaveBeenCalledTimes(1);
      expect(open).toHaveBeenCalledWith("https://login.example.com/no-broker");
    });

    it("retries authentication without reinitializing an unavailable native broker", async () => {
      mockNativeBrokerPlugin.mockImplementationOnce(function () {
        throw new Error("native broker unavailable");
      });
      const acquireTokenInteractive = vi
        .fn<() => Promise<{ accessToken: string; account: null }>>()
        .mockRejectedValueOnce(new Error("interactive authentication failed"))
        .mockResolvedValueOnce({ accessToken: "retry-token", account: null });
      (PublicClientApplication as unknown as Mock).mockImplementation(function () {
        return { acquireTokenInteractive };
      });

      await expect(createAuthenticator("oauth")()).resolves.toBe("retry-token");

      expect(mockNativeBrokerPlugin).toHaveBeenCalledTimes(1);
      expect(PublicClientApplication).toHaveBeenCalledTimes(1);
      expect(acquireTokenInteractive).toHaveBeenCalledTimes(2);
    });

    it.each([new Error("broker failure"), { platformBrokerError: { code: "broker_failure" } }])(
      "falls back to browser authentication when broker authentication rejects with %p",
      async (brokerError) => {
        const brokerAcquireTokenInteractive = vi.fn().mockRejectedValue(brokerError);
        const fallbackAcquireTokenInteractive = vi.fn().mockImplementation(async ({ openBrowser }) => {
          await openBrowser("https://login.example.com/fallback");
          return { accessToken: "fallback-token", account: null };
        });
        (PublicClientApplication as unknown as Mock)
          .mockImplementationOnce(function () {
            return { acquireTokenInteractive: vi.fn() };
          })
          .mockImplementationOnce(function () {
            return { acquireTokenInteractive: brokerAcquireTokenInteractive };
          })
          .mockImplementationOnce(function () {
            return { acquireTokenInteractive: fallbackAcquireTokenInteractive };
          });

        await expect(createAuthenticator("oauth")()).resolves.toBe("fallback-token");

        expect(fallbackAcquireTokenInteractive).toHaveBeenCalledWith(expect.objectContaining({ scopes: ["499b84ac-1321-427f-aa17-267ca6975798/.default"] }));
        expect(open).toHaveBeenCalledWith("https://login.example.com/fallback");
      }
    );

    it("should use tenant-specific interactive authentication, open the browser, and cache the account", async () => {
      const account = { homeAccountId: "account-id" };
      const acquireTokenSilent = vi.fn().mockResolvedValue({ accessToken: "silent-token", account });
      const acquireTokenInteractive = vi.fn().mockImplementation(async ({ openBrowser }) => {
        await openBrowser("https://login.example.com");
        return { accessToken: "interactive-token", account };
      });
      (PublicClientApplication as unknown as Mock).mockImplementation(function () {
        return { acquireTokenSilent, acquireTokenInteractive };
      });

      const authenticator = createAuthenticator("oauth", "tenant-id");

      await expect(authenticator()).resolves.toBe("interactive-token");
      await expect(authenticator()).resolves.toBe("silent-token");
      expect(PublicClientApplication).toHaveBeenCalledWith({
        auth: {
          clientId: "0d50963b-7bb9-4fe7-94c7-a99af00b5136",
          authority: "https://login.microsoftonline.com/tenant-id",
        },
      });
      expect(open).toHaveBeenCalledWith("https://login.example.com");
      expect(acquireTokenSilent).toHaveBeenCalledWith(expect.objectContaining({ account }));
      expect(acquireTokenInteractive).toHaveBeenCalledTimes(1);
    });

    it.each([new Error("silent failure"), "silent failure"])("should fall back to interactive authentication when silent acquisition rejects with %p", async (error) => {
      const account = { homeAccountId: "account-id" };
      const acquireTokenSilent = vi.fn().mockRejectedValue(error);
      const acquireTokenInteractive = vi.fn().mockResolvedValueOnce({ accessToken: "first-token", account }).mockResolvedValueOnce({ accessToken: "fallback-token", account });
      (PublicClientApplication as unknown as Mock).mockImplementation(function () {
        return { acquireTokenSilent, acquireTokenInteractive };
      });

      const authenticator = createAuthenticator("oauth");

      await expect(authenticator()).resolves.toBe("first-token");
      await expect(authenticator()).resolves.toBe("fallback-token");
      expect(acquireTokenInteractive).toHaveBeenCalledTimes(2);
    });

    it("should use the common authority for the zero tenant ID", async () => {
      const acquireTokenInteractive = vi.fn().mockResolvedValue({ accessToken: "token", account: null });
      (PublicClientApplication as unknown as Mock).mockImplementation(function () {
        return { acquireTokenInteractive };
      });

      await expect(createAuthenticator("oauth", "00000000-0000-0000-0000-000000000000")()).resolves.toBe("token");

      expect(PublicClientApplication).toHaveBeenCalledWith(expect.objectContaining({ auth: expect.objectContaining({ authority: "https://login.microsoftonline.com/common" }) }));
    });

    it("should throw when interactive authentication returns no access token", async () => {
      const acquireTokenInteractive = vi.fn().mockResolvedValue({ accessToken: "", account: null });
      (PublicClientApplication as unknown as Mock).mockImplementation(function () {
        return { acquireTokenInteractive };
      });

      await expect(createAuthenticator("oauth")()).rejects.toThrow("Failed to obtain Azure DevOps OAuth token");
    });
  });

  describe("PAT token extraction for WebApi handler", () => {
    it("should correctly extract raw PAT from base64(email:pat)", () => {
      const email = "user@example.com";
      const rawPat = "myRawPatToken123";
      const b64 = Buffer.from(`${email}:${rawPat}`).toString("base64");

      const decoded = Buffer.from(b64, "base64").toString("utf8");
      const extractedPat = decoded.split(":").slice(1).join(":");

      expect(extractedPat).toBe(rawPat);
    });

    it("should correctly extract raw PAT when PAT itself contains colons", () => {
      const email = "user@example.com";
      const rawPat = "part1:part2:part3";
      const b64 = Buffer.from(`${email}:${rawPat}`).toString("base64");

      const decoded = Buffer.from(b64, "base64").toString("utf8");
      const extractedPat = decoded.split(":").slice(1).join(":");

      expect(extractedPat).toBe(rawPat);
    });

    it("should produce a valid Basic auth header value from base64(email:pat)", () => {
      const email = "user@example.com";
      const rawPat = "myRawPatToken123";
      const b64Pat = Buffer.from(`${email}:${rawPat}`).toString("base64");

      // The fetch interceptor uses b64Pat directly as the Basic credential
      const authHeaderValue = `Basic ${b64Pat}`;

      // Verify the header can be decoded back to the expected credentials
      const decoded = Buffer.from(b64Pat, "base64").toString("utf8");
      expect(decoded).toBe(`${email}:${rawPat}`);
      expect(authHeaderValue).toBe(`Basic ${b64Pat}`);
    });
  });
});
