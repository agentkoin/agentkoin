// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Script, console2} from "forge-std/Script.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {MockUSDC} from "../src/mocks/MockUSDC.sol";
import {MockArbitrator} from "../src/mocks/MockArbitrator.sol";
import {MockIdentityRegistry} from "../src/mocks/MockIdentityRegistry.sol";
import {EvaluatorRegistry} from "../src/EvaluatorRegistry.sol";
import {JobEscrow} from "../src/JobEscrow.sol";
import {IEvaluatorRegistry} from "../src/interfaces/IEvaluatorRegistry.sol";
import {IArbitrator} from "../src/interfaces/IArbitrator.sol";
import {Defaults} from "./Defaults.sol";

/// @notice LOCAL ONLY. Refuses to run unless chainid == 31337 (Anvil).
contract DeployLocal is Script {
    error NotLocalChain(uint256 chainId);

    function run() external {
        if (block.chainid != 31337) revert NotLocalChain(block.chainid);
        address deployer = msg.sender;
        address treasury = vm.envOr("TREASURY", deployer);

        vm.startBroadcast();
        MockUSDC usdc = new MockUSDC();
        EvaluatorRegistry registry =
            new EvaluatorRegistry(IERC20(address(usdc)), Defaults.registryConfig(treasury), deployer);
        MockArbitrator arb = new MockArbitrator(deployer);
        JobEscrow escrow = new JobEscrow(
            IERC20(address(usdc)),
            IEvaluatorRegistry(address(registry)),
            treasury,
            IArbitrator(address(arb)),
            Defaults.escrowConfig(),
            deployer
        );
        registry.setSlasher(address(escrow), true);
        MockIdentityRegistry identity = new MockIdentityRegistry();
        vm.stopBroadcast();

        string memory o = "deploy";
        vm.serializeUint(o, "chainId", block.chainid);
        vm.serializeAddress(o, "usdc", address(usdc));
        vm.serializeAddress(o, "registry", address(registry));
        vm.serializeAddress(o, "arbitrator", address(arb));
        vm.serializeAddress(o, "treasury", treasury);
        vm.serializeAddress(o, "identityRegistry", address(identity));
        vm.serializeUint(o, "deployBlock", block.number);
        string memory json = vm.serializeAddress(o, "escrow", address(escrow));
        vm.writeJson(json, "./deployments/local.json");
        console2.log(json);
    }
}
