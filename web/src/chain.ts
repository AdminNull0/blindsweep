// Chain + Zama relayer access. Reads use a public RPC (no wallet needed); writes and private
// decryption use the player's injected wallet. Nothing here is simulated.
import { BrowserProvider, Contract, Interface, JsonRpcProvider, type Eip1193Provider, type Signer } from 'ethers'
import { createInstance, initSDK, SepoliaConfig, type FhevmInstance } from '@zama-fhe/relayer-sdk/web'
import abi from './abi.json'
import chipsAbi from './chips-abi.json'
import { CONFIG } from './config'

declare global {
  interface Window {
    ethereum?: Eip1193Provider & { on?: (e: string, f: (...a: unknown[]) => void) => void }
  }
}

export const iface = new Interface(abi)
export const reader = new JsonRpcProvider(CONFIG.rpc, CONFIG.chainId, { staticNetwork: true })
export const readContract = new Contract(CONFIG.contract, abi, reader)

export type GameView = {
  id: bigint
  player: string
  status: number // 0 none, 1 active, 2 revealing, 3 finished
  opened: bigint
  moves: number
  startedAt: number
  lastMoveAt: number
  clearBoard: bigint
  clearSafe: number
  clearMines: number
  clearAlive: boolean
  cleared: boolean
}

export async function getGame(id: bigint): Promise<GameView> {
  const g = await readContract.getGame(id)
  return {
    id,
    player: g.player,
    status: Number(g.status),
    opened: BigInt(g.opened),
    moves: Number(g.moves),
    startedAt: Number(g.startedAt),
    lastMoveAt: Number(g.lastMoveAt),
    clearBoard: BigInt(g.clearBoard),
    clearSafe: Number(g.clearSafe),
    clearMines: Number(g.clearMines),
    clearAlive: g.clearAlive,
    cleared: g.cleared,
  }
}

export type ScoreRow = { gameId: bigint; player: string; safe: number; mines: number; cleared: boolean; moves: number }

export async function getScores(): Promise<ScoreRow[]> {
  const n = Number(await readContract.scoreCount())
  const rows: ScoreRow[] = []
  for (let off = 0; off < n; off += 100) {
    const page = await readContract.getScores(off, 100)
    for (const s of page)
      rows.push({ gameId: s.gameId, player: s.player, safe: Number(s.safe), mines: Number(s.mines), cleared: s.cleared, moves: Number(s.moves) })
  }
  return rows
}

// ---------------------------------------------------------------- wallet session

export class Session {
  signer!: Signer
  address!: string
  contract!: Contract
  chips!: Contract
  fhe!: FhevmInstance
  private permit?: { publicKey: string; privateKey: string; signature: string; start: number; days: number }

  static async connect(onStatus: (s: string) => void): Promise<Session> {
    const eth = window.ethereum
    if (!eth) throw new Error('No browser wallet found. Install MetaMask (or any EIP-1193 wallet) to play.')
    const s = new Session()
    await eth.request({ method: 'eth_requestAccounts' })
    try {
      await eth.request({ method: 'wallet_switchEthereumChain', params: [{ chainId: CONFIG.chainIdHex }] })
    } catch {
      throw new Error('Please switch your wallet to the Sepolia test network.')
    }
    const provider = new BrowserProvider(eth)
    s.signer = await provider.getSigner()
    s.address = await s.signer.getAddress()
    s.contract = new Contract(CONFIG.contract, abi, s.signer)
    s.chips = new Contract(CONFIG.chips, chipsAbi, s.signer)
    onStatus('Loading the FHE runtime (WebAssembly)…')
    await initSDK()
    s.fhe = await createInstance({ ...SepoliaConfig, network: eth })
    return s
  }

  /** One EIP-712 signature per day lets the KMS re-encrypt answers to this browser's key. */
  private async ensurePermit() {
    const key = `blindsweep:permit:${CONFIG.contract}:${this.address}`.toLowerCase()
    const now = Math.floor(Date.now() / 1000)
    const cached = sessionStorage.getItem(key)
    if (cached) {
      const p = JSON.parse(cached)
      if (p.start + p.days * 86400 - 600 > now) return (this.permit = p)
    }
    const kp = this.fhe.generateKeypair()
    const eip = this.fhe.createEIP712(kp.publicKey, [CONFIG.contract], now, 1)
    const signature = await this.signer.signTypedData(
      eip.domain,
      { UserDecryptRequestVerification: [...eip.types.UserDecryptRequestVerification] },
      eip.message,
    )
    this.permit = { publicKey: kp.publicKey, privateKey: kp.privateKey, signature, start: now, days: 1 }
    sessionStorage.setItem(key, JSON.stringify(this.permit))
  }

