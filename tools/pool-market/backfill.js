var {spawnSync} = require('node:child_process');
var {access, lstat, open, realpath, unlink} = require('node:fs/promises');
var {join, resolve} = require('node:path');
var {setTimeout: sleep} = require('node:timers/promises');
var {readJson, readSnapshotBlock, writeJson} = require('./discoverPools');
var {createRpc, discoverNetworkRpcs} = require('./rpc');
var {toQuantity} = require('ethers');
var config = require('./base-pools-config.json');

var outputRef = 'refs/heads/ci-cd-output';
var relativeDirectory = 'data/pool-market/' + config.chainId;
var outputFiles = ['checkpoint.json', 'latest.json', 'progress.json'].map(file => relativeDirectory + '/' + file);
var publishInterval = 10 * 60 * 1000;

function git(cwd, args, allowed = [0]) {
    var result = spawnSync('git', args, {cwd, encoding: 'utf8', windowsHide: true, timeout: 120000});
    if (!allowed.includes(result.status)) throw Error('Git ' + args[0] + ' failed.');
    return {status: result.status, text: result.stdout.trimEnd()};
}

async function openOutput(root, outputRoot) {
    var local = await realpath(outputRoot).catch(error => {
        if (error.code !== 'ENOENT') throw error;
        return null;
    });
    if (!local) {
        git(root, ['fetch', '--no-tags', 'origin', outputRef]);
        git(root, ['worktree', 'add', '--detach', outputRoot, 'FETCH_HEAD']);
        local = await realpath(outputRoot);
    }
    var topLevel = await realpath(git(outputRoot, ['rev-parse', '--show-toplevel']).text);
    var common = cwd => realpath(resolve(cwd, git(cwd, ['rev-parse', '--git-common-dir']).text));
    if (local !== topLevel || local === await realpath(root) || await common(outputRoot) !== await common(root) ||
        git(outputRoot, ['symbolic-ref', '-q', 'HEAD'], [0, 1]).status !== 1) {
        throw Error('Use a separate detached output worktree of the frontend repository.');
    }
}

async function checkOutputChanges(outputRoot) {
    var changed = git(outputRoot, ['status', '--porcelain=v1', '--no-renames', '-z', '--untracked-files=all']).text;
    var temporaryFiles = [];
    for (var entry of changed.split('\0').filter(Boolean)) {
        var file = entry.slice(3);
        if (outputFiles.includes(file)) continue;
        if (!entry.startsWith('?? ') || !file.endsWith('.tmp') || !outputFiles.includes(file.slice(0, -4))) {
            throw Error('The output worktree contains changes outside the Base backfill files.');
        }
        temporaryFiles.push(file);
    }
    for (var file of temporaryFiles) {
        var path = join(outputRoot, file);
        if (!(await lstat(path)).isFile()) throw Error('Unexpected Base backfill temporary file: ' + file);
        await unlink(path);
        console.log('Pool market backfill: discarded incomplete temporary write ' + file + '.');
    }
}

function syncOutput(outputRoot) {
    git(outputRoot, ['fetch', '--no-tags', 'origin', outputRef]);
    var remote = git(outputRoot, ['rev-parse', 'FETCH_HEAD']).text;
    var head = git(outputRoot, ['rev-parse', 'HEAD']).text;
    if (remote === head) return remote;
    var base = git(outputRoot, ['merge-base', head, remote]).text;
    var localFiles = git(outputRoot, ['diff', '--name-only', '--no-renames', '-z', base, head]).text;
    if (localFiles.split('\0').filter(Boolean).some(file => !outputFiles.includes(file))) {
        throw Error('The output worktree has unpublished commits outside the Base backfill files.');
    }
    if (remote === base) return remote;
    if (head !== base && git(outputRoot, ['diff', '--quiet', base, remote, '--', ...outputFiles], [0, 1]).status !== 0) {
        throw Error('Another writer updated the Base backfill files. Check that Update Pool Market is paused.');
    }
    if (head === base) {
        git(outputRoot, ['merge', '--ff-only', remote]);
    } else if (git(outputRoot, ['rebase', remote], [0, 1]).status !== 0) {
        git(outputRoot, ['rebase', '--abort']);
        throw Error('Could not replay the backfill commit on ci-cd-output.');
    }
    return remote;
}

async function publishOutput(outputRoot) {
    await checkOutputChanges(outputRoot);
    var existing = [];
    for (var file of outputFiles) {
        if (await access(join(outputRoot, file)).then(() => true, error => {
            if (error.code !== 'ENOENT') throw error;
            return false;
        })) existing.push(file);
    }
    if (existing.length) git(outputRoot, ['add', '--', ...existing]);
    if (git(outputRoot, ['diff', '--cached', '--quiet'], [0, 1]).status !== 0) {
        git(outputRoot, ['commit', '-m', 'Update Base Pool Market backfill']);
    }
    var lastRemote;
    for (var attempt = 1; attempt <= 3; attempt++) {
        var remote = syncOutput(outputRoot);
        if (git(outputRoot, ['rev-parse', 'HEAD']).text === remote) return;
        if (remote === lastRemote) break;
        console.log('Pool market backfill: publishing progress to ci-cd-output (attempt ' + attempt + '/3).');
        if (git(outputRoot, ['push', 'origin', 'HEAD:' + outputRef], [0, 1]).status === 0) return;
        lastRemote = remote;
    }
    throw Error('Could not publish to ci-cd-output. The checkpoint commit remains in the output worktree.');
}

function anchorOf(progress) {
    return {blockNumber: progress.targetBlock, blockHash: progress.targetHash, timestamp: progress.targetTimestamp};
}

