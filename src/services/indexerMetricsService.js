const axios = require('axios');
const config = require('../config/config');
const logger = require('../utils/logger');
const TxCount = require('../models/txCount');
const MaxTps = require('../models/maxTps');
const GasUsed = require('../models/gasUsed');
const CumulativeTxCount = require('../models/cumulativeTxCount');
const tpsService = require('./tpsService');

const C_CHAIN_ID = '43114';
const HOUR_SECONDS = 60 * 60;
const DAY_SECONDS = 24 * HOUR_SECONDS;
const RETRIES = 3;

const sum = (values) => values.reduce((total, value) => total + value, 0);

// The metrics taken from the indexer; `combine` turns a day's hourly values,
// oldest first, into the day's value. Its active addresses are defined
// differently from the stored history, so they are not taken. gas_used matches
// the metrics API's history up to the Helicon upgrade (2026-09-22), after which
// the API summed gas limits instead.
const METRICS = [
  { name: 'tx_count', model: TxCount, combine: sum },
  { name: 'max_tps', model: MaxTps, combine: values => Math.max(...values) },
  { name: 'gas_used', model: GasUsed, combine: sum },
  { name: 'cumulative_tx_count', model: CumulativeTxCount, combine: values => values[values.length - 1] }
];

// One metric's newest `limit` periods as [timestamp, value], oldest first.
async function fetchSeries(name, granularity, limit) {
  const url = `${config.api.indexer.baseUrl}/api/v1/metrics/evm/${C_CHAIN_ID}/timeseries/${name}`;
  for (let attempt = 1; ; attempt++) {
    try {
      const response = await axios.get(url, {
        params: { granularity, limit },
        timeout: config.api.indexer.timeout,
        headers: { Accept: 'application/json', 'User-Agent': 'l1beat-backend' }
      });
      const points = response.data && response.data.data && response.data.data.data;
      if (!Array.isArray(points)) {
        throw new Error(`invalid ${granularity} response`);
      }
      return points
        .map(({ period, value }) => [Date.parse(period) / 1000, value === null ? NaN : Number(value)])
        .filter(([timestamp, value]) => Number.isFinite(timestamp) && Number.isFinite(value))
        .sort((a, b) => a[0] - b[0]);
    } catch (error) {
      if (attempt >= RETRIES) throw error;
      await new Promise(resolve => setTimeout(resolve, 2000 * attempt));
    }
  }
}

// Day values: finished days as the indexer has them, and days it has not
// finished yet (today) from their hours so far.
async function fetchDays({ name, combine }) {
  const [daily, hourly] = await Promise.all([
    fetchSeries(name, 'day', 100),
    fetchSeries(name, 'hour', 48)
  ]);
  const days = new Map(daily);
  const hoursByDay = new Map();
  for (const [timestamp, value] of hourly) {
    const day = timestamp - (timestamp % DAY_SECONDS);
    if (!hoursByDay.has(day)) hoursByDay.set(day, []);
    hoursByDay.get(day).push([timestamp, value]);
  }
  for (const [day, hours] of hoursByDay) {
    // With an hour missing, the rest would undercount the day: leave it as
    // stored until the hour or the day's own value is there.
    const unbroken = hours.every(([timestamp], i) => timestamp === day + i * HOUR_SECONDS);
    if (!days.has(day) && unbroken) {
      days.set(day, combine(hours.map(([, value]) => value)));
    }
  }
  return days;
}

async function updateMetric(metric) {
  const { model } = metric;
  const days = await fetchDays(metric);
  // Days stored from the metrics API are history and stay as they are.
  const newestApiDay = await model.findOne({ chainId: C_CHAIN_ID, source: { $ne: 'indexer' } })
    .sort({ timestamp: -1 })
    .select('timestamp')
    .lean();
  const after = newestApiDay ? newestApiDay.timestamp : 0;
  const writable = [...days].filter(([timestamp]) => timestamp > after);
  if (writable.length > 0) {
    await model.bulkWrite(writable.map(([timestamp, value]) => ({
      updateOne: {
        filter: { chainId: C_CHAIN_ID, timestamp },
        update: { $set: { value, source: 'indexer', lastUpdated: new Date() } },
        upsert: true
      }
    })), { ordered: false });
  }
  return writable.map(([timestamp]) => timestamp);
}

/**
 * Store the C-Chain's daily metrics from the indexer for the days after the
 * metrics API's last one, up to today. A metric that fails is left for the
 * next run.
 * @returns {Promise<{ success: boolean, written: Object<string, number>, failed: string[] }>}
 */
async function updateCChain() {
  const written = {};
  const failed = [];
  let txDays = [];
  await Promise.all(METRICS.map(async metric => {
    try {
      const days = await updateMetric(metric);
      written[metric.name] = days.length;
      if (metric.model === TxCount) txDays = days;
    } catch (error) {
      failed.push(metric.name);
      logger.error(`[Indexer Metrics] ${metric.name} failed: ${error.message}`);
    }
  }));

  // TPS is derived from txCount, back to the oldest day written.
  if (txDays.length > 0) {
    const age = Math.ceil((Date.now() / 1000 - Math.min(...txDays)) / DAY_SECONDS);
    const result = await tpsService.updateTpsData(C_CHAIN_ID, { days: Math.max(30, age) });
    if (!result.success) failed.push('tps');
  }

  logger.info('[Indexer Metrics] C-Chain update done', { written, failed });
  return { success: failed.length === 0, written, failed };
}

module.exports = { updateCChain };
