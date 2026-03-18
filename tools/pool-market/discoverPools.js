var {AbiCoder, Interface, ZeroAddress, formatUnits, id, keccak256, toQuantity} = require('ethers');
var {mkdir, readFile, rename, writeFile} = require('node:fs/promises');
var {dirname} = require('node:path');
var {createHash} = require('node:crypto');
var {setTimeout: delay} = require('node:timers/promises');

var types = {
    v3: id('PoolCreated(address,address,uint24,int24,address)'),
    slipstream: id('PoolCreated(address,address,int24,address)'),
    algebra: id('Pool(address,address,address)'),
    v4: id('Initialize(bytes32,address,address,uint24,int24,address,uint160,int24)')
};
var coder = AbiCoder.defaultAbiCoder();
var erc = new Interface(['function decimals() view returns (uint8)', 'function balanceOf(address) view returns (uint256)']);
var poolAbi = new Interface(['function factory() view returns (address)', 'function token0() view returns (address)', 'function token1() view returns (address)']);
var v4 = new Interface([
    'function getSlot0(bytes32) view returns (uint160,int24,uint24,uint24)',
    'function getLiquidity(bytes32) view returns (uint128)',
    'function getTickBitmap(bytes32,int16) view returns (uint256)',
    'function getTickLiquidity(bytes32,int24) view returns (uint128,int128)'
]);
var addressPattern = /^0x[0-9a-f]{40}$/i;
var hashPattern = /^0x[0-9a-f]{64}$/i;
var address = value => {
    if (typeof value !== 'string' || !addressPattern.test(value)) throw Error('Invalid address');
    return value.toLowerCase();
};
var topic = value => '0x' + value.slice(2).padStart(64, '0');
var topicAddress = value => {
    if (!hashPattern.test(value) || !/^0x0{24}/.test(value)) throw Error('Invalid address topic');
    return address('0x' + value.slice(-40));
};
var addressPair = (a, b) => [address(a), address(b)].sort().join(':');

function parsePool(log, source, stablecoins, tokens) {
    if (address(log.address) !== source.address || log.removed) throw Error('Unexpected log source');
    var [signature] = log.topics;
    var isV4 = source.kind === 'v4';
    var token0 = topicAddress(log.topics[isV4 ? 2 : 1]);
    var token1 = topicAddress(log.topics[isV4 ? 3 : 2]);
    if (token0 === token1 || !(stablecoins.has(token0) && tokens.has(token1) || stablecoins.has(token1) && tokens.has(token0))) return null;
    if (isV4) {
        if (signature !== types.v4) throw Error('Unexpected initialization event');
        var [fee, spacing, hooks] = coder.decode(['uint24', 'int24', 'address', 'uint160', 'int24'], log.data);
        var poolId = log.topics[1];
        var encoded = coder.encode(['address', 'address', 'uint24', 'int24', 'address'], [token0, token1, fee, spacing, hooks]);
        if (keccak256(encoded) !== poolId) throw Error('Invalid v4 pool ID');
        return {id: source.address + ':' + poolId, type: 'uniswap-v4', poolManager: source.address, stateView: source.stateView, venue: source.name, poolId, token0, token1, fee: Number(fee), spacing: Number(spacing), hooks: address(hooks)};
    }
    if (token0 === ZeroAddress || token1 === ZeroAddress) return null;
    var pool, fee, spacing, type;
    switch (signature) {
        case types.v3:
            [spacing, pool] = coder.decode(['int24', 'address'], log.data);
            fee = Number(BigInt(log.topics[3]));
            type = 'v3-like';
            break;
        case types.slipstream:
            [pool] = coder.decode(['address'], log.data);
            spacing = BigInt.asIntN(24, BigInt(log.topics[3]));
            type = 'slipstream';
            break;
        case types.algebra:
            [pool] = coder.decode(['address'], log.data);
            type = 'algebra';
            break;
        default:
            throw Error('Unexpected factory event');
    }
    return {id: address(pool), pool: address(pool), token0, token1, venue: source.name, factory: source.address, type, fee: fee ?? null, spacing: spacing == null ? null : Number(spacing)};
}

