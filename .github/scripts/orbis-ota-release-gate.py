#!/usr/bin/env python3
"""Validate installed upgrade receipts before publishing either release of a pair."""

import argparse
import hashlib
import json
import os
from pathlib import Path
import re
import subprocess
import tempfile
from zipfile import BadZipFile

from importlib.util import module_from_spec, spec_from_file_location


REPO = "twentylines/orbis"
REHEARSAL_WORKFLOW = ".github/workflows/draft-upgrade-runtime.yml"
PUBLISH_WORKFLOW = ".github/workflows/release.yml"
TAG = re.compile(r"v[0-9]{1,5}\.[0-9]{1,5}\.[0-9]{1,5}(?:-(?:beta|rc)\.[0-9]{1,8})?")
RUN = re.compile(r"[1-9][0-9]{0,19}")
SHA = re.compile(r"[a-f0-9]{40}")
SHA256 = re.compile(r"[a-f0-9]{64}")
DIGEST = re.compile(r"sha256:[a-f0-9]{64}")
PUBLIC = "public-discovery-after-enrollment"
SAME_RUNTIME = "same-runtime-updates"
SAME_RUNTIME_PUBLIC = "public-same-runtime-updates"
SAME_RUNTIME_REQUIRED = {SAME_RUNTIME, SAME_RUNTIME + "-arm64"}
STABLE_FRESH = "stable-fresh-install"
NIGHTLY_FRESH_RESTORE = "nightly-fresh-restore"
FRESH_CASES = (STABLE_FRESH, NIGHTLY_FRESH_RESTORE)
SAME_RUNTIME_CASES = (SAME_RUNTIME, SAME_RUNTIME_PUBLIC, *FRESH_CASES)
STABLE_REQUIRED = SAME_RUNTIME_REQUIRED | {STABLE_FRESH, STABLE_FRESH + "-arm64"}
STOCK_MODES = {
    "stock-412-keep": "keep",
    "stock-412-fresh": "fresh",
    "stock-412-fresh-rollback": "fresh",
}
STOCK_REQUIRED = set(STOCK_MODES) | {case + "-arm64" for case in STOCK_MODES}
STABLE_STOCK_REQUIRED = STABLE_REQUIRED | STOCK_REQUIRED
STABLE_CASE_SETS = (STABLE_REQUIRED, STABLE_STOCK_REQUIRED)
# Stable 0.9.13 and its public discovery were verified before Core publisher
# attestations. This is a one-release installer catch-up for a public target.
LEGACY_STABLE_INSTALLER_SOURCE = "ef584121caf955d8efc83e6053bf9579c2bcb269"
LEGACY_STABLE_INSTALLER_DISCOVERY_RUN = 46539117952
LEGACY_STABLE_INSTALLER_TARGET = {
    "tag": "v0.9.13",
    "publisher": 46532154243,
    "digest": "sha256:b811b7084ae99626f7fd540526de72e4c0329fd03245e65e4022bce1216c64d0",
    "assets": {
        "qualified-release-manifest.json": "sha256:7d7c3b7295b39b7f69033137cf17296a801e3dfa4279bec4d6f402b67590a76b",
        "install-orbis.py": "sha256:f5f5adc31eab5d4999685171897b82ecb0c62330098c25f1a99735244f8702f9",
        "orbis-installer-manifest.json": "sha256:91c38d3efee1027c3c5c2d6b7044a3a459fc41ba751da7bc2c9feeb75525bc42",
        "orbis-installer.tar.gz": "sha256:f8a9c01f3d88aa5c38faa2bbf1ce59dfacc70686dc60f1ec95cdb58ffe822eda",
    },
}
# Stock migration was introduced after 0.9.4. Later Stable releases
# must keep proving that path without maintaining an allowlist of tags.
STOCK_MIGRATION_MINIMUM = (0, 9, 5)
# Earlier published releases keep their original rehearsal format.
DASHBOARD_RESET_MINIMUM = (0, 9, 14)
COMPONENT_ORDER_MINIMUM = (0, 9, 14)
RELOAD_DOCUMENT_MINIMUM = (0, 9, 14)
# These signed drafts were rehearsed again with fixture-only corrections.
# Require the reviewed fixture revision for each affected release and case.
STOCK_REHEARSAL_SOURCES = {
    "cbc33b7c6e1b213a8ebb5ef35f513accb18b1929": "b0c77feac68f8e7fc211c470502910bf33ee9344",
    "b85b21a9506e820487dc5036817a051e0d3ec223": "81fed3697ee8d34f1563f9ed59b18f6b7684c0f0",
}
STOCK_ROLLBACK_REHEARSAL_SOURCES = {
    "b85b21a9506e820487dc5036817a051e0d3ec223": "7586d6815b016e35e3071fb606dcb5cebfa4e4b9",
}
ADOPTED_PROXY = "adopted-proxy-updates"
LEGACY_START = ("v0.9.1", "sha256:fcd6ddadf52d19aedc428cae04aea98f0baf4e36c12edab9a1239fa75c8248d2")
LEGACY_CASES = ("legacy-updates", "legacy-adopted-layout-updates")
LEGACY_CHECKS = ("complete", "legacyBridgeViaUpdatesVerified", "stableBridgeVerified",
                 "updatesPlanApplyVerified", "componentTerminalVerified")
