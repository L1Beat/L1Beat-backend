const MaxTps = require('../models/maxTps');
const createMetricService = require('./metricService');

const service = createMetricService({
  model: MaxTps,
  label: 'MaxTps',
  aggregation: 'sum'
});

// Preserve the original public method names so existing route callers
// continue to work unchanged.
module.exports = {
  getMaxTpsHistory: (chainId, days) => service.getHistory(chainId, days),
  getLatestMaxTps: (chainId) => service.getLatest(chainId),
  getNetworkMaxTpsHistory: (days) => service.getNetworkHistory(days),
  getNetworkLatestMaxTps: () => service.getNetworkLatest()
};
