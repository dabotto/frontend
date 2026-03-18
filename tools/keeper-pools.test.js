const test = require('node:test');
const assert = require('node:assert/strict');
const {readFileSync, mkdtempSync} = require('node:fs');
const {join} = require('node:path');
const {tmpdir} = require('node:os');
const {runInNewContext} = require('node:vm');
const {Interface} = require('ethers');
const {treasuryEvents} = require('./keeper-events');
const {recordTransaction} = require('./keeper-timeline');
const addr = digit => '0x' + digit.repeat(40);
const manager = addr('1'), treasury = addr('2'), pool = addr('3'), factory = addr('4');
const token0 = addr('5'), token1 = addr('6');
const hash = '0x' + 'a'.repeat(64);
const abi = new Interface([
    'function code() view returns (address)',
    'function poolInfo() view returns (address[],address[])',
    'function synopsisRebalance() view returns (uint256,uint32,(address,int24,uint256,(int24,int24)[])[])',
    'function portfolioPricingConfiguration() view returns (address[],address)',
    'function source(address) view returns ((address,uint8,string))',
    'function factory() view returns (address)',
    'function symbol() view returns (string)',
    'function decimals() view returns (uint8)'
]);

test('archive keeps tick and timer even without range changes and isolates missing metadata', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'keeper-test-'));
    const record = {indices: [[],[],[pool],[]], hash, status: '1', blockNumber: '10', gasUsed: '100', fee: '1000'};
    const receipt = {transactionHash: hash, to: manager, blockNumber: '0xa', blockHash: hash, transactionIndex: '0x0',
        logs: [['PoolTimerChanged', [pool, 0, 100]], ['PoolSynced', [pool, 7, token0, token1, 0, 1, 0, 2, 3]],
            ['AllocationDeferred', [addr('7'), '0x']]].map(([event, args], i) => ({
            ...treasuryEvents.encodeEventLog(treasuryEvents.getEvent(event), args), address: treasury, logIndex: '0x' + i
        }))};
    const rpc = {one: async (method, [arg, tag]) => {
        if (method === 'eth_getBlockByNumber') return {hash, timestamp:'0x64', parentHash: hash};
        assert.ok(['0x9','0xa'].includes(tag));
        const fn = abi.getFunction(arg.data.slice(0,10));
        if (!fn || arg.to === addr('7')) throw Error('unavailable');
        return abi.encodeFunctionResult(fn, {
            code: [treasury], poolInfo: [[pool], [token0,token1]], factory: [factory],
            portfolioPricingConfiguration: [[],addr('8')], source:[[factory,1,'Example DEX']],
            symbol:[arg.to === token0 ? 'ETH' : 'USDC'], decimals:[6],
            synopsisRebalance: [100, 10, [[pool, tag === '0x9' ? 8 : 10, tag === '0x9' ? 0 : 100, [[0,10]]]]]
        }[fn.name]);
    }};
    const entry = await recordTransaction({rpc, manager, receipt, record, directory, chainId: 8453, runId:'test'});
    const [move, partial] = entry.diagnostics.poolMoves;
    assert.equal(move.scope, 'block-boundary');
    assert.equal(move.factoryName, 'Example DEX');
    assert.equal(move.symbol1, 'USDC');
    assert.equal(move.before.tick, 8);
    assert.equal(move.after.outsideSince, '100');
    assert.deepEqual(move.actions.map(a => a.name), ['PoolTimerChanged','PoolSynced']);
    assert.equal(move.actions[1].action, 'narrow');
    assert.equal(partial.factory, undefined);
    assert.equal(partial.actions[0].name, 'AllocationDeferred');
    const detail = JSON.parse(readFileSync(join(directory, 'timeline', entry.detail)));
    assert.equal(detail.state.positions.changes.length, 0);
});