KEEP_MIGRATION_CASES = ("updates-after-enrollment", "adopted-layout-updates")
INSTALLER_ASSETS = {"install-orbis.py": 1024 * 1024, "orbis-installer-manifest.json": 65536,
                    "orbis-installer.tar.gz": 64 * 1024 * 1024}
PRE_EFFECT = ("pre-effect-recovery-complete", "preEffectTerminalVerified", "componentEffectsAbsent")
SAME_RUNTIME_CHECKS = ("complete", "sameRuntimeVerified", "noSnapshotVerified", "updatesPlanApplyVerified",
                       "componentTerminalVerified", "appAndProxyUninterrupted")
CASES = {
    STABLE_FRESH: ("complete", "stableFreshInstallVerified", "privateNetworkVerified"),
    NIGHTLY_FRESH_RESTORE: ("complete", "nightlyFreshInstallVerified", "privateNetworkVerified"),
    SAME_RUNTIME: SAME_RUNTIME_CHECKS,
    SAME_RUNTIME_PUBLIC: (*SAME_RUNTIME_CHECKS, "updatesApiVerified"),
    "source-selection-recovery": PRE_EFFECT,
    "target-custody-recovery": PRE_EFFECT,
    "checkpoint-recovery": ("checkpoint-recovery-complete", "componentTerminalVerified", "originalReleaseVerified"),
    "core-commit-recovery": ("complete", "committedReconciliationVerified", "componentTerminalVerified"),
    "installed-cli-update": ("complete", "installedAppUpdateVerified", "installedAppBackupVerified",
                             "installedOperatorResetVerified"),
    "updates-after-enrollment": ("complete", "updatesPlanApplyVerified", "stableBridgeVerified", "componentTerminalVerified"),
    "adopted-layout-updates": ("complete", "adoptedLayoutUpgradeVerified", "adoptedLiveOverrideVerified", "updatesPlanApplyVerified",
                               "stableBridgeVerified", "componentTerminalVerified"),
    ADOPTED_PROXY: ("complete", "adoptedLayoutUpgradeVerified", "adoptedProxyUpgradeVerified",
                    "adoptedLiveOverrideVerified", "updatesPlanApplyVerified", "stableBridgeVerified", "componentTerminalVerified"),
    LEGACY_CASES[0]: LEGACY_CHECKS,
    LEGACY_CASES[1]: (*LEGACY_CHECKS, "adoptedLayoutUpgradeVerified"),
    PUBLIC: ("complete", "legacyQualifiedTargetHiddenVerified", "stableBridgeVerified", "updatesPlanApplyVerified",
             "updatesApiVerified", "componentTerminalVerified"),
}

# Orbis 0.9.1 needs a one-time installer upgrade before it can use Updates.
# The legacy direct cases remain available for diagnosis.
REQUIRED_CASES = (CASES.keys() - {PUBLIC, *SAME_RUNTIME_CASES, *LEGACY_CASES}) | {
    case + "-arm64" for case in KEEP_MIGRATION_CASES
}


class Refused(ValueError):
    pass


def need(condition, message):
    if not condition:
        raise Refused(message)


def release_at_least(tag, minimum):
    return (isinstance(tag, str) and TAG.fullmatch(tag) is not None
            and tuple(map(int, tag[1:].partition("-")[0].split("."))) >= minimum)


def requires_dashboard_reset(case, target_tag):
    return (case.removesuffix("-arm64") in (*FRESH_CASES, SAME_RUNTIME)
            and release_at_least(target_tag, DASHBOARD_RESET_MINIMUM))


def requires_component_order(case, target_tag):
    return case.removesuffix("-arm64") == SAME_RUNTIME and release_at_least(target_tag, COMPONENT_ORDER_MINIMUM)


def requires_reload_document(case, target_tag):
    return (case.removesuffix("-arm64") in (SAME_RUNTIME, SAME_RUNTIME_PUBLIC)
            and release_at_least(target_tag, RELOAD_DOCUMENT_MINIMUM))


def requires_legacy_responder(case, source_tag, target_tag):
    return source_tag == "v0.9.13" and requires_reload_document(case, target_tag)


def first_installed_cli(source_tag, target_tag):
    # Stable 0.9.13 shipped without the host command.
    return (source_tag, target_tag) == ("v0.9.13", "v0.9.14")


def release_assets(role):
    name = "release-manifest.json" if role == "bridge" else "qualified-release-manifest.json"
    return {name: 16 * 1024, **INSTALLER_ASSETS}


def run(*args):
    return subprocess.check_output(args, timeout=120)


def gh(*args):
    return run("gh", *args)


