var {setTimeout: delay} = require('node:timers/promises');

function retryAfterMs(value) {
    if (!value) return 0;
    var milliseconds = /^\d+$/.test(value) ? Number(value) * 1000 : Date.parse(value) - Date.now();
    return Number.isFinite(milliseconds) ? Math.max(0, milliseconds) : 0;
}

function createRpc(url, runSignal, keeper = false, {minIntervalMs = 0} = {}) {
    var parsed = new URL(url);
    if (parsed.protocol !== 'https:' && !(parsed.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(parsed.hostname))) throw Error('Invalid RPC transport');
    var sequence = 0, batchesSupported = true;
    var nextRequest = 0, cooldown = 0, interval = minIntervalMs, accepted = 0;
    var methods = new Set(['eth_chainId', 'eth_blockNumber', 'eth_getBlockByNumber', 'eth_getCode', 'eth_getLogs', 'eth_call']);
    if (keeper) for (var method of ['eth_gasPrice', 'eth_estimateGas', 'eth_getTransactionCount', 'eth_getTransactionReceipt', 'eth_sendRawTransaction']) methods.add(method);
    function payload(method, params) {
        if (!methods.has(method)) throw Error('Unsupported RPC method');
        return {jsonrpc: '2.0', id: ++sequence, method, params};
    }
    async function send(body) {
        var response;
        var requestBody = JSON.stringify(body);
        for (var attempt = 0; ; attempt++) {
            runSignal.throwIfAborted();
            if (minIntervalMs) {
                for (;;) {
                    var now = Date.now();
                    var waitUntil = Math.max(nextRequest, cooldown);
                    if (now >= waitUntil) {
                        nextRequest = now + interval;
                        break;
                    }
                    await delay(waitUntil - now, undefined, {signal: runSignal});
                }
            }
            var signal = AbortSignal.any([runSignal, AbortSignal.timeout(18000)]);
            response = await fetch(url, {method: 'POST', headers: {'Content-Type': 'application/json'}, body: requestBody, redirect: 'error', signal});
            if (minIntervalMs) {
                var data = response.status === 429 ? null : await response.json().catch(() => null);
                var limited = response.status === 429 || /rate.limit|too many requests|quota|compute units/i.test(data?.error?.message || '');
                if (limited) {
                    accepted = 0;
                    var pause = Math.max(1000 * 2 ** attempt, retryAfterMs(response.headers.get('Retry-After')));
                    var until = Date.now() + pause;
                    if (Date.now() >= cooldown) {
                        interval = Math.min(3000, interval * 2);
                        console.warn('RPC quota reached. Pausing all scanner calls for ' + Math.ceil(pause / 1000) + ' s.');
                    }
                    cooldown = Math.max(cooldown, until);
                    await response.body?.cancel().catch(() => {});
                    if (attempt < 5) continue;
                    throw Object.assign(Error('RPC quota still exhausted after shared backoff'), {
                        httpStatus: response.status, rateLimited: true
                    });
                }
                if (!response.ok) throw Object.assign(Error('RPC HTTP ' + response.status), {httpStatus: response.status});
                if (++accepted >= 40) {
                    interval = Math.max(minIntervalMs, Math.ceil(interval * 0.8));
                    accepted = 0;
                }
                return data;
            }
            if (keeper || response.status !== 429 || attempt >= 3) break;
            var wait = Math.max(1000 * 2 ** attempt, retryAfterMs(response.headers.get('Retry-After')));
            if (wait > 30000) break;
            var method = Array.isArray(body) ? body[0].method + ' batch' : body.method;
            console.log('RPC: ' + method + ' rate limited (HTTP 429); retry ' + (attempt + 1) + '/3 in ' + wait + ' ms.');
            await response.body?.cancel().catch(() => {});
            await delay(wait, undefined, {signal: runSignal});
        }
        if (!response.ok) {
            var failure = await response.json().catch(() => null);
            if (failure?.error) {
                failure.id = body.id;
                try {
                    result(failure, body.id);
                } catch (error) {
                    error.httpStatus = response.status;
                    throw error;
                }
            }
            throw Object.assign(Error('RPC HTTP ' + response.status), {httpStatus: response.status});
        }
        return response.json();
    }
    function result(response, expectedId) {
        if (!response || response.id !== expectedId) throw Error('Unexpected RPC response');
        if (response.error) {
            var message = String(response.error.message);
            var data = response.error.data;
            var revertData = typeof data === 'string' ? data : data?.data || data?.result || data?.originalError?.data;
            throw Object.assign(Error('RPC rejected a request'), {
                rpcCode: response.error.code,
                rangeLimited: response.error.code === -32005 || /block range|ranges? over \d+ blocks|response size|query returned more|too many (logs|results)|limit exceeded/i.test(message),
                reverted: response.error.code === 3 || /\brevert(?:ed)?\b/i.test(message),
                gasLimited: /\bout of gas\b|\bintrinsic gas too low\b|\bgas (?:required )?exceeds allowance\b|\bgas (?:limit|cap)\b/i
                    .test([message, data?.message, data?.originalError?.message].join(' ')),
                revertData: typeof revertData === 'string' && /^0x(?:[\da-f]{2})*$/i.test(revertData) ? revertData : null
            });
        }
        if (!Object.hasOwn(response, 'result')) throw Error('RPC result missing');
        return response.result;
    }
    async function one(method, params) {
        var item = payload(method, params);
        try {
            return result(await send(item), item.id);
        } catch (error) {
            throw Object.assign(error, {rpcMethod: method});
        }
    }
    async function batch(method, calls) {
        var output = [];
        for (var i = 0; i < calls.length;) {
            var size = batchesSupported ? 48 : 6;
            var chunk = calls.slice(i, i + size);
            if (!batchesSupported || chunk.length === 1) {
                output.push(...await Promise.all(chunk.map(params => one(method, params))));
            } else {
                var requests = chunk.map(params => payload(method, params));
                var response;
                try {
                    response = await send(requests);
                } catch (error) {
                    if (error.httpStatus !== 400 && error.httpStatus !== 413) throw Object.assign(error, {rpcMethod: method});
                }
                if (!Array.isArray(response)) {
                    batchesSupported = false;
                    continue;
                }
                var byId = new Map(response.map(entry => [entry.id, entry]));
                try {
                    output.push(...requests.map(request => result(byId.get(request.id), request.id)));
                } catch (error) {
                    throw Object.assign(error, {rpcMethod: method});
                }
            }
            i += chunk.length;
        }
        return output;
    }
    return {one, batch};
}

