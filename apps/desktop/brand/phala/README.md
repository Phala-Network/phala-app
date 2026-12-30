# Phala brand sources

Source artwork for the committed icons, tray icon and installer images (see
"Branding" in [the desktop README](../../README.md#branding)).

| File | Use |
| --- | --- |
| `icon/app-icon.png` | 1024 px app icon with the desktop canvas margin; input of `tauri icon` |
| `icon/default.png`, `icon/dark.png` | Light and dark appearance exports. NSH uses `default.png` for the Web favicon, touch icon and manifest icons. The renderer's `app-icon-light.png` and `app-icon-dark.png` are 256 px copies. |
| `icon/foreground.svg` | The mark in `src-tauri/icons/AppIcon.icon`, in `phone/icon/*.png` (at 3.15 times its size on lime for iPhone, which wants a square without transparency, and at 2.1 times for Android, whose launchers cut the outer third away) and in `assets/tray/{protected,unprotected}.svg`, at full or 55% opacity. NSH supplies the system text color. The Linux PNG variants use a white or #8A8A8A mark on a black disc. |
| `product-wordmark-light.svg` | Wordmark in the NSIS and DMG installer images |

The mark and its colors, lime `#CDFA50` and ink `#1E2119`, are Phala's own logo.
The Icon Composer project keeps the canvas, scale, glass edge and shadow of the
earlier icon. Translucency is off because it tints the mark away from the brand
colors.

`default.png` and `dark.png` are exported on macOS with Icon Composer's tool:

```bash
"$(xcode-select -p)/../Applications/Icon Composer.app/Contents/Executables/ictool" \
  "$PWD/src-tauri/icons/AppIcon.icon" --export-image --output-file default.png \
  --platform iOS --rendition Default --width 1024 --height 1024 --scale 1
```
