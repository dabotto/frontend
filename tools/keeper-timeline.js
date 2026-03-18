var {Interface, ZeroAddress, toQuantity} = require('ethers');
var {join} = require('node:path');
var {readJson, writeJson} = require('./json-files');
var {receiptEvents} = require('./keeper-events');

var abi = new Interface([
    'function factory() view returns (address)',
    'function symbol() view returns (string)',
    'function decimals() view returns (uint8)',
    'function portfolioPricingConfiguration() view returns (address[],address)',
    'function source(address) view returns ((address factory,uint8 kind,string name))',
    'function code() view returns (address)',
    'function poolInfo() view returns (address[] pools, address[] tokens)',
    'function synopsisRebalance() view returns (uint256 observedAt, uint32 waitSeconds, (address pool, int24 tick, uint256 outsideSince, (int24 lower, int24 upper)[] ranges)[] rows)',
    'function marketState(address market) view returns ((address referenceMarket, uint64 checkedAt, uint64 shortfallSince, uint64 outsideSince, uint64 policyRevision, uint64 reserved, uint160 spotPrice, uint128 poolBalanceStablecoin, uint8 state))',
    'function balanceOf(address) view returns (uint256)',
    'event Transfer(address indexed from, address indexed to, uint256 value)'
]);
var marketStates = ['unknown', 'eligible', 'suspended', 'exiting'];

async function call(rpc, block, target, method, args = []) {
    var data = abi.encodeFunctionData(method, args);
    return abi.decodeFunctionResult(method, await rpc.one('eth_call', [{to: target, data}, block]));
}

function roster([pools, tokens]) {
    if (tokens.length !== pools.length * 2) throw Error('Invalid treasury roster');
    return Object.fromEntries(pools.flatMap((pool, i) => pool === ZeroAddress ? [] : [[pool.toLowerCase(), {
        index: i, token0: tokens[2 * i].toLowerCase(), token1: tokens[2 * i + 1].toLowerCase()
    }]]));
}

function positions([, waitSeconds, rows]) {
    return Object.fromEntries(rows.filter(row => row.pool !== ZeroAddress && row.ranges.length).map(row => [
        row.pool.toLowerCase(),
        {tick: Number(row.tick), outsideSince: String(row.outsideSince), waitSeconds: Number(waitSeconds),
            ranges: row.ranges.map(range => ({lower: Number(range.lower), upper: Number(range.upper)}))}
    ]));
}

function changes(before, after) {
    var rows = [];
    for (var key of [...new Set([...Object.keys(before), ...Object.keys(after)])].sort()) {
        var old = before[key] ?? null, next = after[key] ?? null;
        if (JSON.stringify(old) !== JSON.stringify(next)) rows.push({key, before: old, after: next});
    }
    return rows;
}

function section(before, after) {
    return before.status === 'fulfilled' && after.status === 'fulfilled'
        ? {status: 'available', changes: changes(before.value, after.value)}
        : {status: 'unavailable', missing: [before, after].flatMap((side, i) => side.status === 'rejected' ? [i ? 'after' : 'before'] : [])};
}

function transfers(receipt, system) {
    var topic = abi.getEvent('Transfer').topicHash;
    return (receipt.logs || []).flatMap(log => {
        if (log.topics?.length !== 3 || log.topics[0].toLowerCase() !== topic) return [];
        try {
            var {from, to, value} = abi.parseLog(log).args;
            from = from.toLowerCase();
            to = to.toLowerCase();
            var logIndex = /^0x[\da-f]+$/i.test(log.logIndex) ? Number(BigInt(log.logIndex)) : null;
            return system.has(from) || system.has(to)
                ? [{token: log.address.toLowerCase(), from, to, amount: String(value), logIndex}] : [];
        } catch { return []; }
    });
}

function inventoryChanges(events) {
    var tokens = new Map();
    for (var event of events) {
        if (event.name !== 'InventoryBalanceChanged') continue;
        var key = event.token.toLowerCase();
        var previous = tokens.get(key);
        tokens.set(key, {key, before: previous?.before ?? event.previousBalance, after: event.newBalance});
    }
    return {scope: 'transaction', changes: [...tokens.values()].sort(byKey)};
}

function add(target, key, amount) {
    target[key] = (BigInt(target[key] ?? 0) + BigInt(amount)).toString();
}

