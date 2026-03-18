// SPDX-License-Identifier: MIT
pragma solidity ^0.8.0;

// The PoolEngine ABI is provided by the active engine.
interface IPoolEngine {
    struct Source { address factory; uint8 kind; }

    function getOrSet() external returns(string memory, Source[] memory, uint256[] memory, uint8);
}

interface IERC20 {
    function balanceOf(address) external view returns(uint256);
}

interface IUniswapV3Pool {
    function factory() external view returns(address);
    function fee() external view returns(uint24);
    function tickSpacing() external view returns(int24);
    function liquidity() external view returns(uint128);
}

interface IUniswapV4FactoryWrapper {
    function poolManager() external view returns(address);
    function weth() external view returns(address);
    function getPool(address, address, uint24, int24) external view returns(address);
}

interface IV4PoolState {
    function extsload(bytes32) external view returns(bytes32);
}

interface IInfinityCLPoolState {
    function vault() external view returns(address);
    function getSlot0(bytes32) external view returns(uint160, int24, uint24, uint24);
    function getLiquidity(bytes32) external view returns(uint128);
}

contract TreasuryPoolScan {
    struct Pool {
        address market;
        address factory;
        address manager;
        bytes32 poolId;
        address token0;
        address token1;
        uint24 fee;
        int24 spacing;
        uint160 price;
        uint128 liquidity;
        uint256 balance0;
        uint256 balance1;
        bool hasBalances;
    }

    constructor(address engineAddress, address quote, address[] memory tokens, uint256 offset, uint256 limit) {
        IPoolEngine engine = IPoolEngine(engineAddress);
        (, IPoolEngine.Source[] memory sources, uint256[] memory tiers,) = engine.getOrSet();
        Pool[][] memory results = new Pool[][](tokens.length);
        for(uint256 i = 0; i < tokens.length; i++) {
            Pool[] memory found = _scan(sources, tiers, quote, tokens[i]);
            uint256 length = offset < found.length ? found.length - offset : 0;
            if(length > limit) length = limit;
            Pool[] memory page = new Pool[](length);
            for(uint256 j = 0; j < length; j++) page[j] = found[offset + j];
            results[i] = page;
        }
        bytes memory data = abi.encode(results);
        assembly ("memory-safe") {
            return(add(data, 32), mload(data))
        }
    }

    function _scan(IPoolEngine.Source[] memory sources, uint256[] memory tiers, address quote, address target) private view returns(Pool[] memory pools) {
        pools = new Pool[](sources.length * (2 * tiers.length + 1));
        uint256 count;
        (address token0, address token1) = quote < target ? (quote, target) : (target, quote);
        for(uint256 i = 0; i < sources.length; i++) {
            IPoolEngine.Source memory source = sources[i];
            if(source.kind == 3) continue;
            if(source.kind == 4) {
                Pool memory pool = _readConcentrated(source, token0, token1, 0);
                if(pool.price != 0) pools[count++] = pool;
                continue;
            }
            for(uint256 j = 0; j < tiers.length; j++) {
                uint256 tier = tiers[j];
                if(source.kind == 1 ? tier > 1_000_000 : tier == 0 || tier > 32767) continue;
                Pool memory pool = _readConcentrated(source, token0, token1, tier);
                if(pool.price != 0) pools[count++] = pool;
            }
        }
        for(uint256 i = 0; i < sources.length; i++) {
            if(sources[i].kind != 3) continue;
            IUniswapV4FactoryWrapper factory = IUniswapV4FactoryWrapper(sources[i].factory);
            address manager = factory.poolManager();
            (bool infinity, bytes memory vault) = manager.staticcall{gas: 20_000}(abi.encodeCall(IInfinityCLPoolState.vault, ()));
            infinity = infinity && vault.length == 32 && abi.decode(vault, (address)) != address(0);
            bool includeNative = target == factory.weth();
            for(uint256 j = 0; j < tiers.length; j++) {
                if(tiers[j] >> 24 == 0) continue;
                uint24 fee = uint24(tiers[j]);
                int24 spacing = int24(uint24(tiers[j] >> 24));
                Pool memory pool = _v4(factory, manager, token0, token1, fee, spacing, infinity);
                if(pool.price != 0) pools[count++] = pool;
                if(includeNative) {
                    pool = _v4(factory, manager, address(0), quote, fee, spacing, infinity);
                    if(pool.price != 0) pools[count++] = pool;
                }
            }
        }
        assembly ("memory-safe") {
            mstore(pools, count)
        }
    }

    function _readConcentrated(IPoolEngine.Source memory source, address token0, address token1, uint256 tier)
        private view returns(Pool memory pool) {
        bytes memory query = source.kind == 4 ? abi.encodeWithSignature("poolByPair(address,address)", token0, token1) :
            abi.encodeWithSelector(source.kind == 1 ? bytes4(keccak256("getPool(address,address,uint24)")) :
                bytes4(keccak256("getPool(address,address,int24)")), token0, token1, tier);
        (bool found, bytes memory response) = source.factory.staticcall(query);
        if(!found || response.length != 32) return pool;
        address market = abi.decode(response, (address));
        if(market.code.length == 0) return pool;
        (bool ok, bytes memory state) = market.staticcall(source.kind == 4 ? abi.encodeWithSignature("globalState()") : abi.encodeWithSignature("slot0()"));
        if(!ok || state.length < 32) return pool;
        pool.price = abi.decode(state, (uint160));
        pool.market = market;
        pool.factory = source.factory;
        pool.poolId = bytes32(uint256(uint160(market)));
        pool.token0 = token0;
        pool.token1 = token1;
        pool.fee = IUniswapV3Pool(market).fee();
        pool.spacing = IUniswapV3Pool(market).tickSpacing();
        pool.liquidity = IUniswapV3Pool(market).liquidity();
        bool has0;
        bool has1;
        (has0, pool.balance0) = _balanceOf(token0, market);
        (has1, pool.balance1) = _balanceOf(token1, market);
        pool.hasBalances = has0 && has1;
    }

    function _balanceOf(address token, address account) private view returns(bool, uint256) {
        (bool success, bytes memory data) = token.staticcall(abi.encodeCall(IERC20.balanceOf, (account)));
        if(!success || data.length != 32) return (false, 0);
        return (true, abi.decode(data, (uint256)));
    }

    function _v4(IUniswapV4FactoryWrapper factory, address manager, address token0, address token1, uint24 fee, int24 spacing, bool infinity)
        private view returns(Pool memory pool) {
        bytes32 id;
        if(infinity) {
            id = keccak256(abi.encode(token0, token1, address(0), manager, fee, bytes32(uint256(uint24(spacing)) << 16)));
            (uint160 price,,,uint24 lpFee) = IInfinityCLPoolState(manager).getSlot0(id);
            if(price == 0 || lpFee != fee) return pool;
            pool.price = price;
            pool.liquidity = IInfinityCLPoolState(manager).getLiquidity(id);
        } else {
            id = keccak256(abi.encode(token0, token1, fee, spacing, address(0)));
            uint256 slot = uint256(keccak256(abi.encode(id, uint256(6))));
            uint256 state = uint256(IV4PoolState(manager).extsload(bytes32(slot)));
            if(uint160(state) == 0 || uint24(state >> 208) != fee) return pool;
            pool.price = uint160(state);
            pool.liquidity = uint128(uint256(IV4PoolState(manager).extsload(bytes32(slot + 3))));
        }
        pool.market = factory.getPool(token0, token1, fee, spacing);
        pool.factory = address(factory);
        pool.manager = manager;
        pool.poolId = id;
        pool.token0 = token0;
        pool.token1 = token1;
        pool.fee = fee;
        pool.spacing = spacing;
    }
}
