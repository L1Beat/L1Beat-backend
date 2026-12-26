const TPS = require('../models/tps');
const CumulativeTxCount = require('../models/cumulativeTxCount');
const TxCount = require('../models/txCount');
const GasUsed = require('../models/gasUsed');
const MaxTps = require('../models/maxTps');
const FeesPaid = require('../models/feesPaid');
const AvgGasPrice = require('../models/avgGasPrice');
const ActiveAddresses = require('../models/activeAddresses');
const RpcTxCountState = require('../models/rpcTxCountState');
const Chain = require('../models/chain');
const config = require('../config/config');
const { RPC_EXCLUDED_CHAINS } = require('../config/rpcCounting');
const logger = require('../utils/logger');
const createMetricService = require('./metricService');

// Cumulative transaction count is a plain day-bucketed metric, so it reuses the
// shared metric factory (fetch + rate-limit + retry + upsert) like every other
// metric service. TPS itself is NOT fetched from the API: it is derived below
// from the daily `txCount` that txCountService already stores, avoiding a second
// identical request to /metrics/txCount per chain.
const cumulativeTxCountService = createMetricService({
  model: CumulativeTxCount,
  metricPath: 'cumulativeTxCount',
  label: 'Cumulative TxCount',
  aggregation: 'sum',
  // 'rpc' totals are built on the API's last one, so a newer API total wins.
  keepSources: ['indexer']
});

// The in-progress (current UTC day) txCount bucket only covers the seconds
// elapsed so far. Dividing by a tiny window produces wildly inflated or (at
// exactly midnight) zero TPS, so the elapsed-seconds denominator is floored to
// this value. Past days always span a full 86400s window, so the floor never
// affects them — it only damps the in-progress day's first hour.
const MIN_ELAPSED_SECONDS = 60 * 60; // 1 hour
const FULL_DAY_SECONDS = 24 * 60 * 60;

// The network total leaves the in-progress day out until this much of it has
// passed: counts arrive an hour or more late, so an early total reads far too low.
const MIN_NETWORK_DAY_SECONDS = 12 * 60 * 60; // 12 hours

class TpsService {
  /**
   * Derives decimal TPS from the daily txCount already fetched by txCountService
   * and stores it in the TPS collection. Makes no external API call.
   *
   * For a completed day TPS = txCount / 86400 (matching the metrics API's
   * integer avgTps but with decimal precision). For the in-progress day TPS =
   * txCountSoFar / secondsElapsedSoFar, but only once MIN_ELAPSED_SECONDS have
   * passed so the value isn't divided by a tiny (or zero) denominator.
   *
   * The value is stored unrounded: a quiet chain (a few tx/day) has a TPS
   * far below 0.01, and rounding here would store it as 0 and drop it from
   * the network total. Callers round for display.
   *
   * @param {string} chainId - The chain ID
   * @param {{ days?: number|null }} [options] - How many past days to derive
   *   (default 30); null derives every stored txCount bucket (backfill).
   * @returns {Promise<Object>} - Result with { success, chainId, recordsProcessed }
   */
  async updateTpsData(chainId, { days = 30 } = {}) {
    try {
      const currentTime = Math.floor(Date.now() / 1000);
      const timestamp = { $lte: currentTime };
      if (days !== null) {
        timestamp.$gte = currentTime - (days * FULL_DAY_SECONDS);
      }

      const txCountRecords = await TxCount.find({
        chainId: String(chainId),
        timestamp
      })
        .select('timestamp value')
        .lean();

      if (txCountRecords.length === 0) {
        logger.info(`[TPS Update] No txCount data to derive TPS from for chain ${chainId}`);
        return { success: true, chainId, recordsProcessed: 0, message: 'No txCount data available' };
      }

      const ops = [];
      for (const record of txCountRecords) {
        const timestamp = Number(record.timestamp);
        const value = parseFloat(record.value);

        if (isNaN(timestamp) || isNaN(value)) {
          continue;
        }

        // `timestamp` marks the start of the day-bucket. Past buckets cover a
        // full day (86400s); the in-progress bucket covers the seconds elapsed
        // so far. Skip non-positive windows (e.g. a future timestamp from clock
        // skew) and floor the denominator so the in-progress day's first hour
        // isn't divided by a tiny window (which would spike TPS).
        const elapsedSeconds = Math.min(FULL_DAY_SECONDS, currentTime - timestamp);
        if (elapsedSeconds <= 0) {
          continue;
        }

        const denominator = Math.max(elapsedSeconds, MIN_ELAPSED_SECONDS);
        const tps = value / denominator;
        ops.push({
          updateOne: {
            filter: { chainId: String(chainId), timestamp },
            update: { $set: { value: tps, lastUpdated: new Date() } },
            upsert: true
          }
        });
      }

      if (ops.length === 0) {
        logger.info(`[TPS Update] No eligible txCount buckets to derive TPS for chain ${chainId}`);
        return { success: true, chainId, recordsProcessed: 0, message: 'No eligible data points' };
      }

      const result = await TPS.bulkWrite(ops, { ordered: false });

      logger.info(`[TPS Update] Derived TPS for chain ${chainId}:`, {
        recordsProcessed: ops.length,
        upserted: result.upsertedCount,
        modified: result.modifiedCount,
        environment: process.env.NODE_ENV
      });

      return {
        success: true,
        chainId,
        recordsProcessed: ops.length,
        upserted: result.upsertedCount,
        modified: result.modifiedCount
      };
    } catch (error) {
      logger.error(`[TPS Update] Error deriving TPS for chain ${chainId}:`, error.message);
      return { success: false, chainId, error: error.message };
    }
  }

