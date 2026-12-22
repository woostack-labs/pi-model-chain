# Installation and updates

Where to install the extension from, and how to update, pin or roll back a version.

## Install

The [README](../README.md#install) has the npm install and what it needs. You can also install from Git or a local checkout:

```sh
pi install git:github.com/woostack-labs/pi-model-chain
pi install /absolute/path/to/pi-model-chain
```

Use only one source, or Pi loads the extension twice. To switch, remove the old source first with `pi remove <source>`.

## Updates and rollback

Let Pi finish its current turn before updating, then restart Pi or run `/reload`. Each session keeps its place in its chain. The extension never updates itself.

```sh
# Update an unpinned npm installation
pi update npm:@howarewoo/pi-model-chain

# Or update all installed extension packages
pi update --extensions
```

Plain `pi update` updates Pi itself, not its extensions. For a Git installation, use the source you installed: `pi update git:github.com/woostack-labs/pi-model-chain`. An unpinned Git source follows the default branch, including unreleased commits.

To pin a version or roll back, install an exact published version or Git tag:

```sh
pi install npm:@howarewoo/pi-model-chain@0.2.0
pi install git:github.com/woostack-labs/pi-model-chain@v0.2.0
```

Pinned versions stay put when you update. Install a different version to change the pin.

The [changelog](../CHANGELOG.md) lists user-facing changes and migrations. Pi shows new entries the first time it starts after an update.