test('receipt observations isolate pools, pending work and timers from other trades in the block', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'keeper-test-'));
    const record = {indices: [[],[],[pool],[]], hash, status: '1', blockNumber: '10', gasUsed: '100', fee: '1000'};
    const other = addr('7'), huge = 2n ** 120n;
    const logs = [
        ['PoolRangeSnapshot', [pool, false, -20, 50, 30, [[0, 10, huge], [-25, 0, 0]]]],
        ['PoolRangeSnapshot', [other, false, 10, 0, 30, [[0, 10, 3]]]],
        ['PoolTimerChanged', [other, 0, 100]],
        ['PoolWorkPending', [other, 2]],
        ['PoolTimerChanged', [pool, 50, 0]],
        ['PoolRangeSnapshot', [pool, true, -18, 0, 30, [[-30, -10, huge], [0, 10, 7]]]],
        ['PoolSynced', [pool, 2, token0, token1, 0, 0, 0, 2, 3]],
        ['PoolRangeSnapshot', [pool, true, 55, 0, 30, []], factory]
    ].map(([event, args, address = treasury], i) => ({
        ...treasuryEvents.encodeEventLog(treasuryEvents.getEvent(event), args), address, logIndex: '0x' + i
    }));
    const receipt = {transactionHash: hash, to: manager, blockNumber: '0xa', blockHash: hash, transactionIndex: '0x0', logs};
    const rpc = {one: async (method, [arg]) => {
        if (method === 'eth_getBlockByNumber') return {hash, timestamp:'0x64', parentHash: hash};
        const fn = abi.getFunction(arg.data.slice(0,10));
        if (fn?.name === 'code') return abi.encodeFunctionResult(fn, [treasury]);
        if (fn?.name === 'synopsisRebalance') return abi.encodeFunctionResult(fn, [100, 1, [[pool, 800, 0, [[10,20]]]]]);
        throw Error('unavailable');
    }};
    const entry = await recordTransaction({rpc, manager, receipt, record, directory, chainId: 8453, runId:'test'});
    const [move, pending] = entry.diagnostics.poolMoves;
    assert.equal(move.scope, 'transaction');
    assert.equal(move.before.tick, -20);
    assert.deepEqual(move.before.ranges, [{lower:0, upper:10, liquidity:String(huge)}]);
    assert.equal(move.after.tick, -18);
    assert.equal(move.after.ranges.length, 2);
    assert.deepEqual(move.actions.map(a => a.name), ['PoolTimerChanged','PoolSynced']);
    assert.equal(pending.scope, 'transaction');
    assert.equal(pending.before.outsideSince, '0');
    assert.equal(pending.after.outsideSince, '100');
    assert.equal(pending.actions[1].action, 'rebalance');
    assert.equal(entry.diagnostics.events.PoolRangeSnapshot, undefined);
});

test('legacy numeric actions, upper-exclusive ticks, pool grouping, search and status', () => {
    const path = join(__dirname, '../spa/components/KeeperTimeline.jsx');
    const jsx = readFileSync(path,'utf8').replace('return React.createClass({',
        'return {legacyMoves, byPool, snapshot, eventText}; React.createClass({');
    const {code} = require('../assets/plugins/react/babel.min').transform(jsx, {presets:['react']});
    const {legacyMoves, byPool, snapshot, eventText} = runInNewContext(code + ';KeeperTimeline');
    const events = [{name:'PoolSynced', market:pool, token0, token1, action:'7'},
        {name:'PoolWorkDeferred',market:factory}, {name:'PoolSwap',market:pool}];
    const moves = legacyMoves({events});
    assert.equal(moves.length,2);
    assert.equal(eventText({name:'PoolWorkPending', action:'rebalance'}), 'Rebalance pending');
    assert.equal(moves[0].actions.length,2);
    assert.equal(eventText(events[0]), 'Position range narrowed');
    assert.equal(eventText({...events[0],action:'3'}), 'Position closed');
    assert.equal(eventText({name:'PoolTimerChanged', outsideSince:'0'}), 'Range timer cleared');
    assert.equal(snapshot({ranges:[{lower:0, upper:10}],tick:10}).inside,false);
    assert.equal(snapshot({ranges:[{lower:0, upper:10}],tick:0}).inside,true);
    assert.equal(snapshot({ranges:[{lower:0, upper:10}]}).known,false);
    const tx = {hash,status:'confirmed',diagnostics:{poolMoves:moves}};
    assert.equal(byPool([tx,{...tx,hash:'other'},{...tx,status:'reverted'}],{},pool)[0].items.length,2);
    assert.equal(byPool([tx],{},'','','attention')[0].key,factory);
    assert.equal(byPool([tx],{},'','','swaps').length,1);
});

