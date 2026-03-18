var {Interface, ZeroAddress, formatUnits, toQuantity} = require('ethers');
var {join, resolve} = require('node:path');
var {address, discoverPools, readJson, readSnapshotBlock, snapshotInCycle, writeJson} = require('./discoverPools');
var {runHealth} = require('./health');
var {createRpc, discoverNetworkRpcs} = require('./rpc');
var baseConfig = require('./base-pools-config.json');
var frontend = require('../../data/context.json');

var usdc = '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913';
var weth = '0x4200000000000000000000000000000000000006';
var eurc = '0x60a3e35cc302bfa44cb288bc5a4f316fdb1adb42';
var wrapperFactory = '0xfcc2b962c16d5d320d33a70200098b3cfb55b6cc';
var manager = new Interface(frontend.ManagerABI.filter(entry => entry.name === 'status'));
var wrapper = new Interface([
    'function factory() view returns (address)', 'function poolManager() view returns (address)',
    'function poolId() view returns (bytes32)', 'function pools(bytes32) view returns (address)'
]);
var oracle = new Interface([
    'function description() view returns (string)',
    'function decimals() view returns (uint8)',
    'function latestRoundData() view returns (uint80,int256,uint256,uint256,uint80)'
]);
var sequencerFeed = '0xBCF85224fc0756B9Fa45aA7892530B47e10b6433';
var feeds = {
    [weth]: {address: '0x71041dddad3595F9CEd3DcCFBe3D1F4b0a16Bb70', name: 'ETH / USD', maxAge: 2400},
    [usdc]: {address: '0x7e860098F58bBFC8648a4311b374B1D669a2bc6B', name: 'USDC / USD', maxAge: 90000},
    [eurc]: {address: '0xDAe398520e2B67cd3f27aeF9Cf14D93D927f8250', name: 'EURC / USD', maxAge: 90000}
};

function createReader(rpc, height) {
    var block = toQuantity(height);
    var params = (target, abi, name, args) => [{from: ZeroAddress, to: target, data: abi.encodeFunctionData(name, args)}, block];
    function decode(abi, name, value) {
        try {
            return abi.decodeFunctionResult(name, value);
        } catch (error) {
            throw Object.assign(error, {contractRead: name});
        }
    }
    return {
        call: async (target, abi, name, args) => {
            try {
                return decode(abi, name, await rpc.one('eth_call', params(target, abi, name, args)));
            } catch (error) {
                throw Object.assign(error, {contractRead: name});
            }
        },
        batch: async (target, abi, methods) => {
            var result = await rpc.batch('eth_call', methods.map(([name, args]) => params(target, abi, name, args)));
            return result.map((value, i) => decode(abi, methods[i][0], value));
        }
    };
}

function scanFailure(error) {
    var location = error.stack?.split('\n').slice(1).map(line => line.match(/[/\\](scan|health|discoverPools|rpc)\.js:(\d+):\d+\)?$/)).find(Boolean);
    var context = [];
    if (typeof error.contractRead === 'string' && /^[a-z][a-zA-Z0-9]*$/.test(error.contractRead)) context.push('contract call ' + error.contractRead);
    if (error.rpcMethod) context.push(error.rpcMethod);
    if (Number.isInteger(error.httpStatus)) context.push('HTTP ' + error.httpStatus);
    if (error.rangeLimited) context.push('RPC limit exceeded');
    if (error.reverted) {
        var bytes = error.revertData ? (error.revertData.length - 2) / 2 : 0;
        context.push('contract reverted (' + bytes + ' bytes of revert data)');
    }
    if (['TimeoutError', 'AbortError'].includes(error.name)) context.push(error.name);
    if (['BAD_DATA', 'BUFFER_OVERRUN', 'CALL_EXCEPTION', 'INVALID_ARGUMENT', 'ENOENT', 'EACCES', 'ENOSPC', 'EPERM', 'EBUSY'].includes(error.code)) context.push(error.code);
    if (['mkdir', 'open', 'write', 'rename'].includes(error.syscall)) context.push(error.syscall);
    if (location) context.push(location[1] + '.js:' + location[2]);
    return context.length ? ' (' + context.join(', ') + ')' : '';
}