def rehearsal_receipt(result, environment):
    case = environment["DRAFT_UPGRADE_CASE"]
    if case == SAME_RUNTIME_PUBLIC and (
            environment.get("GITHUB_RUN_ID") == environment["DRAFT_TARGET_RUN"]
            or environment.get("GITHUB_WORKFLOW_REF", "").endswith("/installer-recovery.yml@refs/heads/main")):
        if not first_installed_cli(environment["DRAFT_BRIDGE_TAG"], environment["DRAFT_TARGET_TAG"]):
            need(result.get("publicCliVerified") is True, "The installed CLI did not offer this public release.")
        need(result.get("publicRejectionsVerified") is True, "The installed reader did not reject invalid offers.")
    phase, *requirements = CASES[case]
    architecture = environment["DRAFT_ARCHITECTURE"]
    need(architecture in {"amd64", "arm64"} and result.get("rehearsalArchitecture") == architecture,
         "The installed runner did not verify the requested architecture.")
    receipt_case = case if architecture == "amd64" else f"{case}-arm64"
    bridge_run, target_run = (int(environment[f"DRAFT_{role}_RUN"]) for role in ("BRIDGE", "TARGET"))
    bridge_tag, target_tag = (environment[f"DRAFT_{role}_TAG"] for role in ("BRIDGE", "TARGET"))
    commit = environment.get("DRAFT_RELEASE_COMMIT") or environment["GITHUB_SHA"]
    bridge_digest, target_digest = (result[f"draft{role}Digest"] for role in ("Source", "Target"))
    fresh = case in FRESH_CASES
    progress = result.get("targetProgress")
    need(
        result.get("schema") == "orbis.official-upgrade-runtime.v1"
        and result.get("passed") is True and result.get("phase") == phase
        and result.get("draftRehearsal") == case
        and result.get("draftPublisherRuns") == [bridge_run, target_run]
        and all(result.get(field) is True for field in requirements)
        and (progress is None if fresh else (
            result.get("markerChecks") == 2 and isinstance(progress, dict)
            and progress.get("boundToTerminalOperation") is True
            and type(progress.get("boundSamples")) is int and progress["boundSamples"] > 0
            and progress.get("missingSamplesBetweenBoundReads") == 0
        )),
        "Installed release evidence is incomplete.",
    )
    if case in LEGACY_CASES:
        bridge_progress = result.get("legacyBridgeProgress") or {}
        need(
            (result.get("legacyStartTag"), result.get("legacyStartDigest")) == LEGACY_START
            and bridge_progress.get("boundToTerminalOperation") is True
            and type(bridge_progress.get("boundSamples")) is int and bridge_progress["boundSamples"] > 0
            and bridge_progress.get("missingSamplesBetweenBoundReads") == 0
            and len(bridge_progress.get("operations", ())) == len(progress.get("operations", ())) == 1
            and bridge_progress["operations"] != progress["operations"],
            "Legacy Updates must finish two distinct operations from the released installation with continuous progress.",
        )
    if case in (PUBLIC, *SAME_RUNTIME_CASES):
        need(
            result.get("runtipi") == "4.12.0"
            and result.get("draftManifestAsset") == "qualified-release-manifest.json"
            and (result.get("target"), result.get("targetCommit"), result.get("targetDigest"))
            == (target_tag, commit, target_digest),
            "Installed discovery evidence does not match the qualified release.",
        )
    approval = {
        "schema": "orbis.ota-rehearsal.v1", "case": receipt_case, "commit": commit,
        "bridge": {"tag": bridge_tag, "publisher": bridge_run, "digest": bridge_digest,
                   "assets": result["draftAssetDigests"][bridge_tag]},
        "target": {"tag": target_tag, "publisher": target_run, "digest": target_digest,
                   "assets": result["draftAssetDigests"][target_tag]},
    }
    if case in SAME_RUNTIME_CASES:
        approval["sourceCommit"] = result["draftSourceCommit"]
        if not fresh:
            need(progress.get("operations") and len(progress["operations"]) == 1 and result.get("source") == bridge_tag,
                 "The same-runtime update must start from the selected published source and finish one operation.")
    if fresh and target_tag == "v0.9.4":
        need(result.get("frozenComposeOwnershipVerified") is True,
             "Orbis 0.9.4 must verify frozen Compose ownership on the installed host.")
        approval["frozenComposeOwnershipVerified"] = True
    if case == NIGHTLY_FRESH_RESTORE:
        restore = result.get("installedAppDataRestore")
        need(isinstance(restore, dict) and type(restore.get("archiveBytes")) is int and restore["archiveBytes"] > 0
             and all(restore.get(field) is True for field in
                     ("freshGeneration", "archiveRoundTrip", "httpAppData", "postgresRow", "freshInstallation")),
             "The Nightly rehearsal did not verify a clean installation and app archive restore.")
        approval["installedAppDataRestoreVerified"] = True
    if requires_dashboard_reset(case, target_tag):
        need(result.get("dashboardResetVerified") is True,
             "The installed rehearsal did not verify dashboard reset.")
        approval["dashboardResetVerified"] = True
    if requires_component_order(case, target_tag):
        need(result.get("componentOrderVerified") is True,
             "The installed rehearsal did not verify the Sentinel and Core update order.")
        approval["componentOrderVerified"] = True
    if requires_reload_document(case, target_tag):
        documents = progress.get("reloadDocuments")
        accepted = progress.get("acceptedReads")
        need(isinstance(documents, dict) and set(documents) == {"home", "updates"}
             and all(isinstance(counts, dict) and set(counts) == {"application", "maintenance", "invalid"}
                     and all(type(count) is int and count >= 0 for count in counts.values())
                     and counts["maintenance"] > 0 and counts["invalid"] == 0 for counts in documents.values())
             and isinstance(accepted, dict) and set(accepted) == {"matched", "missing"}
             and type(accepted["matched"]) is int and 0 < accepted["matched"] <= progress["boundSamples"]
             and type(accepted["missing"]) is int and accepted["missing"] == 0
             and result.get("reloadReturnVerified") is True,
             "The installed rehearsal did not verify dashboard and Updates reloads and return to Orbis.")
        approval["reloadDocumentVerified"] = True
    if requires_legacy_responder(case, bridge_tag, target_tag):
        need(progress.get("legacyResponderObserved") is True and result.get("legacyResponderRemoved") is True,
             "The installed rehearsal did not verify temporary update responder cleanup.")
        approval["legacyResponderCleanupVerified"] = True
        if first_installed_cli(bridge_tag, target_tag):
            need(result.get("installedCliCurrentVerified") is True, "The upgraded CLI did not verify the installed release.")
            approval["installedCliCurrentVerified"] = True
            need(result.get("coldTargetVerified") is True, "The target image must be absent before the upgrade.")
            approval["coldTargetVerified"] = True
        need(result.get("postOtaLocalRecoveryVerified") is True,
             "The installed rehearsal did not verify local recovery after the update.")
        approval["postOtaLocalRecoveryVerified"] = True
    if case == SAME_RUNTIME_PUBLIC and "-" not in target_tag:
        need(result.get("stableChannelVerified") is True, "The public update did not verify the Stable channel.")
        approval["stableChannelVerified"] = True
    if environment.get("DRAFT_VERIFY_CATALOGUE_UPDATE") == "true":
        need(case == SAME_RUNTIME and result.get("draftStagedTarget") is True
             and result.get("installedAppUpdateVerified") is True,
             "The signed installed catalogue update was not verified.")
    if case == "installed-cli-update":
        approval["installedOperatorResetVerified"] = True
    return validate_receipt(approval, receipt_case)


