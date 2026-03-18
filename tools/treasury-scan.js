const path = require("node:path");
const {coder, Interface, MaxUint256, ZeroAddress, getAddress, formatUnits} = require("./scan-abi");
const {readConfiguredBalancePolicy} = require("./treasury-policy");
const {TreasuryPoolScan: lensCode, ReadV4AdmissionPrincipal: principalCode, TreasuryV4Page: pageCode} = require("./treasury-lens.json");
const {writeJson} = require("./json-files");
const {discoverNetworkRpcs, createRpc} = require("./rpc");
const {networks} = require("../data/context.json");
const configurations = require("./treasury-config.json");
const compareTreasury = require("../spa/treasury/controller");
const {chooseTreasuryQuote} = compareTreasury;
const scale = 10n ** 18n;
const q192 = 1n << 192n;

function publicUrl(value) {
    if(!value) return null;
    try {
        const url = new URL(value);
        return ["http:", "https:"].includes(url.protocol) && !url.username && !url.password ? url.href : null;
    } catch { return null; }
}

function addressUrl(template, identifier) {
    return typeof template === "string" && template.includes("{id}") ? publicUrl(template.replaceAll("{id}", encodeURIComponent(identifier))) : null;
}

const normalize = address => getAddress(address).toLowerCase();
const field = (object, path) => path.split(".").reduce((value, key) => value?.[key], object);

async function loadCatalog(source, {request = fetch} = {}) {
    const endpoint = new URL(source.url);
    const {itemsField, addressField, cursorField, cursorParameter} = source;
    if(!itemsField || !addressField || Boolean(cursorField) !== Boolean(cursorParameter)) {
        throw Error("Invalid asset catalog field or pagination configuration");
    }
    const name = source.name || "Asset catalog";
    const catalogAddresses = new Set(), cursors = new Set();
    let cursor = "", pages = 0;
    do {
        if(++pages > 100) throw Error(`${name} exceeded 100 pages`);
        const url = new URL(endpoint);
        for(const [key, value] of Object.entries(source.query ?? {})) url.searchParams.set(key, String(value));
        if(cursor) url.searchParams.set(cursorParameter, cursor);
        log(`${name}: requesting page ${pages}`);
        const response = await request(url, {headers: {accept: "application/json"}, signal: AbortSignal.timeout(15000)})
            .catch(error => { throw Error(`${name}: request failed on page ${pages}`, {cause: error}); });
        if(!response.ok) throw Error(`${name}: HTTP ${response.status} on page ${pages}`);
        const payload = await response.json();
        const items = field(payload, itemsField);
        if(!Array.isArray(items)) throw Error(`${name}: invalid asset list on page ${pages}`);
        for(const item of items) {
            const address = normalize(field(item, addressField));
            if(source.addressPrefix && !address.startsWith(source.addressPrefix.toLowerCase())) {
                throw Error(`${name}: unexpected address ${address} on page ${pages}`);
            }
            catalogAddresses.add(address);
        }
        cursor = cursorField ? field(payload, cursorField) ?? "" : "";
        if(typeof cursor !== "string" || cursors.has(cursor)) throw Error(`${name}: invalid or repeated pagination cursor`);
        if(cursor) cursors.add(cursor);
        log(`${name}: page ${pages} returned ${items.length} rows, ${catalogAddresses.size} unique addresses so far`);
    } while(cursor);

    if(!catalogAddresses.size) throw Error(`${name}: no assets returned`);
    return {
        addresses: [...catalogAddresses].sort(),
        catalog: {name, source: endpoint.origin + endpoint.pathname, fetchedAt: new Date().toISOString(), pages}
    };
}

const poolType = "tuple(address market,address factory,address manager,bytes32 poolId,address token0,address token1,uint24 fee,int24 spacing,uint160 price,uint128 liquidity,uint256 balance0,uint256 balance1,bool hasBalances)";
const metadataAbi = new Interface([
    "function name() view returns (string)", "function symbol() view returns (string)",
    "function decimals() view returns (uint8)", "function totalSupply() view returns (uint256)"
]);
const multicall = new Interface([
    "function aggregate3(tuple(address target,bool allowFailure,bytes callData)[] calls) payable returns (tuple(bool success,bytes returnData)[])"
]);
const metadataFields = ["name", "symbol", "decimals", "totalSupply"];
const priceFeed = new Interface([
    "function decimals() view returns (uint8)",
    "function latestRoundData() view returns (uint80 roundId, int256 answer, uint256 startedAt, uint256 updatedAt, uint80 answeredInRound)"
]);
const balancePolicyAbi = new Interface([
    "function getOrSet() returns (string metadata, tuple(address factory,uint8 kind)[] sources, uint256[] tiers, uint8 pageSize, uint128 minimumTVLInStable, uint32 minimumHoldingDuration, uint64 replacementMarginPercentage)",
    "function performance() view returns (address)",
    "function minPoolBalance() view returns (uint128)",
    "function minHoldingHours() view returns (uint32)",
    "function replacementBps() view returns (uint16)"
]);
const legacyBalancePolicyAbi = new Interface([
    "function getOrSet() returns (string metadata, tuple(address factory,uint8 kind)[] sources, uint256[] tiers, uint8 pageSize, uint128 minimumTVLInStable, uint64 legacyTolerance, uint32 minimumHoldingDuration, uint64 replacementMarginPercentage)"
]);
const observationAbi = new Interface([
    "function observations(address treasury,address market) view returns (uint128 averageTVL,uint64 feeRate,uint40 measuredAt,bool mature,bool feeValid,uint256 growth0,uint256 growth1)"
]);
const log = message => console.log(`[treasury-scan] ${message}`);
const warn = message => console.warn(`[treasury-scan] ${message}`);
const errorMessage = error => String(error.message ?? error).replace(/https?:\/\/\S+/gi, "<URL>");
const elapsed = start => `${((Date.now() - start) / 1000).toFixed(1)}s`;

