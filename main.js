'use strict';

const { Plugin, FileView } = require('obsidian');

const VIEW_TYPE = 'mesh-scope-view';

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

function parseSTL(buffer) {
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
    while ((m = re.exec(text)) !== null) list.push(parseFloat(m[1]), parseFloat(m[2]), parseFloat(m[3]));
    if (list.length === 0) throw new Error('No vertex data found.');
    positions = new Float32Array(list);
  }

  centerInPlace(positions);
  return { positions: positions, normals: computeFlatNormals(positions) };
}

function parseOBJ(text) {
  const vertices = [];
  const normalsIn = [];
  const positionsOut = [];
  const normalsOut = [];
  const lines = text.split('\n');

  function pushVert(vi, ni) {
    const vidx = (vi - 1) * 3;
    positionsOut.push(vertices[vidx] || 0, vertices[vidx+1] || 0, vertices[vidx+2] || 0);
    if (ni) {
      const nidx = (ni - 1) * 3;
      normalsOut.push(normalsIn[nidx] || 0, normalsIn[nidx+1] || 0, normalsIn[nidx+2] || 0);
    }
  }

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (!line || line.charAt(0) === '#') continue;
    const parts = line.split(/\s+/);
    const tag = parts[0];
    if (tag === 'v') {
      vertices.push(parseFloat(parts[1]), parseFloat(parts[2]), parseFloat(parts[3]));
    } else if (tag === 'vn') {
      normalsIn.push(parseFloat(parts[1]), parseFloat(parts[2]), parseFloat(parts[3]));
    } else if (tag === 'f') {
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
      }
    }
  }

  if (positionsOut.length === 0) throw new Error('No face/vertex data found.');
  const positions = new Float32Array(positionsOut);
  centerInPlace(positions);
  const normals = (normalsOut.length === positionsOut.length)
    ? new Float32Array(normalsOut)
    : computeFlatNormals(positions);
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

/* ================= Mesh view ================= */

class MeshView extends FileView {
  constructor(leaf) {
    super(leaf);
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
    this.showMessage('Parsing ' + file.name + ' …');
    let geo;
    try {
      const ext = file.extension.toLowerCase();
      if (ext === 'stl') {
        const buf = await this.app.vault.readBinary(file);
        geo = parseSTL(buf);
      } else {
        const text = await this.app.vault.read(file);
        geo = parseOBJ(text);
      }
    } catch (e) {
      this.showMessage('Failed to parse ' + file.name + ': ' + e.message);
      return;
    }
    this.geo = geo;
    this.hideMessage();
    this.initGLIfNeeded();
    this.uploadGeometry();
    this.resetCamera();
    this.updateStats(file.name);
    this.render();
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

module.exports = class MeshScopePlugin extends Plugin {
  async onload() {
    this.registerView(VIEW_TYPE, (leaf) => new MeshView(leaf));
    this.registerExtensions(['stl', 'obj'], VIEW_TYPE);
  }
  onunload() {}
};
