import { CONFIG, CELLS, MAX_BATCH, SIZE } from './config'
import { cellName, countAround, hasBit, neighbours } from './board'
import { Session, eventsOf, getGame, getScores, short, type GameView } from './chain'

type CellState = { mine?: boolean; count?: number; pending?: boolean }

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T
const els = {
  board: $('board'),
  status: $('status'),
  log: $('log'),
  connect: $<HTMLButtonElement>('connect'),
  newGame: $<HTMLButtonElement>('new-game'),
  openSel: $<HTMLButtonElement>('open-sel'),
  cashOut: $<HTMLButtonElement>('cash-out'),
  kGame: $('k-game'),
  kMines: $('k-mines'),
  kSafe: $('k-safe'),
  kMoves: $('k-moves'),
  kChips: $('k-chips'),
  chipsShow: $<HTMLButtonElement>('chips-show'),
  chipsClaim: $<HTMLButtonElement>('chips-claim'),
  stake: $<HTMLInputElement>('stake'),
  lbBody: $('lb-body'),
  lbRefresh: $<HTMLButtonElement>('lb-refresh'),
  auditForm: $<HTMLFormElement>('audit-form'),
  auditId: $<HTMLInputElement>('audit-id'),
  auditOut: $('audit-out'),
}

const state = {
  session: undefined as Session | undefined,
  gameId: undefined as bigint | undefined,
  game: undefined as GameView | undefined,
  cells: new Map<number, CellState>(),
  selected: new Set<number>(),
  flags: new Set<number>(),
  alive: true,
  mines: undefined as number | undefined,
  busy: false,
}

function el<K extends keyof HTMLElementTagNameMap>(tag: K, props: Partial<Record<string, string>> = {}, text?: string) {
  const n = document.createElement(tag)
  for (const [k, v] of Object.entries(props)) if (v !== undefined) n.setAttribute(k, v)
  if (text !== undefined) n.textContent = text
  return n
}

function setStatus(text: string) {
  els.status.textContent = text
}

