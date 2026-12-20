# [Discord Phoenix Patcher](https://discord-phoenix-patcher.vendicated.workers.dev/)

A tool to get a working Discord Phoenix build for both desktop and Android platforms.

It downloads Phoenix from Discord's server, then applies a patch to remove the account access gate. The Phoenix build is otherwise identical to the official Discord release, apart from a small compatibility provider that restores Android rich presence (Discord's RPC service still reads a cache the Phoenix client no longer fills on fresh installs).

## Website

You can use the live instance at https://discord-phoenix-patcher.vendicated.workers.dev/

Or run it yourself with

```sh
pnpm dev
```

## Run the patcher locally

1. Install [Node.js](https://nodejs.org/en/download) 24 or newer.
2. Download the [source code](https://github.com/Vendicated/DiscordPhoenixPatcher/archive/refs/heads/main.zip) and extract it.
3. Open a terminal in the extracted folder.

### Building for Desktop

Run the following command. Once done, it will print the folder containing the built app. Move this to a place you can remember, but keep all files together! Open the app by running the appropriate executable for your platform.

```sh
node scripts/patchDesktop.ts
```

The desktop patcher enables Experiments in Settings by default. Uncheck the option on the website or pass `--no-experiments` in the CLI to skip it. If the Experiments patch fails, the build continues and shows a warning.

| Platform | Executable inside the output directory |
| -------- | -------------------------------------- |
| Linux    | `DiscordDevelopment`                   |
| macOS    | `Discord Development.app`              |
| Windows  | `DiscordDevelopment.exe`               |

To patch an already downloaded `full.distro` instead of downloading it again (works offline):

```sh
node scripts/patchDesktop.ts --input full.distro --sha256 sha256-... --output discord-phoenix
```

### Themes

Phoenix draws its UI natively, so CSS themes can't run in it. `--theme` instead copies a Discord theme's colour variables (like `--background-base-low`) into Phoenix's built-in Dark theme. Pass a file or URL; `@import` rules are followed. Selectors, layout tweaks and hidden elements are ignored.

```sh
node scripts/patchDesktop.ts --theme https://raw.githubusercontent.com/catppuccin/discord/refs/heads/main/themes/macchiato.theme.css
```

Select the Ash theme in Phoenix's Appearance settings to see it.

`--circle-icons` makes server icons round again, like the old guild bar, instead of Phoenix's squircles.

### Enabling Experiments

You can also just enable experiments without patching the gate. This is useful if you already have Phoenix access and just want to enable Experiments.

```sh
node scripts/patchExperimentSettings.ts ./DiscordPhoenix.AppImage ./output
```

### Building for Android

Run the following command. Adjust the architecture, density, package name, and output file as needed.

```sh
node scripts/patchAndroid.ts --architecture arm64_v8a --density xxhdpi --language en --package com.discord.phoenix --output phoenix.apk
```
