const ActiveAddresses = require('../models/activeAddresses');
const createMetricService = require('./metricService');

const service = createMetricService({
  model: ActiveAddresses,
  label: 'Active Addresses',
  aggregation: 'sum'
});

// Preserve the original public method names so existing route callers
// continue to work unchanged.
module.exports = {
  getActiveAddressesHistory: (chainId, days) => service.getHistory(chainId, days),
  getLatestActiveAddresses: (chainId) => service.getLatest(chainId),
  getNetworkActiveAddressesHistory: (days) => service.getNetworkHistory(days),
  getNetworkLatestActiveAddresses: () => service.getNetworkLatest()
};
