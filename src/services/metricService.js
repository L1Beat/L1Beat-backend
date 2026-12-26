const axios = require('axios');
const Chain = require('../models/chain');
const config = require('../config/config');
const logger = require('../utils/logger');

// The metrics API still answers for chains it stopped updating. A series whose
// newest day started longer ago than this is no longer live.
const STALE_AFTER_SECONDS = 3 * 24 * 60 * 60;

const DUPLICATE_KEY = 11000;

// Labels of rows from other sources: rpcMetricsService and indexerMetricsService.
const OTHER_SOURCES = ['rpc', 'indexer'];

// Run upserts that only match rows of their own source. If another source has
// stored a day, the upsert fails on the unique (chainId, timestamp) index and
// that row stays; any other error is thrown.
async function upsertDays(model, ops) {
  try {
    return await model.bulkWrite(ops, { ordered: false });
  } catch (error) {
    const writeErrors = [].concat(error.writeErrors || []);
    if (writeErrors.length === 0 || writeErrors.some(e => e.code !== DUPLICATE_KEY)) throw error;
    return error.result || {};
  }
}

/**
 * Generic per-chain time-series metric service.
 *
 * The Metrics API exposes several day-bucketed metrics (activeAddresses,
 * txCount, gasUsed, avgGasPrice, maxTps, feesPaid) that are fetched, stored,
 * and queried identically. This factory captures that shared behavior so each
 * concrete service is just a thin configuration wrapper.
 *
 * @param {Object}  options
 * @param {import('mongoose').Model} options.model    Mongoose model storing { chainId, timestamp, value, lastUpdated }.
 * @param {string}  options.metricPath                Metrics API path segment, e.g. 'activeAddresses'.
 * @param {string}  options.label                     Human label used in log lines, e.g. 'Active Addresses'.
 * @param {'sum'|'avg'} [options.aggregation='sum']   How to combine per-chain values into a network value.
 * @param {string[]} [options.keepSources]            Labels of rows the API's values never replace.
 */
