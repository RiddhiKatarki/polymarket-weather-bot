// Standalone diagnostic — calls the PM API directly with L2 auth.
import "dotenv/config";
import { createWalletClient, http } from "viem";
import { polygon } from "viem/chains";
import { privateKeyToAccount } from "viem/accounts";
import {
  Chain,
  ClobClient,
  AssetType,
} from "@polymarket/clob-client-v2";

const pk = process.env.EOA_PRIVATE_KEY;
const funder = process.env.POLYMARKET_FUNDER;
const host = "https://clob.polymarket.com";
const sigType = Number(process.env.POLYMARKET_SIGNATURE_TYPE ?? 1);

if (!pk || !funder) {
  console.error("Missing env");
  process.exit(1);
}

const account = privateKeyToAccount(pk as `0x${string}`);
const walletClient = createWalletClient({ account, chain: polygon, transport: http() });
console.log("EOA:    ", account.address);
console.log("Funder: ", funder);
console.log("SigType:", sigType);
console.log("");

// Step 1: derive API creds (L1)
const l1 = new ClobClient({ host, chain: Chain.POLYGON, signer: walletClient, signatureType: sigType });
const creds = await l1.createOrDeriveApiKey();
console.log("API key:", creds.key);

// Step 2: full client
const client = new ClobClient({
  host,
  chain: Chain.POLYGON,
  signer: walletClient,
  creds,
  signatureType: sigType,
  funderAddress: funder,
});

// Step 3: try getBalanceAllowance both ways
console.log("\n--- balance-allowance (COLLATERAL, no funder) ---");
try {
  const bal = await client.getBalanceAllowance({ asset_type: AssetType.COLLATERAL });
  console.log(JSON.stringify(bal, null, 2));
} catch (e) {
  console.error("Error:", e instanceof Error ? e.message : String(e));
}

console.log("\n--- updateBalanceAllowance (triggers on-chain approval for v2 contracts) ---");
try {
  const upd = await client.updateBalanceAllowance({ asset_type: AssetType.COLLATERAL });
  console.log("update result:", JSON.stringify(upd, null, 2));
} catch (e) {
  console.error("Error:", e instanceof Error ? e.message : String(e));
}

// wait a moment for the tx to settle
console.log("\n--- waiting 4s for approval tx to settle ---");
await new Promise((r) => setTimeout(r, 4000));

console.log("\n--- balance-allowance AGAIN ---");
try {
  const bal2 = await client.getBalanceAllowance({ asset_type: AssetType.COLLATERAL });
  console.log(JSON.stringify(bal2, null, 2));
} catch (e) {
  console.error("Error:", e instanceof Error ? e.message : String(e));
}

// Also try with explicit funder via direct GET
console.log("\n--- raw GET /balance-allowance?asset_type=COLLATERAL ---");
try {
  const { createL2Headers } = await import("@polymarket/clob-client-v2");
  const headers = await createL2Headers(walletClient, creds, { method: "GET", requestPath: "/balance-allowance" });
  const url = new URL("https://clob.polymarket.com/balance-allowance");
  url.searchParams.set("asset_type", "COLLATERAL");
  url.searchParams.set("signature_type", String(sigType));
  const resp = await fetch(url.toString(), { headers: headers as any });
  const text = await resp.text();
  console.log("status:", resp.status);
  console.log("body:", text);
} catch (e) {
  console.error("Error:", e instanceof Error ? e.message : String(e));
}

console.log("\n--- whoami / getOk ---");
try {
  const ok = await client.getOk();
  console.log(JSON.stringify(ok, null, 2));
} catch (e) {
  console.error("Error:", e instanceof Error ? e.message : String(e));
}