test('historical lookup checks block and chain and reads both boundaries', async () => {
    const path = join(__dirname, '../spa/components/KeeperTimeline.jsx');
    const jsx = readFileSync(path,'utf8').replace('return React.createClass({',
        'return historicalMove; React.createClass({');
    const {code} = require('../assets/plugins/react/babel.min').transform(jsx, {presets:['react']});
    global.self = global;
    require('../assets/plugins/web3.min.js');
    const tags = new Set();
    const fetch = async (_, options) => {
        const {method, params:[target, tag]} = JSON.parse(options.body);
        let result;
        if (method === 'eth_chainId') result = '0x2105';
        else if (method === 'eth_getBlockByNumber') result = {hash};
        else {
            tags.add(tag);
            const fn = abi.getFunction(target.data.slice(0,10));
            result = abi.encodeFunctionResult(fn, {
                code:[treasury], portfolioPricingConfiguration:[[],addr('8')], factory:[factory],
                source:[[factory,1,'Example DEX']], symbol:['TEST'], decimals:[18],
                synopsisRebalance:[100, 10, [[pool, tag === '0x9' ? -2 : 8, 0, [[0,10]]]]]
            }[fn.name]);
        }
        return {ok:true,json:async () => ({result})};
    };
    const lookup = runInNewContext(code + ';KeeperTimeline', {fetch, window:{web3util:new global.Web3Browser()}});
    const tx = {blockHash:hash,blockNumber:'10'}, network = {id:8453,managerAddress:manager};
    const move = await lookup(network,tx,{market:pool,token0,token1});
    assert.equal(move.factoryName,'Example DEX');
    assert.equal(move.before.tick,-2);
    assert.equal(move.after.tick,8);
    assert.equal(move.decimals0,18);
    const exact = await lookup(network, tx, {...move, scope:'transaction', before:null, after:{tick:29}});
    assert.equal(exact.before, null);
    assert.equal(exact.after.tick, 29);
    assert.deepEqual([...tags],['0x9','0xa']);
    await assert.rejects(lookup({...network,id:1},tx,{market:pool}), /Block mismatch/);
    await assert.rejects(lookup(network,{...tx,blockHash:'0x'}, {market:pool}), /Block mismatch/);
});
function pricingHelpers(fetch, readReferenceConversion, component = false) {
    const synopsis = readFileSync(join(__dirname,'../spa/components/PositionStatusSynopsis.jsx'),'utf8');
    const timeline = readFileSync(join(__dirname,'../spa/components/KeeperTimeline.jsx'),'utf8');
    const jsx = synopsis.slice(0, synopsis.indexOf('var PositionStatusSynopsis')) + (component ? timeline :
        timeline.replace('return React.createClass({','return {feeMoney, comparison, feeTotal, readPrices, poolPrices, rangeView, snapshot, rangePrices, stateRangePrices, priced, positionBalanceView}; React.createClass({'));
    const {code} = require('../assets/plugins/react/babel.min').transform(jsx, {presets:['react']});
    global.self = global;
    require('../assets/plugins/web3.min.js');
    const React = {createClass:spec => spec, createElement:(type, props, ...children) => ({type, props, children})};
    return runInNewContext(code + ';KeeperTimeline', {fetch, readReferenceConversion, React, AbortController, setTimeout, clearTimeout, PositionRangeChart: "PositionRangeChart",
        getEtherscanAddress: path => '/' + path, window:{web3util:new global.Web3Browser()}});
}

test('Keeper shares the Positions balances card and multiplies both sides independently', () => {
    const {positionBalanceView} = pricingHelpers();
    const stable = addr('8'), reference = {address: addr('9'), symbol: 'EURC'};
    const move = {token0, token1, symbol0: 'cbBTC', symbol1: 'USDC', positionBalances: {
        currency: stable, decimals: 6,
        before: {amount0: '1234560000', amount1: '340000', source: 'receipt-tick'},
        after: {amount0: '0', amount1: '0', source: 'empty'}
    }};
    const before = positionBalanceView(move, 'before', reference, 2);
    assert.deepEqual(Array.from(before.props.amounts), ['2,469.12', '0.68']);
    assert.equal(before.props.approximate, true);
    const empty = positionBalanceView(move, 'after', {address: stable, symbol: 'USDC'});
    assert.deepEqual(Array.from(empty.props.amounts), ['0.00', '0.00']);
    assert.equal(positionBalanceView(move, 'before', reference).props.amounts, undefined);
    assert.equal(before.type(before.props).props.className, 'pos-pair-balances');
});

