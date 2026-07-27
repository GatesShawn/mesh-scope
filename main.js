'use strict';

const { Plugin, FileView, PluginSettingTab, Setting, Notice } = require('obsidian');

const VIEW_TYPE = 'mesh-scope-view';

const DEFAULT_SETTINGS = {
  autoCreateNote: true,
  notesFolder: '', // blank = same folder as the mesh file
  maxScanFileSizeMB: 200, // files larger than this get a stub note during a vault scan, not a full parse
  maxTriangleCount: 5000000 // hard cap enforced *during* parsing, before the big final allocation happens
};

/* Thrown when a mesh's triangle count crosses maxTriangleCount partway
   through parsing. Parsing stops immediately — we deliberately never reach
   the point of allocating the final typed arrays for an oversized mesh,
   since a genuine out-of-memory crash can't be caught by try/catch. This
   error can. */
class MeshTooComplexError extends Error {}

/* ================= vec3 / mat4 helpers ================= */

function v3sub(a, b) { return [a[0]-b[0], a[1]-b[1], a[2]-b[2]]; }
function v3add(a, b) { return [a[0]+b[0], a[1]+b[1], a[2]+b[2]]; }
function v3scale(a, s) { return [a[0]*s, a[1]*s, a[2]*s]; }
function v3cross(a, b) {
  return [a[1]*b[2]-a[2]*b[1], a[2]*b[0]-a[0]*b[2], a[0]*b[1]-a[1]*b[0]];
}
function v3dot(a, b) { return a[0]*b[0] + a[1]*b[1] + a[2]*b[2]; }
function v3len(a) { return Math.sqrt(v3dot(a, a)); }
function v3norm(a) { const l = v3len(a) || 1; return [a[0]/l, a[1]/l, a[2]/l]; }

function mat4Perspective(fovy, aspect, near, far) {
  const f = 1 / Math.tan(fovy / 2);
  const out = new Float32Array(16);
  out[0] = f / aspect;
  out[5] = f;
  out[10] = (far + near) / (near - far);
  out[11] = -1;
  out[14] = (2 * far * near) / (near - far);
  return out;
}

function mat4LookAt(eye, target, up) {
  const zAxis = v3norm(v3sub(eye, target));
  const xAxis = v3norm(v3cross(up, zAxis));
  const yAxis = v3cross(zAxis, xAxis);
  const out = new Float32Array(16);
  out[0]=xAxis[0]; out[4]=xAxis[1]; out[8]=xAxis[2];  out[12]=-v3dot(xAxis,eye);
  out[1]=yAxis[0]; out[5]=yAxis[1]; out[9]=yAxis[2];  out[13]=-v3dot(yAxis,eye);
  out[2]=zAxis[0]; out[6]=zAxis[1]; out[10]=zAxis[2]; out[14]=-v3dot(zAxis,eye);
  out[3]=0; out[7]=0; out[11]=0; out[15]=1;
  return out;
}

function mat4Multiply(a, b) {
  const out = new Float32Array(16);
  for (let col = 0; col < 4; col++) {
    for (let row = 0; row < 4; row++) {
      let sum = 0;
      for (let k = 0; k < 4; k++) sum += a[k*4+row] * b[col*4+k];
      out[col*4+row] = sum;
    }
  }
  return out;
}

function normalMat3FromView(view) {
  // View matrix has an orthonormal rotation part (no scale/shear), so the
  // upper 3x3 can be used directly to transform normals — no inverse-transpose needed.
  return new Float32Array([
    view[0], view[1], view[2],
    view[4], view[5], view[6],
    view[8], view[9], view[10]
  ]);
}

/* ================= STL / OBJ parsers ================= */
/* Both return { positions: Float32Array, normals: Float32Array } — non-indexed
   triangle soup, positions already centered at the origin. */

function computeFlatNormals(positions) {
  const normals = new Float32Array(positions.length);
  for (let i = 0; i < positions.length; i += 9) {
    const p0 = [positions[i], positions[i+1], positions[i+2]];
    const p1 = [positions[i+3], positions[i+4], positions[i+5]];
    const p2 = [positions[i+6], positions[i+7], positions[i+8]];
    const n = v3norm(v3cross(v3sub(p1, p0), v3sub(p2, p0)));
    for (let v = 0; v < 3; v++) {
      normals[i + v*3] = n[0];
      normals[i + v*3 + 1] = n[1];
      normals[i + v*3 + 2] = n[2];
    }
  }
  return normals;
}

function parseSTL(buffer, opts) {
  opts = opts || {};
  function isBinary(buf) {
    if (buf.byteLength < 84) return false;
    const reader = new DataView(buf);
    const faces = reader.getUint32(80, true);
    if (80 + 4 + faces * 50 === buf.byteLength) return true;
    const head = new Uint8Array(buf, 0, Math.min(5, buf.byteLength));
    let s = '';
    for (let i = 0; i < head.length; i++) s += String.fromCharCode(head[i]);
    return s.toLowerCase() !== 'solid';
  }

  let positions;
  if (isBinary(buffer)) {
    const reader = new DataView(buffer);
    const faces = reader.getUint32(80, true);
    if (opts.maxTriangles && faces > opts.maxTriangles) {
      throw new MeshTooComplexError('STL declares ' + faces.toLocaleString() + ' triangles, over the ' + opts.maxTriangles.toLocaleString() + ' limit.');
    }
    positions = new Float32Array(faces * 9);
    let offset = 84;
    for (let f = 0; f < faces; f++) {
      offset += 12; // skip stored facet normal, we recompute flat normals ourselves
      for (let v = 0; v < 3; v++) {
        const idx = (f*3+v) * 3;
        positions[idx]   = reader.getFloat32(offset, true);
        positions[idx+1] = reader.getFloat32(offset + 4, true);
        positions[idx+2] = reader.getFloat32(offset + 8, true);
        offset += 12;
      }
      offset += 2; // attribute byte count
    }
  } else {
    const text = new TextDecoder('utf-8').decode(buffer);
    const list = [];
    const re = /vertex\s+([\-+0-9.eE]+)\s+([\-+0-9.eE]+)\s+([\-+0-9.eE]+)/g;
    let m;
    let vertCount = 0;
    while ((m = re.exec(text)) !== null) {
      list.push(parseFloat(m[1]), parseFloat(m[2]), parseFloat(m[3]));
      vertCount++;
      if (opts.maxTriangles && (vertCount % 3 === 0) && (vertCount / 3) > opts.maxTriangles) {
        throw new MeshTooComplexError('ASCII STL exceeds the ' + opts.maxTriangles.toLocaleString() + ' triangle limit.');
      }
    }
    if (list.length === 0) throw new Error('No vertex data found.');
    positions = new Float32Array(list);
  }

  centerInPlace(positions);
  return { positions: positions, normals: opts.skipNormals ? null : computeFlatNormals(positions) };
}

