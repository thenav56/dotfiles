# Stock Herdr mods (merge base)

Untouched copies of the shipped mods our `*-nav` clones were made from, so a newer
Herdr can be merged in without losing local changes. Not linked into
`~/.config/herdr-app` (install.conf.yaml links only `mods/*`, `layouts/*.json`, `keys.json`).
`gpui-kit.d.ts` is left out (generated, ~800K).

| Clone (`mods/`)   | Stock mod    | Base here   |
|-------------------|--------------|-------------|
| `sheet-side-nav`  | `sheet-side` | `0.1.20/`   |
| `sheet-pane-nav`  | `sheet-pane` | `0.1.20/`   |
| `sheet-tabs-nav`  | `sheet-tabs` | `0.1.20/`   |

What each clone changed is listed in the header comment of each changed file;
`mods/<clone>/mod.json` `cloned_from` names the base version.

## Rebasing on a new Herdr version

```sh
V=0.1.21  # the new version (Herdr.app's CFBundleShortVersionString)
# 1. Snapshot the new stock mods next to the old base.
for m in sheet-side sheet-pane sheet-tabs; do
  rsync -a --exclude gpui-kit.d.ts ~/.config/herdr-app/mods/$m/ upstream/$V/$m/
done
# 2. Our changes since the old base:
diff -ru upstream/0.1.20/sheet-side mods/sheet-side-nav
# 3. Three-way merge each file (ours, old base, new stock); fix conflicts.
git merge-file mods/sheet-side-nav/spaces.js upstream/0.1.20/sheet-side/spaces.js upstream/$V/sheet-side/spaces.js
# 4. Bump cloned_from.version in mods/<clone>/mod.json; drop the old base once merged.
```

Files only in the clone (e.g. `sheet-side-nav/machine-icons.js`) are ours entirely.
