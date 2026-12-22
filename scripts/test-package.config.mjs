// Per-repo values for the shared scripts/test-package.mjs smoke test.
export default {
  // Every packed tar entry must match; anything else fails before installation.
  files:
    /^package\/(?:index\.ts|src\/[\w-]+\.ts|docs\/[\w-]+\.md|docs\/images\/[\w-]+\.svg|package\.json|README\.md|CHANGELOG\.md|LICENSE|SECURITY\.md)$/,
  requiredFiles: ["README.md", "CHANGELOG.md", "LICENSE", "SECURITY.md"],
  tools: [],
  // The commands exist even without model-chain.json, so /chain can create the first chain.
  commands: ["chain", "chain-reset", "chain-status"],
};
