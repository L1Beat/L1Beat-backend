const GasUsed = require('../models/gasUsed');
const createMetricService = require('./metricService');

const service = createMetricService({
  model: GasUsed,
  label: 'GasUsed',
  aggregation: 'sum'
});

// Preserve the original public method names so existing route callers
// continue to work unchanged.
module.exports = {
  getGasUsedHistory: (chainId, days) => service.getHistory(chainId, days),
  getLatestGasUsed: (chainId) => service.getLatest(chainId),
  getNetworkGasUsedHistory: (days) => service.getNetworkHistory(days),
  getNetworkLatestGasUsed: () => service.getNetworkLatest()
};
