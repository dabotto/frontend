var KeeperTimeline = (function() {
    var dates = new Intl.DateTimeFormat("en-CA", {timeZone: "Europe/Rome", year: "numeric", month: "2-digit", day: "2-digit"});
    var times = new Intl.DateTimeFormat(undefined, {timeZone: "Europe/Rome", dateStyle: "medium", timeStyle: "medium"});
    var days = new Intl.DateTimeFormat(undefined, {timeZone: "Europe/Rome", weekday: "long", day: "numeric", month: "long", year: "numeric"});
    var clock = new Intl.DateTimeFormat(undefined, {timeZone: "Europe/Rome", timeStyle: "short"});
    var eventNames = {
        PoolTimerChanged: "Range timer changed", PoolWorkPending: "Position work pending", AllocationDeferred: "Allocation deferred",
        MarketRegistered: "Pool registered", MarketStateChanged: "Pool eligibility changed",
        PoolRotation: "Pool rotation", PoolSynced: "Position updated", PoolWorkDeferred: "Pool work deferred",
        PoolSwap: "Protected swap", InventoryBalanceChanged: "Inventory changed", FeesConverted: "Fees converted",
        RewardClaimed: "Reward paid", SeasonStarted: "Season started", SeasonAccountsSynced: "Season accounts updated",
        TreasuryConfigurationChanged: "Treasury configuration changed", LiquidityAllocated: "Liquidity allocated",
        MarketMeasured: "Pool measured", MarketsScanned: "Markets scanned", TokenDiscovered: "Token discovered",
        TokenMarketMarkedForExit: "Pool marked for exit", MarketRefreshFailed: "Pool refresh failed",
        PoolPlacementDeferred: "Pool placement deferred"
    };
    var positionActions = {
        observe: "Range checked",
        harvest: "Fees collected",
        rebalance: "Position rebalanced",
        narrow: "Position range narrowed",
        exit: "Position closed",
        park: "Capital moved to inventory",
        allocate: "Liquidity allocated"
    };
    var guardLabels = {
        "reference-unavailable": "No reliable reference price",
        "outside-price-band": "Price outside the allowed range",
        "partial-input": "Swap could not use the full amount",
        "below-minimum-output": "Swap output below the minimum",
        unknown: "Reason not recorded"
    };
    var operationLabels = {deposit: "Funding deferred", rebalance: "Rebalance deferred", refresh: "Market check deferred"};
    var datePattern = /^\d{4}-\d{2}-\d{2}$/;
    var hashPattern = /^0x[\da-f]{64}$/i;
    var addressPattern = /^0x[\da-f]{40}$/i;
    var number = new Intl.NumberFormat();
    var pageSize = 8; // Seven Rome days can span eight UTC files.

    function localDay(time) {
        var parts = Object.fromEntries(dates.formatToParts(new Date(time)).map(part => [part.type, part.value]));
        return [parts.year, parts.month, parts.day].join("-");
    }

    function utcOffset(day, days) {
        return new Date(Date.parse(day + "T00:00:00Z") + days * 86400000).toISOString().slice(0, 10);
    }

    function dayMatches(day, bounds, weekends) {
        return day >= bounds.from && day <= bounds.to && (!weekends || [0, 6].includes(new Date(day + "T00:00:00Z").getUTCDay()));
    }

    function compare(a, b) {
        return Number(b.blockNumber) - Number(a.blockNumber) || b.transactionIndex - a.transactionIndex || Date.parse(b.time) - Date.parse(a.time);
    }

    function integer(value) {
        return typeof value === "string" && /^\d+$/.test(value) ? BigInt(value) : BigInt(0);
    }

    function text(value) {
        return String(value).replace(/([a-z])([A-Z])/g, "$1 $2").replace(/-/g, " ").replace(/^./, char => char.toUpperCase());
    }

    function marketReason(reason) {
        return String(reason) === "6" ? "factory-absent" : reason;
    }

    function eventCount(data, name) {
        return integer(data.events && data.events[name]);
    }

    function deferrals(data) {
        return eventCount(data, "AllocationDeferred") + eventCount(data, "PoolWorkDeferred") + eventCount(data, "PoolPlacementDeferred") + eventCount(data, "MarketRefreshFailed");
    }

    function positionChanges(data) {
        return eventCount(data, "PoolSynced") + eventCount(data, "LiquidityAllocated");
    }

    function outcome(tx) {
        var data = tx.diagnostics || {};
        if(tx.status === "reverted") return {label: "Reverted", tone: "danger", attention: true};
        if(tx.status !== "confirmed") return {label: "Status unavailable", tone: "muted", attention: false};
        if(deferrals(data)) {
            var otherWork = Object.values(data.events || {}).reduce((sum, value) => sum + integer(value), BigInt(0)) > deferrals(data);
            return {label: otherWork ? "Confirmed with deferrals" : "Work deferred", tone: "warning", attention: true};
        }
        return {label: "Confirmed", tone: "success", attention: false};
    }

    function pageRows(pages, bounds, weekends) {
        var grouped = new Map();
        for(var page of pages) {
            for(var item of page.items) {
                if(!item || !hashPattern.test(item.hash) || !Number.isFinite(Date.parse(item.time))) continue;
                if(!dayMatches(localDay(item.time), bounds, weekends)) continue;
                var hash = item.hash.toLowerCase(), existing = grouped.get(hash);
                var transaction = Object.assign({}, item, {hash, root: page.root});
                if(!existing) grouped.set(hash, transaction);
                else {
                    var preferred = compare(existing, transaction) > 0 ||
                        (compare(existing, transaction) === 0 && ((!existing.diagnostics && transaction.diagnostics) ||
                            (existing.eventStatus === "partial" && transaction.eventStatus === "available"))) ? transaction : existing;
                    grouped.set(hash, preferred);
                }
            }
        }
        return Array.from(grouped.values()).sort(compare);
    }

    function eventText(event) {
        var label = eventNames[event.name] || text(event.name);
        if(event.name === "MarketStateChanged") return label + " · " + text(event.state) + (event.reason ? " · " + text(marketReason(event.reason)) : "");
        if(event.name === "PoolRotation") return label + " · " + text(event.outcome);
        if(event.name === "PoolWorkPending") return ({rebalance: "Rebalance pending", narrow: "Range narrowing pending", harvest: "Fee collection pending"})[event.action] || label;
        if(event.name === "PoolTimerChanged") return event.outsideSince == null ? label : String(event.outsideSince) === "0" ? "Range timer cleared" : "Out-of-range timer started";
        if(event.name === "PoolSynced") {
            var action = actionCodes[event.action] || event.action;
            return Object.hasOwn(positionActions, action) ? positionActions[action] : label;
        }
        if(event.name === "PoolWorkDeferred") return operationLabels[event.operation] || label;
        if(event.name === "SeasonAccountsSynced") return label + " · " + event.processed + " of " + event.requested;
        return label;
    }

    function diagnosticBreakdown(data) {
        var reasons = {};
        for(var [reason, count] of Object.entries(data.marketReasons || {})) {
            var key = marketReason(reason);
            reasons[key] = (integer(reasons[key]) + integer(String(count))).toString();
        }
        var groups = {"Market decisions": reasons, "Rotation outcomes": data.rotations, "Deferrals and guards": data.deferred};
        return Object.keys(groups).flatMap(group => Object.entries(groups[group] || {}).map(([key, count]) => {
            var [operation, guard] = key.split("/");
            var label = group === "Deferrals and guards" ? [
                operationLabels[operation] || text(operation),
                guardLabels[guard] || (guard ? text(guard) : "")
            ].filter(Boolean).join(" · ") : text(key);
            return {id: group + ":" + key, group, label, count};
        }));
    }

    function activityReadout(data) {
        return [
            {label: "pending jobs", count: eventCount(data, "PoolWorkPending")},
            {label: "timer changes", count: eventCount(data, "PoolTimerChanged")},
            {label: "position updates", count: positionChanges(data)},
            {label: "swaps", count: eventCount(data, "PoolSwap")},
            {label: "pool rotations", count: eventCount(data, "PoolRotation")},
            {label: "market changes", count: eventCount(data, "MarketStateChanged") + eventCount(data, "MarketRegistered")},
            {label: "inventory changes", count: eventCount(data, "InventoryBalanceChanged")},
            {label: "account updates", count: eventCount(data, "SeasonAccountsSynced")}
        ].filter(item => item.count > BigInt(0));
    }

    var actionCodes = ["", "harvest", "rebalance", "exit", "park", "allocate", "observe", "narrow"];
    function marketKey(value) {
        return typeof value === "string" && addressPattern.test(value) && !/^0x0{40}$/i.test(value) ? value.toLowerCase() : "";
    }

    function tokenName(address, name) {
        if(typeof name === "string" && name.trim()) return name;
        if(!marketKey(address)) return "?";
        try {
            var meta = getTokenMetaByAddress(address);
            if(meta && meta.symbol) return meta.symbol;
        } catch(error) {}
        return address.slice(0, 6) + "…" + address.slice(-4);
    }

    // Older daily pages contain only the list of markets. Join by address, never by array index.
    function legacyMoves(detail) {
        var state = detail.state || {}, entries = new Map();
        for(var event of detail.events || []) {
            for(var key of new Set([marketKey(event.market), marketKey(event.replacement)])) {
                if(!key) continue;
                if(!entries.has(key)) entries.set(key, {market: key, actions: []});
                var move = entries.get(key);
                move.actions.push(event);
                if(event.token0 && event.token1) Object.assign(move, {token0: event.token0, token1: event.token1});
            }
        }
        for(var item of (state.pools && state.pools.changes) || []) {
            var row = entries.get(marketKey(item.key));
            if(row) Object.assign(row, item.after || item.before);
        }
        for(var change of (state.positions && state.positions.changes) || []) {
            var position = entries.get(marketKey(change.key));
            if(position) Object.assign(position, {before: change.before, after: change.after});
        }
        return Array.from(entries.values());
    }

    function byPool(rows, cache, query, event, activity, diagnosis) {
        var pools = new Map();
        for(var tx of rows) {
            if(tx.status !== "confirmed") continue;
            var data = tx.diagnostics || {};
            var moves = cache[tx.hash] || data.poolMoves || [];
            if(!Array.isArray(moves)) continue;
            for(var move of moves) {
                var key = marketKey(move && move.market);
                if(!key || !Array.isArray(move.actions) || !move.actions.length) continue;
                var first = tokenName(move.token0, move.symbol0), second = tokenName(move.token1, move.symbol1);
                var pair = first === "?" && second === "?" ? "Unknown pair" : first + " / " + second;
                if(query && ![tx.hash, key, pair, move.token0, move.token1, move.factory, move.factoryName,
                    ...move.actions.flatMap(action => [action.token, action.tokenIn, action.tokenOut])].some(value =>
                    typeof value === "string" && value.toLowerCase().includes(query))) continue;
                if(event && !move.actions.some(action => action.name === event)) continue;
                if(activity === "swaps" && !move.actions.some(a => a.name === "PoolSwap")) continue;
                if(activity === "positions" && !move.actions.some(a => ["PoolSynced", "LiquidityAllocated"].includes(a.name))) continue;
                if(activity === "attention" && !move.actions.some(a => /Deferred|Failed/.test(a.name))) continue;
                if(diagnosis && !move.actions.some(a => {
                    if(a.name === "MarketStateChanged") return diagnosis === "Market decisions:" + marketReason(a.reason || "unknown");
                    if(a.name === "PoolRotation") return diagnosis === "Rotation outcomes:" + a.outcome;
                    return a.name === "PoolWorkDeferred" && diagnosis === "Deferrals and guards:" + a.operation + "/" + (a.guard || "unknown");
                })) continue;
                if(!pools.has(key)) pools.set(key, {key, pair, first, second, factory: move.factory, name: move.factoryName, items: []});
                pools.get(key).items.push({tx, move});
            }
        }
        return Array.from(pools.values());
    }

    var synopsisTypes = ["uint256", "uint32", {type: "tuple[]", components: [
                {name: "pool", type: "address"}, {name: "tick", type: "int24"}, {name: "outsideSince", type: "uint256"},
                {name: "ranges", type: "tuple[]", components: [{name: "lower", type: "int24"}, {name: "upper", type: "int24"}]}
            ]}];

    // Display hints only. Never feed these records into quotes or the wallet registry.
    function metadataStore(network, storage) {
        var key = "dabotto:" + network.id + ":keeperMetadata:v1";
        var records = new Map(), dirty = false, limit = 1500, lifetime = 7 * 86400000;
        function label(value) {
            return typeof value === "string" && value.trim() && value.length <= 96 &&
                !/[\u0000-\u001f\u202a-\u202e\u2066-\u2069]/.test(value) ? value.trim() : undefined;
        }
        function put(row) {
            var address = marketKey(row && row.address);
            if(!address || !Number.isSafeInteger(row.block) || row.block < 1 ||
                !Number.isSafeInteger(row.at) || row.at > Date.now() || Date.now() - row.at >= lifetime ||
                !["rpc", "archive"].includes(row.source)) return;
            var id = row.kind + ":" + address;
            var old = records.get(id);
            if(old && (old.block > row.block || old.block === row.block && old.source === "rpc" && row.source !== "rpc")) return;
            var next = {kind: row.kind, address, block: row.block, at: row.at, source: row.source};
            if(row.kind === "pool") {
                next.token0 = marketKey(row.token0);
                next.token1 = marketKey(row.token1);
                if(!next.token0 || !next.token1 || next.token0 === next.token1) return;
                next.factory = marketKey(row.factory);
                if(!next.factory && old && old.token0 === next.token0 && old.token1 === next.token1) next.factory = old.factory;
            } else if(row.kind === "token") {
                next.symbol = label(row.symbol);
                next.name = label(row.name);
                if(Number.isInteger(row.decimals) && row.decimals >= 0 && row.decimals <= 255) next.decimals = row.decimals;
                if(!next.symbol) return;
                if(old && old.symbol === next.symbol) {
                    if(!next.name) next.name = old.name;
                    if(next.decimals == null) next.decimals = old.decimals;
                }
            } else if(row.kind === "factory") {
                next.name = label(row.name);
                if(!next.name) return;
            } else return;
            if(old && next.block === old.block && Object.keys(next).every(k => k === "at" || next[k] === old[k])) return;
            records.delete(id);
            records.set(id, next);
            if(records.size > limit) records.delete(records.keys().next().value);
            dirty = true;
        }
        function get(kind, address) {
            var row = records.get(kind + ":" + marketKey(address));
            return row && Date.now() - row.at < lifetime ? row : null;
        }
        function save() {
            if(!dirty) return;
            dirty = false;
            try { storage.setItem(key, JSON.stringify(Array.from(records.values()))); } catch(error) {}
        }
        function observe(move, block, source) {
            var info = {block: Number(block), at: Date.now(), source};
            put(Object.assign({}, move, info, {kind: "pool", address: move.market}));
            put(Object.assign({kind: "factory", address: move.factory, name: move.factoryName}, info));
            for(var i of [0, 1]) {
                var address = move["token" + i];
                if(!marketKey(address)) continue;
                put(Object.assign({kind: "token", address, symbol: move["symbol" + i],
                    decimals: move["decimals" + i], name: move["name" + i]}, info));
            }
        }
        try {
            storage = storage || window.localStorage;
            var raw = storage.getItem(key);
            var list = raw && raw.length < 1000000 && JSON.parse(raw);
            if(Array.isArray(list)) list.slice(-limit).forEach(put);
        } catch(error) {}
        dirty = false;
        function observeSymbols(symbols, block) {
            for(var [address, symbol] of Object.entries(symbols || {})) put({kind:"token", address, symbol, block:Number(block), at:Date.now(), source:"archive"});
        }
        return {get, observe, observeSymbols, save};
    }

    function hasPoolTokens(tokens) {
        var first = tokens && marketKey(tokens[0]), second = tokens && marketKey(tokens[1]);
        return first && second && first !== second;
    }

    function missingPoolPairs(rows, moves, live, cache) {
        var missing = new Map();
        for(var pool of byPool(rows, moves)) {
            if(hasPoolTokens(live.pairs.get(pool.key)) || cache.get("pool", pool.key)) continue;
            if(pool.items.some(({move}) => hasPoolTokens([move.token0, move.token1]))) continue;
            missing.set(pool.key, null);
        }
        return missing;
    }

    async function refreshLabels(live, cache, signal, pairs = live.pairs) {
        var pending = new Map();
        function once(key, load) {
            if(!pending.has(key)) pending.set(key, load());
            return pending.get(key);
        }
        async function lookup(address, signature, output, input) {
            if(signal.aborted || !marketKey(address)) return;
            return (await live.read(address, signature, [output], 1, input))[0];
        }
        async function update([market, tokens]) {
            if(!hasPoolTokens(tokens)) {
                tokens = await Promise.all(["token0()", "token1()"].map(async signature =>
                    marketKey(await lookup(market, signature, "address"))));
                if(!hasPoolTokens(tokens)) return;
            }
            var known = cache.get("pool", market);
            var same = known && known.token0 === tokens[0] && known.token1 === tokens[1];
            var factory = same && known.factory || marketKey(await lookup(market, "factory()", "address"));
            var move = {market, token0: tokens[0], token1: tokens[1], factory};
            if(factory && marketKey(live.engine) && !cache.get("factory", factory)) {
                var source = await once("factory:" + factory, () => lookup(live.engine, "source(address)",
                    {type:"tuple", components:[{name:"factory", type:"address"}, {name:"kind", type:"uint8"}, {name:"name", type:"string"}]},
                    window.web3util.eth.abi.encodeParameter("address", factory).slice(2)));
                if(source && marketKey(source.factory) === factory) move.factoryName = source.name;
            }
            for(var i of [0,1]) {
                var token = tokens[i];
                var cached = cache.get("token", token);
                if(!token || cached && cached.decimals != null) continue;
                var meta = await once("token:" + token, async () => {
                    try {
                        var registered = getTokenMetaByAddress(token);
                        if(registered && registered.symbol && registered.decimals != null) return registered;
                    } catch(error) {}
                    var [symbol, decimals] = await Promise.all([
                        cached && cached.symbol || lookup(token, "symbol()", "string"),
                        lookup(token, "decimals()", "uint8")
                    ]);
                    return {symbol, decimals};
                });
                move["symbol" + i] = meta.symbol;
                move["name" + i] = meta.name;
                move["decimals" + i] = Number(meta.decimals);
            }
            if(!signal.aborted && (!same || factory !== known.factory || move.factoryName || move.symbol0 || move.symbol1))
                cache.observe(move, live.block, "rpc");
        }
        var entries = Array.from(pairs);
        for(var i = 0; i < entries.length && !signal.aborted; i += 3) {
            await Promise.all(entries.slice(i, i + 3).map(update));
        }
        cache.save();
    }

    async function currentPools(network, signal) {
        if(!network.publicReadRpc) throw Error("No public RPC");
        var {read, tags} = await archiveReader(network, null, signal);
        var treasury = (await read(network.managerAddress, "code()", ["address"], 1))[0];
        var [[addresses, tokens], [stable, engine], [, , rows]] = await Promise.all([
            read(treasury, "poolInfo()", ["address[]", "address[]"], 1),
            read(treasury, "portfolioPricingConfiguration()", ["address[]", "address"], 1),
            read(treasury, "synopsisRebalance()", synopsisTypes, 1)
        ]);
        var pairs = new Map(), active = null;
        var complete = addresses && tokens && tokens.length === addresses.length * 2;
        if(complete) {
            addresses.forEach((address, i) => {
                if(marketKey(address)) pairs.set(marketKey(address), [tokens[i*2], tokens[i*2+1]].map(marketKey));
            });
        }
        if(Array.isArray(rows)) active = new Set(rows.filter(r => r.ranges.length).map(r => marketKey(r.pool)));
        return {pairs, active, read, block: Number(tags[1]), engine, stable: new Set((stable || []).map(marketKey).filter(Boolean)), partial: !complete || !stable || !stable.length || !active};
    }

    function tokenGroups(rows, moves, live, cache, showInactive = false) {
        var pools = new Map(byPool(rows, moves).map(pool => [pool.key, pool]));
        var groups = new Map();
        for(var [key] of live.pairs) if(!pools.has(key)) pools.set(key, {key, items: []});
        for(var pool of pools.values()) {
            pool.rank = !live.active ? 1 : live.active.has(pool.key) ? 0 : 2;
            if(pool.rank === 2 && !showInactive) continue;
            var history = pool.items.map(item => item.move);
            var pair = history.find(m => hasPoolTokens([m.token0, m.token1]));
            var current = live.pairs.get(pool.key);
            var tokens = hasPoolTokens(current) ? current : (pair ? [pair.token0, pair.token1].map(marketKey) : ["", ""]);
            var saved = cache && cache.get("pool", pool.key);
            if(saved && !tokens.some(Boolean)) tokens = [saved.token0, saved.token1];
            if(saved && (saved.token0 !== tokens[0] || saved.token1 !== tokens[1])) saved = null;
            var names = tokens.map((token, i) => {
                var meta = history.find(m => token && marketKey(m["token" + i]) === token && m["symbol" + i]);
                var cached = cache && cache.get("token", token);
                return tokenName(token, cached && cached.symbol || meta && meta["symbol" + i]);
            });
            var venue = history.find(m => marketKey(m.factory));
            pool.factory = saved && saved.factory || venue && venue.factory;
            var factory = cache && cache.get("factory", pool.factory);
            pool.name = factory && factory.name || (venue && marketKey(venue.factory) === marketKey(pool.factory) ? venue.factoryName : undefined);
            pool.pair = names.every(name => name === "?") ? "Unknown pair" : names.join(" / ");
            pool.latest = pool.items.length ? Date.parse(pool.items[0].tx.time) : 0;
            var base = tokens.findIndex(token => token && !live.stable.has(token));
            var known = base >= 0 && live.stable.has(tokens[1 - base]);
            var id = known ? tokens[base] : "pool:" + pool.key;
            if(!groups.has(id)) groups.set(id, {id, label: known ? names[base] : pool.pair, pools: [], rank: 2, latest: 0});
            var group = groups.get(id);
            if(known && pair && pair["symbol" + base]) group.label = names[base];
            group.pools.push(pool);
            group.rank = Math.min(group.rank, pool.rank);
            group.latest = Math.max(group.latest, pool.latest);
        }
        function order(a, b) {
            return a.rank - b.rank || b.latest - a.latest || (a.key || a.id).localeCompare(b.key || b.id);
        }
        for(var group of groups.values()) {
            group.pools.sort(order);
            var hashes = new Set();
            for(var pool of group.pools) {
                for(var item of pool.items) hashes.add(item.tx.hash.toLowerCase());
            }
            group.transactionCount = hashes.size;
        }
        return Array.from(groups.values()).sort((a, b) => b.transactionCount - a.transactionCount || order(a, b));
    }

    function tokenSelection(network, selection) {
        var key = "keeper.tokens." + network.id;
        try {
            if(selection) localStorage.setItem(key, JSON.stringify(selection));
            var saved = JSON.parse(localStorage.getItem(key));
            if(saved && typeof saved.all === "boolean" && Array.isArray(saved.exceptions)) return saved;
        } catch(error) {}
        return selection || {all: true, exceptions: []};
    }

    function selectedToken(selection, id) {
        return selection.all !== selection.exceptions.includes(id);
    }

    async function archiveReader(network, tx, signal) {
        var client = window.web3util, abi = client.eth.abi, id = 0;
        async function rpc(method, params) {
            var response = await fetch(network.publicReadRpc, {method: "POST", credentials: "omit", signal,
                headers: {"Content-Type": "application/json"},
                body: JSON.stringify({id: ++id, jsonrpc: "2.0", method, params})});
            if(!response.ok) throw Error("Archive unavailable");
            var data = await response.json();
            if(!data.result) throw Error("Archive data missing");
            return data.result;
        }
        var block = BigInt(tx ? tx.blockNumber : await rpc("eth_blockNumber", []));
        var tags = [block - BigInt(1), block].map(n => "0x" + n.toString(16));
        var header = await rpc("eth_getBlockByNumber", [tags[1], false]);
        if((tx && (!hashPattern.test(tx.blockHash) || header.hash !== tx.blockHash)) ||
            Number(await rpc("eth_chainId", [])) !== Number(network.id)) throw Error("Block mismatch");
        async function read(target, signature, outputs, index, input) {
            if(!marketKey(target)) return [];
            var data = client.utils.sha3(signature).slice(0, 10) + (input || "");
            try {
                var decoded = abi.decodeParameters(outputs, await rpc("eth_call", [{from: zeroAddress, to: target, data}, tags[index]]));
                return outputs.map((type, i) => decoded[i]);
            } catch(error) { return []; }
        }
        return {tags, read};
    }

    async function historicalMove(network, tx, move, signal) {
        var {tags, read} = await archiveReader(network, tx, signal);
        var abi = window.web3util.eth.abi;
        var treasury = await Promise.all(tags.map(async (tag, i) => (await read(network.managerAddress, "code()", ["address"], i))[0]));
        var snapshots = move.scope === "transaction" ? [] : await Promise.all(treasury.map(async (address, i) => {
            var result = await read(address, "synopsisRebalance()", synopsisTypes, i);
            var rows = result[2];
            if(!Array.isArray(rows)) return undefined;
            var row = rows.find(entry => marketKey(entry.pool) === marketKey(move.market));
            return !row || !row.ranges.length ? null : {waitSeconds: Number(result[1]), tick: Number(row.tick), outsideSince: String(row.outsideSince),
                ranges: row.ranges.map(r => ({lower: Number(r.lower), upper: Number(r.upper)}))};
        }));
        var result = Object.assign({}, move);
        if(snapshots[0] !== undefined) result.before = snapshots[0];
        if(snapshots[1] !== undefined) result.after = snapshots[1];
        var factory = marketKey(move.factory) || marketKey((await read(move.market, "factory()", ["address"], 1))[0]);
        if(factory) {
            result.factory = factory;
            var engine = (await read(treasury[1], "portfolioPricingConfiguration()", ["address[]", "address"], 1))[1];
            var source = (await read(engine, "source(address)", [{type: "tuple", components: [
                {name: "factory", type: "address"}, {name: "kind", type: "uint8"}, {name: "name", type: "string"}
            ]}], 1, abi.encodeParameter("address", factory).slice(2)))[0];
            if(source && marketKey(source.factory) === factory) result.factoryName = source.name;
        }
        await Promise.all([0, 1].map(async i => {
            var token = marketKey(move["token" + i]) || marketKey((await read(move.market, "token" + i + "()", ["address"], 1))[0]);
            if(!token) return;
            result["token" + i] = token;
            var decimals = await read(token, "decimals()", ["uint8"], 1);
            if(decimals[0] != null) result["decimals" + i] = Number(decimals[0]);
        }));
        return result;
    }

    var zeroAddress = "0x0000000000000000000000000000000000000000";
    var unavailable = "Price unavailable";
    var prices = new Intl.NumberFormat(undefined, {maximumSignificantDigits: 9});
    var balanceDigits = new Intl.NumberFormat("en-US", {minimumFractionDigits: 2, maximumFractionDigits: 2});

    var feeDigits = new Intl.NumberFormat(undefined, {maximumFractionDigits: 3, roundingMode: "trunc"});
    function feeMoney(value, symbol) {
        if(!Number.isFinite(value) || value < 0) return unavailable;
        if(value > 0 && value < 0.001) return "<" + feeDigits.format(0.001) + " " + symbol;
        if(!feeDigits.resolvedOptions().roundingMode && value < 1e12) {
            value = Number(String(value).replace(/(\.\d{3})\d+$/, "$1"));
        }
        return feeDigits.format(value) + " " + symbol;
    }

    function money(value, symbol) {
        if(!Number.isFinite(value) || value < 0) return unavailable;
        return (value > 0 && (value < 1e-7 || value >= 1e12) ? value.toExponential(7) : prices.format(value)) + " " + symbol;
    }

    // The pool quotes raw token1 per raw token0. Only display values use floating point.
    function poolPrices(tokens, decimals, symbols, reference, anchor, rate, sqrt) {
        var inverse = anchor === 0;
        var factor = Math.pow(10, decimals[0] - decimals[1]);
        var ratio = sqrt ? Math.pow(Number(sqrt) / Math.pow(2, 96), 2) * factor : NaN;
        function price(pair) {
            return inverse ? rate / pair : rate * pair;
        }
        return {
            tokens, decimals, inverse, symbol: reference.symbol, base: symbols[1 - anchor] || tokenName(tokens[1 - anchor]),
            sqrt: value => money(price(Math.pow(Number(value) / Math.pow(2, 96), 2) * factor), reference.symbol),
            tick: function(tick) {
                if(!Number.isInteger(tick) || Math.abs(tick) > 887272) return unavailable;
                return money(price(Math.pow(1.0001, tick) * factor), reference.symbol);
            },
            value: function(value, token, scale) {
                var i = tokens.indexOf(marketKey(token));
                if(i < 0 || !/^\d+$/.test(String(value))) return NaN;
                var units = Number(value) / Math.pow(10, scale == null ? decimals[i] : scale);
                return units === 0 ? 0 : units * (i === anchor ? rate : price(ratio));
            },
            amount: function(value, token, scale) {
                return money(this.value(value, token, scale), reference.symbol);
            }
        };
    }

    async function readPrices(network, tx, move, reference, signal, reader) {
        if(tx.valuation && move.valuation && reference) {
            var stored = move.valuation;
            var factor = await readReferenceConversion(network, tx.valuation.currency, reference);
            var quote = poolPrices([move.token0, move.token1].map(marketKey), [Number(move.decimals0), Number(move.decimals1)],
                [move.symbol0, move.symbol1], reference, Number(stored.anchor), Number(stored.anchorPrice) * factor, stored.sqrtPriceX96);
            var computedTick = quote.tick;
            quote.tick = tick => !stored.ticks || stored.ticks[tick] == null ? computedTick(tick) : money(Number(stored.ticks[tick]) * factor, reference.symbol);
            if(Array.isArray(stored.tokenPrices)) quote.value = function(value, token, scale) {
                var index = this.tokens.indexOf(marketKey(token));
                if(index < 0 || !/^\d+$/.test(String(value))) return NaN;
                return Number(value) / 10 ** (scale == null ? this.decimals[index] : scale) * Number(stored.tokenPrices[index]) * factor;
            };
            return quote;
        }
        if(!reference || !addressPattern.test(reference.address) || !reference.symbol || !network.publicReadRpc ||
            !marketKey(move.market)) throw Error(unavailable);
        var ref = marketKey(reference.address) || marketKey(network.wrappedNativeTokenAddress);
        var {read} = reader || await archiveReader(network, tx, signal);
        async function first(target, signature, type, input) {
            return (await read(target, signature, [type], 1, input))[0];
        }
        var tokens = await Promise.all([0, 1].map(async i => marketKey(move["token" + i]) ||
            marketKey(await first(move.market, "token" + i + "()", "address"))));
        if(!ref || !tokens[0] || !tokens[1] || tokens[0] === tokens[1]) throw Error(unavailable);
        var decimals = await Promise.all(tokens.map(async (token, i) => move["decimals" + i] == null ?
            Number(await first(token, "decimals()", "uint8")) : Number(move["decimals" + i])));
        if(!decimals.every(n => Number.isInteger(n) && n >= 0 && n <= 77)) throw Error(unavailable);
        var anchor = tokens.indexOf(ref), rate = 1;
        if(anchor < 0) {
            // Anchor one leg in the selected currency. The other leg must still use THIS pool.
            var preferred = tokens.indexOf(marketKey(network.positionFallbackTokenAddress));
            for(var i of (preferred === 0 ? [0, 1] : [1, 0])) {
                var input = window.web3util.eth.abi.encodeParameters(["address", "address", "uint256", "address"],
                    [move.market, tokens[i], "1" + "0".repeat(decimals[i]), reference.address]).slice(2);
                var converted = await first(network.managerAddress, "convert(address,address,uint256,address)", "uint256", input);
                rate = Number(converted) / Math.pow(10, Number(reference.decimals));
                if(Number.isFinite(rate) && rate > 0) { anchor = i; break; }
            }
            if(anchor < 0) throw Error(unavailable);
        }
        var sqrt = await first(move.market, "slot0()", "uint160");
        if(!Number(sqrt)) sqrt = null;
        return poolPrices(tokens, decimals, [move.symbol0, move.symbol1], reference, anchor, rate, sqrt);
    }

    // Each amount must be valued before summing across blocks.
    async function feeTotal(network, tx, group, reference, signal) {
        if(!reference || !reference.symbol || !addressPattern.test(reference.address)) return unavailable;
        var total = 0;
        for(var entry of group.entries) {
            if(signal.aborted) return unavailable;
            var value;
            if(entry.move) {
                var quote = await readPrices(network, entry.tx, entry.move, reference, signal);
                value = quote.value(entry.paid, group.token);
            } else if(entry.tx.valuation) {
                var rate = await readReferenceConversion(network, entry.tx.valuation.currency, reference);
                value = Number(entry.paid) * Number(entry.tx.valuation.ethPrice) * rate / 1e18;
            } else {
                var native = marketKey(network.wrappedNativeTokenAddress);
                var rate = 1;
                if(reference.address !== zeroAddress && marketKey(reference.address) !== native) {
                    if(!network.publicReadRpc) return unavailable;
                    var reader = await archiveReader(network, entry.tx, signal);
                    var input = window.web3util.eth.abi.encodeParameters(["address", "address", "uint256", "address"],
                        [zeroAddress, zeroAddress, "1000000000000000000", reference.address]).slice(2);
                    var result = await reader.read(network.managerAddress, "convert(address,address,uint256,address)", ["uint256"], 1, input);
                    rate = Number(result[0]) / Math.pow(10, Number(reference.decimals));
                    if(!(rate > 0)) return unavailable;
                }
                value = Number(entry.paid) * rate / 1e18;
            }
            if(!Number.isFinite(value)) return unavailable;
            total += value;
        }
        return feeMoney(total, reference.symbol);
    }

    // Mount a new reader when the chain, block, pair metadata or display currency changes.
    var PriceReader;
    function priced(props, tx, move, render, details) {
        if(!PriceReader) PriceReader = React.createClass({
            getInitialState: function() { return {quote: undefined}; },
            componentDidMount: function() {
                if(typeof IntersectionObserver === "undefined") return this.load();
                this.observer = new IntersectionObserver(entries => {
                    if(entries.some(entry => entry.isIntersecting)) this.load();
                }, {rootMargin: "200px"});
                this.observer.observe(ReactDOM.findDOMNode(this));
            },
            load: function() {
                if(this.request) return;
                if(this.observer) this.observer.disconnect();
                var request = this.request = new AbortController();
                var {network, tx, move, reference} = this.props;
                var timeout = setTimeout(() => request.abort(), move.entries || this.props.details ? 90000 : 15000);
                var load = move.entries ? feeTotal : this.props.details ? detailPrices : readPrices;
                if(move.positionBalances && reference) {
                    readReferenceConversion(network, move.positionBalances.currency, reference).catch(() => null).then(balanceRate => {
                        if(this.request === request) this.setState({balanceRate});
                    });
                }
                load(network, tx, move, reference, request.signal).catch(() => null).then(quote => {
                    clearTimeout(timeout);
                    if(this.request === request) this.setState({quote});
                });
            },
            componentWillUnmount: function() {
                if(this.observer) this.observer.disconnect();
                if(this.request) this.request.abort();
                this.request = null;
            },
            render: function() { return this.props.content(this.state.quote, this.state.balanceRate); }
        });
        var {network, referenceToken} = props;
        var key = [network.id, network.publicReadRpc, network.managerAddress, tx.hash, tx.blockNumber, tx.blockHash,
            move.market, move.selected, move.token, move.entries && move.entries.map(e => e.tx.blockHash + e.tx.hash + e.paid).join(","),
            move.token0, move.token1, move.decimals0, move.decimals1, move.symbol0, move.symbol1,
            move.positionBalances && move.positionBalances.currency,
            referenceToken && referenceToken.address, referenceToken && referenceToken.decimals, referenceToken && referenceToken.symbol].join(":");
        return <PriceReader key={key} network={network} tx={tx} move={move} reference={referenceToken} details={details} content={render}/>;
    }

    async function detailPrices(network, tx, group, reference, signal) {
        if(!network.publicReadRpc || !reference || !reference.symbol || !addressPattern.test(reference.address)) throw Error(unavailable);
        if(tx.valuation && group.moves.every(move => move.valuation)) {
            var factor = await readReferenceConversion(network, tx.valuation.currency, reference);
            var quotes = new Map(await Promise.all(group.moves.map(async move => [marketKey(move.market),
                await readPrices(network, tx, move, reference, signal)])));
            var extra = new Map([[marketKey(tx.valuation.currency), {digits: 6, rate: factor}],
                [marketKey(network.wrappedNativeTokenAddress), {digits: 18, rate: Number(tx.valuation.ethPrice) * factor}]]);
            return {quotes, accounting: tx.valuation.currency, extra, referenceRate: factor};
        }
        var reader = await archiveReader(network, tx, signal);
        var quotes = new Map();
        for(var move of group.moves) {
            if(signal.aborted) break;
            var quote = await readPrices(network, tx, move, reference, signal, reader).catch(() => null);
            if(quote) quotes.set(marketKey(move.market), quote);
        }
        // The accounting token is the third ABI word of portfolioHoldings.
        var treasury = (await reader.read(network.managerAddress, "code()", ["address"], 1))[0];
        var accounting = (await reader.read(treasury, "portfolioHoldings()", ["uint256", "uint256", "address"], 1))[2];
        var extra = new Map();
        var native = marketKey(network.wrappedNativeTokenAddress);
        var ref = marketKey(reference.address) || native;
        for(var token of new Set([native, marketKey(accounting)])) {
            if(!token || !ref || signal.aborted) continue;
            var digits = token === native ? 18 : Number((await reader.read(token, "decimals()", ["uint8"], 1))[0]);
            if(!Number.isInteger(digits) || digits < 0 || digits > 77) continue;
            var rate = 1;
            if(token !== ref) {
                var input = window.web3util.eth.abi.encodeParameters(["address", "address", "uint256", "address"],
                    [group.selected || zeroAddress, token, "1" + "0".repeat(digits), reference.address]).slice(2);
                var result = await reader.read(network.managerAddress, "convert(address,address,uint256,address)", ["uint256"], 1, input);
                rate = Number(result[0]) / Math.pow(10, Number(reference.decimals));
            }
            if(rate > 0 && Number.isFinite(rate)) extra.set(token, {digits, rate});
        }
        return {quotes, accounting, extra};
    }

    function rangePrices(range, quote) {
        if(!quote) return unavailable;
        var bounds = [range.lower, range.upper];
        if(quote.inverse) bounds.reverse();
        return bounds.map(quote.tick).join(" … ");
    }

    function stateRangePrices(value, quote, referenceRate, reference) {
        var stored = value.valuation;
        if(stored) {
            quote = reference && Number.isFinite(referenceRate) && referenceRate > 0 ? {
                inverse: stored.anchor === 0,
                tick: tick => money(Number(stored.ticks[tick]) * referenceRate, reference.symbol)
            } : null;
        }
        return (value.ranges || []).map(range => rangePrices(range, quote)).join(", ") || "—";
    }

    function snapshot(value) {
        var ranges = value && Array.isArray(value.ranges) ? value.ranges.filter(r =>
            r && Number.isInteger(r.lower) && Number.isInteger(r.upper) && r.lower < r.upper) : [];
        var tick = value && Number.isInteger(value.tick) ? value.tick : null;
        var known = ranges.length > 0 && tick !== null;
        var inside = known && ranges.some(r => r.lower <= tick && tick < r.upper);
        return {ranges, tick, inside, known, since: value && value.outsideSince, wait: value && value.waitSeconds,
            label: known ? (inside ? "In range" : "Out of range") :
                value === null ? "No active position" : ranges.length ? "Tick unavailable" : "Not recorded"};
    }

    function timerText(side) {
        var time = Number(side.since) * 1000;
        if(!Number.isFinite(new Date(time).getTime())) return "Timer active";
        return "Timer since " + clock.format(new Date(time)) + (side.wait > 0 ? " · " + number.format(side.wait) + "s wait" : "");
    }

    function rangeView(label, side, low, high, quote, balances) {
        var timer = /^\d+$/.test(String(side.since)) ? Number(side.since) : null;
        var tone = !side.known ? "" : side.inside ? " kp-in" : timer === null ? "" : timer > 0 ? " kp-active" : " kp-out";
        var percent = tick => 8 + 84 * (quote && quote.inverse ? high - tick : tick - low) / (high - low);
        var ranges = side.ranges.map(r => [r.lower, r.upper]);
        var lanes = [];
        var levels = quote ? Array.from(new Set(ranges.flat())).sort((a,b) => percent(a) - percent(b)) : [];
        var bounds = levels.map(tick => {
            var left = percent(tick);
            var lane = lanes.findIndex(last => left - last >= 55);
            if(lane === -1) lane = lanes.length;
            lanes[lane] = left;
            return {tick, left, lane, price: quote.tick(tick).replace(" " + quote.symbol, "")};
        });
        var marker = side.known ? percent(side.tick) : null;
        return <div className={"kp-side" + tone}>
            <div className="kp-state"><small>{label}</small><strong>{side.label}</strong></div>
            {!!ranges.length && <div className="kp-chart">
                <small>{quote ? quote.symbol + " / " + quote.base : quote === undefined ? "Reading prices…" : unavailable}</small>
                <PositionRangeChart ranges={ranges} percent={percent} marker={marker} hasRanges={true}
                    bounds={bounds} laneCount={lanes.length} compact={true}
                    current={side.known && quote && <span className="kp-marker" style={{left: marker + "%", transform: "translateX(-" + marker + "%)"}}>
                        {quote.tick(side.tick).replace(" " + quote.symbol, "")}
                    </span>}/>
            </div>}
            {side.known && <div className="kp-tick">
                {timer === null ? "Timer unknown" : timer > 0 ? timerText(side) : "Timer off"}
            </div>}
            {balances}
        </div>;
    }

    function singleSnapshotSide(move) {
        if(!move.actions || move.actions.length !== 1) return null;
        return move.after === undefined ? "before" : "after";
    }

    function positionBalanceView(move, side, reference, rate) {
        var stored = move.positionBalances, values = stored && stored[side];
        var sameCurrency = reference && stored && marketKey(reference.address) === marketKey(stored.currency);
        var factor = sameCurrency ? 1 : rate;
        var amounts, firstShare;
        if(values && reference && reference.symbol && factor > 0 && /^\d+$/.test(values.amount0) && /^\d+$/.test(values.amount1)) {
            var raw = [BigInt(values.amount0), BigInt(values.amount1)];
            var scale = Math.pow(10, stored.decimals);
            var converted = raw.map(amount => Number(amount) / scale * factor);
            var total = raw[0] + raw[1];
            if(converted.every(Number.isFinite)) {
                amounts = converted.map(value => balanceDigits.format(value));
                if(total > BigInt(0)) firstShare = Number(raw[0] * BigInt(10000) / total) / 100;
            }
        }
        var tokens = [0, 1].map(index => ({
            address: move["token" + index], symbol: tokenName(move["token" + index], move["symbol" + index])
        }));
        return <PositionPairBalances tokens={tokens} amounts={amounts} symbol={reference && reference.symbol} firstShare={firstShare}
            approximate={values && values.source === "receipt-tick"} renderToken={asset => asset.address ?
                <a href={getEtherscanAddress("token/" + asset.address)} target="_blank" rel="noopener noreferrer">{asset.symbol}</a> :
                <span>{asset.symbol}</span>}/>;
    }

    function comparison(move, quote, reference, rate) {
        var before = snapshot(move.before), after = snapshot(move.after);
        if(move.before === undefined && move.after === undefined) return null;
        var single = singleSnapshotSide(move);
        var current = single === "before" ? before : after;
        var points = (single ? [current] : [before, after]).flatMap(side => side.ranges.flatMap(r => [r.lower, r.upper]).concat(side.known ? [side.tick] : []));
        var low = Math.min(...points), high = Math.max(...points), pad = Math.max(1, (high - low) * 0.06);
        var balances = side => positionBalanceView(move, side, reference, rate);
        if(single) return rangeView(single === "before" ? "Before" : "Current", current, low - pad, high + pad, quote, balances(single));
        return <div className="kp-compare">
            {rangeView("Before", before, low - pad, high + pad, quote, balances("before"))}
            <i aria-hidden="true" className="fa-solid fa-arrow-right kp-arrow"/>
            {rangeView("After", after, low - pad, high + pad, quote, balances("after"))}
        </div>;
    }

    return React.createClass({
        getInitialState: function() {
            this.metadata = metadataStore(this.props.network);
            var today = localDay(Date.now());
            return {view: "pools", selection: tokenSelection(this.props.network), expanded: {}, tokenSearch: "", showInactive: false, moves: {}, readingMoves: false, period: "latest", from: today, to: today, weekends: false, event: "", diagnosis: "", search: "", activity: "",
                loading: true, pages: [], remaining: [], bounds: null, failed: false, published: false, open: null, detail: null,
                detailLoading: false, detailError: false};
        },
        componentDidMount: function() {
            this.refresh();
        },
        observePages: function(pages) {
            for(var page of pages) {
                for(var tx of page.items) {
                    var moves = tx && tx.diagnostics && tx.diagnostics.poolMoves;
                    if(tx && tx.diagnostics) this.metadata.observeSymbols(tx.diagnostics.tokenSymbols, tx.blockNumber);
                    if(Array.isArray(moves)) for(var move of moves) {
                        if(move && marketKey(move.market)) this.metadata.observe(move, tx.blockNumber, "archive");
                    }
                }
            }
            this.metadata.save();
            return pages;
        },
        componentDidUpdate: function(prevProps, prev) {
            if(this.state.view !== "pools" || !this.state.bounds || this.state.loading) return;
            if(prev.loading && this.state.remaining.length) this.loadEarlier();
            else if(prev.loading || prev.readingMoves && !this.state.readingMoves) this.loadMoves();
            if(this.state.live && !this.state.remaining.length && (prev.loading || prev.readingMoves && !this.state.readingMoves || !prev.live))
                this.loadHistoricalLabels(this.archive.rows);
        },
        loadHistoricalLabels: async function(rows) {
            if(this.movesRequest || this.labelsRequest) return;
            var {live, moves} = this.state;
            var missing = missingPoolPairs(rows, moves, live, this.metadata);
            if(!missing.size) return;
            var request = this.labelsRequest = new AbortController();
            var timer = setTimeout(() => request.abort(), 30000);
            try {
                await refreshLabels(live, this.metadata, request.signal, missing);
            } catch(error) {
                this.metadata.save();
            } finally {
                clearTimeout(timer);
                if(this.labelsRequest === request) {
                    this.labelsRequest = null;
                    this.setState(prev => ({live: Object.assign({}, prev.live)}));
                }
            }
        },
        loadSnapshot: async function(tx, move) {
            if(this.snapshotRequest) return;
            var request = this.snapshotRequest = new AbortController();
            var timer = setTimeout(() => request.abort(), 15000);
            var key = tx.hash + move.market;
            this.setState({readingSnapshot: key, snapshotError: null});
            try {
                var result = await historicalMove(this.props.network, tx, move, request.signal);
                if(this.snapshotRequest !== request) return;
                this.metadata.observe(result, tx.blockNumber, "rpc");
                this.metadata.save();
                this.setState(prev => {
                    var updates = Object.assign({}, prev.moves);
                    updates[tx.hash] = (updates[tx.hash] || tx.diagnostics.poolMoves).map(row => row.market === move.market ? result : row);
                    return {moves: updates, snapshotError: result.before === undefined || result.after === undefined ? key : null};
                });
            } catch(error) {
                if(this.snapshotRequest === request) this.setState({snapshotError: key});
            } finally {
                clearTimeout(timer);
                if(this.snapshotRequest === request) {
                    this.snapshotRequest = null;
                    this.setState({readingSnapshot: null});
                }
            }
        },
        loadMoves: async function(retry) {
            if(this.movesRequest || !this.state.bounds) return;
            var rows = pageRows(this.state.pages, this.state.bounds, false);
            var pending = rows.filter(tx => tx.status === "confirmed" && !(tx.diagnostics && tx.diagnostics.poolMoves) &&
                (!tx.diagnostics || (tx.diagnostics.markets || []).length) &&
                (this.state.moves[tx.hash] === undefined || retry === true && this.state.moves[tx.hash] === null));
            if(!pending.length) return;
            var request = this.movesRequest = new AbortController();
            this.setState({readingMoves: true});
            var timer = setTimeout(() => request.abort(), 20000);
            try {
                for(var i = 0; i < Math.min(12, pending.length); i += 4) {
                    var updates = {};
                    await Promise.all(pending.slice(i, i + 4).map(async tx => {
                        try {
                            var detail = await this.readDetail(tx, request);
                            updates[tx.hash] = legacyMoves(detail);
                        } catch(error) { updates[tx.hash] = null; }
                    }));
                    if(this.movesRequest !== request) return;
                    this.setState(prev => ({moves: Object.assign({}, prev.moves, updates)}));
                }
            } finally {
                clearTimeout(timer);
                if(this.movesRequest === request) {
                    this.movesRequest = null;
                    this.setState({readingMoves: false});
                }
            }
        },
        readDetail: async function(tx, request) {
            var path = "transactions/" + tx.hash.slice(2, 4) + "/" + tx.hash + ".json";
            if(tx.detail !== path) throw Error("Invalid detail path");
            var detail = await this.fetchJson(tx.root + path, request);
            if(!detail.transaction || detail.transaction.hash !== tx.hash || detail.transaction.blockHash !== tx.blockHash) throw Error("Invalid detail");
            return detail;
        },
        componentWillUnmount: function() {
            if(this.liveRequest) this.liveRequest.abort();
            if(this.labelsRequest) this.labelsRequest.abort();
            this.labelsRequest = null;
            if(this.snapshotRequest) this.snapshotRequest.abort();
            this.snapshotRequest = null;
            if(this.movesRequest) this.movesRequest.abort();
            this.movesRequest = null;
            if(this.request) this.request.abort();
            if(this.detailRequest) this.detailRequest.abort();
            this.request = this.detailRequest = null;
        },
        fetchJson: function(url, request, missingAllowed) {
            return KeeperArchive.read(this.props.network.id, url, request.signal, missingAllowed);
        },
        refresh: async function() {
            if(this.liveRequest) this.liveRequest.abort();
            this.liveRequest = null;
            if(this.labelsRequest) this.labelsRequest.abort();
            this.labelsRequest = null;
            var allPools = this.state.view === "pools";
            if(allPools) {
                var liveRequest = this.liveRequest = new AbortController();
                var deadline = setTimeout(() => liveRequest.abort(), 15000);
                currentPools(this.props.network, liveRequest.signal).catch(() => null).then(live => {
                    clearTimeout(deadline);
                    if(this.liveRequest !== liveRequest) return;
                    this.setState({live, checking: false});
                    if(!live) return;
                    var timeout = setTimeout(() => liveRequest.abort(), 30000);
                    refreshLabels(live, this.metadata, liveRequest.signal).catch(() => this.metadata.save()).then(() => {
                        clearTimeout(timeout);
                        if(this.liveRequest === liveRequest) this.setState({live: Object.assign({}, live)});
                    });
                });
            }
            if(this.snapshotRequest) this.snapshotRequest.abort();
            this.snapshotRequest = null;
            if(this.movesRequest) this.movesRequest.abort();
            this.movesRequest = null;
            if(this.request) this.request.abort();
            if(this.detailRequest) this.detailRequest.abort();
            this.detailRequest = null;
            var request = this.request = new AbortController();
            this.setState({loading: true, readingSnapshot: null, snapshotError: null, moves: {}, readingMoves: false, live: null, checking: allPools, pages: [], remaining: [], failed: false, bounds: null, published: false, open: null, detail: null,
                detailLoading: false, detailError: false});
            var {period, from, to, weekends} = this.state;
            if(allPools) { period = "archive"; weekends = false; }
            var today = localDay(Date.now());
            var bounds = period === "range" ? {from, to} : period === "week" ?
                {from: utcOffset(today, -6), to: today} : {from: today, to: today};
            if(allPools) bounds = {from: "1970-01-02", to: today};
            if(period === "range" && (!datePattern.test(from) || !datePattern.test(to) || from > to)) {
                this.setState({loading: false, dateError: true});
                return;
            }
            this.setState({dateError: false});
            var timer = setTimeout(() => request.abort(), 18000);
            var root = KeeperArchive.root(this.props.network.id);
            var failed = false, months = new Map(), pages = new Map();
            var monthDays = month => {
                var key = month.path;
                if(!months.has(key)) months.set(key, this.fetchJson(root + key, request)
                    .then(data => KeeperArchive.days(data, month.month).map(day => Object.assign({}, day, {root})))
                    .catch(() => { failed = true; return []; }));
                return months.get(key);
            };
            var read = item => {
                var key = item.root + item.path;
                if(!pages.has(key)) pages.set(key, this.readPage(item, request)
                    .catch(() => { failed = true; return null; }));
                return pages.get(key);
            };
            try {
                var index = await this.fetchJson(root + "index.json", request, true);
                if(index && index.tokenSymbols) {
                    this.metadata.observeSymbols(index.tokenSymbols, index.tokenSymbolsBlock);
                    this.metadata.save();
                }
                var entries = index ? KeeperArchive.months(index).slice().sort((a, b) => b.month.localeCompare(a.month)) : [];
                if(period === "latest" && entries.length) {
                    var days = await monthDays(entries[0]);
                    var day = days.slice().sort((a, b) => b.day.localeCompare(a.day))[0];
                    var newest = day && await read(day);
                    var stamps = newest ? newest.items.map(item => Date.parse(item && item.time)).filter(Number.isFinite) : [];
                    if(stamps.length) {
                        var latestDay = localDay(stamps.reduce((latest, stamp) => Math.max(latest, stamp)));
                        bounds = {from: latestDay, to: latestDay};
                    }
                }
                var start = utcOffset(bounds.from, -1), last = bounds.to;
                var indices = entries.filter(month => month.month >= start.slice(0, 7) && month.month <= last.slice(0, 7));
                var archiveDays = [];
                for(var offset = 0; offset < indices.length; offset += pageSize) {
                    if(this.request !== request) return;
                    archiveDays.push(...await Promise.all(indices.slice(offset, offset + pageSize).map(monthDays)));
                }
                var candidates = archiveDays.flat()
                    .filter(item => item.day >= start && item.day <= last && (!weekends ||
                        dayMatches(item.day, bounds, true) || dayMatches(utcOffset(item.day, 1), bounds, true)))
                    .sort((a, b) => b.day.localeCompare(a.day));
                var slice = this.takeDays(candidates);
                var first = (await Promise.all(slice.batch.map(read))).filter(Boolean);
                if(this.request === request) this.setState({pages: this.observePages(first), remaining: slice.remaining, bounds, failed,
                    published: entries.length > 0, loading: false});
            } catch(error) {
                if(this.request === request) this.setState({failed: true, loading: false});
            } finally {
                clearTimeout(timer);
            }
        },
        readPage: async function(item, request) {
            var data = await this.fetchJson(item.root + item.path, request);
            if(!Array.isArray(data.transactions)) throw Error("Invalid transactions");
            return Object.assign({}, item, {items: data.transactions});
        },
        takeDays: function(items) {
            var days = new Set(Array.from(new Set(items.map(item => item.day))).slice(0, pageSize));
            return {batch: items.filter(item => days.has(item.day)), remaining: items.filter(item => !days.has(item.day))};
        },
        loadEarlier: async function() {
            var request = this.request = new AbortController();
            var {batch, remaining} = this.takeDays(this.state.remaining);
            this.setState({loading: true});
            var timer = setTimeout(() => request.abort(), 18000);
            try {
                var failed = this.state.failed;
                var results = await Promise.all(batch.map(async item => {
                    try {
                        return await this.readPage(item, request);
                    } catch(error) { failed = true; return null; }
                }));
                if(this.request === request) this.setState({pages: [...this.state.pages, ...this.observePages(results.filter(Boolean))],
                    remaining, failed, loading: false});
            } finally {
                clearTimeout(timer);
            }
        },
        setFilter: function(event) {
            var {name, value, checked} = event.target;
            var change = {[name]: name === "weekends" ? checked : value};
            if(name === "weekends" && checked && this.state.period === "latest") change.period = "week";
            if(name === "period" && value === "latest") change.weekends = false;
            this.setState(change, this.refresh);
        },
        openDetail: async function(tx, retry, pool) {
            if(this.detailRequest) this.detailRequest.abort();
            this.detailRequest = null;
            if(this.state.open === tx.hash && this.state.openPool === pool && !retry) {
                this.setState({open: null, detail: null, detailLoading: false, detailError: false});
                return;
            }
            this.setState({open: tx.hash, openPool: pool, detail: null, detailLoading: true, detailError: false});
            var request = this.detailRequest = new AbortController();
            var timer = setTimeout(() => request.abort(), 12000);
            try {
                var detail = await this.readDetail(tx, request);
                if(this.detailRequest === request) this.setState({detail, detailLoading: false});
            } catch(error) {
                if(this.detailRequest === request) this.setState({detailError: true, detailLoading: false});
            } finally {
                clearTimeout(timer);
            }
        },
        address: function(value) {
            if(!addressPattern.test(value)) return value || "—";
            var url = this.props.network.explorerUrl || "";
            var short = value.slice(0, 8) + "…" + value.slice(-5);
            return /^https:\/\//.test(url) ? <a href = {url.replace(/\/$/, "") + "/address/" + value} target = "_blank" rel = "noopener noreferrer" title = {value}>{short}</a> : <span title = {value}>{short}</span>;
        },
        value: function(value) {
            if(value == null) return "—";
            if(addressPattern.test(value)) return this.address(value);
            if(Array.isArray(value)) return value.map(item => Object(item) === item ? JSON.stringify(item) : String(item)).join(", ");
            if(Object(value) === value) return Object.keys(value).map(key => <div key = {key}>{text(key)} {this.value(value[key])}</div>);
            return typeof value === "boolean" ? value ? "Yes" : "No" : String(value);
        },
        tokenAmount: function(value, token, quote, fee) {
            if(fee && quote) return feeMoney(quote.value(value, token), quote.symbol);
            if(quote) return quote.amount(value, token);
            var ref = this.props.referenceToken;
            if(ref && marketKey(token) && marketKey(token) === marketKey(ref.address) && /^\d+$/.test(String(value))) {
                return (fee ? feeMoney : money)(Number(value) / Math.pow(10, Number(ref.decimals)), ref.symbol);
            }
            return quote === undefined ? "…" : unavailable;
        },
        eventSummary: function(event, quote) {
            if(event.name === "PoolSwap") return <p>{this.tokenAmount(event.amountIn, event.tokenIn, quote)} <span aria-label="to">→</span> {this.tokenAmount(event.amountOut, event.tokenOut, quote)}</p>;
            if((event.name === "LiquidityAllocated" || event.name === "PoolSynced") && event.amount0 != null && event.amount1 != null &&
                (event.name === "LiquidityAllocated" || ["allocate", "rebalance", "narrow"].includes(actionCodes[event.action] || event.action))) {
                return <p>Liquidity · {this.tokenAmount(event.amount0, event.token0 || (quote && quote.tokens[0]), quote)} + {this.tokenAmount(event.amount1, event.token1 || (quote && quote.tokens[1]), quote)}</p>;
            }
            if(event.name === "PoolWorkDeferred") return <p>{guardLabels[event.guard] || (event.guard ? text(event.guard) : guardLabels.unknown)}</p>;
            return null;
        },
        changes: function(label, section, format) {
            if(!section) return null;
            var items = section.changes || [];
            if(!items.length && (!section.status || section.status === "available")) return null;
            return <details className = "keeper-detail-group">
                <summary>{label}{items.length ? " (" + items.length + ")" : ""}</summary>
                {section.status && section.status !== "available" && <p>Some readings are unavailable.</p>}
                {items.length > 0 && <div className = "market-table-scroll"><table className = "market-table">
                    <thead><tr><th>Pool or token</th><th>Before</th><th>After</th></tr></thead>
                    <tbody>{items.map(item => <tr key = {item.key}>
                        <td>{item.key.split("/").map(value => <div key = {value}>{this.address(value)}</div>)}</td>
                        <td>{format && item.before != null ? format(item.before, item.key) : this.value(item.before)}</td>
                        <td>{format && item.after != null ? format(item.after, item.key) : this.value(item.after)}</td>
                    </tr>)}</tbody>
                </table></div>}
            </details>;
        },
        renderDetail: function(tx, selected, current) {
            var {detail, detailLoading, detailError} = this.state;
            if(detailLoading) return <p className = "keeper-detail" role = "status">Loading transaction detail…</p>;
            if(detailError) return <p className = "keeper-detail" role = "status">Transaction detail is unavailable. <button className = "market-retry" type = "button" onClick = {() => this.openDetail(tx, true, this.state.openPool)}>Retry</button></p>;
            if(!detail) return null;
            var moves = this.state.moves[tx.hash] || (tx.diagnostics && tx.diagnostics.poolMoves) || legacyMoves(detail);
            var others = moves.filter(move => !selected || marketKey(move.market) !== marketKey(selected.market));
            var content = data => {
                var all = new Map(data && data.quotes || []);
                if(selected && current) all.set(marketKey(selected.market), current);
                return this.detailContent(tx, detail, all, data || {});
            };
            return priced(this.props, tx, {market: "detail", moves: others, selected: selected && selected.market}, content, true);
        },
        detailContent: function(tx, detail, quotes, data) {
            var poolQuote = market => quotes.get(marketKey(market));
            var balance = (value, key, counterparty, scaled) => {
                if(!key) return unavailable;
                var token = key.split("/")[0];
                if(token === zeroAddress) token = this.props.network.wrappedNativeTokenAddress;
                var matches = Array.from(quotes.values()).filter(q => q.tokens.includes(marketKey(token)));
                var quote = poolQuote(counterparty) || (matches.length === 1 ? matches[0] : null);
                if(quote && quote.tokens.includes(marketKey(token))) {
                    if(scaled) return quote.amount(value, token, 18);
                    return quote.amount(value, token);
                }
                var extra = data.extra && data.extra.get(marketKey(token));
                return extra ? money(Number(value) * extra.rate / Math.pow(10, scaled ? 18 : extra.digits), this.props.referenceToken.symbol) : unavailable;
            };
            var field = (event, key) => {
                var quote = poolQuote(event.market), value = event[key];
                if(key === "reason" && event.name === "MarketStateChanged") return text(marketReason(value));
                if(key === "sqrtPriceX96") return quote && Number(value) > 0 ? quote.sqrt(value) : unavailable;
                if(key === "tick" || key === "tickLower" || key === "tickUpper") return quote ? quote.tick(Number(value)) : unavailable;
                if(["amount0","amount1","paid0","paid1"].includes(key)) {
                    var i = Number(key.slice(-1));
                    return this.tokenAmount(value, event["token" + i] || (quote && quote.tokens[i]), quote, key.startsWith("paid"));
                }
                if(["amountIn","minimumOut","amountOut"].includes(key)) return this.tokenAmount(value, key === "amountIn" ? event.tokenIn : event.tokenOut, quote);
                if(["previousBalance","newBalance"].includes(key)) return balance(value, event.token);
                if(key === "inputAmount") return balance(value, event.tokenAddress);
                if(key === "sentAmount") return balance(value, event.outputTokenAddress);
                if(key === "sentInETH") return balance(value, this.props.network.wrappedNativeTokenAddress);
                if(["tvl","minimumTVLInStable","value0Stablecoin","value1Stablecoin"].includes(key)) return balance(value, data.accounting, event.market, true);
                if(["outputAmount","claimedReward","rewardPerEvent"].includes(key)) return balance(value, data.accounting);
                // Deferred work does not record which token the guard measured.
                if(["minimum","observed"].includes(key)) return unavailable;
                return this.value(value);
            };
            var events = (detail.events || []).filter(event => event.name !== "PoolRangeSnapshot"), transfers = detail.tokenTransfers || [], state = detail.state || {};
            return <div className = "keeper-detail">
                <div className = "keeper-detail-heading"><h3>Full transaction</h3><span>{this.props.txLink(tx.hash)} · Block {number.format(Number(tx.blockNumber))}</span></div>
                {tx.valuation && <p>1 ETH · {balance("1000000000000000000", this.props.network.wrappedNativeTokenAddress)}</p>}
                {detail.eventStatus === "partial" && <p>Some contract events could not be decoded.</p>}
                {!events.length && <p>{tx.status === "reverted" ? "The transaction reverted before any changes were recorded." : "The receipt contains no recorded keeper actions."}</p>}
                {!!events.length && <ol className = "keeper-event-list">{events.map((event, i) => <li key = {i}>
                    <div className="keeper-event-heading"><strong>{eventText(event)}</strong>
                        {event.market && <span>{this.address(event.market)}
                            {event.replacement && !/^0x0{40}$/i.test(event.replacement) && <span> → {this.address(event.replacement)}</span>}</span>}
                    </div>
                    {this.eventSummary(event, poolQuote(event.market))}
                    <details>
                        <summary>Event fields</summary>
                        <dl>{Object.keys(event).filter(key => !["name", "market", "replacement", "address"].includes(key)).map(key =>
                            <div key = {key}><dt>{key === "sqrtPriceX96" ? "Price" : text(key)}</dt><dd>{field(event, key)}</dd></div>)}</dl>
                    </details>
                </li>)}</ol>}
                {this.changes("Treasury inventory changes", detail.inventory, balance)}
                <details className = "keeper-detail-group"><summary>Receipt, transfers and block state</summary>
                    {detail.receipt && <p>From {this.address(detail.receipt.from)} to {this.address(detail.receipt.to)} · L1 fee {detail.receipt.l1Fee == null ? "—" : balance(detail.receipt.l1Fee, zeroAddress)}</p>}
                    {detail.work && <p>{detail.work.submitted} work items submitted{detail.work.deferred == null ? "" : " · " + detail.work.deferred + " omitted from this batch"}</p>}
                    {!!transfers.length && <details className = "keeper-detail-group"><summary>ERC-20 transfers ({transfers.length})</summary>
                        <ul>{transfers.map((transfer, i) => <li key = {i}>{balance(transfer.amount, transfer.token, poolQuote(transfer.from) ? transfer.from : transfer.to)} · {this.address(transfer.from)} → {this.address(transfer.to)}</li>)}</ul>
                    </details>}
                    {state.before && state.after && <p>Blocks {state.before.blockNumber} → {state.after.blockNumber}. Other transactions in the block can affect these changes.</p>}
                    {this.changes("Pool roster", state.pools)}
                    {this.changes("Position ranges", state.positions, (value, key) => stateRangePrices(value, poolQuote(key), data.referenceRate, this.props.referenceToken))}
                    {this.changes("Market state and measured TVL", state.markets, (value, market) => this.value(value.poolBalanceStablecoin == null ? value : Object.assign({}, value, {poolBalanceStablecoin: balance(value.poolBalanceStablecoin, data.accounting, market, true)})))}
                    {this.changes("ERC-20 balances", state.tokenBalances, balance)}
                </details>
            </div>;
        },
        renderMove: function(item, pool) {
            return priced(this.props, item.tx, item.move, (quote, rate) => this.moveContent(item, pool, quote, rate));
        },
        moveContent: function(item, pool, quote, rate) {
            var {tx, move} = item;
            var before = snapshot(move.before), after = snapshot(move.after);
            var exact = move.scope === "transaction";
            var single = singleSnapshotSide(move);
            var block = Number(tx.blockNumber);
            var returned = !single && before.known && !before.inside && after.inside;
            var open = this.state.open === tx.hash && this.state.openPool === pool.key;
            var key = tx.hash + move.market;
            var showRange = move.before !== undefined || move.after !== undefined;
            return <li className="kp-move" key={tx.hash}>
                <div className="kp-when">
                    <time dateTime={tx.time}>{times.format(new Date(tx.time))}</time>
                    {this.props.txLink(tx.hash)}
                    <button className="kp-link" type="button" aria-expanded={open} onClick={() => this.openDetail(tx, false, pool.key)}>
                        {open ? "Hide details" : "Details"}</button>
                </div>
                <div className="kp-work">
                    <ol className="kp-actions" reversed>{move.actions.slice().reverse().map((action, i) => {
                        var deferred = /Deferred|Failed|Pending/.test(action.name);
                        var paid = action.name === "PoolSynced" && action.paid0 != null && action.paid1 != null && (integer(action.paid0) > BigInt(0) || integer(action.paid1) > BigInt(0));
                        return <li key={move.actions.length - 1 - i} className={deferred ? "kp-deferred" : ""}>
                            <strong>{eventText(action)}</strong>
                            {this.eventSummary(Object.assign({token0: move.token0, token1: move.token1}, action), quote)}
                            {paid && <p>Fees · {this.tokenAmount(action.paid0, move.token0 || (quote && quote.tokens[0]), quote, true)} + {this.tokenAmount(action.paid1, move.token1 || (quote && quote.tokens[1]), quote, true)}</p>}
                        </li>;
                    })}</ol>
                    {showRange && <div className="kp-boundary">
                        {(!exact || returned) && <div className="kp-context">{!exact && <span>Block {number.format(single === "after" ? block : block - 1)}{!single && " → " + number.format(block)}</span>}
                            {returned && <strong>{exact ? "Back in range" : "Back in range at block end"}</strong>}</div>}
                        {comparison(move, quote, this.props.referenceToken, rate)}
                    </div>}
                    {!showRange && <small className="kp-missing">Position snapshots unavailable</small>}
                    {this.props.network.publicReadRpc && (!move.factory || move.before === undefined || move.after === undefined ||
                        before.ranges.length > 0 && !before.known || after.ranges.length > 0 && !after.known) &&
                        <button className="kp-link" type="button" disabled={!!this.state.readingSnapshot}
                            onClick={() => this.loadSnapshot(tx, move)}>{this.state.readingSnapshot === key ? "Reading blocks…" : "Look up historical data"}</button>}
                    {this.state.snapshotError === key && <small className="kp-missing" role="status">Some block data is unavailable.</small>}
                </div>
                {open && <div className="kp-expanded">{this.renderDetail(tx, move, quote)}</div>}
            </li>;
        },
        selectTokens: function(selection) {
            tokenSelection(this.props.network, selection);
            this.setState({selection});
        },
        toggleToken: function(id) {
            var {all, exceptions} = this.state.selection;
            this.selectTokens({all, exceptions: exceptions.includes(id) ? exceptions.filter(key => key !== id) : exceptions.concat(id)});
        },
        renderPools: function(rows) {
            var {moves, live, selection, checking, loading, readingMoves, failed, expanded, tokenSearch, showInactive} = this.state;
            if(!this.groupedPools || this.groupedPools.rows !== rows || this.groupedPools.moves !== moves ||
                this.groupedPools.live !== live || this.groupedPools.showInactive !== showInactive) {
                var nextGroups = tokenGroups(rows, moves, live || {pairs: new Map(), stable: new Set()}, this.metadata, showInactive);
                var counts = new Map();
                for(var group of nextGroups) counts.set(group.label, (counts.get(group.label) || 0) + 1);
                this.groupedPools = {rows, moves, live, showInactive, groups: nextGroups, labelCounts: counts};
            }
            var {groups, labelCounts} = this.groupedPools;
            var query = tokenSearch.trim().toLowerCase();
            var visible = groups.filter(group => selectedToken(selection, group.id) && (!query ||
                [group.label, group.id, ...group.pools.flatMap(p => [p.key, p.pair, p.factory, p.name, ...p.items.map(i => i.tx.hash)])]
                    .some(value => value && value.toLowerCase().includes(query))));
            var missing = rows.some(tx => moves[tx.hash] === null || tx.eventStatus === "partial");
            var pending = loading || readingMoves;
            var statuses = ["Active", "Unknown", "Inactive"];
            return <div className="kp-view">
                <div className="kt-toolbar">
                    <div className="kt-search">
                        <i className="fa-solid fa-magnifying-glass" aria-hidden="true"/>
                        <input type="search" aria-label="Search by token, pool, factory or hash" placeholder="Token, pool, factory or hash"
                            value={tokenSearch} onChange={e => this.setState({tokenSearch: e.target.value})}/>
                    </div>
                    <button className="kt-show-inactive" type="button" role="switch" aria-checked={showInactive}
                        onClick={() => this.setState(prev => ({showInactive: !prev.showInactive}))}>
                        Show inactive pools <span className="kt-switch-track" aria-hidden="true"/>
                    </button>
                </div>
                {!!groups.length && <div className="kt-token-filters">
                    <div className="kt-token-heading">
                        <span>Tokens</span>
                        <div className="kt-selection" role="group" aria-label="Token selection">
                            <button className="kp-link" type="button" onClick={() => this.selectTokens({all:true, exceptions:[]})}>Select all</button>
                            <button className="kp-link" type="button" onClick={() => this.selectTokens({all:false, exceptions:[]})}>Clear</button>
                        </div>
                    </div>
                    <div className="kt-choices" role="group" aria-label="Tokens to display">
                        {groups.map(g => <button key={g.id} type="button" aria-pressed={selectedToken(selection, g.id)}
                            title={g.id} onClick={() => this.toggleToken(g.id)}>
                            <i className="fa-solid fa-check" aria-hidden="true"/>
                            <span>{g.label}</span>
                            {(labelCounts.get(g.label) > 1 || g.label === "Unknown pair") && <small>{g.id.slice(-5)}</small>}
                        </button>)}
                    </div>
                </div>}
                {pending && <p role="status">Reading archive… {rows.length} transactions loaded</p>}
                {checking && <p role="status">Checking current liquidity…</p>}
                {(!checking && (!live || live.partial) || failed || missing) && <p role="status">
                    {!checking && (!live || live.partial) && "Current pool data is incomplete. "}
                    {(failed || missing) && "Some history is unavailable. "}
                    <button className="kp-link" type="button" onClick={this.refresh}>Retry</button></p>}
                {!visible.length && !pending && !checking && <p>{groups.length ? "Select tokens or clear the search." :
                    live && live.active && !showInactive ? "No active pools found." : "No pools found."}</p>}
                {visible.map(group => <section key={group.id} className="kt-group">
                    <h3>{group.label} <small>{number.format(group.transactionCount)} {group.transactionCount === 1 ? "transaction" : "transactions"} · {group.pools.length} {group.pools.length === 1 ? "pool" : "pools"}</small></h3>
                    {group.pools.map(pool => {
                        var open = !!expanded[pool.key];
                        return <article className="kp-pool" key={pool.key}>
                            <button type="button" className="kt-pool" aria-expanded={open}
                                onClick={() => this.setState(prev => ({expanded: Object.assign({}, prev.expanded, {[pool.key]: !prev.expanded[pool.key]})}))}>
                                <span className={"kt-status kt-rank-" + pool.rank}>{statuses[pool.rank]}</span>
                                <span><strong>{pool.pair}</strong><small>{pool.name || pool.factory || "Pool"} · {pool.key.slice(0, 7) + "…" + pool.key.slice(-6)}</small></span>
                                <span>{pool.latest ? times.format(pool.latest) : "No recorded activity"}<small>{pool.items.length} {pool.items.length === 1 ? "transaction" : "transactions"}</small></span>
                                <span aria-hidden="true">{open ? "−" : "+"}</span>
                            </button>
                            {open && <div>
                                <p className="kt-meta">Pool {this.address(pool.key)} {pool.factory && <span> · Factory {this.address(pool.factory)}</span>}</p>
                                {!!pool.items.length && <p className="kt-meta">Amounts at block end · Block comparisons may include other trades.</p>}
                                <ol className="kp-history">{pool.items.map(item => this.renderMove(item, pool))}</ol>
                                {!pool.items.length && <p className="kt-meta">{pending ? "Loading history…" : "No published events found."}</p>}
                            </div>}
                        </article>;
                    })}
                </section>)}
            </div>;
        },
        feeValue: function(entries, token) {
            return priced(this.props, entries[0].tx, {market: "fees", entries, token}, value => <span>{value === undefined ? "Reading prices…" : value || unavailable}</span>);
        },
        renderTransaction: function(tx) {
            var data = tx.diagnostics || {};
            var result = outcome(tx);
            var activity = activityReadout(data);
            var otherEvents = Object.keys(data.events || {}).filter(key => key !== "PoolWorkDeferred");
            var reasons = Object.keys(data.deferred || {}).map(key => {
                var [operation, guard] = key.split("/");
                return (operationLabels[operation] || text(operation)) + " · " + (guardLabels[guard] || (guard ? text(guard) : guardLabels.unknown));
            });
            var open = this.state.open === tx.hash && !this.state.openPool;
            return <li key = {tx.hash} className = {"keeper-transaction keeper-transaction-" + result.tone}>
                <div className = "keeper-transaction-row">
                    <div className = "keeper-transaction-main">
                        <div className = "keeper-transaction-title">
                            <span className = {"keeper-result keeper-result-" + result.tone}>{result.label}</span>
                            <time dateTime = {tx.time} title = {times.format(new Date(tx.time))}>{clock.format(new Date(tx.time))}</time>
                        </div>
                        {!!reasons.length && <p className = "keeper-reason">{reasons.slice(0, 2).join(" / ")}
                            {reasons.length > 2 && <span> · +{reasons.length - 2} more</span>}</p>}
                        {!!activity.length ? <div className = "keeper-activity-tags">{activity.map(item =>
                            <span key = {item.label}>{text(item.label)} <strong>{number.format(item.count)}</strong></span>)}</div> :
                            !reasons.length && <p className = "keeper-transaction-note">{tx.status === "reverted" ? "No changes recorded" :
                                otherEvents.length ? otherEvents.slice(0, 2).map(key => eventNames[key] || text(key)).join(" · ") :
                                data.events && tx.eventStatus !== "partial" && !tx.eventCount ? "No recorded keeper actions" : "Action data unavailable"}</p>}
                    </div>
                    <div className = "keeper-transaction-meta">
                        <span>{this.props.txLink(tx.hash)}</span>
                    </div>
                    <div className = "keeper-transaction-cost">
                        <strong>{tx.feeWei == null ? "—" : this.feeValue([{tx, paid: tx.feeWei}])}</strong>
                        {tx.gasUsed != null && <small>{number.format(integer(tx.gasUsed))} gas</small>}
                    </div>
                    <button className = "market-retry keeper-detail-toggle" type = "button" aria-expanded = {open}
                        aria-label = {(open ? "Hide" : "Show") + " details for " + tx.hash.slice(0, 10)} onClick = {() => this.openDetail(tx)}>
                        {open ? "Close" : "Details"}
                    </button>
                </div>
                {open && this.renderDetail(tx)}
            </li>;
        },
        render: function() {
            var {period, from, to, weekends, event, diagnosis, search, activity, loading, pages, remaining, bounds, failed, dateError} = this.state;
            var published = this.state.published;
            var weekendOnly = this.state.view !== "pools" && weekends;
            // Do not re-sort the entire archive when opening a pool or changing its selection.
            if(!this.archive || this.archive.pages !== pages || this.archive.bounds !== bounds || this.archive.weekendOnly !== weekendOnly) {
                this.archive = {pages, bounds, weekendOnly, rows: bounds ? pageRows(pages, bounds, weekendOnly) : []};
            }
            var rows = this.archive.rows;
            var query = search.trim().toLowerCase();
            var poolView = this.state.view === "pools";
            var header = <div>
                <div className = "keeper-heading">
                    <div><h2>Activity</h2>
                        <p>Self-hosted keeper{!poolView && bounds && " · " + bounds.from + (bounds.from !== bounds.to ? " → " + bounds.to : "") + " · Rome time"}</p></div>
                    <button className = "market-retry" type = "button" onClick = {this.refresh} disabled = {loading}>
                        <i className = "fa-solid fa-rotate" aria-hidden = "true"/> Refresh
                    </button>
                </div>
                <div className="kp-tabs" role="group" aria-label="Group activity by">
                    {["pools", "transactions"].map(view => <button key={view} type="button" aria-pressed={this.state.view === view}
                        onClick={() => this.setState({view, bounds: null, open: null, detail: null}, this.refresh)}>{view === "pools" ? "By token" : "By transaction"}</button>)}
                </div>
            </div>;
            if(poolView) return <section className="market-panel keeper-timeline" aria-label="Keeper timeline">{header}{this.renderPools(rows)}</section>;
            var choices = new Map(rows.flatMap(tx => diagnosticBreakdown(tx.diagnostics || {})).map(item => [item.id, item]));
            var matches = rows.filter(tx => {
                var data = tx.diagnostics || {};
                return (!event || data.events && data.events[event]) &&
                    (!diagnosis || diagnosticBreakdown(data).some(item => item.id === diagnosis)) &&
                    (!query || byPool([tx], this.state.moves, query, event).length > 0 || [tx.hash, ...(data.markets || []), ...(data.tokens || [])].some(value =>
                        typeof value === "string" && value.toLowerCase().includes(query)));
            });
            var categories = [
                {key: "", label: "All transactions", match: () => true},
                {key: "attention", label: "Needs attention", match: tx => outcome(tx).attention},
                {key: "positions", label: "Position changes", match: tx => positionChanges(tx.diagnostics || {}) > BigInt(0)},
                {key: "swaps", label: "Swaps", match: tx => eventCount(tx.diagnostics || {}, "PoolSwap") > BigInt(0)}
            ];
            var filtered = matches.filter((categories.find(category => category.key === activity) || categories[0]).match);
            var totals = {gas: BigInt(0), networkFees: [], positions: BigInt(0), swaps: BigInt(0), deferred: 0, reverted: 0, feesRecorded: 0};
            var fees = new Map(), breakdown = new Map();
            var grouped = new Map();
            var filtersActive = search || event || diagnosis || activity || weekends || period !== "latest";
            for(var item of filtered) {
                totals.gas += integer(item.gasUsed);
                if(typeof item.feeWei === "string" && /^\d+$/.test(item.feeWei)) {
                    totals.networkFees.push({tx: item, paid: item.feeWei});
                    totals.feesRecorded++;
                }
                var data = item.diagnostics || {};
                totals.positions += positionChanges(data);
                totals.swaps += eventCount(data, "PoolSwap");
                if(item.status === "reverted") totals.reverted++;
                else if(deferrals(data)) totals.deferred++;
                for(var [key, paid] of Object.entries(data.fees || {})) {
                    var market = marketKey(key.split("/")[0]);
                    if(!market) continue;
                    var move = (this.state.moves[item.hash] || data.poolMoves || []).find(m => marketKey(m.market) === market);
                    if(!fees.has(key)) fees.set(key, []);
                    fees.get(key).push({tx: item, move: move || {market}, paid});
                }
                for(var entry of diagnosticBreakdown(data)) breakdown.set(entry.id, (breakdown.get(entry.id) || BigInt(0)) + integer(entry.count));
                var day = localDay(item.time);
                if(!grouped.has(day)) grouped.set(day, []);
                grouped.get(day).push(item);
            }
            return <section className = "market-panel keeper-timeline" aria-label = "Keeper timeline">
                {header}
                <div className = "keeper-filters">
                    <label>Period<select name = "period" value = {period} onChange = {this.setFilter}>
                        <option value = "latest">Latest day</option><option value = "week">Last 7 days</option><option value = "range">Custom dates</option>
                    </select></label>
                    {period === "range" && <label>From<input type = "date" name = "from" value = {from} onChange = {this.setFilter}/></label>}
                    {period === "range" && <label>To<input type = "date" name = "to" value = {to} onChange = {this.setFilter}/></label>}
                    <label className = "keeper-search">Search<input type = "search" placeholder = "Pair, factory, address or transaction hash"
                        value = {search} onChange = {e => this.setState({search: e.target.value})}/></label>
                </div>
                <details className = "keeper-advanced">
                    <summary>More filters{[event, diagnosis, weekends].filter(Boolean).length ? " (" + [event, diagnosis, weekends].filter(Boolean).length + ")" : ""}</summary>
                    <div className = "keeper-filters">
                        <label>Event<select value = {event} onChange = {e => this.setState({event: e.target.value})}>
                            <option value = "">All events</option>{Object.keys(eventNames).map(key => <option key = {key} value = {key}>{eventNames[key]}</option>)}
                        </select></label>
                        <label>Reason<select value = {diagnosis} onChange = {e => this.setState({diagnosis: e.target.value})}>
                            <option value = "">All reasons</option>
                            {diagnosis && !choices.has(diagnosis) && <option value = {diagnosis}>{text(diagnosis.split(":").pop())}</option>}
                            {Array.from(choices.values()).map(item => <option key = {item.id} value = {item.id}>{item.label}</option>)}
                        </select></label>
                        <label className = "keeper-weekends"><input type = "checkbox" name = "weekends" checked = {weekends} onChange = {this.setFilter}/> Weekends only</label>
                    </div>
                </details>
                {dateError && <p role = "status">Choose an end date on or after the start date.</p>}
                {failed && <p role = "status">Some keeper history could not be loaded.</p>}
                {loading && <p role = "status">Loading transaction summaries…</p>}
                {(!!rows.length || filtersActive) && <div className = "keeper-category-filters" role = "group" aria-label = "Filter transaction activity">
                    {!!rows.length && categories.map(category => <button key = {category.key} type = "button" className = "market-retry"
                        aria-pressed = {activity === category.key} onClick = {() => this.setState({activity: category.key})}>
                        {category.label} <span>{number.format(matches.filter(category.match).length)}</span>
                    </button>)}
                    {filtersActive &&
                        <button className = "market-retry keeper-clear" type = "button" onClick = {() => this.setState({
                            search: "", event: "", diagnosis: "", activity: "", weekends: false, period: "latest"
                        }, this.refresh)}>Clear filters</button>}
                </div>}
                {!loading && bounds && !filtered.length && (published ? <p>No transactions match the selected filters.</p> :
                    !failed && <p>No keeper timeline has been published.</p>)}
                {!!filtered.length && <div>
                    <details className="kp-summary" open={true}>
                        <summary>{number.format(filtered.length)} {filtered.length === 1 ? "transaction" : "transactions"} · {number.format(totals.reverted + totals.deferred)} need attention
                        </summary>
                    <dl className = "keeper-stats keeper-timeline-stats">
                        <div><dt>Transactions shown</dt><dd>{number.format(filtered.length)}</dd><small>{number.format(filtered.filter(tx => tx.status === "confirmed").length)} confirmed</small></div>
                        <div className = "keeper-stat-attention"><dt>Needs attention</dt><dd>{number.format(totals.reverted + totals.deferred)}</dd>
                            <small>{number.format(totals.reverted)} reverted · {number.format(totals.deferred)} deferred</small></div>
                        <div><dt>Position changes</dt><dd>{number.format(totals.positions)}</dd><small>{number.format(totals.swaps)} protected {totals.swaps === BigInt(1) ? "swap" : "swaps"}</small></div>
                        <div><dt>Network fees</dt><dd>{totals.feesRecorded ? this.feeValue(totals.networkFees) : "Unavailable"}</dd>
                            <small>{number.format(totals.gas)} gas{totals.feesRecorded ? " · block prices" : ""}{totals.feesRecorded > 0 && totals.feesRecorded < filtered.length ? " · partial fees" : ""}</small></div>
                    </dl>
                    {!!breakdown.size && <details className = "keeper-fees"><summary>Recorded reasons and outcomes</summary>
                        <div className = "market-table-scroll"><table className = "market-table"><thead><tr><th>Category</th><th>Outcome or reason</th><th>Events</th></tr></thead>
                            <tbody>{Array.from(breakdown).sort().map(([key, count]) => {
                                var item = choices.get(key);
                                return <tr key = {key}><td>{item.group}</td><td>{item.label}</td><td>{number.format(count)}</td></tr>;
                            })}</tbody></table></div>
                    </details>}
                    {!!fees.size && <details className = "keeper-fees"><summary>Liquidity fees collected by pool</summary>
                        <div className = "market-table-scroll"><table className = "market-table"><thead><tr><th>Pool</th><th>Token</th><th>Amount at block prices</th></tr></thead>
                            <tbody>{Array.from(fees).sort().map(([key, paid]) => {
                                var [pool, token] = key.split("/");
                                return <tr key = {key}><td>{this.address(pool)}</td><td>{this.address(token)}</td><td>{this.feeValue(paid, token)}</td></tr>;
                            })}</tbody></table></div>
                    </details>}
                    </details>
                    {filtered.some(item => !item.diagnostics || item.eventStatus === "partial") && <p className = "keeper-timeline-caption">Some transactions have partial diagnostic data.</p>}
                    {Array.from(grouped, ([day, transactions]) => <section key = {day} className = "keeper-day">
                        <h3>{days.format(new Date(transactions[0].time))} <small>{number.format(transactions.length)}</small></h3>
                        <ol className = "keeper-transactions">{transactions.map(tx => this.renderTransaction(tx))}</ol>
                    </section>)}
                </div>}
                {!!remaining.length && <button className = "market-retry keeper-earlier" type = "button" disabled = {loading} onClick = {this.loadEarlier}>Load earlier days</button>}
            </section>;
        }
    });
})();