function parseOBJ(text, opts) {
  opts = opts || {};
  const vertices = [];
  const normalsIn = [];
  const positionsOut = [];
  const normalsOut = [];
  let triangleCount = 0;
  const maxTri = opts.maxTriangles || 0;
  // A legitimate closed mesh has roughly as many vertices as faces (Euler's
  // formula), never wildly more — this bound is deliberately generous, just
  // enough to catch a genuinely pathological/corrupt file, not a normal
  // dense one. It matters independently of the face-triangle cap below,
  // since a file could in principle have huge vertex data with few faces.
  const maxVertLines = maxTri ? maxTri * 4 : 0;
  // No legitimate OBJ face has anywhere near this many corners — a face
  // line this long almost certainly means corrupt or non-mesh data.
  const MAX_FACE_VERTS = 5000;

  function pushVert(vi, ni) {
    const vidx = (vi - 1) * 3;
    positionsOut.push(vertices[vidx] || 0, vertices[vidx+1] || 0, vertices[vidx+2] || 0);
    if (ni) {
      const nidx = (ni - 1) * 3;
      normalsOut.push(normalsIn[nidx] || 0, normalsIn[nidx+1] || 0, normalsIn[nidx+2] || 0);
    }
  }

  // Walk the text line-by-line via indexOf/slice instead of text.split(),
  // which would eagerly materialize an array of every line in the file —
  // for a large OBJ that alone can be a large enough allocation to crash
  // before this loop (and its safety caps) ever gets to run.
  const len = text.length;
  let pos = 0;
  while (pos < len) {
    let nl = text.indexOf('\n', pos);
    const end = (nl === -1) ? len : nl;
    let line = text.slice(pos, end);
    pos = end + 1;
    if (line.length && line.charCodeAt(line.length - 1) === 13) line = line.slice(0, -1); // trailing \r (CRLF)
    line = line.trim();
    if (!line || line.charAt(0) === '#') continue;

    const parts = line.split(/\s+/);
    const tag = parts[0];
    if (tag === 'v') {
      vertices.push(parseFloat(parts[1]), parseFloat(parts[2]), parseFloat(parts[3]));
      if (maxVertLines && (vertices.length / 3) > maxVertLines) {
        throw new MeshTooComplexError('OBJ has more than ' + maxVertLines.toLocaleString() + ' vertices.');
      }
    } else if (tag === 'vn') {
      normalsIn.push(parseFloat(parts[1]), parseFloat(parts[2]), parseFloat(parts[3]));
    } else if (tag === 'f') {
      const faceVertCount = parts.length - 1;
      if (faceVertCount > MAX_FACE_VERTS) {
        throw new MeshTooComplexError('OBJ contains a face with ' + faceVertCount.toLocaleString() + ' vertices — that looks like corrupt data rather than a real face.');
      }
      const faceVerts = [];
      for (let j = 1; j < parts.length; j++) {
        const seg = parts[j].split('/');
        let vi = parseInt(seg[0], 10);
        if (vi < 0) vi = (vertices.length / 3) + vi + 1;
        let ni = (seg.length > 2 && seg[2]) ? parseInt(seg[2], 10) : null;
        if (ni && ni < 0) ni = (normalsIn.length / 3) + ni + 1;
        faceVerts.push({ vi: vi, ni: ni });
      }
      for (let k = 1; k < faceVerts.length - 1; k++) {
        pushVert(faceVerts[0].vi, faceVerts[0].ni);
        pushVert(faceVerts[k].vi, faceVerts[k].ni);
        pushVert(faceVerts[k+1].vi, faceVerts[k+1].ni);
        triangleCount++;
        if (maxTri && triangleCount > maxTri) {
          throw new MeshTooComplexError('OBJ exceeds the ' + maxTri.toLocaleString() + ' triangle limit.');
        }
      }
    }
  }

  if (positionsOut.length === 0) throw new Error('No face/vertex data found.');
  const positions = new Float32Array(positionsOut);
  centerInPlace(positions);
  let normals = null;
  if (!opts.skipNormals) {
    normals = (normalsOut.length === positionsOut.length)
      ? new Float32Array(normalsOut)
      : computeFlatNormals(positions);
  }
  return { positions: positions, normals: normals };
}

function boundsOf(positions) {
  const min = [Infinity, Infinity, Infinity];
  const max = [-Infinity, -Infinity, -Infinity];
  for (let i = 0; i < positions.length; i += 3) {
    for (let a = 0; a < 3; a++) {
      const val = positions[i + a];
      if (val < min[a]) min[a] = val;
      if (val > max[a]) max[a] = val;
    }
  }
  return { min: min, max: max };
}

function centerInPlace(positions) {
  const b = boundsOf(positions);
  const cx = (b.min[0] + b.max[0]) / 2;
  const cy = (b.min[1] + b.max[1]) / 2;
  const cz = (b.min[2] + b.max[2]) / 2;
  for (let i = 0; i < positions.length; i += 3) {
    positions[i] -= cx; positions[i+1] -= cy; positions[i+2] -= cz;
  }
}

/* ================= WebGL shaders ================= */

const VERT_SRC = `
  attribute vec3 aPosition;
  attribute vec3 aNormal;
  uniform mat4 uMVP;
  uniform mat3 uNormalMatrix;
  varying vec3 vNormal;
  void main() {
    gl_Position = uMVP * vec4(aPosition, 1.0);
    vNormal = normalize(uNormalMatrix * aNormal);
  }
`;

const FRAG_SRC = `
  precision mediump float;
  varying vec3 vNormal;
  uniform vec3 uColor;
  void main() {
    vec3 n = normalize(vNormal);
    float key = max(dot(n, vec3(0.0, 0.0, 1.0)), 0.0);
    float fill = max(dot(n, vec3(0.35, 0.5, -0.4)), 0.0) * 0.2;
    vec3 color = uColor * (0.32 + key * 0.75 + fill);
    gl_FragColor = vec4(color, 1.0);
  }
`;

