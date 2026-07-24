import {
  ApiKeyCreds,
  AssetType,
  Chain,
  ClobClient,
  OrderType,
  Side,
  type BalanceAllowanceResponse,
  type BookParams,
  type CreateOrderOptions,
  type OrderBookSummary,
  type OrderResponse,
} from "@polymarket/clob-client-v2";
import { createWalletClient, http, createPublicClient, parseAbi, type Address } from "viem";
import { polygon } from "viem/chains";
import { privateKeyToAccount } from "viem/accounts";
import { loadCreds, saveCreds } from "./state.js";
import { log } from "./logger.js";

export interface OrderIntent {
  tokenId: string;
  side: Side.BUY | Side.SELL;
  price: number;
  size: number;
  tickSize: CreateOrderOptions["tickSize"];
  negRisk?: boolean;
}

export interface PostedOrder {
  ok: boolean;
  orderId?: string;
  response?: OrderResponse;
  error?: string;
  errorKind?: "insufficient_balance" | "allowance" | "rate_limit" | "min_size" | "market_closed" | "geo_block" | "wrong_signature_type" | "unknown";
}

let cachedSignerClient: ClobClient | null = null;
let cachedFullClient: ClobClient | null = null;

function signerOnly(
  privateKey: string,
  host: string,
  chainId: number,
  signatureType: number,
): ClobClient {
  if (cachedSignerClient) return cachedSignerClient;
  const account = privateKeyToAccount(privateKey as `0x${string}`);
  const walletClient = createWalletClient({ account, chain: polygon, transport: http() });
  cachedSignerClient = new ClobClient({
    host,
    chain: chainId as Chain,
    signer: walletClient,
    signatureType,
  });
  return cachedSignerClient;
}

export async function ensureAuthenticated(
  privateKey: string,
  host: string,
  chainId: number,
  signatureType: number,
  funderAddress: string,
): Promise<ClobClient> {
  if (cachedFullClient) return cachedFullClient;

  let creds: ApiKeyCreds | null = loadCreds();
  if (!creds) {
    log.info("No cached API creds — deriving with L1 wallet signature…");
    const signerClient = signerOnly(privateKey, host, chainId, signatureType);
    creds = await signerClient.createOrDeriveApiKey();
    saveCreds(creds);
    log.info("API creds derived and saved to state/creds.json", {
      key: `${creds.key.slice(0, 6)}…`,
    });
  } else {
    log.debug("Using cached API creds", { key: `${creds.key.slice(0, 6)}…` });
  }

  const account = privateKeyToAccount(privateKey as `0x${string}`);
  const walletClient = createWalletClient({ account, chain: polygon, transport: http() });
  cachedFullClient = new ClobClient({
    host,
    chain: chainId as Chain,
    signer: walletClient,
    creds,
    signatureType,
    funderAddress,
    throwOnError: false,
  });
  return cachedFullClient;
}

export async function getOrderBook(
  client: ClobClient,
  tokenId: string,
): Promise<OrderBookSummary> {
  return client.getOrderBook(tokenId);
}

export async function getBooks(
  client: ClobClient,
  params: BookParams[],
): Promise<OrderBookSummary[]> {
  return client.getOrderBooks(params);
}

// ── Balance & allowance ──────────────────────────────────────────────────────

// pUSD is Polymarket's collateral token on Polygon (since the v2 migration).
// The SDK's getBalanceAllowance hits a deprecated endpoint that doesn't
// reflect pUSD, so we read the balance directly from the chain.
const PUSD_ADDRESS: Address = "0xC011a7E12a19f7B1f670d46F03B03f3342E82DFB";
const CTF_COLATERAL_ADAPTER: Address = "0xAdA100Db00Ca00073811820692005400218FcE1f";
// Kept for reference; not currently queried but documented in case we need it.
void undefined;

const publicClient = createPublicClient({
  chain: polygon,
  transport: http(),
});