async function readAssetMetadata(addresses, call, configuration) {
    const assets = {};
    if(addresses.includes(ZeroAddress)) {
        assets[ZeroAddress] = {name: "Native asset", decimals: 18, ...configuration.nativeAsset, totalSupply: null};
    }
    const contracts = addresses.filter(address => address !== ZeroAddress);
    const multicallAddress = configuration.multicallAddress ? getAddress(configuration.multicallAddress) : null;
    const start = Date.now();
    let failed = 0;
    log(`Reading token metadata for ${contracts.length} contracts via ${multicallAddress ? "configured multicall" : "individual calls"}`);
    for(let i = 0; i < contracts.length; i += 16) {
        const batch = contracts.slice(i, i + 16);
        const requests = batch.flatMap(target => metadataFields.map(field => ({
            target, field, callData: metadataAbi.encodeFunctionData(field), allowFailure: true
        })));
        let results;
        if(multicallAddress) {
            try {
                const data = await call(multicall.encodeFunctionData("aggregate3", [requests]), multicallAddress);
                [results] = multicall.decodeFunctionResult("aggregate3", data);
                if(results.length !== requests.length) throw Error("Unexpected metadata result count");
            } catch(error) {
                if(error.rateLimited) throw error;
                warn(`Metadata batch ${i / 16 + 1}: multicall failed, using individual calls (${errorMessage(error)})`);
                results = null;
            }
        }
        if(!results) {
            results = [];
            for(let j = 0; j < requests.length; j += 8) {
                results.push(...await Promise.all(requests.slice(j, j + 8).map(async ({target, callData}) => {
                    try { return {success: true, returnData: await call(callData, target)}; }
                    catch(error) { if(error.rateLimited) throw error; return {success: false}; }
                })));
            }
        }
        requests.forEach(({target, field}, index) => {
            const result = results[index];
            let value = null;
            if(result.success) {
                try {
                    [value] = metadataAbi.decodeFunctionResult(field, result.returnData);
                    if(field === "decimals") value = Number(value);
                    if(field === "totalSupply") value = String(value);
                } catch { value = null; }
            }
            if(value === null) failed++;
            (assets[target] ??= {})[field] = value;
        });
        log(`Metadata batch ${i / 16 + 1}/${Math.ceil(contracts.length / 16)}: ${Math.min(i + 16, contracts.length)}/${contracts.length} contracts processed`);
    }
    log(`Metadata completed in ${elapsed(start)}; ${failed} unavailable fields`);
    return assets;
}

async function scanTreasury({rpc, knowledge, chainId, block, engineAddress, catalog, sharedStableRank, concurrency = 3}) {
    const start = Date.now();
    const configuration = knowledge.TREASURY_SCAN ?? {};
    const treasury = knowledge.TREASURY;
    const quoteAddresses = (treasury?.stablecoins ?? []).map(normalize);
    if(!quoteAddresses.length) throw Error("TREASURY.stablecoins requires at least one reference stablecoin");
    if(!Number.isInteger(concurrency) || concurrency < 1) throw Error("Scan concurrency must be a positive integer");
    log(`Chain ${chainId}, block ${block}; ${quoteAddresses.length} reference stablecoin(s): ${quoteAddresses.join(", ")}`);
    const tokens = (treasury.tokens ?? []).map(normalize);
    if(!tokens.length) throw Error("TREASURY.tokens requires at least one scan target");
    if(tokens.includes(ZeroAddress) || quoteAddresses.includes(ZeroAddress)) {
        throw Error("TREASURY.stablecoins and TREASURY.tokens cannot contain the zero address");
    }
    if(new Set(tokens).size !== tokens.length || new Set(quoteAddresses).size !== quoteAddresses.length) {
        throw Error("TREASURY.tokens and TREASURY.stablecoins must each contain unique addresses");
    }
    const wrappedNative = normalize(knowledge.WETH_TOKEN_ADDRESS);
    log(`Scan targets: ${tokens.length} unique assets, up to ${concurrency} batches in parallel`);
    const blockTag = "0x" + BigInt(block).toString(16);
    const call = (data, to, gas) => rpc("eth_call", [{data, ...(to ? {to} : {}), ...(gas ? {gas} : {})}, blockTag]);
    const engineSettings = knowledge.POOL_ENGINE;
    const configuredEngine = engineAddress ?? engineSettings?.address;
    const engine = configuredEngine ? getAddress(configuredEngine) : ZeroAddress;
    const venues = new Map((engineSettings?.sources ?? [])
        .filter(source => source.name).map(({factory, name}) => [factory.toLowerCase(), name]));
    const assets = await readAssetMetadata([...new Set([...quoteAddresses, ...tokens, ZeroAddress])], call, configuration);
    const accountingStablecoin = normalize(knowledge.STABLECOIN_TOKEN_ADDRESS ?? quoteAddresses[0]);
    const reportQuote = quoteAddresses.includes(accountingStablecoin) ? accountingStablecoin : quoteAddresses[0];
    const alternatives = quoteAddresses.filter(quote => quote !== reportQuote);
    const quoteRates = sharedStableRank ? await readTreasuryQuoteRates(sharedStableRank.manager, call, assets, reportQuote, alternatives) :
        await readQuoteRates({rpc, call, blockTag, assets, reportQuote, alternatives, feeds: configuration.usdPriceFeeds});
    const balancePolicy = await readBalancePolicy({call, engine, engineSettings, knowledge, reportQuote});
    const {minimumTVLInStable} = readConfiguredBalancePolicy(treasury, engineSettings);
    const maxPools = treasury.maxPools ?? [];
    if(!Array.isArray(maxPools) || maxPools.length > tokens.length ||
        maxPools.some(value => !/^\d+$/.test(String(value)) || BigInt(value) > MaxUint256)) {
        throw Error("TREASURY.maxPools requires at most one unsigned integer per token");
    }
    if(minimumTVLInStable < 0n) {
        throw Error("Invalid TREASURY.minimumTVLInStable");
    }
    const filterDefaults = {minimumTVLInStable, maxPools: maxPools.map(String), tokenCount: tokens.length};
    const combined = Object.fromEntries(tokens.map((address, tokenIndex) => [address, {pools: [], tokenIndex}]));
    for(const quote of quoteAddresses) {
        const quoteTokens = tokens.filter(address => address !== quote && (!sharedStableRank ||
            chooseTreasuryQuote(address, quote, reportQuote, quoteAddresses,
                sharedStableRank.tokens.includes(address) ? sharedStableRank.tokens : tokens) === quote));
        if(!quoteTokens.length) continue;
        const quoteName = assets[quote]?.symbol || quote;
        log(`${quoteName}: starting at block ${block}`);
        const {records} = await scanQuote({call, engine, quote, quoteName, lensCode, tokens: quoteTokens, wrappedNative, venues, links: configuration.links, concurrency});
        for(const address of quoteTokens) {
            const entry = records[address];
            const merged = combined[address];
            merged.pools.push(...entry.pools);
            if(entry.error) merged.error = [merged.error, `${quoteName}: ${entry.error}`].filter(Boolean).join(" | ");
        }
    }
    const scanErrors = Object.values(combined).filter(item => item.error).length;
    const report = restrictReport({
        chainId, block: String(block), quote: reportQuote, wrappedNative, referenceStablecoins: quoteAddresses, quoteRates, balancePolicy, filterDefaults,
        engine: engine === ZeroAddress ? null : engine,
        catalog, catalogAdditions: knowledge.catalogAdditions, links: configuration.links, tokens: combined, assets,
        generatedAt: new Date().toISOString(), schemaVersion: 1
    });
    await readV4Principal({report, call, principalCode, concurrency});
    if(scanErrors) throw Error(`Scan incomplete: ${scanErrors} assets could not be scanned`);
    return report;
}

