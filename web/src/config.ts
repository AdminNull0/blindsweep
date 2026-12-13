// Public deployment facts (no secrets). Updated by the deploy step.
export const CONFIG = {
  contract: '0x1274eEDdEC8028C679739e66d825863B729e5cEc',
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