const LINE_VERT_SRC = `
  attribute vec3 aPosition;
  uniform mat4 uMVP;
  void main() { gl_Position = uMVP * vec4(aPosition, 1.0); }
`;

const LINE_FRAG_SRC = `
  precision mediump float;
  uniform vec3 uColor;
  void main() { gl_FragColor = vec4(uColor, 1.0); }
`;

function compileShader(gl, type, src) {
  const s = gl.createShader(type);
  gl.shaderSource(s, src);
  gl.compileShader(s);
  if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) {
    const info = gl.getShaderInfoLog(s);
    gl.deleteShader(s);
    throw new Error('Shader compile error: ' + info);
  }
  return s;
}

function makeProgram(gl, vertSrc, fragSrc) {
  const vs = compileShader(gl, gl.VERTEX_SHADER, vertSrc);
  const fs = compileShader(gl, gl.FRAGMENT_SHADER, fragSrc);
  const p = gl.createProgram();
  gl.attachShader(p, vs);
  gl.attachShader(p, fs);
  gl.linkProgram(p);
  if (!gl.getProgramParameter(p, gl.LINK_STATUS)) {
    const info = gl.getProgramInfoLog(p);
    throw new Error('Program link error: ' + info);
  }
  return p;
}

/* ================= Companion note helpers (shared) ================= */
/* Standalone so both the interactive view and the vault-wide scanner can
   use them without needing an open view. */

function getCompanionNotePath(settings, file) {
  const raw = (settings.notesFolder || '').trim().replace(/^\/+|\/+$/g, '');
  const folder = raw || (file.parent ? file.parent.path : '');
  return (folder ? folder + '/' : '') + file.name + '.md';
}

async function ensureFolder(app, path) {
  if (!path) return;
  const parts = path.split('/').filter(Boolean);
  let cur = '';
  for (const part of parts) {
    cur = cur ? cur + '/' + part : part;
    if (!app.vault.getAbstractFileByPath(cur)) {
      try { await app.vault.createFolder(cur); } catch (e) { /* created concurrently — fine */ }
    }
  }
}

function buildNoteTemplate(file, geo) {
  let verts = '""', faces = '""', dimX = '""', dimY = '""', dimZ = '""';
  if (geo) {
    const b = boundsOf(geo.positions);
    verts = Math.round(geo.positions.length / 3);
    faces = Math.round(verts / 3);
    dimX = (b.max[0]-b.min[0]).toFixed(3);
    dimY = (b.max[1]-b.min[1]).toFixed(3);
    dimZ = (b.max[2]-b.min[2]).toFixed(3);
  }
  const sizeKb = (file.stat.size / 1024).toFixed(1);
  const format = file.extension.toUpperCase();
  const today = new Date().toISOString().slice(0, 10);
  const linkPath = file.path;

  // Computed fields come from the mesh geometry itself. The rest are
  // blank/placeholder — fill in whatever's useful for your own cataloguing
  // and Bases filters (kit, categories, status, scale, material, tags...).
  return [
    '---',
    'model: "[[' + linkPath + ']]"',
    'format: ' + format,
    'vertex_count: ' + verts,
    'face_count: ' + faces,
    'dim_x: ' + dimX,
    'dim_y: ' + dimY,
    'dim_z: ' + dimZ,
    'file_size_kb: ' + sizeKb,
    'date_added: ' + today,
    'kit: ""',
    'categories: []',
    'status: unbuilt',
    'scale: ""',
    'material: ""',
    'source: ""',
    'tags:',
    '  - mesh' + (geo ? '' : '\n  - too-large-to-scan'),
    'related_models: []',
    'notes: ""',
    '---',
    '',
    '# ' + file.basename,
    '',
    'Model: [[' + linkPath + ']]',
    geo ? '' : '\n> This file was too large or too complex to parse automatically during the vault scan. Open it in the viewer to try again, or raise the size/triangle limits in Settings → Mesh Scope.',
    ''
  ].join('\n');
}

/* Creates a companion note for `file` if one doesn't already exist.
   `geo` should already be parsed (positions only — normals not needed).
   Pass geo=null for a stub note (e.g. a file too large to parse safely). */
async function ensureCompanionNoteFor(app, settings, file, geo, opts) {
  opts = opts || {};
  const notePath = getCompanionNotePath(settings, file);
  let noteFile = app.vault.getAbstractFileByPath(notePath);

  if (!noteFile) {
    const folder = notePath.substring(0, notePath.lastIndexOf('/'));
    await ensureFolder(app, folder);
    try {
      const content = buildNoteTemplate(file, geo);
      noteFile = await app.vault.create(notePath, content);
      if (opts.notify) new Notice('Created note: ' + notePath);
    } catch (e) {
      if (opts.notify) new Notice('Could not create note: ' + e.message);
      return null;
    }
  } else if (opts.notify) {
    new Notice('Note already exists: ' + notePath);
  }
  return noteFile;
}

/* If the companion note for `file` exists and was created as a stub
   (too large to parse during a vault scan), fill in real stats now that
   we have full geometry — e.g. because the user opened it in the viewer,
   which always does a full parse regardless of the scan's size limit. */
async function upgradeStubNoteIfNeeded(app, settings, file, geo) {
  const notePath = getCompanionNotePath(settings, file);
  const noteFile = app.vault.getAbstractFileByPath(notePath);
  if (!noteFile || !geo) return false;

  const cache = app.metadataCache.getFileCache(noteFile);
  const tags = cache && cache.frontmatter && cache.frontmatter.tags;
  const isStub = Array.isArray(tags) ? tags.includes('too-large-to-scan') : tags === 'too-large-to-scan';
  if (!isStub) return false;

  const b = boundsOf(geo.positions);
  const verts = Math.round(geo.positions.length / 3);
  const faces = Math.round(verts / 3);
  const dimX = Number((b.max[0]-b.min[0]).toFixed(3));
  const dimY = Number((b.max[1]-b.min[1]).toFixed(3));
  const dimZ = Number((b.max[2]-b.min[2]).toFixed(3));

  await app.fileManager.processFrontMatter(noteFile, (fm) => {
    fm.vertex_count = verts;
    fm.face_count = faces;
    fm.dim_x = dimX;
    fm.dim_y = dimY;
    fm.dim_z = dimZ;
    if (Array.isArray(fm.tags)) {
      fm.tags = fm.tags.filter((t) => t !== 'too-large-to-scan');
    }
  });
  new Notice('Mesh Scope: filled in stats for ' + file.name);
  return true;
}

