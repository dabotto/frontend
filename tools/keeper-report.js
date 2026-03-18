var {mkdir, readFile, readdir, rename, writeFile} = require('node:fs/promises');
var {dirname, join} = require('node:path');

var day = 86400000;
var runPattern = /^[1-9]\d*-[1-9]\d*$/;
var hashPattern = /^0x[\da-f]{64}$/i;
var methods = ['heritage', 'pools', 'accounts', 'discovery', 'markets'];
var x7Layouts = {
    '0:1': ['discovery', 'pools', 'accounts', 'heritage'],
    '1:2': ['heritage', 'discovery', 'pools', 'accounts'],
    '0:2': ['discovery', 'heritage', 'pools', 'accounts']
};
var knownMethod = method => method === 'x7' || methods.includes(method);
var reasons = ['keeper-cycle-failed', 'submission-or-receipt-unconfirmed', 'timeline-write-failed', 'gas-cap',
    'no-viable-batch', 'confirmation-reverted', 'discovery-reverted'];
var rpcMethods = ['eth_getCode', 'eth_call', 'eth_estimateGas', 'eth_gasPrice', 'eth_getBlockByNumber',
    'eth_getTransactionCount', 'eth_sendRawTransaction', 'eth_getTransactionReceipt'];
var quantity = value => typeof value === 'string' && /^\d+$/.test(value) ? value : null;
var date = value => typeof value === 'string' && Number.isFinite(Date.parse(value)) ? value : null;

async function read(path, fallback) {
    try {
        return await readFile(path, 'utf8');
    } catch (error) {
        if (error.code === 'ENOENT') return fallback;
        throw error;
    }
}

async function save(path, data) {
    await mkdir(dirname(path), {recursive: true});
    await writeFile(path + '.tmp', JSON.stringify(data) + '\n', 'utf8');
    await rename(path + '.tmp', path);
}

function describeRun(log, run, state) {
    if (!log.length) return null;
    var reads = log.filter(event => event.type === 'read' && !event.confirmation && knownMethod(event.method));
    var x7Read = reads.findLast(read => read.method === 'x7');
    var marketRow = x7Read?.marketRow ?? 0;
    var poolRow = x7Read?.poolRow ?? (marketRow + 1);
    var x7Rows = x7Layouts[marketRow + ':' + poolRow] || [];
    var pending = log.at(-1)?.type === 'end' ? log.at(-1).pending : state?.pending?.hash;
    var issues = log.filter(event => ['deferred', 'error'].includes(event.type)).slice(-12).map(event => ({
        time: date(event.time), severity: event.type,
        reason: reasons.includes(event.reason) ? event.reason : 'unclassified',
        method: knownMethod(event.method) ? event.method : null,
        rpcMethod: rpcMethods.includes(event.rpcMethod) ? event.rpcMethod : null,
        httpStatus: Number.isInteger(event.httpStatus) && event.httpStatus >= 100 && event.httpStatus <= 599 ? event.httpStatus : null
    }));
    var nextPollAt = Number.isSafeInteger(state?.nextPollAt) && state.nextPollAt > Date.parse(run.endedAt) ?
        new Date(state.nextPollAt).toISOString() : null;
    var summary = {
        ...run, startedAt: date(log[0].time), endedAt: date(log.at(-1).time),
        lastCheckAt: date(reads.at(-1)?.time), nextPollAt,
        pendingHash: hashPattern.test(pending) ? pending : null,
        checked: Object.fromEntries(methods.map(method => {
            var eligible = x7Read ? x7Read.eligible?.[x7Rows.indexOf(method)] : reads.findLast(read => read.method === method)?.eligible;
            return [method, Array.isArray(eligible) ? eligible.length : null];
        })),
        status: issues.some(event => event.severity === 'error') ? 'error' :
            log.at(-1)?.type !== 'end' ? 'interrupted' :
            hashPattern.test(pending) ? 'waiting' : nextPollAt ? 'paused' :
            issues.length ? 'deferred' : reads.length ? 'checked' : 'idle',
        issues
    };
    var transactions = log.filter(event => event.type === 'transaction' && hashPattern.test(event.hash) && date(event.time))
        .map(event => ({
            time: event.time, runId: run.runId, hash: event.hash.toLowerCase(), block: quantity(event.blockNumber),
            method: knownMethod(event.method) ? event.method : null,
            status: event.status === '1' ? 'confirmed' : event.status === '0' ? 'reverted' : 'unknown',
            gasUsed: quantity(event.gasUsed), feeWei: quantity(event.fee), l1FeeWei: quantity(event.l1Fee)
        }));
    return {summary, transactions};
}

