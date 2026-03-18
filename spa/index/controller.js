var IndexController = function(view) {
    var context = window.indexContext = this;
    context.view = view;
    var fullWithdrawalPercentage = "1000000000000000000";

    function withdrawalPercentage(value, participationPercentage) {
        return value === fullWithdrawalPercentage && participationPercentage.toString() === fullWithdrawalPercentage
            ? "999999999999999999"
            : value;
    }

    function noSafeWithdrawalRoute(error) {
        var data = error && error.data;
        var nested = error && error.error;
        return [error && error.message, data, data && data.data, data && data.originalError && data.originalError.data,
            nested && nested.message, nested && nested.data].some(value =>
            typeof value === 'string' && /NoSafeWithdrawalRoute|0xd6d19bef/i.test(value));
    }

    context.withdrawalQuoteMessage = function(error) {
        return noSafeWithdrawalRoute(error) ? "No safe swap route is available for this withdrawal." : "The withdrawal quote is unavailable.";
    };

    function currentSeasonFees(reward, block, decimals) {
        if(!block || reward._nextRebalanceEvent == null || reward.rewardPerEvent_ == null) return null;
        var remaining = BigInt(reward._nextRebalanceEvent) - BigInt(block.timestamp);
        var amount = remaining > 0n ? remaining * BigInt(reward.rewardPerEvent_) * BigInt(reward.participationPercentage) /
            BigInt(fullWithdrawalPercentage) : 0n;
        return formatMoney(fromDecimals(amount.toString(), decimals, true), 2);
    }

    var portfolioABI = [
        {name: 'portfolioHoldings', type: 'function', inputs: [], outputs: [
            {name: 'holdings', type: 'tuple[]', components: [{name: 'token', type: 'address'}, {name: 'treasuryAmount', type: 'uint256'}, {name: 'incomplete', type: 'bool'}]},
            {name: 'totalProvided', type: 'uint256'}, {name: 'accountingToken', type: 'address'}
        ]},
        {name: 'rewardState', type: 'function', inputs: [], outputs: [
            {name: 'seasonStart', type: 'uint256'}, {name: 'nextRebalanceEvent', type: 'uint256'},
            {name: 'assets', type: 'tuple[]', components: [{name: 'token', type: 'address'}, {name: 'amount', type: 'uint256'}, {name: 'incomplete', type: 'bool'}]}
        ]},
        {name: 'quotePortfolio', type: 'function', inputs: [
            {name: 'input', type: 'address'}, {name: 'output', type: 'address'}, {name: 'amounts', type: 'uint256[3]'}
        ], outputs: [{name: 'available', type: 'bool'}, {name: 'values', type: 'uint256[3]'}]}
    ];

    async function readPortfolioOverview(manager, reference, reward, block, session) {
        var key = [session.chainId, manager.options.address, reference.toLowerCase()].join(':');
        var cached = session.portfolioOverview;
        var valuation = cached && cached.key === key && cached.block === block ? cached.promise : null;
        if(!valuation) {
            valuation = readPortfolioValuation(manager, reference, block);
            session.portfolioOverview = {key, block, promise: valuation};
        }
        var result = await valuation;
        if(!result) return null;
        var share = BigInt(reward.participationPercentage);
        var scale = BigInt(fullWithdrawalPercentage);
        return {...result, heritage: (BigInt(result.globalStatus.totalValueLocked) * share / scale).toString(),
            globalStatus: {...result.globalStatus, rewardPerEvent: reward.rewardPerEvent_}};
    }

    async function readPortfolioValuation(manager, reference, block) {
        var reporting = new web3.eth.Contract(portfolioABI.slice(1), manager.options.address);
        var [balance, rewards] = await Promise.all([
            manager.methods.code().call({}, block).then(code =>
                new web3.eth.Contract(portfolioABI.slice(0, 1), code).methods.portfolioHoldings().call({}, block)
            ).catch(() => null),
            reporting.methods.rewardState().call({}, block).catch(() => null)
        ]);
        if(!balance || !rewards) return null;
        var assets = new Map(), missingCapital = new Set(), missingRewards = new Set();
        function row(token) {
            token = token.toLowerCase();
            if(!assets.has(token)) assets.set(token, ['0', '0', '0']);
            return assets.get(token);
        }
        for(var holding of balance.holdings) {
            row(holding.token)[0] = holding.treasuryAmount;
            if(holding.incomplete === true || holding.incomplete === 'true') missingCapital.add(holding.token.toLowerCase());
        }
        for(var asset of rewards.assets) {
            row(asset.token)[1] = asset.amount;
            if(asset.incomplete === true || asset.incomplete === 'true') missingRewards.add(asset.token.toLowerCase());
        }
        row(balance.accountingToken)[2] = balance.totalProvided;
        var entries = [...assets].filter(([, amounts]) => amounts.some(amount => BigInt(amount) !== 0n));
        var totals = [0n, 0n, 0n];
        var basisUnavailable = false;
        for(var i = 0; i < entries.length; i += 4) {
            await Promise.all(entries.slice(i, i + 4).map(async ([token, amounts]) => {
                var quote = await reporting.methods.quotePortfolio(token, reference, amounts).call({}, block).catch(() => null);
                if(quote && (quote.available === true || quote.available === 'true')) {
                    for(var index = 0; index < totals.length; index++) totals[index] += BigInt(quote[1][index]);
                    return;
                }
                if(BigInt(amounts[0])) missingCapital.add(token);
                if(BigInt(amounts[1])) missingRewards.add(token);
                if(BigInt(amounts[2])) basisUnavailable = true;
            }));
        }
        return {capitalIncomplete: missingCapital.size !== 0, rewardsIncomplete: missingRewards.size !== 0, basisUnavailable,
            globalStatus: {totalValueLocked: totals[0].toString(), nextSeasonReward: totals[1].toString(), totalProvided: totals[2].toString(),
                nextRebalanceEvent: rewards.nextRebalanceEvent, seasonStart: rewards.seasonStart}};
    }

    async function readOverviewWithdrawal(manager, token, from, participation, block, requestedBlock, session) {
        var key = [from.toLowerCase(), token.toLowerCase(), requestedBlock].join(':');
        var failures = session.overviewWithdrawalFailures || (session.overviewWithdrawalFailures = new Map());
        var failure = failures.get(key);
        if(failure && failure.until > Date.now()) throw failure.error;
        try {
            var globalStatus = await manager.methods.data(token).call({from: voidEthereumAddress}, block);
            var heritage = participation.toString() === '0' ? '0' : (await manager.methods.removeLiquidity(
                withdrawalPercentage(fullWithdrawalPercentage, participation), token).call({from}, block)).removedAmount;
            failures.delete(key);
            return {globalStatus, heritage};
        } catch(error) {
            if(!noSafeWithdrawalRoute(error)) throw error;
            failures.set(key, {until: Date.now() + 120000, error});
            throw error;
        }
    }

    context.sortSynopticPools = function(pools) {
        // Keep the Manager's order within each rebalance group.
        return pools.map((item, order) => ({ item, order })).sort((a, b) => {
            var group = Number(b.item.rebalanceNeeded) - Number(a.item.rebalanceNeeded);
            return group || a.order - b.order;
        }).map(entry => entry.item);
    };

    context.pendingPayout = function(pools) {
        var total = web3utils.toBN(0);
        for(var item of pools) {
            var surplus = web3utils.toBN(item.surplus0).add(web3utils.toBN(item.surplus1));
            var fee = web3utils.toBN(item.feeAmount0).add(web3utils.toBN(item.feeAmount1));
            var inProfit = web3utils.toBN(item.poolAmount0).add(web3utils.toBN(item.poolAmount1)).gte(web3utils.toBN(item.savedAmount0).add(web3utils.toBN(item.savedAmount1)));
            var share = fee.muln(inProfit ? 9 : 7).divn(10);
            total = total.add(surplus.gt(share) ? surplus : share);
        }
        return total;
    };

    function indexedPoolAmount(value, decimals) {
        var match = String(value).match(/^(\d+)(?:\.(\d+))?(?:e([+-]?\d+))?$/i);
        decimals = Number(decimals);
        if (!match || !Number.isInteger(decimals) || decimals < 0 || decimals > 255) return null;
        var fraction = match[2] || '';
        var digits = match[1] + fraction;
        var length = digits.length + decimals - fraction.length + Number(match[3] || 0);
        if (length > 333) return null;
        return digits.padEnd(length, '0').slice(0, Math.max(0, length)).replace(/^0+/, '') || '0';
    }

    function poolMetricsKey(items, referenceTokenAddress, block, chainId) {
        return [chainId, referenceTokenAddress.toLowerCase(), block].concat(items.map(item => item.poolAddress).sort()).join(':');
    }

    async function loadPoolMetrics(items, manager, referenceTokenAddress, block, session, current, basis, synopsisBlock) {
        var network = getAppNetwork(session.chainId);
        var provider = web3.currentProvider;
        var blockTag = web3utils.toHex(synopsisBlock);
        async function read(to, signature, outputs, encodedArgs) {
            var data = web3utils.sha3(signature).slice(0, 10) + (encodedArgs || '');
            var result = await provider.request({method: 'eth_call', params: [{to: to, data: data}, blockTag]});
            return web3.eth.abi.decodeParameters(outputs, result);
        }
        var engine = await manager.methods.code().call({}, blockTag).then(code =>
            read(code, 'portfolioPricingConfiguration()', ['address[]', 'address'])
        ).then(settings => /^0x[\da-f]{40}$/i.test(settings[1]) && settings[1] !== voidEthereumAddress ? settings[1] : null)
            .catch(() => null);
        var factories = new Map();
        function sourceFor(factory, pool) {
            if(!factories.has(factory)) factories.set(factory, (async () => {
                if(!engine) return {};
                var args = abi.encode(['address'], [factory]).slice(2);
                try {
                    var source = (await read(engine, 'source(address)', [{type: 'tuple', components: [
                        {name: 'factory', type: 'address'}, {name: 'kind', type: 'uint8'}, {name: 'name', type: 'string'}
                    ]}], args))[0];
                    if(source.factory.toLowerCase() !== factory) return {};
                    return {name: source.name.trim(), kind: Number(source.kind)};
                } catch(error) {
                    var supported = await read(engine, 'supportsPoolFactory(address)', ['bool'], abi.encode(['address'], [pool]).slice(2))
                        .then(result => result[0]).catch(() => null);
                    return {factoryAbsent: supported === false};
                }
            })());
            return factories.get(factory);
        }
        async function describe(item) {
            var address = item.poolAddress;
            var factory = await read(address, 'factory()', ['address']).then(result => result[0].toLowerCase()).catch(() => null);
            if(!factory) return {item: item};
            var source = await sourceFor(factory, address);
            var pool = {item, factory, factoryName: source.name, factoryAbsent: source.factoryAbsent, wrapper: source.kind === 3};
            if(source.kind && !pool.wrapper) return pool;
            try {
                var id = (await read(address, 'poolId()', ['bytes32']))[0].toLowerCase();
                var registered = (await read(factory, 'pools(bytes32)', ['address'], id.slice(2)))[0];
                if(registered.toLowerCase() === address.toLowerCase()) {
                    pool.wrapper = true;
                    pool.poolId = id;
                    var currencies = await Promise.all(['currency0()', 'currency1()'].map(signature => read(address, signature, ['address'])));
                    [pool.currency0, pool.currency1] = currencies.map(result => result[0].toLowerCase());
                }
            } catch(error) { /* Factory metadata is still available when pool reserves cannot be resolved. */ }
            return pool;
        }
        async function balance(token, address) {
            if (token.toLowerCase() === voidEthereumAddress) {
                return web3utils.toBN(await provider.request({method: 'eth_getBalance', params: [address, blockTag]})).toString();
            }
            return (await read(token, 'balanceOf(address)', ['uint256'], abi.encode(['address'], [address]).slice(2)))[0].toString();
        }
        async function batches(entries, load) {
            var results = [];
            for (var i = 0; i < entries.length && current(); i += 6) {
                results.push(...await Promise.all(entries.slice(i, i + 6).map(async entry => {
                    try { return await load(entry); } catch (error) { return null; }
                })));
            }
            return results.filter(Boolean);
        }

        var pools = await batches(items, describe);
        var ids = pools.filter(pool => pool.poolId).map(pool => pool.poolId);
        var indexed = {};
        for (var i = 0; block === 'latest' && i < ids.length && current(); i += 20) {
            var batch = ids.slice(i, i + 20);
            var abort = new AbortController();
            var timer = setTimeout(() => abort.abort(), 7000);
            try {
                var response = await fetch('https://api.dexscreener.com/latest/dex/pairs/' + network.dexscreenerNetwork + '/' + batch.join(','), {signal: abort.signal});
                if (!response.ok) continue;
                var data = await response.json();
                (data.pairs || []).forEach(function(pair) {
                    var id = String(pair.pairAddress).toLowerCase();
                    if (pair.chainId === network.dexscreenerNetwork && batch.includes(id)) indexed[id] = pair;
                });
            } catch (error) {
            } finally {
                clearTimeout(timer);
            }
        }

        function indexedAmounts(pool) {
            var pair = indexed[pool.poolId];
            if (!pair || !pair.liquidity || !pair.baseToken || !pair.quoteToken) return [null, null];
            var item = pool.item;
            var base = String(pair.baseToken.address).toLowerCase();
            var quote = String(pair.quoteToken.address).toLowerCase();
            function matches(address, currency, token) {
                return address === currency || currency === voidEthereumAddress && address === token.toLowerCase();
            }
            if (matches(base, pool.currency0, item.token0) && matches(quote, pool.currency1, item.token1)) {
                return [indexedPoolAmount(pair.liquidity.base, item.decimals0), indexedPoolAmount(pair.liquidity.quote, item.decimals1)];
            }
            if (matches(quote, pool.currency0, item.token0) && matches(base, pool.currency1, item.token1)) {
                return [indexedPoolAmount(pair.liquidity.quote, item.decimals0), indexedPoolAmount(pair.liquidity.base, item.decimals1)];
            }
            return [null, null];
        }
        async function metricsFor(pool) {
            var item = pool.item;
            var address = item.poolAddress;
            var [amount0, amount1] = pool.wrapper ? indexedAmounts(pool) : await Promise.all([
                balance(item.token0, address).catch(() => null),
                balance(item.token1, address).catch(() => null)
            ]);
            async function convert(token, amount) {
                if (amount === null || !current()) return null;
                if (amount === '0' || token.toLowerCase() === referenceTokenAddress.toLowerCase()) return amount;
                try {
                    var currency = basis ? basis.address : referenceTokenAddress;
                    var value = token.toLowerCase() === currency.toLowerCase() ? amount :
                        String(await manager.methods.convert(address, token, amount, currency).call(undefined, blockTag));
                    return basis ? basis.convert(value) : value;
                } catch (error) {
                    return null;
                }
            }
            var [reference0, reference1] = await Promise.all([convert(item.token0, amount0), convert(item.token1, amount1)]);
            var tvl = reference0 === null || reference1 === null ? null : web3utils.toBN(reference0).add(web3utils.toBN(reference1)).toString();
            return {address: address, amount0: amount0, amount1: amount1, reference0: reference0, reference1: reference1,
                tvl: tvl, referenceTokenAddress: referenceTokenAddress.toLowerCase(), poolId: pool.poolId,
                native0: pool.currency0 === voidEthereumAddress, native1: pool.currency1 === voidEthereumAddress,
                factory: pool.factory, factoryName: pool.factoryName, factoryAbsent: pool.factoryAbsent};
        }

        var metrics = {};
        (await batches(pools, metricsFor)).forEach(function(entry) { metrics[entry.address] = entry; });
        return metrics;
    }

    context.refreshBalance = async function refreshBalance() {
        var session = window.walletSession;
        var state = context.view.state;
        var tokenAddress = state[state.mode + 'TokenAddress'];
        if(!session || !session.active || !state.walletAddress || !tokenAddress) return;
        var mode = state.mode;
        var referenceAddress = state.referenceTokenAddress;
        var request = context.balanceRequest = (context.balanceRequest || 0) + 1;
        var current = () => session.active && session === window.walletSession && request === context.balanceRequest
            && context.view.state.walletAddress === state.walletAddress && context.view.state.mode === mode
            && context.view.state[mode + 'TokenAddress'] === tokenAddress;
        var balance, allowance;
        try {
            if(tokenAddress === voidEthereumAddress) {
                allowance = balance = String(await web3.eth.getBalance(session.address));
            } else {
                var results = await Promise.all([
                    call(tokenAddress, 'balanceOf(address)', session.address),
                    call(tokenAddress, 'allowance(address,address)', session.address, window.context.managerAddress)
                ]);
                [balance, allowance] = results.map(result => abi.decode(['uint256'], result)[0].toString());
            }
        } catch(e) {
            if(current()) context.view.setState({ balance: null, allowance: null, balanceInReference: null });
            return;
        }
        if(!current()) return;
        context.view.setState(previous => ({
            balance,
            allowance,
            balanceInReference: previous.balance === balance ? previous.balanceInReference : null
        }));
        if(mode !== 'addLiquidity' || !referenceAddress || tokenAddress.toLowerCase() === referenceAddress.toLowerCase()) return;
        var balanceInReference = null;
        try {
            balanceInReference = balance === '0' ? '0' : String(await context.getManager().methods.convert(voidEthereumAddress, tokenAddress, balance, referenceAddress).call());
        } catch(e) {
            if(current()) console.log(e);
        }
        if(current() && context.view.state.referenceTokenAddress === referenceAddress) context.view.setState({ balanceInReference });
    };

    context.getManager = function() {
        var session = requireWalletSession();
        return session.manager = session.manager || new web3.eth.Contract(window.context.ManagerABI, window.context.managerAddress);
    };

    context.refreshReferral = async function() {
        var session = requireWalletSession();
        try {
            var enabled = await context.getManager().methods.referrals(session.address).call();
            if(session.active) context.view.setState({ connectedIsReferral: enabled });
        } catch(e) {
            if(session.active) context.view.setState({ connectedIsReferral: false });
            console.log(e);
        }
    };

    context.approveForAddLiquidity = function approveForAddLiquidity(address, value) {
        requireWalletSession();
        return prepareAndSendTx((new web3.eth.Contract(window.context.IERC20ABI, address)).methods.approve(window.context.managerAddress, value), {
            returnReceipt : true,
            throwError : true
        }).then(context.refreshBalance);
    }

    context.addLiquidity = async function addLiquidity(address, value, subject) {
        var session = requireWalletSession();
        subject = (subject || '').trim() || voidEthereumAddress;
        if(!web3utils.isAddress(subject)) throw new Error("Invalid beneficiary address.");
        var manager = context.getManager();
        if(subject.toLowerCase() !== voidEthereumAddress && subject.toLowerCase() !== session.address.toLowerCase() && !context.view.state.isOwner) {
            if(!await manager.methods.referrals(session.address).call()) throw new Error("Protocol authorization is required to deposit for another address.");
        }
        if(!session.active) throw new Error("Wallet network or account changed.");
        return prepareAndSendTx(manager.methods.addLiquidity(address, value, context.view.state.referenceTokenAddress, subject), {
            returnReceipt : true,
            throwError : true,
            value : address === voidEthereumAddress ? value : "0"
        }).then(context.refreshBalance);
    }

    context.estimateLiquidityRewards = async function(address, amount, subject, outputTokenAddress) {
        var session = requireWalletSession();
        var manager = context.getManager();
        var network = getAppNetwork(session.chainId);
        var rewardSymbol = session.chainId === 8453 ? 'USDC' : 'USDG';
        var rewardToken = Object.keys(network.tokenRegistry).find(address => network.tokenRegistry[address].symbol === rewardSymbol);
        var outputToken = getTokenMetaByAddress(outputTokenAddress);
        if(!rewardToken || !outputToken) throw new Error('Reward token unavailable');
        var block = await web3.eth.getBlock('latest');
        ensureLiquidityForecastSession(session);
        var timestamp = parseInt(block.timestamp);
        var number = parseInt(block.number);
        var end = Math.floor(timestamp / 86400) * 86400;
        var reporting = await readPortfolioValuation(manager, rewardToken, number);
        if(reporting && (reporting.capitalIncomplete || reporting.basisUnavailable)) throw Error('A complete portfolio valuation is unavailable.');
        var data = reporting ? reporting.globalStatus : await manager.methods.data(rewardToken).call(undefined, number);
        ensureLiquidityForecastSession(session);
        var interval = parseInt(data.nextRebalanceEvent) - parseInt(data.seasonStart);
        if(interval !== 0 && interval !== 3600) throw new Error('Unexpected reward season interval');
        var beneficiary = subject && subject.toLowerCase() !== voidEthereumAddress ? subject : session.address;
        var [shares, historicalRewards] = await Promise.all([
            estimateDepositShare(session, manager, address, amount, beneficiary, rewardToken, data.totalProvided, number),
            liquidityRewardHistory(session, manager, end, 3600)
        ]);
        ensureLiquidityForecastSession(session);
        var rewardHistory = web3utils.toBN(historicalRewards);
        var unit = web3utils.toBN('1000000000000000000');
        var convert = async function(value) {
            return value.isZero() || rewardToken.toLowerCase() === outputTokenAddress.toLowerCase() ? value : web3utils.toBN(await manager.methods.convert(voidEthereumAddress, rewardToken, value.toString(), outputTokenAddress).call(undefined, number));
        };
        async function currentCapital() {
            if(shares.current.isZero()) return {originallyProvided: '0', removedAmount: '0'};
            if(!reporting) return manager.methods.removeLiquidity(withdrawalPercentage(fullWithdrawalPercentage, shares.current), outputTokenAddress).call({from: beneficiary}, number);
            var value = web3utils.toBN(data.totalValueLocked).mul(shares.current).div(unit).toString();
            var basis = web3utils.toBN(data.totalProvided).mul(shares.current).div(unit).toString();
            if(rewardToken.toLowerCase() === outputTokenAddress.toLowerCase()) return {removedAmount: value, originallyProvided: basis};
            var reader = new web3.eth.Contract(portfolioABI.slice(2), manager.options.address);
            var quote = await reader.methods.quotePortfolio(rewardToken, outputTokenAddress, [value, '0', basis]).call({}, number);
            if(quote.available !== true && quote.available !== 'true') throw Error('The reference token price is unavailable.');
            return {removedAmount: quote[1][0], originallyProvided: quote[1][2]};
        }
        var [capital, convertedRewards, creditedDeposit] = await Promise.all([
            currentCapital(),
            convert(rewardHistory),
            convert(shares.credited)
        ]);
        ensureLiquidityForecastSession(session);
        var startingValue = web3utils.toBN(capital.removedAmount);
        var tokenAmount = value => parseFloat(fromDecimals(value.toString(), outputToken.decimals, true));
        var capitalResult = startingValue.sub(web3utils.toBN(capital.originallyProvided));
        var investedValue = tokenAmount(startingValue.add(creditedDeposit));
        var marketRatio = rewardMarketRatio(data);
        var dailyReward = tokenAmount(convertedRewards.mul(shares.projected).div(unit)) / 28 * marketRatio;
        var annualMultiplier = readAnnualHeritageMultiplier();
        var sharePercent = share => formatMoney(fromDecimals(share.muln(100).toString(), 18, true), 4);
        var totals = marketRatio === null ? [] : [3, 6, 9, 12].map(function(months) {
            var days = liquidityHorizonSeconds(timestamp, months) / 86400;
            var scale = capitalProjection(annualMultiplier, days);
            var reward = dailyReward * days * scale.average;
            return { months, reward, total : investedValue * scale.closing + reward };
        });
        var largestTotal = Math.max(...totals.map(item => item.total));
        return {
            start : end - 28 * 86400,
            end,
            startingValue : formatForecastAmount(tokenAmount(startingValue)),
            capitalResult : formatForecastAmount(tokenAmount(capitalResult)),
            capitalLoss : capitalResult.isNeg(),
            annualMultiplier,
            marketRatio : marketRatio === null ? null : formatMoney(marketRatio, 4),
            currentParticipation : sharePercent(shares.current),
            projectedParticipation : sharePercent(shares.projected),
            alreadyFullShare : shares.current.toString() === '1000000000000000000' && shares.projected.eq(shares.current),
            usesDepositQuote : shares.usesDepositQuote,
            estimates : totals.map(function(item) {
                return {
                    months : item.months,
                    value : formatForecastAmount(item.total),
                    rewards : formatForecastAmount(item.reward),
                    roi : investedValue > 0 ? formatMoney(item.reward / investedValue * 100, 0) : null,
                    barWidth : largestTotal > 0 ? item.total / largestTotal * 100 : 0
                };
            })
        };
    };

    function ensureLiquidityForecastSession(session) {
        if(!session.active || session !== window.walletSession) throw new Error('Wallet network or account changed');
    }

    async function estimateDepositShare(session, manager, address, amount, beneficiary, rewardToken, totalProvided, blockNumber) {
        var unit = web3utils.toBN('1000000000000000000');
        var value = web3utils.toBN(amount);
        var position = await manager.methods.claimReward(rewardToken).call({ from : beneficiary }, blockNumber);
        var currentShare = web3utils.toBN(position.participationPercentage);
        if(value.isZero()) return { current : currentShare, projected : currentShare, credited : value };
        ensureLiquidityForecastSession(session);
        var owner = (await manager.methods.owner().call(undefined, blockNumber)).toLowerCase();
        var isOwner = session.address.toLowerCase() === owner;
        var pool = web3utils.toBN(totalProvided);
        if(!isOwner && session.chainId !== 8453) {
            ensureLiquidityForecastSession(session);
            try {
                var simulation = await manager.methods.addLiquidity(address, amount, rewardToken, beneficiary).call({
                    from : session.address,
                    value : address === voidEthereumAddress ? amount : '0'
                }, blockNumber);
                var projected = web3utils.toBN(simulation.updatedParticipationPercentage);
                var credited = projected.mul(pool.add(web3utils.toBN(simulation.addedAmount))).sub(currentShare.mul(pool)).div(unit);
                return { current : currentShare, projected, credited : credited.isNeg() ? web3utils.toBN(0) : credited };
            } catch(e) {
                ensureLiquidityForecastSession(session);
            }
        }
        ensureLiquidityForecastSession(session);
        var deposit = address.toLowerCase() === rewardToken.toLowerCase() ? value : web3utils.toBN(await manager.methods.convert(voidEthereumAddress, address, amount, rewardToken).call(undefined, blockNumber));
        if(deposit.isZero()) throw new Error('Deposit quote unavailable');
        var creditedBps = isOwner ? 10000 : beneficiary.toLowerCase() === owner ? 9875 : 9750;
        var weightedDeposit = deposit.mul(unit).muln(creditedBps).divn(10000);
        var projectedShare = currentShare.mul(pool).add(weightedDeposit).div(pool.add(deposit));
        return { current : currentShare, projected : projectedShare, credited : weightedDeposit.div(unit), usesDepositQuote : true };
    }

    function liquidityHorizonSeconds(timestamp, months) {
        var date = new Date(timestamp * 1000);
        var day = date.getUTCDate();
        date.setUTCDate(1);
        date.setUTCMonth(date.getUTCMonth() + months);
        var last = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + 1, 0)).getUTCDate();
        date.setUTCDate(Math.min(day, last));
        return date.getTime() / 1000 - timestamp;
    }

    function liquidityRewardHistory(session, manager, end, interval) {
        var key = networkStorageKey(['liquidityRewardHistory', manager.options.address, end, interval].join(':').toLowerCase());
        var stored = readStored(key);
        if(typeof stored === 'string' && /^\d+$/.test(stored)) return Promise.resolve(stored);
        if(context.liquidityHistory?.key === key && context.liquidityHistory.session === session) return context.liquidityHistory.promise;
        var start = end - 28 * 86400;
        var promise = Promise.all([blockAt(start - interval, session), blockAt(end, session)]).then(async function(blocks) {
            ensureLiquidityForecastSession(session);
            var logs = await managerLogs([web3utils.sha3('SeasonStarted(uint256,uint256)')], blocks[0].number, blocks[1].number - 1, session);
            var total = sumLiquiditySeasonRewards(logs, start, end, interval).toString();
            ensureLiquidityForecastSession(session);
            window.localStorage.setItem(key, JSON.stringify(total));
            return total;
        });
        context.liquidityHistory = { key, session, promise };
        promise.catch(function() {
            if(context.liquidityHistory?.promise === promise) context.liquidityHistory = null;
        });
        return promise;
    }

    function sumLiquiditySeasonRewards(logs, start, end, interval) {
        if(!logs.length) throw new Error('No reward season history found');
        var seasons = new Set();
        var total = web3utils.toBN(0);
        for(var log of logs) {
            var values = web3.eth.abi.decodeParameters(['uint256', 'uint256'], log.data);
            var stop = parseInt(values[1]);
            if(seasons.has(stop)) continue;
            seasons.add(stop);
            var seconds = Math.max(0, Math.min(end, stop) - Math.max(start, stop - interval));
            total = total.add(web3utils.toBN(values[0]).muln(seconds));
        }
        return total;
    }

    var harvestPolicyABI = [{ type: 'function', name: 'harvestPolicy', stateMutability: 'view', inputs: [], outputs: [{ name: 'enabled', type: 'bool' }, { name: 'harvestGapSeconds', type: 'uint256' }] }];
    var synopsisAllocationABI = [{
        type: 'function',
        name: 'synopsisAllocation',
        stateMutability: 'nonpayable',
        inputs: [{ name: 'referenceToken', type: 'address' }, { name: 'converted', type: 'bool' }],
        outputs: [{
            name: 'rows',
            type: 'tuple[]',
            components: [
                { name: 'poolAddress', type: 'address' },
                { name: 'original0', type: 'uint256' },
                { name: 'original1', type: 'uint256' },
                { name: 'original0Available', type: 'bool' },
                { name: 'original1Available', type: 'bool' }
            ]
        }]
    }];

    var synopsisRebalanceABI = [{
        type: 'function',
        name: 'synopsisRebalance',
        stateMutability: 'view',
        inputs: [],
        outputs: [
            { name: 'observedAt', type: 'uint256' },
            { name: 'outsideWaitSeconds', type: 'uint32' },
            { name: 'rows', type: 'tuple[]', components: [
                { name: 'poolAddress', type: 'address' },
                { name: 'currentTick', type: 'int24' },
                { name: 'outsideSince', type: 'uint256' },
                { name: 'ranges', type: 'tuple[]', components: [
                    { name: 'lower', type: 'int24' },
                    { name: 'upper', type: 'int24' }
                ] }
            ] }
        ]
    }];

    function withLegacyField(outputs, field, before) {
        var index = outputs.findIndex(output => output.name === before);
        return [...outputs.slice(0, index), field, ...outputs.slice(index)];
    }

    async function readSynopsisCall(contract, method, outputs, historicalOutputs, block) {
        var encoded = await web3.eth.call({
            to: contract.options.address,
            from: voidEthereumAddress,
            data: method.encodeABI()
        }, block);
        for(var layout of [outputs, historicalOutputs]) {
            try {
                var decoded = web3.eth.abi.decodeParameters(layout, encoded);
                var values = layout.map((_, index) => decoded[index]);
                if(web3.eth.abi.encodeParameters(layout, values).toLowerCase() === encoded.toLowerCase()) return decoded;
            } catch(e) { /* Try the historical ABI. */ }
        }
        throw new Error('Unrecognized synopsis response');
    }

    function readSynopsisStatus(manager, referenceToken, converted, block) {
        var outputs = manager.options.jsonInterface.find(entry => entry.name === 'status').outputs;
        var tuple = outputs[0];
        var historical = [{...tuple, components: withLegacyField(tuple.components,
            {name: 'convertedSurplus', type: 'uint256'}, 'rebalancedAmount0')}];
        return readSynopsisCall(manager, manager.methods.status(referenceToken, converted), outputs, historical, block)
            .then(result => result[0]);
    }

    async function readPositionValuation(manager, referenceToken, converted, block) {
        var network = getAppNetwork();
        var accounting = network.positionFallbackTokenAddress;
        if(!accounting || accounting.toLowerCase() === referenceToken.toLowerCase()) {
            return {rows: await readSynopsisStatus(manager, referenceToken, converted, block), referenceToken};
        }

        if(referenceToken.toLowerCase() !== network.referenceTokenAddress.toLowerCase()) {
            try {
                return {rows: await readSynopsisStatus(manager, referenceToken, converted, block), referenceToken};
            } catch(error) {
                return {rows: await readSynopsisStatus(manager, accounting, converted, block), referenceToken: accounting};
            }
        }

        // Convert the accounting snapshot as a whole using a stablecoin quote at the same block.
        var reporting = new web3.eth.Contract(portfolioABI.slice(2), manager.options.address);
        var unit = 10n ** 18n;
        var [snapshot, quote] = await Promise.allSettled([
            readSynopsisStatus(manager, accounting, converted, block),
            reporting.methods.quotePortfolio(accounting, referenceToken, [unit.toString(), '0', '0']).call({}, block)
        ]);
        if(snapshot.status === 'fulfilled' && quote.status === 'fulfilled' &&
            (quote.value[0] === true || quote.value[0] === 'true') && BigInt(quote.value[1][0]) > 0n) {
            var rate = BigInt(quote.value[1][0]);
            var convert = value => (BigInt(value) * rate / unit).toString();
            var fields = ['leftBound', 'positionPrice', 'currentPrice', 'rightBound'];
            if(converted) fields.push('savedAmount0', 'savedAmount1', 'feeAmount0', 'feeAmount1', 'poolAmount0', 'poolAmount1',
                'oldAmount0', 'oldAmount1', 'difference0', 'difference1', 'surplus0', 'surplus1', 'rebalancedAmount0', 'rebalancedAmount1');
            var rows = snapshot.value.map(row => {
                var translated = {...row, belowTarget: BigInt(row.difference0) < 0n || BigInt(row.difference1) < 0n};
                fields.forEach(field => { translated[field] = convert(row[field]); });
                return translated;
            });
            return {rows, referenceToken, basis: {address: accounting, convert}};
        }

        try {
            return {rows: await readSynopsisStatus(manager, referenceToken, converted, block), referenceToken};
        } catch(error) {
            if(snapshot.status !== 'fulfilled') throw error;
            return {rows: snapshot.value, referenceToken: accounting};
        }
    }

    async function readSynopsisDetails(manager, referenceToken, converted, block) {
        var codeAddress = await manager.methods.code().call({}, block);
        var code = new web3.eth.Contract(synopsisAllocationABI.concat(synopsisRebalanceABI), codeAddress);
        var allocationOutputs = synopsisAllocationABI[0].outputs;
        var tuple = allocationOutputs[0];
        var historicalAllocation = [{...tuple, components: withLegacyField(tuple.components,
            {name: 'weight', type: 'uint256'}, 'original0')}];
        var rebalanceOutputs = synopsisRebalanceABI[0].outputs;
        var historicalRebalance = withLegacyField(rebalanceOutputs, {name: 'startTicks', type: 'uint24'}, 'outsideWaitSeconds');
        var [allocation, rebalance] = await Promise.all([
            readSynopsisCall(code, code.methods.synopsisAllocation(referenceToken, converted), allocationOutputs, historicalAllocation, block)
                .then(result => result[0]).catch(() => []),
            readSynopsisCall(code, code.methods.synopsisRebalance(), rebalanceOutputs, historicalRebalance, block).catch(() => null)
        ]);
        return [
            new Map(allocation.map(row => [row.poolAddress.toLowerCase(), row])),
            new Map((rebalance?.rows || []).filter(row => row.ranges.length).map(row => [row.poolAddress.toLowerCase(), {
                tick: Number(row.currentTick),
                outsideSince: Number(row.outsideSince),
                observedAt: Number(rebalance.observedAt),
                startTicks: rebalance.startTicks == null ? null : Number(rebalance.startTicks),
                outsideWaitSeconds: Number(rebalance.outsideWaitSeconds),
                ranges: row.ranges.map(range => [Number(range.lower), Number(range.upper)])
            }]))
        ];
    }

    function synopsisOriginal(value, available, projected) {
        if(available !== true && available !== 'true') return {amount: null, difference: null};
        var original = web3utils.toBN(value);
        return {amount: original.toString(), difference: web3utils.toBN(projected).sub(original).toString()};
    }

    context.readHarvestPolicy = async function() {
        requireWalletSession();
        var manager = context.getManager();
        var codeAddress = await manager.methods.code().call();
        var policy = await new web3.eth.Contract(harvestPolicyABI, codeAddress).methods.harvestPolicy().call();
        var block = await web3.eth.getBlock('latest');
        return {
            enabled: policy.enabled === true || policy.enabled === 'true',
            harvestGapSeconds: parseInt(policy.harvestGapSeconds),
            chainTime: parseInt(block.timestamp) * 1000,
            readAt: Date.now()
        };
    };

    context.checkReferral = function(address) {
        requireWalletSession();
        return context.getManager().methods.referrals(web3utils.toChecksumAddress(address)).call();
    }

    context.manageReferrals = function(toAdd, toRemove) {
        var session = requireWalletSession();
        function parseAddresses(value) {
            var addresses = value.trim().split(/[\s,;]+/).filter(Boolean);
            if(addresses.some(address => !web3utils.isAddress(address))) throw new Error("Enter valid referral addresses separated by commas or new lines.");
            return [...new Set(addresses.map(address => web3utils.toChecksumAddress(address)))];
        }
        var additions = parseAddresses(toAdd), removals = parseAddresses(toRemove);
        if(!additions.length && !removals.length) throw new Error("Enter at least one referral address.");
        return prepareAndSendTx(context.getManager().methods.manageReferrals(additions, removals), { returnReceipt: true, throwError: true }).then(async receipt => {
            if(session.active) await context.refreshReferral();
            return receipt;
        });
    }

    context.removeLiquidity = async function removeLiquidity(address, value, readonly) {
        var session = requireWalletSession();
        var manager = context.getManager();
        var from = readonly ? context.view.state.walletAddress : session.address;
        var blockNumber;
        value = value.toString();
        if (value === fullWithdrawalPercentage) {
            blockNumber = await web3.eth.getBlockNumber();
            ensureLiquidityForecastSession(session);
            var position = await manager.methods.claimReward(address).call({from}, blockNumber);
            value = withdrawalPercentage(value, position.participationPercentage);
        }
        if (!session.active || window.walletSession !== session) {
            throw new Error("Wallet network or account changed.");
        }
        var method = manager.methods.removeLiquidity(value, address);
        return readonly ? method.call({from}, blockNumber) : prepareAndSendTx(method, {throwError: true});
    }

    function poolWorkRows(indices, row) {
        return [...Array.from({length: row}, () => []), indices];
    }

    async function getPoolWorkRow(manager) {
        var readRow = signature => web3.currentProvider.request({method: 'eth_call', params: [
            {to: manager.options.address, data: web3utils.sha3(signature).slice(0, 10)}, 'latest'
        ]}).catch(error => {
            if(!/revert/i.test(error.message || "")) throw error;
            return '0x';
        });
        var data = await readRow("poolWorkRow()");
        if(data !== '0x') return Number(BigInt(data));
        data = await readRow("marketWorkRow()");
        return data === '0x' ? 2 : Number(BigInt(data)) + 1;
    }

    async function getSyncIndices(manager) {
        var code = await manager.methods.code().call();
        var data = await web3.currentProvider.request({
            method: 'eth_call',
            params: [{
                from: manager.options.address,
                to: code,
                data: web3utils.sha3('syncPools(uint256[],bool)').slice(0, 10) + abi.encode(['uint256[]', 'bool'], [[], false]).slice(2)
            }, 'latest']
        });
        var [indices] = abi.decode(['int256[]'], data);
        if(indices.some(index => index < -1n)) throw new Error('Invalid pool selection from Code.');
        return [...new Set(indices.filter(index => index >= 0n).map(String))];
    }

    context.rebalance = async function rebalance() {
        var session = requireWalletSession();
        var manager = context.getManager();
        var poolRow = await getPoolWorkRow(manager);
        var idx = await getSyncIndices(manager);
        if(!session.active) throw new Error("Wallet network or account changed.");
        if(idx.length === 0) {
            context.init();
            return;
        }
        var originalException;
        var times = 3;
        while(true) {
            try {
                for(var i = 0; i < times; i++) {
                    if(!session.active) throw new Error("Wallet network or account changed.");
                    await manager.methods.x7(poolWorkRows(idx, poolRow)).estimateGas({
                        from : session.address,
                        gas : 16700000
                    });
                    await sleep(1500);
                }
                break;
            } catch(e) {
                originalException = originalException || e;
                var message = (e.message || e).toString().toLowerCase().trim();
                if(message != "returned error: execution reverted" && message.split(" ").join("").split("'").join('"').indexOf('"cause":null') === -1) {
                    throw e;
                }
                idx.pop();
                if(idx.length === 0) {
                    throw originalException || e;
                } 
            }
        }
        if(!session.active) throw new Error("Wallet network or account changed.");
        return prepareAndSendTx(manager.methods.x7(poolWorkRows(idx, poolRow)));
    }

    context.claimReward = function claimReward() {
        return prepareAndSendTx(context.getManager().methods.claimReward(context.view.state.referenceTokenAddress));
    }

    async function prepareAndSendTx(method, options = {}) {
        var session = requireWalletSession();
        context.timeout && clearTimeout(context.timeout);
        var account = session.address;
        var tx = {
            from : account,
            chainId : web3utils.numberToHex(session.chainId),
            value : '0x0',
            gas : 16700000
        };
        options.value !== undefined && options.value !== '0' && (tx.value = web3utils.numberToHex(options.value));
        tx = {
            ...tx,
            to: method._parent.options.address,
            data: method.encodeABI(),
            gasPrice: web3utils.numberToHex(await web3.eth.getGasPrice())
        };
        try {
            if(!session.active) throw new Error("Wallet network or account changed.");
            var receipt = await web3.eth.sendTransaction(tx);
            console.log(receipt);
            context.init();
            if(options.returnReceipt) {
                await new Promise(ok => setTimeout(ok, 2000));
                return receipt;
            } else {
                window.open(getEtherscanAddress('tx/' + receipt.transactionHash, session.chainId), '_blank', 'noopener,noreferrer');
            }
        } catch(e) {
            console.log(e);
            if(options.throwError) {
                throw e;
            } else {
                alert("Error: " + (e.message || e).toString());
            }
        }
    }

    window.timeMachine = async function timeMachine(blockNumber) {
        if(Array.isArray(blockNumber)) {
            for(var b of blockNumber) {
                await window.timeMachine(b);
                context.timeout && clearTimeout(context.timeout);
                await new Promise(ok => setTimeout(ok, 5000));
            }
            return await window.timeMachine();
        }
        !blockNumber && window.sessionStorage.removeItem(networkStorageKey("blockNumber"));
        blockNumber && window.sessionStorage.setItem(networkStorageKey("blockNumber"), blockNumber);
        await context.init();
    }

    async function refreshPositions(manager, referenceTokenAddress, referenceTokenDecimals, synopticConverted, blockNumber, session, current, isOwner) {
        var synopsisBlock = blockNumber === "latest" ? await web3.eth.getBlockNumber() : blockNumber;
        if(!current()) return;
        var valuation = await readPositionValuation(manager, referenceTokenAddress, synopticConverted, synopsisBlock);
        var statusRows = valuation.rows;
        var basis = valuation.basis;
        if(valuation.referenceToken.toLowerCase() !== referenceTokenAddress.toLowerCase()) {
            referenceTokenAddress = valuation.referenceToken;
            referenceTokenDecimals = (getTokenMetaByAddress(referenceTokenAddress) || await fetchTokenMeta(referenceTokenAddress)).decimals;
        }
        var details = readSynopsisDetails(manager, basis ? basis.address : referenceTokenAddress, synopticConverted, synopsisBlock)
            .catch(() => [new Map(), new Map()]);
        if(!current()) return;
        var syncedPools = context.sortSynopticPools(statusRows.filter(item => {
            if(item.poolAddress.toLowerCase() === voidEthereumAddress.toLowerCase()) return false;
            // Older contracts also return empty roster slots in the position status.
            return [item.leftBound, item.rightBound, item.poolAmount0, item.poolAmount1, item.feeAmount0, item.feeAmount1]
                .some(value => BigInt(value) !== 0n);
        }));
        // Share the same block and reporting currency with the wallet payout calculation.
        var convertedSnapshot = !synopticConverted && syncedPools.length
            ? readPositionValuation(manager, referenceTokenAddress, true, synopsisBlock).catch(() => null)
            : null;
        var positions = [];
        var incomplete = [];
        var tokens = new Map();
        function tokenMeta(address) {
            if(!tokens.has(address)) tokens.set(address, fetchTokenMeta(address).then(meta => {
                if(current()) saveTokenMeta(meta);
                return meta;
            }).catch(() => null));
            return tokens.get(address);
        }
        for(var item of syncedPools) {
            if(!current()) return;
            var token0 = item.token0Address;
            var token1 = item.token1Address;
            var [meta0, meta1] = await Promise.all([tokenMeta(token0), tokenMeta(token1)]);
            if(!meta0 || !meta1) {
                if(BigInt(item.poolAmount0) !== 0n || BigInt(item.poolAmount1) !== 0n) {
                    incomplete.push({poolAddress: item.poolAddress, token0, token1});
                }
                continue;
            }
            var symbol0 = meta0.symbol;
            var decimals0 = meta0.decimals;
            var symbol1 = meta1.symbol;
            var decimals1 = meta1.decimals;
            var position = {
                index : item.index,
                syncAvailable : context.toRebalance.includes(BigInt(item.poolAddress).toString()),
                poolAddress : item.poolAddress,
                token0,
                symbol0,
                decimals0,
                token1,
                symbol1,
                decimals1,
                savedAmount0 : item.savedAmount0,
                savedAmount1 : item.savedAmount1,
                originalToken0Amount : null,
                originalToken1Amount : null,
                feeAmount0 : item.feeAmount0,
                feeAmount1 : item.feeAmount1,
                poolAmount0 : item.poolAmount0,
                poolAmount1 : item.poolAmount1,
                token0Amount : item.oldAmount0,
                token1Amount : item.oldAmount1,
                difference0 : null,
                difference1 : null,
                surplus0 : item.surplus0,
                surplus1 : item.surplus1,
                amountsConverted : synopticConverted,
                referenceTokenAddress,
                after0 : item.rebalancedAmount0,
                after1 : item.rebalancedAmount1,
                statusResult : item.rebalanceNeeded ? 2 : (item.belowTarget ?? (BigInt(item.difference0) < 0n || BigInt(item.difference1) < 0n)) ? 0 : item.surplus0 !== '0' || item.surplus1 !== '0' ? 1 : 0,
                positionPrice : fromDecimals(item.positionPrice, referenceTokenDecimals, true),
                currentPrice : fromDecimals(item.currentPrice, referenceTokenDecimals, true),
                prices : [
                    fromDecimals(item.leftBound, referenceTokenDecimals, true),
                    0,0,0,0,
                    fromDecimals(item.rightBound, referenceTokenDecimals, true)
                ]
            };
            var reverseBounds = BigInt(item.leftBound) > BigInt(item.rightBound);
            position.priceReversesTick = reverseBounds && BigInt(item.rightBound) > 0n;
            if(reverseBounds) {
                position.prices = position.prices.reverse();
            }
            positions.push(position);
        }

        if(!current()) return;
        var metricsKey = poolMetricsKey(positions, referenceTokenAddress, blockNumber, session.chainId);
        var cachedMetrics = context.poolMetricsCache;
        if (cachedMetrics && cachedMetrics.key === metricsKey) {
            positions = positions.map(item => Object.assign({}, item, {poolMetrics: cachedMetrics.metrics[item.poolAddress] || null}));
        }
        var snapshot = await convertedSnapshot;
        if(!current()) return;
        var convertedPools = synopticConverted ? syncedPools :
            snapshot && snapshot.referenceToken.toLowerCase() === referenceTokenAddress.toLowerCase() ? snapshot.rows : null;
        context.view.setState({positionsReadError: false, poolRoster: incomplete, positionsReferenceTokenAddress: referenceTokenAddress,
            convertedPools});
        context.view.emit('initRefresh', [positions, context.toRebalance.length !== 0, isOwner]);
        details.then(([allocation, rebalance]) => {
            if(!current()) return;
            context.view.setState(previous => ({
                positions: (previous.positions || []).map(position => {
                    var key = position.poolAddress.toLowerCase();
                    var original = allocation.get(key);
                    var original0 = original && (basis && synopticConverted ? basis.convert(original.original0) : original.original0);
                    var original1 = original && (basis && synopticConverted ? basis.convert(original.original1) : original.original1);
                    var amount0 = synopsisOriginal(original0, original?.original0Available, position.after0);
                    var amount1 = synopsisOriginal(original1, original?.original1Available, position.after1);
                    return Object.assign({}, position, {rebalanceRange: rebalance.get(key),
                        originalToken0Amount: amount0.amount, originalToken1Amount: amount1.amount,
                        difference0: amount0.difference, difference1: amount1.difference});
                })
            }));
        }).catch(() => {});
        if(isOwner && blockNumber === "latest") {
            getSyncIndices(manager).then(indices => {
                if(!current()) return;
                context.toRebalance = indices;
                context.view.setState(previous => ({
                    rebalance: indices.length > 0,
                    positions: (previous.positions || []).map(position => Object.assign({}, position, {
                        syncAvailable: indices.includes(BigInt(position.poolAddress).toString())
                    }))
                }));
            }).catch(() => {});
        }
        if (positions.length && (!cachedMetrics || cachedMetrics.key !== metricsKey || Date.now() >= cachedMetrics.expires)) {
            var metrics = await loadPoolMetrics(positions, manager, referenceTokenAddress, blockNumber, session, current, basis, synopsisBlock).catch(() => ({}));
            if (current()) {
                context.poolMetricsCache = {key: metricsKey, expires: Date.now() + 60000, metrics: metrics};
                context.view.setState(previous => ({
                    positions: (previous.positions || []).map(item => Object.assign({}, item, {poolMetrics: metrics[item.poolAddress] || null}))
                }));
            }
        }
        return {convertedPools, synopsisBlock, referenceTokenAddress};
    }

    context.init = async function init() {
        context.timeout && clearTimeout(context.timeout);
        var timeoutLimit = 10000;
        var session = window.walletSession;
        if(!session || !session.active) return;
        var version = context.refreshVersion = (context.refreshVersion || 0) + 1;
        var current = () => session.active && version === context.refreshVersion;
        if(!window.web3?.currentProvider || !context?.view?.state?.walletAddress || !context?.view?.state?.referenceTokenAddress) {
            return context.timeout = setTimeout(context.init, timeoutLimit);
        }
        try {
            var from = web3util.utils.toChecksumAddress(context.view.state.walletAddress);
            context.toRebalance = [];
            var manager = context.getManager();
            var referenceTokenAddress = context.view.state.referenceTokenAddress;
            var referenceToken = getTokenMetaByAddress(referenceTokenAddress);
            var referenceTokenDecimals = referenceToken.decimals;
            var referenceTokenTicker = referenceToken.symbol;
            var owner = web3util.utils.toChecksumAddress(await manager.methods.owner().call());
            if(!current()) return;
            var isOwner = owner === from;
            context.view.setState({ connectedIsOwner: owner.toLowerCase() === session.address.toLowerCase() });
            
            context.view.emit('initRefresh', [undefined, false, isOwner]);
            var blockNumber = parseInt(window.sessionStorage.getItem(networkStorageKey("blockNumber"))) || "latest";
            var synopticConverted = window.localStorage.synopticConverted === 'true';
            var positionRefresh = refreshPositions(manager, referenceTokenAddress, referenceTokenDecimals, synopticConverted,
                blockNumber, session, current, isOwner).catch(() => {
                if(!current()) return null;
                context.view.setState({positionsReadError: true, poolRoster: []});
                return null;
            });
            var claimRewardResult;
            var claimableReward;
            var summarize;
            var initRefreshData;
            var pendingKey;
            var overviewBlock = await web3.eth.getBlock(blockNumber).catch(() => null);
            if(!current()) return;
            var overviewBlockNumber = overviewBlock?.number ?? blockNumber;
            try {
                claimRewardResult = await manager.methods.claimReward(referenceTokenAddress).call({from}, overviewBlockNumber);
                if(!current()) return;
                var hasFarmingBalance = claimRewardResult.participationPercentage.toString() !== '0' || claimRewardResult.claimedReward.toString() !== '0';
                context.view.updateFarmingBalance(hasFarmingBalance);

                var perc = parseFloat(fromDecimals(claimRewardResult.participationPercentage, 18, true));

                var taxRateRewards = readRate('taxRate', 33);
                var stampDutyRate = readRate('stampDutyRate', 0.2);
                var whatIfAmount = Math.max(0, parseFloat(window.localStorage.getItem('whatIfAmount')) || 0);
                var net = isOwner && window.localStorage.net === 'true';

                var stillInvested = (claimRewardResult.stillInvested.toString().startsWith("-") ? claimRewardResult.stillInvested.toString().slice(1) : '0');
                claimableReward = claimRewardResult.claimedReward;
                context.view.emit('initRefresh', [undefined, false, isOwner, claimableReward]);
                var reporting = await readPortfolioOverview(manager, referenceTokenAddress, claimRewardResult, overviewBlockNumber, session);
                if(!current()) return;
                if(reporting && (reporting.capitalIncomplete || reporting.rewardsIncomplete || reporting.basisUnavailable)) {
                    context.view.setState({walletReadError: false});
                    context.view.emit('initRefresh', [undefined, false, isOwner, claimableReward, {
                        valuationUnavailable: true, portfolioReporting: true,
                        portfolioSubtotal: formatMoney(fromDecimals(reporting.heritage, referenceTokenDecimals, true), 2),
                        portfolioSubtotalOnly: reporting.capitalIncomplete,
                        currentSeasonFees: currentSeasonFees(claimRewardResult, overviewBlock, referenceTokenDecimals),
                        alreadyCollected: formatMoney(fromDecimals(claimRewardResult.previouslyClaimedReward, referenceTokenDecimals, true), 2),
                        stillInvested: formatMoney(fromDecimals(stillInvested, referenceTokenDecimals, true), 4),
                        stillInvestedRaw: claimRewardResult.stillInvested.toString(),
                        hasParticipation: perc !== 0 || stillInvested !== '0'
                    }]);
                    return;
                }
                var {globalStatus, heritage} = reporting || await readOverviewWithdrawal(manager, referenceTokenAddress, from,
                    claimRewardResult.participationPercentage, overviewBlockNumber, blockNumber, session);
                if(!current()) return;
                var nextSeasonReward = globalStatus.nextSeasonReward;
                nextSeasonReward = parseInt(nextSeasonReward) * perc;
                nextSeasonReward = numberToString(nextSeasonReward).split('.')[0];

                var blockTimestamp = Number((overviewBlock || await web3.eth.getBlock(overviewBlockNumber)).timestamp);
                var futureReward = claimRewardResult.participationPercentage.toString() === "0" ? 0 : parseInt(globalStatus.nextRebalanceEvent) - blockTimestamp;
                if(futureReward > 0) {
                    futureReward = numberToString(futureReward * (parseInt(globalStatus.rewardPerEvent) * perc)).split('.')[0];
                } else {
                    futureReward = '0';
                }

                summarize = async function(pendingPayout) {
                    var accruing = web3utils.toBN(futureReward).add(web3utils.toBN(nextSeasonReward)).add(web3utils.toBN(pendingPayout));
                    var profitAndLoss = web3utils.toBN(claimRewardResult.stillInvested).add(web3utils.toBN(heritage)).add(web3utils.toBN(claimableReward)).add(web3utils.toBN(futureReward)).add(web3utils.toBN(nextSeasonReward)).toString();

                    var segmentEnd = nextSeasonReward === '0' && futureReward === '0' ? blockTimestamp : futureReward === '0' ? parseInt(claimRewardResult._nextRebalanceEvent) : (parseInt(globalStatus.nextRebalanceEvent) + (parseInt(globalStatus.nextRebalanceEvent) - parseInt(globalStatus.seasonStart)));
                    var endEvent = segmentEnd - parseInt(claimRewardResult.rewardTimestamp);
                    endEvent /= 86400;

                    var grossDaily = await grossDailyRate(manager, from, referenceTokenAddress, referenceTokenDecimals, claimRewardResult, blockNumber, blockTimestamp);
                    var eoy = horizonOf(blockTimestamp);
                    var monitoringStart = parseInt(claimRewardResult.rewardTimestamp);
                    if(monitoringStart > 0) monitoringStart = Math.max(monitoringStart, Date.UTC(eoy.year, 0, 1) / 1000);
                    var monitoringDays = monitoringStart > 0 ? Math.max(0, blockTimestamp - monitoringStart) / 86400 : 0;
                    var baseline = null;
                    if(monitoringDays > 0) {
                        baseline = await claimedFeesBaseline(manager, from, referenceTokenAddress, monitoringStart, blockNumber);
                    }
                    var unclaimedAccrued = parseFloat(fromDecimals(claimableReward, referenceTokenDecimals, true));
                    var claimedFees = baseline === null ? 0 : Math.max(0, parseFloat(fromDecimals(web3utils.toBN(claimRewardResult.previouslyClaimedReward).sub(web3utils.toBN(baseline)).toString(), referenceTokenDecimals, true)));
                    var feeDaily = isOwner ? await keeperDailyFee(owner, blockTimestamp, referenceTokenAddress, referenceTokenDecimals) : 0;
                    var utcLabel = function(timestamp, withHour) {
                        var date = new Date(timestamp * 1000);
                        return date.getUTCDate() + ' ' + ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'][date.getUTCMonth()] + (withHour ? ' ' + String(date.getUTCHours()).padStart(2, '0') + ':00' : '') + ' UTC';
                    };
                    var grossInfo = context.grossInfo || { estimate : true };
                    var feeInfo = context.feeInfo || { estimate : true };
                    var customRead = !!readNetworkPreference('managerReadRpc');
                    var cloudAnnual = isOwner ? await convertFromEUR(60, referenceTokenAddress, referenceTokenDecimals) : 0;
                    var taxRate = net ? taxRateRewards : 0;
                    var heritageValue = parseFloat(fromDecimals(heritage, referenceTokenDecimals, true));
                    var stampDaily = net ? heritageValue * stampDutyRate / 100 / 365 : 0;
                    var claimFactor = referenceTokenTicker.toUpperCase() === 'USDC' ? 1 : 0.995;
                    var claimedTotal = parseFloat(fromDecimals(claimRewardResult.previouslyClaimedReward, referenceTokenDecimals, true)) / claimFactor;
                    var stillInvestedValue = parseFloat(fromDecimals(claimRewardResult.stillInvested.toString(), referenceTokenDecimals, true));
                    var netProvided = claimedTotal - stillInvestedValue;
                    var marketRatio = rewardMarketRatio(globalStatus);
                    var projectedDailyRewards = grossDaily * marketRatio;
                    var annualMultiplier = readAnnualHeritageMultiplier();
                    var netCapitalDaily = projectedDailyRewards * (1 - taxRate / 100) - stampDaily;
                    var netForDays = days => (netCapitalDaily * capitalProjection(annualMultiplier, days).average - feeDaily - cloudAnnual / 365) * days;
                    var amountsForPeriod = function(projectedDays, elapsedDays, earned, claimed, openingBalance, averageScale) {
                        var days = projectedDays + elapsedDays;
                        var gross = earned + projectedDailyRewards * projectedDays * averageScale;
                        var fees = feeDaily * days;
                        var tax = (claimed + gross) * taxRate / 100;
                        var stamp = stampDaily * (elapsedDays + projectedDays * averageScale);
                        var afterClaimed = openingBalance + claimed;
                        var afterGross = afterClaimed + gross;
                        var afterFees = afterGross - fees;
                        var afterTax = afterFees - tax;
                        var afterStamp = afterTax - stamp;
                        return { days, gross, fees, tax, stamp, afterClaimed, afterGross, afterFees, afterTax, afterStamp, net : afterStamp - cloudAnnual };
                    };
                    var yearEndScale = capitalProjection(annualMultiplier, eoy.days);
                    var currentYearAmounts = amountsForPeriod(eoy.days, monitoringDays, unclaimedAccrued, claimedFees, 0, yearEndScale.average);
                    var openingCapital = Math.min(0, stillInvestedValue - claimedFees / claimFactor);
                    var currentYearClosing = currentYearAmounts.net + openingCapital;
                    var periodForecast = function(period, year, closingBalance, periodHeritage) {
                        return {
                            days : Math.floor(period.days),
                            year,
                            heritage : formatForecastAmount(periodHeritage),
                            gross : formatForecastAmount(period.gross),
                            fees : formatForecastAmount(-period.fees),
                            tax : formatForecastAmount(-period.tax),
                            stamp : formatForecastAmount(-period.stamp),
                            cloud : formatForecastAmount(-cloudAnnual),
                            cumulativeSpendable : formatForecastAmount(closingBalance),
                            running : {
                                claimed : formatForecastAmount(period.afterClaimed),
                                gross : formatForecastAmount(period.afterGross),
                                fees : formatForecastAmount(period.afterFees),
                                tax : formatForecastAmount(period.afterTax),
                                stamp : formatForecastAmount(period.afterStamp),
                                cloud : formatForecastAmount(period.net)
                            }
                        };
                    };
                    var heritageScale = yearEndScale.closing;
                    var annualScale = capitalProjection(annualMultiplier, 365);
                    var leapYearScale = capitalProjection(annualMultiplier, 366);
                    var annualNet = amountsForPeriod(365, 0, 0, 0, 0, heritageScale * annualScale.average).net;
                    var leapYearNet = amountsForPeriod(366, 0, 0, 0, 0, heritageScale * leapYearScale.average).net;
                    var netRewardsCanGrow = annualMultiplier > 1 && netCapitalDaily > 0;
                    var canRecover = currentYearClosing > 0 || netRewardsCanGrow || (annualMultiplier <= 1 && canReachPositiveForecast(eoy.year, currentYearClosing, annualNet, leapYearNet));
                    var periods = [periodForecast(currentYearAmounts, eoy.year, currentYearClosing, heritageValue * heritageScale)];
                    var balance = currentYearClosing;
                    var firstPositiveReached = balance > 0;
                    var year = eoy.year + 1;
                    for(; marketRatio !== null && year <= 9999; year++) {
                        var days = forecastYearDays(year);
                        var scale = days === 366 ? leapYearScale : annualScale;
                        var period = amountsForPeriod(days, 0, 0, 0, Math.min(0, balance), heritageScale * scale.average);
                        balance = period.net;
                        heritageScale *= scale.closing;
                        periods.push(periodForecast(period, year, balance, heritageValue * heritageScale));
                        if(firstPositiveReached || !canRecover) break;
                        firstPositiveReached = balance > 0;
                        if(!firstPositiveReached && annualMultiplier < 1) {
                            var nextAnnualNet = amountsForPeriod(365, 0, 0, 0, 0, heritageScale * annualScale.average).net;
                            var nextLeapNet = amountsForPeriod(366, 0, 0, 0, 0, heritageScale * leapYearScale.average).net;
                            canRecover = Math.max(nextAnnualNet, nextLeapNet) > 0
                                && balance + Math.max(0, netCapitalDaily) * heritageScale * 366 / (1 - annualMultiplier) > 0;
                            if(!canRecover) break;
                        }
                    }
                    var forecast = {
                        periods,
                        claimedFees : baseline !== null || monitoringDays === 0 ? formatForecastAmount(claimedFees) : null,
                        currentYearSpendable : formatForecastAmount(currentYearAmounts.net),
                        openingCapital : formatForecastAmount(openingCapital),
                        stillInvestedNow : formatForecastAmount(stillInvestedValue),
                        annualMultiplier,
                        capitalResult : formatForecastAmount(heritageValue - netProvided),
                        projectionNote : !canRecover ? 'Cumulative spendable cannot turn positive under this Heritage projection.' : year > 9999 ? 'The projection reaches the supported calendar limit.' : '',
                        projectedDailyRewards : formatForecastAmount(projectedDailyRewards),
                        marketRatio : marketRatio === null ? null : formatMoney(marketRatio, 4),
                        feeDaily : formatForecastAmount(-feeDaily),
                        grossNote : grossInfo.estimate ? 'estimate since the monitoring start, measuring the last 28 days' + String.fromCharCode(0x2026) : '28 days to ' + utcLabel(grossInfo.end, true),
                        accruedNote : ' · currently claimable rewards + forecast to year end',
                        feeNote : feeInfo.estimate ? 'estimate, ' + (context.background && context.background.keeperFee && context.background.keeperFee.error ? 'measurement failed: ' + context.background.keeperFee.error + '; retrying in a minute' : 'measuring the last 7 UTC days' + String.fromCharCode(0x2026)) : 'measured over ' + feeInfo.days + ' UTC days, ' + utcLabel(feeInfo.end - 7 * 86400).replace(' UTC', '') + ' to ' + utcLabel(feeInfo.end - 86400),
                        readNote : customRead ? 'Measured on fixed UTC windows through the custom read RPC; every device shows the same figures.' : 'Measured on fixed UTC windows through the wallet RPC. Set a custom read RPC in Account on this device for faster, steadier figures.',
                        taxRateRewards,
                        taxRate,
                        stampDutyRate,
                        applyNet : net,
                        isOwner
                    };
                    if(isOwner && marketRatio !== null) {
                        var hasInvestmentBasis = isFinite(heritageValue) && heritageValue > 0;
                        var yieldDaily = hasInvestmentBasis ? projectedDailyRewards / heritageValue : 0;
                        forecast.whatIf = {
                            amount : whatIfAmount,
                            investmentBasis : hasInvestmentBasis ? formatForecastAmount(heritageValue) : null,
                            marketRatio : forecast.marketRatio,
                            annualMultiplier,
                            recoveryMonths : null,
                            backMonths : null,
                            backYear : null,
                            applyNet : net,
                            taxRate,
                            horizons : []
                        };
                        if(hasInvestmentBasis && whatIfAmount > 0 && isFinite(whatIfAmount)) {
                            var yearHeritage = whatIfAmount;
                            var stampPerUnitDaily = net ? stampDutyRate / 100 / 365 : 0;
                            var netRewardsCanGrow = annualMultiplier > 1 && yieldDaily * (1 - taxRate / 100) > stampPerUnitDaily;
                            var spendable = -whatIfAmount;
                            var grossCapitalRemaining = whatIfAmount;
                            var whatIfYear;
                            var result;
                            for(whatIfYear = 1; whatIfYear <= 9999; whatIfYear++) {
                                var days = forecastYearDays(eoy.year + whatIfYear);
                                var scale = days === 366 ? leapYearScale : annualScale;
                                var averageHeritage = yearHeritage * scale.average;
                                var gross = averageHeritage * yieldDaily * days;
                                var fees = feeDaily * days;
                                var stamp = averageHeritage * stampPerUnitDaily * days;
                                yearHeritage *= scale.closing;
                                var tax = gross * taxRate / 100;
                                var afterFees = gross - fees;
                                var afterTax = afterFees - tax;
                                var afterStamp = afterTax - stamp;
                                result = afterStamp - cloudAnnual;
                                var afterRecovery = spendable >= 0;
                                var annualOpening = Math.min(spendable, 0);
                                spendable = result + annualOpening;
                                if(!afterRecovery && spendable >= 0) {
                                    forecast.whatIf.backYear = whatIfYear;
                                    forecast.whatIf.backMonths = Math.ceil((whatIfYear - 1) * 12 - annualOpening / result * 12);
                                }
                                if(grossCapitalRemaining > 0) {
                                    var grossRecovery = gross / claimFactor;
                                    if(grossRecovery >= grossCapitalRemaining) {
                                        forecast.whatIf.recoveryMonths = Math.ceil((whatIfYear - 1) * 12 + grossCapitalRemaining / grossRecovery * 12);
                                    }
                                    grossCapitalRemaining -= grossRecovery;
                                }
                                forecast.whatIf.horizons.push({
                                    year : whatIfYear,
                                    heritage : formatForecastAmount(yearHeritage),
                                    gross : formatForecastAmount(gross),
                                    fees : formatForecastAmount(-fees),
                                    tax : formatForecastAmount(-tax),
                                    stamp : formatForecastAmount(-stamp),
                                    cloud : formatForecastAmount(-cloudAnnual),
                                    net : formatForecastAmount(result),
                                    running : {
                                        gross : formatForecastAmount(gross),
                                        fees : formatForecastAmount(afterFees),
                                        tax : formatForecastAmount(afterTax),
                                        stamp : formatForecastAmount(afterStamp),
                                        cloud : formatForecastAmount(result)
                                    },
                                    percent : formatForecastAmount(result / whatIfAmount * 100),
                                    spendable : formatForecastAmount(spendable)
                                });
                                if(afterRecovery || (!netRewardsCanGrow && result <= 0 && whatIfYear >= 2)) break;
                            }
                            forecast.whatIf.projectionNote = whatIfYear > 9999 ? 'The projection reaches the supported year limit.' : forecast.whatIf.backMonths === null ? 'The initial investment cannot be recovered at the current rates.' : '';
                        }
                    }

                    var nextRebalance = timeRemaining(new Date((parseInt(claimRewardResult._nextRebalanceEvent) !== 0 ? endEvent : claimRewardResult._nextRebalanceEvent) * 1000));
                    nextRebalance = `${[(nextRebalance.days && (nextRebalance.days + " day" + (nextRebalance.days === 1 ? "" : "s"))), (nextRebalance.hours && (nextRebalance.hours + " hour" + (nextRebalance.hours === 1 ? "" : "s"))), (nextRebalance.minutes && (nextRebalance.minutes + " minute" + (nextRebalance.minutes === 1 ? "" : "s")))].filter(it => it !== 0).join(', ')}`;
                    nextRebalance = nextRebalance.split(' (-)').join('');

                    return {
                        monitorStart : claimRewardResult.rewardTimestamp.toString() === '0' ? null : timeRemaining(new Date(parseInt(claimRewardResult.rewardTimestamp) * 1000), true),
                        monitorEnd : formatDate(new Date(segmentEnd * 1000)),
                        accruingResetDate: nextRebalance,
                        collectYear : formatForecastAmount(currentYearAmounts.net),
                        collectMonth : formatForecastAmount(netForDays(30)),
                        collectWeek : formatForecastAmount(netForDays(7)),
                        collectDay : formatForecastAmount(netForDays(1)),
                        collectNow : formatMoney(fromDecimals(nextSeasonReward, referenceTokenDecimals, true), 4),
                        participationPercent : formatMoney(perc * 100, 2),
                        heritageValue : formatMoney(fromDecimals(heritage, referenceTokenDecimals, true), 2),
                        pnl : formatMoney(fromDecimals(profitAndLoss, referenceTokenDecimals, true), 2),
                        portfolioReporting : !!reporting,
                        hasHeritage : heritage !== '0',
                        hasParticipation : perc !== 0 || stillInvested !== '0',
                        stillInvested : formatMoney(fromDecimals(stillInvested, referenceTokenDecimals, true), 4),
                        stillInvestedRaw : claimRewardResult.stillInvested.toString(),
                        alreadyCollected : formatMoney(fromDecimals(claimRewardResult.previouslyClaimedReward, referenceTokenDecimals, true), 2),
                        toBeCollected : formatMoney(fromDecimals(accruing.toString(), referenceTokenDecimals, true), 2),
                        pendingPayout : pendingPayout === '0' ? null : formatMoney(fromDecimals(pendingPayout, referenceTokenDecimals, true), 2),
                        eoy,
                        forecast
                    };
                };

                pendingKey = [from, referenceTokenAddress, blockNumber, claimRewardResult.participationPercentage].join('-');
                initRefreshData = await summarize(context.pendingPayoutCache && context.pendingPayoutCache.key === pendingKey ? context.pendingPayoutCache.value : '0');

                if(!current()) return;
                context.view.setState({ walletReadError: false });
                context.view.emit('initRefresh', [undefined, false, isOwner, claimableReward, initRefreshData]);
            } catch(e) {
                if(!current()) return;
                if(claimRewardResult && noSafeWithdrawalRoute(e)) {
                    context.view.setState({walletReadError: false});
                    context.view.emit('initRefresh', [undefined, false, isOwner, claimableReward, {
                        valuationUnavailable: true,
                        currentSeasonFees: currentSeasonFees(claimRewardResult, overviewBlock, referenceTokenDecimals),
                        alreadyCollected: formatMoney(fromDecimals(claimRewardResult.previouslyClaimedReward, referenceTokenDecimals, true), 2),
                        stillInvested: formatMoney(fromDecimals(stillInvested, referenceTokenDecimals, true), 4),
                        stillInvestedRaw: claimRewardResult.stillInvested.toString(),
                        hasParticipation: perc !== 0 || stillInvested !== '0',
                        monitorStart: claimRewardResult.rewardTimestamp.toString() === '0' ? null :
                            timeRemaining(new Date(parseInt(claimRewardResult.rewardTimestamp) * 1000), true)
                    }]);
                } else {
                    if(!noSafeWithdrawalRoute(e)) console.log(e);
                    context.view.setState({ walletReadError: true, walletLanding: false, summary: null, claimableValue: null, withdrawalQuote: null });
                }
            }

            if(initRefreshData && claimRewardResult.participationPercentage.toString() !== '0') {
                try {
                    var positionsResult = await positionRefresh;
                    if(!current()) return;
                    if(!positionsResult) throw Error('Positions are unavailable');
                    var preferred = positionsResult.referenceTokenAddress.toLowerCase() === referenceTokenAddress.toLowerCase();
                    var convertedPools = positionsResult.convertedPools;
                    if(!convertedPools || !preferred) {
                        var valuation = await readPositionValuation(manager, referenceTokenAddress, true, positionsResult.synopsisBlock);
                        if(valuation.referenceToken.toLowerCase() !== referenceTokenAddress.toLowerCase()) throw Error('Position quote is unavailable');
                        convertedPools = valuation.rows;
                    }
                    if(!current()) return;
                    var pendingPayout = context.pendingPayout(convertedPools).mul(web3utils.toBN(claimRewardResult.participationPercentage)).div(web3utils.toBN(numberToString(1e18))).toString();
                    context.pendingPayoutCache = { key: pendingKey, value: pendingPayout };
                    initRefreshData = await summarize(pendingPayout);
                    if(!current()) return;
                    context.view.emit('initRefresh', [undefined, false, isOwner, claimableReward, initRefreshData]);
                } catch(e) {
                    console.log(e);
                }
            }
        } catch(e) {
            console.log(e);
        } finally {
            if(current() && positionRefresh) await positionRefresh;
            if(current()) context.timeout = setTimeout(context.init, timeoutLimit);
        }
    };

    async function call(to, method) {
        var args = [];
        for(var i in arguments) {
            if(parseInt(i) < 2) {
                continue;
            }
            args.push(arguments[i]);
        }
        if(method[method.length - 1] !== ')') {
            method += '()';
        }
        var data = web3utils.sha3(method).substring(0, 10);
        if(method[method.length - 2] !== '(') {
            var argsList = method.split('(')[1];
            argsList = argsList.substring(0, argsList.length - 1);
            argsList = argsList.split(',');
            data += abi.encode(argsList, args).substring(2);
            args = args.splice(argsList.length + 1);
        }
        var callOptions = {
            to,
            data
        };
        args.length != 0 && (callOptions.from = args[args.length - 1]);
        var response = await web3.currentProvider.request({
            method: 'eth_call',
            params: [callOptions, 'latest']
        });
        return response;
    }

    function timeRemaining(targetDate, elapsed) {
        var diff = targetDate.getTime() - new Date().getTime();
        if (diff <= 0 && !elapsed) return { days: 0, hours: 0, minutes: 0 };
        var minutes = Math.floor(Math.abs(diff) / 60000);
        var days = Math.floor(minutes / 1440);
        minutes -= days * 1440;
        var hours = Math.floor(minutes / 60);
        minutes -= hours * 60;
        return { targetDate, days, hours, minutes, targetDateFormatted : formatDate(targetDate) };
    }

    function formatDate(dateInput) {
        if(!dateInput) {
            return 'Unknown';
        }

        var localDate = dateInput;
        //localDate = new Date(localDate.getTime() + (dateInput.getTimezoneOffset() * 60000));

        var days = ["Sun","Mon","Tue","Wed","Thu","Fri","Sat"];
        var dd = String(localDate.getDate()).padStart(2,"0");
        var mm = String(localDate.getMonth() + 1).padStart(2,"0");
        var yyyy = localDate.getFullYear();
        var hh = String(localDate.getHours()).padStart(2,"0");
        var min = String(localDate.getMinutes()).padStart(2,"0");
        return days[localDate.getDay()] + ", " + dd + "/" + mm + "/" + yyyy + " " + hh + ":" + min;
    }

    function readRate(name, fallback) {
        var value = parseFloat(window.localStorage.getItem(name));
        return isFinite(value) && value >= 0 && value <= 100 ? value : fallback;
    }

    function rewardMarketRatio(data) {
        var capital = web3utils.toBN(data.totalProvided);
        if (capital.isZero()) return null;
        var scale = web3utils.toBN(fullWithdrawalPercentage);
        return Number(web3utils.toBN(data.totalValueLocked).mul(scale).div(capital).toString()) / 1e18;
    }

    function readAnnualHeritageMultiplier() {
        var stored = Number(window.localStorage.getItem("annualHeritageMultiplier"));
        return isFinite(stored) && stored > 0 ? stored : 1;
    }

    function capitalProjection(annualMultiplier, days) {
        var logGrowth = Math.log(annualMultiplier) * days / 365;
        return {
            closing : Math.exp(logGrowth),
            average : logGrowth === 0 ? 1 : Math.expm1(logGrowth) / logGrowth
        };
    }

    function horizonOf(timestamp) {
        var now = timestamp * 1000;
        var day = 24 * 60 * 60 * 1000;
        var year = new Date(now).getUTCFullYear();
        return { days : Math.max(0, (Date.UTC(year + 1, 0, 1) - now) / day), hours : 0, minutes : 0, year };
    }

    function formatForecastAmount(value) {
        return formatMoney(Math.floor(value), 0);
    }

    function forecastYearDays(year) {
        return year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0) ? 366 : 365;
    }

    function canReachPositiveForecast(year, balance, annualNet, leapYearNet) {
        if(!isFinite(balance) || !isFinite(annualNet) || !isFinite(leapYearNet)) return false;
        if(303 * annualNet + 97 * leapYearNet > 0) return true;
        for(var offset = 1; offset <= 400; offset++) {
            balance += forecastYearDays(year + offset) === 366 ? leapYearNet : annualNet;
            if(balance > 0) return true;
        }
        return false;
    }

    function readStored(key) {
        try {
            return JSON.parse(window.localStorage.getItem(key));
        } catch(e) {
            return null;
        }
    }

    function runInBackground(name, task) {
        context.background = context.background || {};
        var state = context.background[name] = context.background[name] || {};
        if(state.running || Date.now() - (state.failedAt || 0) < 60000) return;
        state.running = true;
        setTimeout(async () => {
            try {
                await task();
                state.error = null;
                context.init();
            } catch(e) {
                state.failedAt = Date.now();
                state.error = (e && e.message) || String(e);
                context.init();
                console.log(e);
            } finally {
                state.running = false;
            }
        }, 2000);
    }

    async function blockAt(timestamp, session) {
        if(session) ensureLiquidityForecastSession(session);
        var key = networkStorageKey('blockAt:' + timestamp);
        var cached = readStored(key);
        if(cached && isFinite(cached.number)) return cached;
        var read = async number => {
            if(session) ensureLiquidityForecastSession(session);
            var block = await web3.eth.getBlock(number);
            if(session) ensureLiquidityForecastSession(session);
            return { number : parseInt(block.number), timestamp : parseInt(block.timestamp) };
        };
        var high = await read('latest');
        if(high.timestamp < timestamp) throw new Error('Block at ' + timestamp + ' not produced yet');
        var genesisKey = networkStorageKey('genesisBlock');
        var low = readStored(genesisKey);
        if(!low || !isFinite(low.timestamp)) {
            low = await read(0);
            window.localStorage.setItem(genesisKey, JSON.stringify(low));
        }
        if(low.timestamp >= timestamp) return low;
        for(var step = 0; step < 48 && high.number - low.number > 1; step++) {
            var guess = step % 3 === 2 ? Math.floor((low.number + high.number) / 2) : Math.round(low.number + (timestamp - low.timestamp) * (high.number - low.number) / Math.max(1, high.timestamp - low.timestamp));
            var found = await read(Math.min(high.number - 1, Math.max(low.number + 1, guess)));
            if(found.timestamp >= timestamp) {
                high = found;
            } else {
                low = found;
            }
        }
        if(high.number - low.number > 1) throw new Error('Block at ' + timestamp + ' not found');
        window.localStorage.setItem(key, JSON.stringify(high));
        return high;
    }

    async function measureGrossDailyRate(manager, from, outputTokenAddress, outputTokenDecimals, endTimestamp) {
        var end = await blockAt(endTimestamp);
        var current = await manager.methods.claimReward(outputTokenAddress).call({ from }, end.number - 1);
        var since = Math.max(endTimestamp - 28 * 86400, parseInt(current.lastAddedLiquidity) || 0);
        var start = await blockAt(since);
        var past = await manager.methods.claimReward(outputTokenAddress).call({ from }, start.number - 1);
        return parseFloat(fromDecimals(grossRewardTotal(current).sub(grossRewardTotal(past)).toString(), outputTokenDecimals, true)) * 86400 / Math.max(3600, endTimestamp - since);
    }

    function grossRewardTotal(result) {
        return web3utils.toBN(result.previouslyClaimedReward).add(web3utils.toBN(result.claimedReward));
    }

    async function claimedFeesBaseline(manager, from, outputTokenAddress, started, blockNumber) {
        var key = networkStorageKey(['claimedFeesBaseline', manager.options.address, from, outputTokenAddress, started].join(':').toLowerCase());
        var cached = readStored(key);
        if(typeof cached === 'string' && /^\d+$/.test(cached)) return cached;
        var measure = async function() {
            var start = await blockAt(started);
            var snapshot = start.number === 0 ? null : await manager.methods.claimReward(outputTokenAddress).call({ from }, start.number - 1);
            var baseline = snapshot ? snapshot.previouslyClaimedReward.toString() : '0';
            window.localStorage.setItem(key, JSON.stringify(baseline));
            return baseline;
        };
        if(blockNumber === 'latest') {
            runInBackground(key, measure);
        } else {
            try {
                return await measure();
            } catch(e) {
                console.log(e);
            }
        }
        return null;
    }

    function sinceStartRate(current, outputTokenDecimals, blockTimestamp) {
        var started = parseInt(current.rewardTimestamp);
        return started === 0 ? 0 : parseFloat(fromDecimals(grossRewardTotal(current).toString(), outputTokenDecimals, true)) * 86400 / Math.max(3600, blockTimestamp - started);
    }

    async function storeGrossRate(manager, from, outputTokenAddress, outputTokenDecimals, end) {
        var base = 'grossRate:v2:' + manager.options.address.toLowerCase() + ':' + from.toLowerCase() + ':' + outputTokenAddress.toLowerCase();
        var value = await measureGrossDailyRate(manager, from, outputTokenAddress, outputTokenDecimals, end);
        window.localStorage.setItem(networkStorageKey(base + ':' + end), JSON.stringify({ value }));
        var last = readStored(networkStorageKey(base));
        if(!last || !isFinite(last.end) || last.end < end) window.localStorage.setItem(networkStorageKey(base), JSON.stringify({ end, value }));
        return value;
    }

    async function grossDailyRate(manager, from, outputTokenAddress, outputTokenDecimals, current, blockNumber, blockTimestamp) {
        var end = Math.floor(blockTimestamp / 3600) * 3600;
        var base = 'grossRate:v2:' + manager.options.address.toLowerCase() + ':' + from.toLowerCase() + ':' + outputTokenAddress.toLowerCase();
        var stored = readStored(networkStorageKey(base + ':' + end));
        if(stored && isFinite(stored.value)) {
            context.grossInfo = { end, estimate : false };
            return stored.value;
        }
        if(blockNumber !== 'latest') {
            try {
                var value = await storeGrossRate(manager, from, outputTokenAddress, outputTokenDecimals, end);
                context.grossInfo = { end, estimate : false };
                return value;
            } catch(e) {
                context.grossInfo = { end, estimate : true };
                return sinceStartRate(current, outputTokenDecimals, blockTimestamp);
            }
        }
        runInBackground('grossRate', () => storeGrossRate(manager, from, outputTokenAddress, outputTokenDecimals, end));
        var last = readStored(networkStorageKey(base));
        if(last && isFinite(last.end) && isFinite(last.value)) {
            context.grossInfo = { end : last.end, estimate : false };
            return last.value;
        }
        context.grossInfo = { end, estimate : true };
        return sinceStartRate(current, outputTokenDecimals, blockTimestamp);
    }

    var wasHidden;
    document.addEventListener("visibilitychange", handleVisibility);
    window.addEventListener("focus", handleVisibility);

    function handleVisibility() {
        if(document.visibilityState === 'hidden' && !wasHidden) {
            return wasHidden = true;
        }
        if(document.visibilityState === 'visible' && wasHidden) {
            wasHidden = false;
            context.init();
        }
    }

    async function convertFromEUR(amount, outputTokenAddress, outputTokenDecimals) {
        amount = parseFloat(amount);
        var inputToken = getStoredTokenMeta();
        if(Object.values(inputToken).filter(it => it.symbol.toUpperCase().indexOf('EUR') !== -1).length === 0) {
            amount /= 0.85;
            inputToken = Object.values(inputToken).find(it => it.symbol.toUpperCase().indexOf('USD') !== -1);
        } else {
            inputToken = Object.values(inputToken).find(it => it.symbol.toUpperCase().indexOf('EUR') !== -1);
        }
        if(web3utils.toChecksumAddress(inputToken.address) === web3utils.toChecksumAddress(outputTokenAddress)) {
            return amount;
        }
        amount = toDecimals(amount, inputToken.decimals);
        var outputAmount = await context.getManager().methods.convert(voidEthereumAddress, inputToken.address, amount, outputTokenAddress).call();
        outputAmount = fromDecimals(outputAmount, outputTokenDecimals, true);
        return parseFloat(outputAmount);
    }

    async function managerLogs(topics, fromBlock, toBlock, session) {
        var key = networkStorageKey('logChunk');
        var chunk = parseInt(window.localStorage.getItem(key)) || 50000;
        var logs = [];
        var start = fromBlock;
        while(start <= toBlock) {
            if(session) ensureLiquidityForecastSession(session);
            var end = Math.min(toBlock, start + chunk - 1);
            try {
                logs = logs.concat(await web3.eth.getPastLogs({ address : window.context.managerAddress, topics, fromBlock : web3utils.numberToHex(start), toBlock : web3utils.numberToHex(end) }));
                start = end + 1;
            } catch(e) {
                if(chunk <= 2000 || e.revert) throw e;
                chunk = Math.floor(chunk / 5);
                window.localStorage.setItem(key, String(chunk));
            }
        }
        return logs;
    }

    async function keeperDay(owner, dayStart) {
        var key = networkStorageKey('keeperDay:' + owner.toLowerCase() + ':' + dayStart);
        var stored = readStored(key);
        if(stored && typeof stored.valid === 'boolean') return stored;
        var start = await blockAt(dayStart);
        var end = await blockAt(dayStart + 86400);
        var values = await Promise.all([
            web3.eth.getBalance(owner, start.number - 1),
            web3.eth.getBalance(owner, end.number - 1),
            web3.eth.getTransactionCount(owner, start.number - 1),
            web3.eth.getTransactionCount(owner, end.number - 1),
            managerLogs([web3utils.sha3('RewardClaimed(address,address,uint256,uint256,uint256)'), web3.eth.abi.encodeParameter('address', owner)], start.number, end.number - 1)
        ]);
        var spent = web3utils.toBN(String(values[0])).sub(web3utils.toBN(String(values[1])));
        for(var log of values[4]) {
            var decoded = web3.eth.abi.decodeParameters(['uint256', 'uint256', 'uint256'], log.data);
            spent = spent.add(web3utils.toBN(String(decoded[2])));
            if(web3utils.toBN(log.topics[2]).isZero()) spent = spent.add(web3utils.toBN(String(decoded[1])));
        }
        var transactions = parseInt(values[3]) - parseInt(values[2]);
        var day = { spent : spent.toString(), transactions, valid : !spent.isNeg() && spent.lte(web3utils.toBN(transactions).mul(web3utils.toBN('1000000000000000'))) };
        window.localStorage.setItem(key, JSON.stringify(day));
        return day;
    }

    async function storeKeeperFee(owner, today, outputTokenAddress, outputTokenDecimals) {
        var records = await Promise.all([7, 6, 5, 4, 3, 2, 1].map(index => keeperDay(owner, today - index * 86400)));
        var valid = records.filter(record => record.valid);
        if(!valid.length) throw new Error('No valid keeper fee day in the window');
        var spent = valid.reduce((total, record) => total.add(web3utils.toBN(record.spent)), web3utils.toBN(0));
        var end = await blockAt(today);
        var converted = await context.getManager().methods.convert(voidEthereumAddress, voidEthereumAddress, spent.toString(), outputTokenAddress).call(undefined, end.number - 1);
        var value = parseFloat(fromDecimals(converted, outputTokenDecimals, true)) / valid.length;
        var base = 'keeperFee:' + owner.toLowerCase() + ':' + outputTokenAddress.toLowerCase();
        window.localStorage.setItem(networkStorageKey(base + ':' + today), JSON.stringify({ value, days : valid.length }));
        var last = readStored(networkStorageKey(base));
        if(!last || !isFinite(last.end) || last.end < today) window.localStorage.setItem(networkStorageKey(base), JSON.stringify({ end : today, value, days : valid.length }));
        return value;
    }

    async function keeperDailyFee(owner, blockTimestamp, outputTokenAddress, outputTokenDecimals) {
        var today = Math.floor(blockTimestamp / 86400) * 86400;
        var base = 'keeperFee:' + owner.toLowerCase() + ':' + outputTokenAddress.toLowerCase();
        var stored = readStored(networkStorageKey(base + ':' + today));
        if(stored && isFinite(stored.value)) {
            context.feeInfo = { end : today, days : stored.days, estimate : false };
            return stored.value;
        }
        runInBackground('keeperFee', () => storeKeeperFee(owner, today, outputTokenAddress, outputTokenDecimals));
        var last = readStored(networkStorageKey(base));
        if(last && isFinite(last.end) && isFinite(last.value)) {
            context.feeInfo = { end : last.end, days : last.days, estimate : false };
            return last.value;
        }
        context.feeInfo = { end : today, estimate : true };
        return await convertFromEUR(2.31, outputTokenAddress, outputTokenDecimals);
    }
};
