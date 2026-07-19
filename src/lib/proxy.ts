import { setGlobalDispatcher, ProxyAgent, Agent } from "undici";

let initialized = false;

/**
 * Initializes the global HTTP dispatcher to route all fetch() calls through
 * an HTTP proxy when HTTPS_PROXY is set. Called once on app startup.
 *
 * Supported format: http://user:pass@host:port  (or http://host:port for
 * unauthenticated). For SOCKS-based VPN providers like Mullvad, run a local
 * SOCKS-to-HTTP bridge (e.g. privoxy) and point HTTPS_PROXY at it — see the
 * "Proxy Setup" section of the README for details.
 *
 * Affects:
 *   - All Polymarket API calls (clob.polymarket.com, gamma-api.polymarket.com)
 *   - All on-chain RPC reads (Polygon publicClient via viem)
 *   - Open-Meteo geocoder + forecast calls
 *   - Polymarket geo pre-check
 *
 * Does NOT affect:
 *   - EOA signing (offline, no network)
 *   - PM relayer submission of on-chain txs (PM relayer itself is geo-aware)
 */
export function setupProxy(): { active: boolean; proxyUrl?: string } {
  if (initialized) {
    return { active: false };
  }
  initialized = true;

  const proxyUrl =
    process.env.HTTPS_PROXY ||
    process.env.https_proxy ||
    process.env.HTTP_PROXY ||
    process.env.http_proxy;

  if (!proxyUrl) {
    // Default dispatcher with reasonable timeouts
    setGlobalDispatcher(
      new Agent({
        headersTimeout: 30_000,
        bodyTimeout: 30_000,
      }),
    );
    return { active: false };
  }

  try {
    const proxy = new ProxyAgent({ uri: proxyUrl });
    setGlobalDispatcher(proxy);
    const safe = proxyUrl.replace(/\/\/([^:]+):([^@]+)@/, "//$1:***@");
    return { active: true, proxyUrl: safe };
  } catch (e) {
    throw new Error(
      `Invalid HTTPS_PROXY: ${e instanceof Error ? e.message : String(e)}`,
    );
  }
}
