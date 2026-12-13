// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {FHE, ebool, euint8, euint64, externalEuint64} from "@fhevm/solidity/lib/FHE.sol";
import {ZamaEthereumConfig} from "@fhevm/solidity/config/ZamaConfig.sol";

interface ISweepChips {
    function takeStake(address player, euint64 amount) external returns (euint64);
    function payout(address player, euint64 amount) external returns (euint64);
}

/// @title Blindsweep: Minesweeper whose board nobody can read, not even the contract owner
/// @notice The 8x8 mine field is drawn with on-chain encrypted randomness and stays an FHE ciphertext.
/// Opening a cell computes "is it a mine?" and "how many neighbours are mines?" homomorphically and grants
/// decryption of only those two answers to the player. On cash-out (or after inactivity) the board, score and
/// alive flag become publicly decryptable; anyone can submit the KMS-signed cleartexts, the contract checks the
/// signatures, records the score, and the full board is published so every past answer can be audited.
contract Blindsweep is ZamaEthereumConfig {
    uint8 public constant SIZE = 8;
    uint8 public constant CELLS = 64;
    /// @notice Number of random mine draws. Collisions are possible, so a board holds 1..MINE_DRAWS mines;
    /// the exact count is encrypted and decryptable by the player.
    uint8 public constant MINE_DRAWS = 10;
    /// @notice After this many seconds without a move, anyone may force the game to the public reveal.
    uint256 public constant IDLE_TIMEOUT = 1 hours;
    /// @notice Max cells per openCells() call; keeps a batch under the 20M HCU / 5M depth per-tx limits.
    uint8 public constant MAX_BATCH = 8;
    /// @notice Stakes above this are clamped (under encryption) so the payout math cannot overflow.
    uint64 public constant MAX_STAKE = 1000;

    /// @notice Confidential ERC-7984 chips used for optional encrypted stakes and payouts.
    ISweepChips public immutable chips;

    struct Stake {
        euint64 amount; // chips actually taken from the player (0 if the balance was short)
        euint64 payout; // alive ? amount * (8 + safe) / 8 : 0, minted to the player at the reveal
        bool staked;
    }

    mapping(uint256 gameId => Stake) private _stakes;

    event StakePlaced(uint256 indexed gameId, address indexed player, bytes32 stakeHandle);
    event PayoutMinted(uint256 indexed gameId, address indexed player, bytes32 payoutHandle);

    constructor(address chips_) {
        chips = ISweepChips(chips_);
    }

    enum Status {
        None,
        Active,
        Revealing,
        Finished
    }

    struct Game {
        address player;
        Status status;
        uint64 opened; // bitmap of opened cells (public: every move is a public transaction anyway)
        uint8 moves;
        uint40 startedAt;
        uint40 lastMoveAt;
        euint64 board; // bit i set = mine at cell i (row = i / 8, col = i % 8)
        euint8 mines; // exact number of mines on the board
        euint8 safe; // safe cells opened while alive
        ebool alive; // false once a mine was opened
        // Filled by finalize() from KMS-verified cleartexts
        uint64 clearBoard;
        uint8 clearSafe;
        uint8 clearMines;
        bool clearAlive;
        bool cleared; // alive and every safe cell opened
    }

    struct Score {
        uint256 gameId;
        address player;
        uint8 safe;
        uint8 mines;
        bool cleared;
        uint8 moves;
    }

    uint256 public gameCount;
    mapping(uint256 gameId => Game) private _games;
    mapping(uint256 gameId => mapping(uint8 cell => ebool)) private _cellMine;
    mapping(uint256 gameId => mapping(uint8 cell => euint8)) private _cellCount;
    mapping(address player => uint256[]) private _playerGames;
    Score[] private _scores;

    event GameStarted(uint256 indexed gameId, address indexed player, bytes32 minesHandle);
    event CellOpened(
        uint256 indexed gameId,
        address indexed player,
        uint8 cell,
        bytes32 mineHandle,
        bytes32 countHandle,
        bytes32 aliveHandle
    );
    event RevealRequested(
        uint256 indexed gameId,
        address indexed by,
        bytes32 safeHandle,
        bytes32 boardHandle,
        bytes32 aliveHandle
    );
    event GameFinished(
        uint256 indexed gameId,
        address indexed player,
        uint8 safe,
        uint8 mines,
        bool alive,
        bool cleared,
        uint64 board
    );

    error NotPlayer();
    error WrongStatus(Status current);
    error BadCell(uint8 cell);
    error AlreadyOpened(uint8 cell);
    error NotIdle(uint256 secondsLeft);
    error BadBatch(uint256 length);

    // ------------------------------------------------------------------ gameplay

    /// @notice Start a free game. The board is generated entirely under encryption.
    function startGame() external returns (uint256 gameId) {
        gameId = _start();
    }

    /// @notice Start a game with an encrypted stake of SweepChips. Nobody but the player learns the stake, whether it was
    /// covered by the balance, or the payout. Cash out alive and each safe cell adds 12.5% to the stake; hit a mine and
    /// the stake is lost.
    function startGameStaked(externalEuint64 encStake, bytes calldata inputProof) external returns (uint256 gameId) {
        gameId = _start();
        euint64 wanted = FHE.min(FHE.fromExternal(encStake, inputProof), MAX_STAKE);
        FHE.allowTransient(wanted, address(chips));
        euint64 taken = chips.takeStake(msg.sender, wanted);
        Stake storage s = _stakes[gameId];
        s.amount = taken;
        s.staked = true;
        FHE.allowThis(taken);
        FHE.allow(taken, msg.sender);
        emit StakePlaced(gameId, msg.sender, FHE.toBytes32(taken));
    }

    function _start() private returns (uint256 gameId) {
        gameId = ++gameCount;
        Game storage g = _games[gameId];
        g.player = msg.sender;
        g.status = Status.Active;
        g.startedAt = uint40(block.timestamp);
        g.lastMoveAt = uint40(block.timestamp);

        euint64 board = FHE.asEuint64(0);
        euint8 mines = FHE.asEuint8(0);
        for (uint8 i = 0; i < MINE_DRAWS; i++) {
            euint8 pos = FHE.randEuint8(64); // uniform in [0, 63]
            euint64 bit = FHE.shl(FHE.asEuint64(1), pos);
            ebool fresh = FHE.eq(FHE.and(board, bit), uint64(0));
            board = FHE.or(board, bit);
            mines = FHE.add(mines, FHE.asEuint8(fresh));
        }
        g.board = board;
        g.mines = mines;
        g.safe = FHE.asEuint8(0);
        g.alive = FHE.asEbool(true);

        FHE.allowThis(g.board); // the board is never granted to anyone until the public reveal
        FHE.allowThis(g.mines);
        FHE.allow(g.mines, msg.sender);
        FHE.allowThis(g.safe);
        FHE.allow(g.safe, msg.sender);
        FHE.allowThis(g.alive);
        FHE.allow(g.alive, msg.sender);

        _playerGames[msg.sender].push(gameId);
        emit GameStarted(gameId, msg.sender, FHE.toBytes32(g.mines));
    }

    /// @notice Open a cell. Only the player can decrypt the two answers it produces.
    function openCell(uint256 gameId, uint8 cell) external {
        Game storage g = _games[gameId];
        if (g.player != msg.sender) revert NotPlayer();
        if (g.status != Status.Active) revert WrongStatus(g.status);
        _open(gameId, g, cell);
    }

    /// @notice Open up to MAX_BATCH cells in one transaction (one coprocessor/KMS round trip instead of many).
    /// Cells are applied in order: once a mine is hit, later cells in the batch no longer add to the score.
    function openCells(uint256 gameId, uint8[] calldata cells) external {
        Game storage g = _games[gameId];
        if (g.player != msg.sender) revert NotPlayer();
        if (g.status != Status.Active) revert WrongStatus(g.status);
        if (cells.length == 0 || cells.length > MAX_BATCH) revert BadBatch(cells.length);
        for (uint256 i = 0; i < cells.length; i++) _open(gameId, g, cells[i]);
    }

    function _open(uint256 gameId, Game storage g, uint8 cell) private {
        if (cell >= CELLS) revert BadCell(cell);
        uint64 cellBit = uint64(1) << cell;
        if (g.opened & cellBit != 0) revert AlreadyOpened(cell);

        g.opened |= cellBit;
        g.moves += 1;
        g.lastMoveAt = uint40(block.timestamp);

        ebool isMine = FHE.ne(FHE.and(g.board, cellBit), uint64(0));
        euint8 count = _popcount(FHE.and(g.board, neighbourMask(cell)));

        g.alive = FHE.and(g.alive, FHE.not(isMine));
        g.safe = FHE.add(g.safe, FHE.asEuint8(g.alive));

        _cellMine[gameId][cell] = isMine;
        _cellCount[gameId][cell] = count;

        FHE.allowThis(isMine);
        FHE.allow(isMine, msg.sender);
        FHE.allowThis(count);
        FHE.allow(count, msg.sender);
        FHE.allowThis(g.alive);
        FHE.allow(g.alive, msg.sender);
        FHE.allowThis(g.safe);
        FHE.allow(g.safe, msg.sender);

        emit CellOpened(
            gameId,
            msg.sender,
            cell,
            FHE.toBytes32(isMine),
            FHE.toBytes32(count),
            FHE.toBytes32(g.alive)
        );
    }

    /// @notice End the game and make score, alive flag and full board publicly decryptable.
    function cashOut(uint256 gameId) external {
        Game storage g = _games[gameId];
        if (g.player != msg.sender) revert NotPlayer();
        _requestReveal(gameId, g);
    }

    /// @notice Anyone can force an idle game into the public reveal, so abandoned boards also get audited.
    function expire(uint256 gameId) external {
        Game storage g = _games[gameId];
        uint256 deadline = uint256(g.lastMoveAt) + IDLE_TIMEOUT;
        if (block.timestamp < deadline) revert NotIdle(deadline - block.timestamp);
        _requestReveal(gameId, g);
    }

    /// @notice Submit the KMS-signed cleartexts of [safe, board, alive] (in that order). Callable by anyone.
    function finalize(
        uint256 gameId,
        uint8 clearSafe,
        uint64 clearBoard,
        bool clearAlive,
        bytes calldata decryptionProof
    ) external {
        Game storage g = _games[gameId];
        if (g.status != Status.Revealing) revert WrongStatus(g.status);

        bytes32[] memory handles = new bytes32[](3);
        handles[0] = FHE.toBytes32(g.safe);
        handles[1] = FHE.toBytes32(g.board);
        handles[2] = FHE.toBytes32(g.alive);
        FHE.checkSignatures(handles, abi.encode(clearSafe, clearBoard, clearAlive), decryptionProof);

        uint8 mineCount = _popcountClear(clearBoard);
        bool cleared = clearAlive && clearSafe == CELLS - mineCount;

        g.status = Status.Finished;
        g.clearBoard = clearBoard;
        g.clearSafe = clearSafe;
        g.clearMines = mineCount;
        g.clearAlive = clearAlive;
        g.cleared = cleared;

        _scores.push(Score(gameId, g.player, clearSafe, mineCount, cleared, g.moves));
        emit GameFinished(gameId, g.player, clearSafe, mineCount, clearAlive, cleared, clearBoard);
    }

    // ------------------------------------------------------------------ views

    function getGame(
        uint256 gameId
    )
        external
        view
        returns (
            address player,
            Status status,
            uint64 opened,
            uint8 moves,
            uint40 startedAt,
            uint40 lastMoveAt,
            uint64 clearBoard,
            uint8 clearSafe,
            uint8 clearMines,
            bool clearAlive,
            bool cleared
        )
    {
        Game storage g = _games[gameId];
        return (
            g.player,
            g.status,
            g.opened,
            g.moves,
            g.startedAt,
            g.lastMoveAt,
            g.clearBoard,
            g.clearSafe,
            g.clearMines,
            g.clearAlive,
            g.cleared
        );
    }

    /// @notice Encrypted handles of a game (board handle is only decryptable after the reveal request).
    function getHandles(
        uint256 gameId
    ) external view returns (bytes32 board, bytes32 mines, bytes32 safe, bytes32 alive) {
        Game storage g = _games[gameId];
        return (FHE.toBytes32(g.board), FHE.toBytes32(g.mines), FHE.toBytes32(g.safe), FHE.toBytes32(g.alive));
    }

    function getCellHandles(uint256 gameId, uint8 cell) external view returns (bytes32 mine, bytes32 count) {
        return (FHE.toBytes32(_cellMine[gameId][cell]), FHE.toBytes32(_cellCount[gameId][cell]));
    }

    function getPlayerGames(address player) external view returns (uint256[] memory) {
        return _playerGames[player];
    }

    function scoreCount() external view returns (uint256) {
        return _scores.length;
    }

    /// @notice Paginated finished games, oldest first.
    function getScores(uint256 offset, uint256 limit) external view returns (Score[] memory page) {
        uint256 n = _scores.length;
        if (offset >= n) return new Score[](0);
        uint256 end = offset + limit > n ? n : offset + limit;
        page = new Score[](end - offset);
        for (uint256 i = offset; i < end; i++) page[i - offset] = _scores[i];
    }

    /// @notice Bitmask of the up-to-8 neighbours of a cell on the 8x8 board.
    function neighbourMask(uint8 cell) public pure returns (uint64 mask) {
        int8 r = int8(cell / SIZE);
        int8 c = int8(cell % SIZE);
        for (int8 dr = -1; dr <= 1; dr++) {
            for (int8 dc = -1; dc <= 1; dc++) {
                if (dr == 0 && dc == 0) continue;
                int8 nr = r + dr;
                int8 nc = c + dc;
                if (nr < 0 || nc < 0 || nr >= int8(SIZE) || nc >= int8(SIZE)) continue;
                mask |= uint64(1) << uint8(nr * int8(SIZE) + nc);
            }
        }
    }

    // ------------------------------------------------------------------ internals

    function _requestReveal(uint256 gameId, Game storage g) private {
        if (g.status != Status.Active) revert WrongStatus(g.status);
        g.status = Status.Revealing;
        FHE.makePubliclyDecryptable(g.safe);
        FHE.makePubliclyDecryptable(g.board);
        FHE.makePubliclyDecryptable(g.alive);
        emit RevealRequested(gameId, msg.sender, FHE.toBytes32(g.safe), FHE.toBytes32(g.board), FHE.toBytes32(g.alive));

        Stake storage s = _stakes[gameId];
        if (s.staked) {
            // Settled under encryption: the score becomes public, the stake and the payout never do.
            euint64 grown = FHE.div(FHE.mul(s.amount, FHE.add(FHE.asEuint64(g.safe), uint64(8))), 8);
            euint64 owed = FHE.select(g.alive, grown, FHE.asEuint64(0));
            FHE.allowTransient(owed, address(chips));
            euint64 paid = chips.payout(g.player, owed);
            s.payout = paid;
            FHE.allowThis(paid);
            FHE.allow(paid, g.player);
            emit PayoutMinted(gameId, g.player, FHE.toBytes32(paid));
        }
    }

    /// @notice Encrypted stake and payout handles of a staked game (decryptable by the player only).
    function getStake(uint256 gameId) external view returns (bool staked, bytes32 amount, bytes32 payoutHandle) {
        Stake storage s = _stakes[gameId];
        return (s.staked, FHE.toBytes32(s.amount), FHE.toBytes32(s.payout));
    }

    /// @dev SWAR popcount on a ciphertext using only scalar operands (cheap in HCU).
    function _popcount(euint64 x) private returns (euint8) {
        x = FHE.sub(x, FHE.and(FHE.shr(x, 1), uint64(0x5555555555555555)));
        x = FHE.add(FHE.and(x, uint64(0x3333333333333333)), FHE.and(FHE.shr(x, 2), uint64(0x3333333333333333)));
        x = FHE.and(FHE.add(x, FHE.shr(x, 4)), uint64(0x0f0f0f0f0f0f0f0f));
        x = FHE.shr(FHE.mul(x, uint64(0x0101010101010101)), 56);
        return FHE.asEuint8(x);
    }

    function _popcountClear(uint64 x) private pure returns (uint8 n) {
        while (x != 0) {
            x &= x - 1;
            n++;
        }
    }
}