const erc20Abi = parseAbi([
  "function balanceOf(address owner) view returns (uint256)",
  "function allowance(address owner, address spender) view returns (uint256)",
]);

export interface BalanceInfo {
  usdc: number;          // human-readable pUSD (6-decimal native)
  allowanceRaw: string;  // raw allowance from PM (informational only)
  allowanceOk: boolean;  // true if on-chain allowance to v2 adapter is max
}

/**
 * Reads the pUSD balance and v2 collateral-adapter allowance directly from
 * Polygon, bypassing the deprecated CLOB API endpoint.
 */
export async function getUsdcBalance(
  client: ClobClient,
  funderAddress: string,
): Promise<BalanceInfo | null> {
  // 1. On-chain pUSD balance (source of truth)
  let onChainPUsd = 0;
  let allowanceOk = false;
  try {
    const bal = (await publicClient.readContract({
      address: PUSD_ADDRESS,
      abi: erc20Abi,
      functionName: "balanceOf",
      args: [funderAddress as Address],
    })) as bigint;
    onChainPUsd = Number(bal) / 1e6;

    const allow = (await publicClient.readContract({
      address: PUSD_ADDRESS,
      abi: erc20Abi,
      functionName: "allowance",
      args: [funderAddress as Address, CTF_COLATERAL_ADAPTER],
    })) as bigint;
    const MAX = (1n << 256n) - 1n;
    allowanceOk = allow >= MAX / 2n; // treat anything >= half-max as "max"
  } catch (e) {
    log.warn("on-chain pUSD read failed", {
      error: e instanceof Error ? e.message : String(e),
    });
  }

  // 2. SDK's deprecated balance endpoint (informational; usually 0 now)
  let sdkBalanceRaw = "0";
  try {
    const resp: BalanceAllowanceResponse = await client.getBalanceAllowance({
      asset_type: AssetType.COLLATERAL,
    });
    sdkBalanceRaw = resp.balance ?? "0";
  } catch (e) {
    log.debug("SDK getBalanceAllowance failed (expected post-pUSD migration)", {
      error: e instanceof Error ? e.message : String(e),
    });
  }

  return {
    usdc: onChainPUsd,
    allowanceRaw: sdkBalanceRaw,
    allowanceOk,
  };
}

export async function ensureAllowance(client: ClobClient): Promise<boolean> {
  // The v2 collateral adapter allowances must be set on-chain by the user
  // (Polymarket UI does this automatically when you first deposit). The SDK's
  // updateBalanceAllowance targets the OLD contracts and is largely a no-op
  // post-migration, but we call it anyway for completeness.
  try {
    await client.updateBalanceAllowance({ asset_type: AssetType.COLLATERAL });
    return true;
  } catch (e) {
    log.error("ensureAllowance failed — manual approval may be needed", {
      error: e instanceof Error ? e.message : String(e),
      hint: "If on-chain allowanceOk=false, approve pUSD to 0xAdA100Db00Ca00073811820692005400218FcE1f and 0xadA2005600Dec949baf300f4C6120000bDB6eAab",
    });
    return false;
  }
}

// ── Order posting ─────────────────────────────────────────────────────────────

function classifyError(msg: string): PostedOrder["errorKind"] {
  const l = msg.toLowerCase();
  if (l.includes("insufficient") && l.includes("balance")) return "insufficient_balance";
  if (l.includes("not enough") && (l.includes("usdc") || l.includes("balance"))) return "insufficient_balance";
  if (l.includes("allowance") || l.includes("approve")) return "allowance";
  if (l.includes("rate limit") || l.includes("429")) return "rate_limit";
  if (l.includes("minimum") || l.includes("min order")) return "min_size";
  if (l.includes("closed") || l.includes("not found") || l.includes("invalid")) return "market_closed";
  if (l.includes("restricted") || l.includes("geo") || l.includes("region") || l.includes("403")) {
    return "geo_block";
  }
  if (l.includes("maker address not allowed") || l.includes("deposit wallet flow")) {
    return "wrong_signature_type";
  }
  return "unknown";
}