async function writeJson(file, value) {
    await mkdir(dirname(file), {recursive: true});
    await writeFile(file + '.tmp', JSON.stringify(value, null, 2) + '\n', {encoding: 'utf8'});
    for (var attempt = 0; ; attempt++) {
        try {
            await rename(file + '.tmp', file);
            return;
        } catch (error) {
            if (process.platform !== 'win32' || !['EPERM', 'EACCES', 'EBUSY'].includes(error.code) || attempt >= 6) throw error;
            var wait = 100 * 2 ** attempt;
            console.warn('Pool market: temporary JSON replacement failure (' + error.code + '); retry ' + (attempt + 1) + '/6 in ' + wait + ' ms.');
            await delay(wait);
        }
    }
}

async function readJson(file) {
    try {
        return JSON.parse(await readFile(file, 'utf8'));
    } catch (error) {
        if (error.code === 'ENOENT') return null;
        throw error;
    }
}

async function deploymentBlock(rpc, target, anchor, minimum) {
    async function deployed(block) {
        var code = await rpc.one('eth_getCode', [target, toQuantity(block)]);
        if (typeof code !== 'string' || !/^0x(?:[0-9a-f]{2})*$/i.test(code)) throw Error('Invalid source bytecode');
        return code !== '0x';
    }
    if (!await deployed(anchor)) return null;
    var lo = 0, hi = anchor;
    if (minimum != null && (!Number.isSafeInteger(minimum) || minimum < 0 || minimum > anchor)) throw Error('Invalid source deployment block');
    if (minimum != null && minimum > 0 && !await deployed(minimum - 1)) lo = minimum;
    if (await deployed(lo)) return lo;
    while (hi - lo > 1) {
        var middle = lo + Math.floor((hi - lo) / 2);
        if (await deployed(middle)) hi = middle;
        else lo = middle;
    }
    return hi;
}

function sourceList(config) {
    return [
        ...config.factories.map(x => ({name: x.name, address: address(x.address), kind: 'factory', fromBlock: x.fromBlock ?? null})),
        ...config.poolManagers.map(x => ({name: x.name, address: address(x.address), stateView: address(x.stateView), kind: 'v4', fromBlock: x.fromBlock ?? null}))
    ];
}

async function scanLogs(rpc, source, currencies, from, to) {
    var topics = source.kind === 'v4' ? [types.v4, null, currencies, currencies] : [[types.v3, types.slipstream, types.algebra], currencies, currencies];
    try {
        return {lastBlock: to, logs: await rpc.one('eth_getLogs', [{address: source.address, topics, fromBlock: toQuantity(from), toBlock: toQuantity(to)}])};
    } catch (error) {
        if (error.name === 'AbortError' || error.httpStatus === 429 || from === to || !(error.rangeLimited || error.httpStatus === 413)) throw error;
        var middle = from + Math.floor((to - from) / 2);
        return scanLogs(rpc, source, currencies, from, middle);
    }
}

function v4Reserves(ticks, price, tick, reportedLiquidity) {
    var liquidity = 0n, active = 0n, amount0 = 0n, amount1 = 0n;
    for (var i = 0; i < ticks.length; i++) {
        var [lower, delta] = ticks[i];
        liquidity += delta;
        if (liquidity < 0n) throw Error('Invalid v4 liquidity');
        if (lower <= tick) active = liquidity;
        if (!liquidity || i === ticks.length - 1) continue;
        var a = sqrtAt(lower), b = sqrtAt(ticks[i + 1][0]);
        var low = price > a ? price : a, high = price < b ? price : b;
        if (low < b) amount0 += liquidity * (b - low) * Q96 / (low * b);
        if (high > a) amount1 += liquidity * (high - a) / Q96;
    }
    if (liquidity !== 0n || active !== reportedLiquidity) throw Error('V4 liquidity reconciliation failed');
    return [amount0, amount1];
}

