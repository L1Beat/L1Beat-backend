/**
 * Unit tests for the shared metric service factory.
 * Focuses on the one behavioral branch that differs between metrics:
 * network-wide aggregation (sum vs. average).
 */

// Chain model is required by the factory but unused in these query paths.
jest.mock('../src/models/chain', () => ({ find: jest.fn() }));
jest.mock('axios');

const axios = require('axios');
const createMetricService = require('../src/services/metricService');

/**
 * Build a fake Mongoose-like model backed by an in-memory row set.
 * Supports the chainable find().sort().lean() / findOne().sort().lean() shapes
 * the factory uses, and the network-history aggregate: rows grouped by
 * timestamp into { _id, sum, chainCount }, ascending. (The real pipeline is
 * checked against Mongo in networkHistory.test.js.)
 */
function fakeModel(rows) {
  const chainable = (result) => ({
    sort: () => ({ lean: async () => result }),
    lean: async () => result
  });
  return {
    find: (query = {}) => {
      let result = rows;
      // Exact-timestamp lookup (used by network-latest). Range queries return
      // everything here so the test exercises aggregation, not date filtering.
      if (query.timestamp && typeof query.timestamp === 'number') {
        result = rows.filter(r => r.timestamp === query.timestamp);
      }
      return chainable(result);
    },
    aggregate: async () => {
      const groups = new Map();
      for (const r of rows) {
        const g = groups.get(r.timestamp) || { _id: r.timestamp, sum: 0, chainCount: 0 };
        g.sum += r.value;
        g.chainCount += 1;
        groups.set(r.timestamp, g);
      }
      return [...groups.values()].sort((a, b) => a._id - b._id);
    },
    findOne: () => {
      const latest = rows.length
        ? rows.reduce((a, b) => (b.timestamp > a.timestamp ? b : a))
        : null;
      return chainable(latest);
    }
  };
}

describe('createMetricService aggregation', () => {
  const rows = [
    { chainId: '1', timestamp: 100, value: 10 },
    { chainId: '2', timestamp: 100, value: 20 },
    { chainId: '1', timestamp: 200, value: 30 }
  ];

  describe("sum aggregation", () => {
    const svc = createMetricService({
      model: fakeModel(rows), metricPath: 'x', label: 'X', aggregation: 'sum'
    });

    it('sums values across chains per timestamp in network history', async () => {
      const history = await svc.getNetworkHistory(30);
      expect(history).toEqual([
        { timestamp: 100, value: 30, chainCount: 2 },
        { timestamp: 200, value: 30, chainCount: 1 }
      ]);
    });

    it('sums values for the latest timestamp in network latest', async () => {
      const latest = await svc.getNetworkLatest();
      // Latest timestamp is 200, which has a single chain with value 30.
      expect(latest).toEqual({ timestamp: 200, value: 30, chainCount: 1 });
    });
  });

  describe("avg aggregation", () => {
    const svc = createMetricService({
      model: fakeModel(rows), metricPath: 'x', label: 'X', aggregation: 'avg'
    });

    it('averages values across chains per timestamp in network history', async () => {
      const history = await svc.getNetworkHistory(30);
      expect(history).toEqual([
        { timestamp: 100, value: 15, chainCount: 2 }, // (10 + 20) / 2
        { timestamp: 200, value: 30, chainCount: 1 }  // 30 / 1
      ]);
    });

    it('averages values for the latest timestamp in network latest', async () => {
      const latest = await svc.getNetworkLatest();
      expect(latest).toEqual({ timestamp: 200, value: 30, chainCount: 1 });
    });
  });

  it('caches network history per days value', async () => {
    const model = fakeModel(rows);
    const aggregate = jest.spyOn(model, 'aggregate');
    const svc = createMetricService({ model, metricPath: 'x', label: 'X' });

    const first = await svc.getNetworkHistory(720);
    expect(await svc.getNetworkHistory(720)).toBe(first);
    expect(aggregate).toHaveBeenCalledTimes(1);
    await svc.getNetworkHistory(30);
    expect(aggregate).toHaveBeenCalledTimes(2);
  });

  it('returns null from network latest when there is no data', async () => {
    const svc = createMetricService({
      model: fakeModel([]), metricPath: 'x', label: 'X'
    });
    expect(await svc.getNetworkLatest()).toBeNull();
  });

  it('validates required options', () => {
    expect(() => createMetricService({ metricPath: 'x', label: 'X' })).toThrow(/model/);
    expect(() => createMetricService({ model: {}, label: 'X' })).toThrow(/metricPath/);
    expect(() => createMetricService({ model: {}, metricPath: 'x' })).toThrow(/label/);
  });
});