/* Parses a mesh file from the vault without needing it open in a view.
   Skips normal computation since only counts/dimensions are needed here. */
async function parseMeshFileForMetadata(app, file, settings) {
  const ext = file.extension.toLowerCase();
  const opts = { skipNormals: true, maxTriangles: settings.maxTriangleCount };
  if (ext === 'stl') {
    const buf = await app.vault.readBinary(file);
    return parseSTL(buf, opts);
  } else {
    const text = await app.vault.read(file);
    return parseOBJ(text, opts);
  }
}

/* Scans the whole vault for .stl/.obj files and creates a companion note
   for any that don't already have one. Shows progress via a persistent
   Notice, and a summary at the end. */
function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function scanVaultForMeshes(app, settings, extensions) {
  extensions = extensions || ['stl', 'obj'];
  const label = extensions.length === 1 ? '.' + extensions[0] : '.stl/.obj';
  const files = app.vault.getFiles().filter((f) => extensions.includes(f.extension));
  if (files.length === 0) {
    new Notice('Mesh Scope: no ' + label + ' files found in this vault.');
    return;
  }

  const progress = new Notice('Mesh Scope: scanning 0 / ' + files.length + ' (' + label + ')…', 0);
  let created = 0, skipped = 0, failed = 0, tooLarge = 0;
  const maxBytes = Math.max(1, settings.maxScanFileSizeMB || 200) * 1024 * 1024;

  // A tight loop that reads+parses thousands of files back-to-back gives
  // Obsidian's renderer (file-created events, metadata cache, GC) no room
  // to keep up, and at scale that's what actually crashes the app rather
  // than any single file being too big. Yielding briefly between files —
  // and a longer breather every batch — keeps memory from piling up.
  const BATCH_SIZE = 25;
  const PER_FILE_YIELD_MS = 0;
  const BATCH_PAUSE_MS = 120;

  try {
    for (let i = 0; i < files.length; i++) {
      const file = files[i];
      if (i % 3 === 0 || i === files.length - 1) {
        progress.setMessage('Mesh Scope: scanning ' + (i + 1) + ' / ' + files.length + '…\n' + file.name);
      }

      const notePath = getCompanionNotePath(settings, file);
      if (app.vault.getAbstractFileByPath(notePath)) {
        skipped++;
      } else if (file.stat.size > maxBytes) {
        // Skip the full parse for unusually large files — a stub note is
        // safer than risking a large single allocation mid-scan.
        try {
          const result = await ensureCompanionNoteFor(app, settings, file, null, {});
          if (result) { created++; tooLarge++; } else failed++;
        } catch (e) {
          failed++;
          console.error('Mesh Scope: failed to create stub note for', file.path, e);
        }
      } else {
        try {
          const geo = await parseMeshFileForMetadata(app, file, settings);
          const result = await ensureCompanionNoteFor(app, settings, file, geo, {});
          if (result) created++; else failed++;
        } catch (e) {
          if (e instanceof MeshTooComplexError) {
            try {
              const result = await ensureCompanionNoteFor(app, settings, file, null, {});
              if (result) { created++; tooLarge++; } else failed++;
            } catch (e2) {
              failed++;
              console.error('Mesh Scope: failed to create stub note for', file.path, e2);
            }
          } else {
            failed++;
            console.error('Mesh Scope: failed to process', file.path, e);
          }
        }
      }

      await sleep(PER_FILE_YIELD_MS);
      if ((i + 1) % BATCH_SIZE === 0) {
        await sleep(BATCH_PAUSE_MS);
      }
    }
  } finally {
    progress.hide();
  }

  new Notice(
    'Mesh Scope ' + label + ' scan complete: ' + created + ' notes created' +
    (tooLarge > 0 ? ' (' + tooLarge + ' as stubs — too large to parse)' : '') + ', ' +
    skipped + ' already existed, ' + failed + ' failed.' +
    (failed > 0 ? ' (see console for details)' : ''),
    8000
  );
}

/* ================= Mesh view ================= */

class MeshView extends FileView {
  constructor(leaf, plugin) {
    super(leaf);
    this.plugin = plugin;
    this.gl = null;
    this.canvas = null;
    this.raf = null;
    this.resizeObs = null;
    this.state = { wireframe: false, grid: false, autoRotate: false, lightBg: false, statsOn: false };
    this.cam = { target: [0, 0, 0], radius: 5, theta: 0.9, phi: 1.05, fitRadius: 5 };
    this.geo = null;
    this.buffers = null;
    this.edgeBuffer = null;
    this.edgeCount = 0;
    this.gridBuffer = null;
    this.gridVerts = 0;
    this.dragMode = null;
    this.lastX = 0; this.lastY = 0;
    this.pinchStartDist = 0; this.pinchStartRadius = 0;
  }

  getViewType() { return VIEW_TYPE; }
  getDisplayText() { return this.file ? this.file.basename : 'Mesh Scope'; }
  getIcon() { return 'box'; }
  canAcceptExtension(extension) { return extension === 'stl' || extension === 'obj'; }

  async onLoadFile(file) {
    this.buildUI();
    await this.loadMesh(file);
  }

  async onUnloadFile() {
    this.teardown();
  }

  onResize() {
    this.fitCanvas();
    this.render();
  }