function log(text: string, tx?: string) {
  const li = el('li')
  const time = el('time', { datetime: new Date().toISOString() }, new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' }))
  li.append(time, el('span', {}, ` ${text} `))
  if (tx) li.append(el('a', { href: `${CONFIG.explorer}/tx/${tx}`, target: '_blank', rel: 'noopener' }, short(tx)))
  els.log.prepend(li)
}

function errMsg(e: unknown) {
  const m = (e as { shortMessage?: string; message?: string })?.shortMessage ?? (e as Error)?.message ?? String(e)
  return m.length > 220 ? `${m.slice(0, 220)}…` : m
}

// ---------------------------------------------------------------- board rendering

function renderBoard() {
  els.board.replaceChildren()
  const revealed = state.game?.status === 3 ? state.game.clearBoard : undefined
  for (let r = 0; r < SIZE; r++) {
    const row = el('div', { class: 'row' })
    row.append(el('span', { class: 'rowlabel', 'aria-hidden': 'true' }, String(r + 1)))
    for (let c = 0; c < SIZE; c++) {
      const i = r * SIZE + c
      const s = state.cells.get(i)
      const opened = s && (s.mine !== undefined || s.count !== undefined)
      const b = el('button', { type: 'button', class: 'cell', 'data-cell': String(i) })
      let label = `${cellName(i)}, `
      if (opened && s!.mine) {
        b.classList.add('mine')
        b.textContent = '✕'
        label += 'mine'
      } else if (opened) {
        b.classList.add('safe', `n${s!.count}`)
        b.textContent = s!.count ? String(s!.count) : ''
        label += `safe, ${s!.count} mines around`
      } else if (s?.pending) {
        b.classList.add('pending')
        label += 'decrypting'
      } else if (revealed !== undefined && hasBit(revealed, i)) {
        b.classList.add('revealed-mine')
        b.textContent = '•'
        label += 'mine (revealed)'
      } else {
        if (state.selected.has(i)) b.classList.add('selected')
        if (state.flags.has(i)) {
          b.classList.add('flag')
          b.textContent = '⚑'
        }
        label += state.selected.has(i) ? 'selected' : state.flags.has(i) ? 'flagged' : 'unopened'
      }
      b.setAttribute('aria-label', label)
      const canSelect = !opened && !s?.pending && state.game?.status === 1 && state.alive && !state.busy
      if (!canSelect) b.setAttribute('aria-disabled', 'true')
      row.append(b)
    }
    els.board.append(row)
  }
  updateControls()
}

function updateControls() {
  const g = state.game
  const active = g?.status === 1
  els.newGame.disabled = !state.session || state.busy
  els.chipsShow.disabled = !state.session || state.busy
  els.chipsClaim.disabled = !state.session || state.busy
  els.stake.disabled = !state.session || state.busy
  els.openSel.disabled = !active || !state.alive || state.busy || state.selected.size === 0
  els.openSel.textContent = `Open selected (${state.selected.size})`
  els.cashOut.disabled = !active || state.busy
  els.kGame.textContent = state.gameId !== undefined ? `#${state.gameId}` : '-'
  els.kMines.textContent = state.mines !== undefined ? String(state.mines) : g?.status === 3 ? String(g.clearMines) : '-'
  const safe = [...state.cells.values()].filter((c) => c.mine === false).length
  els.kSafe.textContent = g ? String(g.status === 3 ? g.clearSafe : safe) : '-'
  els.kMoves.textContent = g ? String(g.moves) : '-'
}

els.board.addEventListener('click', (ev) => {
  const btn = (ev.target as HTMLElement).closest<HTMLButtonElement>('button.cell')
  if (!btn || btn.getAttribute('aria-disabled') === 'true') return
  const i = Number(btn.dataset.cell)
  if (state.selected.has(i)) state.selected.delete(i)
  else if (state.selected.size < MAX_BATCH) state.selected.add(i)
  else setStatus(`A batch holds at most ${MAX_BATCH} cells. Open these first.`)
  renderBoard()
  focusCell(i)
})

els.board.addEventListener('keydown', (ev) => {
  const btn = (ev.target as HTMLElement).closest<HTMLButtonElement>('button.cell')
  if (!btn) return
  const i = Number(btn.dataset.cell)
  const moves: Record<string, number> = { ArrowLeft: -1, ArrowRight: 1, ArrowUp: -SIZE, ArrowDown: SIZE }
  if (ev.key in moves) {
    const j = i + moves[ev.key]
    if (j >= 0 && j < CELLS && !(ev.key === 'ArrowLeft' && i % SIZE === 0) && !(ev.key === 'ArrowRight' && i % SIZE === SIZE - 1)) {
      ev.preventDefault()
      focusCell(j)
    }
  } else if (ev.key === 'f' || ev.key === 'F') {
    if (state.cells.get(i)?.mine !== undefined) return
    state.flags.has(i) ? state.flags.delete(i) : state.flags.add(i)
    state.selected.delete(i)
    renderBoard()
    focusCell(i)
  }
})

els.board.addEventListener('contextmenu', (ev) => {
  const btn = (ev.target as HTMLElement).closest<HTMLButtonElement>('button.cell')
  if (!btn) return
  ev.preventDefault()
  const i = Number(btn.dataset.cell)
  if (state.cells.get(i)?.mine !== undefined) return
  state.flags.has(i) ? state.flags.delete(i) : state.flags.add(i)
  state.selected.delete(i)
  renderBoard()
})

function focusCell(i: number) {
  els.board.querySelector<HTMLButtonElement>(`button[data-cell="${i}"]`)?.focus()
}

// ---------------------------------------------------------------- game flow

async function withBusy(fn: () => Promise<void>) {
  state.busy = true
  updateControls()
  try {
    await fn()
  } catch (e) {
    setStatus(`Something went wrong: ${errMsg(e)}`)
    log(`Error: ${errMsg(e)}`)
  } finally {
    state.busy = false
    renderBoard()
  }
}

async function connect() {
  await withBusy(async () => {
    state.session = await Session.connect(setStatus)
    els.connect.textContent = short(state.session.address)
    els.connect.disabled = true
    log(`Connected ${short(state.session.address)} on Sepolia`)
    const ids: bigint[] = await state.session.contract.getPlayerGames(state.session.address)
    const last = ids.length ? ids[ids.length - 1] : undefined
    if (last !== undefined) {
      const g = await getGame(last)
      if (g.status === 1 || g.status === 2) {
        setStatus(`Resuming your game #${last}…`)
        await loadOwnGame(last)
        return
      }
    }
    setStatus('Wallet connected. Start a new sealed board.')
  })
}

async function loadOwnGame(id: bigint) {
  const s = state.session!
  state.gameId = id
  state.game = await getGame(id)
  state.cells = new Map()
  state.selected.clear()
  const opened = [...Array(CELLS).keys()].filter((i) => hasBit(state.game!.opened, i))
  const h = await s.contract.getHandles(id)
  const handles: string[] = [h.mines, h.alive]
  const cellHandles: Record<number, { mine: string; count: string }> = {}
  for (const i of opened) {
    const ch = await s.contract.getCellHandles(id, i)
    cellHandles[i] = { mine: ch.mine, count: ch.count }
    handles.push(ch.mine, ch.count)
    state.cells.set(i, { pending: true })
  }
  renderBoard()
  setStatus('Decrypting your private answers…')
  const r = await s.userDecrypt(handles, (sec) => setStatus(`Waiting for the coprocessor and KMS… ${sec}s`))
  state.mines = Number(r[h.mines.toLowerCase()])
  state.alive = Boolean(r[h.alive.toLowerCase()])
  for (const i of opened)
    state.cells.set(i, { mine: Boolean(r[cellHandles[i].mine.toLowerCase()]), count: Number(r[cellHandles[i].count.toLowerCase()]) })
  if (state.game.status === 2) {
    setStatus('This game is waiting for its public reveal. Publishing it now…')
    await finalizeGame(id)
    return
  }
  setStatus(state.alive ? `Game #${id}: ${state.mines} mines are sealed in the board. Pick cells.` : 'You hit a mine. Cash out to publish the board and your score.')
}

async function newGame() {
  await withBusy(async () => {
    const s = state.session!
    const stake = /^\d+$/.test(els.stake.value) ? Math.min(Number(els.stake.value), 1000) : 0
    let tx
    if (stake > 0) {
      setStatus(`Encrypting your stake of ${stake} chips in the browser…`)
      const enc = await s.encryptStake(stake)
      setStatus('Drawing 10 encrypted mines and taking your encrypted stake… confirm in your wallet.')
      tx = await s.contract.startGameStaked(enc.handle, enc.proof)
    } else {
      setStatus('Drawing 10 encrypted mines on-chain… confirm in your wallet.')
      tx = await s.contract.startGame()
    }
    log('startGame sent', tx.hash)
    const rc = await tx.wait()
    const ev = eventsOf(rc, 'GameStarted')[0]
    const id: bigint = ev.args.gameId
    log(`Board #${id} sealed (gas ${rc.gasUsed})`, tx.hash)
    state.flags.clear()
    state.alive = true
    state.mines = undefined
    await loadOwnGame(id)
  })
}

async function openSelected() {
  await withBusy(async () => {
    const s = state.session!
    const id = state.gameId!
    const cells = [...state.selected].sort((a, b) => a - b)
    setStatus(`Opening ${cells.map(cellName).join(', ')}… confirm in your wallet.`)
    const tx = cells.length === 1 ? await s.contract.openCell(id, cells[0]) : await s.contract.openCells(id, cells)
    log(`Opening ${cells.map(cellName).join(' ')}`, tx.hash)
    for (const c of cells) state.cells.set(c, { pending: true })
    state.selected.clear()
    renderBoard()
    const rc = await tx.wait()
    const evs = eventsOf(rc, 'CellOpened')
    const handles: string[] = []
    for (const e of evs) handles.push(e.args.mineHandle, e.args.countHandle)
    const aliveHandle: string = evs[evs.length - 1].args.aliveHandle
    handles.push(aliveHandle)
    log(`Confirmed in block ${rc.blockNumber} (gas ${rc.gasUsed}). Decrypting…`)
    const t0 = Date.now()
    const r = await s.userDecrypt(handles, (sec) => setStatus(`Coprocessor + KMS working on ${cells.length} cell(s)… ${sec}s`))
    let hit = false
    const zeros: number[] = []
    for (const e of evs) {
      const cell = Number(e.args.cell)
      const mine = Boolean(r[String(e.args.mineHandle).toLowerCase()])
      const count = Number(r[String(e.args.countHandle).toLowerCase()])
      state.cells.set(cell, { mine, count })
      if (mine) hit = true
      else if (count === 0) zeros.push(cell)
    }
    state.alive = Boolean(r[aliveHandle.toLowerCase()])
    state.game = await getGame(id)
    log(`Answers decrypted in ${Math.round((Date.now() - t0) / 1000)}s`)
    if (hit || !state.alive) {
      setStatus('Mine. Your score is locked in the ciphertext. Cash out to publish the board.')
      return
    }
    // Flood-fill suggestion: neighbours of empty cells are safe; preselect them for the next batch.
    for (const z of zeros)
      for (const n of neighbours(z))
        if (!state.cells.has(n) && !state.flags.has(n) && state.selected.size < MAX_BATCH) state.selected.add(n)
    const safeLeft = (state.mines !== undefined ? CELLS - state.mines : 0) - [...state.cells.values()].filter((c) => c.mine === false).length
    setStatus(
      safeLeft === 0
        ? 'Board cleared. Cash out to publish a perfect score.'
        : state.selected.size
          ? `Safe. ${state.selected.size} neighbour(s) of empty cells are preselected and safe to open.`
          : `Safe. ${safeLeft} safe cell(s) left.`,
    )
  })
}

async function cashOut() {
  await withBusy(async () => {
    const s = state.session!
    const id = state.gameId!
    setStatus('Requesting the public reveal… confirm in your wallet.')
    const tx = await s.contract.cashOut(id)
    log('cashOut sent', tx.hash)
    await tx.wait()
    await finalizeGame(id)
  })
}

async function finalizeGame(id: bigint) {
  const s = state.session!
  const h = await s.contract.getHandles(id)
  setStatus('KMS is decrypting the board, score and alive flag for everyone…')
  const res = await s.publicDecrypt([h.safe, h.board, h.alive], (sec) => setStatus(`Waiting for the public decryption… ${sec}s`))
  const v = res.clearValues as Record<string, bigint | boolean>
  const pick = (k: string) => v[k] ?? v[k.toLowerCase()]
  const tx = await s.contract.finalize(id, pick(h.safe), pick(h.board), pick(h.alive), res.decryptionProof)
  log('finalize sent (contract checks KMS signatures)', tx.hash)
  await tx.wait()
  state.game = await getGame(id)
  let payoutText = ''
  const st = await s.contract.getStake(id)
  if (st.staked && state.game.player.toLowerCase() === s.address.toLowerCase()) {
    const r = await s.userDecrypt([st.amount, st.payoutHandle], (sec) => setStatus(`Decrypting your private payout… ${sec}s`))
    payoutText = ` Your private stake ${r[String(st.amount).toLowerCase()]} chips paid out ${r[String(st.payoutHandle).toLowerCase()]} chips (visible only to you).`
    await showChips()
  }
  setStatus(`Game #${id} is public: ${state.game.clearSafe} safe cells, ${state.game.clearMines} mines.${payoutText} Every answer can now be audited.`)
  await refreshLeaderboard()
  await showAudit(id)
}

// ---------------------------------------------------------------- leaderboard + audit

async function refreshLeaderboard() {
  try {
    const rows = (await getScores()).sort((a, b) => Number(b.cleared) - Number(a.cleared) || b.safe - a.safe || a.moves - b.moves)
    els.lbBody.replaceChildren()
    if (!rows.length) {
      const tr = el('tr')
      tr.append(el('td', { colspan: '7', class: 'muted' }, 'No finished games yet. Be the first on the board.'))
      els.lbBody.append(tr)
      return
    }
    const top = rows.slice(0, 50)
    const games = await Promise.all(top.map((r) => getGame(r.gameId)))
    for (const [idx, r] of top.entries()) {
      const outcome = r.cleared ? 'Cleared' : games[idx].clearAlive ? 'Cashed out' : 'Mine hit'
      const tr = el('tr')
      const player = el('td')
      player.append(el('a', { href: `${CONFIG.explorer}/address/${r.player}`, target: '_blank', rel: 'noopener' }, short(r.player)))
      const audit = el('td')
      const btn = el('button', { type: 'button', class: 'link' }, 'Audit')
      btn.addEventListener('click', () => {
        els.auditId.value = String(r.gameId)
        void showAudit(r.gameId)
        $('audit').scrollIntoView({ behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth' })
      })
      audit.append(btn)
      tr.append(
        el('td', {}, `#${r.gameId}`),
        player,
        el('td', { class: 'n' }, String(r.safe)),
        el('td', { class: 'n' }, String(r.mines)),
        el('td', { class: 'n' }, String(r.moves)),
        el('td', {}, outcome),
        audit,
      )
      els.lbBody.append(tr)
    }
  } catch (e) {
    els.lbBody.replaceChildren()
    const tr = el('tr')
    tr.append(el('td', { colspan: '7', class: 'muted' }, `Could not read Sepolia: ${errMsg(e)}. Try Refresh.`))
    els.lbBody.append(tr)
  }
}

async function showAudit(id: bigint) {
  els.auditOut.replaceChildren(el('p', { class: 'muted' }, `Reading game #${id} from Sepolia…`))
  try {
    const g = await getGame(id)
    if (g.status === 0) {
      els.auditOut.replaceChildren(el('p', { class: 'muted' }, `Game #${id} does not exist.`))
      return
    }
    const wrap = el('div', { class: 'audit-grid' })
    const grid = el('div', { class: 'mini', role: 'img', 'aria-label': `Board of game ${id}` })
    const opened = [...Array(CELLS).keys()].filter((i) => hasBit(g.opened, i))
    for (let i = 0; i < CELLS; i++) {
      const c = el('span', { class: 'm' })
      const isOpened = hasBit(g.opened, i)
      if (g.status === 3) {
        const mine = hasBit(g.clearBoard, i)
        if (mine) c.classList.add(isOpened ? 'hit' : 'mine')
        else if (isOpened) {
          c.classList.add('open')
          const n = countAround(g.clearBoard, i)
          c.textContent = n ? String(n) : ''
        }
      } else if (isOpened) c.classList.add('open-sealed')
      grid.append(c)
    }
    const facts = el('dl', { class: 'facts' })
    const add = (k: string, v: string) => facts.append(el('dt', {}, k), el('dd', {}, v))
    add('Player', g.player)
    add('Status', ['-', 'Active (board sealed)', 'Reveal requested', 'Finished and verified'][g.status])
    add('Opened cells', opened.length ? opened.map(cellName).join(' ') : 'none')
    if (g.status === 3) {
      add('Revealed board', `0x${g.clearBoard.toString(16).padStart(16, '0')}`)
      add('Mines', String(g.clearMines))
      add('Safe cells scored', String(g.clearSafe))
      const safeOpened = opened.filter((i) => !hasBit(g.clearBoard, i)).length
      const minesOpened = opened.length - safeOpened
      add('Recomputed from board', `${safeOpened} safe cell(s) and ${minesOpened} mine(s) among the opened cells`)
      // Scoring stops at the first mine; move order is in the CellOpened events. Without a mine the score must equal
      // the safe cells opened; with a mine it can only be lower or equal.
      const ok = minesOpened === 0 ? g.clearSafe === safeOpened : g.clearSafe <= safeOpened && !g.clearAlive
      add('Score check', ok ? 'Consistent with the revealed board' : 'Mismatch: report this game')
      const bits = [...Array(CELLS).keys()].filter((i) => hasBit(g.clearBoard, i)).length
      add('Mine-count check', bits === g.clearMines ? `${bits} bits set in the board = ${g.clearMines} mines recorded` : 'Mismatch: report this game')
    }
    wrap.append(grid, facts)
    const actions = el('div', { class: 'actions' })
    const now = Math.floor(Date.now() / 1000)
    if (g.status === 1 && now > g.lastMoveAt + 3600) {
      const b = el('button', { type: 'button', class: 'btn' }, 'Force public reveal (idle > 1 h)')
      b.addEventListener('click', () => void forceReveal(id))
      actions.append(b)
    }
    if (g.status === 2) {
      const b = el('button', { type: 'button', class: 'btn' }, 'Publish the verified result')
      b.addEventListener('click', () => void publishFor(id))
      actions.append(b)
    }
    els.auditOut.replaceChildren(wrap, actions)
  } catch (e) {
    els.auditOut.replaceChildren(el('p', { class: 'muted' }, `Could not load game #${id}: ${errMsg(e)}`))
  }
}

async function forceReveal(id: bigint) {
  if (!state.session) return void connect()
  await withBusy(async () => {
    const tx = await state.session!.contract.expire(id)
    log(`expire #${id} sent`, tx.hash)
    await tx.wait()
    await publishFor(id)
  })
}

async function publishFor(id: bigint) {
  if (!state.session) return void connect()
  await withBusy(async () => {
    await finalizeGame(id)
  })
}

// ---------------------------------------------------------------- chips

async function showChips() {
  const s = state.session!
  els.kChips.textContent = 'decrypting…'
  const bal = await s.chipBalance((sec) => (els.kChips.textContent = `decrypting… ${sec}s`))
  els.kChips.textContent = String(bal)
}

async function claimChips() {
  await withBusy(async () => {
    const tx = await state.session!.chips.claim()
    log('Claim 100 confidential chips', tx.hash)
    await tx.wait()
    setStatus('100 chips minted. Your balance is encrypted; decrypting it for you…')
    await showChips()
  })
}

// ---------------------------------------------------------------- wiring

els.chipsShow.addEventListener('click', () => void withBusy(showChips))
els.chipsClaim.addEventListener('click', () => void claimChips())

els.connect.addEventListener('click', () => void connect())
els.newGame.addEventListener('click', () => void newGame())
els.openSel.addEventListener('click', () => void openSelected())
els.cashOut.addEventListener('click', () => void cashOut())
els.lbRefresh.addEventListener('click', () => void refreshLeaderboard())
els.auditForm.addEventListener('submit', (ev) => {
  ev.preventDefault()
  if (/^\d+$/.test(els.auditId.value)) void showAudit(BigInt(els.auditId.value))
})
const contractLink = $<HTMLAnchorElement>('contract-link')
contractLink.href = `${CONFIG.explorer}/address/${CONFIG.contract}`
contractLink.textContent = short(CONFIG.contract)
$<HTMLAnchorElement>('repo-link').href = CONFIG.repo
window.ethereum?.on?.('accountsChanged', () => location.reload())

renderBoard()
void refreshLeaderboard()
