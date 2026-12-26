const logger = require('../utils/logger');

/**
 * Generic per-chain time-series metric service.
 *
 * The day-bucketed metrics (activeAddresses, txCount, gasUsed, avgGasPrice,
 * maxTps, feesPaid) are stored and queried identically. This factory captures
 * the queries so each concrete service is just a thin configuration wrapper.
 * rpcMetricsService and indexerMetricsService write the rows.
 *
 * @param {Object}  options
 * @param {import('mongoose').Model} options.model    Mongoose model storing { chainId, timestamp, value, lastUpdated }.
 * @param {string}  options.label                     Human label used in log lines, e.g. 'Active Addresses'.
 * @param {'sum'|'avg'} [options.aggregation='sum']   How to combine per-chain values into a network value.
 */
function createMetricService({ model, label, aggregation = 'sum' }) {
  if (!model) throw new Error('createMetricService: model is required');
  if (!label) throw new Error('createMetricService: label is required');

  async function getHistory(chainId, days = 30) {
    try {
      const endTime = Math.floor(Date.now() / 1000);
      const startTime = endTime - (days * 24 * 60 * 60);

      const data = await model.find({
        chainId: String(chainId),
        timestamp: { $gte: startTime, $lte: endTime }
      })
        .sort({ timestamp: 1 })
        .lean();

      return data;
    } catch (error) {
      logger.error(`[${label}] Error fetching history for chain ${chainId}:`, error);
      throw error;
    }
  }

  async function getLatest(chainId) {
    try {
      const latestRecord = await model.findOne({
        chainId: String(chainId)
      })
        .sort({ timestamp: -1 })
        .lean();

      return latestRecord;
    } catch (error) {
      logger.error(`[${label}] Error fetching latest for chain ${chainId}:`, error);
      throw error;
    }
  }

  // Network history per `days`, kept briefly: the data changes hourly at most,
  // and a long range (e.g. 720 days) reads tens of thousands of rows.
  const NETWORK_HISTORY_TTL = 5 * 60 * 1000;
  const networkHistoryCache = new Map();

  async function getNetworkHistory(days = 30) {
    const cached = networkHistoryCache.get(days);
    if (cached && cached.expires > Date.now()) {
      return cached.data;
    }

    try {
      const endTime = Math.floor(Date.now() / 1000);
      const startTime = endTime - (days * 24 * 60 * 60);

      // Per-day sum across chains, computed in Mongo so only one row per day
      // leaves the database. chainCount is how many chains have a row for that
      // day, so callers can say what the total covers.
      const rows = await model.aggregate([
        { $match: { timestamp: { $gte: startTime, $lte: endTime } } },
        { $group: { _id: '$timestamp', sum: { $sum: '$value' }, chainCount: { $sum: 1 } } },
        { $sort: { _id: 1 } }
      ]);

      const data = rows.map(({ _id, sum, chainCount }) => ({
        timestamp: _id,
        value: aggregation === 'avg' ? sum / chainCount : sum,
        chainCount
      }));
      networkHistoryCache.set(days, { data, expires: Date.now() + NETWORK_HISTORY_TTL });
      return data;
    } catch (error) {
      logger.error(`[${label}] Error fetching network history:`, error);
      throw error;
    }
  }

  async function getNetworkLatest() {
    try {
      // Get the most recent timestamp
      const latestRecord = await model.findOne()
        .sort({ timestamp: -1 })
        .lean();

      if (!latestRecord) {
        return null;
      }

      const latestTimestamp = latestRecord.timestamp;

      // Get all records for that timestamp and combine them
      const records = await model.find({
        timestamp: latestTimestamp
      }).lean();

      const total = records.reduce((sum, record) => sum + record.value, 0);
      const value = aggregation === 'avg'
        ? (records.length ? total / records.length : 0)  // Average across all chains
        : total;                                          // Sum across all chains

      return {
        timestamp: latestTimestamp,
        value,
        chainCount: records.length
      };
    } catch (error) {
      logger.error(`[${label}] Error fetching network latest:`, error);
      throw error;
    }
  }

  return {
    getHistory,
    getLatest,
    getNetworkHistory,
    getNetworkLatest
  };
}

module.exports = createMetricService;