async function v4Balances(reader, pool, maxWords = Infinity) {
    if (pool.spacing < 1 || (pool.fee & 0x800000) || pool.hooks !== ZeroAddress) return null;
    var [slot, liquidity] = await reader.batch(pool.stateView, v4, [['getSlot0', [pool.poolId]], ['getLiquidity', [pool.poolId]]]);
    if (slot[0] === 0n) return [0n, 0n];
    var spacing = pool.spacing, words = [];
    for (var word = Math.floor(Math.ceil(-887272 / spacing) / 256); word <= Math.floor(Math.floor(887272 / spacing) / 256); word++) words.push(word);
    if (words.length > maxWords) return null;
    var bitmap = await reader.batch(pool.stateView, v4, words.map(word => ['getTickBitmap', [pool.poolId, word]]));
    var ticks = [];
    for (var i = 0; i < bitmap.length; i++) {
        for (var bit = 0; bit < 256; bit++) {
            if ((bitmap[i][0] & (1n << BigInt(bit))) !== 0n) ticks.push((words[i] * 256 + bit) * spacing);
        }
    }
    var deltas = await reader.batch(pool.stateView, v4, ticks.map(tick => ['getTickLiquidity', [pool.poolId, tick]]));
    return v4Reserves(ticks.map((tick, i) => [tick, deltas[i][1]]), slot[0], Number(slot[1]), liquidity[0]);
}

async function evaluate(pool, reader, getQuote, decimals, limits) {
    var quotes = await Promise.all([getQuote(pool.token0), getQuote(pool.token1)]);
    if (quotes.some(value => value === null)) return {screeningStatus: 'unavailable', reason: 'missing-quote'};
    var amounts;
    if (pool.pool) {
        var [factory, token0, token1] = await reader.batch(pool.pool, poolAbi, [['factory', []], ['token0', []], ['token1', []]]);
        if (address(factory[0]) !== pool.factory || address(token0[0]) !== pool.token0 || address(token1[0]) !== pool.token1) {
            return {screeningStatus: 'unavailable', reason: 'unsupported-pool'};
        }
        amounts = await Promise.all([reader.call(pool.token0, erc, 'balanceOf', [pool.pool]), reader.call(pool.token1, erc, 'balanceOf', [pool.pool])]);
        amounts = amounts.map(result => result[0]);
    } else {
        amounts = await v4Balances(reader, pool);
        if (!amounts) return {screeningStatus: 'unavailable', reason: 'unsupported-pool'};
    }
    var precision = await Promise.all([decimals(pool.token0), decimals(pool.token1)]);
    var [token0ValueUsd, token1ValueUsd] = amounts.map((raw, i) => Number(formatUnits(raw, precision[i])) * quotes[i].usd);
    var tvlUsd = token0ValueUsd + token1ValueUsd;
    if (!Number.isFinite(tvlUsd) || tvlUsd < 0) throw Error('Invalid TVL');
    var reason = tvlUsd < limits.minTvlUsd ? 'low-tvl' : Math.max(token0ValueUsd, token1ValueUsd) / tvlUsd > limits.maxTokenShare ? 'imbalanced' : null;
    return {raw0: amounts[0].toString(), raw1: amounts[1].toString(), tvlUsd, token0ValueUsd, token1ValueUsd, screeningStatus: reason ? 'failed' : 'passed', reason: reason};
}

async function readSnapshotBlock(rpc, block = 'finalized') {
    var result = await rpc.one('eth_getBlockByNumber', [block, false]);
    var blockNumber = Number(result?.number), timestamp = Number(result?.timestamp);
    if (!hashPattern.test(result?.hash) || !Number.isSafeInteger(blockNumber) || blockNumber < 0 ||
        !Number.isSafeInteger(timestamp) || timestamp <= 0) throw Error('Snapshot block unavailable');
    return {blockNumber, blockHash: result.hash, timestamp};
}

function snapshotInCycle(snapshot, chainId, now) {
    var cycle = 3 * 3600000;
    return snapshot?.chainId === chainId && snapshot.source === 'chain' && snapshot.status === 'complete' &&
        Math.floor(Date.parse(snapshot.publishedAt) / cycle) === Math.floor(now / cycle);
}