async function readV4Principal({report, call, principalCode, concurrency}) {
    const pools = Object.values(report.tokens).flatMap(entry => entry.pools).filter(pool => pool.manager !== ZeroAddress);
    let measured = 0;
    log(`TVL: measuring ${pools.length} active Uniswap v4 and Infinity CL pools at the scan block`);
    let next = 0;
    await Promise.all(Array.from({length: concurrency}, async () => {
        while(next < pools.length) {
            const pool = pools[next++];
            try {
                const args = coder.encode(["address", "bytes32", "int24"], [pool.manager, pool.poolId, pool.spacing]);
                const [measurement] = coder.decode(["tuple(bool complete,uint160 price,uint256 amount0,uint256 amount1,uint16 words,uint16 ticks)"],
                    await call(principalCode + args.slice(2), undefined, "0x1000000"));
                if(measurement.complete && measurement.price === pool.price) {
                    pool.principal = {amount0: measurement.amount0, amount1: measurement.amount1};
                    pool.measurement = "admission-reader";
                }
            } catch(error) {
                if(error.rateLimited) throw error;
            }
            if(!pool.principal) {
                try {
                    pool.principal = await readV4Pages(pool, call);
                    pool.measurement = "paged-reader";
                } catch(error) {
                    if(error.rateLimited) throw error;
                    pool.measurementError = errorMessage(error);
                    warn(`TVL unavailable for ${pool.poolId}: ${pool.measurementError}`);
                }
            }
            if(pool.principal) measured++;
        }
    }));
    log(`TVL: ${measured}/${pools.length} Uniswap v4 and Infinity CL pools measured`);
}

const principalState = "tuple(uint160 price,uint160 previousPrice,int24 tick,int24 previousTick,uint128 liquidity,uint128 reportedLiquidity,uint128 measuredLiquidity,uint256 amount0,uint256 amount1,uint16 ticks)";
async function readV4Pages(pool, call) {
    const spacing = BigInt(pool.spacing);
    const first = (-887272n / spacing) >> 8n;
    const last = (887272n / spacing) >> 8n;
    let state = Array(10).fill(0n);
    for(let start = first; start <= last;) {
        let count = last - start + 1n;
        if(count > 128n) count = 128n;
        for(;;) {
            const args = coder.encode(["address", "bytes32", "int24", "int256", "uint16", principalState],
                [pool.manager, pool.poolId, spacing, start, count, state]);
            try {
                [state] = coder.decode([principalState], await call(pageCode + args.slice(2), undefined, "0x1000000"));
                start += count;
                break;
            } catch(error) {
                if(error.rateLimited || count === 1n) throw error;
                count /= 2n;
            }
        }
    }
    if(state.price !== pool.price || state.liquidity !== 0n || state.measuredLiquidity !== state.reportedLiquidity) {
        throw Error("Tick reconstruction does not match the recorded pool state");
    }
    return {amount0: state.amount0, amount1: state.amount1};
}