describe('createMetricService updateData failure handling', () => {
  afterEach(() => jest.restoreAllMocks());

  it('returns a failure result (not undefined) when every attempt gets a non-array response', async () => {
    // API responds 200 with a body that has no `results` array, on every retry.
    axios.get.mockResolvedValue({ data: {} });

    const svc = createMetricService({ model: {}, metricPath: 'x', label: 'X' });
    const result = await svc.updateData('123', 2); // retryCount=2

    // The bug this guards: falling off the retry loop returned undefined, which
    // crashed updateAllChains on `undefined.success`.
    expect(result).toBeDefined();
    expect(result.success).toBe(false);
    expect(result.chainId).toBe('123');
    expect(result.error).toMatch(/no valid response/i);
  });

  it('leaves a day RPC counting stores during the update, but reports other write errors', async () => {
    const timestamp = Math.floor(Date.now() / 1000 / 86400) * 86400;
    axios.get.mockResolvedValue({ data: { results: [{ timestamp, value: 5 }] } });
    const failWith = code => Object.assign(new Error('write failed'), { writeErrors: [{ code }], result: { upsertedCount: 0 } });
    const model = { distinct: jest.fn().mockResolvedValue([]), bulkWrite: jest.fn() };
    const svc = createMetricService({ model, metricPath: 'txCount', label: 'TxCount' });

    model.bulkWrite.mockRejectedValueOnce(failWith(11000));
    expect(await svc.updateData('1510', 1)).toMatchObject({ success: true });
    expect(model.bulkWrite.mock.calls[0][0][0].updateOne.filter).toEqual({ chainId: '1510', timestamp, source: { $nin: ['rpc', 'indexer'] } });

    model.bulkWrite.mockRejectedValueOnce(failWith(121));
    expect(await svc.updateData('1510', 1)).toMatchObject({ success: false });
  });

  // Mongoose silently drops an upsert that filters on a field not in the schema.
  it.each(['txCount', 'cumulativeTxCount', 'activeAddresses', 'gasUsed', 'avgGasPrice', 'maxTps', 'feesPaid'])(
    '%s has the source field updates filter on', name => {
      expect(jest.requireActual(`../src/models/${name}`).schema.path('source')).toBeDefined();
    }
  );

  it('replaces rows of a source not in keepSources and drops their label', async () => {
    const timestamp = Math.floor(Date.now() / 1000 / 86400) * 86400;
    axios.get.mockResolvedValueOnce({ data: { results: [{ timestamp, value: 5 }] } });
    const model = { distinct: jest.fn().mockResolvedValue([]), bulkWrite: jest.fn().mockResolvedValue({}) };
    const svc = createMetricService({ model, metricPath: 'cumulativeTxCount', label: 'X', keepSources: ['indexer'] });

    await svc.updateData('1510', 1);

    expect(model.distinct.mock.calls[0][1].source).toEqual({ $in: ['indexer'] });
    expect(model.bulkWrite.mock.calls[0][0][0].updateOne).toMatchObject({
      filter: { source: { $nin: ['indexer'] } }, update: { $set: { value: 5 }, $unset: { source: 1 } }
    });
  });

  describe('updateData and days counted from RPC', () => {
    const DAY = 24 * 60 * 60;
    const today = Math.floor(Date.now() / 1000 / DAY) * DAY;
    const daysAgo = (...days) => days.map(ago => today - ago * DAY);

    async function update(apiDays, rpcDays = []) {
      axios.get.mockResolvedValueOnce({ data: { results: apiDays.map(timestamp => ({ timestamp, value: 5 })) } });
      const model = {
        bulkWrite: jest.fn().mockResolvedValue({}),
        distinct: jest.fn().mockResolvedValue(rpcDays)
      };
      const svc = createMetricService({ model, metricPath: 'txCount', label: 'TxCount' });
      const result = await svc.updateData('1510', 1);
      expect(model.distinct).toHaveBeenCalledTimes(result.recordsProcessed > 0 ? 1 : 0);
      const written = model.bulkWrite.mock.calls.flatMap(([ops]) => ops.map(op => op.updateOne.filter.timestamp));
      return { result, written };
    }

    it('marks a series ending over three days ago as stale, still storing its days', async () => {
      const { result, written } = await update(daysAgo(4, 5));
      expect(result).toMatchObject({ success: true, stale: true });
      expect(written).toEqual(daysAgo(4, 5));
    });

    it('marks a series that ended before the update window as stale', async () => {
      const { result, written } = await update(daysAgo(40, 41));
      expect(result).toMatchObject({ success: true, stale: true, recordsProcessed: 0 });
      expect(written).toEqual([]);
    });

    it('does not mark a series a day or two behind', async () => {
      const { result } = await update(daysAgo(2, 3));
      expect(result.stale).toBeUndefined();
    });

    it('never overwrites a day counted from RPC', async () => {
      const { result, written } = await update(daysAgo(0, 1, 2), daysAgo(1, 2));
      expect(written).toEqual(daysAgo(0));
      // All of them count as covered, so a recovered API takes the chain back.
      expect(result.recordsProcessed).toBe(3);

      expect((await update(daysAgo(1), daysAgo(1))).written).toEqual([]);
    });
  });

  it('does not write a zero series when the metrics API returns 404', async () => {
    axios.get.mockRejectedValue({
      message: 'Request failed with status code 404',
      response: { status: 404 }
    });
    const bulkWrite = jest.fn();

    const svc = createMetricService({
      model: { bulkWrite },
      metricPath: 'txCount',
      label: 'TxCount'
    });
    const result = await svc.updateData('7979', 3);

    expect(result).toMatchObject({
      success: true,
      notFound: true,
      chainId: '7979',
      recordsProcessed: 0
    });
    expect(bulkWrite).not.toHaveBeenCalled();
    expect(axios.get).toHaveBeenCalledTimes(1);
  });
});