async function loadRun(directory, run, state) {
    var report = await read(join(directory, 'runs', run.runId + '.json'), null);
    if (report !== null) return describeRun(JSON.parse(report), run, state);
    var raw = await read(join(directory, 'runs', run.runId + '.jsonl'), '');
    return describeRun(raw.trim().split(/\r?\n/).filter(Boolean).map(line => JSON.parse(line)), run, state);
}

async function updateChain(directory, chainId, run) {
    var state = JSON.parse(await read(join(directory, 'state.json'), 'null'));
    var current = await loadRun(directory, run, state);
    if (!current) return false;
    var recent = JSON.parse(await read(join(directory, 'recent.json'), 'null'));
    if (recent?.schemaVersion !== 1 || recent.chainId !== chainId) {
        var names = await readdir(join(directory, 'runs'));
        var archived = names.map(file => file.endsWith('.jsonl') ? file.slice(0, -6) : '')
            .filter(id => runPattern.test(id) && id !== run.runId)
            .sort((a, b) => b.localeCompare(a, 'en', {numeric: true})).slice(0, 2100);
        recent = {runs: [], transactions: []};
        for (var runId of archived) {
            var entry = await loadRun(directory, {runId, trigger: 'unknown', endedAt: null});
            if (!entry || Date.parse(entry.summary.endedAt) < Date.parse(run.endedAt) - 7 * day) continue;
            recent.runs.push(entry.summary);
            recent.transactions.push(...entry.transactions);
        }
    }
    var cutoff = Date.parse(run.endedAt) - 7 * day;
    var byTime = (a, b) => Date.parse(b.time) - Date.parse(a.time);
    var transactions = new Map([...recent.transactions, ...current.transactions].map(item => [item.hash, item]));
    var runs = [current.summary, ...recent.runs.filter(item => item.runId !== run.runId)]
        .sort((a, b) => Date.parse(b.endedAt) - Date.parse(a.endedAt)).slice(0, 30);
    var previous = JSON.parse(await read(join(directory, 'latest.json'), 'null'));
    await save(join(directory, 'recent.json'), {schemaVersion: 1, chainId, runs,
        transactions: [...transactions.values()].filter(item => Date.parse(item.time) >= cutoff).sort(byTime)});
    await save(join(directory, 'latest.json'), {schemaVersion: 1, chainId, run: current.summary,
        lastSuccessfulCheckAt: current.summary.status !== 'error' && current.summary.status !== 'interrupted' && current.summary.lastCheckAt ||
            date(previous?.lastSuccessfulCheckAt)});
    return true;
}

async function reportKeeper(target, env) {
    var runId = env.GITHUB_RUN_ID + '-' + env.GITHUB_RUN_ATTEMPT;
    if (!runPattern.test(runId) || !target) throw Error('Invalid keeper report destination or run identifier');
    var trigger = ['schedule', 'workflow_dispatch'].includes(env.GITHUB_EVENT_NAME) ? env.GITHUB_EVENT_NAME : 'unknown';
    var endedAt = new Date().toISOString(), startedAt = date(env.KEEPER_STARTED_AT);
    var outcome = ['success', 'failure', 'cancelled'].includes(env.KEEPER_OUTCOME) ? env.KEEPER_OUTCOME :
        env.KEEPER_DEPENDENCIES_OUTCOME === 'failure' ? 'failure' : 'skipped';
    var run = {runId, trigger, outcome, startedAt, endedAt,
        durationMs: startedAt ? Math.max(0, Date.parse(endedAt) - Date.parse(startedAt)) : null};
    var root = join(target, 'data', 'keeper'), path = join(root, 'workflow.json');
    await mkdir(root, {recursive: true});
    var previous = JSON.parse(await read(path, 'null'));
    var chains = [];
    await save(path, {schemaVersion: 1, latest: run, lastScheduled: trigger === 'schedule' ? run : previous?.lastScheduled ?? null, chains});
    var failures = false;
    for (var entry of await readdir(root, {withFileTypes: true})) {
        if (!entry.isDirectory() || !/^[1-9]\d*$/.test(entry.name)) continue;
        var chainId = Number(entry.name);
        if (!Number.isSafeInteger(chainId)) continue;
        try {
            if (await updateChain(join(root, entry.name), chainId, run)) chains.push(chainId);
        } catch {
            console.error('Keeper report: could not summarize chain ' + chainId + '.');
            failures = true;
        }
    }
    await save(path, {schemaVersion: 1, latest: run, lastScheduled: trigger === 'schedule' ? run : previous?.lastScheduled ?? null, chains});
    if (failures) throw Error('Some chain reports could not be generated');
    console.log('Keeper report: generated summaries for ' + chains.length + ' chain(s).');
}

if (require.main === module) reportKeeper(process.argv[2], process.env).catch(() => {
    console.error('Keeper report: generation failed.');
    process.exitCode = 1;
});

module.exports = {reportKeeper};
