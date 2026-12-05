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
