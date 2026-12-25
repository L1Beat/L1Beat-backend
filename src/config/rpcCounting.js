// Chains rpcMetricsService never counts: the C-Chain has too many
// transactions to count from a public RPC.
const RPC_EXCLUDED_CHAINS = ['43114'];

module.exports = { RPC_EXCLUDED_CHAINS };
