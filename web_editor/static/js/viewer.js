// The viewer: WebGL2. Each visible clip is drawn as a transformed quad (zoom, pan, tilt, rotation, crop, flip, as in
// Resolve's Inspector) through its grade, which arrives as the baked 3D LUT from grade.js and is sampled with exact
// float trilinear interpolation (the same as Resolve's default and ffmpeg's lut3d interp=trilinear). The picture is
// drawn into an offscreen framebuffer, shown on the canvas, and read back small for the scopes.

const VS = `#version 300 es
in vec2 aPos;
uniform vec2 uTl;        // timeline size in pixels
uniform vec2 uSize;      // the clip's displayed size before rotation (source size * scale)
uniform vec2 uMove;      // pan, tilt (tilt up is positive)
uniform float uRot;      // radians, counter-clockwise
out vec2 vUv;
void main() {
  vUv = aPos * 0.5 + 0.5;
  vec2 p = aPos * uSize * 0.5;
  float c = cos(uRot), s = sin(uRot);
  p = vec2(p.x * c - p.y * s, p.x * s + p.y * c) + uMove;
  gl_Position = vec4(p / (uTl * 0.5), 0.0, 1.0);
}`;

const FS = `#version 300 es
precision highp float;
precision highp sampler3D;
uniform sampler2D uSrc;
uniform sampler3D uLut;
uniform int uLutOn;
uniform float uN;
uniform vec2 uSrcSize;
uniform vec4 uCrop;      // left, right, top, bottom in source pixels
uniform vec2 uFlip;
uniform float uOpacity;  // transitions and title fades
uniform vec3 uWipe;      // revealed fraction, direction (0 left, 1 right, 2 up, 3 down), on
in vec2 vUv;
out vec4 o;
vec3 at(ivec3 i) { return texelFetch(uLut, i, 0).rgb; }
vec3 lut(vec3 c) {
  vec3 x = clamp(c, 0.0, 1.0) * (uN - 1.0);
  vec3 i = min(floor(x), vec3(uN - 2.0));
  vec3 f = x - i;
  ivec3 b = ivec3(i);
  vec3 c00 = mix(at(b), at(b + ivec3(1, 0, 0)), f.r);
  vec3 c10 = mix(at(b + ivec3(0, 1, 0)), at(b + ivec3(1, 1, 0)), f.r);
  vec3 c01 = mix(at(b + ivec3(0, 0, 1)), at(b + ivec3(1, 0, 1)), f.r);
  vec3 c11 = mix(at(b + ivec3(0, 1, 1)), at(b + ivec3(1, 1, 1)), f.r);
  return mix(mix(c00, c10, f.g), mix(c01, c11, f.g), f.b);
}
void main() {
  vec2 px = vec2(vUv.x * uSrcSize.x, (1.0 - vUv.y) * uSrcSize.y);
  if (px.x < uCrop.x || px.x > uSrcSize.x - uCrop.y || px.y < uCrop.z || px.y > uSrcSize.y - uCrop.w) discard;
  vec2 suv = vec2(uFlip.x > 0.5 ? 1.0 - vUv.x : vUv.x, uFlip.y > 0.5 ? 1.0 - vUv.y : vUv.y);
  if (uWipe.z > 0.5) {
    float p = uWipe.x;
    bool keep = uWipe.y < 0.5 ? vUv.x < p : uWipe.y < 1.5 ? vUv.x > 1.0 - p : uWipe.y < 2.5 ? vUv.y < p : vUv.y > 1.0 - p;
    if (!keep) discard;
  }
  vec4 t = texture(uSrc, suv);
  vec3 c = t.rgb;
  if (uLutOn == 1) c = lut(c);
  o = vec4(clamp(c, 0.0, 1.0), t.a * uOpacity);
}`;

function compile(gl, type, src) {
  const s = gl.createShader(type);
  gl.shaderSource(s, src);
  gl.compileShader(s);
  if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(s));
  return s;
}

