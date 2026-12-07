/**
 * An MCP client's OAuth provider that keeps everything in memory: what a real client (Claude,
 * ChatGPT) keeps between the redirect and the return, without the storage. With the discovery
 * state included, the SDK checks on the return that it is the same authorization server as at
 * the redirect, as a real client does.
 */
import type { OAuthClientProvider } from "@modelcontextprotocol/client";

type DiscoveryState = Parameters<NonNullable<OAuthClientProvider["saveDiscoveryState"]>>[0];

export function memoryProvider(redirectUrl: string, clientName: string) {
  let authUrl: URL | undefined;
  let verifier = "";
  let info: Record<string, string> | undefined;
  let tokens: Record<string, unknown> | undefined;
  let discovery: DiscoveryState | undefined;
  const provider: OAuthClientProvider = {
    redirectUrl,
    clientMetadata: { client_name: clientName, redirect_uris: [redirectUrl], grant_types: ["authorization_code", "refresh_token"], response_types: ["code"], token_endpoint_auth_method: "none" },
    clientInformation: () => info as never,
    saveClientInformation: (i) => void (info = i as never),
    tokens: () => tokens as never,
    saveTokens: (t) => void (tokens = t as never),
    redirectToAuthorization: (url) => void (authUrl = url),
    saveCodeVerifier: (v) => void (verifier = v),
    codeVerifier: () => verifier,
    discoveryState: () => discovery,
    saveDiscoveryState: (state) => void (discovery = state),
  };
  return {
    provider,
    /** The authorization page the server sent the client to. */
    get authUrl() {
      return authUrl;
    },
    get tokens() {
      return tokens;
    },
    get clientInformation() {
      return info;
    },
    /** The authorization server the client saw at the redirect. */
    get issuer() {
      return discovery?.authorizationServerMetadata?.issuer ?? discovery?.authorizationServerUrl;
    },
  };
}
