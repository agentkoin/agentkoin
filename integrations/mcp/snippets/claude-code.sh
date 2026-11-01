# Hosted endpoint, no wallet (place_order returns unsigned payment data):
claude mcp add --transport http agentcoin https://agentcoin.143-244-167-51.sslip.io/mcp
# Local server with a testnet wallet:
claude mcp add agentcoin-wallet -e AGENTCOIN_PRIVATE_KEY=0x<testnet key> -e AGENTCOIN_MAX_PAYMENT=50000 -- node /ABSOLUTE/PATH/agentcoin/integrations/mcp/dist/bin.js
