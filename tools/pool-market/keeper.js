var {Interface, AbiCoder, Wallet, ZeroAddress, keccak256, parseUnits, toQuantity} = require('ethers');
var {appendFile, mkdir} = require('node:fs/promises');
var {join, resolve} = require('node:path');
var {setTimeout: sleep} = require('node:timers/promises');
var {readJson, writeJson} = require('./discoverPools');
var {createRpc, discoverNetworkRpcs} = require('./rpc');
var {networks} = require('../../data/context.json');

var methods = ['heritage', 'pools', 'accounts'];
var manager = new Interface(methods.map(method => 'function ' + method + '(uint256[]) returns (int256[])'));
var coder = AbiCoder.defaultAbiCoder();
var gasLimit = 16777216n, gasCap = parseUnits('0.025', 'gwei'), wait = 3000;
var hashPattern = /^0x[\da-f]{64}$/i;
var amount = value => typeof value === 'string' && /^0x[\da-f]+$/i.test(value) ? BigInt(value).toString() : null;

function marketWeekend(date) {
    var local = zone => Object.fromEntries(new Intl.DateTimeFormat('en-US', {timeZone: zone, weekday: 'short', hour: 'numeric', hourCycle: 'h23'}).formatToParts(date).map(part => [part.type, part.value]));
    var ny = local('America/New_York');
    if (ny.weekday === 'Fri') return Number(ny.hour) >= 16;
    if (ny.weekday === 'Sat') return true;
    if (ny.weekday !== 'Sun') return false;
    var tokyo = local('Asia/Tokyo');
    return tokyo.weekday !== 'Mon' || Number(tokyo.hour) < 9;
}

function callArgs(to, from, method, indices) {
    return {to, from, data: manager.encodeFunctionData(method, [indices])};
}

async function readWork(rpc, to, from, method, indices = []) {
    var encoded, reverted;
    try {
        encoded = await rpc.one('eth_call', [callArgs(to, from, method, indices), 'latest']);
    } catch (error) {
        if (!error.reverted || !error.revertData) throw error;
        reverted = error;
        encoded = error.revertData;
    }
    var result;
    try {
        [result] = coder.decode(['int256[]'], encoded);
        if (coder.encode(['int256[]'], [result]).toLowerCase() !== encoded.toLowerCase() || !result.length) throw Error('Invalid Manager work response');
    } catch (error) {
        throw reverted || error;
    }
    var allowed = new Set(indices);
    return [...new Set(result.slice(1).filter(index => index >= 0n).map(String))].filter(index => !indices.length || allowed.has(index));
}

function errorDetails(error) {
    return {
        rpcMethod: error.rpcMethod,
        httpStatus: Number.isInteger(error.httpStatus) ? error.httpStatus : undefined,
        kind: error.reverted ? 'contract-revert' : ['AbortError', 'TimeoutError'].includes(error.name) ? error.name : undefined,
        revertDataBytes: error.reverted && error.revertData ? (error.revertData.length - 2) / 2 : undefined,
        code: ['BAD_DATA', 'BUFFER_OVERRUN', 'INVALID_ARGUMENT', 'CALL_EXCEPTION'].includes(error.code) ? error.code : undefined
    };
}

async function readAvailableWork(rpc, to, from, method, indices, log, confirmation) {
    try {
        return await readWork(rpc, to, from, method, indices);
    } catch (error) {
        if (!error.reverted) throw Object.assign(error, {confirmation});
        await log({type: 'deferred', method, indices, confirmation,
            reason: confirmation ? 'confirmation-reverted' : 'discovery-reverted', ...errorDetails(error)});
        return null;
    }
}

async function estimateWork(rpc, to, from, method, indices, pause, log) {
    var batch = [...indices];
    while (batch.length) {
        var args = callArgs(to, from, method, batch);
        try {
            var estimated = 0n;
            for (var i = 0; i < 5; i++) {
                var value = BigInt(await rpc.one('eth_estimateGas', [{...args, gas: toQuantity(gasLimit)}]));
                if (value > estimated) estimated = value;
                await log({type: 'gas-estimate', method, indices: batch, attempt: i + 1, gas: value.toString()});
                await pause(wait);
            }
            if (estimated > 0n && estimated <= gasLimit) return {args, batch, gas: estimated * 12n / 10n < gasLimit ? estimated * 12n / 10n : gasLimit};
        } catch (error) {
            if (!error.reverted) throw error;
            await log({type: 'gas-estimate-reverted', method, indices: batch, ...errorDetails(error)});
        }
        batch.pop();
    }
    return null;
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
    var logs = Array.isArray(receipt.logs) ? receipt.logs.filter(log => log.address?.toLowerCase() === to.toLowerCase())
        .filter(log => Array.isArray(log.topics) && log.topics.every(topic => hashPattern.test(topic)) && /^0x(?:[\da-f]{2})*$/i.test(log.data))
        .map(({topics, data}) => ({topics, data})) : [];
    return {type: 'transaction', method: pending.method, indices: pending.indices, dropped: pending.dropped, hash: pending.hash,
        blockNumber: amount(receipt.blockNumber), status: amount(receipt.status), gasUsed, effectiveGasPrice: gasPrice, l1Fee,
        l1GasUsed: amount(receipt.l1GasUsed), l1GasPrice: amount(receipt.l1GasPrice),
        fee: gasUsed !== null && gasPrice !== null ? (BigInt(gasUsed) * BigInt(gasPrice) + BigInt(l1Fee || 0)).toString() : null, logs};
}

