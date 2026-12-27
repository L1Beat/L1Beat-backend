const TxCount = require('../models/txCount');
const createMetricService = require('./metricService');

const service = createMetricService({
  model: TxCount,
  label: 'TxCount',
  aggregation: 'sum'
});

// Preserve the original public method names so existing route callers
// continue to work unchanged.
module.exports = {
  getTxCountHistory: (chainId, days) => service.getHistory(chainId, days),
  getLatestTxCount: (chainId) => service.getLatest(chainId),
  getNetworkTxCountHistory: (days) => service.getNetworkHistory(days),
  getNetworkLatestTxCount: () => service.getNetworkLatest()
};