async function discoverPools(rpc, config, checkpointFile, createReader, prepareQuotes, options = {}, report = () => {}) {
    async function saveCheckpoint(state) {
        await writeJson(checkpointFile, state);
        await options.onCheckpoint?.(state);
    }
    var chainId = Number(await rpc.one('eth_chainId', []));
    if (chainId !== config.chainId) throw Error('Unexpected chain');
    var sources = sourceList(config);
    if (new Set(sources.map(x => x.address)).size !== sources.length) throw Error('Duplicate market source');
    var stablecoins = new Set(config.stablecoins.map(x => address(x.address)));
    var tokens = new Set(config.tokens.map(x => address(x.address)));
    var currencies = [...new Set([...stablecoins, ...tokens])].sort().map(topic);
    var limits = {minTvlUsd: config.options.minTVL, maxTokenShare: config.options.maxRatio};
    if (!(limits.minTvlUsd > 0) || !(limits.maxTokenShare >= 0.5 && limits.maxTokenShare < 1)) throw Error('Invalid screening thresholds');
    var configIdentity = createHash('sha256').update(JSON.stringify(config)).digest('hex');
    var state = await readJson(checkpointFile);
    if (!state || state.configIdentity !== configIdentity || state.version !== 1) {
        state = {version: 1, configIdentity, sources: {}, registry: {}, snapshot: null};
    }
    if (state.snapshot) {
        var priorBlock = await rpc.one('eth_getBlockByNumber', [toQuantity(state.snapshot.blockNumber), false]);
        if (!hashPattern.test(priorBlock?.hash)) throw Error('Checkpoint block unavailable');
        if (priorBlock.hash !== state.snapshot.blockHash) {
            state = {version: 1, configIdentity, sources: {}, registry: {}, snapshot: null};
        }
    }
    var anchor = options.anchor;
    if (anchor && state.snapshot && state.snapshot.blockNumber > anchor.blockNumber) throw Error('Market checkpoint is newer than cycle block');
    if (!state.snapshot || state.snapshot.complete || anchor && anchor.blockHash !== state.snapshot.blockHash) {
        state.snapshot = {...(anchor || await readSnapshotBlock(rpc)), complete: false, valuations: {}};
        await saveCheckpoint(state);
    }
    var snapshot = state.snapshot, end = snapshot.blockNumber;
    report('Indexing ' + sources.length + ' source(s) to block ' + end + ' with ' + Object.keys(state.registry).length + ' pool(s) in the checkpoint.');
    var reader = createReader(end);
    var decimalsCache = new Map([[ZeroAddress, Promise.resolve(18)]]);
    var decimals = token => {
        if (!decimalsCache.has(token)) decimalsCache.set(token, reader.call(token, erc, 'decimals', []).then(result => Number(result[0])));
        return decimalsCache.get(token);
    };
    var remaining = options.maxWindows ?? 800, maxBlockStep = options.blockStep ?? 75000;
    for (var source of sources) {
        report('Checking source ' + source.name + '.');
        if (!state.sources[source.address]) {
            var start = await deploymentBlock(rpc, source.address, end, source.fromBlock);
            var unavailable = start === null || source.stateView && await rpc.one('eth_getCode', [source.stateView, toQuantity(end)]) === '0x';
            state.sources[source.address] = unavailable ? {status: 'unavailable'} : {status: 'indexed', nextBlock: start};
            await saveCheckpoint(state);
        }
        var cursor = state.sources[source.address];
        if (cursor.status === 'unavailable') {
            report('Source unavailable at snapshot block: ' + source.name + '.');
            continue;
        }
        var blockStep = Number.isSafeInteger(cursor.blockStep) && cursor.blockStep > 0 ? Math.min(cursor.blockStep, maxBlockStep) : maxBlockStep;
        var start = cursor.nextBlock, windows = 0, matches = 0;
        while (cursor.nextBlock <= end && remaining > 0) {
            remaining--;
            var last = Math.min(end, cursor.nextBlock + blockStep - 1);
            var {logs, lastBlock} = await scanLogs(rpc, source, currencies, cursor.nextBlock, last);
            windows++;
            matches += logs.length;
            if (lastBlock < last) {
                blockStep = lastBlock - cursor.nextBlock + 1;
                cursor.blockStep = blockStep;
                report(source.name + ': RPC window reduced to ' + blockStep + ' block(s).');
            }
            for (var log of logs) {
                var height = Number(log.blockNumber);
                if (!Number.isSafeInteger(height) || height < cursor.nextBlock || height > lastBlock) throw Error('Pool log outside requested range');
                var pool = parsePool(log, source, stablecoins, tokens);
                if (pool) state.registry[pool.id] = pool;
            }
            cursor.nextBlock = lastBlock + 1;
            await saveCheckpoint(state);
            if (windows % 25 === 0) report(source.name + ': ' + windows + ' windows, checkpoint at block ' + lastBlock + '.');
        }
        report(source.name + ': ' + windows + ' windows from block ' + start + ', ' + matches + ' matching logs, next block ' + cursor.nextBlock + '.');
        if (cursor.nextBlock <= end) {
            report(source.name + ': scan incomplete; ' + (end - cursor.nextBlock + 1) + ' block(s) remain for this source.');
            return null;
        }
    }
    if (options.indexOnly) {
        var verified = await readSnapshotBlock(rpc, toQuantity(end));
        if (verified.blockHash !== snapshot.blockHash) throw Error('Snapshot block changed');
        return {indexed: true};
    }
    report('Preparing prices and valuing ' + Object.keys(state.registry).length + ' indexed pool(s).');
    var prices = await prepareQuotes(reader, snapshot.timestamp);
    for (var discovered of Object.values(state.registry)) {
        if (Object.hasOwn(snapshot.valuations, discovered.id)) continue;
        snapshot.valuations[discovered.id] = await evaluate(discovered, reader, prices, decimals, limits).catch(error => {
            if (!error.reverted) throw error;
            return {screeningStatus: 'unavailable', reason: 'unsupported-pool'};
        });
        await saveCheckpoint(state);
    }
    var final = await rpc.one('eth_getBlockByNumber', [toQuantity(end), false]);
    if (!final || final.hash !== snapshot.blockHash) throw Error('Snapshot block changed');
    return {snapshot, state, sources, reader, prices, decimals, limits, evaluate};
}

