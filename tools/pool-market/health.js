var {AbiCoder, Interface, ZeroAddress, formatUnits, id, toQuantity} = require('ethers');
var {join} = require('node:path');
var {address, readJson, readSnapshotBlock, snapshotInCycle, writeJson, v4Balances} = require('./discoverPools');

var hour = 3600, limits = {dustUsd: 1, nearRangeFraction: 0.1, reserveDropFraction: 0.3};
var erc = new Interface(['function decimals() view returns (uint8)', 'function balanceOf(address) view returns (uint256)']);
var poolAbi = new Interface([
    'function factory() view returns (address)', 'function token0() view returns (address)', 'function token1() view returns (address)',
    'function poolManager() view returns (address)', 'function poolId() view returns (bytes32)', 'function weth() view returns (address)',
    'function pools(bytes32) view returns (address)',
    'function poolKey() view returns ((address currency0,address currency1,uint24 fee,int24 tickSpacing,address hooks))'
]);
var codeAbi = new Interface(['function code() view returns (address)']);
var swapV3 = id('Swap(address,address,int256,int256,uint160,uint128,int24)');
var swapPancake = id('Swap(address,address,int256,int256,uint160,uint128,int24,uint128,uint128)');
var swapV4 = id('Swap(bytes32,address,int128,int128,uint160,uint128,int24,uint24)');
var mint = id('Mint(address,address,int24,int24,uint128,uint256,uint256)');
var burn = id('Burn(address,int24,int24,uint128,uint256,uint256)');
var collect = id('Collect(address,address,int24,int24,uint128,uint128)');
var coder = AbiCoder.defaultAbiCoder();
var hash = /^0x[\da-f]{64}$/i;
var abs = n => n < 0n ? -n : n;

async function getLogs(rpc, filter, from, to) {
    var found = [], step = 3000, attempts = 0;
    var emitter = address(filter.address);
    for (var next = from; next <= to;) {
        if (++attempts > 200) throw Error('Health log budget reached');
        var last = Math.min(next + step - 1, to);
        try {
            var logs = await rpc.one('eth_getLogs', [{...filter, fromBlock: toQuantity(next), toBlock: toQuantity(last)}]);
            for (var log of logs) {
                var number = Number(log.blockNumber);
                var topicsMatch = filter.topics.every((topic, i) => Array.isArray(topic) ? topic.includes(log.topics[i]) : topic === log.topics[i]);
                if (!Number.isSafeInteger(number) || number < next || number > last || log.removed ||
                    address(log.address) !== emitter || !topicsMatch) throw Error('Unverified health log');
                found.push(log);
            }
            next = last + 1;
        } catch (error) {
            if (step === 1 || !(error.rangeLimited || error.httpStatus === 413)) throw error;
            step = Math.max(1, Math.floor(step / 2));
        }
    }
    var unique = new Map();
    for (var log of found) {
        if (!hash.test(log.transactionHash) || !Number.isSafeInteger(Number(log.logIndex))) throw Error('Invalid health log identity');
        unique.set(log.transactionHash + ':' + Number(log.logIndex), log);
    }
    return [...unique.values()];
}

function toPrices(sum, unitUsd) {
    if (!sum || unitUsd.some(value => value === null)) return null;
    var value = sum.reduce((total, raw, i) => total + Number(raw) * unitUsd[i], 0);
    return Number.isFinite(value) && value >= 0 ? value : null;
}

function priceRange(position, precision) {
    var [left, right, price] = [position.leftBound, position.rightBound, position.currentPrice].map(value => Number(formatUnits(value, precision)));
    if (!(left > 0 && right > 0 && price > 0 && left !== right) || ![left, right, price].every(Number.isFinite)) return null;
    var low = Math.min(left, right), high = Math.max(left, right);
    var fraction = (price - low) / (high - low);
    var [a, b, current] = [position.leftBound, position.rightBound, position.currentPrice];
    var outside = a < b ? current < a || current >= b : current > a || current <= b;
    var state = outside ? 'outside' : Math.min(fraction, 1 - fraction) <= limits.nearRangeFraction ? 'near' : 'inside';
    return {low, high, price, state};
}

