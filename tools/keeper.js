var {Interface, AbiCoder, Wallet, ZeroAddress, keccak256, parseUnits, toQuantity} = require('ethers');
var {join, resolve} = require('node:path');
var {setTimeout: sleep} = require('node:timers/promises');
var {readJson, writeJson} = require('./json-files');
var {createRpc, discoverNetworkRpcs} = require('./rpc');
var {recordTransaction} = require('./keeper-timeline');
var {networks, keeper} = require('../data/context.json');

var method = 'x7';
var manager = new Interface(['function x7(uint256[][]) returns (int256[][])']);
var coder = AbiCoder.defaultAbiCoder();
var gasLimit = 16777216n, gasCap = parseUnits('0.025', 'gwei'), wait = 3000, receiptWaitMs = 205000;
var amount = value => typeof value === 'string' && /^0x[\da-f]+$/i.test(value) ? BigInt(value).toString() : null;

function marketWeekend(date) {
    if (rosterWindowOffset(date) < 3600000) return false;
    var local = zone => Object.fromEntries(new Intl.DateTimeFormat('en-US', {timeZone: zone, weekday: 'short', hour: 'numeric', hourCycle: 'h23'}).formatToParts(date).map(part => [part.type, part.value]));
    var ny = local('America/New_York');
    if (ny.weekday === 'Fri') return Number(ny.hour) >= 20;
    if (ny.weekday === 'Sat') return true;
    if (ny.weekday !== 'Sun') return false;
    var tokyo = local('Asia/Tokyo');
    return tokyo.weekday !== 'Mon' || Number(tokyo.hour) < 9;
}

function rosterWindowOffset(date) {
    return (date.getTime() + 262800000) % 604800000;
}

function callArgs(to, from, indices) {
    return {to, from, data: manager.encodeFunctionData(method, [indices])};
}

function revertedWork(error) {
    if (!error.reverted || !error.revertData) return;
    try {
        var [rows] = coder.decode(['int256[][]'], error.revertData);
        if (rows.length === 4 && rows.some(row => row.includes(-1n)) &&
            coder.encode(['int256[][]'], [rows]).toLowerCase() === error.revertData.toLowerCase()) return rows;
    } catch {
        return;
    }
}

async function readWork(rpc, to) {
    var rows;
    try {
        var encoded = await rpc.one('eth_call', [callArgs(to, ZeroAddress, []), 'latest']);
        [rows] = coder.decode(['int256[][]'], encoded);
        if (rows.length !== 4 || coder.encode(['int256[][]'], [rows]).toLowerCase() !== encoded.toLowerCase()) {
            throw Error('Invalid Manager work response');
        }
    } catch (error) {
        rows = revertedWork(error);
        if (!rows) throw error;
    }
    return rows.map(row => [...new Set(row.filter(index => index >= 0n).map(String))]);
}

function errorDetails(error) {
    return {
        rpcMethod: error.rpcMethod,
        httpStatus: Number.isInteger(error.httpStatus) ? error.httpStatus : undefined,
        kind: error.gasLimited ? 'gas-limit' : error.reverted ? 'contract-revert' : ['AbortError', 'TimeoutError'].includes(error.name) ? error.name : undefined,
        revertDataBytes: error.reverted && error.revertData ? (error.revertData.length - 2) / 2 : undefined,
        code: ['BAD_DATA', 'BUFFER_OVERRUN', 'INVALID_ARGUMENT', 'CALL_EXCEPTION'].includes(error.code) ? error.code : undefined
    };
}

async function confirmWork(rpc, to, from, indices, log, pause) {
    var {readAndPerformTries, readAndPerformTryWaitSeconds} = keeper;
    if (!Number.isSafeInteger(readAndPerformTries) || readAndPerformTries < 1 ||
        !Number.isFinite(readAndPerformTryWaitSeconds) || readAndPerformTryWaitSeconds < 0) {
        throw Error('Invalid keeper confirmation settings in data/context.json');
    }
    var batch = indices.map(row => [...row]);
    var failure;
    while (batch.some(row => row.length)) {
        var args = callArgs(to, from, batch);
        try {
            for (var attempt = 0; attempt <= readAndPerformTries; attempt++) {
                if (attempt) await pause(readAndPerformTryWaitSeconds * 1000);
                var encoded = await rpc.one('eth_call', [{...args, gas: toQuantity(gasLimit)}, 'latest']);
                if (manager.decodeFunctionResult(method, encoded)[0].length !== batch.length) {
                    throw Error('Invalid Manager simulation response');
                }
                await log({type: 'simulation', method, indices: batch, attempt});
            }
            return {args, batch};
        } catch (error) {
            if (!error.gasLimited && !error.reverted) throw error;
            failure = error;
            await log({type: error.gasLimited ? 'simulation-gas-limited' : 'simulation-reverted', method, indices: batch, attempt, ...errorDetails(error)});
            batch.findLast(row => row.length).pop();
        }
    }
    throw Error('No Manager work passed simulation', {cause: failure});
}

