# Security policy

## Reporting a vulnerability

Please report suspected security vulnerabilities privately through
[GitHub's vulnerability reporting form](https://github.com/woostack-labs/pi-model-chain/security/advisories/new).
Do not disclose vulnerabilities, credentials, or sensitive reproduction details in public
issues or pull requests.

Include the affected version, reproduction steps, and potential impact. Remove API keys,
tokens, personal data, and private repository content from logs and examples.

## Supported versions

Security fixes target the latest published release. Please upgrade to the latest release
before reporting a problem, when possible.

## Trust boundaries

This extension runs inside Pi with Pi's operating-system permissions and routes the main
session's model requests. Review the source before installing it, and only run it with
configuration you control. Chains come only from `model-chain.json` in the Pi agent
directory; project files cannot add or change them. A trusted project's
`.pi/model-chain.json`, the `PI_MODEL_CHAIN_FALLBACKS` variable and the `--model-fallback`
flag can set [fallbacks](docs/configuration.md#overrides-per-project-and-per-process), and
so add destinations. Trust a project only if you accept that.

Do not put credentials in `model-chain.json`: unknown fields, including secret-like fields,
are rejected, and authentication stays with Pi's own logins. The `/chain` manager writes only
that file, readable only by you.

## Destinations

Listing a provider in a chain or a fallback authorizes sending the conversation, including
tool results, to that provider. The extension never picks a destination from your credentials
or the model catalogue, and it checks every one against the session's model and effort scopes.
Review every destination for the sensitivity of your work.

Session files contain the conversation, failed drafts, raw provider errors and routing state.
Protect them like other Pi session storage. See [recovery and safety](docs/recovery.md) for
what is retried, what later models see, and cost.