async function describePool(reader, pool, tokens, marketConfig, wrapperFactory) {
    var [[factory], [token0], [token1]] = await reader.batch(pool, poolAbi, [['factory', []], ['token0', []], ['token1', []]]);
    if (address(token0) !== tokens[0] || address(token1) !== tokens[1]) throw Error('Unexpected pool assets');
    if (address(factory) === wrapperFactory && marketConfig) {
        var [[poolManager], [poolId], [key], [weth]] = await reader.batch(pool, poolAbi, [['poolManager', []], ['poolId', []], ['poolKey', []], ['weth', []]]);
        poolManager = address(poolManager);
        var source = marketConfig.poolManagers.find(entry => address(entry.address) === poolManager);
        var canonical = currency => address(currency) === ZeroAddress ? address(weth) : address(currency);
        if (!source || canonical(key.currency0) !== tokens[0] || canonical(key.currency1) !== tokens[1] || address(key.hooks) !== ZeroAddress) return {};
        var [registered] = await reader.call(factory, poolAbi, 'pools', [poolId]);
        if (address(registered) !== pool) return {};
        var reserve = await v4Balances(reader, {fee: Number(key.fee), spacing: Number(key.tickSpacing), hooks: address(key.hooks), poolId, stateView: source.stateView}, 1024).catch(() => null);
        return {reserve, swap: {address: poolManager, topics: [swapV4, poolId]}, positionEvents: true};
    }
    var entry = marketConfig?.factories.find(entry => address(entry.address) === address(factory));
    if (!entry) return {};
    var reserve = await Promise.all(tokens.map(async token => (await reader.call(token, erc, 'balanceOf', [pool]))[0])).catch(() => null);
    var regularV3 = ['Uniswap V3', 'SushiSwap V3'].includes(entry.name) || entry.name.includes('Slipstream');
    var topic = regularV3 ? swapV3 : entry.name === 'PancakeSwap V3' ? swapPancake : null;
    return {reserve, swap: topic ? {address: pool, topics: [topic]} : null, positionEvents: !!topic};
}

async function swapVolume(rpc, filter, from, to, unitUsd) {
    var logs = await getLogs(rpc, filter, from, to);
    var totals = [0n, 0n];
    for (var log of logs) {
        var native = log.topics[0] === swapV4, pancake = log.topics[0] === swapPancake;
        if (address(log.address) !== filter.address || (!native && !pancake && log.topics[0] !== swapV3) ||
            (native && log.topics[1] !== filter.topics[1])) throw Error('Unexpected swap log');
        if (log.data.length !== 2 + (native ? 6 : pancake ? 7 : 5) * 64) throw Error('Unexpected swap data');
        var amounts = coder.decode(native ? ['int128', 'int128'] : ['int256', 'int256'], log.data);
        totals[0] += abs(amounts[0]);
        totals[1] += abs(amounts[1]);
    }
    var side = unitUsd[0] === null ? 1 : 0;
    var volumeUsd = unitUsd[side] === null ? null : Number(totals[side]) * unitUsd[side];
    return {swaps: logs.length, volumeUsd: Number.isFinite(volumeUsd) ? volumeUsd : null};
}

async function managerEvents(rpc, managerAddress, managerAbi, from, to) {
    var entry = managerAbi.getFunction('status').outputs[0].format('full');
    var events = new Interface(['event PoolsSynced(' + entry + ')']);
    var event = events.getEvent('PoolsSynced');
    var logs = await getLogs(rpc, {address: managerAddress, topics: [event.topicHash]}, from, to);
    var paid = new Map();
    for (var log of logs) {
        if (address(log.address) !== address(managerAddress)) throw Error('Unexpected Manager event');
        for (var row of events.decodeEventLog(event, log.data, log.topics)[0]) {
            var pool = address(row.poolAddress), key = [pool, address(row.token0Address), address(row.token1Address)].join(':');
            var byTransaction = paid.get(key) || new Map();
            var sum = byTransaction.get(log.transactionHash) || [0n, 0n];
            byTransaction.set(log.transactionHash, [sum[0] + row.surplus0, sum[1] + row.surplus1]);
            paid.set(key, byTransaction);
        }
    }
    return paid;
}