  /**
   * Derive TPS after a txCount refresh. When the metrics API has no series for
   * this chain (404) or stopped updating it (stale), hand the chain to
   * rpcMetricsService, which counts it from the chain's own RPC. The metrics API's
   * earlier rows are history and stay, quiet (zero) days included. TPS is
   * kept while any txCount rows remain.
   * @param {string} chainId
   * @param {{ success?: boolean, notFound?: boolean, stale?: boolean, recordsProcessed?: number }} txCountResult -
   *   Result from txCountService.updateTxCountData
   */
  async syncDerivedTps(chainId, txCountResult) {
    const id = String(chainId);

    if (txCountResult && (txCountResult.notFound || txCountResult.stale)) {
      if (!RPC_EXCLUDED_CHAINS.includes(id)) {
        await RpcTxCountState.updateOne({ chainId: id }, { $setOnInsert: { chainId: id } }, { upsert: true });
      }

      if (await TxCount.countDocuments({ chainId: id }) > 0) {
        const result = await this.updateTpsData(id);
        return { ...result, notFound: !!txCountResult.notFound, stale: !!txCountResult.stale, source: 'rpc' };
      }

      const tpsResult = await TPS.deleteMany({ chainId: id });
      logger.info(`[TPS Update] Metrics API does not cover chain ${id} and it has no txCount rows; removed stale TPS rows`, {
        tpsDeleted: tpsResult.deletedCount || 0
      });
      return {
        success: true,
        notFound: !!txCountResult.notFound,
        stale: !!txCountResult.stale,
        chainId: id,
        recordsProcessed: 0,
        message: 'No txCount series on the metrics API'
      };
    }

    // The metrics API covers this chain again: stop counting it from RPC. Its
    // rows now overwrite the RPC-counted days, so drop their 'rpc' label.
    if (txCountResult && txCountResult.success && txCountResult.recordsProcessed > 0) {
      if (await RpcTxCountState.exists({ chainId: id })) {
        // The state goes last, so a failed step is retried on the next update.
        // Its RpcDayAddresses stay: an RPC run still going can save the state
        // again and needs them, and a new count starts by dropping them.
        await Promise.all([TxCount, GasUsed, MaxTps, FeesPaid, AvgGasPrice, ActiveAddresses].map(model =>
          model.updateMany({ chainId: id, source: 'rpc' }, { $unset: { source: 1 } })
        ));
        await RpcTxCountState.deleteOne({ chainId: id });
      }
    }

    return this.updateTpsData(chainId);
  }