function diagnostics(events, pools) {
    var markets = new Set(), tokens = new Set();
    var totals = {events: {}, fees: {}, marketReasons: {}, rotations: {}, deferred: {}, seasonAccounts: {}};
    var include = (addresses, ...values) => {
        for (var value of values) if (value) addresses.add(value.toLowerCase());
    };
    for (var event of events) {
        if (event.name === 'PoolRangeSnapshot') continue;
        add(totals.events, event.name, 1);
        include(markets, event.market);
        if (event.replacement !== ZeroAddress) include(markets, event.replacement);
        include(tokens, event.token, event.token0, event.token1, event.tokenIn, event.tokenOut, event.tokenAddress, event.outputTokenAddress);
        if (event.name === 'MarketStateChanged') add(totals.marketReasons, event.reason ?? 'unknown', 1);
        if (event.name === 'PoolRotation') add(totals.rotations, event.outcome, 1);
        if (event.name === 'PoolWorkDeferred') add(totals.deferred, event.operation + '/' + (event.guard ?? 'unknown'), 1);
        if (event.name === 'SeasonAccountsSynced') add(totals.seasonAccounts, event.season, event.processed);
        if (event.name === 'PoolSynced') {
            for (var i of [0, 1]) {
                if (BigInt(event['paid' + i])) add(totals.fees, event.market.toLowerCase() + '/' + event['token' + i].toLowerCase(), event['paid' + i]);
            }
        }
    }
    for (var market of markets) {
        for (var side of pools) {
            var pair = side.value?.[market];
            if (pair) include(tokens, pair.token0, pair.token1);
        }
    }
    return {markets: [...markets].sort(), tokens: [...tokens].sort(), ...totals};
}

function dayTotals(transactions) {
    var totals = {transactions: transactions.length, withDiagnostics: 0, gasUsed: '0',
        feeWei: '0', reverted: 0, events: {}, fees: {}, marketReasons: {}, rotations: {}, deferred: {}, seasonAccounts: {}};
    for (var tx of transactions) {
        add(totals, 'gasUsed', tx.gasUsed ?? 0);
        add(totals, 'feeWei', tx.feeWei ?? 0);
        if (tx.status === 'reverted') totals.reverted++;
        if (!tx.diagnostics) continue;
        totals.withDiagnostics++;
        for (var field of ['events', 'fees', 'marketReasons', 'rotations', 'deferred', 'seasonAccounts']) {
            for (var [key, value] of Object.entries(tx.diagnostics[field])) add(totals[field], key, value);
        }
    }
    return totals;
}

// Bound concurrent historical calls, even when a batch touches many markets.
async function readChanges(keys, read) {
    var rows = [], unavailable = [];
    for (var offset = 0; offset < keys.length; offset += 6) {
        await Promise.all(keys.slice(offset, offset + 6).map(async key => {
            var result = section(...await Promise.allSettled([0, 1].map(async side => ({[key]: await read(side, key)}))));
            if (result.status === 'available') rows.push(...result.changes);
            else unavailable.push({key, missing: result.missing});
        }));
    }
    return {
        status: unavailable.length ? unavailable.length === keys.length ? 'unavailable' : 'partial' : 'available',
        changes: rows.sort(byKey), unavailable: unavailable.sort(byKey)
    };
}

var byKey = (a, b) => a.key.localeCompare(b.key);

// Pair observations in receipt order. Never mix block reads with a partial pair.
function receiptRange(events) {
    var before, current, after;
    for (var event of events) {
        if (event.name === 'PoolRangeSnapshot') {
            var ranges = event.positions.filter(p => p.liquidity !== '0');
            current = ranges.length ? {tick: Number(event.tick), outsideSince: event.outsideSince,
                waitSeconds: Number(event.waitSeconds), ranges} : null;
            if (!event.afterWork && before === undefined) before = current;
            after = event.afterWork ? current : undefined;
        } else if (event.name === 'PoolTimerChanged' && current) {
            after = current = {...current, outsideSince: event.outsideSince};
        } else if (event.name === 'PoolSynced') {
            if (event.action === 'harvest') after = current;
            if (event.action === 'exit') after = current = null;
        }
    }
    if (before !== undefined && after !== undefined) return {scope: 'transaction', before, after};
}