async function prepareQuotes(reader, timestamp) {
    var [round] = await reader.batch(sequencerFeed, oracle, [['latestRoundData', []]]);
    var startedAt = Number(round[2]);
    if (round[1] !== 0n || startedAt <= 0 || timestamp - startedAt < 3600) throw Error('Base sequencer status prevents valuation');
    var cache = new Map();
    async function load(token) {
        var feed = feeds[token];
        if (!feed) return null;
        var [data, precision, description] = await reader.batch(feed.address, oracle, [['latestRoundData', []], ['decimals', []], ['description', []]]);
        var updatedAt = Number(data[3]);
        var usd = Number(formatUnits(data[1], Number(precision[0])));
        if (description[0].toUpperCase() !== feed.name || updatedAt <= 0 || updatedAt > timestamp || timestamp - updatedAt > feed.maxAge || !Number.isFinite(usd) || usd <= 0) return null;
        return {usd, updatedAt, feed: address(feed.address)};
    }
    return token => {
        var canonical = token === ZeroAddress ? weth : token;
        if (!cache.has(canonical)) cache.set(canonical, load(canonical));
        return cache.get(canonical);
    };
}

async function managerPools(reader, prices, network, baseMarket) {
    var reference = baseMarket ? usdc : address(network.referenceTokenAddress);
    var [positions] = await reader.call(network.managerAddress, manager, 'status', [reference, true]);
    if (baseMarket && !positions.length) throw Error('Manager returned an empty register');
    var quote = await prices(reference), result = [];
    for (var position of positions) {
        var pool = address(position.poolAddress);
        if (pool === ZeroAddress) continue;
        var token0 = address(position.token0Address), token1 = address(position.token1Address);
        var amount = position.poolAmount0 + position.poolAmount1;
        var entry = {id: pool, pool, token0, token1, type: baseMarket ? 'v3-like' : 'manager-only', venue: 'Manager registered pool', managerIndex: Number(position.index), managerBalanceRawUsdc: baseMarket ? amount.toString() : null, managerBalanceUsd: quote ? Number(formatUnits(amount, 6)) * quote.usd : null};
        if (!baseMarket) {
            entry.managerBalanceReference = {token: reference, raw: amount.toString()};
            result.push(entry);
            continue;
        }
        var [factory] = await reader.call(pool, wrapper, 'factory', []);
        entry.factory = address(factory);
        if (entry.factory === wrapperFactory) {
            var [nativeId, poolManager] = await reader.batch(pool, wrapper, [['poolId', []], ['poolManager', []]]);
            var [registered] = await reader.call(entry.factory, wrapper, 'pools', [nativeId[0]]);
            if (address(registered) !== pool) throw Error('Unexpected registered wrapper');
            entry.id = address(poolManager[0]) + ':' + nativeId[0].toLowerCase();
            entry.type = 'uniswap-v4';
        }
        result.push(entry);
    }
    return result;
}

function makeRows(state, managed, config) {
    var tokens = new Map([...config.stablecoins, ...config.tokens, ...Object.entries(frontend.networks[config.chainId].tokenRegistry).map(([address, meta]) => ({address, symbol: meta.symbol}))].map(token => [address(token.address), token.symbol]));
    var label = token => tokens.get(token) || token.slice(0, 6) + '…' + token.slice(-4);
    var byId = new Map(managed.map(pool => [pool.id, pool]));
    var rows = [];
    for (var pool of [...Object.values(state.registry), ...managed.filter(pool => !Object.hasOwn(state.registry, pool.id))]) {
        var managerPool = byId.get(pool.id);
        var value = state.snapshot.valuations[pool.id] || {screeningStatus: 'unavailable', reason: 'market-unavailable'};
        rows.push({
            id: pool.id, pair: label(pool.token0) + ' / ' + label(pool.token1), token0: pool.token0, token1: pool.token1,
            venue: pool.venue, type: pool.type, managerIndex: managerPool?.managerIndex ?? null,
            managerBalanceRawUsdc: managerPool?.managerBalanceRawUsdc ?? null, managerBalanceUsd: managerPool?.managerBalanceUsd ?? null,
            ...(managerPool?.managerBalanceReference ? {managerBalanceReference: managerPool.managerBalanceReference} : {}),
            tvlUsd: value.tvlUsd ?? null, token0ValueUsd: value.token0ValueUsd ?? null, token1ValueUsd: value.token1ValueUsd ?? null,
            raw0: value.raw0 ?? null, raw1: value.raw1 ?? null, screeningStatus: value.screeningStatus, reason: value.reason
        });
    }
    return rows.sort((a, b) => a.id.localeCompare(b.id));
}