function paidFees(events, mutations, managerAddress) {
    var total = [0n, 0n];
    for (var [transaction, reported] of events) {
        if (reported.every(value => value === 0n)) continue;
        if (!mutations) return null;
        var changes = mutations.filter(log => log.transactionHash === transaction);
        var collected = [0n, 0n];
        for (var log of changes) {
            if (log.topics[0] === burn && coder.decode(['uint128'], log.data)[0] > 0n) return null;
            if (log.topics[0] !== collect) continue;
            var [recipient, amount0, amount1] = coder.decode(['address', 'uint128', 'uint128'], log.data);
            if (address(recipient) === managerAddress) {
                collected[0] += amount0;
                collected[1] += amount1;
            }
        }
        if (collected.some((value, i) => value !== reported[i])) return null;
        total = total.map((value, i) => value + collected[i]);
    }
    return total;
}

async function observePool(position, context) {
    var {logsRpc, reader, prices, marketConfig, wrapperFactory, previous, sample, events, owner, managerAddress, managerBalances, precision, decimals} = context;
    var pool = address(position.poolAddress), tokens = [address(position.token0Address), address(position.token1Address)];
    var key = [pool, ...tokens].join(':');
    var [units, venue] = await Promise.all([
        Promise.all(tokens.map(token => decimals(token).catch(() => null))),
        describePool(reader, pool, tokens, marketConfig, wrapperFactory).catch(() => ({}))
    ]);
    var unitUsd = await Promise.all(tokens.map(async (token, i) => {
        var price = await prices(token).catch(() => null);
        return price && units[i] !== null ? price.usd / 10 ** units[i] : null;
    }));
    var pending = [position.feeAmount0, position.feeAmount1].map(String);
    var balances = [position.poolAmount0, position.poolAmount1].map(String), reserves = venue.reserve?.map(String) ?? null;
    var result = {
        key, pool, tokens, managerIndex: Number(position.index), range: priceRange(position, precision),
        rebalanceNeeded: position.rebalanceNeeded, balances, reserves, unitUsd, units,
        managerBalanceUsd: managerBalances.get(key) ?? toPrices(balances, unitUsd), tvlUsd: toPrices(reserves, unitUsd),
        pending, pendingUsd: toPrices(pending, unitUsd), interval: null
    };
    var prior = previous?.pools.find(row => row.key === key);
    if (!prior) return result;
    var from = previous.blockNumber + 1, to = sample.blockNumber;
    var [swaps, mutations] = await Promise.all([
        venue.swap ? swapVolume(logsRpc, venue.swap, from, to, unitUsd).catch(() => null) : null,
        venue.positionEvents && owner && previous.owner === owner ?
            getLogs(logsRpc, {address: pool, topics: [[mint, burn, collect], '0x' + owner.slice(2).padStart(64, '0')]}, from, to).catch(() => null) : null
    ]);
    var delta = pending.map((value, i) => BigInt(value) - BigInt(prior.pending[i]));
    var unchanged = events && !events.has(key) && mutations?.length === 0 && delta.every(value => value >= 0n);
    result.interval = {
        fromBlock: previous.blockNumber,
        swaps: swaps?.swaps ?? null, volumeUsd: swaps?.volumeUsd ?? null,
        paidUsd: events ? toPrices(paidFees(events.get(key) || [], mutations, managerAddress), unitUsd) : null,
        accruedUsd: unchanged ? toPrices(delta, unitUsd) : null
    };
    return result;
}

function change(current, previous) {
    return current === null || previous === null || !(previous > 0) ? null : current / previous - 1;
}