  buildUI() {
    const root = this.contentEl;
    root.empty();
    root.addClass('mesh-scope-root');

    const toolbar = root.createDiv({ cls: 'mesh-scope-toolbar' });
    const mkBtn = (label, key) => {
      const b = toolbar.createEl('button', { text: label, cls: 'mesh-scope-btn' });
      b.toggleClass('is-active', !!this.state[key]);
      b.addEventListener('click', () => {
        this.state[key] = !this.state[key];
        b.toggleClass('is-active', this.state[key]);
        if (key === 'autoRotate') this.updateAutoRotateLoop();
        this.render();
      });
      return b;
    };
    mkBtn('Wireframe', 'wireframe');
    mkBtn('Grid', 'grid');
    mkBtn('Spin', 'autoRotate');
    mkBtn('Light BG', 'lightBg');
    mkBtn('Stats', 'statsOn');
    const recenterBtn = toolbar.createEl('button', { text: 'Recenter', cls: 'mesh-scope-btn' });
    recenterBtn.addEventListener('click', () => { this.resetCamera(); this.render(); });

    this.noteBtn = toolbar.createEl('button', { text: 'Note', cls: 'mesh-scope-btn' });
    this.noteBtn.addEventListener('click', async () => {
      if (!this.file) return;
      if (!this.geo) { new Notice('Still parsing the mesh — try again in a moment.'); return; }
      await this.ensureCompanionNote(this.file, { open: true, notify: true });
      await this.refreshNoteButtonState();
    });

    const stage = root.createDiv({ cls: 'mesh-scope-stage' });
    this.statsEl = stage.createDiv({ cls: 'mesh-scope-stats' });
    this.statsEl.style.display = 'none';
    this.msgEl = stage.createDiv({ cls: 'mesh-scope-message' });

    this.canvas = stage.createEl('canvas', { cls: 'mesh-scope-canvas' });
    this.attachControls(this.canvas);

    this.resizeObs = new ResizeObserver(() => this.onResize());
    this.resizeObs.observe(stage);
    this.stageEl = stage;
  }

  showMessage(text) {
    if (this.msgEl) { this.msgEl.setText(text); this.msgEl.style.display = 'flex'; }
  }
  hideMessage() {
    if (this.msgEl) this.msgEl.style.display = 'none';
  }

  async loadMesh(file) {
    const maxBytes = Math.max(1, this.plugin.settings.maxScanFileSizeMB || 200) * 1024 * 1024;
    if (file.stat.size > maxBytes) {
      this.showMessage(
        file.name + ' is ' + (file.stat.size / (1024*1024)).toFixed(0) + ' MB, over the ' +
        this.plugin.settings.maxScanFileSizeMB + ' MB limit for automatic parsing.\n' +
        'Raise Settings → Mesh Scope → Max file size to auto-parse if your machine can handle it.'
      );
      return;
    }

    this.showMessage('Parsing ' + file.name + ' …');
    let geo;
    try {
      const ext = file.extension.toLowerCase();
      const opts = { maxTriangles: this.plugin.settings.maxTriangleCount };
      if (ext === 'stl') {
        const buf = await this.app.vault.readBinary(file);
        geo = parseSTL(buf, opts);
      } else {
        const text = await this.app.vault.read(file);
        geo = parseOBJ(text, opts);
      }
    } catch (e) {
      if (e instanceof MeshTooComplexError) {
        this.showMessage(
          file.name + ' is too complex to preview safely (' + e.message + ').\n' +
          'Raise the limit in Settings → Mesh Scope → Max triangle count if your machine can handle it.'
        );
      } else {
        this.showMessage('Failed to parse ' + file.name + ': ' + e.message);
      }
      return;
    }
    this.geo = geo;
    this.hideMessage();
    this.initGLIfNeeded();
    this.uploadGeometry();
    this.resetCamera();
    this.updateStats(file.name);
    this.render();

    if (this.plugin.settings.autoCreateNote) {
      const upgraded = await upgradeStubNoteIfNeeded(this.app, this.plugin.settings, file, geo).catch((e) => {
        console.error('Mesh Scope: failed to upgrade stub note for', file.path, e);
        return false;
      });
      if (!upgraded) {
        await this.ensureCompanionNote(file, { open: false, notify: false });
      }
    }
    await this.refreshNoteButtonState();
  }

  initGLIfNeeded() {
    if (this.gl) return;
    const gl = this.canvas.getContext('webgl', { antialias: true, preserveDrawingBuffer: false });
    if (!gl) { this.showMessage('WebGL is not available in this environment.'); return; }
    this.gl = gl;
    gl.enable(gl.DEPTH_TEST);
    gl.enable(gl.CULL_FACE);
    gl.cullFace(gl.BACK);

    this.prog = makeProgram(gl, VERT_SRC, FRAG_SRC);
    this.progAttrib = {
      position: gl.getAttribLocation(this.prog, 'aPosition'),
      normal: gl.getAttribLocation(this.prog, 'aNormal')
    };
    this.progUniform = {
      mvp: gl.getUniformLocation(this.prog, 'uMVP'),
      normalMatrix: gl.getUniformLocation(this.prog, 'uNormalMatrix'),
      color: gl.getUniformLocation(this.prog, 'uColor')
    };

    this.lineProg = makeProgram(gl, LINE_VERT_SRC, LINE_FRAG_SRC);
    this.lineAttrib = { position: gl.getAttribLocation(this.lineProg, 'aPosition') };
    this.lineUniform = {
      mvp: gl.getUniformLocation(this.lineProg, 'uMVP'),
      color: gl.getUniformLocation(this.lineProg, 'uColor')
    };

    this.posBuf = gl.createBuffer();
    this.normBuf = gl.createBuffer();
    this.edgeBuf = gl.createBuffer();
    this.gridBuf = gl.createBuffer();

    this.fitCanvas();
  }

  fitCanvas() {
    if (!this.canvas || !this.gl) return;
    const rect = this.stageEl.getBoundingClientRect();
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const w = Math.max(1, Math.floor(rect.width * dpr));
    const h = Math.max(1, Math.floor(rect.height * dpr));
    if (this.canvas.width !== w || this.canvas.height !== h) {
      this.canvas.width = w;
      this.canvas.height = h;
      this.canvas.style.width = rect.width + 'px';
      this.canvas.style.height = rect.height + 'px';
      this.gl.viewport(0, 0, w, h);
    }
  }

  uploadGeometry() {
    const gl = this.gl;
    if (!gl || !this.geo) return;
    gl.bindBuffer(gl.ARRAY_BUFFER, this.posBuf);
    gl.bufferData(gl.ARRAY_BUFFER, this.geo.positions, gl.STATIC_DRAW);
    gl.bindBuffer(gl.ARRAY_BUFFER, this.normBuf);
    gl.bufferData(gl.ARRAY_BUFFER, this.geo.normals, gl.STATIC_DRAW);
    this.vertCount = this.geo.positions.length / 3;
    this.buildEdgeBuffer();
    this.buildGrid();
  }

