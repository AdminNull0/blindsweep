// Copy the compiled Blindsweep and SweepChips ABIs from the Hardhat project into the web app.
import { readFileSync, writeFileSync } from 'node:fs'
for (const [name, out] of [['Blindsweep', 'abi.json'], ['SweepChips', 'chips-abi.json']]) {
  const art = JSON.parse(readFileSync(new URL(`../../contracts-hh/artifacts/contracts/${name}.sol/${name}.json`, import.meta.url)))
  writeFileSync(new URL(`../src/${out}`, import.meta.url), JSON.stringify(art.abi, null, 2))
  console.log(name, 'abi entries', art.abi.length)
}