async function run({rpc, outputRoot, chainId = baseConfig.chainId, force = false, now = Date.now(), options = {}}) {
    var network = frontend.networks[chainId], baseMarket = chainId === baseConfig.chainId;
    if (!network?.managerAddress || !network.referenceTokenAddress) throw Error('No Manager configuration for chain');
    var config = baseMarket ? baseConfig : {
        chainId, factories: [], poolManagers: [], stablecoins: [], tokens: [],
        unsupportedPoolManagers: [], options: baseConfig.options
    };
    var directory = join(outputRoot, 'data', 'pool-market', String(chainId));
    var latestFile = join(directory, 'latest.json'), checkpoint = join(directory, 'checkpoint.json');
    var latest = await readJson(latestFile);
    if (!force && snapshotInCycle(latest, chainId, now) && (!options.anchor || latest.blockHash === options.anchor.blockHash)) return 'skipped';
    var report = message => console.log('Pool market [' + chainId + ']: ' + message);
    var result = await discoverPools(rpc, config, checkpoint, block => createReader(rpc, block), baseMarket ? prepareQuotes : () => () => null, options, report);
    if (!result) return 'checkpoint';
    if (result.indexed) return 'indexed';
    var {snapshot, state, sources, reader, prices, decimals, limits, evaluate} = result;
    report('Reading Manager pools at block ' + snapshot.blockNumber + '.');
    var managed = await managerPools(reader, prices, network, baseMarket);
    report('Manager register returned ' + managed.length + ' pool(s).');
    for (var pool of managed) {
        if (!baseMarket || Object.hasOwn(snapshot.valuations, pool.id) || pool.type === 'uniswap-v4') continue;
        snapshot.valuations[pool.id] = await evaluate(pool, reader, prices, decimals, limits).catch(error => {
            if (!error.reverted) throw error;
            return {screeningStatus: 'unavailable', reason: 'unsupported-pool'};
        });
        await writeJson(checkpoint, state);
        await options.onCheckpoint?.(state);
    }
    var verified = await rpc.one('eth_getBlockByNumber', [toQuantity(snapshot.blockNumber), false]);
    if (verified?.hash !== snapshot.blockHash || latest?.source === 'chain' && latest.blockNumber > snapshot.blockNumber) throw Error('Invalid publication block');
    var rows = makeRows(state, managed, config);
    var priceSources = [];
    for (var token of new Set(baseMarket ? rows.flatMap(row => [row.token0, row.token1]).concat(usdc) : [])) {
        var price = await prices(token);
        if (price) priceSources.push({token, ...price});
    }
    var published = {
        schemaVersion: 1, chainId, chainName: network.name, source: 'chain', status: 'complete',
        asOf: new Date(snapshot.timestamp * 1000).toISOString(), publishedAt: new Date(now).toISOString(), blockNumber: snapshot.blockNumber, blockHash: snapshot.blockHash,
        quoteCurrency: 'USD', screening: limits, priceSources: priceSources,
        coverage: baseMarket ? 'market-and-manager' : 'manager-only',
        unavailableSources: [...config.unsupportedPoolManagers, ...sources.filter(source => state.sources[source.address].status === 'unavailable')].map(source => source.name),
        pools: rows
    };
    await writeJson(latestFile, published);
    snapshot.complete = true;
    await writeJson(checkpoint, state);
    report('Saved snapshot at block ' + snapshot.blockNumber + ' with ' + rows.length + ' pool(s) and ' + priceSources.length + ' price source(s).');
    return 'published';
}

async function cycleAnchor(rpc, directory, chainId, now, force) {
    if (!force) {
        var saved = await Promise.all(['health.json', 'latest.json'].map(file => readJson(join(directory, file))));
        var current = saved.filter(snapshot => snapshotInCycle(snapshot, chainId, now) && Number.isSafeInteger(snapshot.blockNumber) && snapshot.blockNumber >= 0)
            .sort((a, b) => b.blockNumber - a.blockNumber)[0];
        if (current) {
            var verified = await readSnapshotBlock(rpc, toQuantity(current.blockNumber));
            if (verified.blockHash === current.blockHash) return verified;
        }
    }
    return readSnapshotBlock(rpc);
}

