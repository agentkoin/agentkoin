// AD-068 M2a: server-side verifier for smart-contract wallet signatures on Done objects (scheme "erc1271").
// viem publicClient.verifyTypedData checks EOA, deployed ERC-1271 wallets and not-yet-deployed ERC-6492 wallets in one
// call (an eth_call to the slip's chain). That covers Coinbase Smart Wallet passkey owners. done/ stays network-free;
// this module is the injected TypedDataVerifier it asks for.

/**
 * publicClient: a viem public client for the service chain. Signatures for any other chain are refused without an RPC
 * call. Fails closed: an RPC error, a timeout or a non-true answer is "not valid".
 */
export function makeTypedDataVerifier({ publicClient, chainId, timeoutMs = 8000 }) {
  if (!publicClient?.verifyTypedData) throw new Error("a viem public client is required");
  return async function verifyWalletTypedData({ address, domain, types, primaryType, message, signature }) {
    if (Number(domain?.chainId) !== Number(chainId)) return false;
    let timer;
    try {
      const call = publicClient.verifyTypedData({ address, domain, types, primaryType, message, signature });
      const timeout = new Promise((_, rej) => (timer = setTimeout(() => rej(new Error("verify timeout")), timeoutMs)));
      return (await Promise.race([call, timeout])) === true;
    } catch {
      return false;
    } finally {
      clearTimeout(timer);
    }
  };
}

/**
 * M2b: sign-in message verifier for the dashboard. EOA signatures are checked offline (viem verifyMessage); anything
 * else goes to publicClient.verifyMessage (ERC-1271 / ERC-6492 smart wallets). Fails closed, 8 s timeout.
 */
export function makeMessageVerifier({ publicClient, timeoutMs = 8000 } = {}) {
  return async function verifyWalletMessage({ address, message, signature }) {
    const { verifyMessage } = await import("viem");
    if (/^0x[0-9a-fA-F]{130}$/.test(signature)) {
      try {
        if ((await verifyMessage({ address, message, signature })) === true) return true;
      } catch {}
    }
    if (!publicClient?.verifyMessage) return false;
    let timer;
    try {
      const call = publicClient.verifyMessage({ address, message, signature });
      const timeout = new Promise((_, rej) => (timer = setTimeout(() => rej(new Error("verify timeout")), timeoutMs)));
      return (await Promise.race([call, timeout])) === true;
    } catch {
      return false;
    } finally {
      clearTimeout(timer);
    }
  };
}