async function readBalancePolicy({call, engine, engineSettings, knowledge, reportQuote}) {
    const stablecoin = normalize(knowledge.STABLECOIN_TOKEN_ADDRESS ?? reportQuote);
    let {minimumTVLInStable, minimumHoldingSeconds, replacementMarginPercentage} =
        readConfiguredBalancePolicy(knowledge.TREASURY, engineSettings);
    let source = "Chain configuration";
    let legacyTolerance = 0n, performance = null, instantaneous = false;
    if(engine !== ZeroAddress) {
        const read = async name => balancePolicyAbi.decodeFunctionResult(name, await call(balancePolicyAbi.encodeFunctionData(name), engine))[0];
        let currentLayout = false;
        try {
            const data = await call(balancePolicyAbi.encodeFunctionData("getOrSet"), engine);
            const words = BigInt(data.slice(0, 66)) / 32n;
            currentLayout = words === 7n;
            const abi = words === 8n ? legacyBalancePolicyAbi : balancePolicyAbi;
            if(words !== BigInt(abi.getFunction("getOrSet").outputs.length)) throw Error("Unsupported PoolEngine settings");
            const settings = abi.decodeFunctionResult("getOrSet", data);
            ({minimumTVLInStable, replacementMarginPercentage} = settings);
            const fields = JSON.parse(settings.metadata).returns;
            instantaneous = words === 7n && fields.some(field => field.name === "minimumTVLInStable" && field.description?.includes("Pool limit does not change the minimum."));
            if(words === 8n) legacyTolerance = settings.legacyTolerance;
            else if(!instantaneous) {
                performance = normalize(await read("performance"));
                if(performance === ZeroAddress) throw Error("Missing on-chain MarketPerformance");
            }
            const usesSeconds = fields.some(field => field.name === "minimumHoldingSeconds");
            minimumHoldingSeconds = Number(settings.minimumHoldingDuration) * (usesSeconds ? 1 : 3600);
            source = "PoolEngine at the scan block";
        } catch(error) {
            if(currentLayout) throw Error("Cannot verify the current PoolEngine performance policy", {cause: error});
            try {
                const [minimum, hours, marginBps] = await Promise.all(["minPoolBalance", "minHoldingHours", "replacementBps"].map(read));
                [minimumTVLInStable, legacyTolerance, minimumHoldingSeconds, replacementMarginPercentage] =
                    [minimum, 0n, Number(hours) * 3600, marginBps * 10n ** 14n];
                source = "PoolEngine at the scan block";
            } catch(error) {
                warn(`Unable to read the PoolEngine balance policy: ${errorMessage(error)}`);
            }
        }
    }
    if(minimumTVLInStable <= 0n) return null;
    const scale = 10n ** 18n;
    if(!Number.isSafeInteger(minimumHoldingSeconds) || minimumHoldingSeconds < 0 ||
        legacyTolerance < 0n || legacyTolerance > scale || replacementMarginPercentage < 0n || replacementMarginPercentage > scale) {
        throw Error("Invalid Treasury balance policy");
    }
    const minimum = minimumTVLInStable - minimumTVLInStable * legacyTolerance / scale;
    const immediateFloor = minimum * (scale - replacementMarginPercentage) / scale;
    log(`TVL policy: nominal minimum ${formatUnits(minimumTVLInStable, 18)}, effective minimum ${formatUnits(minimum, 18)}, immediate floor ${formatUnits(immediateFloor, 18)}, holding period ${minimumHoldingSeconds}s (${source})`);
    return {
        stablecoin, minimum: String(minimum), immediateFloor: String(immediateFloor), source,
        minimumTVLInStable: String(minimumTVLInStable), ...(instantaneous ? {instantaneous: true} : performance ? {performance} : {legacyTolerance: String(legacyTolerance)}),
        minimumHoldingSeconds, replacementMarginPercentage: String(replacementMarginPercentage)
    };
}

async function scanQuote({call, engine, quote, quoteName, lensCode, tokens, wrappedNative, venues, links, concurrency}) {
    const records = Object.fromEntries(tokens.map(address => [address, {pools: []}]));
    const scan = async (addresses, offset = 0, limit = MaxUint256) => {
        const args = coder.encode(["address", "address", "address[]", "uint256", "uint256"], [engine, quote, addresses, offset, limit]);
        const rows = coder.decode([poolType + "[][]"], await call(lensCode + args.slice(2)))[0];
        if(rows.length !== addresses.length) throw Error("Unexpected result count");
        return rows;
    };

    let completed = 0;
    async function batch(addresses, label) {
        let rows;
        try {
            rows = await scan(addresses);
        } catch(error) {
            if(error.rateLimited) throw error;
            if(addresses.length > 1) {
                const half = addresses.length >> 1;
                warn(`${label}: splitting ${addresses.length} assets after a failed call (${errorMessage(error)})`);
                await batch(addresses.slice(0, half), label);
                await batch(addresses.slice(half), label);
                return;
            }
            try {
                const pages = [];
                const size = 20;
                for(let offset = 0; ; offset += size) {
                    const [page] = await scan(addresses, offset, size);
                    pages.push(...page);
                    if(page.length < size) break;
                }
                rows = [pages];
            } catch(failure) {
                if(failure.rateLimited) throw failure;
                records[addresses[0]].error = errorMessage(failure);
                warn(`${label}: ${addresses[0]} failed (${records[addresses[0]].error})`);
                return;
            }
        }

        for(const [index, address] of addresses.entries()) {
            const entry = records[address];
            const found = new Map();
            for(const row of rows[index]) {
                const pool = row.toObject();
                for(const key of ["market", "factory", "manager", "token0", "token1"]) pool[key] = pool[key].toLowerCase();
                const target = pool.token0 === quote ? pool.token1 : pool.token1 === quote ? pool.token0 : null;
                if(target !== address && !(target === ZeroAddress && address === wrappedNative && pool.manager !== ZeroAddress)) continue;
                pool.quote = quote;
                if(venues.has(pool.factory)) pool.protocol = venues.get(pool.factory);
                if(!pool.hasBalances) pool.balance0 = pool.balance1 = null;
                const isV4 = pool.manager !== ZeroAddress;
                const id = isV4 ? pool.manager + ":" + pool.poolId : pool.market;
                if(found.has(id) && pool.market === ZeroAddress) continue;
                const marketUrl = addressUrl(links?.market?.url, isV4 ? pool.poolId : pool.market);
                if(marketUrl) pool.marketUrl = marketUrl;
                found.set(id, pool);
            }
            entry.pools = [...found.values()];
            completed++;
        }
    }

    await scan([]);
    const batches = [];
    for(let i = 0; i < tokens.length; i += 8) batches.push(tokens.slice(i, i + 8));
    log(`${quoteName}: preflight passed; ${batches.length} batches of up to 8 assets`);
    let next = 0;
    await Promise.all(Array.from({length: concurrency}, async () => {
        while(next < batches.length) {
            const index = next++;
            const begin = Date.now();
            const label = `${quoteName} batch ${index + 1}/${batches.length}`;
            await batch(batches[index], label);
            log(`${label}: completed in ${elapsed(begin)}; ${completed}/${tokens.length} assets scanned successfully`);
        }
    }));

    log(`${quoteName}: completed with ${tokens.length - completed} failed asset scans`);
    return {records};
}

