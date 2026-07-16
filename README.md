# Mesh Scope — STL/OBJ Viewer for Obsidian

View `.stl` and `.obj` 3D mesh files directly inside Obsidian. Click a mesh
file in the file explorer and it opens in its own pane, like an image would.

Fully self-contained — no internet connection required, no external
libraries. It draws directly with WebGL.

## Features
- Opens `.stl` (ASCII or binary) and `.obj` automatically when clicked
- Orbit (drag), zoom (scroll / pinch), pan (right-click drag / two-finger drag)
- Wireframe, ground grid, auto-spin, and light/dark background toggles
- Mesh stats panel: vertex count, face count, bounding-box dimensions
- Works on Obsidian desktop and mobile

## Installation (manual — this isn't in the Community Plugins store)

1. In your vault, go to `.obsidian/plugins/` (this is a hidden folder at
   the root of your vault — enable "show hidden files" if you can't see it).
2. Create a new folder inside it called `mesh-scope`.
3. Copy these three files into that folder:
   - `manifest.json`
   - `main.js`
   - `styles.css`

   Your vault should end up looking like:
   ```
   YourVault/.obsidian/plugins/mesh-scope/manifest.json
   YourVault/.obsidian/plugins/mesh-scope/main.js
   YourVault/.obsidian/plugins/mesh-scope/styles.css
   ```
4. Restart Obsidian (or reload it: Ctrl/Cmd+P → "Reload app without saving").
5. Go to **Settings → Community plugins**. If you see a "Restricted mode"
   toggle at the top, turn it off (this only needs to happen once, for any
   community/manual plugin to run).
6. Find **Mesh Scope — STL/OBJ Viewer** in the installed plugins list and
   toggle it on.
7. Click any `.stl` or `.obj` file in your vault — it'll open in the viewer.

### Mobile (Obsidian iOS/Android)
Same plugin folder structure works on mobile. Copy the vault's
`.obsidian/plugins/mesh-scope/` folder via iCloud/sync/whatever you use to
sync your vault, then enable the plugin the same way in Settings on your
phone.

## Controls
| Action | Desktop | Mobile |
|---|---|---|
| Orbit | Left-click drag | One-finger drag |
| Pan | Right-click drag / Ctrl+drag | Two-finger drag |
| Zoom | Scroll wheel | Pinch |
| Recenter | "Recenter" button | "Recenter" button |

## Notes / limitations
- OBJ materials (`.mtl`) and textures are ignored — geometry only, shown
  with a neutral shaded material. This keeps the plugin dependency-free.
- Very large meshes (multi-million triangles) may be slow, since there's
  no LOD or decimation — it renders the full mesh as-is.
- If a file fails to parse, an error message appears in the pane; the STL/OBJ
  parsers cover the standard spec but unusual/malformed exports may not load.
