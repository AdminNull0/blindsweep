// Copy the compiled Blindsweep ABI from the Hardhat project into the web app.
import { readFileSync, writeFileSync } from 'node:fs'
const art = JSON.parse(readFileSync(new URL('../../contracts-hh/artifacts/contracts/Blindsweep.sol/Blindsweep.json', import.meta.url)))
writeFileSync(new URL('../src/abi.json', import.meta.url), JSON.stringify(art.abi, null, 2))
console.log('abi entries', art.abi.length)