async function readQuoteRates({rpc, call, blockTag, assets, reportQuote, alternatives, feeds = {}}) {
    if(!alternatives.length) return {};
    const configured = new Map(Object.entries(feeds).map(([asset, feed]) => [normalize(asset), feed]));
    const timestamp = configured.size ? rpc("eth_getBlockByNumber", [blockTag, false])
        .then(block => block?.timestamp == null ? null : BigInt(block.timestamp))
        .catch(error => {
            warn(`Unable to read the scan block timestamp: ${errorMessage(error)}`);
            return null;
        }) : Promise.resolve(null);
    const symbol = asset => assets[asset]?.symbol || asset;
    const readFeed = async asset => {
        try {
            const feed = configured.get(asset);
            if(!feed) throw Error("USD price feed is not configured");
            const maxAgeSeconds = feed.maxAgeSeconds ?? feed.maxAge;
            if(!Number.isSafeInteger(maxAgeSeconds) || maxAgeSeconds <= 0) throw Error("Invalid maximum feed age");
            const address = getAddress(feed.address);
            const read = async name => priceFeed.decodeFunctionResult(name, await call(priceFeed.encodeFunctionData(name), address));
            const blockTime = await timestamp;
            if(blockTime === null) throw Error("Scan block timestamp is unavailable");
            const [[decimals], round] = await Promise.all([read("decimals"), read("latestRoundData")]);
            if(round.answer <= 0n || round.updatedAt === 0n || round.updatedAt > blockTime ||
                blockTime - round.updatedAt > BigInt(maxAgeSeconds)) throw Error("Invalid or stale USD price");
            return {address, answer: round.answer, scale: 10n ** decimals, updatedAt: round.updatedAt};
        } catch(error) {
            warn(`${symbol(asset)}: ${errorMessage(error)}`);
            return null;
        }
    };
    const [primary, ...otherFeeds] = await Promise.all([reportQuote, ...alternatives].map(readFeed));
    return Object.fromEntries(alternatives.map((asset, index) => {
        const other = otherFeeds[index];
        const pair = `${symbol(asset)}/${symbol(reportQuote)}`;
        if(!primary || !other) {
            warn(`${pair}: conversion unavailable; affected values will be unavailable`);
            return [asset, null];
        }
        log(`${pair}: conversion from USD price feeds ${other.address} and ${primary.address}`);
        return [asset, {numerator: other.answer * primary.scale, denominator: primary.answer * other.scale,
            feeds: [other, primary].map(({address, updatedAt}) => ({address, updatedAt}))}];
    }));
}

async function readTreasuryQuoteRates(manager, call, assets, reportQuote, alternatives) {
    const entries = await Promise.all(alternatives.map(async quote => {
        const amount = 10n ** BigInt(assets[quote].decimals);
        const outputUnit = 10n ** BigInt(assets[reportQuote].decimals);
        const data = await call(treasuryAbi.encodeFunctionData("quotePortfolio", [quote, reportQuote, [amount, 0n, 0n]]), manager);
        const [available, values] = treasuryAbi.decodeFunctionResult("quotePortfolio", data);
        return [quote, available && values[0] !== 0n ? {numerator: values[0], denominator: outputUnit} : null];
    }));
    return Object.fromEntries(entries);
}

function valuePool(pool, report) {
    const quote = pool.quote ?? report.quote;
    const rate = quote === report.quote ? {numerator: 1n, denominator: 1n} : report.quoteRates?.[quote];
    if(!rate) return {price: null, total: null};
    const quoteIs0 = pool.token0 === quote;
    const base = quoteIs0 ? pool.token1 : pool.token0;
    const quoteDecimals = report.assets[quote]?.decimals;
    if(quoteDecimals == null) return {price: null, total: null};
    const baseDecimals = report.assets[base]?.decimals;
    const square = BigInt(pool.price) ** 2n;
    const numerator = quoteIs0 ? q192 : square;
    const denominator = quoteIs0 ? square : q192;
    const rateNumerator = BigInt(rate.numerator);
    const rateDenominator = BigInt(rate.denominator);
    const price = baseDecimals == null ? null : 10n ** BigInt(baseDecimals) * numerator * scale * rateNumerator /
        (denominator * 10n ** BigInt(quoteDecimals) * rateDenominator);
    const amounts = pool.manager !== ZeroAddress ? pool.principal :
        pool.hasBalances ? {amount0: pool.balance0, amount1: pool.balance1} : null;
    if(!amounts || quoteDecimals > 18 || pool.token0 === pool.token1 ||
        (!quoteIs0 && pool.token1 !== quote)) return {price, total: null};

    // Same units and rounding as MarketDepth.quotePoolBalances before FX conversion.
    const unit = 10n ** (18n - BigInt(quoteDecimals));
    const quoteAmount = BigInt(quoteIs0 ? amounts.amount0 : amounts.amount1) * unit;
    const baseAmount = BigInt(quoteIs0 ? amounts.amount1 : amounts.amount0) * unit;
    const baseValue = baseAmount * numerator / denominator;
    const total = quoteAmount + baseValue;
    if(baseAmount > MaxUint256 || total > MaxUint256) return {price, total: null};
    const convert = value => value * rateNumerator / rateDenominator;
    return {price, total: convert(total), token0: convert(quoteIs0 ? quoteAmount : baseValue),
        token1: convert(quoteIs0 ? baseValue : quoteAmount)};
}