test('stored stablecoin prices use a reference multiplier without historical RPC reads', async () => {
    const calls = [];
    const {readPrices, feeTotal} = pricingHelpers(() => { throw Error('Unexpected historical RPC read'); },
        async (network, currency, reference) => { calls.push([network.id, currency, reference.address]); return 2; });
    const network = {id: 8453};
    const reference = {address: factory, decimals: 6, symbol: 'EUR'};
    const tx = {valuation: {currency: token0, ethPrice: 1500}};
    const move = {market: pool, token0, token1, decimals0: 6, decimals1: 6,
        valuation: {anchor: 0, anchorPrice: 1, sqrtPriceX96: String(1n << 96n), tokenPrices: [1, 1], ticks: {0: 1.25}}};
    const quote = await readPrices(network, tx, move, reference);
    assert.equal(quote.tick(0), '2.5 EUR');
    assert.equal(quote.amount('3000000', token1), '6 EUR');
    assert.equal(await feeTotal(network, tx, {entries: [{tx, paid: '1000000000000000'}]}, reference, {aborted: false}), '3 EUR');
    assert.deepEqual(calls, [[8453, token0, factory], [8453, token0, factory]]);
});

test('block-state ticks use their own saved historical valuation even without a transaction pool quote', () => {
    const {stateRangePrices} = pricingHelpers();
    const value = {ranges: [{lower: -10, upper: 10}], valuation: {anchor: 0, ticks: {'-10': 3, 10: 2}}};
    assert.equal(stateRangePrices(value, null, 2, {symbol: 'EURC'}), '4 EURC … 6 EURC');
    assert.equal(stateRangePrices(value, null, null, {symbol: 'EURC'}), 'Price unavailable');
});

test('prices follow the archived pool, token order and decimal scale without changing tick membership', () => {
    const {poolPrices,rangePrices,rangeView,snapshot,priced} = pricingHelpers();
    const ref = {symbol:'USD',address:token0,decimals:6};
    const quote = poolPrices([token0,token1],[6,18],['USD','ABC'],ref,0,1, (1n<<96n)*1000000n);
    assert.equal(quote.amount('2000000',token0),'2 USD');
    assert.equal(quote.amount('3000000000000000000',token1),'3 USD');
    assert.equal(quote.amount('1',manager),'Price unavailable');
    assert.equal(quote.tick(0),'1.0000000e+12 USD');
    const bounds = {lower:0,upper:10};
    assert.equal(rangePrices(bounds,quote),quote.tick(10)+' … '+quote.tick(0));
    const direct = poolPrices([token0,token1],[6,6],['ABC','USD'],ref,1,1, 2n<<96n);
    assert.equal(direct.amount('250000',token0),'1 USD');
    assert.equal(direct.tick(1),'1.0001 USD');
    assert.equal(direct.amount('1',token1),'0.000001 USD');
    for(const [tick,outsideSince,tone] of [[10,'0',' kp-out'],[10,'12',' kp-active'],[0,'12',' kp-in'],[10,undefined,'']]) {
        const side = snapshot({tick,outsideSince,ranges:[bounds]});
        assert.equal(rangeView('Before',side,-1,11,quote).props.className,'kp-side'+tone);
    }
    const key = token => priced({network:{id:1},referenceToken:token},{hash},{market:pool},()=>{}).props.key;
    assert.notEqual(key(ref),key({...ref,address:token1}));
});

