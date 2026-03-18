var {Interface} = require('ethers');

var managerEvents = new Interface([
    'event FeesConverted(address indexed tokenAddress, uint256 inputAmount, uint256 outputAmount)',
    'event RewardClaimed(address indexed account, address indexed outputTokenAddress, uint256 claimedReward, uint256 sentAmount, uint256 sentInETH)',
    'event SeasonStarted(uint256 rewardPerEvent, uint256 nextRebalanceEvent)',
    'event SeasonAccountsSynced(uint256 indexed season, uint256 processed, uint256 requested)'
]);
var treasuryEvents = new Interface([
    'event PoolRangeSnapshot(address indexed market, bool indexed afterWork, int24 tick, uint64 outsideSince, uint32 waitSeconds, (int24 tickLower,int24 tickUpper,uint128 liquidity)[] positions)',
    'event PoolWorkPending(address indexed market, uint8 indexed action)',
    'event PoolTimerChanged(address indexed market, uint64 previousSince, uint64 outsideSince)',
    'event AllocationDeferred(address indexed market, bytes failure)',
    'event PoolSynced(address indexed market, uint8 indexed action, address token0, address token1, uint160 sqrtPriceX96, uint256 paid0, uint256 paid1, uint256 amount0, uint256 amount1)',
    'event MarketRegistered(uint256 indexed index, address indexed market)',
    'event TreasuryConfigurationChanged(uint64 indexed policyRevision, uint64 indexed assetListRevision, address poolEngine)',
    'event MarketStateChanged(address indexed market, uint8 state)',
    'event MarketStateChanged(address indexed market, uint8 previousState, uint8 state, uint8 reason, uint256 tvl, uint256 minimumTVLInStable)',
    'event PoolRotation(address indexed market, address indexed replacement, address indexed token, bool closed, uint8 outcome)',
    'event PoolSwap(address indexed market, address indexed tokenIn, address indexed tokenOut, uint256 amountIn, uint256 minimumOut, uint256 amountOut)',
    'event InventoryBalanceChanged(address indexed token, uint256 previousBalance, uint256 newBalance)',
    'event PoolWorkDeferred(address indexed market, uint8 indexed operation)',
    'event PoolWorkDeferred(address indexed market, uint8 indexed operation, uint8 guard, uint256 minimum, uint256 observed)',
    'event LiquidityAllocated(address indexed market, uint256 amount0, uint256 amount1)',
    'event MarketMeasured(address indexed market, address indexed referenceMarket, uint8 state, uint256 value0Stablecoin, uint256 value1Stablecoin)',
    'event MarketsScanned(uint256 cursor, uint256 nextCursor)',
    'event TokenDiscovered(uint256 indexed index, address indexed token)',
    'event TokenMarketMarkedForExit(uint256 indexed index, address indexed token, address indexed market)',
    'event MarketRefreshFailed(address indexed market)',
    'event PoolPlacementDeferred(address indexed market, bool rebalance)'
]);
var managerCode = new Interface(['function code() view returns (address)']);
var actions = [null, 'harvest', 'rebalance', 'exit', 'park', 'allocate', 'observe', 'narrow'];
var operations = ['refresh', 'deposit', 'rebalance'];
var states = ['unknown', 'eligible', 'suspended', 'exiting'];
var marketReasons = ['eligible', 'asset-removed', 'measurement-unavailable', 'below-minimum', 'rank-displaced', 'roster-full', 'factory-absent'];
var rotationOutcomes = ['close-deferred', 'no-candidate', 'registration-deferred', 'registered', 'funding-deferred', 'funded'];
var swapGuards = ['unknown', 'reference-unavailable', 'outside-price-band', 'partial-input', 'below-minimum-output'];

async function receiptEvents(receipt, manager, readCode) {
    var managerAddress = manager.toLowerCase();
    var entries = (Array.isArray(receipt.logs) ? receipt.logs : []).filter(entry =>
        /^0x[\da-f]{40}$/i.test(entry?.address) && Array.isArray(entry.topics) &&
        entry.topics.length && entry.topics.every(topic => /^0x[\da-f]{64}$/i.test(topic)) &&
        /^0x(?:[\da-f]{2})*$/i.test(entry.data));
    var codeAddress;
    var treasuryLogsUnavailable = false;
    if(entries.some(entry => entry.address.toLowerCase() !== managerAddress && treasuryEvents.getEvent(entry.topics[0]))) {
        try {
            var encoded = await readCode(managerCode.encodeFunctionData('code'));
            codeAddress = managerCode.decodeFunctionResult('code', encoded)[0].toLowerCase();
        } catch { treasuryLogsUnavailable = true; }
    }
    var logs = [], events = [];
    for(var entry of entries) {
        var address = entry.address.toLowerCase();
        var {topics, data} = entry;
        var isManager = address === managerAddress;
        if(!isManager && (address !== codeAddress || !treasuryEvents.getEvent(topics[0]))) continue;
        logs.push({address, topics, data});
        try {
            var decoded = (isManager ? managerEvents : treasuryEvents).parseLog(entry);
            if(!decoded) continue;
            var fields = Object.fromEntries(decoded.fragment.inputs.map((input, i) => {
                var value = decoded.args[i];
                if(input.name === 'positions') value = value.map(p => ({
                    lower: Number(p.tickLower), upper: Number(p.tickUpper), liquidity: String(p.liquidity)
                }));
                if(input.name === 'action') value = actions[Number(value)] ?? value;
                if(input.name === 'operation') value = operations[Number(value)] ?? value;
                if(input.name === 'state' || input.name === 'previousState') value = states[Number(value)] ?? value;
                if(input.name === 'reason') value = marketReasons[Number(value)] ?? value;
                if(input.name === 'outcome') value = rotationOutcomes[Number(value)] ?? value;
                if(input.name === 'guard') value = swapGuards[Number(value)] ?? value;
                return [input.name, typeof value === 'bigint' ? value.toString() : value];
            }));
            var logIndex = /^0x[\da-f]+$/i.test(entry.logIndex) ? Number(BigInt(entry.logIndex)) : null;
            events.push({name: decoded.name, address, logIndex, ...fields});
        } catch { /* The raw log remains available. */ }
    }
    return {logs, events, ...(treasuryLogsUnavailable ? {treasuryLogsUnavailable} : {})};
}

module.exports = {receiptEvents, treasuryEvents};