  buildEdgeBuffer() {
    const gl = this.gl;
    const pos = this.geo.positions;
    const edges = [];
    for (let i = 0; i < pos.length; i += 9) {
      for (let e = 0; e < 3; e++) {
        const a = i + e * 3;
        const b = i + ((e + 1) % 3) * 3;
        edges.push(pos[a], pos[a+1], pos[a+2], pos[b], pos[b+1], pos[b+2]);
      }
    }
    const data = new Float32Array(edges);
    gl.bindBuffer(gl.ARRAY_BUFFER, this.edgeBuf);
    gl.bufferData(gl.ARRAY_BUFFER, data, gl.STATIC_DRAW);
    this.edgeVertCount = data.length / 3;
  }

  buildGrid() {
    const gl = this.gl;
    const b = boundsOf(this.geo.positions);
    const size = Math.max(b.max[0]-b.min[0], b.max[1]-b.min[1], b.max[2]-b.min[2]) || 1;
    const half = size * 1.2;
    const divisions = 10;
    const y = b.min[1];
    const verts = [];
    for (let i = 0; i <= divisions; i++) {
      const t = -half + (2 * half * i / divisions);
      verts.push(t, y, -half, t, y, half);
      verts.push(-half, y, t, half, y, t);
    }
    const data = new Float32Array(verts);
    gl.bindBuffer(gl.ARRAY_BUFFER, this.gridBuf);
    gl.bufferData(gl.ARRAY_BUFFER, data, gl.STATIC_DRAW);
    this.gridVertCount = data.length / 3;
  }

  resetCamera() {
    if (!this.geo) return;
    const b = boundsOf(this.geo.positions);
    const size = Math.max(b.max[0]-b.min[0], b.max[1]-b.min[1], b.max[2]-b.min[2]) || 1;
    const fovy = Math.PI / 4;
    const fitDist = (size / 2 / Math.tan(fovy / 2)) * 1.7;
    this.cam.target = [0, 0, 0];
    this.cam.radius = fitDist;
    this.cam.theta = 0.9;
    this.cam.phi = 1.05;
    this.cam.fitRadius = fitDist;
  }

  updateStats(filename) {
    if (!this.geo) return;
    const b = boundsOf(this.geo.positions);
    const verts = this.geo.positions.length / 3;
    const faces = verts / 3;
    this.statsEl.empty();
    const rows = [
      ['FILE', filename],
      ['VERTS', Math.round(verts).toLocaleString()],
      ['FACES', Math.round(faces).toLocaleString()],
      ['X', (b.max[0]-b.min[0]).toFixed(2)],
      ['Y', (b.max[1]-b.min[1]).toFixed(2)],
      ['Z', (b.max[2]-b.min[2]).toFixed(2)]
    ];
    for (const [k, v] of rows) {
      const row = this.statsEl.createDiv({ cls: 'mesh-scope-stats-row' });
      row.createSpan({ text: k, cls: 'mesh-scope-stats-key' });
      row.createSpan({ text: String(v), cls: 'mesh-scope-stats-val' });
    }
    this.statsEl.style.display = this.state.statsOn ? 'block' : 'none';
  }

  /* ---------- Companion metadata note ---------- */

  getCompanionNotePath(file) {
    return getCompanionNotePath(this.plugin.settings, file);
  }

  async ensureCompanionNote(file, opts) {
    opts = opts || {};
    const noteFile = await ensureCompanionNoteFor(this.app, this.plugin.settings, file, this.geo, opts);
    if (opts.open && noteFile) {
      const leaf = this.app.workspace.getLeaf('split', 'vertical');
      await leaf.openFile(noteFile);
    }
    return noteFile;
  }

  async refreshNoteButtonState() {
    if (!this.noteBtn || !this.file) return;
    const notePath = getCompanionNotePath(this.plugin.settings, this.file);
    const exists = !!this.app.vault.getAbstractFileByPath(notePath);
    this.noteBtn.toggleClass('is-active', exists);
    this.noteBtn.setText(exists ? 'Note ✓' : 'Note +');
  }

  eyePosition() {
    const c = this.cam;
    const sinPhi = Math.sin(c.phi);
    return [
      c.target[0] + c.radius * sinPhi * Math.sin(c.theta),
      c.target[1] + c.radius * Math.cos(c.phi),
      c.target[2] + c.radius * sinPhi * Math.cos(c.theta)
    ];
  }

  render() {
    const gl = this.gl;
    if (!gl || !this.geo) return;
    this.fitCanvas();

    gl.clearColor.apply(gl, this.state.lightBg ? [0.93, 0.94, 0.96, 1] : [0.043, 0.051, 0.063, 1]);
    gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);

    const aspect = this.canvas.width / this.canvas.height || 1;
    const proj = mat4Perspective(Math.PI / 4, aspect, Math.max(this.cam.fitRadius / 1000, 0.001), this.cam.fitRadius * 1000 || 1000);
    const eye = this.eyePosition();
    const view = mat4LookAt(eye, this.cam.target, [0, 1, 0]);
    const mvp = mat4Multiply(proj, view);

    if (this.state.grid && this.gridVertCount) {
      gl.useProgram(this.lineProg);
      gl.uniformMatrix4fv(this.lineUniform.mvp, false, mvp);
      gl.uniform3f(this.lineUniform.color, 0.16, 0.36, 0.31);
      gl.bindBuffer(gl.ARRAY_BUFFER, this.gridBuf);
      gl.enableVertexAttribArray(this.lineAttrib.position);
      gl.vertexAttribPointer(this.lineAttrib.position, 3, gl.FLOAT, false, 0, 0);
      gl.drawArrays(gl.LINES, 0, this.gridVertCount);
    }

