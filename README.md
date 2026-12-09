# AWBRN

[mise](https://mise.jdx.dev/) required to setup dev environment.

```cmd
git submodule init
git submodule update
mise run assets
mise run desktop
```

The texture sheets under `assets/textures` are built, not checked in: run
`mise run assets` again after pulling changes to `crates/xtask-assets`. A sheet
missing from an older build fails the web build and draws nothing on desktop.

Drop replay onto window (eg: `assets/replays`)

Deploying the web app: see [web/DEPLOY.md](web/DEPLOY.md).