  /** Decrypt handles this wallet was granted. Retries while the coprocessor is still computing. */
  async userDecrypt(handles: string[], onWait?: (sec: number) => void): Promise<Record<string, bigint | boolean>> {
    await this.ensurePermit()
    const p = this.permit!
    const t0 = Date.now()
    for (let attempt = 0; ; attempt++) {
      try {
        const r = await this.fhe.userDecrypt(
          handles.map((handle) => ({ handle, contractAddress: CONFIG.contract })),
          p.privateKey,
          p.publicKey,
          p.signature.replace(/^0x/, ''),
          [CONFIG.contract],
          this.address,
          p.start,
          p.days,
        )
        const out: Record<string, bigint | boolean> = {}
        for (const h of handles) out[h.toLowerCase()] = (r as Record<string, bigint | boolean>)[h] ?? (r as Record<string, bigint | boolean>)[h.toLowerCase()]
        return out
      } catch (e) {
        if (Date.now() - t0 > 10 * 60_000) throw e
        onWait?.(Math.round((Date.now() - t0) / 1000))
        await new Promise((res) => setTimeout(res, Math.min(6000 + attempt * 2000, 15000)))
      }
    }
  }

  /** Encrypt a stake for startGameStaked (proof bound to the game contract and this wallet). */
  async encryptStake(amount: number) {
    const enc = await this.fhe.createEncryptedInput(CONFIG.contract, this.address).add64(BigInt(amount)).encrypt()
    return { handle: enc.handles[0], proof: enc.inputProof }
  }

  /** Decrypt this wallet's confidential ERC-7984 chip balance (separate permit for the chips contract). */
  async chipBalance(onWait?: (sec: number) => void): Promise<bigint> {
    const h: string = await this.chips.confidentialBalanceOf(this.address)
    if (/^0x0+$/.test(h)) return 0n
    const key = `blindsweep:permit:${CONFIG.chips}:${this.address}`.toLowerCase()
    const now = Math.floor(Date.now() / 1000)
    let p = JSON.parse(sessionStorage.getItem(key) ?? 'null')
    if (!p || p.start + p.days * 86400 - 600 < now) {
      const kp = this.fhe.generateKeypair()
      const eip = this.fhe.createEIP712(kp.publicKey, [CONFIG.chips], now, 1)
      const signature = await this.signer.signTypedData(
        eip.domain,
        { UserDecryptRequestVerification: [...eip.types.UserDecryptRequestVerification] },
        eip.message,
      )
      p = { publicKey: kp.publicKey, privateKey: kp.privateKey, signature, start: now, days: 1 }
      sessionStorage.setItem(key, JSON.stringify(p))
    }
    const t0 = Date.now()
    for (let attempt = 0; ; attempt++) {
      try {
        const r = await this.fhe.userDecrypt([{ handle: h, contractAddress: CONFIG.chips }], p.privateKey, p.publicKey,
          p.signature.replace(/^0x/, ''), [CONFIG.chips], this.address, p.start, p.days)
        return BigInt((r as Record<string, bigint>)[h] ?? (r as Record<string, bigint>)[h.toLowerCase()])
      } catch (e) {
        if (Date.now() - t0 > 5 * 60_000) throw e
        onWait?.(Math.round((Date.now() - t0) / 1000))
        await new Promise((res) => setTimeout(res, Math.min(6000 + attempt * 2000, 15000)))
      }
    }
  }

  async publicDecrypt(handles: string[], onWait?: (sec: number) => void) {
    const t0 = Date.now()
    for (let attempt = 0; ; attempt++) {
      try {
        return await this.fhe.publicDecrypt(handles)
      } catch (e) {
        if (Date.now() - t0 > 10 * 60_000) throw e
        onWait?.(Math.round((Date.now() - t0) / 1000))
        await new Promise((res) => setTimeout(res, Math.min(6000 + attempt * 2000, 15000)))
      }
    }
  }
}

export function eventsOf(receipt: { logs: ReadonlyArray<{ topics: ReadonlyArray<string>; data: string }> }, name: string) {
  const out = []
  for (const l of receipt.logs) {
    try {
      const ev = iface.parseLog({ topics: [...l.topics], data: l.data })
      if (ev?.name === name) out.push(ev)
    } catch {
      /* log from another contract (ACL / executor) */
    }
  }
  return out
}

export const short = (a: string) => `${a.slice(0, 6)}…${a.slice(-4)}`