// Same-block pool snapshots are context. Only receipt events identify the keeper's actions.
async function poolMoves(rpc, tags, code, events, poolReads, positionReads, markets) {
    if (!markets.length) return [];
    var names = new Map(), symbols = new Map();
    function lookup(target, method, args, index = 1) {
        return call(rpc, tags[index], target, method, args).catch(() => []);
    }
    function tokenInfo(token) {
        if (!token) return {};
        if (!symbols.has(token)) symbols.set(token, Promise.all([lookup(token, 'symbol'), lookup(token, 'decimals')])
            .then(([[name], [decimals]]) => ({name: name?.trim().slice(0, 64), decimals: decimals == null ? undefined : Number(decimals)})));
        return symbols.get(token);
    }
    var [, engine] = code[1] ? await lookup(code[1], 'portfolioPricingConfiguration') : [];
    var moves = [];
    // Bound fan-out even when a market scan touches a large roster.
    for (var start = 0; start < markets.length; start += 4) {
        moves.push(...await Promise.all(markets.slice(start, start + 4).map(async market => {
            var actions = events.filter(event => event.market?.toLowerCase() === market ||
                event.replacement?.toLowerCase() === market);
            var pair = poolReads[1].value?.[market] || poolReads[0].value?.[market] ||
                actions.find(event => event.token0 && event.token1) || {};
            var [factory] = await lookup(market, 'factory');
            if (factory === ZeroAddress) factory = undefined;
            if (engine && factory && !names.has(factory)) {
                names.set(factory, lookup(engine, 'source', [factory]).then(([source]) =>
                    source?.factory === factory ? source.name.trim().slice(0, 80) : undefined));
            }
            var [first, second, factoryName] = await Promise.all([tokenInfo(pair.token0), tokenInfo(pair.token1), names.get(factory)]);
            var [before, after] = positionReads.map(side => side.status === 'fulfilled' ? side.value[market] ?? null : undefined);
            return {market, token0: pair.token0, token1: pair.token1, factory, factoryName,
                symbol0: first.name, symbol1: second.name, decimals0: first.decimals, decimals1: second.decimals,
                ...(receiptRange(actions) || {scope: 'block-boundary', before, after}),
                actions: actions.filter(event => event.name !== 'PoolRangeSnapshot').map(({address, logIndex, failure, token0, token1, sqrtPriceX96, ...action}) => action)};
        })));
    }
    return moves;
}

async function transactionDetail({rpc, manager, receipt, record, block}) {
    var tags = [toQuantity(BigInt(receipt.blockNumber) - 1n), receipt.blockNumber];
    var codeReads = await Promise.allSettled(tags.map(tag => call(rpc, tag, manager, 'code').then(([value]) => {
        if (value === ZeroAddress) throw Error('Missing treasury');
        return value.toLowerCase();
    })));
    var code = codeReads.map(result => result.value ?? null);
    var readTreasury = (i, method, args) => code[i] ? call(rpc, tags[i], code[i], method, args) : Promise.reject(Error('Missing treasury'));
    var [treasuryLogs, poolReads, positionReads] = await Promise.all([
        receiptEvents(receipt, manager, async () => {
            if (!code[1]) throw Error('Missing treasury');
            return abi.encodeFunctionResult('code', [code[1]]);
        }),
        Promise.allSettled(tags.map((_, i) => readTreasury(i, 'poolInfo').then(roster))),
        Promise.allSettled(tags.map((_, i) => readTreasury(i, 'synopsisRebalance').then(positions)))
    ]);
    var pools = section(...poolReads);
    var touched = new Set(pools.changes?.map(row => row.key));
    var eventDiagnostics = diagnostics(treasuryLogs.events, poolReads);
    for (var pool of eventDiagnostics.markets) touched.add(pool);
    eventDiagnostics.poolMoves = await poolMoves(rpc, tags, code, treasuryLogs.events, poolReads, positionReads, eventDiagnostics.markets);
    var accounts = new Set([manager.toLowerCase(), ...code.filter(Boolean)]);
    var tokenTransfers = transfers(receipt, accounts);
    var balances = new Set();
    for (var {token, from, to} of tokenTransfers) {
        if (accounts.has(from)) balances.add(token + '/' + from);
        if (accounts.has(to)) balances.add(token + '/' + to);
    }
    var [markets, tokenBalances] = await Promise.all([
        readChanges([...touched], async (i, pool) => {
            if (poolReads[i].status === 'fulfilled' && !poolReads[i].value[pool]) return null;
            var [value] = await readTreasury(i, 'marketState', [pool]);
            return {state: marketStates[Number(value.state)] ?? Number(value.state), referenceMarket: value.referenceMarket.toLowerCase(),
                ...(value.checkedAt ? {checkedAt: String(value.checkedAt), poolBalanceStablecoin: String(value.poolBalanceStablecoin)} : {})};
        }),
        readChanges([...balances], async (i, key) => {
            var [token, account] = key.split('/');
            var [amount] = await call(rpc, tags[i], token, 'balanceOf', [account]);
            return String(amount);
        })
    ]);
    return {
        receipt: {
            from: receipt.from?.toLowerCase() ?? null, to: manager.toLowerCase(), gasUsed: record.gasUsed,
            effectiveGasPrice: record.effectiveGasPrice, l1Fee: record.l1Fee, fee: record.fee,
            l1GasUsed: record.l1GasUsed, l1GasPrice: record.l1GasPrice
        },
        work: {
            submitted: record.indices.reduce((total, row) => total + row.length, 0),
            deferred: record.recovered ? null : (record.dropped ?? []).reduce((total, row) => total + row.length, 0)
        },
        events: treasuryLogs.events, tokenTransfers, inventory: inventoryChanges(treasuryLogs.events),
        diagnostics: eventDiagnostics,
        eventStatus: treasuryLogs.treasuryLogsUnavailable ? 'partial' : 'available',
        state: {
            scope: 'block-boundary',
            before: {blockNumber: BigInt(tags[0]).toString(), blockHash: block.parentHash, treasury: code[0]},
            after: {blockNumber: record.blockNumber, blockHash: receipt.blockHash, treasury: code[1]},
            pools, positions: section(...positionReads.map(side => side.status !== 'fulfilled' ? side : {
                ...side, value: Object.fromEntries(Object.entries(side.value).map(([pool, row]) => [pool, {ranges: row.ranges}]))
            })), markets, tokenBalances
        }
    };
}

