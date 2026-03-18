// SPDX-License-Identifier: MIT
pragma solidity ^0.8.0;

import {V4PrincipalReader, IV4SparsePoolState, IInfinityCLPoolState} from "contracts/PoolPrincipal.sol";
import {IV4PoolState} from "contracts/util/uniswapV4/IUniswapV4FactoryWrapper.sol";
import {TickMath} from "contracts/util/uniswapV3/TickMath.sol";

contract TreasuryV4Page is V4PrincipalReader {
    constructor(address manager, bytes32 poolId, int24 spacing, int256 word, uint16 count, PrincipalScan memory scan) {
        require(spacing > 0 && count > 0 && count <= 128);
        (int256 first, int256 last) = _words(spacing);
        require(word >= first && word + int256(uint256(count)) - 1 <= last);
        (bool infinity, bytes memory state) = manager.staticcall{gas: 20_000}(abi.encodeCall(IInfinityCLPoolState.getSlot0, (poolId)));
        infinity = infinity && state.length == 128;
        uint256 base = uint256(keccak256(abi.encode(poolId, infinity ? uint256(4) : uint256(6))));
        if(word == first) {
            scan = _newScan();
            uint256 slot0 = uint256(IV4PoolState(manager).extsload(bytes32(base)));
            scan.price = uint160(slot0);
            scan.tick = int24(uint24(slot0 >> 160));
            scan.reportedLiquidity = uint128(uint256(IV4PoolState(manager).extsload(bytes32(base + 3))));
            require(scan.price != 0);
            if(infinity) {
                (uint160 price, int24 tick,,) = abi.decode(state, (uint160, int24, uint24, uint24));
                require(price == scan.price && tick == scan.tick && IInfinityCLPoolState(manager).getLiquidity(poolId) == scan.reportedLiquidity);
            }
        }
        bytes32[] memory slots = new bytes32[](count);
        for(uint256 i = 0; i < count; i++) slots[i] = keccak256(abi.encode(word + int256(i), base + 5));
        bytes32[] memory bitmaps = IV4SparsePoolState(manager).extsload(slots);
        for(uint256 i = 0; i < count; i++) {
            uint256 bitmap = uint256(bitmaps[i]);
            while(bitmap != 0) {
                int256 expanded = ((word + int256(i)) * 256 + int256(_lowestBit(bitmap))) * spacing;
                require(expanded >= TickMath.MIN_TICK && expanded <= TickMath.MAX_TICK);
                int24 tick = int24(expanded);
                uint256 packed = uint256(IV4PoolState(manager).extsload(keccak256(abi.encode(tick, base + 4))));
                require(_cross(scan, tick, int128(uint128(packed >> 128))));
                bitmap &= bitmap - 1;
            }
        }
        bytes memory response = abi.encode(scan);
        assembly ("memory-safe") { return(add(response, 32), mload(response)) }
    }
}