async function runChain({rpc, chainId, outputRoot, runId, signer, signal, pause = ms => sleep(ms, undefined, {signal})}) {
    if (!signer) throw Error('Keeper signer is required.');
    var to = networks[chainId].managerAddress;
    var directory = join(outputRoot, 'data', 'keeper', String(chainId));
    var runs = join(directory, 'runs'), stateFile = join(directory, 'state.json');
    await mkdir(runs, {recursive: true});
    var log = async record => {
        var event = {time: new Date().toISOString(), ...record};
        var {logs, ...summary} = event;
        if (logs) summary.logCount = logs.length;
        console.log('Keeper [' + chainId + '] ' + JSON.stringify(summary));
        await appendFile(join(runs, runId + '.jsonl'), JSON.stringify(event) + '\n');
    };
    var state = await readJson(stateFile) || {};
    if (state.chainId !== undefined && (state.chainId !== chainId || state.signer !== signer.address)) throw Error('Keeper state identity changed');
    state.chainId = chainId;
    state.signer = signer.address;
    var save = () => writeJson(stateFile, state);
    await log({type: 'start', chainId, mode: 'live'});
    var activeMethod;
    try {
        var code = await rpc.one('eth_getCode', [to, 'latest']);
        if (typeof code !== 'string' || !/^0x(?:[\da-f]{2})+$/i.test(code)) throw Error('Manager is unavailable');
        await log({type: 'manager-ready', address: to});
        while (!signal.aborted) {
            activeMethod = undefined;
            var [nonce, pending] = await Promise.all(['latest', 'pending'].map(tag => rpc.one('eth_getTransactionCount', [signer.address, tag]).then(BigInt)));
            await log({type: 'nonce-check', latest: nonce.toString(), pending: pending.toString()});
            if (state.pending) {
                var transaction = state.pending;
                var receipt = await rpc.one('eth_getTransactionReceipt', [transaction.hash]);
                if (receipt) {
                    var record = receiptRecord(receipt, to, transaction);
                    await log(record);
                    delete state.pending;
                    await save();
                    if (record.status !== '1') throw Error('Keeper transaction reverted');
                    continue;
                }
                if (nonce > BigInt(transaction.nonce)) {
                    await log({type: 'nonce-consumed', hash: transaction.hash, nonce: transaction.nonce});
                    delete state.pending;
                    await save();
                    continue;
                }
                await log({type: 'awaiting-receipt', hash: transaction.hash});
                await pause(wait);
                continue;
            }
            if (state.nextPollAt > Date.now()) {
                await log({type: 'sleep', seconds: Math.ceil((state.nextPollAt - Date.now()) / 1000)});
                return;
            }
            if (nonce !== pending) {
                await log({type: 'pending-nonce'});
                return;
            }
            var submitted = false, idle = true;
            for (var method of methods) {
                activeMethod = method;
                var indices = await readAvailableWork(rpc, to, ZeroAddress, method, [], log);
                if (indices === null) {
                    idle = false;
                    continue;
                }
                await log({type: 'read', method, indices: [], eligible: indices});
                if (!indices.length) continue;
                idle = false;
                var confirmed = indices;
                for (var attempt = 0; attempt < 2 && confirmed.length; attempt++) {
                    await pause(wait);
                    confirmed = await readAvailableWork(rpc, to, signer.address, method, confirmed, log, attempt + 1);
                    if (confirmed === null) break;
                    await log({type: 'read', method, eligible: confirmed, confirmation: attempt + 1});
                }
                if (!confirmed?.length) continue;
                var work = await estimateWork(rpc, to, signer.address, method, confirmed, pause, log);
                if (!work) {
                    await log({type: 'deferred', method, reason: 'no-viable-batch'});
                    continue;
                }
                var gasPrice = BigInt(await rpc.one('eth_gasPrice', []));
                await log({type: 'gas-price', method, gasPrice: gasPrice.toString(), cap: gasCap.toString()});
                if (gasPrice <= 0n || gasPrice > gasCap) {
                    await log({type: 'deferred', method, reason: 'gas-cap', gasPrice: gasPrice.toString()});
                    return;
                }
                if (BigInt(await rpc.one('eth_getTransactionCount', [signer.address, 'pending'])) !== nonce) throw Error('Keeper nonce changed before send');
                var raw = await signer.signTransaction({type: 0, chainId, to, nonce: Number(nonce), data: work.args.data, gasLimit: work.gas, gasPrice});
                var hash = keccak256(raw);
                signal.throwIfAborted();
                state.pending = {hash, nonce: nonce.toString(), method, indices: work.batch, dropped: indices.filter(index => !work.batch.includes(index))};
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
                submitted = true;
                break;
            }
            if (submitted) continue;
            var seconds = idle && marketWeekend(new Date()) ? 3000 : 120;
            await log({type: 'sleep', seconds});
            if (seconds === 3000) {
                state.nextPollAt = Date.now() + seconds * 1000;
                await save();
                return;
            }
            await pause(seconds * 1000);
        }
    } catch (error) {
        if (!signal.aborted) {
            await log({type: 'error', reason: state.pending ? 'submission-or-receipt-unconfirmed' : 'keeper-cycle-failed',
                method: activeMethod, confirmation: error.confirmation, ...errorDetails(error)});
            throw error;
        }
    } finally {
        await log({type: 'end', pending: state.pending?.hash || null});
    }
}

async function runKeeper({urls, outputRoot, runId, privateKeys}) {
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
        var signal = AbortSignal.timeout(205000);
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
