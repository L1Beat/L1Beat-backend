const FeesPaid = require('../models/feesPaid');
const createMetricService = require('./metricService');

const service = createMetricService({
  model: FeesPaid,
  label: 'FeesPaid',
  aggregation: 'sum'
});

// Preserve the original public method names so existing route callers
// continue to work unchanged.
module.exports = {
  getFeesPaidHistory: (chainId, days) => service.getHistory(chainId, days),
  getLatestFeesPaid: (chainId) => service.getLatest(chainId),
  getNetworkFeesPaidHistory: (days) => service.getNetworkHistory(days),
  getNetworkLatestFeesPaid: () => service.getNetworkLatest()
};
