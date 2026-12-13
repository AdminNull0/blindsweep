// SPDX-License-Identifier: MIT
pragma solidity ^0.8.27;

import {FHE, euint64} from "@fhevm/solidity/lib/FHE.sol";
import {ZamaEthereumConfig} from "@fhevm/solidity/config/ZamaConfig.sol";
import {ERC7984} from "@openzeppelin/confidential-contracts/token/ERC7984/ERC7984.sol";

/// @title SweepChips: confidential ERC-7984 chips for Blindsweep (testnet play money, no value)
/// @notice Balances, stakes and payouts are encrypted. Anyone can claim free chips every 12 hours.
/// Only the Blindsweep game contract can take a stake (burn) or pay out (mint), always with encrypted amounts.
contract SweepChips is ERC7984, ZamaEthereumConfig {
    uint64 public constant FAUCET_AMOUNT = 100;
    uint256 public constant FAUCET_COOLDOWN = 12 hours;

    address public immutable deployer;
    address public game;
    mapping(address account => uint256) public lastClaim;

    error OnlyGame();
    error GameAlreadySet();
    error CoolingDown(uint256 secondsLeft);

    constructor() ERC7984("Blindsweep Chips", "SWEEP", "https://blindsweep.admin-null0.workers.dev") {
        deployer = msg.sender;
    }

    /// @notice Chips are whole units (no fractional chips).
    function decimals() public pure override returns (uint8) {
        return 0;
    }

    /// @notice One-time wiring of the game contract by the deployer.
    function setGame(address game_) external {
        if (msg.sender != deployer) revert OnlyGame();
        if (game != address(0)) revert GameAlreadySet();
        game = game_;
    }

    /// @notice Free play chips. The minted amount is a trivially encrypted constant; the resulting balance stays private.
    function claim() external {
        uint256 next = lastClaim[msg.sender] + FAUCET_COOLDOWN;
        if (lastClaim[msg.sender] != 0 && block.timestamp < next) revert CoolingDown(next - block.timestamp);
        lastClaim[msg.sender] = block.timestamp;
        _mint(msg.sender, FHE.asEuint64(FAUCET_AMOUNT));
    }

    /// @notice Burn up to `amount` from `player` as a stake. Returns what was actually taken (0 if the balance was short),
    /// still encrypted. The game keeps an ACL grant on it to compute the payout later.
    function takeStake(address player, euint64 amount) external returns (euint64 taken) {
        if (msg.sender != game) revert OnlyGame();
        taken = _burn(player, amount);
        FHE.allow(taken, msg.sender);
    }

    /// @notice Mint an encrypted payout to `player`.
    function payout(address player, euint64 amount) external returns (euint64 paid) {
        if (msg.sender != game) revert OnlyGame();
        paid = _mint(player, amount);
        FHE.allow(paid, msg.sender);
    }
}