def validate_receipt(receipt, case):
    keys = {"schema", "case", "commit", "bridge", "target"}
    base_case = case.removesuffix("-arm64")
    same_runtime = base_case in SAME_RUNTIME_CASES
    target = receipt.get("target") if isinstance(receipt, dict) else None
    target_tag = target.get("tag") if isinstance(target, dict) else None
    stable = isinstance(target_tag, str) and "-" not in target_tag
    if base_case == SAME_RUNTIME_PUBLIC and stable:
        keys.add("stableChannelVerified")
        need(receipt.get("stableChannelVerified") is True, "The public receipt did not verify the Stable channel.")
    need((not stable or same_runtime) and (base_case != STABLE_FRESH or stable),
         "Stable qualification requires the Stable rehearsal set.")
    if base_case == NIGHTLY_FRESH_RESTORE:
        keys.add("installedAppDataRestoreVerified")
        need(not stable and receipt.get("installedAppDataRestoreVerified") is True,
             "The Nightly rehearsal receipt requires a prerelease and verified clean app restore.")
    if same_runtime:
        keys.add("sourceCommit")
    if base_case == STABLE_FRESH and target_tag == "v0.9.4":
        keys.add("frozenComposeOwnershipVerified")
        need(receipt.get("frozenComposeOwnershipVerified") is True,
             "The receipt did not verify frozen Compose ownership on the installed host.")
    if requires_dashboard_reset(case, target_tag):
        keys.add("dashboardResetVerified")
        need(receipt.get("dashboardResetVerified") is True,
             "The rehearsal receipt did not verify dashboard reset.")
    if requires_component_order(case, target_tag):
        keys.add("componentOrderVerified")
        need(receipt.get("componentOrderVerified") is True,
             "The rehearsal receipt did not verify the Sentinel and Core update order.")
    if requires_reload_document(case, target_tag):
        keys.add("reloadDocumentVerified")
        need(receipt.get("reloadDocumentVerified") is True, "The rehearsal receipt did not verify update document reloads.")
        bridge = receipt.get("bridge")
        if isinstance(bridge, dict) and requires_legacy_responder(case, bridge.get("tag"), target_tag):
            keys.add("legacyResponderCleanupVerified")
            need(receipt.get("legacyResponderCleanupVerified") is True,
                 "The rehearsal receipt did not verify temporary update responder cleanup.")
            if first_installed_cli(bridge.get("tag"), target_tag):
                keys.add("installedCliCurrentVerified")
                keys.add("coldTargetVerified")
                need(receipt.get("coldTargetVerified") is True, "The cold upgrade check is missing.")
                need(receipt.get("installedCliCurrentVerified") is True, "The upgraded CLI check is missing.")
            keys.add("postOtaLocalRecoveryVerified")
            need(receipt.get("postOtaLocalRecoveryVerified") is True,
                 "The rehearsal receipt did not verify local recovery after the update.")
    if case.removesuffix("-arm64") == "installed-cli-update":
        keys.add("installedOperatorResetVerified")
        need(isinstance(receipt, dict) and receipt.get("installedOperatorResetVerified") is True,
             "The installed CLI receipt did not verify operator password reset.")
    need(
        isinstance(receipt, dict) and set(receipt) == keys
        and receipt["schema"] == "orbis.ota-rehearsal.v1" and receipt["case"] == case
        and SHA.fullmatch(receipt["commit"]),
        "The rehearsal receipt has an invalid identity.",
    )
    if same_runtime:
        need(SHA.fullmatch(receipt["sourceCommit"]) and receipt["sourceCommit"] != receipt["commit"],
             "A same-runtime update must start from a distinct published source.")
    for role in ("bridge", "target"):
        item = receipt[role]
        need(
            isinstance(item, dict) and set(item) == {"tag", "publisher", "digest", "assets"}
            and TAG.fullmatch(item["tag"]) and DIGEST.fullmatch(item["digest"])
            and type(item["publisher"]) is int and RUN.fullmatch(str(item["publisher"])),
            "The rehearsal receipt has an invalid release identity.",
        )
        assets = item["assets"]
        need(isinstance(assets, dict) and assets.keys() == release_assets("target" if same_runtime else role).keys()
             and all(DIGEST.fullmatch(digest) for digest in assets.values()),
             "The rehearsal did not verify all required release assets.")
    need(
        all(receipt["bridge"][field] != receipt["target"][field] for field in ("tag", "publisher", "digest")),
        "An OTA pair must contain two distinct releases.",
    )
    return receipt