test('third currency uses one historical anchor and exact slot0, and rejects other blocks',async () => {
    const calls = [];
    const contract = new Interface(['function convert(address,address,uint256,address) returns(uint256)',
        'function slot0() view returns(uint160,int24,uint16,uint16,uint16,bool)']);
    const {readPrices} = pricingHelpers(async (_, options) => {
        const {method,params} = JSON.parse(options.body);
        let result;
        if(method === 'eth_chainId') result = '0x2105';
        else if(method === 'eth_getBlockByNumber') result = {hash};
        else {
            const [call,tag] = params;
            const fn = contract.parseTransaction(call);
            calls.push([call.to,tag,fn.name,...fn.args]);
            result = contract.encodeFunctionResult(fn.name,fn.name === 'slot0' ? [2n<<96n,123,0,0,0,true] : [1500000]);
        }
        return {ok:true,json:async()=>({result})};
    });
    const network = {id:8453,managerAddress:manager,publicReadRpc:'fixture',positionFallbackTokenAddress:token1};
    const tx = {blockHash:hash,blockNumber:'10'}, move = {market:pool,token0,token1,decimals0:6,decimals1:6};
    const reference = {address:factory,decimals:6,symbol:'EUR'};
    const q = await readPrices(network,tx,move,reference);
    assert.deepEqual(calls,[[manager,'0xa','convert',pool,token1,1000000n,factory],[pool,'0xa','slot0']]);
    assert.equal(q.amount('1000000',token0),'6 EUR');
    assert.equal(q.amount('1000000',token1),'1.5 EUR');
    assert.equal(q.tick(0),'1.5 EUR');
    await assert.rejects(readPrices(network,{...tx,blockHash:'0x'},move,reference),/Block mismatch/);
    await assert.rejects(readPrices({...network,id:1},tx,move,reference),/Block mismatch/);
    assert.equal(calls.length,2);
});

test('fee totals price each block separately and never replace a missing quote with a live price',async () => {
    const tags = [];
    const {feeTotal,readPrices} = pricingHelpers(async (_, options) => {
        const {method,params} = JSON.parse(options.body);
        let result;
        if(method === 'eth_chainId') result = '0x2105';
        else if(method === 'eth_getBlockByNumber') result = {hash};
        else {
            const tag = params[1];
            tags.push(tag);
            if(tag !== '0xc') result = '0x' + ((tag === '0xa' ? 1n : 2n)<<96n).toString(16).padStart(64,'0');
        }
        return {ok:true,json:async()=>({result})};
    });
    const network = {id:8453,publicReadRpc:'fixture'};
    const move = {market:pool,token0,token1,decimals0:6,decimals1:6};
    const reference = {address:token1,decimals:6,symbol:'USD'};
    const entries = [10,11,12].map(blockNumber => ({tx:{blockNumber,blockHash:hash},move,paid:'1000000'}));
    const total = rows => feeTotal(network,null,{token:token0,entries:rows},reference,{aborted:false});
    assert.equal(await total(entries.slice(0,2)),'5 USD');
    assert.deepEqual(tags,['0xa','0xb']);
    assert.equal(await total(entries),'Price unavailable');
    const missing = await readPrices(network,entries[2].tx,move,reference);
    assert.equal(missing.amount('1000000',token0),'Price unavailable');
    assert.equal(missing.amount('1000000',token1),'1 USD');
    assert.equal(missing.tick(0),'1 USD');
    assert.equal(tags.includes('latest'),false);
});

function tokenHelpers(fetch) {
    const source = readFileSync(join(__dirname,'../spa/components/KeeperTimeline.jsx'),'utf8')
        .replace('return React.createClass({','return {metadataStore,refreshLabels,tokenGroups,tokenSelection,selectedToken,currentPools,pageRows}; React.createClass({');
    const {code} = require('../assets/plugins/react/babel.min').transform(source, {presets:['react']});
    const storage = new Map();
    const localStorage = {getItem:key=>storage.get(key) || null, setItem:(key,value)=>storage.set(key,value)};
    global.self = global;
    require('../assets/plugins/web3.min.js');
    return runInNewContext(code+';KeeperTimeline',{localStorage,fetch,window:{web3util:new global.Web3Browser()}});
}