function attachTreasuryValuation(report, ethPrice) {
    if (!Number.isFinite(ethPrice) || ethPrice <= 0) throw Error("ETH price unavailable at the scan block");
    report.valuation = {currency: report.quote, ethPrice};
    for (const entry of Object.values(report.tokens)) {
        for (const pool of entry.pools) {
            pool.symbol0 = report.assets[pool.token0]?.symbol;
            pool.symbol1 = report.assets[pool.token1]?.symbol;
            if (!pool.symbol0 || !pool.symbol1) throw Error("Missing ticker for Treasury pool " + pool.market);
            const values = valuePool(pool, report);
            pool.valuation = {price: values.price?.toString() ?? null,
                balance0: values.token0?.toString() ?? null, balance1: values.token1?.toString() ?? null};
        }
    }
    return report;
}

function restrictReport(report) {
    const tokens = {};
    const requiredAssets = new Set([report.quote, ...(report.referenceStablecoins ?? []), report.balancePolicy?.stablecoin,
        ...(report.catalogAdditions ?? [])]);
    const counts = {tokens: 0, pools: 0, errors: 0};
    for (const [address, entry] of Object.entries(report.tokens)) {
        const pools = entry.pools.filter(pool => BigInt(pool.price) > 0n && BigInt(pool.liquidity) > 0n);
        if (!pools.length) continue;
        for (const pool of pools) {
            requiredAssets.add(pool.token0);
            requiredAssets.add(pool.token1);
        }
        requiredAssets.add(address);
        tokens[address] = {...entry, pools};
        counts.tokens++;
        counts.pools += pools.length;
        if (entry.error) counts.errors++;
    }
    const assets = Object.fromEntries(Object.entries(report.assets).filter(([address]) => requiredAssets.has(address)));
    const catalog = report.catalog && {name: report.catalog.name, source: report.catalog.source,
        fetchedAt: report.catalog.fetchedAt, pages: report.catalog.pages};
    return {...report, scope: "Active pools across configured reference stablecoins, valued in the primary stablecoin at the scan block",
        catalog, tokens, assets, counts};
}

const treasuryAbi = new Interface([
    "function code() view returns (address)",
    "function quotePortfolio(address input, address output, uint256[3] amounts) view returns (bool available, uint256[3] values)",
    "function getOrSet()",
    "function supportedTokens() view returns (address[])",
    "function poolInfo() view returns (address[] markets, address[] pairs)",
    "function marketState(address market) view returns (tuple(address referenceMarket,uint64 checkedAt,uint64 shortfallSince,uint64 outsideSince,uint64 policyRevision,uint64 reserved,uint160 spotPrice,uint128 tvl,uint8 state))",
    "function source(address factory) view returns (tuple(address factory,uint8 kind,string name))",
    "function poolTokens(address pool) view returns (address token0,address token1)",
    "function poolBalanceValues(address market,address stablecoin) view returns (bool,uint256,uint256)",
    "function marketRankingForToken(address token) view returns (tuple(address market,uint256 balance)[] pools,uint256 minimum)",
    "function marketRanking(address stablecoin,address token) view returns (tuple(address market,uint256 balance)[] pools,uint256 minimum)"
]);

async function readTreasury(call, manager) {
    const read = async (target, method, args = []) => treasuryAbi.decodeFunctionResult(method,
        await call(treasuryAbi.encodeFunctionData(method, args), target));
    const [code] = await read(manager, "code");
    const settings = await call(treasuryAbi.encodeFunctionData("getOrSet"), code);
    const deltaConfiguration = JSON.parse(coder.decode(["string"], settings)[0]).returns.some(field => field.name === "tokensToAdd");
    const decoded = coder.decode(deltaConfiguration ? ["string", "address[]", "address[]", "address[]", "uint256[]", "bytes"] : ["string", "address[]", "address[]", "uint256[]", "bytes"], settings);
    const stables = decoded[1];
    const tokens = deltaConfiguration ? (await read(code, "supportedTokens"))[0] : decoded[2];
    const maxPools = decoded[deltaConfiguration ? 4 : 3];
    const engine = decoded[deltaConfiguration ? 5 : 4];
    const [markets, pairs] = await read(code, "poolInfo");
    const sharedStableRank = await read(code, "marketRankingForToken", [ZeroAddress]).then(() => true, error => {
        if(error.reverted || error.code === "BAD_DATA") return false;
        throw error;
    });
    const config = await call(balancePolicyAbi.encodeFunctionData("getOrSet"), engine);
    const [, sources, tiers, pageSize] = coder.decode(["string", "tuple(address factory,uint8 kind)[]", "uint256[]", "uint8"], config);
    const named = await Promise.all(sources.map(async ({factory, kind}) => {
        const [source] = await read(engine, "source", [factory]).catch(() => [{}]);
        return {factory, kind, name: source.name};
    }));
    return {read, code, engine, named, tiers, pageSize, stables: stables.map(normalize), tokens: tokens.map(normalize), maxPools: maxPools.map(String), markets, pairs, sharedStableRank};
}