def workflow(run_id, path, published_tag=None):
    need(RUN.fullmatch(str(run_id)), "A workflow run ID is invalid.")
    state = json.loads(gh("api", f"repos/{REPO}/actions/runs/{run_id}"))
    if path == PUBLISH_WORKFLOW and published_tag and state.get("conclusion") == "failure":
        return load_publisher().promoted_release(lambda route: gh("api", route), state, state["head_sha"], run_id,
                                                 stable="-" not in published_tag, require_public=True)
    need(
        state["path"].partition("@")[0] == path and state["head_branch"] == "main"
        and state["head_repository"]["full_name"] == REPO and state["event"] == "workflow_dispatch"
        and state["status"] == "completed" and state["conclusion"] == "success"
        and type(state["run_attempt"]) is int and state["run_attempt"] >= 1,
        "The required workflow run did not pass on main.",
    )
    return state


def receipt_artifact(run_id, state, work, *, allow_staged=False):
    suffix = f"rehearsal-{run_id}-{state['run_attempt']}"
    published_name = "orbis-ota-" + suffix
    staged_name = "orbis-ota-staged-" + suffix
    names = {published_name, staged_name} if allow_staged else {published_name}
    assets = json.loads(gh("api", f"repos/{REPO}/actions/runs/{run_id}/artifacts?per_page=100"))["artifacts"]
    found = [item for item in assets if item["name"] in names]
    need(
        len(found) == 1 and found[0]["expired"] is False and 0 < found[0]["size_in_bytes"] <= 4096,
        "The exact successful rehearsal has no valid receipt.",
    )
    artifact_name = found[0]["name"]
    directory = work / str(run_id)
    directory.mkdir()
    gh("run", "download", str(run_id), "--repo", REPO, "--name", artifact_name, "--dir", str(directory))
    body = directory / "rehearsal.json"
    need(list(directory.iterdir()) == [body] and 0 < body.stat().st_size <= 4096, "Unexpected rehearsal artifact.")
    receipt = json.loads(body.read_bytes())
    if artifact_name == staged_name:
        tag = receipt["target"]["tag"]
        need(TAG.fullmatch(tag) and "-beta." in tag, "Staged receipts require a beta target.")
    return receipt


def download_receipt(run_id, case, work):
    state = workflow(run_id, REHEARSAL_WORKFLOW)
    if run_id == LEGACY_STABLE_INSTALLER_DISCOVERY_RUN:
        need(case == SAME_RUNTIME_PUBLIC and state["head_sha"] == LEGACY_STABLE_INSTALLER_SOURCE
             and state["run_attempt"] == 1,
             "The original public Stable installer discovery could not be verified.")
    # Promotion still verifies the Git tag and hosted release assets.
    return validate_receipt(receipt_artifact(run_id, state, work, allow_staged=case in SAME_RUNTIME_REQUIRED), case)


def download_stock_receipt(run_id, case, work, pair):
    state = workflow(run_id, REHEARSAL_WORKFLOW)
    validate_stock_receipt(case, pair, state, lambda: receipt_artifact(run_id, state, work))


def validate_stock_receipt(case, pair, state, fetch_receipt):
    base = case.removesuffix("-arm64")
    rollback = base == "stock-412-fresh-rollback"
    expected = STOCK_REHEARSAL_SOURCES.get(pair["commit"], pair["commit"])
    if rollback:
        expected = STOCK_ROLLBACK_REHEARSAL_SOURCES.get(pair["commit"], expected)
    need(state["head_sha"] == expected, "The stock rehearsal used different candidate source.")
    receipt = fetch_receipt()
    architecture = "amd64" if base == case else "arm64"
    mode = STOCK_MODES[base]
    keys = {"schema", "mode", "architecture", "layout", "outcome", "upstream", "target"}
    if rollback:
        keys.add("interruptedIntentSha256")
    need(
        isinstance(receipt, dict) and set(receipt) == keys
        and receipt["schema"] == "orbis.stock-adoption-rehearsal.v1"
        and (receipt["mode"], receipt["architecture"], receipt["layout"], receipt["outcome"])
        == (mode, architecture, "stock-private" if mode == "keep" else "shared-enrolled",
            "original-restored" if rollback else "orbis-installed")
        and (not rollback or (isinstance(receipt["interruptedIntentSha256"], str)
                              and SHA256.fullmatch(receipt["interruptedIntentSha256"])))
        and receipt["target"] == {"commit": pair["commit"], **pair["target"]},
        "The stock rehearsal did not verify the requested case and exact release.",
    )
    upstream = receipt["upstream"]
    need(
        isinstance(upstream, dict) and set(upstream) == {"tag", "imageIndex", "cliSha256"}
        and upstream["tag"] == "v4.12.0"
        and isinstance(upstream["imageIndex"], str) and DIGEST.fullmatch(upstream["imageIndex"])
        and isinstance(upstream["cliSha256"], str) and SHA256.fullmatch(upstream["cliSha256"]),
        "The stock rehearsal did not verify the upstream Runtipi release.",
    )


