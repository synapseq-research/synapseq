// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

import {VaultUISchema, VaultMethodSchema, FieldDescriptor, ApproveAction} from "../flap/IVaultSchemasV1.sol";

/// @title SynapseUISchema
/// @notice Stateless immutable Flap V3 UI schema provider deployed by NeuroQuantumFlapVaultV2.
contract SynapseUISchema {
    function buildUISchema() external pure returns (VaultUISchema memory s) {
        s.vaultType = "SYNAPSE-PQ27";
        s.description = "Zero-Admin Yul RL + Dual-PQ + CGDA + Monotonic Floor Vault V2";
        s.methods = new VaultMethodSchema[](4);

        s.methods[0].name = "pulseNeuralBurn";
        s.methods[0].description = "Profit-positive recursive neural buyback-burn";
        s.methods[0].inputs = new FieldDescriptor[](2);
        s.methods[0].inputs[0] = FieldDescriptor("minTokensOut", "uint256", "Min tokens burned", 18);
        s.methods[0].inputs[1] = FieldDescriptor("maxRounds", "uint8", "Rounds (1..4)", 0);
        s.methods[0].isWriteMethod = true;

        s.methods[1].name = "fillBurnAuction";
        s.methods[1].description = "Inverse-MEV CGDA Dutch burn auction";
        s.methods[1].inputs = new FieldDescriptor[](2);
        s.methods[1].inputs[0] = FieldDescriptor("maxTokensIn", "uint256", "Max tokens to burn", 18);
        s.methods[1].inputs[1] = FieldDescriptor("recipient", "address", "BNB recipient", 0);
        s.methods[1].approvals = new ApproveAction[](1);
        s.methods[1].approvals[0] = ApproveAction("taxToken", "maxTokensIn");
        s.methods[1].isWriteMethod = true;

        s.methods[2].name = "borrowBNB";
        s.methods[2].description = "Zero-liquidation 95% floor BNB loan";
        s.methods[2].inputs = new FieldDescriptor[](2);
        s.methods[2].inputs[0] = FieldDescriptor("collateralTokens", "uint256", "Collateral tokens", 18);
        s.methods[2].inputs[1] = FieldDescriptor("durationSecs", "uint256", "Term (1..365d)", 0);
        s.methods[2].approvals = new ApproveAction[](1);
        s.methods[2].approvals[0] = ApproveAction("taxToken", "collateralTokens");
        s.methods[2].isWriteMethod = true;

        s.methods[3].name = "provableFloorPrice";
        s.methods[3].description = "Monotonic floor price (1e18 BNB/token)";
        s.methods[3].outputs = new FieldDescriptor[](1);
        s.methods[3].outputs[0] = FieldDescriptor("floorPriceWei", "uint256", "Floor price", 18);
        s.methods[3].isWriteMethod = false;
    }
}
