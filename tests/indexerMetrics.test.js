/**
 * C-Chain metrics from the indexer: which days are stored, how today is built
 * from hours, and what happens when a metric fails.
 */

jest.mock('axios', () => ({ get: jest.fn() }));
jest.mock('../src/models/txCount', () => ({ bulkWrite: jest.fn(), findOne: jest.fn() }));
jest.mock('../src/models/maxTps', () => ({ bulkWrite: jest.fn(), findOne: jest.fn() }));
jest.mock('../src/models/gasUsed', () => ({ bulkWrite: jest.fn(), findOne: jest.fn() }));
jest.mock('../src/models/cumulativeTxCount', () => ({ bulkWrite: jest.fn(), findOne: jest.fn() }));
jest.mock('../src/services/tpsService', () => ({ updateTpsData: jest.fn() }));

const axios = require('axios');
const TxCount = require('../src/models/txCount');
const MaxTps = require('../src/models/maxTps');
const GasUsed = require('../src/models/gasUsed');
const CumulativeTxCount = require('../src/models/cumulativeTxCount');
const tpsService = require('../src/services/tpsService');
const { updateCChain } = require('../src/services/indexerMetricsService');

const HOUR = 3600;
const DAY = 24 * HOUR;
const day = (date) => Date.parse(`${date}T00:00:00Z`) / 1000;
const TODAY = day('2026-12-25');
const MODELS = [TxCount, MaxTps, GasUsed, CumulativeTxCount];

const respond = (points) => ({
  data: { data: { data: points.map(([timestamp, value]) => ({ period: new Date(timestamp * 1000).toISOString(), value })) } }
});

// Newest first, as the indexer answers.
function stubIndexer({ daily, hourly }) {
  axios.get.mockImplementation(async (url, { params }) => respond(params.granularity === 'day' ? daily : hourly));
}

function stubNewestApiDay(timestamp) {
  for (const model of MODELS) {
    const query = { sort: () => query, select: () => query, lean: async () => (timestamp === null ? null : { timestamp }) };
    model.findOne.mockReturnValue(query);
  }
}

const stored = (model) => Object.fromEntries(
  model.bulkWrite.mock.calls.flatMap(([ops]) => ops)
    .map(({ updateOne }) => [updateOne.filter.timestamp, updateOne.update.$set.value])
);

beforeEach(() => {
  jest.useFakeTimers({ now: (TODAY + 3 * HOUR) * 1000, doNotFake: ['nextTick', 'setImmediate'] });
  stubNewestApiDay(day('2026-11-19'));
  stubIndexer({ daily: [[TODAY - DAY, 500]], hourly: [] });
  for (const model of MODELS) model.bulkWrite.mockResolvedValue({});
  tpsService.updateTpsData.mockResolvedValue({ success: true });
});

afterEach(() => jest.useRealTimers());

describe('indexerMetricsService.updateCChain', () => {
  it('stores only days after the last one from the metrics API, labeled indexer', async () => {
    stubIndexer({
      daily: [[day('2026-11-21'), 3], [day('2026-11-20'), 2], [day('2026-11-19'), 1], [day('2026-11-18'), 1]],
      hourly: []
    });

    const result = await updateCChain();

    expect(result.success).toBe(true);
    for (const model of MODELS) {
      expect(stored(model)).toEqual({ [day('2026-11-20')]: 2, [day('2026-11-21')]: 3 });
      expect(model.findOne).toHaveBeenCalledWith({ chainId: '43114', source: { $ne: 'indexer' } });
      expect(model.bulkWrite.mock.calls[0][0][0].updateOne.update.$set.source).toBe('indexer');
    }
    // TPS is re-derived back to Nov 20.
    expect(tpsService.updateTpsData).toHaveBeenCalledWith('43114', { days: 36 });
  });

  it('builds today from its hours: summed, highest or last by metric', async () => {
    stubIndexer({
      daily: [[TODAY - DAY, 500]],
      hourly: [[TODAY + 2 * HOUR, 9], [TODAY + HOUR, 4], [TODAY, 7], [TODAY - HOUR, 100]]
    });

    await updateCChain();

    // The finished day keeps its daily value, not its hours.
    expect(stored(TxCount)).toEqual({ [TODAY - DAY]: 500, [TODAY]: 20 });
    expect(stored(GasUsed)[TODAY]).toBe(20);
    expect(stored(MaxTps)[TODAY]).toBe(9);
    expect(stored(CumulativeTxCount)[TODAY]).toBe(9);
  });

  it('skips a day whose first hours are missing', async () => {
    stubIndexer({ daily: [], hourly: [[TODAY - DAY + 6 * HOUR, 5], [TODAY - DAY + 5 * HOUR, 5]] });

    await updateCChain();

    expect(TxCount.bulkWrite).not.toHaveBeenCalled();
    expect(tpsService.updateTpsData).not.toHaveBeenCalled();
  });

  it.each([
    ['missing', [[TODAY + 2 * HOUR, 9], [TODAY, 7]]],
    ['null', [[TODAY + 2 * HOUR, 9], [TODAY + HOUR, null], [TODAY, 7]]]
  ])('skips today when an hour in between is %s', async (_, hourly) => {
    stubIndexer({ daily: [[TODAY - DAY, 500]], hourly });

    await updateCChain();

    for (const model of MODELS) expect(stored(model)).toEqual({ [TODAY - DAY]: 500 });
  });

  it('ignores null values instead of storing 0', async () => {
    stubIndexer({ daily: [[TODAY - DAY, null], [TODAY - 2 * DAY, 8]], hourly: [] });

    await updateCChain();

    expect(stored(TxCount)).toEqual({ [TODAY - 2 * DAY]: 8 });
  });

  it('still stores the other metrics when one keeps failing', async () => {
    jest.useRealTimers();
    const realSetTimeout = global.setTimeout;
    jest.spyOn(global, 'setTimeout').mockImplementation((fn) => realSetTimeout(fn, 0));
    axios.get.mockImplementation(async (url) => {
      if (url.endsWith('/gas_used')) throw new Error('boom');
      return respond([[TODAY - DAY, 500]]);
    });

    const result = await updateCChain();

    expect(result).toEqual({ success: false, written: { tx_count: 1, max_tps: 1, cumulative_tx_count: 1 }, failed: ['gas_used'] });
    expect(GasUsed.bulkWrite).not.toHaveBeenCalled();
    const dailyTries = axios.get.mock.calls.filter(([url, { params }]) => url.endsWith('/gas_used') && params.granularity === 'day');
    expect(dailyTries).toHaveLength(3);
  });
});