async function writeIndex(path, metadata, field, entry, key) {
    var index = await readJson(path);
    var previous = index?.[field] ?? [];
    var entries = [entry, ...previous.filter(value => value[key] !== entry[key])];
    entries.sort((a, b) => b[key].localeCompare(a[key]));
    if (JSON.stringify(previous) !== JSON.stringify(entries)) {
        await writeJson(path, {...metadata, [field]: entries});
    }
}

function byTransaction(a, b) {
    return b.blockNumber.localeCompare(a.blockNumber, 'en', {numeric: true}) || b.transactionIndex - a.transactionIndex;
}

function detailPath(hash) {
    if (!/^0x[\da-f]{64}$/.test(hash)) throw Error('Invalid keeper transaction hash');
    return 'transactions/' + hash.slice(2, 4) + '/' + hash + '.json';
}

async function saveTransaction(directory, detail) {
    var {schemaVersion, chainId, transaction: entry} = detail;
    entry.diagnostics ??= diagnostics(detail.events ?? [], []);
    var root = join(directory, 'timeline'), schema = {schemaVersion, chainId};
    var path = join(root, detailPath(entry.hash));
    if (JSON.stringify(await readJson(path)) !== JSON.stringify(detail)) await writeJson(path, detail);
    var day = entry.time.slice(0, 10), month = day.slice(0, 7);
    var page = month + '/' + day + '.json', pagePath = join(root, page);
    var current = await readJson(pagePath);
    var transactions = [entry, ...(current?.transactions ?? []).filter(value => value.hash !== entry.hash)].sort(byTransaction);
    if (JSON.stringify(current?.transactions) !== JSON.stringify(transactions)) {
        await writeJson(pagePath, {...schema, day, transactions, totals: dayTotals(transactions)});
    }
    await writeIndex(join(root, month, 'index.json'), {...schema, month}, 'days', {day, path: page}, 'day');
    await writeIndex(join(root, 'index.json'), schema, 'months', {month, path: month + '/index.json'}, 'month');
    return entry;
}

async function recordTransaction({rpc, manager, receipt, record, directory, chainId, runId}) {
    var hash = record.hash.toLowerCase(), relative = detailPath(hash);
    if (receipt.transactionHash?.toLowerCase() !== hash || receipt.to?.toLowerCase() !== manager.toLowerCase()) {
        throw Error('Unexpected keeper receipt');
    }
    var schema = {schemaVersion: 1, chainId};
    var detail = await readJson(join(directory, 'timeline', relative));
    if (detail?.transaction?.blockHash !== receipt.blockHash) {
        var block = await rpc.one('eth_getBlockByNumber', [receipt.blockNumber, false]);
        if (!block || block.hash !== receipt.blockHash) throw Error('Keeper transaction block unavailable');
        var summary = {
            hash, runId, time: new Date(Number(BigInt(block.timestamp)) * 1000).toISOString(),
            blockNumber: record.blockNumber, blockHash: receipt.blockHash, transactionIndex: Number(BigInt(receipt.transactionIndex)),
            method: record.method, status: record.status === '1' ? 'confirmed' : 'reverted',
            gasUsed: record.gasUsed, feeWei: record.fee, detail: relative
        };
        var {diagnostics: groupedEvents, ...body} = await transactionDetail({rpc, manager, receipt, record, block});
        summary.eventCount = body.events.length;
        summary.eventStatus = body.eventStatus;
        summary.poolChanges = body.state.pools.changes?.length ?? null;
        summary.positionChanges = body.state.positions.changes?.length ?? null;
        summary.inventoryChanges = body.inventory.changes.length;
        summary.diagnostics = groupedEvents;
        detail = {...schema, transaction: summary, ...body};
    }
    return saveTransaction(directory, detail);
}

module.exports = {recordTransaction, saveTransaction};