function createMetricService({ model, metricPath, label, aggregation = 'sum', keepSources = OTHER_SOURCES }) {
  if (!model) throw new Error('createMetricService: model is required');
  if (!metricPath) throw new Error('createMetricService: metricPath is required');
  if (!label) throw new Error('createMetricService: label is required');

  // Rate limiter implementation (one instance per metric service, matching the
  // original per-service behavior: each metric gets its own request budget).
  class RateLimiter {
    constructor(maxRequestsPerMinute = 30) {
      this.queue = [];
      this.processing = false;
      this.maxRequestsPerMinute = maxRequestsPerMinute;
      this.requestTimestamps = [];
    }

    async enqueue(fn) {
      return new Promise((resolve, reject) => {
        this.queue.push({ fn, resolve, reject });
        this.processQueue();
      });
    }

    async processQueue() {
      if (this.processing || this.queue.length === 0) return;

      this.processing = true;

      try {
        const now = Date.now();
        this.requestTimestamps = this.requestTimestamps.filter(
          timestamp => now - timestamp < 60000
        );

        if (this.requestTimestamps.length >= this.maxRequestsPerMinute) {
          const oldestTimestamp = this.requestTimestamps[0];
          const timeToWait = 60000 - (now - oldestTimestamp);

          logger.info(`Rate limit reached, waiting ${Math.round(timeToWait / 1000)}s before next request`);

          setTimeout(() => {
            this.processing = false;
            this.processQueue();
          }, timeToWait + 100);

          return;
        }

        const item = this.queue.shift();
        this.requestTimestamps.push(now);

        try {
          const result = await item.fn();
          item.resolve(result);
        } catch (error) {
          item.reject(error);
        }

        setTimeout(() => {
          this.processing = false;
          this.processQueue();
        }, 300);
      } catch (error) {
        logger.error('Error in rate limiter:', error);
        this.processing = false;
      }
    }
  }

  const metricsApiRateLimiter = new RateLimiter(config.api.metrics.rateLimit.requestsPerMinute || 20);

  async function updateData(chainId, retryCount = config.api.metrics.rateLimit.maxRetries || 3) {
    return metricsApiRateLimiter.enqueue(async () => {
      for (let attempt = 1; attempt <= retryCount; attempt++) {
        try {
          logger.info(`[${label} Update] Starting update for chain ${chainId} (Attempt ${attempt}/${retryCount})`);

          const headers = {
            'Accept': 'application/json',
            'User-Agent': 'l1beat-backend',
            'Cache-Control': 'no-cache'
          };

          if (process.env.GLACIER_API_KEY) {
            headers['x-api-key'] = process.env.GLACIER_API_KEY;
          }

          const response = await axios.get(`${config.api.metrics.baseUrl}/chains/${chainId}/metrics/${metricPath}`, {
            params: {
              timeInterval: 'day',
              pageSize: 100  // Maximum allowed by API
            },
            timeout: config.api.metrics.timeout,
            headers
          });

          if (!response.data || !Array.isArray(response.data.results)) {
            logger.warn(`[${label} Update] Invalid response format for chain ${chainId}`);
            continue;
          }

          const currentTime = Math.floor(Date.now() / 1000);
          const thirtyDaysAgo = currentTime - (30 * 24 * 60 * 60);

          const newest = response.data.results
            .map(item => Number(item.timestamp))
            .filter(timestamp => timestamp <= currentTime)
            .reduce((max, timestamp) => Math.max(max, timestamp), 0);
          const stale = newest > 0 && currentTime - newest > STALE_AFTER_SECONDS;
          if (stale) {
            logger.info(`[${label} Update] The metrics API's newest day for chain ${chainId} is ${new Date(newest * 1000).toISOString().slice(0, 10)}`);
          }

          const validData = response.data.results.filter(item => {
            const timestamp = Number(item.timestamp);
            const value = parseFloat(item.value);

            if (isNaN(timestamp) || isNaN(value)) {
              return false;
            }

            return timestamp >= thirtyDaysAgo && timestamp <= currentTime;
          });

          if (validData.length > 0) {
            // Days from another source stay as they are. If the API covers
            // the chain again, syncDerivedTps drops their 'rpc' label
            // and the next update overwrites them.
            const otherDays = new Set(await model.distinct('timestamp', {
              chainId,
              timestamp: { $gte: thirtyDaysAgo },
              source: { $in: keepSources }
            }));
            const writable = validData.filter(item => !otherDays.has(Number(item.timestamp)));
            const result = writable.length === 0 ? { upsertedCount: 0, modifiedCount: 0 } : await upsertDays(
              model,
              writable.map(item => ({
                updateOne: {
                  filter: {
                    chainId: chainId,
                    timestamp: Number(item.timestamp),
                    source: { $nin: keepSources }
                  },
                  update: {
                    $set: {
                      value: parseFloat(item.value),
                      lastUpdated: new Date()
                    },
                    $unset: { source: 1 }
                  },
                  upsert: true
                }
              }))
            );

            logger.info(`[${label} Update] Updated chain ${chainId}:`, {
              upserted: result.upsertedCount,
              modified: result.modifiedCount,
              total: writable.length
            });

            return {
              success: true,
              ...(stale && { stale }),
              chainId,
              recordsProcessed: validData.length,
              upserted: result.upsertedCount,
              modified: result.modifiedCount
            };
          }

          logger.info(`[${label} Update] No valid data for chain ${chainId}`);
          return {
            success: true,
            ...(stale && { stale }),
            chainId,
            recordsProcessed: 0,
            message: 'No valid data points'
          };

        } catch (error) {
          const status = error.response && error.response.status;
          // A 404 means the metrics API does not list this chain. Retrying will
          // not change that, and writing a 0 would show up on the screener as a
          // real TPS of <0.01. Leave the series absent.
          if (status === 404) {
            logger.info(`[${label} Update] Chain ${chainId} is not listed by the metrics API (404). Not writing a zero series.`);
            return {
              success: true,
              notFound: true,
              chainId,
              recordsProcessed: 0,
              message: 'Metrics API returned 404'
            };
          }

          logger.error(`[${label} Update] Error for chain ${chainId} (Attempt ${attempt}/${retryCount}):`, error.message);

          if (attempt === retryCount) {
            return {
              success: false,
              chainId,
              error: error.message
            };
          }

          await new Promise(resolve => setTimeout(resolve, 2000 * attempt));
        }
      }

      // All retries exhausted without ever getting a valid response (e.g. the
      // API kept returning a 200 with a non-array `results` payload, hitting the
      // `continue` above each attempt). Return an explicit failure result so
      // updateAllChains can count it instead of crashing on `undefined.success`.
      return {
        success: false,
        chainId,
        error: 'No valid response after all retries'
      };
    });
  }

  async function updateAllChains() {
    try {
      logger.info(`[${label}] Starting update for all chains`);

      const chains = await Chain.find({});
      const results = [];

      for (const chain of chains) {
        const chainId = chain.evmChainId || chain.chainId;

        if (!chainId || !/^\d+$/.test(String(chainId))) {
          logger.warn(`[${label}] Skipping chain with invalid ID:`, chain.name);
          continue;
        }

        const result = await updateData(String(chainId));
        results.push(result);
      }

      const successful = results.filter(r => r.success).length;
      const failed = results.filter(r => !r.success).length;

      logger.info(`[${label}] Update completed:`, {
        total: chains.length,
        successful,
        failed
      });

      return { success: true, results };
    } catch (error) {
      logger.error(`[${label}] Error updating all chains:`, error);
      return { success: false, error: error.message };
    }
  }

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
    updateData,
    updateAllChains,
    getHistory,
    getLatest,
    getNetworkHistory,
    getNetworkLatest
  };
}

module.exports = createMetricService;
module.exports.upsertDays = upsertDays;