test('metadata is shared across pools, isolated per chain and reused on reload', async () => {
    const {metadataStore,refreshLabels} = tokenHelpers();
    const data = new Map(), storage = {getItem:k=>data.get(k),setItem:(k,v)=>data.set(k,v)};
    const calls = [];
    const live = {pairs:new Map([[pool,[token0,token1]],[addr('7'),[token0,token1]]]),engine:manager,block:100,
        read:async (target,sig) => {
            calls.push([target,sig]);
            return [{'factory()':factory,'source(address)':{factory,name:'Example'},'symbol()':'ABC','name()':'Alpha','decimals()':'6'}[sig]];
        }};
    const initial = metadataStore({id:1},storage);
    initial.observeSymbols({[token0]:"ABC",[token1]:"ABC"},100);
    await refreshLabels(live,initial,{});
    assert.equal(calls.length,5);
    assert.equal(calls.some(([,signature]) => ["symbol()","name()"].includes(signature)),false);
    const cache = metadataStore({id:1},storage);
    await refreshLabels(live,cache,{});
    assert.equal(calls.length,5);
    assert.equal(cache.get('factory',factory).name,'Example');
    assert.equal(cache.get('pool',pool).factory,factory);
    assert.equal(cache.get('token',token0).decimals,6);
    assert.equal(metadataStore({id:2},storage).get('pool',pool),null);
    cache.observe({market:pool,token0,token1,symbol0:'Old',factory:manager},99,'archive');
    assert.equal(cache.get('token',token0).symbol,'ABC');
    assert.equal(cache.get('pool',pool).factory,factory);
    const [key,raw] = [...data][0];
    data.set(key,JSON.stringify(JSON.parse(raw).map(row=>({...row,at:Date.now()-7*86400000}))));
    assert.equal(metadataStore({id:1},storage).get('pool',pool),null);
});

test('metadata survives corrupt storage or quota failures in memory and excludes transaction data', () => {
    const {metadataStore} = tokenHelpers();
    let raw;
    const cache = metadataStore({id:1},{getItem:()=>'{',setItem:(k,v)=>{raw=v;throw Error('quota');}});
    cache.observe({market:pool,token0,token1,symbol0:'ABC',symbol1:'bad\nname',wallet:manager,tick:124,price:42},101,'archive');
    cache.save();
    assert.equal(cache.get('token',token0).symbol,'ABC');
    assert.equal(cache.get('token',token1),null);
    assert.doesNotMatch(raw,/wallet|tick|price/);
});

test('Keeper hides inactive pools by default and recovers missing historical token pairs only once', async () => {
    const timeline = pricingHelpers(undefined, undefined, true);
    const component = {...timeline, props: {network: {id: 8453}}, setState(update) {
        Object.assign(this.state, typeof update === 'function' ? update(this.state) : update);
    }};
    const calls = [];
    component.state = {...component.getInitialState(), loading: false, live: {
        pairs: new Map(), active: new Set(), stable: new Set([token0]), block: 100,
        read: async (target, sig) => {
            calls.push([target, sig]);
            return [{'token0()': token0, 'token1()': token1, 'symbol()': target === token0 ? 'USDC' : 'ABC', 'decimals()': 6}[sig]];
        }
    }};
    const rows = [1, 2].map(n => ({hash: addr(String(n)), status: 'confirmed', time: '2026-10-0' + n,
        diagnostics: {poolMoves: [{market: pool, actions: [{name: 'PoolSynced'}]}]}}));
    const inactiveSwitch = () => component.renderPools(rows).children[0].children.find(node => node.props.role === 'switch');
    assert.equal(inactiveSwitch().props['aria-checked'], false);
    assert.equal(component.groupedPools.groups.length, 0);
    inactiveSwitch().props.onClick();
    assert.equal(inactiveSwitch().props['aria-checked'], true);
    assert.equal(component.groupedPools.groups[0].label, 'Unknown pair');

    component.state.bounds = {from: '2026-10-01', to: '2026-10-02'};
    component.archive = {rows};
    let lookup;
    component.loadHistoricalLabels = rows => lookup = timeline.loadHistoricalLabels.call(component, rows);
    component.componentDidUpdate(component.props, {...component.state, loading: true});
    assert.ok(lookup);
    await lookup;
    await component.loadHistoricalLabels(rows);
    assert.deepEqual(calls.filter(([target]) => target === pool), [[pool, 'token0()'], [pool, 'token1()'], [pool, 'factory()']]);
    component.renderPools(rows);
    const [group] = component.groupedPools.groups;
    assert.equal(group.label, 'ABC');
    assert.equal(group.pools[0].pair, 'USDC / ABC');
    assert.equal(group.pools[0].rank, 2);
    assert.equal(group.transactionCount, 2);
    inactiveSwitch().props.onClick();
    assert.equal(inactiveSwitch().props['aria-checked'], false);
    assert.equal(component.groupedPools.groups.length, 0);
});