function compareRanking(offchain, onchain) {
    const records = new Map(onchain.map(row => [normalize(row.market), row]));
    const independent = new Set(offchain.filter(row => row.market !== ZeroAddress).map(row => row.market));
    const differences = [];
    for(const pool of offchain) {
        const comparison = {market: pool.market, poolId: pool.poolId, scanTVL: pool.balance, engineTVL: null};
        const other = records.get(pool.market);
        if(pool.market === ZeroAddress) differences.push({...comparison, reason: "unregistered-wrapper"});
        else if(!other) differences.push({...comparison, reason: "scan-only"});
        else if(pool.balance === null || BigInt(pool.balance) !== other.balance) {
            differences.push({...comparison, engineTVL: other.balance, reason: pool.balance === null ? "scan-unmeasured" : "tvl-difference"});
        }
    }
    for(const [market, pool] of records) {
        if(!independent.has(market)) differences.push({market, scanTVL: null, engineTVL: pool.balance, reason: "engine-only"});
    }
    const scanOrder = offchain.filter(row => row.balance !== null && records.has(row.market)).map(row => row.market);
    const comparable = new Set(scanOrder);
    const engineOrder = onchain.map(row => normalize(row.market)).filter(market => comparable.has(market));
    if(scanOrder.some((market, i) => market !== engineOrder[i])) differences.push({reason: "ranking-order", scanOrder, engineOrder});
    return differences;
}

async function readPoolEngineRankings(report, configured, tokens, readPerformance = async () => undefined) {
    const checks = configured.stables.flatMap(quote => tokens.filter(token => token !== quote && (!configured.sharedStableRank ||
        chooseTreasuryQuote(token, quote, report.quote, configured.stables,
            configured.tokens.includes(token) ? configured.tokens : tokens) === quote)).map(token => ({quote, token})));
    const results = new Array(checks.length);
    const retry = [];
    const rosterTokens = new Set(configured.tokens);
    const combined = new Map();
    const loadShared = token => {
        if(!combined.has(token)) {
            const known = new Map((report.tokens[token]?.pools ?? []).map(pool => [normalize(pool.market), pool]));
            combined.set(token, configured.read(configured.code, "marketRankingForToken", [token]).then(async ([ranked, minimum]) => [
                await Promise.all(ranked.map(async (row, index) => {
                    if(known.has(normalize(row.market))) return {market: row.market, balance: row.balance, quote: known.get(normalize(row.market)).quote, rank: index + 1};
                    const pair = await configured.read(configured.engine, "poolTokens", [row.market]);
                    return {market: row.market, balance: row.balance, quote: pair.map(normalize).find(address => address !== token),
                        rank: index + 1};
                })), minimum
            ]).catch(error => { combined.delete(token); throw error; }));
        }
        return combined.get(token);
    };
    async function readRanking(index, canRetry) {
        const {quote, token} = checks[index];
        const normalized = configured.sharedStableRank && rosterTokens.has(token);
        try {
            const [markets, minimum] = normalized ? await loadShared(token) : await configured.read(configured.engine, "marketRanking", [quote, token]);
            const ranked = normalized ? markets.filter(row => row.quote === quote) : markets;
            results[index] = {quote, token, normalized, minimum, engineCount: ranked.length,
                ranked: await Promise.all(ranked.map(async ({market, balance, rank}) => ({
                    market: normalize(market), balance, rank, performance: await readPerformance(market)
                })))};
        } catch(error) {
            if(error.rateLimited) throw error;
            if(canRetry && !error.reverted && !error.gasLimited) retry.push(index);
            results[index] = {quote, token, normalized, engineCount: null, error: errorMessage(error)};
        }
    }
    let cursor = 0, completed = 0;
    await Promise.all(Array.from({length: 4}, async () => {
        while(cursor < checks.length) {
            await readRanking(cursor++, true);
            if(++completed % 100 === 0 || completed === checks.length) {
                log("PoolEngine ranking progress: " + completed + "/" + checks.length);
            }
        }
    }));
    for(const index of retry) await readRanking(index, false);
    return {checkedPairs: results.length, failedPairs: results.filter(row => row.engineCount === null).length, results};
}

function performanceReader(call, treasury, history) {
    const observations = new Map();
    return async market => {
        if(!history || !market || normalize(market) === ZeroAddress) return undefined;
        market = normalize(market);
        if(!observations.has(market)) {
            observations.set(market, (async () => {
                const data = await call(observationAbi.encodeFunctionData("observations", [treasury, market]), history);
                const [averageTVL, feeRate, measuredAt, mature, feeValid] = observationAbi.decodeFunctionResult("observations", data);
                return {averageTVL, feeRate, measuredAt, mature, feeValid};
            })().catch(error => { observations.delete(market); throw error; }));
        }
        return observations.get(market);
    };
}

