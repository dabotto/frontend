var KeeperStatus = React.createClass({
    getInitialState: function() {
        return {loading: true, unavailable: [], workflow: null, latest: null, recent: null};
    },
    componentDidMount: function() {
        this.refresh();
        this.poll = setInterval(this.refresh, 60000);
    },
    componentWillUnmount: function() {
        clearInterval(this.poll);
        this.request && this.request.abort();
        this.request = null;
    },
    refresh: function() {
        this.request && this.request.abort();
        var request = this.request = new AbortController();
        var timer = setTimeout(() => request.abort(), 12000);
        var base = "https://raw.githubusercontent.com/dabotto/frontend/ci-cd-output/data/keeper/";
        var chain = this.props.network.id, prefix = chain + "/";
        var files = {workflow: "workflow.json", latest: prefix + "latest.json", recent: prefix + "recent.json"};
        Promise.all(Object.keys(files).map(key => fetch(base + files[key], {cache: "no-cache", credentials: "omit", signal: request.signal})
            .then(response => {
                if(response.status === 404) return null;
                if(!response.ok) throw Error("Keeper data unavailable");
                return response.json();
            }).then(data => {
                if(data && (data.schemaVersion !== 1 || key !== "workflow" && data.chainId !== chain ||
                    key === "recent" && (!Array.isArray(data.runs) || !Array.isArray(data.transactions)))) throw Error("Invalid keeper data");
                return {key, data};
            }).catch(() => ({key, unavailable: true})))).then(results => {
            if(this.request !== request) return;
            var next = {loading: false, unavailable: []};
            for(var result of results) {
                if(result.unavailable) next.unavailable.push(result.key);
                else next[result.key] = result.data;
            }
            this.setState(next);
        }).finally(() => clearTimeout(timer));
    },
    time: function(value) {
        return Number.isFinite(Date.parse(value)) ? new Date(value).toLocaleString() : "Unavailable";
    },
    trigger: function(value) {
        return {schedule: "Scheduled", workflow_dispatch: "Manual"}[value] || "Unknown trigger";
    },
    status: function(value) {
        return {success: "Completed", failure: "Failed", cancelled: "Cancelled", skipped: "Skipped",
            checked: "Checked", idle: "Idle", paused: "Paused", waiting: "Awaiting receipt",
            deferred: "Work deferred", error: "Failed", interrupted: "Interrupted",
            confirmed: "Confirmed", reverted: "Reverted"}[value] || "Unknown";
    },
    runLink: function(runId, label) {
        if(typeof runId !== "string" || !/^[1-9]\d*-[1-9]\d*$/.test(runId)) return label;
        return <a href = {"https://github.com/dabotto/frontend/actions/runs/" + runId.split("-")[0]} target = "_blank" rel = "noopener noreferrer">{label}</a>;
    },
    txLink: function(hash) {
        if(typeof hash !== "string" || !/^0x[0-9a-f]{64}$/i.test(hash)) return "Unavailable";
        var label = hash.slice(0, 10) + "..." + hash.slice(-6);
        var explorer = this.props.network.explorerUrl;
        return /^https:\/\//.test(explorer) ? <a title = {hash} href = {explorer.replace(/\/$/, "") + "/tx/" + hash} target = "_blank" rel = "noopener noreferrer">{label}</a> : label;
    },
    fee: function(wei) {
        if(typeof wei !== "string" || !/^\d+$/.test(wei)) return "Unavailable";
        var padded = wei.padStart(19, "0"), whole = padded.slice(0, -18), fraction = padded.slice(-18).replace(/0+$/, "");
        return whole + (fraction ? "." + fraction : "") + " ETH";
    },
    feesSince: function(transactions, hours) {
        var cutoff = Date.now() - hours * 3600000;
        var recent = transactions.filter(tx => Date.parse(tx.time) >= cutoff);
        var paid = recent.filter(tx => typeof tx.feeWei === "string" && /^\d+$/.test(tx.feeWei));
        if(!paid.length) return "Unavailable";
        return this.fee(paid.reduce((total, tx) => total + BigInt(tx.feeWei), BigInt(0)).toString()) +
            (paid.length !== recent.length ? " (partial)" : "");
    },
    render: function() {
        var {loading, unavailable, workflow, latest, recent} = this.state;
        var run = latest && latest.run, lastRun = workflow && workflow.latest, scheduled = workflow && workflow.lastScheduled;
        var transactions = recent ? recent.transactions : [], runs = recent ? recent.runs : [];
        var olderSchedule = scheduled && Date.now() - Date.parse(scheduled.startedAt) > 20 * 60000;
        var sameRun = !lastRun || run && run.runId === lastRun.runId;
        var methods = {heritage: "Heritage", pools: "Pools", accounts: "Accounts"};
        var reasons = {"keeper-cycle-failed": "Keeper cycle failed", "submission-or-receipt-unconfirmed": "Submission or receipt unconfirmed",
            "gas-cap": "Gas price outside limit", "no-viable-batch": "No viable transaction batch",
            "confirmation-reverted": "Confirmation reverted", "discovery-reverted": "Discovery reverted", unclassified: "Unclassified"};
        return <div className = "market-sections keeper-sections">
            <section className = "market-panel" aria-label = "Keeper overview">
                <div className = "keeper-heading">
                    <div><h2>Keeper</h2><p>{this.props.network.name}</p></div>
                    <button className = "market-retry" type = "button" onClick = {this.refresh}>Refresh</button>
                </div>
                {loading && <p role = "status">Loading Keeper data...</p>}
                {!loading && unavailable.length > 0 && <p role = "status">Some Keeper data could not be refreshed.</p>}
                {!loading && !lastRun && !run && !unavailable.length && <p>No Keeper data has been published yet.</p>}
                {(lastRun || run) && <dl className = "keeper-stats">
                    <div><dt>Latest workflow run</dt><dd>{lastRun ? this.runLink(lastRun.runId, this.time(lastRun.startedAt)) : "Unavailable"}</dd>
                        {lastRun && <small>{this.trigger(lastRun.trigger)} / {this.status(lastRun.outcome)}{typeof lastRun.durationMs === "number" ? " / " + Math.round(lastRun.durationMs / 1000) + " s" : ""}</small>}</div>
                    <div><dt>Latest scheduled run</dt><dd>{scheduled ? this.runLink(scheduled.runId, this.time(scheduled.startedAt)) : "None recorded"}</dd>
                        {olderSchedule && <small>Last recorded start was over 20 min ago</small>}</div>
                    <div><dt>Chain status</dt><dd>{run ? this.status(run.status) : "No data"}</dd>
                        {run && !sameRun && <small>The latest workflow run has no report for this chain</small>}</div>
                    <div><dt>Last successful check</dt><dd>{this.time(latest && latest.lastSuccessfulCheckAt)}</dd>
                        {run && run.nextPollAt && Date.parse(run.nextPollAt) > Date.now() && <small>Paused until {this.time(run.nextPollAt)}</small>}</div>
                    <div><dt>Observed gas fees, 24h / 7d</dt><dd>{this.feesSince(transactions, 24)} / {this.feesSince(transactions, 168)}</dd></div>
                    {run && run.pendingHash && <div><dt>Pending transaction</dt><dd>{this.txLink(run.pendingHash)}</dd></div>}
                </dl>}
                {run && run.checked && <p>Eligible in latest chain run {Object.keys(methods).map(method =>
                    <span className = "keeper-count" key = {method}>{methods[method]} <strong>{run.checked[method] == null ? "Unavailable" : run.checked[method]}</strong></span>)}</p>}
                {run && Array.isArray(run.issues) && run.issues.length > 0 && <ul className = "keeper-issues">{run.issues.map((item, i) =>
                    <li key = {i}>{this.time(item.time)} · {item.severity === "error" ? "Failed" : "Deferred"} · {[methods[item.method], reasons[item.reason], item.rpcMethod, item.httpStatus && "HTTP " + item.httpStatus].filter(Boolean).join(" / ")}</li>)}</ul>}
            </section>
            {recent && <section className = "market-panel" aria-label = "Keeper activity">
                <h2>Recent activity</h2>
                <h3>Transactions</h3>
                {!transactions.length ? <p>No transactions recorded in the last seven days.</p> :
                    <div className = "market-table-scroll"><table className = "market-table"><thead><tr>
                        <th>Time</th><th>Operation</th><th>Transaction</th><th>Result</th><th>Gas used</th><th>Total fee</th><th>L1 fee</th>
                    </tr></thead><tbody>{transactions.slice(0, 25).map(tx => <tr key = {tx.hash}>
                        <td>{this.time(tx.time)}</td><td>{methods[tx.method] || "Unknown"}</td><td>{this.txLink(tx.hash)}{tx.block && <small>Block {tx.block}</small>}</td>
                        <td>{this.status(tx.status)}</td><td>{tx.gasUsed || "Unavailable"}</td><td>{this.fee(tx.feeWei)}</td><td>{this.fee(tx.l1FeeWei)}</td>
                    </tr>)}</tbody></table></div>}
                <h3>Chain runs</h3>
                <div className = "market-table-scroll"><table className = "market-table"><thead><tr>
                    <th>Start</th><th>Trigger</th><th>Chain status</th><th>Run</th>
                </tr></thead><tbody>{runs.slice(0, 15).map(item => <tr key = {item.runId}>
                    <td>{this.time(item.startedAt)}</td><td>{this.trigger(item.trigger)}</td><td>{this.status(item.status)}</td><td>{this.runLink(item.runId, "View run")}</td>
                </tr>)}</tbody></table></div>
            </section>}
        </div>;
    }
});
