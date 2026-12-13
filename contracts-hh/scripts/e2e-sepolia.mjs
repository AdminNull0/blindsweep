// Real end-to-end game on Sepolia through the Zama relayer + KMS. No mocks.
//   python scripts/with_vault.py node scripts/e2e-sepolia.mjs <contract> [cells...]
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs'
import { ethers } from 'ethers'
import { createInstance, SepoliaConfig } from '@zama-fhe/relayer-sdk/node'

const RPC = process.env.SEPOLIA_RPC_URL ?? 'https://ethereum-sepolia-rpc.publicnode.com'
const [address, ...cellArgs] = process.argv.slice(2)
const cells = (cellArgs.length ? cellArgs : ['27', '0', '63']).map(Number)
const abi = JSON.parse(readFileSync(new URL('../artifacts/contracts/Blindsweep.sol/Blindsweep.json', import.meta.url))).abi

const provider = new ethers.JsonRpcProvider(RPC)
const wallet = ethers.Wallet.fromPhrase(process.env.MNEMONIC).connect(provider)
const game = new ethers.Contract(address, abi, wallet)
const fhe = await createInstance({ ...SepoliaConfig, network: RPC })
const log = []
const step = (k, v) => { console.log(k, v); log.push({ k, v, at: new Date().toISOString() }) }

step('player', wallet.address)
step('balance ETH', ethers.formatEther(await provider.getBalance(wallet.address)))

// Keypair + EIP-712 permit for user decryption (valid 1 day)
const kp = fhe.generateKeypair()
const start = Math.floor(Date.now() / 1000)
const eip = fhe.createEIP712(kp.publicKey, [address], start, 1)
const sig = await wallet.signTypedData(eip.domain, { UserDecryptRequestVerification: eip.types.UserDecryptRequestVerification }, eip.message)
async function userDecrypt(handles) {
  const r = await fhe.userDecrypt(handles.map((h) => ({ handle: h, contractAddress: address })), kp.privateKey, kp.publicKey,
    sig.replace('0x', ''), [address], wallet.address, start, 1)
  return handles.map((h) => r[h])
}

// Optional encrypted stake in confidential ERC-7984 chips: STAKE=<n>
const STAKE = process.env.STAKE ? Number(process.env.STAKE) : 0
const chipsAbi = JSON.parse(readFileSync(new URL('../artifacts/contracts/SweepChips.sol/SweepChips.json', import.meta.url))).abi
const chips = new ethers.Contract(await game.chips(), chipsAbi, wallet)
const chipsAddr = await chips.getAddress()
let eip2, sig2
async function chipBalance() {
  if (!eip2) {
    eip2 = fhe.createEIP712(kp.publicKey, [chipsAddr], start, 1)
    sig2 = await wallet.signTypedData(eip2.domain, { UserDecryptRequestVerification: eip2.types.UserDecryptRequestVerification }, eip2.message)
  }
  const h = await chips.confidentialBalanceOf(wallet.address)
  if (h === ethers.ZeroHash) return 0n
  const r = await fhe.userDecrypt([{ handle: h, contractAddress: chipsAddr }], kp.privateKey, kp.publicKey, sig2.replace('0x', ''), [chipsAddr], wallet.address, start, 1)
  return r[h]
}

let rc
if (STAKE) {
  if (Number(await chips.lastClaim(wallet.address)) === 0) {
    rc = await (await chips.claim()).wait()
    step('chips.claim (100 confidential chips)', { tx: rc.hash })
  }
  step('chip balance before (decrypted by player only)', (await chipBalance()).toString())
  const enc = await fhe.createEncryptedInput(address, wallet.address).add64(STAKE).encrypt()
  rc = await (await game.startGameStaked(enc.handles[0], enc.inputProof)).wait()
} else {
  rc = await (await game.startGame()).wait()
}
const id = await game.gameCount()
step(STAKE ? 'startGameStaked (stake encrypted in the browser/client)' : 'startGame', { tx: rc.hash, gas: rc.gasUsed.toString(), gameId: id.toString() })
const h0 = await game.getHandles(id)
const [mines] = await userDecrypt([h0.mines])
step('mines (decrypted by player only)', mines.toString())

// One batched transaction (openCells) -> one coprocessor/KMS round trip for all cells.
const t0 = Date.now()
rc = await (await game.openCells(id, cells)).wait()
const handles = []
for (const cell of cells) {
  const ch = await game.getCellHandles(id, cell)
  handles.push(ch.mine, ch.count)
}
const answers = await userDecrypt(handles)
step(`openCells [${cells.join(',')}]`, { tx: rc.hash, gas: rc.gasUsed.toString(), secondsToAnswers: Math.round((Date.now() - t0) / 1000) })
cells.forEach((cell, i) => step(`  cell ${cell}`, { isMine: answers[2 * i], neighbours: answers[2 * i + 1].toString() }))

rc = await (await game.cashOut(id)).wait()
step('cashOut', { tx: rc.hash })
const h = await game.getHandles(id)
const pub = await fhe.publicDecrypt([h.safe, h.board, h.alive])
const safe = pub.clearValues[h.safe]
const board = pub.clearValues[h.board]
const alive = pub.clearValues[h.alive]
step('publicDecrypt', { safe: safe.toString(), board: '0x' + BigInt(board).toString(16), alive })
rc = await (await game.finalize(id, safe, board, alive, pub.decryptionProof)).wait()
const g = await game.getGame(id)
step('finalize (KMS signatures checked on-chain)', { tx: rc.hash, status: g.status.toString(), score: g.clearSafe.toString(), mines: g.clearMines.toString() })
if (STAKE) {
  const st = await game.getStake(id)
  const [taken, paid] = await userDecrypt([st.amount, st.payoutHandle])
  step('stake / payout (decrypted by player only)', { taken: taken.toString(), paid: paid.toString(), expected: (alive ? (BigInt(taken) * (8n + BigInt(safe))) / 8n : 0n).toString() })
  step('chip balance after', (await chipBalance()).toString())
}

mkdirSync(new URL('../e2e/', import.meta.url), { recursive: true })
writeFileSync(new URL(`../e2e/sepolia-game-${id}.json`, import.meta.url), JSON.stringify({ contract: address, gameId: id.toString(), log }, null, 2))