function windowMetrics(samples, row, hours) {
    var current = samples.at(-1);
    var target = current.timestamp - hours * hour;
    var index = -1, distance = 90 * 60 + 1;
    for (var i = 0; i < samples.length - 1; i++) {
        var gap = Math.abs(target - samples[i].timestamp);
        if (gap < distance) { index = i; distance = gap; }
    }
    var start = samples[index], baseline = start?.pools.find(item => item.key === row.key);
    if (!baseline) return null;
    var total = {swaps: 0, volumeUsd: 0, paidUsd: 0, accruedUsd: 0};
    for (var i = index + 1; i < samples.length; i++) {
        var interval = samples[i].pools.find(item => item.key === row.key)?.interval;
        for (var field of Object.keys(total)) {
            total[field] = interval?.fromBlock !== samples[i - 1].blockNumber || !Number.isFinite(interval[field]) || total[field] === null ? null : total[field] + interval[field];
        }
    }
    return {
        ...total, hours: (current.timestamp - start.timestamp) / hour,
        tvlChange: change(row.tvlUsd, baseline.tvlUsd),
        reservesChange: change(toPrices(row.reserves, row.unitUsd), toPrices(baseline.reserves, row.unitUsd))
    };
}

function healthStatus(row, windows) {
    var dust = row.balances.every(value => BigInt(value) === 0n) || row.managerBalanceUsd !== null && row.managerBalanceUsd < limits.dustUsd;
    var drop = [windows.h3, windows.h24].some(window => Number.isFinite(window?.reservesChange) && window.reservesChange <= -limits.reserveDropFraction);
    var critical = [dust && 'dust', row.range?.state === 'outside' && 'outside-range'].filter(Boolean);
    var noFees = windows.h24?.paidUsd === 0 && windows.h24.accruedUsd === 0;
    var warnings = [row.range?.state === 'near' && 'near-range', row.rebalanceNeeded && 'rebalance', drop && 'reserves-drop',
        windows.h24?.swaps === 0 && 'no-swaps', noFees && 'no-fees'].filter(Boolean);
    if (critical.length) return {status: 'critical', reasons: [...critical, ...warnings]};
    if (warnings.length) return {status: 'watch', reasons: warnings};
    if (row.managerBalanceUsd === null || row.range === null || !Number.isFinite(windows.h24?.reservesChange) ||
        !Number.isFinite(windows.h24?.swaps) ||
        !(Number.isFinite(windows.h24?.accruedUsd) || windows.h24?.paidUsd > 0)) return {status: 'insufficient', reasons: ['missing-data']};
    return {status: 'healthy', reasons: []};
}