function canRetry(error, budget) {
    return (budget.aborted && (error === budget.reason || error.cause === budget.reason)) || error.name === 'TimeoutError' ||
        [429, 502, 503, 504].includes(error.httpStatus);
}

async function runBackfill({urls, outputRoot, scan, describeFailure}) {
    if (process.env.GITHUB_ACTIONS === 'true') throw Error('--backfill runs outside GitHub Actions.');
    var {chains} = await discoverNetworkRpcs(urls);
    var entry = chains.get(config.chainId);
    if (!entry) throw Error('Backfill requires an RPC for Base (8453).');
    var root = resolve(__dirname, '../..');
    await openOutput(root, outputRoot);
    var lockFile = join(git(outputRoot, ['rev-parse', '--absolute-git-dir']).text, 'pool-market-backfill.lock');
    var lock = await open(lockFile, 'wx').catch(error => {
        if (error.code === 'EEXIST') throw Error('Backfill worktree is locked. Clear a stale lock only after verifying no process is running.');
        throw error;
    });
    var stop = new AbortController();
    var interrupt = () => stop.abort();
    process.on('SIGINT', interrupt);
    process.on('SIGTERM', interrupt);
    try {
        await lock.writeFile(String(process.pid) + '\n');
        var directory = join(outputRoot, relativeDirectory);
        var progressFile = join(directory, 'progress.json');
        var checkpointFile = join(directory, 'checkpoint.json');
        var lastPublish = Date.now();
        await publishOutput(outputRoot);
        var progress = await readJson(progressFile);
        var progressChanged = false;
        if (progress?.chainId === config.chainId && progress.schemaVersion === 1 && progress.phase === 'complete') {
            var latest = await readJson(join(directory, 'latest.json'));
            if (latest?.status === 'complete' && latest.blockHash === progress.targetHash) {
                console.log('Pool market backfill: already complete at finalized block ' + progress.targetBlock + '.');
                return;
            }
        }
        if (progress?.chainId !== config.chainId || progress.schemaVersion !== 1 || !['indexing', 'catch-up'].includes(progress.phase)) progress = null;

        async function reportProgress(state, force = false) {
            if (!force && Date.now() - lastPublish < publishInterval) return;
            var sources = [...config.factories, ...config.poolManagers].map(source => {
                var cursor = state?.sources?.[source.address.toLowerCase()];
                return {name: source.name, nextBlock: cursor?.nextBlock ?? null, status: cursor?.status ?? 'pending'};
            });
            var snapshot = {...progress, sources, poolsIndexed: Object.keys(state?.registry ?? {}).length};
            var previous = await readJson(progressFile);
            var {updatedAt, ...previousData} = previous ?? {};
            if (JSON.stringify(previousData) !== JSON.stringify(snapshot)) {
                await writeJson(progressFile, {...snapshot, updatedAt: new Date().toISOString()});
            }
            await publishOutput(outputRoot);
            lastPublish = Date.now();
            progressChanged = false;
        }

        async function startPhase(phase) {
            var head = await readSnapshotBlock(createRpc(entry.url, stop.signal));
            progress = {schemaVersion: 1, chainId: config.chainId, phase,
                targetBlock: head.blockNumber, targetHash: head.blockHash, targetTimestamp: head.timestamp};
            progressChanged = true;
            return head;
        }

        var anchor;
        if (progress) {
            anchor = anchorOf(progress);
            var verified = await readSnapshotBlock(createRpc(entry.url, stop.signal), toQuantity(anchor.blockNumber));
            if (verified.blockHash !== anchor.blockHash || verified.timestamp !== anchor.timestamp) throw Error('Saved backfill target is no longer canonical.');
        } else {
            anchor = await startPhase('indexing');
        }
        await reportProgress(await readJson(checkpointFile), true);
        var retry = 0;
        while (!stop.signal.aborted) {
            var budget = AbortSignal.timeout(7 * 60000);
            var status;
            try {
                status = await scan({rpc: createRpc(entry.url, AbortSignal.any([stop.signal, budget])),
                    outputRoot, chainId: config.chainId, force: true,
                    options: {anchor, indexOnly: progress.phase === 'indexing', onCheckpoint: reportProgress}});
                retry = 0;
            } catch (error) {
                if (stop.signal.aborted) break;
                progress.lastError = 'Tranche failed' + describeFailure(error) + '.';
                console.error('Pool market backfill: ' + progress.lastError);
                await reportProgress(await readJson(checkpointFile), true);
                if (!canRetry(error, budget)) throw Error('Backfill stopped. See tranche diagnostics above.');
                var wait = Math.min(300, 5 * 2 ** Math.min(retry++, 6));
                console.log('Pool market backfill: retry in ' + wait + ' seconds.');
                await sleep(wait * 1000, undefined, {signal: stop.signal}).catch(error => {
                    if (!stop.signal.aborted) throw error;
                });
                continue;
            }
            if (progress.lastError) {
                delete progress.lastError;
                progressChanged = true;
            }
            if (status === 'indexed' && !stop.signal.aborted) {
                anchor = await startPhase('catch-up');
            } else if (status === 'published') {
                progress.phase = 'complete';
                await reportProgress(await readJson(checkpointFile), true);
                console.log('Pool market backfill: complete at finalized block ' + anchor.blockNumber + '.');
                return;
            }
            if (progressChanged) await reportProgress(await readJson(checkpointFile), true);
        }
        await reportProgress(await readJson(checkpointFile), true);
        console.log('Pool market backfill: stopped after saving progress.');
    } finally {
        process.off('SIGINT', interrupt);
        process.off('SIGTERM', interrupt);
        await lock.close();
        await unlink(lockFile);
    }
}

module.exports = {runBackfill};
