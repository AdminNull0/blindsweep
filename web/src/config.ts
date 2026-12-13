// Public deployment facts (no secrets). Updated by the deploy step.
export const CONFIG = {
  contract: '0x94Fc0616A5A69aBA6B10F2ebf9D0189d76c1eAdD',
  chips: '0x276281f2bCc9e3e75931Ff3107bF25eACa2f383a',
  chainId: 11155111,
  chainIdHex: '0xaa36a7',
  chainName: 'Sepolia',
  rpc: 'https://ethereum-sepolia-rpc.publicnode.com',
  explorer: 'https://sepolia.etherscan.io',
  repo: 'https://github.com/AdminNull0/blindsweep',
} as const

export const SIZE = 8
export const CELLS = 64
export const MAX_BATCH = 8