test('fee amounts are truncated', () => {
    const {feeMoney} = pricingHelpers();
    const decimal = new Intl.NumberFormat().format(0.1)[1];
    assert.equal(feeMoney(0.0465507184,'EURC'),'0'+decimal+'046 EURC');
    assert.equal(feeMoney(0.0009,'EURC'),'<0'+decimal+'001 EURC');
    assert.equal(feeMoney(0,'EURC'),'0 EURC');
});

test('a single keeper action uses the after snapshot or falls back to the recorded before snapshot', () => {
    const {comparison} = pricingHelpers();
    const before = {tick:2,ranges:[{lower:1,upper:4}],outsideSince:'0'};
    const move = {before,after:{...before,tick:3,outsideSince:'2'},actions:[{name:'PoolTimerChanged'}]};
    const label = view => view.children[0].children[0].children[0];
    assert.equal(label(comparison(move,null)),'Current');
    assert.equal(label(comparison({...move,after:undefined},null)),'Before');
    assert.equal(label(comparison({...move,after:null},null)),'Current');
    move.actions.push({name:'PoolSynced',action:'rebalance'});
    assert.equal(comparison(move,null).props.className,'kp-compare');
});

test('keeper actions are displayed newest first without changing the saved order', () => {
    const timeline = pricingHelpers(undefined, undefined, true);
    const actions = [
        {name:'PoolTimerChanged', outsideSince:'0'},
        {name:'PoolSwap'},
        {name:'LiquidityAllocated'}
    ];
    const view = timeline.moveContent.call({
        state:{}, props:{txLink:()=>null, network:{}}, eventSummary:()=>null
    }, {tx:{hash,time:'2026-12-25T10:00:00Z',blockNumber:'123'}, move:{market:pool,actions}}, {key:pool}, null);
    const list = view.children[1].children[0];
    const labels = Array.from(list.children[0], row => row.children[0].children[0]);
    assert.deepEqual(labels, ['Liquidity allocated', 'Protected swap', 'Range timer cleared']);
    assert.deepEqual(actions.map(action=>action.name), ['PoolTimerChanged','PoolSwap','LiquidityAllocated']);
});

test('Positions renders its tolerance and active bands through the shared range chart', () => {
    const source = ['PositionRangeChart','PositionStatusSynopsis'].map(name=>
        readFileSync(join(__dirname,'../spa/components/'+name+'.jsx'),'utf8')).join('\n')
        .replaceAll('<>','<React.Fragment>').replaceAll('</>','</React.Fragment>');
    const {code} = require('../assets/plugins/react/babel.min').transform(source,{presets:['react']});
    const React = {createClass:spec=>spec,createElement:(type,props,...children)=>({type,props,children})};
    const synopsis = runInNewContext(code+';PositionStatusSynopsis',{React});
    const tree = synopsis.renderPositionChart.call({getStops:()=>[],renderCurrentPrice:()=>null},
        {rebalanceRange:{ranges:[[1,10]],tick:4,startTicks:2,outsideSince:0}});
    const chart = tree.children[0], nodes = chart.type(chart.props).children;
    assert.equal(nodes[1][0].props.className,'pos-rebalance-band');
    assert.equal(nodes[2][0].props.className,'pos-rebalance-active');
    assert.equal(nodes[5].props.className,'pos-rebalance-price');
});

test('token history joins stable pairs by address, preserves venues and deduplicates archived transactions', () => {
    const {tokenGroups,pageRows} = tokenHelpers();
    const stable2 = addr('7'), old = addr('8'), newer = addr('9'), unrelated = addr('a'), empty = addr('b');
    const entry = (market, n, a, b) => ({
        hash:'0x'+String(n).repeat(64),blockNumber:n,time:'2026-10-0'+n+'T12:00:00Z',status:'confirmed',
        diagnostics:{poolMoves:[{market,token0:a,token1:b,symbol0:'X',symbol1:'X',actions:[{name:'PoolSynced'}]}]}
    });
    const items = [entry(pool,1,token0,token1),entry(old,5,token1,stable2),entry(newer,3,token0,token1),
        entry(pool,2,token0,token1),entry(unrelated,4,token0,manager)];
    const rows = pageRows([{items},{items}],{from:'2026-01-01',to:'2026-12-31'},false);
    const live = {stable:new Set([token0,stable2]),pairs:new Map([[empty,[token0,manager]]]),active:new Set([pool,newer])};
    const groups = tokenGroups(rows,{},live,undefined,true);
    assert.deepEqual(Array.from(groups,g=>g.id),[token1,manager]);
    assert.deepEqual(Array.from(groups[0].pools,p=>p.key),[newer,pool,old]);
    assert.deepEqual(Array.from(groups[0].pools[1].items,i=>i.tx.blockNumber),[2,1]);
    assert.equal(groups[1].pools[1].items.length,0);
    assert.equal(tokenGroups(rows,{}, {...live,active:null})[0].rank,1);
    assert.equal(tokenGroups(rows,{}, {...live,stable:new Set()},undefined,true).length,5);
    const activeGroups = tokenGroups(rows,{},live);
    assert.deepEqual(Array.from(activeGroups,g=>g.id),[token1]);
    assert.deepEqual(Array.from(activeGroups[0].pools,p=>p.key),[newer,pool]);
    assert.equal(activeGroups[0].transactionCount,3);
});