module.exports = {address, addressPair, discoverPools, parsePool, readJson, readSnapshotBlock, snapshotInCycle, writeJson, v4Balances, v4Reserves};

var Q96 = 1n << 96n;
var factors = ['fffcb933bd6fad37aa2d162d1a594001', 'fff97272373d413259a46990580e213a', 'fff2e50f5f656932ef12357cf3c7fdcc', 'ffe5caca7e10e4e61c3624eaa0941cd0', 'ffcb9843d60f6159c9db58835c926644', 'ff973b41fa98c081472e6896dfb254c0', 'ff2ea16466c96a3843ec78b326b52861', 'fe5dee046a99a2a811c461f1969c3053', 'fcbe86c7900a88aedcffc83b479aa3a4', 'f987a7253ac413176f2b074cf7815e54', 'f3392b0822b70005940c7a398e4b70f3', 'e7159475a2c29b7443b29c7fa6e889d9', 'd097f3bdfd2022b8845ad8f792aa5825', 'a9f746462d870fdf8a65dc1f90e061e5', '70d869a156d2a1b890bb3df62baf32f7', '31be135f97d08fd981231505542fcfa6', '9aa508b5b7a84e1c677de54f3e99bc9', '5d6af8dedb81196699c329225ee604', '2216e584f5fa1ea926041bedfe98', '48a170391f7dc42444e8fa2'].map(x => BigInt('0x' + x));
function sqrtAt(t) { if (Math.abs(t) > 887272)
    throw Error('Tick out of bounds'); var r = 1n << 128n; for (var i = 0; i < 20; i++)
    if (Math.abs(t) & (1 << i))
        r = r * factors[i] >> 128n; if (t > 0)
    r = ((1n << 256n) - 1n) / r; return (r >> 32n) + (r & ((1n << 32n) - 1n) ? 1n : 0n); }
