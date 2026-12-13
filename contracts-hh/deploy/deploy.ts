import { DeployFunction } from "hardhat-deploy/types";
import { HardhatRuntimeEnvironment } from "hardhat/types";

const func: DeployFunction = async function (hre: HardhatRuntimeEnvironment) {
  const { deployer } = await hre.getNamedAccounts();
  const { deploy, execute, read } = hre.deployments;
  const chips = await deploy("SweepChips", { from: deployer, log: true });
  const game = await deploy("Blindsweep", { from: deployer, args: [chips.address], log: true });
  if ((await read("SweepChips", "game")) === "0x0000000000000000000000000000000000000000") {
    await execute("SweepChips", { from: deployer, log: true }, "setGame", game.address);
  }
  console.log(`SweepChips: ${chips.address}`);
  console.log(`Blindsweep: ${game.address}`);
};
export default func;
func.id = "deploy_blindsweep_v3";
func.tags = ["Blindsweep"];