async function scanNetworks(urls, outputRoot, force, mode, now = Date.now()) {
    console.log('Pool market: starting mode=' + mode + ', force=' + force + '.');
    var {chains, failed} = await discoverNetworkRpcs(urls);
    await Promise.all([...chains].map(async ([chainId, entry]) => {
        if (!entry) return;
        var network = frontend.networks[chainId], baseMarket = chainId === baseConfig.chainId;
        if (!network?.managerAddress || !network.referenceTokenAddress) {
            console.error('Pool market: no Manager configuration for chain ' + chainId + '.');
            failed = true;
            return;
        }
        var directory = join(outputRoot, 'data', 'pool-market', String(chainId));
        var anchor;
        if (mode === 'both') {
            try {
                anchor = await cycleAnchor(entry.rpc, directory, chainId, now, force);
                console.log('Pool market [' + chainId + ']: shared snapshot block ' + anchor.blockNumber + '.');
            } catch (error) {
                console.error('Pool market [' + chainId + ']: cycle block unavailable' + scanFailure(error) + '.');
                failed = true;
                return;
            }
        }
        for (var phase of mode === 'both' ? ['health', 'market'] : [mode]) {
            var budget = AbortSignal.timeout(7 * 60000);
            var rpc = createRpc(entry.url, budget);
            var started = Date.now();
            console.log('Pool ' + phase + ' [' + chainId + ']: starting phase.');
            try {
                var status = phase === 'health' ? await runHealth({
                    rpc, chainId, network, managerAbi: manager, force, wrapperFactory, createReader, prepareQuotes,
                    createHistoricalRpc: () => {
                        var signal = AbortSignal.any([budget, AbortSignal.timeout(60000)]);
                        return {rpc: createRpc(entry.url, signal), signal};
                    },
                    marketConfig: baseMarket ? baseConfig : null, reference: baseMarket ? usdc : address(network.referenceTokenAddress),
                    directory, anchor, now
                }) : await run({rpc, outputRoot, chainId, force, now, options: {anchor}});
                console.log('Pool ' + phase + ' [' + chainId + ']: ' + status + ' in ' + (Date.now() - started) + ' ms.');
            } catch (error) {
                if (budget.aborted && (error === budget.reason || error.cause === budget.reason)) {
                    var detail = phase === 'market' ? 'saved progress can be resumed' : 'previous snapshot retained';
                    console.log('Pool ' + phase + ' [' + chainId + ']: time budget reached; ' + detail + '.');
                } else {
                    console.error('Pool ' + phase + ' [' + chainId + ']: scan failed' + scanFailure(error) + '. The last complete snapshot is preserved.');
                    failed = true;
                }
            }
        }
    }));
    console.log('Pool market: scan ' + (failed ? 'finished with errors.' : 'completed.'));
    return failed;
}

if (require.main === module) {
    var [outputRoot = 'pool-market-output', ...flags] = process.argv.slice(2);
    var health = flags.includes('--health'), both = flags.includes('--both');
    if (flags.length === 1 && flags[0] === '--backfill') {
        require('./backfill').runBackfill({urls: process.env.CHAIN_RPC_URLS, outputRoot: resolve(outputRoot), scan: run, describeFailure: scanFailure}).catch(error => {
            console.error('Pool market backfill: ' + error.message);
            process.exitCode = 1;
        });
    } else if (health && both || flags.some(flag => flag !== '--force' && flag !== '--health' && flag !== '--both')) {
        console.error('Usage: node scan.js <output directory> [--health | --both] [--force], or node scan.js <output worktree> --backfill');
        process.exitCode = 1;
    } else {
        scanNetworks(process.env.CHAIN_RPC_URLS, resolve(outputRoot), flags.includes('--force'), both ? 'both' : health ? 'health' : 'market').then(failed => {
            if (failed) process.exitCode = 1;
        }).catch(error => {
            console.error(error.message);
            process.exitCode = 1;
        });
    }
}

module.exports = {createRpc, createReader, makeRows, run, scanNetworks};
