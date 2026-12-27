const AvgGasPrice = require('../models/avgGasPrice');
const createMetricService = require('./metricService');

const service = createMetricService({
  model: AvgGasPrice,
  label: 'AvgGasPrice',
  // Gas price is averaged across chains for network-wide figures, not summed.
  aggregation: 'avg'
});

// Preserve the original public method names so existing route callers
// continue to work unchanged.
module.exports = {
  getAvgGasPriceHistory: (chainId, days) => service.getHistory(chainId, days),
  getLatestAvgGasPrice: (chainId) => service.getLatest(chainId),
  getNetworkAvgGasPriceHistory: (days) => service.getNetworkHistory(days),
  getNetworkLatestAvgGasPrice: () => service.getNetworkLatest()
};