async function discoverNetworkRpcs(urls) {
    if (!urls?.trim()) throw Error('CHAIN_RPC_URLS is required (comma-separated RPC URLs).');
    var signal = AbortSignal.timeout(7 * 60000);
    var entries = urls.split(',').map((entry, index) => {
        try {
            var url = entry.trim();
            return {url, position: index, rpc: createRpc(url, signal)};
        } catch {
            throw Error('Invalid RPC URL at position ' + (index + 1) + '.');
        }
    });
    console.log('RPC: identifying chain IDs for ' + entries.length + ' endpoint(s).');
    var identities = await Promise.allSettled(entries.map(async ({rpc}) => {
        var result = await rpc.one('eth_chainId', []);
        var chainId = typeof result === 'string' && /^0x[\da-f]+$/i.test(result) ? Number(result) : NaN;
        if (!Number.isSafeInteger(chainId) || chainId <= 0) throw Error('Invalid chain ID');
        return chainId;
    }));
    var chains = new Map(), failed = false;
    for (var [index, identity] of identities.entries()) {
        if (identity.status === 'rejected') {
            var status = identity.reason?.httpStatus;
            console.error('RPC: eth_chainId failed for endpoint #' + (index + 1) + (Number.isInteger(status) ? ' (HTTP ' + status + ')' : '') + '.');
            failed = true;
            continue;
        }
        var chainId = identity.value;
        if (chains.has(chainId)) {
            if (chains.get(chainId)) console.error('RPC: multiple RPCs for chain ' + chainId + '.');
            chains.set(chainId, null);
            failed = true;
        } else {
            chains.set(chainId, entries[index]);
            console.log('RPC: endpoint #' + (index + 1) + ' reports chain ' + chainId + '.');
        }
    }
    return {chains, failed, rpcCount: entries.length};
}

module.exports = {createRpc, discoverNetworkRpcs};