async function runHealth({rpc, createHistoricalRpc = () => ({rpc}), directory, chainId, network, managerAbi, reference, wrapperFactory, marketConfig, createReader, prepareQuotes, force, anchor, now = Date.now()}) {
    var report = message => console.log('Pool health [' + chainId + ']: ' + message);
    var unavailable = (label, fallback) => () => {
        report(label + ' unavailable; continuing with partial metrics.');
        return fallback;
    };
    var output = join(directory, 'health.json'), historyFile = join(directory, 'health-history.json');
    var latest = await readJson(output);
    if (!force && snapshotInCycle(latest, chainId, now) && (!anchor || latest.blockHash === anchor.blockHash)) return 'skipped';
    var history = await readJson(historyFile);
    var samples = history?.chainId === chainId && history.schemaVersion === 1 && Array.isArray(history.samples) ? history.samples : [];
    var sample = {...(anchor || await readSnapshotBlock(rpc)), pools: []};
    report('Snapshot block ' + sample.blockNumber + '; ' + samples.length + ' previous sample(s).');
    if (latest?.source === 'chain' && latest.chainId === chainId && latest.blockNumber > sample.blockNumber) throw Error('Older finalized health block');
    var previous = samples.at(-1);
    if (previous) {
        if (previous.blockNumber > sample.blockNumber) throw Error('Older finalized health block');
        var verified = await rpc.one('eth_getBlockByNumber', [toQuantity(previous.blockNumber), false]);
        if (!verified) throw Error('Previous health block unavailable');
        if (verified.hash !== previous.blockHash) { samples = []; previous = null; }
        if (previous && previous.timestamp > sample.timestamp) throw Error('Finalized health time moved backwards');
    }
    if (previous?.blockNumber !== sample.blockNumber) {
        var reader = createReader(rpc, sample.blockNumber);
        var [positions, precision, owner, prices, quoted] = await Promise.all([
            reader.call(network.managerAddress, managerAbi, 'status', [reference, false]).then(result => result[0]),
            reader.call(reference, erc, 'decimals', []).then(result => Number(result[0])),
            reader.call(network.managerAddress, codeAbi, 'code', []).then(result => address(result[0])).catch(unavailable('Manager code address', null)),
            marketConfig ? prepareQuotes(reader, sample.timestamp).catch(unavailable('Price feeds', async () => null)) : async () => null,
            marketConfig ? reader.call(network.managerAddress, managerAbi, 'status', [reference, true]).then(result => result[0]).catch(unavailable('Converted Manager positions', [])) : []
        ]);
        sample.owner = owner;
        var referencePrice = await prices(reference).catch(unavailable('Reference-token quote', null));
        var managerBalances = new Map();
        if (referencePrice) for (var position of quoted) {
            var key = [position.poolAddress, position.token0Address, position.token1Address].map(address).join(':');
            var value = Number(formatUnits(position.poolAmount0 + position.poolAmount1, precision)) * referencePrice.usd;
            if (Number.isFinite(value) && value >= 0) managerBalances.set(key, value);
        }
        var cachedDecimals = new Map([[ZeroAddress, Promise.resolve(18)]]);
        var decimals = token => {
            if (!cachedDecimals.has(token)) cachedDecimals.set(token, reader.call(token, erc, 'decimals', []).then(result => Number(result[0])));
            return cachedDecimals.get(token);
        };
        var historical = previous ? createHistoricalRpc() : {rpc};
        var events = previous ? await managerEvents(historical.rpc, network.managerAddress, managerAbi, previous.blockNumber + 1, sample.blockNumber).catch(unavailable('Manager fee events', null)) : null;
        var context = {logsRpc: historical.rpc, reader, prices, marketConfig, wrapperFactory, previous, sample, events, owner,
            managerAddress: address(network.managerAddress), managerBalances, precision, decimals};
        var active = positions.filter(position => address(position.poolAddress) !== ZeroAddress);
        report('Reading observations for ' + active.length + ' active Manager pool(s).');
        for (var i = 0; i < active.length; i += 4) {
            sample.pools.push(...await Promise.all(active.slice(i, i + 4).map(position => observePool(position, context))));
        }
        if (historical.signal?.aborted) report('Historical event time budget reached; unverified metrics are unavailable for this sample.');
        samples.push(sample);
    } else {
        sample = previous;
        report('Reusing observations for the same finalized block.');
    }
    samples = samples.filter(item => item.timestamp >= sample.timestamp - 9 * 24 * hour);
    var verified = await rpc.one('eth_getBlockByNumber', [toQuantity(sample.blockNumber), false]);
    if (verified?.hash !== sample.blockHash) throw Error('Health block changed');
    var symbols = new Map(Object.entries(network.tokenRegistry).map(([token, info]) => [address(token), info.symbol]));
    var pools = sample.pools.map(row => {
        var windows = {h3: windowMetrics(samples, row, 3), h24: windowMetrics(samples, row, 24), d7: windowMetrics(samples, row, 168)};
        var pair = row.tokens.map(token => symbols.get(token) || token.slice(0, 6) + '...' + token.slice(-4)).join(' / ');
        var balanceTokens = row.units ? row.balances.map((raw, i) => row.units[i] === null ? null : formatUnits(raw, row.units[i])) : null;
        return {pool: row.pool, pair, managerIndex: row.managerIndex, range: row.range, balanceTokens,
            managerBalanceUsd: row.managerBalanceUsd, tvlUsd: row.tvlUsd, pendingUsd: row.pendingUsd, windows, ...healthStatus(row, windows)};
    });
    await writeJson(historyFile, {schemaVersion: 1, chainId, samples});
    await writeJson(output, {
        schemaVersion: 1, chainId, source: 'chain', status: 'complete', asOf: new Date(sample.timestamp * 1000).toISOString(),
        publishedAt: new Date(now).toISOString(), blockNumber: sample.blockNumber, blockHash: sample.blockHash,
        referenceToken: symbols.get(reference) || reference, limits, pools
    });
    var totals = pools.reduce((counts, pool) => ({...counts, [pool.status]: (counts[pool.status] || 0) + 1}), {});
    report('Saved ' + pools.length + ' pool(s) and ' + samples.length + ' historical sample(s); statuses ' + JSON.stringify(totals) + '.');
    return 'published';
}

module.exports = {runHealth};
