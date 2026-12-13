// Plaintext board helpers: used for the public audit once the board is revealed.
import { SIZE, CELLS } from './config'

export function neighbours(cell: number): number[] {
  const r = Math.floor(cell / SIZE)
  const c = cell % SIZE
  const out: number[] = []
  for (let dr = -1; dr <= 1; dr++)
    for (let dc = -1; dc <= 1; dc++) {
      if (!dr && !dc) continue
      const nr = r + dr
      const nc = c + dc
      if (nr >= 0 && nc >= 0 && nr < SIZE && nc < SIZE) out.push(nr * SIZE + nc)
    }
  return out
}

export const hasBit = (mask: bigint, cell: number) => ((mask >> BigInt(cell)) & 1n) === 1n

export function countAround(board: bigint, cell: number): number {
  return neighbours(cell).filter((n) => hasBit(board, n)).length
}

export function cellsOf(mask: bigint): number[] {
  const out: number[] = []
  for (let i = 0; i < CELLS; i++) if (hasBit(mask, i)) out.push(i)
  return out
}

export const cellName = (cell: number) => `${String.fromCharCode(65 + (cell % SIZE))}${Math.floor(cell / SIZE) + 1}`