async function runChain(rpc, chainId, directory) {
    const settings = configurations[chainId];
    const network = networks[chainId];
    const blockTag = process.env.POOL_SCAN_BLOCK ? "0x" + BigInt(process.env.POOL_SCAN_BLOCK).toString(16) :
        await rpc("eth_blockNumber", []);
    const block = Number(blockTag);
    const call = async (data, to) => {
        try {
            return await rpc("eth_call", [{to, data}, blockTag]);
        } catch(error) {
            const code = error.rpcCode == null ? "" : `, RPC code ${error.rpcCode}`;
            error.message += ` (eth_call ${data.slice(0, 10)} on ${to} at block ${block}${code})`;
            throw error;
        }
    };
    const [configured, catalog] = await Promise.all([
        readTreasury(call, network.managerAddress),
        loadCatalog(settings.TREASURY_SCAN.catalog)
    ]);
    const stablecoin = normalize(network.positionFallbackTokenAddress ?? configured.stables[0]);
    const catalogAdditions = catalog.addresses.filter(token => !configured.tokens.includes(token));
    const tokens = [...configured.tokens, ...catalogAdditions];
    const knowledge = {...settings, STABLECOIN_TOKEN_ADDRESS: stablecoin, catalogAdditions,
        POOL_ENGINE: {sources: configured.named, tiers: configured.tiers, pageSize: configured.pageSize},
        TREASURY: {stablecoins: configured.stables, tokens, maxPools: configured.maxPools}};
    const sharedStableRank = configured.sharedStableRank ? {manager: network.managerAddress, tokens: configured.tokens} : null;
    const report = await scanTreasury({rpc, knowledge, chainId, block, engineAddress: configured.engine, catalog: catalog.catalog, sharedStableRank});
    report.sharedStableRank = configured.sharedStableRank;
    report.ammSources = configured.named;
    report.filterDefaults.minimumTVLInStable = report.balancePolicy?.minimumTVLInStable ?? "0";
    for(const entry of Object.values(report.tokens)) {
        for(const pool of entry.pools) pool.tvl = valuePool(pool, report).total;
    }
    const conversion = new Interface(["function convert(address,address,uint256,address) returns(uint256)"]);
    const encoded = conversion.encodeFunctionData("convert", [ZeroAddress, ZeroAddress, scale, report.quote]);
    const [ethValue] = conversion.decodeFunctionResult("convert", await rpc("eth_call", [{from: ZeroAddress, to: network.managerAddress, data: encoded}, blockTag]));
    attachTreasuryValuation(report, Number(ethValue) / 10 ** Number(report.assets[report.quote].decimals));
    report.counts.poolsWithoutTvl = Object.values(report.tokens).flatMap(entry => entry.pools).filter(pool => pool.tvl == null).length;
    const readPerformance = performanceReader(call, configured.code, report.balancePolicy?.performance);
    if(report.balancePolicy?.performance) {
        const header = await rpc("eth_getBlockByNumber", [blockTag, false]);
        report.observedAt = Number(BigInt(header.timestamp));
        const byMarket = new Map();
        const pools = Object.values(report.tokens).flatMap(entry => entry.pools);
        for(const pool of pools) if(pool.market && pool.market !== ZeroAddress) {
            if(!byMarket.has(pool.market)) byMarket.set(pool.market, []);
            byMarket.get(pool.market).push(pool);
        }
        const entries = Array.from(byMarket);
        for(let i = 0; i < entries.length; i += 16) await Promise.all(entries.slice(i, i + 16).map(async ([market, rows]) => {
            const observation = await readPerformance(market);
            for(const pool of rows) pool.performance = observation;
        }));
    }
    const roster = await Promise.all(configured.markets.map(async (address, index) => {
        const market = normalize(address);
        if(market === ZeroAddress) return null;
        const [token0, token1] = configured.pairs.slice(index * 2, index * 2 + 2).map(normalize);
        const quote = configured.sharedStableRank ? chooseTreasuryQuote(token0, token1, stablecoin, configured.stables, configured.tokens) : stablecoin;
        const token = token0 === quote ? token1 : token1 === quote ? token0 : null;
        const [[state], balances, performance] = await Promise.all([
            configured.read(configured.code, "marketState", [market]),
            quote && configured.read(configured.engine, "poolBalanceValues", [market, quote]).catch(() => null),
            readPerformance(market)
        ]);
        const scanned = report.tokens[token]?.pools.find(pool => pool.market === market);
        const scanTvl = scanned?.tvl;
        const rate = report.quoteRates?.[quote];
        const currentTvl = balances?.[0] ? (quote === stablecoin ? balances[1] + balances[2] :
            rate?.denominator && BigInt(rate.denominator) > 0n ? (balances[1] + balances[2]) * BigInt(rate.numerator) / BigInt(rate.denominator) : null) : null;
        return {market, token, token0, token1, quote, state: Number(state.state), performance,
            checkedAt: state.checkedAt, shortfallSince: state.shortfallSince, recordedTVL: state.checkedAt ? state.tvl : null,
            engineTVL: currentTvl,
            tvl: currentTvl ?? scanTvl ?? (!report.balancePolicy?.instantaneous && !report.balancePolicy?.performance && configured.sharedStableRank && state.checkedAt ? state.tvl : null)};
    }));
    const activeRoster = roster.filter(Boolean);
    report.filterInputs = {configuredTokens: configured.tokens, roster: activeRoster};
    report.engineRankings = await readPoolEngineRankings(report, configured, tokens, readPerformance);
    log("PoolEngine rankings: " + report.engineRankings.checkedPairs + " pairs, " + report.engineRankings.failedPairs + " failed");
    const file = path.join(directory, "data", "treasury-scan", String(chainId), "latest.json");
    await writeJson(file, report,
        (_, value) => typeof value === "bigint" ? value.toString() : value);
    log("Saved " + file + " at block " + block + " with " + report.counts.pools + " pools");
}

async function run(directory = process.argv[2]) {
    if(!directory) throw Error("An output directory is required");
    const minIntervalMs = Number(process.env.TREASURY_RPC_MIN_INTERVAL_MS || 250);
    if(!Number.isSafeInteger(minIntervalMs) || minIntervalMs < 1 || minIntervalMs > 3000) {
        throw Error("TREASURY_RPC_MIN_INTERVAL_MS must be between 1 and 3000");
    }
    const {chains} = await discoverNetworkRpcs(process.env.CHAIN_RPC_URLS);
    for(const chainId of Object.keys(configurations).map(Number)) {
        const connection = chains.get(chainId);
        if(!connection || !networks[chainId]) throw Error("No RPC or frontend configuration for chain " + chainId);
        const rpc = createRpc(connection.url, AbortSignal.timeout(45 * 60 * 1000), {minIntervalMs});
        await runChain(rpc.one, chainId, directory);
    }
}

if(require.main === module) run().catch(error => {
    console.error(errorMessage(error));
    process.exitCode = 1;
});
module.exports = {runChain, compareTreasury, compareRanking, readBalancePolicy, performanceReader, readPoolEngineRankings, attachTreasuryValuation};