    if (this.state.wireframe) {
      gl.useProgram(this.lineProg);
      gl.uniformMatrix4fv(this.lineUniform.mvp, false, mvp);
      gl.uniform3f(this.lineUniform.color, 0.35, 0.94, 0.78);
      gl.bindBuffer(gl.ARRAY_BUFFER, this.edgeBuf);
      gl.enableVertexAttribArray(this.lineAttrib.position);
      gl.vertexAttribPointer(this.lineAttrib.position, 3, gl.FLOAT, false, 0, 0);
      gl.drawArrays(gl.LINES, 0, this.edgeVertCount);
    } else {
      gl.useProgram(this.prog);
      gl.uniformMatrix4fv(this.progUniform.mvp, false, mvp);
      gl.uniformMatrix3fv(this.progUniform.normalMatrix, false, normalMat3FromView(view));
      gl.uniform3f(this.progUniform.color, 0.84, 0.86, 0.89);

      gl.bindBuffer(gl.ARRAY_BUFFER, this.posBuf);
      gl.enableVertexAttribArray(this.progAttrib.position);
      gl.vertexAttribPointer(this.progAttrib.position, 3, gl.FLOAT, false, 0, 0);

      gl.bindBuffer(gl.ARRAY_BUFFER, this.normBuf);
      gl.enableVertexAttribArray(this.progAttrib.normal);
      gl.vertexAttribPointer(this.progAttrib.normal, 3, gl.FLOAT, false, 0, 0);

      gl.drawArrays(gl.TRIANGLES, 0, this.vertCount);
    }
  }

  updateAutoRotateLoop() {
    if (this.state.autoRotate && !this.raf) {
      const step = () => {
        this.cam.theta += 0.008;
        this.render();
        this.raf = requestAnimationFrame(step);
      };
      this.raf = requestAnimationFrame(step);
    } else if (!this.state.autoRotate && this.raf) {
      cancelAnimationFrame(this.raf);
      this.raf = null;
    }
  }

  attachControls(canvas) {
    const rotate = (dx, dy) => {
      this.cam.theta -= dx * 0.008;
      this.cam.phi -= dy * 0.008;
      this.cam.phi = Math.max(0.02, Math.min(Math.PI - 0.02, this.cam.phi));
    };
    const pan = (dx, dy) => {
      const eye = this.eyePosition();
      const zAxis = v3norm(v3sub(eye, this.cam.target));
      const xAxis = v3norm(v3cross([0, 1, 0], zAxis));
      const yAxis = v3cross(zAxis, xAxis);
      const factor = this.cam.radius * 0.0015;
      const move = v3add(v3scale(xAxis, -dx * factor), v3scale(yAxis, dy * factor));
      this.cam.target = v3add(this.cam.target, move);
    };
    const zoom = (scale) => {
      this.cam.radius = Math.max(this.cam.fitRadius * 0.02, Math.min(this.cam.fitRadius * 30, this.cam.radius * scale));
    };
    this._rotate = rotate;
    this._pan = pan;

    canvas.addEventListener('mousedown', (e) => {
      this.dragMode = (e.button === 2 || e.button === 1 || e.ctrlKey || e.metaKey) ? 'pan' : 'rotate';
      this.lastX = e.clientX; this.lastY = e.clientY;
      e.preventDefault();
    });

    // buildUI() (and therefore attachControls) runs again every time a new
    // file is loaded into this pane. window listeners are added here and
    // removed in teardown() (called from onUnloadFile) so they never stack.
    this._onWinMouseMove = (e) => {
      if (!this.dragMode) return;
      const dx = e.clientX - this.lastX, dy = e.clientY - this.lastY;
      this.lastX = e.clientX; this.lastY = e.clientY;
      if (this.dragMode === 'rotate') this._rotate(dx, dy); else this._pan(dx, dy);
      this.render();
    };
    this._onWinMouseUp = () => { this.dragMode = null; };
    window.addEventListener('mousemove', this._onWinMouseMove);
    window.addEventListener('mouseup', this._onWinMouseUp);

    canvas.addEventListener('contextmenu', (e) => e.preventDefault());
    canvas.addEventListener('wheel', (e) => {
      e.preventDefault();
      zoom(e.deltaY > 0 ? 1.1 : 0.9);
      this.render();
    }, { passive: false });

    canvas.addEventListener('touchstart', (e) => {
      if (e.touches.length === 1) {
        this.dragMode = 'rotate';
        this.lastX = e.touches[0].clientX; this.lastY = e.touches[0].clientY;
      } else if (e.touches.length === 2) {
        this.dragMode = 'pinch';
        const dx = e.touches[0].clientX - e.touches[1].clientX;
        const dy = e.touches[0].clientY - e.touches[1].clientY;
        this.pinchStartDist = Math.sqrt(dx*dx + dy*dy);
        this.pinchStartRadius = this.cam.radius;
        this.lastX = (e.touches[0].clientX + e.touches[1].clientX) / 2;
        this.lastY = (e.touches[0].clientY + e.touches[1].clientY) / 2;
      }
      e.preventDefault();
    }, { passive: false });

    canvas.addEventListener('touchmove', (e) => {
      e.preventDefault();
      if (this.dragMode === 'rotate' && e.touches.length === 1) {
        const dx = e.touches[0].clientX - this.lastX, dy = e.touches[0].clientY - this.lastY;
        this.lastX = e.touches[0].clientX; this.lastY = e.touches[0].clientY;
        rotate(dx, dy);
      } else if (this.dragMode === 'pinch' && e.touches.length === 2) {
        const dx0 = e.touches[0].clientX - e.touches[1].clientX;
        const dy0 = e.touches[0].clientY - e.touches[1].clientY;
        const dist = Math.sqrt(dx0*dx0 + dy0*dy0);
        this.cam.radius = Math.max(this.cam.fitRadius*0.02, Math.min(this.cam.fitRadius*30, this.pinchStartRadius * (this.pinchStartDist / Math.max(dist, 0.0001))));
        const midX = (e.touches[0].clientX + e.touches[1].clientX) / 2;
        const midY = (e.touches[0].clientY + e.touches[1].clientY) / 2;
        pan(midX - this.lastX, midY - this.lastY);
        this.lastX = midX; this.lastY = midY;
      }
      this.render();
    }, { passive: false });

    canvas.addEventListener('touchend', (e) => {
      if (e.touches.length === 0) this.dragMode = null;
      else if (e.touches.length === 1) {
        this.dragMode = 'rotate';
        this.lastX = e.touches[0].clientX; this.lastY = e.touches[0].clientY;
      }
    });
  }

  teardown() {
    if (this.raf) { cancelAnimationFrame(this.raf); this.raf = null; }
    if (this.resizeObs) { this.resizeObs.disconnect(); this.resizeObs = null; }
    if (this._onWinMouseMove) { window.removeEventListener('mousemove', this._onWinMouseMove); this._onWinMouseMove = null; }
    if (this._onWinMouseUp) { window.removeEventListener('mouseup', this._onWinMouseUp); this._onWinMouseUp = null; }
    if (this.gl) {
      const ext = this.gl.getExtension('WEBGL_lose_context');
      if (ext) ext.loseContext();
      this.gl = null;
    }
    this.geo = null;
  }
}