/**
 * Post a marketable GTC limit BUY at the given price. Slippage is capped
 * upstream by the risk layer; here we just submit at the proposed price.
 */
export async function postLimitOrder(
  client: ClobClient,
  intent: OrderIntent,
): Promise<PostedOrder> {
  try {
    const options: Partial<CreateOrderOptions> = {
      tickSize: intent.tickSize,
      negRisk: intent.negRisk ?? false,
    };
    const resp = (await client.createAndPostOrder(
      {
        tokenID: intent.tokenId,
        price: intent.price,
        side: intent.side,
        size: intent.size,
      },
      options,
      OrderType.GTC,
    )) as OrderResponse & { error?: string; status?: number };

    // SDK with throwOnError:false returns {error, status} on API errors
    if (resp.error) {
      log.debug("order post API error", { error: resp.error, status: resp.status });
      return {
        ok: false,
        error: resp.error,
        errorKind: classifyError(resp.error),
      };
    }
    if (!resp.success) {
      const msg = resp.errorMsg || "unknown error";
      log.debug("order post success=false", { response: resp });
      return {
        ok: false,
        error: msg,
        errorKind: classifyError(msg),
        response: resp,
      };
    }
    return { ok: true, orderId: resp.orderID, response: resp };
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    return { ok: false, error: msg, errorKind: classifyError(msg) };
  }
}

/**
 * Post a FAK market sell (used for take-profit exits).
 * Sells whatever the book will take, kills the rest. Immediate.
 */
export async function postMarketSell(
  client: ClobClient,
  intent: { tokenId: string; size: number; tickSize: CreateOrderOptions["tickSize"]; negRisk?: boolean },
): Promise<PostedOrder> {
  try {
    const options: Partial<CreateOrderOptions> = {
      tickSize: intent.tickSize,
      negRisk: intent.negRisk ?? false,
    };
    const resp = await client.createAndPostMarketOrder(
      {
        tokenID: intent.tokenId,
        amount: intent.size, // for SELL, amount = shares to sell
        side: Side.SELL,
        orderType: OrderType.FAK,
      },
      options,
      OrderType.FAK,
    );
    return { ok: resp.success, orderId: resp.orderID, response: resp };
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    return { ok: false, error: msg, errorKind: classifyError(msg) };
  }
}

export async function cancelAll(client: ClobClient): Promise<void> {
  try {
    await client.cancelAll();
  } catch (e) {
    log.warn("cancelAll failed", { error: e instanceof Error ? e.message : String(e) });
  }
}

export async function getOpenOrdersList(client: ClobClient): Promise<
  { id: string; asset_id: string; side: string; original_size: string; size_matched: string; price: string; created_at: number; status: string }[]
> {
  try {
    const orders = await client.getOpenOrders();
    return orders as unknown as typeof orders extends infer T ? T : never;
  } catch (e) {
    log.warn("getOpenOrders failed", { error: e instanceof Error ? e.message : String(e) });
    return [];
  }
}

export async function cancelOrderById(client: ClobClient, orderId: string): Promise<boolean> {
  try {
    await client.cancelOrder({ orderID: orderId });
    return true;
  } catch (e) {
    log.warn("cancelOrder failed", { orderId, error: e instanceof Error ? e.message : String(e) });
    return false;
  }
}

export async function getOrderTrades(
  client: ClobClient,
  assetId: string,
): Promise<{ id: string; size: string; price: string; side: string; match_time: string; status: string }[]> {
  try {
    const trades = await client.getTrades({ asset_id: assetId });
    return trades as unknown as typeof trades extends infer T ? T : never;
  } catch (e) {
    log.warn("getTrades failed", { assetId, error: e instanceof Error ? e.message : String(e) });
    return [];
  }
}

export { Side, OrderType };
