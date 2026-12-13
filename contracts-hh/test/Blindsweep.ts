import { HardhatEthersSigner } from "@nomicfoundation/hardhat-ethers/signers";
import { ethers, fhevm } from "hardhat";
import { time } from "@nomicfoundation/hardhat-network-helpers";
import { expect } from "chai";
import { FhevmType } from "@fhevm/hardhat-plugin";
import { Blindsweep, Blindsweep__factory, SweepChips } from "../types";

// Plaintext reference implementation used to audit every encrypted answer.
function neighbourMask(cell: number): bigint {
  const r = Math.floor(cell / 8);
  const c = cell % 8;
  let m = 0n;
  for (let dr = -1; dr <= 1; dr++)
    for (let dc = -1; dc <= 1; dc++) {
      if (!dr && !dc) continue;
      const nr = r + dr;
      const nc = c + dc;
      if (nr < 0 || nc < 0 || nr > 7 || nc > 7) continue;
      m |= 1n << BigInt(nr * 8 + nc);
    }
  return m;
}
const popcount = (x: bigint) => x.toString(2).split("").filter((b) => b === "1").length;

describe("Blindsweep", function () {
  let alice: HardhatEthersSigner;
  let bob: HardhatEthersSigner;
  let game: Blindsweep;
  let addr: string;
  let chips: SweepChips;
  let chipsAddr: string;

  const balanceOf = async (who: HardhatEthersSigner) =>
    fhevm.userDecryptEuint(FhevmType.euint64, await chips.confidentialBalanceOf(who.address), chipsAddr, who);

  async function startStaked(player: HardhatEthersSigner, amount: number) {
    const enc = await fhevm.createEncryptedInput(addr, player.address).add64(amount).encrypt();
    const rc = await (await game.connect(player).startGameStaked(enc.handles[0], enc.inputProof)).wait();
    return { id: await game.gameCount(), rc };
  }

  it("ERC-7984 chips: faucet, cooldown, only the game can burn or mint", async function () {
    await (await chips.connect(alice).claim()).wait();
    expect(await balanceOf(alice)).to.eq(100n);
    await expect(chips.connect(alice).claim()).to.be.revertedWithCustomError(chips, "CoolingDown");
    await expect(chips.connect(bob).takeStake(alice.address, ethers.ZeroHash)).to.be.revertedWithCustomError(chips, "OnlyGame");
    await expect(chips.connect(bob).payout(bob.address, ethers.ZeroHash)).to.be.revertedWithCustomError(chips, "OnlyGame");
    await expect(chips.setGame(bob.address)).to.be.revertedWithCustomError(chips, "GameAlreadySet");
  });

  it("encrypted stake: cashing out with no move returns exactly the stake", async function () {
    await (await chips.connect(alice).claim()).wait();
    const { id } = await startStaked(alice, 40);
    const st = await game.getStake(id);
    expect(st.staked).to.eq(true);
    expect(await fhevm.userDecryptEuint(FhevmType.euint64, st.amount, addr, alice)).to.eq(40n);
    expect(await balanceOf(alice)).to.eq(60n);
    await (await game.connect(alice).cashOut(id)).wait();
    const paid = await fhevm.userDecryptEuint(FhevmType.euint64, (await game.getStake(id)).payoutHandle, addr, alice);
    expect(paid).to.eq(40n);
    expect(await balanceOf(alice)).to.eq(100n);
  });

  it("encrypted payout = stake * (8 + safe) / 8 if alive, 0 after a mine; matches the revealed score", async function () {
    await (await chips.connect(alice).claim()).wait();
    const { id } = await startStaked(alice, 80);
    const rc = await (await game.connect(alice).openCells(id, [0, 7, 56, 63, 27, 36, 9, 54])).wait();
    const info = fhevm.computeTransactionHCU(rc!);
    expect(info.globalHCU).to.be.lt(20_000_000);
    const cashRc = await (await game.connect(alice).cashOut(id)).wait();
    const cashInfo = fhevm.computeTransactionHCU(cashRc!);
    console.log(`      cashOut with payout: gas ${cashRc!.gasUsed}, HCU ${cashInfo.globalHCU}, depth ${cashInfo.maxHCUDepth}`);
    expect(cashInfo.globalHCU).to.be.lt(20_000_000);
    expect(cashInfo.maxHCUDepth).to.be.lt(5_000_000);
    const h = await game.getHandles(id);
    const res = await fhevm.publicDecrypt([h.safe, h.board, h.alive]);
    const safe = res.clearValues[h.safe] as bigint;
    const alive = res.clearValues[h.alive] as boolean;
    const expected = alive ? (80n * (8n + safe)) / 8n : 0n;
    const paid = await fhevm.userDecryptEuint(FhevmType.euint64, (await game.getStake(id)).payoutHandle, addr, alice);
    expect(paid).to.eq(expected);
    expect(await balanceOf(alice)).to.eq(20n + expected);
  });

  it("a stake larger than the balance takes 0 chips and pays 0, without revealing anything", async function () {
    await (await chips.connect(bob).claim()).wait();
    const { id } = await startStaked(bob, 500);
    expect(await fhevm.userDecryptEuint(FhevmType.euint64, (await game.getStake(id)).amount, addr, bob)).to.eq(0n);
    expect(await balanceOf(bob)).to.eq(100n);
    await (await game.connect(bob).cashOut(id)).wait();
    expect(await balanceOf(bob)).to.eq(100n);
  });

  before(async function () {
    [, alice, bob] = await ethers.getSigners();
  });

  beforeEach(async function () {
    if (!fhevm.isMock) this.skip();
    chips = (await (await ethers.getContractFactory("SweepChips")).deploy()) as SweepChips;
    chipsAddr = await chips.getAddress();
    const factory = (await ethers.getContractFactory("Blindsweep")) as Blindsweep__factory;
    game = (await factory.deploy(chipsAddr)) as Blindsweep;
    addr = await game.getAddress();
    await (await chips.setGame(addr)).wait();
  });

  async function start(player: HardhatEthersSigner) {
    await (await game.connect(player).startGame()).wait();
    return await game.gameCount();
  }

  it("neighbour masks match the reference", async function () {
    for (let cell = 0; cell < 64; cell++) expect(await game.neighbourMask(cell)).to.eq(neighbourMask(cell));
  });

  it("player can decrypt the mine count but never the board before the reveal", async function () {
    const id = await start(alice);
    const h = await game.getHandles(id);
    const mines = await fhevm.userDecryptEuint(FhevmType.euint8, h.mines, addr, alice);
    expect(mines).to.be.gte(1n).and.lte(10n);
    let failed = false;
    try {
      await fhevm.userDecryptEuint(FhevmType.euint64, h.board, addr, alice);
    } catch {
      failed = true;
    }
    expect(failed, "board must not be decryptable by the player").to.eq(true);
  });

  it("every opened cell answer matches the board revealed at the end; score is KMS-verified", async function () {
    const id = await start(alice);
    const minesClear = await fhevm.userDecryptEuint(FhevmType.euint8, (await game.getHandles(id)).mines, addr, alice);

    const answers: { cell: number; mine: boolean; count: bigint }[] = [];
    let alive = true;
    for (const cell of [0, 9, 18, 27, 36, 45, 54, 63, 7, 56]) {
      await (await game.connect(alice).openCell(id, cell)).wait();
      const ch = await game.getCellHandles(id, cell);
      const mine = await fhevm.userDecryptEbool(ch.mine, addr, alice);
      const count = await fhevm.userDecryptEuint(FhevmType.euint8, ch.count, addr, alice);
      answers.push({ cell, mine, count });
      if (mine) alive = false;
    }

    await expect(game.connect(bob).cashOut(id)).to.be.revertedWithCustomError(game, "NotPlayer");
    await (await game.connect(alice).cashOut(id)).wait();
    const h = await game.getHandles(id);
    const res = await fhevm.publicDecrypt([h.safe, h.board, h.alive]);
    const safe = res.clearValues[h.safe] as bigint;
    const board = res.clearValues[h.board] as bigint;
    const aliveClear = res.clearValues[h.alive] as boolean;

    // Anyone (bob) can finalize with the KMS proof.
    await (await game.connect(bob).finalize(id, safe, board, aliveClear, res.decryptionProof)).wait();
    const g = await game.getGame(id);
    expect(g.status).to.eq(3n);
    expect(g.clearBoard).to.eq(board);
    expect(BigInt(popcount(board))).to.eq(minesClear);
    expect(g.clearAlive).to.eq(alive);

    let expectedSafe = 0n;
    let stillAlive = true;
    for (const a of answers) {
      const isMine = ((board >> BigInt(a.cell)) & 1n) === 1n;
      expect(a.mine, `cell ${a.cell} mine`).to.eq(isMine);
      expect(a.count, `cell ${a.cell} count`).to.eq(BigInt(popcount(board & neighbourMask(a.cell))));
      if (isMine) stillAlive = false;
      if (stillAlive) expectedSafe++;
    }
    expect(safe).to.eq(expectedSafe);
    expect(g.clearSafe).to.eq(expectedSafe);

    const scores = await game.getScores(0, 10);
    expect(scores.length).to.eq(1);
    expect(scores[0].player).to.eq(alice.address);
  });

  it("openCells opens a batch of 8 within HCU limits and every answer audits correctly", async function () {
    const id = await start(alice);
    const batch = [0, 2, 4, 6, 16, 18, 20, 22];
    const rc = await (await game.connect(alice).openCells(id, batch)).wait();
    const info = fhevm.computeTransactionHCU(rc!);
    console.log(`      openCells(8): gas ${rc!.gasUsed}, HCU ${info.globalHCU}, depth ${info.maxHCUDepth}`);
    expect(info.globalHCU).to.be.lt(20_000_000);
    expect(info.maxHCUDepth).to.be.lt(5_000_000);
    await expect(game.connect(alice).openCells(id, [1, 3, 5, 7, 9, 11, 13, 15, 17])).to.be.revertedWithCustomError(
      game,
      "BadBatch",
    );

    const answers = [];
    for (const cell of batch) {
      const ch = await game.getCellHandles(id, cell);
      answers.push({
        cell,
        mine: await fhevm.userDecryptEbool(ch.mine, addr, alice),
        count: await fhevm.userDecryptEuint(FhevmType.euint8, ch.count, addr, alice),
      });
    }
    await (await game.connect(alice).cashOut(id)).wait();
    const h = await game.getHandles(id);
    const res = await fhevm.publicDecrypt([h.safe, h.board, h.alive]);
    const board = res.clearValues[h.board] as bigint;
    let expectedSafe = 0n;
    let alive = true;
    for (const a of answers) {
      const isMine = ((board >> BigInt(a.cell)) & 1n) === 1n;
      expect(a.mine).to.eq(isMine);
      expect(a.count).to.eq(BigInt(popcount(board & neighbourMask(a.cell))));
      if (isMine) alive = false;
      if (alive) expectedSafe++;
    }
    expect(res.clearValues[h.safe]).to.eq(expectedSafe);
  });

  it("rejects a forged cleartext", async function () {
    const id = await start(alice);
    await (await game.connect(alice).openCell(id, 0)).wait();
    await (await game.connect(alice).cashOut(id)).wait();
    const h = await game.getHandles(id);
    const res = await fhevm.publicDecrypt([h.safe, h.board, h.alive]);
    const board = res.clearValues[h.board] as bigint;
    await expect(game.finalize(id, 60, board, true, res.decryptionProof)).to.be.reverted;
  });

  it("rejects double opens, bad cells, other players, and moves after cash-out", async function () {
    const id = await start(alice);
    await (await game.connect(alice).openCell(id, 5)).wait();
    await expect(game.connect(alice).openCell(id, 5)).to.be.revertedWithCustomError(game, "AlreadyOpened");
    await expect(game.connect(alice).openCell(id, 64)).to.be.revertedWithCustomError(game, "BadCell");
    await expect(game.connect(bob).openCell(id, 6)).to.be.revertedWithCustomError(game, "NotPlayer");
    await (await game.connect(alice).cashOut(id)).wait();
    await expect(game.connect(alice).openCell(id, 6)).to.be.revertedWithCustomError(game, "WrongStatus");
  });

  it("anyone can expire an idle game after the timeout", async function () {
    const id = await start(alice);
    await expect(game.connect(bob).expire(id)).to.be.revertedWithCustomError(game, "NotIdle");
    await time.increase(3601);
    await (await game.connect(bob).expire(id)).wait();
    expect((await game.getGame(id)).status).to.eq(2n);
  });

  it("stays inside the HCU limits (20M global, 5M depth per tx)", async function () {
    const startRc = await (await game.connect(alice).startGame()).wait();
    const id = await game.gameCount();
    const openRc = await (await game.connect(alice).openCell(id, 27)).wait();
    for (const [name, rc] of [
      ["startGame", startRc],
      ["openCell", openRc],
    ] as const) {
      const info = fhevm.computeTransactionHCU(rc!);
      console.log(`      ${name}: gas ${rc!.gasUsed}, HCU ${info.globalHCU}, depth ${info.maxHCUDepth}`);
      expect(info.globalHCU).to.be.lt(20_000_000);
      expect(info.maxHCUDepth).to.be.lt(5_000_000);
    }
  });
});