export class Viewer {
  constructor(canvas) {
    this.canvas = canvas;
    const gl = canvas.getContext("webgl2", { antialias: false, alpha: false, preserveDrawingBuffer: false,
      premultipliedAlpha: false });
    if (!gl) throw new Error("This browser has no WebGL2");
    this.gl = gl;
    const p = gl.createProgram();
    gl.attachShader(p, compile(gl, gl.VERTEX_SHADER, VS));
    gl.attachShader(p, compile(gl, gl.FRAGMENT_SHADER, FS));
    gl.linkProgram(p);
    if (!gl.getProgramParameter(p, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(p));
    this.prog = p;
    this.u = {};
    for (const n of ["uTl", "uSize", "uMove", "uRot", "uSrc", "uLut", "uLutOn", "uN", "uSrcSize", "uCrop", "uFlip", "uOpacity", "uWipe"])
      this.u[n] = gl.getUniformLocation(p, n);
    const buf = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, buf);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW);
    this.vao = gl.createVertexArray();
    gl.bindVertexArray(this.vao);
    const loc = gl.getAttribLocation(p, "aPos");
    gl.enableVertexAttribArray(loc);
    gl.vertexAttribPointer(loc, 2, gl.FLOAT, false, 0, 0);
    this.srcTex = new Map();      // element -> texture
    this.lutTex = new Map();      // key -> {ver, tex, size}
    this.W = 1920; this.H = 1080;
    this.fb = null;
    this.scopeFb = null;
    this.emptyLut = this._makeLut({ size: 2, data: new Float32Array(24) });
  }

  setFormat(W, H) {
    this.W = W; this.H = H;
  }

  // canvas size from the space it has, keeping the timeline's aspect
  fit(boxW, boxH, maxPixels = 1920) {
    const a = this.W / this.H;
    let w = boxW, h = boxW / a;
    if (h > boxH) { h = boxH; w = boxH * a; }
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    let pw = Math.round(w * dpr), ph = Math.round(h * dpr);
    const k = Math.min(1, maxPixels / Math.max(pw, ph), this.W / pw);
    pw = Math.max(2, Math.round(pw * k)); ph = Math.max(2, Math.round(ph * k));
    this.canvas.style.width = `${Math.floor(w)}px`;
    this.canvas.style.height = `${Math.floor(h)}px`;
    this.setPixels(pw, ph);
  }

  setPixels(pw, ph) {
    if (this.canvas.width !== pw || this.canvas.height !== ph || !this.fb) {
      this.canvas.width = pw; this.canvas.height = ph;
      this._makeFb(pw, ph);
    }
  }

  _makeFb(w, h) {
    const gl = this.gl;
    if (this.fb) { gl.deleteFramebuffer(this.fb.fb); gl.deleteTexture(this.fb.tex); }
    const tex = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.texStorage2D(gl.TEXTURE_2D, 1, gl.RGBA8, w, h);
    const fb = gl.createFramebuffer();
    gl.bindFramebuffer(gl.FRAMEBUFFER, fb);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0);
    this.fb = { fb, tex, w, h };
  }

  // a solid color (dip to color) as a 2 x 2 canvas
  solid(color) {
    this.solids = this.solids || new Map();
    let c = this.solids.get(color);
    if (!c) {
      c = document.createElement("canvas");
      c.width = c.height = 2;
      const x = c.getContext("2d");
      x.fillStyle = color;
      x.fillRect(0, 0, 2, 2);
      c.complete = true; c.naturalWidth = 2;
      this.solids.set(color, c);
    }
    return c;
  }

  _source(el, isVideo, dynamic = false) {
    const gl = this.gl;
    let t = this.srcTex.get(el);
    if (!t) {
      t = { tex: gl.createTexture(), uploaded: false };
      gl.bindTexture(gl.TEXTURE_2D, t.tex);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      this.srcTex.set(el, t);
    }
    gl.bindTexture(gl.TEXTURE_2D, t.tex);
    // nothing to upload yet: a still that has not loaded, a video with no frame (a black upload would stick)
    const ready = el instanceof HTMLCanvasElement ? el.width > 0 : isVideo ? el.readyState >= 2 : el.complete && el.naturalWidth;
    if (!ready) return t.uploaded ? t.tex : null;
    if (isVideo || dynamic || !t.uploaded) {
      gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, true);
      gl.pixelStorei(gl.UNPACK_COLORSPACE_CONVERSION_WEBGL, gl.NONE);
      gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
      try {
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, el);
        t.uploaded = true;
      } catch (e) {
        return null;
      }
    }
    return t.tex;
  }

  _makeLut(lut) {
    const gl = this.gl;
    const tex = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_3D, tex);
    gl.texParameteri(gl.TEXTURE_3D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_3D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
    gl.texImage3D(gl.TEXTURE_3D, 0, gl.RGB32F, lut.size, lut.size, lut.size, 0, gl.RGB, gl.FLOAT, lut.data);
    return { tex, size: lut.size };
  }

  lutFor(key, ver, lut) {
    const have = this.lutTex.get(key);
    if (have && have.ver === ver) return have;
    if (have) this.gl.deleteTexture(have.tex);
    const t = { ...this._makeLut(lut), ver };
    this.lutTex.set(key, t);
    return t;
  }

  dropLut(key) {
    const have = this.lutTex.get(key);
    if (have) { this.gl.deleteTexture(have.tex); this.lutTex.delete(key); }
  }

  // layers: [{el, isVideo, w, h, transform, lutKey, lutVer, lut (or null), fit}] bottom first
  draw(layers, fitMode = "fit") {
    const gl = this.gl;
    const fb = this.fb;
    if (!fb) return;
    gl.bindFramebuffer(gl.FRAMEBUFFER, fb.fb);
    gl.viewport(0, 0, fb.w, fb.h);
    gl.clearColor(0, 0, 0, 1);
    gl.clear(gl.COLOR_BUFFER_BIT);
    gl.useProgram(this.prog);
    gl.bindVertexArray(this.vao);
    gl.uniform2f(this.u.uTl, this.W, this.H);
    gl.enable(gl.BLEND);
    gl.blendFuncSeparate(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA, gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
    for (const L of layers) {
      if (!L.el || (L.opacity ?? 1) <= 0) continue;
      const tex = this._source(L.el, L.isVideo, L.dynamic);
      if (!tex) continue;
      const t = L.transform;
      const base = fitMode === "fill" ? Math.max(this.W / L.w, this.H / L.h) : Math.min(this.W / L.w, this.H / L.h);
      const s = base * t.zoom;
      gl.uniform2f(this.u.uSize, L.w * s, L.h * s);
      gl.uniform2f(this.u.uMove, t.pan, t.tilt);
      gl.uniform1f(this.u.uRot, (t.rotation * Math.PI) / 180);
      gl.uniform2f(this.u.uSrcSize, L.w, L.h);
      gl.uniform4f(this.u.uCrop, t.cropLeft, t.cropRight, t.cropTop, t.cropBottom);
      gl.uniform2f(this.u.uFlip, t.flipX ? 1 : 0, t.flipY ? 1 : 0);
      gl.uniform1f(this.u.uOpacity, L.opacity ?? 1);
      const W = L.wipe;
      gl.uniform3f(this.u.uWipe, W ? W.p : 0, W ? ["left", "right", "up", "down"].indexOf(W.dir) : 0, W ? 1 : 0);
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, tex);
      gl.uniform1i(this.u.uSrc, 0);
      gl.activeTexture(gl.TEXTURE1);
      if (L.lut) {
        const lt = this.lutFor(L.lutKey, L.lutVer, L.lut);
        gl.bindTexture(gl.TEXTURE_3D, lt.tex);
        gl.uniform1i(this.u.uLutOn, 1);
        gl.uniform1f(this.u.uN, lt.size);
      } else {
        gl.bindTexture(gl.TEXTURE_3D, this.emptyLut.tex);
        gl.uniform1i(this.u.uLutOn, 0);
        gl.uniform1f(this.u.uN, 2);
      }
      gl.uniform1i(this.u.uLut, 1);
      gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
    }
    gl.disable(gl.BLEND);
    // show it
    gl.bindFramebuffer(gl.READ_FRAMEBUFFER, fb.fb);
    gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, null);
    gl.blitFramebuffer(0, 0, fb.w, fb.h, 0, 0, this.canvas.width, this.canvas.height, gl.COLOR_BUFFER_BIT, gl.NEAREST);
  }

  // a small copy of the picture, top row first, for the scopes
  readSmall(maxW = 384) {
    const gl = this.gl;
    const fb = this.fb;
    if (!fb) return null;
    const w = Math.min(maxW, fb.w);
    const h = Math.max(1, Math.round((fb.h * w) / fb.w));
    if (!this.scopeFb || this.scopeFb.w !== w || this.scopeFb.h !== h) {
      if (this.scopeFb) { gl.deleteFramebuffer(this.scopeFb.fb); gl.deleteTexture(this.scopeFb.tex); }
      const tex = gl.createTexture();
      gl.bindTexture(gl.TEXTURE_2D, tex);
      gl.texStorage2D(gl.TEXTURE_2D, 1, gl.RGBA8, w, h);
      const f = gl.createFramebuffer();
      gl.bindFramebuffer(gl.FRAMEBUFFER, f);
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0);
      this.scopeFb = { fb: f, tex, w, h, px: new Uint8Array(w * h * 4) };
    }
    gl.bindFramebuffer(gl.READ_FRAMEBUFFER, fb.fb);
    gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, this.scopeFb.fb);
    gl.blitFramebuffer(0, 0, fb.w, fb.h, 0, 0, w, h, gl.COLOR_BUFFER_BIT, gl.LINEAR);
    gl.bindFramebuffer(gl.READ_FRAMEBUFFER, this.scopeFb.fb);
    gl.readPixels(0, 0, w, h, gl.RGBA, gl.UNSIGNED_BYTE, this.scopeFb.px);
    return { w, h, px: this.scopeFb.px, bottomUp: true };
  }

  // the full picture (for the color check), bottom row first
  readFull() {
    const gl = this.gl;
    const fb = this.fb;
    const px = new Uint8Array(fb.w * fb.h * 4);
    gl.bindFramebuffer(gl.READ_FRAMEBUFFER, fb.fb);
    gl.readPixels(0, 0, fb.w, fb.h, gl.RGBA, gl.UNSIGNED_BYTE, px);
    return { w: fb.w, h: fb.h, px };
  }
}