test('token order counts each transaction once across pools, then uses activity and recency', () => {
    const {tokenGroups} = tokenHelpers();
    const other = addr('7'), third = addr('8'), fourth = addr('9');
    const move = (market,token1) => ({market,token0,token1,actions:[{name:'PoolSynced'}]});
    const tx = (n,...poolMoves) => ({hash:addr(String(n)),status:'confirmed',time:'2026-10-0'+n,diagnostics:{poolMoves}});
    const rows = [tx(4,move(fourth,factory)),tx(3,move(third,manager)),tx(2,move(pool,token1),move(other,token1))];
    const live = {stable:new Set([token0]),pairs:new Map(),active:new Set([third])};
    assert.deepEqual(Array.from(tokenGroups(rows,{},live,undefined,true),g=>g.id),[manager,factory,token1]);
    rows.push(tx(1,move(other,token1)));
    const groups = tokenGroups(rows,{},live,undefined,true);
    assert.deepEqual(Array.from(groups,g=>g.id),[token1,manager,factory]);
    assert.deepEqual(Array.from(groups,g=>g.transactionCount),[2,1,1]);
});

test('selection persists per chain, with independent exceptions for all and none', () => {
    const {selectedToken,tokenSelection} = tokenHelpers();
    const network = {id:8453};
    tokenSelection(network,{all:true,exceptions:[token0]});
    assert.equal(selectedToken(tokenSelection(network),token0),false);
    assert.equal(selectedToken(tokenSelection(network),token1),true);
    assert.equal(selectedToken(tokenSelection({id:1}),token0),true);
    tokenSelection(network,{all:false,exceptions:[token0,token1]});
    assert.equal(selectedToken(tokenSelection(network),token0),true);
    assert.equal(selectedToken(tokenSelection(network),manager),false);
});

test('current status uses nonempty liquidity ranges at one verified block even outside range', async () => {
    const tags = new Set();
    let fail = false;
    const {currentPools} = tokenHelpers(async (_, options) => {
        const {method,params:[target,tag]} = JSON.parse(options.body);
        let result;
        if(method==='eth_chainId') result='0x2105';
        else if(method==='eth_blockNumber') result='0x20';
        else if(method==='eth_getBlockByNumber') result={hash};
        else {
            tags.add(tag);
            const fn=abi.getFunction(target.data.slice(0,10));
            if(fail && fn.name==='synopsisRebalance') return {ok:false};
            result=abi.encodeFunctionResult(fn,{code:[treasury],poolInfo:[[pool,factory],[token0,token1,token0,token1]],
                portfolioPricingConfiguration:[[token0],manager],synopsisRebalance:[1,30,[[pool,100,1,[[0,10]]],[factory,0,0,[]]]]}[fn.name]);
        }
        return {ok:true,json:async()=>({result})};
    });
    const network={id:8453,publicReadRpc:'fixture',managerAddress:manager};
    const live=await currentPools(network);
    assert.deepEqual([...live.active],[pool]);
    assert.equal(live.pairs.size,2);
    assert.deepEqual([...tags],['0x20']);
    fail=true;
    const incomplete = await currentPools(network);
    assert.equal(incomplete.active,null);
    assert.equal(incomplete.partial,true);
    fail=false;
    assert.equal((await currentPools(network)).partial,false);
});
