/**
 * Unit tests for tpsService.getNetworkTps: which day each chain contributes.
 * Does not require ./setup, which mocks tpsService globally.
 */

jest.mock('../src/models/tps', () => ({ find: jest.fn() }));
jest.mock('../src/models/chain', () => ({ find: jest.fn() }));

const TPS = require('../src/models/tps');
const Chain = require('../src/models/chain');
const tpsService = require('../src/services/tpsService');

const DAY = 24 * 60 * 60;
const TODAY = Date.UTC(2026, 11, 26) / 1000;
const YESTERDAY = TODAY - DAY;

// Applies the real query's filter and sort, so its time window is tested too.
function stub(rows) {
  Chain.find.mockReturnValue({
    select: () => ({ lean: async () => [{ evmChainId: 1 }, { evmChainId: 2 }] })
  });
  TPS.find.mockImplementation(({ chainId, timestamp }) => {
    const found = rows
      .filter(r => chainId.$in.includes(r.chainId) && r.timestamp >= timestamp.$gte && r.timestamp <= timestamp.$lte)
      .sort((a, b) => b.timestamp - a.timestamp);
    return { sort: () => ({ select: () => ({ lean: async () => found }) }) };
  });
}

const at = (seconds) => jest.spyOn(Date, 'now').mockReturnValue((TODAY + seconds) * 1000);

const BOTH_DAYS = [
  { chainId: '1', timestamp: YESTERDAY, value: 5 },
  { chainId: '1', timestamp: TODAY, value: 1 },
  { chainId: '2', timestamp: YESTERDAY, value: 3 },
  { chainId: '2', timestamp: TODAY, value: 0.5 }
];

describe('tpsService.getNetworkTps', () => {
  afterEach(() => jest.restoreAllMocks());

  it.each([
    ['at midnight', 0],
    ['just after midnight', 14 * 60],
    ['just before noon', 12 * 3600 - 1]
  ])('uses the last finished day %s', async (_, seconds) => {
    at(seconds);
    stub(BOTH_DAYS);
    expect(await tpsService.getNetworkTps()).toMatchObject({ totalTps: 8, chainCount: 2, timestamp: YESTERDAY });
  });

  it('switches to today at noon', async () => {
    at(12 * 3600);
    stub(BOTH_DAYS);
    expect(await tpsService.getNetworkTps()).toMatchObject({ totalTps: 1.5, chainCount: 2, timestamp: TODAY });
  });

  it('keeps a chain that has no row for today in the afternoon', async () => {
    at(15 * 3600);
    stub(BOTH_DAYS.slice(0, 3));
    expect(await tpsService.getNetworkTps()).toMatchObject({ totalTps: 4, chainCount: 2, timestamp: TODAY });
  });

  it('uses today in the morning for a chain with no row for yesterday', async () => {
    at(3 * 3600);
    stub([BOTH_DAYS[0], BOTH_DAYS[3]]);
    expect(await tpsService.getNetworkTps()).toMatchObject({ totalTps: 5.5, chainCount: 2 });
  });

  it('ignores rows older than yesterday', async () => {
    at(60);
    stub([{ chainId: '1', timestamp: YESTERDAY - DAY, value: 9 }]);
    expect(await tpsService.getNetworkTps()).toMatchObject({ totalTps: 0, chainCount: 0 });
  });
});