def chosen_pair(case_runs, public_run, work):
    need(isinstance(case_runs, dict) and case_runs.keys() in (REQUIRED_CASES, SAME_RUNTIME_REQUIRED, *STABLE_CASE_SETS),
         "Supply one passing run for each required rehearsal.")
    cases = case_runs.keys()
    public_case = PUBLIC if cases == REQUIRED_CASES else SAME_RUNTIME_PUBLIC
    runs = list(case_runs.values())
    need(
        all(type(value) is int and RUN.fullmatch(str(value)) for value in runs) and len(set(runs)) == len(cases),
        "Each required rehearsal must use a distinct workflow run.",
    )
    need(public_run is None or public_run not in runs, "The public rehearsal must be a separate run.")
    receipts = [download_receipt(case_runs[case], case, work) for case in sorted(cases - STOCK_REQUIRED)]
    if public_run is not None:
        receipts.append(download_receipt(public_run, public_case, work))
    pair = validate_pair(receipts, cases)
    for case in sorted(cases & STOCK_REQUIRED):
        download_stock_receipt(case_runs[case], case, work, pair)
    return pair


def validate_pair(receipts, cases):
    for item in receipts:
        item.pop("case")
        item.pop("installedOperatorResetVerified", None)
        item.pop("stableChannelVerified", None)
        item.pop("frozenComposeOwnershipVerified", None)
        item.pop("dashboardResetVerified", None)
        item.pop("componentOrderVerified", None)
        item.pop("reloadDocumentVerified", None)
        item.pop("legacyResponderCleanupVerified", None)
        item.pop("postOtaLocalRecoveryVerified", None)
        item.pop("coldTargetVerified", None)
        item.pop("installedCliCurrentVerified", None)
    pair = receipts[0]
    need(("-" not in pair["target"]["tag"]) == (cases in STABLE_CASE_SETS),
         "Stable promotion requires fresh install and update evidence on both architectures.")
    need(all(item == pair for item in receipts), "Rehearsal receipts refer to different release pairs.")
    target_tag = pair["target"]["tag"]
    stock_required = (
        "-" not in target_tag
        and tuple(int(part) for part in target_tag[1:].split(".")) >= STOCK_MIGRATION_MINIMUM
    )
    need(
        stock_required == (cases == STABLE_STOCK_REQUIRED),
        "Stock migration promotion requires native stock Keep, Fresh and rollback on both architectures.",
    )
    return pair


def load_script(name):
    spec = spec_from_file_location(name.replace("-", "_"), Path(__file__).resolve().parents[2] / "scripts" / f"{name}.py")
    module = module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


require_ancestor = load_script("orbis-release-watermark").require_ancestor


def load_publisher():
    spec = spec_from_file_location("orbis_core_publisher", Path(__file__).with_name("orbis-core-publisher.py"))
    verifier = module_from_spec(spec)
    spec.loader.exec_module(verifier)
    return verifier


def verify_next_beta_publication(tag):
    metadata = load_script("orbis-release-metadata")
    pages = json.loads(gh("api", "--paginate", "--slurp", f"repos/{REPO}/releases?per_page=100"))
    need(isinstance(pages, list) and pages and all(isinstance(page, list) for page in pages),
         "The release catalogue could not be verified.")
    try:
        metadata.verify_beta_sequence(tag, [entry for page in pages for entry in page])
    except ValueError as error:
        raise Refused(str(error)) from None


def verify_public_sentinel(commit, reader):
    failure = "The pinned Sentinel package and signature must be publicly available before publishing Orbis."
    try:
        source = run("git", "show", f"{commit}:scripts/orbis-sentinel-install.py")
        selected = load_script("orbis-host-upgrade-target").sentinel_identity(source)["release"]
        version = selected["version"]
        filename = f"orbis-sentinel-{version}.tar.gz"
        url = f"https://github.com/twentylines/orbis-sentinel/releases/download/v{version}/{filename}"
        package, _ = reader.read_url(url, 72 * 1024 * 1024)
        signature = reader.read_json(url + ".sigstore.json", 4 * 1024 * 1024)
    except (OSError, ValueError, subprocess.SubprocessError):
        raise Refused(failure) from None
    need(hashlib.sha256(package).hexdigest() == selected["sha256"]
         and isinstance(signature, dict) and bool(signature.get("verificationMaterial"))
         and isinstance(signature.get("dsseEnvelope"), dict) and bool(signature["dsseEnvelope"].get("payload")), failure)


