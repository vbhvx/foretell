# Vendored packages

Packed builds of packages that aren't on a registry yet. Don't edit them here: change the source repo and repack.

| File | Source |
|---|---|
| `counterpoint-engine-0.1.0.tgz` | `vbhvx/counterpoint` at `753f021`, `packages/engine` |

To update, bump the version in the source package so npm sees a change, then:

```bash
# in a clone of https://github.com/vbhvx/counterpoint
npm ci && npm run build:engine
npm pack -w @counterpoint/engine --pack-destination <this folder>
# in this repo
npm install ./vendor/counterpoint-engine-<version>.tgz
```

Delete the old tarball afterwards. Once the packages are published, replace the `file:vendor/...` entries in `package.json` with versions and remove this folder.
