{
  schema: "orbis.release.v1",
  image: $image,
  tag: $tag,
  commit: $commit,
  digest: $digest,
  releaseChannel: (if ($tag | contains("-")) then "nightly" else "stable" end),
  updatePriority: (if $critical then "critical" else "normal" end),
  criticalThrough: (if $critical then $tag else null end),
  platforms: ["linux/amd64", "linux/arm64"],
  runtipiCompatibility: $runtipi,
  installationProtocol: "orbis.installation-state.v1",
  dataCompatibility: "orbis.data.v1",
  accountIdentifierCompatibility: "orbis.account-identifier.v1",
  migrationFingerprint: $migrations
}