def release(identity, commit, base, expected_draft, directory, reader, *, require_attestation=False, active=None):
    tag = identity["tag"]
    publication = active or workflow(identity["publisher"], PUBLISH_WORKFLOW, None if expected_draft else tag)
    need(publication["head_sha"] == commit, "The publisher source changed.")
    need(reader.git_tag_commit(tag) == commit, "The release tag source changed.")
    metadata = json.loads(gh("release", "view", tag, "--repo", REPO, "--json", "tagName,isDraft,isPrerelease,assets"))
    manifest = "release-manifest.json" if base == "4.10.1" else "qualified-release-manifest.json"
    limits = release_assets("bridge" if base == "4.10.1" else "target")
    assets = {entry["name"]: entry for entry in metadata["assets"]}
    draft = metadata["isDraft"]
    need(
        metadata["tagName"] == tag
        and metadata["isPrerelease"] is ("-" in tag)
        and type(draft) is bool and (expected_draft is None or draft is expected_draft)
        and len(metadata["assets"]) == len(limits) and assets.keys() == limits.keys()
        and all(type(entry["size"]) is int and 0 < entry["size"] <= limits[name]
                and entry["digest"] == identity["assets"][name] for name, entry in assets.items()),
        "The candidate visibility or release assets changed.",
    )
    path = directory / manifest
    directory.mkdir()
    gh("release", "download", tag, "--repo", REPO, "--dir", str(directory), "--pattern", manifest)
    core = path.read_bytes()
    entry = assets[manifest]
    need(len(core) == entry["size"] and "sha256:" + hashlib.sha256(core).hexdigest() == entry["digest"],
         "The Core manifest does not match the installed rehearsals.")
    value = reader.PLAN.validate_manifest(json.loads(core))
    need(
        (value["tag"], value["commit"], value["digest"], value["runtipiCompatibility"], value["image"])
        == (tag, commit, identity["digest"], base, f"ghcr.io/{REPO}"),
        "The release manifest does not match the installed rehearsals.",
    )
    if require_attestation:
        verifier = load_publisher()
        expected = {name: {"sha256": digest.removeprefix("sha256:")} for name, digest in identity["assets"].items()}
        try:
            verifier.verify_published(path, expected, commit, str(identity["publisher"]), publication)
        except (KeyError, OSError, TypeError, ValueError, subprocess.SubprocessError):
            raise Refused("Core publisher attestation could not be verified for the qualified assets.") from None
    if not draft:
        checked = reader.check(tag)
        need((checked["commit"], checked["image"], checked["runtipiCompatibility"], checked.get("installationProtocol"))
             == (commit, f"ghcr.io/{REPO}@{identity['digest']}", base, value.get("installationProtocol")),
             "Public release readback does not match qualification.")
    return draft


def prepare_staged_draft(case_runs, tag, commit, assets, output, work):
    need(os.environ.get("GITHUB_REPOSITORY") == REPO and os.environ.get("GITHUB_REF") == "refs/heads/main"
         and os.environ.get("GITHUB_SHA") == commit and SHA.fullmatch(commit)
         and TAG.fullmatch(tag) and "-beta." in tag,
         "Staged beta attachment requires the exact release source on main.")
    need(isinstance(case_runs, dict) and case_runs.keys() == SAME_RUNTIME_REQUIRED,
         "Use one passing staged upgrade rehearsal for each supported architecture.")
    need(run("git", "rev-parse", "HEAD").decode().strip() == commit, "The release checkout changed.")
    pair = chosen_pair(case_runs, None, work)
    target = pair["target"]
    need(pair["commit"] == commit and target["tag"] == tag,
         "The upgrade rehearsals selected another source or version.")
    reader = load_script("orbis-release-check")
    require_ancestor(pair["sourceCommit"], commit, run)
    release(pair["bridge"], pair["sourceCommit"], "4.12.0", False, work / "bridge", reader)
    need(reader.PLAN.POLICY.version_order(pair["bridge"]["tag"], tag) == -1,
         "The staged beta must follow its verified predecessor.")

    publication = workflow(target["publisher"], PUBLISH_WORKFLOW)
    need(publication["head_sha"] == commit, "The signed staging publisher used another source.")
    publisher = load_publisher()
    assets.mkdir(mode=0o700)

    def fetch(route, limit):
        body = gh("api", route)
        need(len(body) <= limit, "The signed artifact exceeded its allowed size.")
        return body

    received = publisher.rehearsal_assets(fetch, assets, commit, target["publisher"], publication)
    need({item["name"]: item["digest"] for item in received} == target["assets"],
         "The signed staging files differ from the installed rehearsal receipts.")
    manifest = reader.PLAN.validate_manifest(json.loads((assets / publisher.STAGED_MANIFEST).read_bytes()))
    need((manifest["tag"], manifest["commit"], manifest["digest"], manifest["image"], manifest["runtipiCompatibility"])
         == (tag, commit, target["digest"], f"ghcr.io/{REPO}", "4.12.0"),
         "The signed Core manifest differs from the installed rehearsal receipts.")
    with output.open("a") as stream:
        stream.write(f"digest={target['digest']}\n")


