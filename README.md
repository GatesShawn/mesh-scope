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
- Auto-generates a companion Markdown note per mesh with computed stats +
  blank fields for your own tags — built for use with Obsidian Bases
- One-click vault-wide scan to backfill notes for a library you already have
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

## Companion metadata notes (for Obsidian Bases)

STL and OBJ files don't carry much embedded metadata — basically none, in
STL's case. So to make your mesh library filterable/sortable in an Obsidian
Base, this plugin can auto-generate a small Markdown note next to each mesh
with computed stats in the frontmatter, plus blank fields for your own
tags.

This is **on by default**. It never overwrites an existing note — if one's
already there, it's left alone. There's also a **Note** button in the
viewer's toolbar (shows "Note +" if none exists yet, "Note ✓" if it does)
to create/open one on demand, and a settings toggle to turn auto-creation
off if you'd rather add notes manually.

The note is created at `<mesh's folder>/<mesh filename>.md` by default
(e.g. `Bakery.stl` → `Bakery.stl.md`, right next to it) — or in a folder of
your choice, set via **Settings → Mesh Scope → Notes folder**.

### Bulk-scanning an existing library

If you've already got a vault full of STLs and don't want to open each one
by hand, use **Settings → Mesh Scope**, which has three scan buttons:
**Scan .stl**, **Scan .obj**, and **Scan both**. The same three exist as
command-palette commands (Ctrl/Cmd+P) if you prefer that. They're kept
separate on purpose — STL and OBJ are parsed by completely different code,
so if one format is giving you trouble (a stubborn file, a crash), you can
scan the other independently rather than being blocked entirely.

This walks every `.stl`/`.obj` file in the vault, skips any that already
have a companion note, and creates one for the rest — parsing just enough
of each file to get counts and dimensions (it skips the normal-vector
calculation used for rendering, since a bulk scan only needs metadata, not
a 3D view). A progress notice tracks which file it's on, and a summary
appears when it's done (created / already existed / failed).

The scan is safe to interrupt or re-run: it always checks for an existing
note before creating one, so restarting a scan (after a crash, or just
closing Obsidian midway) picks up where it left off instead of redoing
finished files.

**On very large libraries:** the scan yields briefly between files (and
takes a longer pause every 25) so Obsidian's own file-indexing and garbage
collection can keep up — running thousands of file reads back-to-back with
no breathing room can crash the app on its own.

There are also two independent safety caps, applied identically in both the
scan and the interactive viewer, since a crash can come from either
direction — a huge file, or a small file that decodes into an enormous
mesh:

- **Settings → Mesh Scope → Max file size to auto-parse** (200 MB by
  default) — files bigger than this on disk are never read into memory at
  all. In the scan they get a stub note; in the viewer, opening one shows a
  message instead of attempting it.
- **Settings → Mesh Scope → Max triangle count** (5,000,000 by default) —
  enforced *while* parsing, checked incrementally as the file is read
  rather than after building any large intermediate structure, so a mesh
  that crosses this gets stopped as early as possible. This one matters
  even for files well under the size limit: text-based OBJ is not a
  compact format, so a fairly modest file size can still decode into tens
  of millions of vertices. It also guards against corrupt/malformed data —
  a single face line with an absurd number of vertices, for instance, is
  rejected outright rather than processed.

Either cap can be raised in settings if your machine can comfortably handle
bigger files — they exist to fail safely by default, not to be a hard
ceiling on what the plugin can do.

Either cap produces a lightweight stub note (filename, size, format —
no computed stats) rather than failing the whole scan. Opening a stubbed
file in the viewer later will try a full parse again (still subject to the
triangle cap) and fill in real stats if it succeeds.

### Example generated note

```yaml
---
model: "[[Terrain/Bakery.stl]]"
format: STL
vertex_count: 48210
face_count: 16070
dim_x: 42.500
dim_y: 38.120
dim_z: 55.900
file_size_kb: 812.4
date_added: 2026-07-19
kit: ""
categories: []
status: unbuilt
scale: ""
material: ""
source: ""
tags:
  - mesh
related_models: []
notes: ""
---

# Bakery

Model: [[Terrain/Bakery.stl]]
```

- `model`, `format`, `vertex_count`, `face_count`, `dim_x/y/z`,
  `file_size_kb`, `date_added` are computed automatically from the mesh —
  edit them if you like, but they won't be recalculated on later opens.
- `kit`, `status`, `scale`, `material`, `source`, `tags`, `notes` are blank
  placeholders for you to fill in however's useful — faction, print status,
  source website, license, whatever fits your vault.
- `categories` is a list, since a model can reasonably fit more than one
  (e.g. `["terrain", "medieval", "papercraft"]`).
- `related_models` is a list of links to other companion notes — useful for
  a kit made of several separate files (e.g. the Bakery's roof and base as
  separate STLs), or reference for similar/alternate models.
- Note: STL/OBJ don't encode real-world units, so `dim_x/y/z` are just
  whatever units the model was authored in (usually mm, if it came from a
  3D-printing source).

### Example Base

Point a Base at your notes folder and build columns/filters off these
properties:

```yaml
filters:
  and:
    - file.hasTag("mesh")
formulas:
  volume_estimate: "dim_x * dim_y * dim_z"
views:
  - type: table
    name: "All models"
    order:
      - file.name
      - kit
      - categories
      - status
      - vertex_count
      - dim_x
      - dim_y
      - dim_z
      - related_models
  - type: cards
    name: "Unbuilt"
    filters:
      and:
        - 'status == "unbuilt"'
    order:
      - file.name
      - kit
      - scale
```

Clicking the `model` link in a row opens the mesh straight in this plugin's
viewer.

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