function loadSigners(keys) {
    if (!keys?.trim()) throw Error('KEEPER_PRIVATE_KEYS is required.');
    return keys.split(',').map((value, index) => {
        var key = /^(?:0x)?([\da-f]{64})$/i.exec(value.trim());
        var message = 'Invalid KEEPER_PRIVATE_KEYS entry at position ' + (index + 1) + '. Expected a valid 64-character hexadecimal private key, with or without 0x.';
        if (!key) throw Error(message);
        try {
            return new Wallet('0x' + key[1]);
        } catch {
            throw Error(message);
        }
    });
}

function receiptRecord(receipt, to, pending) {
    if (receipt.transactionHash?.toLowerCase() !== pending.hash.toLowerCase() || receipt.to?.toLowerCase() !== to.toLowerCase()) throw Error('Unexpected transaction receipt');
    var gasUsed = amount(receipt.gasUsed), gasPrice = amount(receipt.effectiveGasPrice || receipt.gasPrice), l1Fee = amount(receipt.l1Fee);
    if (receipt.status !== '0x0' && receipt.status !== '0x1') throw Error('Missing receipt status');
    return {type: 'transaction', method: pending.method, indices: pending.indices, dropped: pending.dropped, hash: pending.hash,
        blockNumber: amount(receipt.blockNumber), status: amount(receipt.status), gasUsed, effectiveGasPrice: gasPrice, l1Fee,
        l1GasUsed: amount(receipt.l1GasUsed), l1GasPrice: amount(receipt.l1GasPrice),
        fee: gasUsed !== null && gasPrice !== null ? (BigInt(gasUsed) * BigInt(gasPrice) + BigInt(l1Fee || 0)).toString() : null};
}

async function runChain({rpc, chainId, outputRoot, runId, signer, signal, pause = ms => sleep(ms, undefined, {signal})}) {
    if (!signer) throw Error('Keeper signer is required.');
    var to = networks[chainId].managerAddress;
    var directory = join(outputRoot, 'data', 'keeper', String(chainId));
    var runFile = join(directory, 'runs', runId + '.json'), stateFile = join(directory, 'state.json');
    var report = [];
    var log = async record => {
        var event = {time: new Date().toISOString(), ...record};
        var {logs, events, ...summary} = event;
        if (logs) summary.logCount = logs.length;
        if (events) summary.events = events.map(item => item.name);
        console.log('Keeper [' + chainId + '] ' + JSON.stringify(summary));
        if (['start', 'read', 'deferred', 'transaction', 'error', 'end'].includes(event.type)) {
            report.push(event);
            await writeJson(runFile, report);
        }
    };
    var state = await readJson(stateFile) || {};
    if (state.chainId !== undefined && (state.chainId !== chainId || state.signer !== signer.address)) throw Error('Keeper state identity changed');
    state.chainId = chainId;
    state.signer = signer.address;
    var save = () => writeJson(stateFile, state);
    await log({type: 'start', chainId, mode: 'live'});
    var activeMethod;
    var savingTimeline = false;
    var receiptDeadline;
    try {
        while (!signal.aborted) {
            activeMethod = undefined;
            var [nonce, pending] = await Promise.all(['latest', 'pending'].map(tag => rpc.one('eth_getTransactionCount', [signer.address, tag]).then(BigInt)));
            await log({type: 'nonce-check', latest: nonce.toString(), pending: pending.toString()});
            if (state.pending) {
                var transaction = state.pending;
                var receipt = await rpc.one('eth_getTransactionReceipt', [transaction.hash]);
                if (receipt) {
                    var record = receiptRecord(receipt, to, transaction);
                    savingTimeline = true;
                    var archived = await recordTransaction({rpc, manager: to, receipt, record, directory, chainId, runId});
                    savingTimeline = false;
                    await log({...record, time: archived.time});
                    delete state.pending;
                    receiptDeadline = undefined;
                    await save();
                    if (record.status !== '1') throw Error('Keeper transaction reverted');
                    continue;
                }
                if (nonce > BigInt(transaction.nonce)) {
                    await log({type: 'nonce-consumed', hash: transaction.hash, nonce: transaction.nonce});
                    delete state.pending;
                    receiptDeadline = undefined;
                    await save();
                    continue;
                }
                await log({type: 'awaiting-receipt', hash: transaction.hash});
                receiptDeadline ??= Date.now() + receiptWaitMs;
                var timeLeft = receiptDeadline - Date.now();
                if (timeLeft <= 0) return;
                await pause(Math.min(wait, timeLeft));
                continue;
            }
            if (state.nextPollAt > Date.now() && rosterWindowOffset(new Date()) >= 3600000) {
                await log({type: 'sleep', seconds: Math.ceil((state.nextPollAt - Date.now()) / 1000)});
                return;
            }
            if (nonce !== pending) {
                await log({type: 'pending-nonce'});
                return;
            }
            activeMethod = method;
            var indices = await readWork(rpc, to);
            await log({type: 'read', method, indices: [], eligible: indices, marketRow: 0, poolRow: 2});
            if (indices.some(row => row.length)) {
                var work = await confirmWork(rpc, to, signer.address, indices, log, pause);
                var gasPrice = BigInt(await rpc.one('eth_gasPrice', []));
                await log({type: 'gas-price', method, gasPrice: gasPrice.toString(), cap: gasCap.toString()});
                if (gasPrice <= 0n || gasPrice > gasCap) {
                    await log({type: 'deferred', method, reason: 'gas-cap', gasPrice: gasPrice.toString()});
                    return;
                }
                if (BigInt(await rpc.one('eth_getTransactionCount', [signer.address, 'pending'])) !== nonce) throw Error('Keeper nonce changed before send');
                var raw = await signer.signTransaction({type: 0, chainId, to, nonce: Number(nonce), data: work.args.data, gasLimit, gasPrice});
                var hash = keccak256(raw);
                signal.throwIfAborted();
                state.pending = {hash, nonce: nonce.toString(), method, indices: work.batch,
                    dropped: indices.map((row, i) => row.filter(id => !work.batch[i].includes(id)))};
                delete state.nextPollAt;
                await save();
                await log({type: 'submitting', method, hash, indices: work.batch});
                if (signal.aborted) {
                    delete state.pending;
                    await save();
                    await log({type: 'aborted-before-submit', hash});
                    return;
                }
                var acceptedHash = await rpc.one('eth_sendRawTransaction', [raw]);
                if (typeof acceptedHash !== 'string' || acceptedHash.toLowerCase() !== hash.toLowerCase()) throw Error('Unexpected submitted hash');
                await log({type: 'submitted', method, hash});
                continue;
            }
            var now = new Date();
            if (marketWeekend(now)) {
                var delay = Math.min(3000000, 604800000 - rosterWindowOffset(now));
                state.nextPollAt = now.getTime() + delay;
                await log({type: 'sleep', seconds: Math.ceil(delay / 1000)});
                await save();
            }
            return;
        }
    } catch (error) {
        if (!signal.aborted) {
            await log({type: 'error', reason: savingTimeline ? 'timeline-write-failed' :
                state.pending ? 'submission-or-receipt-unconfirmed' : 'keeper-cycle-failed',
                method: activeMethod, ...errorDetails(error)});
            throw error;
        }
    } finally {
        await log({type: 'end', pending: state.pending?.hash || null});
    }
}