def promote(case_runs, public_run, output, directory, installer_approval=None):
    need(os.environ.get("GITHUB_REPOSITORY") == REPO and os.environ.get("GITHUB_REF") == "refs/heads/main",
         "OTA rollout requires the canonical main branch.")
    pair = chosen_pair(case_runs, public_run, directory)
    commit = pair["commit"]
    current = os.environ["GITHUB_SHA"]
    need(SHA.fullmatch(current) and run("git", "rev-parse", "HEAD").decode().strip() == current,
         "The release gate checkout changed.")
    run("git", "merge-base", "--is-ancestor", commit, current)
    bridge, target = pair["bridge"], pair["target"]
    reader = load_script("orbis-release-check")
    # The release selected for this phase may already be public if the previous
    # run lost the publication reply or stopped before dispatching the next job.
    # The companion release must still be in the visibility required by this phase.
    first_phase = public_run is None
    same_runtime = case_runs.keys() in (SAME_RUNTIME_REQUIRED, *STABLE_CASE_SETS)
    stable_target = "-" not in target["tag"]
    public_case = SAME_RUNTIME_PUBLIC if same_runtime else PUBLIC
    if same_runtime:
        source_commit = pair["sourceCommit"]
        require_ancestor(source_commit, commit, run)
        release(bridge, source_commit, "4.12.0", False, directory / "bridge", reader)
        bridge_draft = False
    else:
        bridge_draft = release(bridge, commit, "4.10.1", True if first_phase else None, directory / "bridge",
                               reader, require_attestation=True)
    policy = reader.PLAN.POLICY
    legacy_installer_finalization = (
        installer_approval is not None and public_run == LEGACY_STABLE_INSTALLER_DISCOVERY_RUN
        and case_runs.keys() == STABLE_STOCK_REQUIRED and commit == LEGACY_STABLE_INSTALLER_SOURCE
        and target == LEGACY_STABLE_INSTALLER_TARGET and not policy.require_signature(target["tag"], policy.version_order)
    )
    target_draft = release(target, commit, "4.12.0", None if first_phase else False, directory / "target",
                           reader, require_attestation=not legacy_installer_finalization)
    if same_runtime and target_draft and release_at_least(target["tag"], COMPONENT_ORDER_MINIMUM):
        verify_public_sentinel(commit, reader)
    need(reader.PLAN.POLICY.version_order(bridge["tag"], target["tag"]) == -1, "The bridge must precede the target.")
    need(json.loads(gh("api", f"repos/{REPO}/git/ref/heads/main"))["object"]["sha"] == current,
         "Main changed while the OTA qualifications were being checked.")
    identity, still_draft = (target, target_draft) if first_phase or same_runtime else (bridge, bridge_draft)
    if stable_target:
        latest = json.loads(gh("api", f"repos/{REPO}/releases/latest"))["tag_name"]
        need(TAG.fullmatch(latest) and "-" not in latest
             and reader.PLAN.POLICY.version_order(latest, target["tag"]) in (-1, 0),
             "A newer Stable release is already published.")
        if not still_draft:
            need(latest == target["tag"], "The verified target is no longer the public Stable release.")
    if still_draft:
        if same_runtime and "-beta." in identity["tag"]:
            verify_next_beta_publication(identity["tag"])
        flags = ("--prerelease=false", "--latest=true") if stable_target else ("--prerelease", "--latest=false")
        gh("release", "edit", identity["tag"], "--repo", REPO, "--draft=false", *flags)
    if not first_phase and installer_approval is not None:
        with installer_approval.open("x") as stream:
            json.dump({"schema": "orbis.installer-qualified-approval.v1", "tag": target["tag"],
                       "commit": commit, "digest": target["digest"]}, stream)
    with output.open("a") as stream:
        stream.write(f"bridge_tag={bridge['tag']}\nbridge_run={bridge['publisher']}\n"
                     f"target_tag={target['tag']}\ntarget_run={target['publisher']}\nrelease_commit={commit}\n"
                     f"public_case={public_case}\n")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    modes = parser.add_subparsers(dest="mode", required=True)
    seal = modes.add_parser("seal")
    seal.add_argument("result", type=Path)
    seal.add_argument("receipt", type=Path)
    dispatch = modes.add_parser("promote")
    dispatch.add_argument("--case-runs", required=True)
    dispatch.add_argument("--public-run", type=int)
    dispatch.add_argument("--output", type=Path, required=True)
    dispatch.add_argument("--installer-approval", type=Path)
    staged = modes.add_parser("prepare-staged-draft")
    staged.add_argument("--case-runs", required=True)
    staged.add_argument("--tag", required=True)
    staged.add_argument("--commit", required=True)
    staged.add_argument("--assets", type=Path, required=True)
    staged.add_argument("--output", type=Path, required=True)
    args = parser.parse_args()
    if args.mode == "seal":
        approval = rehearsal_receipt(json.loads(args.result.read_bytes()), os.environ)
        with args.receipt.open("x") as output:
            json.dump(approval, output, sort_keys=True)
    else:
        with tempfile.TemporaryDirectory(prefix=".orbis-ota-rollout-", dir=Path.cwd()) as work:
            if args.mode == "prepare-staged-draft":
                prepare_staged_draft(json.loads(args.case_runs), args.tag, args.commit, args.assets, args.output, Path(work))
            else:
                promote(json.loads(args.case_runs), args.public_run, args.output, Path(work), args.installer_approval)


if __name__ == "__main__":
    try:
        main()
    except Refused as exc:
        raise SystemExit(str(exc)) from None
    except (KeyError, OSError, ValueError, TypeError, BadZipFile, subprocess.SubprocessError) as exc:
        raise SystemExit(f"OTA release verification refused ({type(exc).__name__}).") from None
