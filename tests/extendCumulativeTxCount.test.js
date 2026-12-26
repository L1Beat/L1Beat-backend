/**
 * Unit tests for tpsService.extendCumulativeTxCount: continuing the metrics
 * API's cumulative count from daily txCounts. Does not require ./setup, which
 * mocks tpsService globally.
 */

jest.mock('../src/models/cumulativeTxCount', () => ({ find: jest.fn(), bulkWrite: jest.fn() }));
jest.mock('../src/models/txCount', () => ({ find: jest.fn() }));

const CumulativeTxCount = require('../src/models/cumulativeTxCount');
const TxCount = require('../src/models/txCount');
const tpsService = require('../src/services/tpsService');

const DAY = 24 * 60 * 60;
const D = (n) => 1_700_006_400 + n * DAY;

// Rows are [day number, value]; cumulative rows may add a source.
function stub(cumulative, txCounts) {
  CumulativeTxCount.find.mockImplementation(({ source }) => {
    const rows = cumulative
      .map(([n, value, from]) => ({ timestamp: D(n), value, source: from }))
      .filter(row => row.source !== source.$ne)
      .sort((a, b) => b.timestamp - a.timestamp);
    return { sort: () => ({ limit: (n) => ({ select: () => ({ lean: async () => rows.slice(0, n) }) }) }) };
  });
  TxCount.find.mockImplementation(({ timestamp }) => ({
    select: () => ({
      lean: async () => txCounts
        .map(([n, value]) => ({ timestamp: D(n), value }))
        .filter(row => row.timestamp > timestamp.$gt)
    })
  }));
}

const written = () => CumulativeTxCount.bulkWrite.mock.calls.flatMap(([ops]) => ops).map(({ updateOne }) => [
  (updateOne.filter.timestamp - D(0)) / DAY,
  updateOne.update.$set.value
]);

describe('tpsService.extendCumulativeTxCount', () => {
  beforeEach(() => jest.clearAllMocks());

  it('adds each daily count to the last total', async () => {
    stub([[0, 100], [1, 110]], [[1, 10], [2, 5], [3, 0], [4, 7]]);
    expect(await tpsService.extendCumulativeTxCount(1)).toMatchObject({ success: true, recordsProcessed: 3 });
    expect(written()).toEqual([[2, 115], [3, 115], [4, 122]]);
    expect(CumulativeTxCount.bulkWrite.mock.calls[0][0][0].updateOne).toMatchObject({
      filter: { chainId: '1', source: 'rpc' }, update: { $set: { source: 'rpc' } }, upsert: true
    });
  });

  it("makes up for the API's newest day being unfinished, without changing it", async () => {
    stub([[0, 100], [1, 104]], [[1, 10], [2, 5]]);
    await tpsService.extendCumulativeTxCount('1');
    expect(written()).toEqual([[2, 115]]);
  });

  it('starts from the API rows again on later runs, not from its own', async () => {
    stub([[0, 100], [1, 110], [2, 113, 'rpc']], [[1, 10], [2, 5], [3, 2]]);
    await tpsService.extendCumulativeTxCount('1');
    expect(written()).toEqual([[2, 115], [3, 117]]);
  });

  it('stops at a day that has no count yet', async () => {
    stub([[0, 100], [1, 110]], [[1, 10], [2, 5], [4, 7]]);
    await tpsService.extendCumulativeTxCount('1');
    expect(written()).toEqual([[2, 115]]);
  });

  it('never goes below the last API total', async () => {
    stub([[0, 100], [1, 120]], [[1, 10], [2, 5]]);
    await tpsService.extendCumulativeTxCount('1');
    expect(written()).toEqual([[2, 120]]);
  });

  it('works from a single API row', async () => {
    stub([[1, 110]], [[1, 10], [2, 5]]);
    await tpsService.extendCumulativeTxCount('1');
    expect(written()).toEqual([[2, 115]]);
  });

  it('writes nothing for a chain the API has no total for', async () => {
    stub([], [[1, 10]]);
    expect(await tpsService.extendCumulativeTxCount('1')).toMatchObject({ success: true, recordsProcessed: 0 });
    expect(CumulativeTxCount.bulkWrite).not.toHaveBeenCalled();
  });

  it('leaves a total the API stores meanwhile', async () => {
    stub([[0, 100], [1, 110]], [[1, 10], [2, 5]]);
    CumulativeTxCount.bulkWrite.mockRejectedValueOnce(Object.assign(new Error('duplicate key'), { writeErrors: [{ code: 11000 }] }));
    expect(await tpsService.extendCumulativeTxCount('1')).toMatchObject({ success: true });
  });

  it('reports a database failure instead of throwing', async () => {
    stub([[0, 100], [1, 110]], [[1, 10], [2, 5]]);
    CumulativeTxCount.bulkWrite.mockRejectedValueOnce(new Error('db down'));
    expect(await tpsService.extendCumulativeTxCount('1')).toMatchObject({ success: false, error: 'db down' });
  });
});
