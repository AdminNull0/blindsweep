# Blindsweep: Minesweeper on a board nobody can read

An on-chain Minesweeper on **Sepolia** where the mine field is a **fully homomorphic ciphertext** (Zama Protocol / FHEVM).
The board is drawn with encrypted on-chain randomness and is never granted to anyone, not even the deployer. Each move
returns two encrypted answers that only the player's wallet can decrypt. At the end, the KMS decrypts board and score
publicly and the contract **verifies the KMS signatures** before recording the result, so anyone can audit every answer.

- **Live game:** https://blindsweep.admin-null0.workers.dev
- **Game contract (Sepolia):** [`0x94Fc0616A5A69aBA6B10F2ebf9D0189d76c1eAdD`](https://sepolia.etherscan.io/address/0x94Fc0616A5A69aBA6B10F2ebf9D0189d76c1eAdD)
- **SweepChips, ERC-7984 confidential token (Sepolia):** [`0x276281f2bCc9e3e75931Ff3107bF25eACa2f383a`](https://sepolia.etherscan.io/address/0x276281f2bCc9e3e75931Ff3107bF25eACa2f383a)

## Encrypted stakes with ERC-7984 chips

Blindsweep ships its own confidential token, **SweepChips** (OpenZeppelin `ERC7984`, play money, 100 free chips every
12 h). A game can be free or staked:

1. The browser encrypts the stake (`createEncryptedInput(...).add64(stake)`), so the amount never appears on-chain.
2. `startGameStaked` clamps it under encryption (`FHE.min(stake, 1000)`) and asks the token to burn it. ERC-7984 uses a
   safe encrypted decrease: if the balance is short, **0** chips are taken, and nobody but the player can tell.
3. At cash-out the payout is computed homomorphically, `alive ? stake * (8 + safe) / 8 : 0` (+12.5% per safe cell), and
   minted as an encrypted amount. The score becomes public for the leaderboard; **stake, payout and balance never do**.

Real Sepolia run (`contracts-hh/e2e/`): claim 100 chips, encrypted stake of 40, 6 safe cells, cash-out. The player
decrypted `taken = 40`, `paid = 70` (= 40 × 14 / 8) and a final balance of 130. The cash-out with payout costs 2.09M HCU.
- Zama Developer Program, Mainnet Season 5: Confidential Gaming.

## Why this needs FHE

On a public chain every storage slot is readable, so an on-chain Minesweeper is broken by design: read the mines, never
lose. The usual fixes (a server that holds the board, or commit-reveal by the house) make the house a trusted party who
can see the board and cheat. With FHE the board stays encrypted *while it is being computed on*:

| Property | How Blindsweep gets it |
|---|---|
| Nobody knows the mines | `FHE.randEuint8(64)` draws 10 positions; the board is one `euint64` bitmask, only `allowThis` (no user ACL) |
| The player learns only what the game allows | `openCell(s)` computes `isMine` (ebool) and the neighbour count (euint8) homomorphically and `FHE.allow`s only those two to the player |
| Score cannot be faked | `alive` and `safe` are updated under encryption; cash-out makes `[safe, board, alive]` publicly decryptable and `finalize` checks `FHE.checkSignatures` |
| Verifiable fairness afterwards | the revealed board is stored on-chain; the audit view recomputes every opened cell |
| Abandoned games still get audited | anyone can call `expire()` after 1 h idle, then `finalize()` |

## How a game works

```
startGame()                      board = OR of 10 encrypted one-hot bits; mines = count of distinct draws (player-decryptable)
openCells(id, [c1..c8])          per cell: isMine = (board & bit) != 0
                                           count  = popcount(board & neighbourMask(c))   // SWAR popcount, scalar ops only
                                           alive  = alive AND NOT isMine ; safe += alive
                                 FHE.allow(isMine, count, alive, safe -> player)
cashOut(id) / expire(id)         makePubliclyDecryptable(safe, board, alive)
finalize(id, safe, board, alive, proof)   FHE.checkSignatures(...) -> score row + GameFinished event
```

Measured cost (Hardhat FHEVM mock, `test/Blindsweep.ts`), against the per-transaction limits of 20M HCU and 5M depth:

| Call | HCU | HCU depth | Gas (mock) | Gas (Sepolia) |
|---|---|---|---|---|
| `startGame` | 4.70M | 1.23M | 1.33M | 3.0-3.2M |
| `openCell` | 1.39M | 1.12M | 0.53M | 1.56M |
| `openCells` (8 cells) | 11.10M | 1.12M | 3.80M | 8.76M (6 cells) |

Measured on Sepolia (logs in `contracts-hh/e2e/`): a batch of 6 cells cost 8.76M gas and the player had all 12 answers
decrypted 18 seconds after sending the transaction; during our first run single moves took up to about 3 minutes while the
coprocessor queue was busy. Batching up to 8 cells per transaction pays that round trip once, and the UI preselects the
neighbours of every empty cell.

## Repository layout

```
contracts-hh/   Hardhat + @fhevm/hardhat-plugin: contracts/Blindsweep.sol, test/Blindsweep.ts, deploy/, scripts/e2e-sepolia.mjs
web/            Vite + TypeScript frontend (ethers v6, @zama-fhe/relayer-sdk/web), deployed as a Cloudflare Workers static site
```

## Run it

Requirements: Node.js 20+.

```bash
cd contracts-hh
npm install
npm run compile
npx hardhat test test/Blindsweep.ts        # 12 tests on the FHEVM mock: answers audit, HCU limits, forged proof, stakes/payouts

# Deploy to Sepolia (MNEMONIC from your environment; public RPC by default, override with SEPOLIA_RPC_URL)
MNEMONIC="..." npx hardhat deploy --network sepolia
# Real end-to-end game through the Zama relayer + KMS (writes e2e/sepolia-game-<id>.json)
MNEMONIC="..." node scripts/e2e-sepolia.mjs <game-contract> 0 7 56 63 27 36
# same with an encrypted ERC-7984 stake of 40 chips (claims the faucet first if needed)
STAKE=40 MNEMONIC="..." node scripts/e2e-sepolia.mjs <game-contract> 0 7 56 63 27 36

cd ../web
npm install
npm run build        # copies the ABI from contracts-hh, type-checks, builds dist/
npm run dev          # local preview; set the contract address in src/config.ts
```

## Playing

1. Open the live game with MetaMask (or any EIP-1193 wallet) on Sepolia. Get test ETH from a Sepolia faucet.
2. **New sealed board**, then click up to 8 cells and **Open selected**. Sign the one-time decryption permit (EIP-712).
3. Numbers appear once the coprocessor and KMS finish. Flag with right-click or the `F` key.
4. **Cash out & reveal** when you want to bank your score (or after hitting a mine). The board becomes public and the
   leaderboard row is written only after the KMS signatures check out.
5. **Audit a game** with any game number, no wallet needed.

## Limitations (honest list)

- Mines are 10 random draws, so collisions can make a board hold fewer than 10 mines; the exact count is encrypted and
  shown to the player, and the revealed board proves it.
- Which cells you opened is public (each move is a public transaction); what they contain is not.
- Latency is that of Sepolia plus the Zama coprocessor/KMS (18 s to about 3 min per move in our runs).
- Testnet only. The contract is not audited.
- **Disclaimer:** This project is not audited, endorsed or operated by Zama. Use at your own risk.

## License

MIT for the Blindsweep code. The Hardhat scaffolding comes from `zama-ai/fhevm-hardhat-template` (BSD-3-Clause-Clear).