  async getTpsHistory(chainId, days = 30) {
    try {
      const existingData = await TPS.countDocuments({ chainId });

      if (existingData === 0) {
        logger.info(`No TPS history found for chain ${chainId}, deriving from txCount...`);
        await this.updateTpsData(chainId);
      }

      const cutoffDate = Math.floor(Date.now() / 1000) - (days * 24 * 60 * 60);

      const data = await TPS.find({
        chainId,
        timestamp: { $gte: cutoffDate }
      })
        .sort({ timestamp: -1 })
        .select('-_id timestamp value')
        .lean();

      logger.info(`Found ${data.length} TPS records for chain ${chainId}`);
      return data;
    } catch (error) {
      logger.error(`Error fetching TPS history: ${error.message}`);
      throw new Error(`Error fetching TPS history: ${error.message}`);
    }
  }

  async getLatestTps(chainId) {
    try {
      let latest = await TPS.findOne({ chainId })
        .sort({ timestamp: -1 })
        .select('-_id timestamp value')
        .lean();

      // Don't fetch from API during chain list requests - let cron handle it
      if (!latest) {
        logger.debug(`No TPS data found for chain ${chainId}, will be fetched by cron job`);
        return null; // Return null instead of triggering slow API call
      }

      return latest;
    } catch (error) {
      logger.error(`Error fetching latest TPS: ${error.message}`);
      throw new Error(`Error fetching latest TPS: ${error.message}`);
    }
  }

  /**
   * Network TPS: the sum of one day per chain. Until MIN_NETWORK_DAY_SECONDS into
   * the UTC day that is yesterday, then today. A chain without a row for the
   * preferred day uses its other one; rows older than yesterday never count.
   */
  async getNetworkTps() {
    try {
      const chains = await Chain.find({ evmChainId: { $exists: true, $ne: null } }).select('evmChainId').lean();

      const currentTime = Math.floor(Date.now() / 1000);
      const today = currentTime - (currentTime % FULL_DAY_SECONDS);
      const preferToday = currentTime - today >= MIN_NETWORK_DAY_SECONDS;

      const rows = await TPS.find({
        chainId: { $in: chains.map(chain => String(chain.evmChainId)) },
        timestamp: { $gte: today - FULL_DAY_SECONDS, $lte: currentTime }
      })
        .sort({ timestamp: -1 })
        .select('-_id chainId timestamp value')
        .lean();

      // Rows are newest first, so the first one seen is the chain's newest.
      const byChain = new Map();
      for (const row of rows) {
        const chosen = byChain.get(row.chainId);
        if (!chosen || (!preferToday && chosen.timestamp >= today)) {
          byChain.set(row.chainId, row);
        }
      }
      const validResults = [...byChain.values()];
      const timestamps = validResults.map(r => r.timestamp);

      logger.info('Network TPS calculation:', {
        totalChains: chains.length,
        validResults: validResults.length,
        day: preferToday ? 'today' : 'yesterday',
        environment: process.env.NODE_ENV
      });

      if (validResults.length === 0) {
        return {
          totalTps: 0,
          chainCount: 0,
          timestamp: currentTime,
          updatedAt: new Date().toISOString(),
          dataAge: 0,
          dataAgeUnit: 'minutes'
        };
      }

      const total = validResults.reduce((sum, result) => sum + (result.value || 0), 0);
      const latestTimestamp = Math.max(...timestamps);
      const dataAge = Math.max(0, Math.floor((currentTime - latestTimestamp) / 60)); // Convert to minutes

      // Yesterday's row is up to 36 hours old when today takes over
      if (dataAge > 36 * 60) {
        logger.warn(`TPS data is ${dataAge} minutes old (${(dataAge/60).toFixed(1)} hours)`);
      }

      return {
        totalTps: parseFloat(total.toFixed(2)),
        chainCount: validResults.length,
        timestamp: latestTimestamp,
        updatedAt: new Date().toISOString(),
        dataAge,
        dataAgeUnit: 'minutes',
        lastUpdate: new Date(latestTimestamp * 1000).toISOString()
      };
    } catch (error) {
      logger.error('Error calculating network TPS:', error);
      throw error;
    }
  }