/* ================= Plugin entry ================= */

/* ================= Settings tab ================= */

class MeshScopeSettingTab extends PluginSettingTab {
  constructor(app, plugin) {
    super(app, plugin);
    this.plugin = plugin;
  }

  display() {
    const { containerEl } = this;
    containerEl.empty();
    containerEl.createEl('h2', { text: 'Mesh Scope' });

    new Setting(containerEl)
      .setName('Auto-create metadata note')
      .setDesc('When you open an STL/OBJ that doesn\'t have a companion note yet, automatically create one with computed stats (vertex/face count, dimensions) plus blank fields for your own tags. Never overwrites an existing note.')
      .addToggle((toggle) => toggle
        .setValue(this.plugin.settings.autoCreateNote)
        .onChange(async (value) => {
          this.plugin.settings.autoCreateNote = value;
          await this.plugin.saveSettings();
        }));

    new Setting(containerEl)
      .setName('Notes folder')
      .setDesc('Where companion notes are created. Leave blank to place each note next to its mesh file.')
      .addText((text) => text
        .setPlaceholder('e.g. Mesh Notes')
        .setValue(this.plugin.settings.notesFolder)
        .onChange(async (value) => {
          this.plugin.settings.notesFolder = value.trim();
          await this.plugin.saveSettings();
        }));

    new Setting(containerEl)
      .setName('Max file size to auto-parse (MB)')
      .setDesc('Files larger than this never get fully read into memory for parsing — during a vault-wide scan they get a stub note instead (filename, size, format only), and opening one directly in the viewer shows a message rather than attempting it. This applies in both places because just reading a huge file into memory can itself be the problem, before any parsing even starts. Raise it if your machine can handle bigger files.')
      .addText((text) => text
        .setPlaceholder('200')
        .setValue(String(this.plugin.settings.maxScanFileSizeMB))
        .onChange(async (value) => {
          const n = parseInt(value, 10);
          this.plugin.settings.maxScanFileSizeMB = (Number.isFinite(n) && n > 0) ? n : DEFAULT_SETTINGS.maxScanFileSizeMB;
          await this.plugin.saveSettings();
        }));

    new Setting(containerEl)
      .setName('Max triangle count')
      .setDesc('A hard safety cap enforced while parsing, in both the scan and the interactive viewer — a mesh over this triangle count is stubbed/rejected before the large final memory allocation happens, rather than risking a crash. Text-based OBJ files can encode a huge triangle count in a fairly small file, so this matters even for files under the size limit above. Raise it if your machine can handle bigger meshes; lower it if you\'re still seeing crashes.')
      .addText((text) => text
        .setPlaceholder('5000000')
        .setValue(String(this.plugin.settings.maxTriangleCount))
        .onChange(async (value) => {
          const n = parseInt(value, 10);
          this.plugin.settings.maxTriangleCount = (Number.isFinite(n) && n > 0) ? n : DEFAULT_SETTINGS.maxTriangleCount;
          await this.plugin.saveSettings();
        }));

    const runScan = async (button, extensions) => {
      if (this.plugin.scanInProgress) {
        new Notice('Mesh Scope: a scan is already running.');
        return;
      }
      this.plugin.scanInProgress = true;
      button.setDisabled(true);
      try {
        await scanVaultForMeshes(this.app, this.plugin.settings, extensions);
      } finally {
        this.plugin.scanInProgress = false;
        button.setDisabled(false);
      }
    };

    new Setting(containerEl)
      .setName('Scan vault — STL only')
      .setDesc('Create companion notes for every .stl file that doesn\'t have one yet. Existing notes are never touched.')
      .addButton((button) => button
        .setButtonText('Scan .stl')
        .setCta()
        .onClick(() => runScan(button, ['stl'])));

    new Setting(containerEl)
      .setName('Scan vault — OBJ only')
      .setDesc('Create companion notes for every .obj file that doesn\'t have one yet. Kept separate from STL scanning so one problem OBJ file can\'t block your STL library.')
      .addButton((button) => button
        .setButtonText('Scan .obj')
        .onClick(() => runScan(button, ['obj'])));

    new Setting(containerEl)
      .setName('Scan vault — both')
      .setDesc('Create companion notes for every .stl and .obj file that doesn\'t have one yet.')
      .addButton((button) => button
        .setButtonText('Scan both')
        .onClick(() => runScan(button, ['stl', 'obj'])));
  }
}

/* ================= Plugin entry ================= */

module.exports = class MeshScopePlugin extends Plugin {
  async onload() {
    await this.loadSettings();
    this.addSettingTab(new MeshScopeSettingTab(this.app, this));
    this.registerView(VIEW_TYPE, (leaf) => new MeshView(leaf, this));
    this.registerExtensions(['stl', 'obj'], VIEW_TYPE);

    const registerScanCommand = (id, name, extensions) => {
      this.addCommand({
        id: id,
        name: name,
        callback: async () => {
          if (this.scanInProgress) {
            new Notice('Mesh Scope: a scan is already running.');
            return;
          }
          this.scanInProgress = true;
          try {
            await scanVaultForMeshes(this.app, this.settings, extensions);
          } finally {
            this.scanInProgress = false;
          }
        }
      });
    };

    registerScanCommand('mesh-scope-scan-stl', 'Scan vault for STL files and create missing notes', ['stl']);
    registerScanCommand('mesh-scope-scan-obj', 'Scan vault for OBJ files and create missing notes', ['obj']);
    registerScanCommand('mesh-scope-scan-vault', 'Scan vault for STL/OBJ files and create missing notes', ['stl', 'obj']);
  }
  onunload() {}

  async loadSettings() {
    this.settings = Object.assign({}, DEFAULT_SETTINGS, await this.loadData());
  }
  async saveSettings() {
    await this.saveData(this.settings);
  }
};
