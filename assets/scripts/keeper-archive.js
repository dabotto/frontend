var KeeperArchive = (function() {
    var monthPattern = /^\d{4}-\d{2}$/;
    var dayPattern = /^\d{4}-\d{2}-\d{2}$/;

    function root(chainId) {
        return "https://raw.githubusercontent.com/dabotto/frontend/ci-cd-output/data/keeper/" + chainId + "/self-hosted/timeline/";
    }

    async function read(chainId, url, signal, missingAllowed) {
        var response = await fetch(url, {cache: "no-cache", credentials: "omit", signal});
        if(response.status === 404 && missingAllowed) return null;
        if(!response.ok) throw Error("Timeline response " + response.status);
        var data = await response.json();
        if(!data || data.schemaVersion !== 1 || data.chainId !== Number(chainId)) throw Error("Invalid timeline schema");
        return data;
    }

    function months(index) {
        if(!Array.isArray(index.months) || !index.months.every(entry =>
            entry && monthPattern.test(entry.month) && entry.path === entry.month + "/index.json")) {
            throw Error("Invalid timeline month index");
        }
        return index.months;
    }

    function days(index, month) {
        if(!Array.isArray(index.days) || !index.days.every(entry =>
            entry && dayPattern.test(entry.day) && entry.day.slice(0, 7) === month && entry.path === month + "/" + entry.day + ".json")) {
            throw Error("Invalid timeline day index");
        }
        return index.days;
    }

    async function feeWindow(chainId, after, through, signal) {
        if(!(after > 0 && through > after)) return null;
        var firstDay = new Date(after * 1000).toISOString().slice(0, 10);
        var lastDay = new Date(through * 1000).toISOString().slice(0, 10);
        var base = root(chainId);
        var index = await read(chainId, base + "index.json", signal, true);
        if(!index) return null;

        var monthEntries = months(index).filter(entry => entry.month >= firstDay.slice(0, 7) && entry.month <= lastDay.slice(0, 7));
        var dayEntries = (await Promise.all(monthEntries.map(async entry =>
            days(await read(chainId, base + entry.path, signal), entry.month)))).flat()
            .filter(entry => entry.day >= firstDay && entry.day <= lastDay);

        var first = Infinity, last = -Infinity, spent = 0n;
        var seen = new Set();
        for(var offset = 0; offset < dayEntries.length; offset += 8) {
            var pages = await Promise.all(dayEntries.slice(offset, offset + 8).map(entry => read(chainId, base + entry.path, signal)));
            for(var page of pages) {
                if(!Array.isArray(page.transactions)) throw Error("Invalid timeline transactions");
                for(var tx of page.transactions) {
                    var stamp = Date.parse(tx && tx.time) / 1000;
                    if(!Number.isFinite(stamp)) throw Error("Invalid keeper transaction date");
                    if(stamp <= after || stamp > through) continue;
                    if(typeof tx.hash !== "string" || !/^0x[\da-f]{64}$/i.test(tx.hash)) throw Error("Invalid keeper transaction hash");
                    var hash = tx.hash.toLowerCase();
                    if(seen.has(hash)) continue;
                    if(typeof tx.feeWei !== "string" || !/^\d+$/.test(tx.feeWei)) throw Error("Missing keeper transaction fee");
                    seen.add(hash);
                    first = Math.min(first, stamp);
                    last = Math.max(last, stamp);
                    spent += BigInt(tx.feeWei);
                }
            }
        }
        return last > first ? {first, last, days: (last - first) / 86400, spent} : null;
    }

    return {root, read, months, days, feeWindow};
})();