async function runKeeper({urls, outputRoot, runId, privateKeys, signal = new AbortController().signal}) {
    if (!/^[1-9]\d*-[1-9]\d*$/.test(runId)) throw Error('Invalid keeper run identifier.');
    var signers = loadSigners(privateKeys);
    console.log('Keeper: starting run ' + runId + ' in live mode.');
    var {chains, failed, rpcCount} = await discoverNetworkRpcs(urls);
    if (signers.length !== 1 && signers.length !== rpcCount) {
        throw Error('KEEPER_PRIVATE_KEYS must contain one key for all chains or one key per RPC URL in the same order.');
    }
    await Promise.all([...chains].map(async ([chainId, entry]) => {
        if (!entry) return;
        if (!networks[chainId]?.managerAddress) {
            console.error('Keeper [' + chainId + ']: Manager not configured.');
            failed = true;
            return;
        }
        try {
            var signer = signers.length === 1 ? signers[0] : signers[entry.position];
            await runChain({rpc: createRpc(entry.url, signal, true), chainId, outputRoot, runId, signer, signal});
        } catch {
            console.error('Keeper [' + chainId + ']: execution failed; inspect structured logs.');
            failed = true;
        }
    }));
    console.log('Keeper: run ' + runId + (failed ? ' finished with errors.' : ' completed.'));
    return failed;
}

if (require.main === module) {
    var [target, runId, ...extraArgs] = process.argv.slice(2);
    if (!target || !runId || extraArgs.length) {
        console.error('Usage: node keeper.js <output directory> <run ID>-<attempt>');
        process.exitCode = 1;
    } else {
        runKeeper({urls: process.env.CHAIN_RPC_URLS, outputRoot: resolve(target), runId,
            privateKeys: process.env.KEEPER_PRIVATE_KEYS}).then(failed => {
            if (failed) process.exitCode = 1;
        }).catch(error => {
            console.error(error.message);
            process.exitCode = 1;
        });
    }
}

module.exports = {runKeeper, runChain};