  async getNetworkTpsHistory(days = 7) {
    try {
      // Calculate cutoff from start of today to get complete days
      const now = new Date();
      const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate());
      const cutoffDate = Math.floor(startOfToday.getTime() / 1000) - (days * 24 * 60 * 60);

      // Get all chains with evmChainId
      const chains = await Chain.find({ evmChainId: { $exists: true, $ne: null } }).select('evmChainId').lean();

      // Get TPS data for all chains within the time range
      const tpsData = await TPS.aggregate([
        {
          $match: {
            chainId: { $in: chains.map(c => String(c.evmChainId)) },
            timestamp: { $gte: cutoffDate }
          }
        },
        {
          // Group by timestamp and sum the values
          $group: {
            _id: '$timestamp',
            totalTps: { $sum: '$value' },
            chainCount: { $sum: 1 }
          }
        },
        {
          // Format the output
          $project: {
            _id: 0,
            timestamp: '$_id',
            totalTps: { $round: ['$totalTps', 2] },
            chainCount: 1
          }
        },
        {
          // Sort by timestamp
          $sort: { timestamp: 1 }
        }
      ]);

      // Add metadata to each data point
      const enrichedData = tpsData.map(point => ({
        ...point,
        date: new Date(point.timestamp * 1000).toISOString()
      }));

      logger.info(`Found ${enrichedData.length} historical network TPS records`);
      return enrichedData;
    } catch (error) {
      logger.error(`Error fetching network TPS history: ${error.message}`);
      throw new Error(`Error fetching network TPS history: ${error.message}`);
    }
  }

  /**
   * Updates cumulative transaction count data for a specific chain via the shared
   * metric factory.
   * @param {string} chainId - The chain ID
   * @param {number} retryCount - Number of retry attempts
   * @returns {Promise<Object>} - The result of the update operation
   */
  async updateCumulativeTxCount(chainId, retryCount = config.api.metrics.rateLimit.maxRetries || 3) {
    return cumulativeTxCountService.updateData(String(chainId), retryCount);
  }

  /**
   * Continue the metrics API's cumulative count on a chain counted from RPC, by
   * adding the daily txCount to it. Stops at the first day without a txCount, so
   * a day not counted yet never leaves the totals after it too low. A chain the
   * API has no cumulative count for gets none.
   * @param {string} chainId - The chain ID
   * @returns {Promise<Object>} - Result with { success, chainId, recordsProcessed }
   */
  async extendCumulativeTxCount(chainId) {
    const id = String(chainId);
    try {
      const [newest, previous] = await CumulativeTxCount.find({ chainId: id, source: { $ne: 'rpc' } })
        .sort({ timestamp: -1 })
        .limit(2)
        .select('-_id timestamp value')
        .lean();
      if (!newest) {
        return { success: true, chainId: id, recordsProcessed: 0 };
      }

      // The API may have stopped partway through its newest day, so add up from
      // the day before. Its own rows stay as they are.
      const base = previous || newest;
      const txCounts = new Map(
        (await TxCount.find({ chainId: id, timestamp: { $gt: base.timestamp } })
          .select('-_id timestamp value')
          .lean())
          .map(row => [row.timestamp, Number(row.value)])
      );

      const ops = [];
      let total = base.value;
      for (let day = base.timestamp + FULL_DAY_SECONDS; txCounts.has(day); day += FULL_DAY_SECONDS) {
        total += txCounts.get(day);
        if (day <= newest.timestamp) continue;
        total = Math.max(total, newest.value); // a total never goes down
        ops.push({
          updateOne: {
            filter: { chainId: id, timestamp: day, source: 'rpc' },
            update: { $set: { value: total, source: 'rpc', lastUpdated: new Date() } },
            upsert: true
          }
        });
      }
      if (ops.length > 0) {
        await createMetricService.upsertDays(CumulativeTxCount, ops);
      }
      return { success: true, chainId: id, recordsProcessed: ops.length };
    } catch (error) {
      logger.error(`[Cumulative TxCount] Error extending chain ${id}:`, error.message);
      return { success: false, chainId: id, error: error.message };
    }
  }

  /**
   * Gets cumulative transaction count history for a specific chain
   * @param {string} chainId - The chain ID
   * @param {number} days - Number of days of history to fetch
   * @returns {Promise<Array>} - Array of transaction count data points
   */
  async getTxCountHistory(chainId, days = 30) {
    try {
      // Check cache first
      const cacheKey = `txcount_history_${chainId}_${days}`;
      const cacheManager = require('../utils/cacheManager');
      const cachedData = cacheManager.get(cacheKey);
      if (cachedData) {
        logger.debug('Returning cached TxCount history data');
        return cachedData;
      }

      const existingData = await CumulativeTxCount.countDocuments({ chainId });

      if (existingData === 0) {
        logger.info(`No TxCount history found for chain ${chainId}, fetching from API...`);
        await this.updateCumulativeTxCount(chainId, config.api.metrics.rateLimit.maxRetries);
      }

      const cutoffDate = Math.floor(Date.now() / 1000) - (days * 24 * 60 * 60);

      const data = await CumulativeTxCount.find({
        chainId,
        timestamp: { $gte: cutoffDate }
      })
        .sort({ timestamp: -1 })
        .select('-_id timestamp value')
        .lean();

      logger.info(`Found ${data.length} TxCount records for chain ${chainId}`);

      // Cache the result for 5 minutes
      cacheManager.set(cacheKey, data, config.cache.txCount);

      return data;
    } catch (error) {
      logger.error(`Error fetching TxCount history: ${error.message}`);
      throw new Error(`Error fetching TxCount history: ${error.message}`);
    }
  }

  /**
   * Gets the latest cumulative transaction count for a specific chain
   * @param {string} chainId - The chain ID
   * @returns {Promise<Object>} - The latest transaction count data
   */
  async getLatestTxCount(chainId) {
    try {
      // Check cache first
      const cacheKey = `txcount_latest_${chainId}`;
      const cacheManager = require('../utils/cacheManager');
      const cachedData = cacheManager.get(cacheKey);
      if (cachedData) {
        logger.debug('Returning cached latest TxCount data');
        return cachedData;
      }

      let latest = await CumulativeTxCount.findOne({ chainId })
        .sort({ timestamp: -1 })
        .select('-_id timestamp value')
        .lean();

      if (!latest) {
        logger.info(`No TxCount data found for chain ${chainId}, fetching from API...`);
        await this.updateCumulativeTxCount(chainId, config.api.metrics.rateLimit.maxRetries);
        latest = await CumulativeTxCount.findOne({ chainId })
          .sort({ timestamp: -1 })
          .select('-_id timestamp value')
          .lean();
      }

      // Cache the result for 5 minutes
      if (latest) {
        cacheManager.set(cacheKey, latest, config.cache.txCount);
      }

      return latest;
    } catch (error) {
      logger.error(`Error fetching latest TxCount: ${error.message}`);
      throw new Error(`Error fetching latest TxCount: ${error.message}`);
    }
  }
}

module.exports = new TpsService();
