/**
 * Clean-room WebGL2 2D batched sprite renderer + ping-pong FBO manager.
 *
 * Coordinate space:
 * - Accepts stage coordinates in [-aspect, +aspect] x [-1, +1] (or normalized [-1, 1] x [-1, 1])
 *   directly via a 2D affine projection matrix.
 * - Vertex layout (8 floats per vertex): [x, y, u, v, r, g, b, a].
 * - Single-texture UV slicing eliminates Canvas2D Hold seams & semi-transparent overlap artifacts.
 */

const VERT_SRC = `#version 300 es
precision highp float;
layout(location = 0) in vec2 aPos;
layout(location = 1) in vec2 aUv;
layout(location = 2) in vec4 aColor;
uniform vec2 uScale;
out vec2 vUv;
out vec4 vColor;
void main() {
  gl_Position = vec4(aPos * uScale, 0.0, 1.0);
  vUv = aUv;
  vColor = aColor;
}
`;

const FRAG_SRC = `#version 300 es
precision mediump float;
in vec2 vUv;
in vec4 vColor;
uniform sampler2D uTex;
out vec4 fragColor;
void main() {
  fragColor = texture(uTex, vUv) * vColor;
}
`;

export interface GLTexture {
  tex: WebGLTexture;
  width: number;
  height: number;
}

export interface GLFramebuffer {
  fbo: WebGLFramebuffer;
  tex: WebGLTexture;
  width: number;
  height: number;
}

const MAX_QUADS = 4096;
const FLOATS_PER_VERT = 8;
const VERTS_PER_QUAD = 4;
const INDICES_PER_QUAD = 6;
const VBO_RING_SIZE = 16;

export class GL2Batcher {
  public readonly gl: WebGL2RenderingContext;
  public readonly whiteTex: GLTexture;
  /** Soft-feathered 1x16 GL_LINEAR texture for sub-pixel anti-aliased judge lines (zero MSAA cost!). */
  public readonly lineTex: GLTexture;
  public readonly maxTexSize: number;
  public readonly rendererInfo: string;
  public readonly isSoftwareRenderer: boolean;
  public readonly antialiasEnabled: boolean;
  public lastDrawCalls = 0;

  private readonly program: WebGLProgram;
  private readonly uScaleLoc: WebGLUniformLocation;
  private readonly uTexLoc: WebGLUniformLocation;
  private readonly vaos: WebGLVertexArrayObject[] = [];
  private readonly vbos: WebGLBuffer[] = [];
  private readonly ebo: WebGLBuffer;
  private ringIndex = 0;
  private frameDrawCalls = 0;
  private readonly vertData = new Float32Array(MAX_QUADS * VERTS_PER_QUAD * FLOATS_PER_VERT);

  private quadCount = 0;
  private currentTex: WebGLTexture | null = null;
  private scaleX = 1;
  private scaleY = 1;

  // Ping-pong FBOs for post-processing
  private fboA: GLFramebuffer | null = null;
  private fboB: GLFramebuffer | null = null;

  constructor(canvas: HTMLCanvasElement, antialias = true) {
    const gl = canvas.getContext('webgl2', {
      alpha: false,
      antialias,
      depth: false,
      stencil: false,
      preserveDrawingBuffer: false,
      powerPreference: 'high-performance',
    });
    if (!gl) {
      throw new Error('WebGL2 is required by phiplay-core but is not available in this browser.');
    }
    this.gl = gl;
    this.antialiasEnabled = Boolean(gl.getContextAttributes()?.antialias);
    this.maxTexSize = Math.min(gl.getParameter(gl.MAX_TEXTURE_SIZE) as number, 6144);

    // Query GPU renderer string for diagnostics & software-renderer detection
    let info = String(gl.getParameter(gl.RENDERER) ?? 'WebGL2');
    const dbg = gl.getExtension('WEBGL_debug_renderer_info');
    if (dbg) {
      const unmasked = gl.getParameter(dbg.UNMASKED_RENDERER_WEBGL);
      if (typeof unmasked === 'string' && unmasked.trim()) {
        info = unmasked.trim();
      }
    }
    this.rendererInfo = info;
    this.isSoftwareRenderer = /swiftshader|llvmpipe|softpipe|software|basic render/i.test(info);

    this.program = this.createProgram(VERT_SRC, FRAG_SRC);
    this.uScaleLoc = gl.getUniformLocation(this.program, 'uScale')!;
    this.uTexLoc = gl.getUniformLocation(this.program, 'uTex')!;

    const indices = new Uint16Array(MAX_QUADS * INDICES_PER_QUAD);
    for (let i = 0; i < MAX_QUADS; i++) {
      const vi = i * 4;
      const ii = i * 6;
      indices[ii] = vi;
      indices[ii + 1] = vi + 1;
      indices[ii + 2] = vi + 2;
      indices[ii + 3] = vi;
      indices[ii + 4] = vi + 2;
      indices[ii + 5] = vi + 3;
    }
    this.ebo = gl.createBuffer()!;
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, this.ebo);
    gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, indices, gl.STATIC_DRAW);

    // 16-slot VBO+VAO ring prevents mid-frame bufferSubData(0) pipeline stalls on mobile TBDR GPUs
    const stride = FLOATS_PER_VERT * 4;
    for (let s = 0; s < VBO_RING_SIZE; s++) {
      const vao = gl.createVertexArray()!;
      gl.bindVertexArray(vao);
      const vbo = gl.createBuffer()!;
      gl.bindBuffer(gl.ARRAY_BUFFER, vbo);
      gl.bufferData(gl.ARRAY_BUFFER, this.vertData.byteLength, gl.STREAM_DRAW);
      gl.enableVertexAttribArray(0);
      gl.vertexAttribPointer(0, 2, gl.FLOAT, false, stride, 0);
      gl.enableVertexAttribArray(1);
      gl.vertexAttribPointer(1, 2, gl.FLOAT, false, stride, 8);
      gl.enableVertexAttribArray(2);
      gl.vertexAttribPointer(2, 4, gl.FLOAT, false, stride, 16);
      gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, this.ebo);
      this.vaos.push(vao);
      this.vbos.push(vbo);
    }
    gl.bindVertexArray(null);

    // 1x1 opaque white pixel texture for solid rectangles & judge lines
    const white = gl.createTexture()!;
    gl.bindTexture(gl.TEXTURE_2D, white);
    gl.texImage2D(
      gl.TEXTURE_2D,
      0,
      gl.RGBA,
      1,
      1,
      0,
      gl.RGBA,
      gl.UNSIGNED_BYTE,
      new Uint8Array([255, 255, 255, 255]),
    );
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
    this.whiteTex = { tex: white, width: 1, height: 1 };

    // 1x16 linear-filtered feathered strip for smooth sub-pixel anti-aliased judge line movement/rotation
    const linePixels = new Uint8Array(16 * 4);
    const lineAlphas = [0, 96, 225, 255, 255, 255, 255, 255, 255, 255, 255, 255, 255, 225, 96, 0];
    for (let i = 0; i < 16; i++) {
      linePixels[i * 4] = 255;
      linePixels[i * 4 + 1] = 255;
      linePixels[i * 4 + 2] = 255;
      linePixels[i * 4 + 3] = lineAlphas[i];
    }
    const lineT = gl.createTexture()!;
    gl.bindTexture(gl.TEXTURE_2D, lineT);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, 1, 16, 0, gl.RGBA, gl.UNSIGNED_BYTE, linePixels);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    this.lineTex = { tex: lineT, width: 1, height: 16 };

    gl.enable(gl.BLEND);
    gl.blendFuncSeparate(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA, gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
  }

  public createProgram(vertSrc: string, fragSrc: string): WebGLProgram {
    const gl = this.gl;
    const vs = this.compileShader(gl.VERTEX_SHADER, vertSrc);
    const fs = this.compileShader(gl.FRAGMENT_SHADER, fragSrc);
    const prog = gl.createProgram()!;
    gl.attachShader(prog, vs);
    gl.attachShader(prog, fs);
    gl.linkProgram(prog);
    gl.deleteShader(vs);
    gl.deleteShader(fs);
    if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) {
      const log = gl.getProgramInfoLog(prog);
      gl.deleteProgram(prog);
      throw new Error(`WebGL2 program link error: ${log}`);
    }
    return prog;
  }

  private compileShader(type: number, src: string): WebGLShader {
    const gl = this.gl;
    const sh = gl.createShader(type)!;
    gl.shaderSource(sh, src);
    gl.compileShader(sh);
    if (!gl.getShaderParameter(sh, gl.COMPILE_STATUS)) {
      const log = gl.getShaderInfoLog(sh);
      gl.deleteShader(sh);
      throw new Error(`WebGL2 shader compile error: ${log}`);
    }
    return sh;
  }

  public createTexture(
    source: TexImageSource,
    options?: { clamp?: boolean; linear?: boolean; flipY?: boolean },
  ): GLTexture {
    const gl = this.gl;
    let uploadSrc: TexImageSource = source;
    const origW = (source as { width?: number; videoWidth?: number }).videoWidth ?? (source as { width: number }).width ?? 1;
    const origH = (source as { height?: number; videoHeight?: number }).videoHeight ?? (source as { height: number }).height ?? 1;

    // Downscale oversized textures (e.g. 9612x3692 stairway.png) safely to maxTexSize for GPU upload,
    // while preserving original logical pixel dimensions (origW, origH) so world-space sizing stays 100% exact!
    if (origW > this.maxTexSize || origH > this.maxTexSize) {
      const ratio = Math.min(this.maxTexSize / origW, this.maxTexSize / origH);
      const nw = Math.max(1, Math.round(origW * ratio));
      const nh = Math.max(1, Math.round(origH * ratio));
      const tmp = document.createElement('canvas');
      tmp.width = nw;
      tmp.height = nh;
      const ctx = tmp.getContext('2d')!;
      ctx.drawImage(source as CanvasImageSource, 0, 0, nw, nh);
      uploadSrc = tmp;
    }

    const tex = gl.createTexture()!;
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, options?.flipY ? 1 : 0);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, uploadSrc);
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, 0);

    const filter = options?.linear === false ? gl.NEAREST : gl.LINEAR;
    const wrap = options?.clamp === false ? gl.REPEAT : gl.CLAMP_TO_EDGE;
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, filter);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, filter);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, wrap);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, wrap);

    return { tex, width: origW, height: origH };
  }

  public updateTexture(glTex: GLTexture, source: TexImageSource): void {
    const gl = this.gl;
    gl.bindTexture(gl.TEXTURE_2D, glTex.tex);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, source);
  }

  public deleteTexture(glTex: GLTexture | null | undefined): void {
    if (!glTex || glTex === this.whiteTex || glTex === this.lineTex) return;
    this.gl.deleteTexture(glTex.tex);
  }

  public ensurePingPong(width: number, height: number): [GLFramebuffer, GLFramebuffer] {
    if (this.fboA && this.fboA.width === width && this.fboA.height === height && this.fboB) {
      return [this.fboA, this.fboB];
    }
    this.deleteFbo(this.fboA);
    this.deleteFbo(this.fboB);
    this.fboA = this.createFbo(width, height);
    this.fboB = this.createFbo(width, height);
    return [this.fboA, this.fboB];
  }

  private createFbo(width: number, height: number): GLFramebuffer {
    const gl = this.gl;
    const tex = gl.createTexture()!;
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, width, height, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);

    const fbo = gl.createFramebuffer()!;
    gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    return { fbo, tex, width, height };
  }

  private deleteFbo(f: GLFramebuffer | null): void {
    if (!f) return;
    this.gl.deleteFramebuffer(f.fbo);
    this.gl.deleteTexture(f.tex);
  }

  public begin(scaleX: number, scaleY: number, fbo: GLFramebuffer | null = null): void {
    const gl = this.gl;
    this.scaleX = scaleX;
    this.scaleY = scaleY;
    this.quadCount = 0;
    this.currentTex = null;
    this.frameDrawCalls = 0;

    if (fbo) {
      gl.bindFramebuffer(gl.FRAMEBUFFER, fbo.fbo);
      gl.viewport(0, 0, fbo.width, fbo.height);
    } else {
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      gl.viewport(0, 0, gl.drawingBufferWidth, gl.drawingBufferHeight);
    }
    gl.useProgram(this.program);
    gl.uniform2f(this.uScaleLoc, this.scaleX, this.scaleY);
    gl.uniform1i(this.uTexLoc, 0);
  }

  /**
   * Push a quad defined by 4 world-space vertices (TL, TR, BR, BL) and UV rect [u0, v0, u1, v1].
   */
  public drawQuadVertices(
    tex: WebGLTexture,
    x0: number,
    y0: number,
    x1: number,
    y1: number,
    x2: number,
    y2: number,
    x3: number,
    y3: number,
    u0: number,
    v0: number,
    u1: number,
    v1: number,
    r: number,
    g: number,
    b: number,
    a: number,
  ): void {
    if (a <= 0.001) return;
    if (this.currentTex !== tex || this.quadCount >= MAX_QUADS) {
      this.flush();
      this.currentTex = tex;
    }

    const d = this.vertData;
    let o = this.quadCount * VERTS_PER_QUAD * FLOATS_PER_VERT;

    // v0 (top-left)
    d[o++] = x0; d[o++] = y0; d[o++] = u0; d[o++] = v0; d[o++] = r; d[o++] = g; d[o++] = b; d[o++] = a;
    // v1 (top-right)
    d[o++] = x1; d[o++] = y1; d[o++] = u1; d[o++] = v0; d[o++] = r; d[o++] = g; d[o++] = b; d[o++] = a;
    // v2 (bottom-right)
    d[o++] = x2; d[o++] = y2; d[o++] = u1; d[o++] = v1; d[o++] = r; d[o++] = g; d[o++] = b; d[o++] = a;
    // v3 (bottom-left)
    d[o++] = x3; d[o++] = y3; d[o++] = u0; d[o++] = v1; d[o++] = r; d[o++] = g; d[o++] = b; d[o++] = a;

    this.quadCount++;
  }

  /**
   * Draw an axis-aligned rectangle in local space transformed by (cx, cy, cos, sin).
   * Local rect: [lx0, lx1] x [ly0 (bottom), ly1 (top)].
   * UV: v0 is top (ly1), v1 is bottom (ly0) (standard top-down image upload).
   */
  public drawTransformedRect(
    tex: WebGLTexture,
    cx: number,
    cy: number,
    cos: number,
    sin: number,
    lx0: number,
    ly0: number,
    lx1: number,
    ly1: number,
    u0 = 0,
    v0 = 0,
    u1 = 1,
    v1 = 1,
    r = 1,
    g = 1,
    b = 1,
    a = 1,
  ): void {
    // TL = (lx0, ly1), TR = (lx1, ly1), BR = (lx1, ly0), BL = (lx0, ly0)
    const x0 = cx + lx0 * cos - ly1 * sin;
    const y0 = cy + lx0 * sin + ly1 * cos;
    const x1 = cx + lx1 * cos - ly1 * sin;
    const y1 = cy + lx1 * sin + ly1 * cos;
    const x2 = cx + lx1 * cos - ly0 * sin;
    const y2 = cy + lx1 * sin + ly0 * cos;
    const x3 = cx + lx0 * cos - ly0 * sin;
    const y3 = cy + lx0 * sin + ly0 * cos;

    this.drawQuadVertices(tex, x0, y0, x1, y1, x2, y2, x3, y3, u0, v0, u1, v1, r, g, b, a);
  }

  public flush(): void {
    if (this.quadCount === 0 || !this.currentTex) return;
    const gl = this.gl;
    const slot = this.ringIndex;
    this.ringIndex = (slot + 1) % VBO_RING_SIZE;
    gl.bindVertexArray(this.vaos[slot]);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, this.currentTex);
    gl.bindBuffer(gl.ARRAY_BUFFER, this.vbos[slot]);
    const floatsUsed = this.quadCount * VERTS_PER_QUAD * FLOATS_PER_VERT;
    gl.bufferSubData(gl.ARRAY_BUFFER, 0, this.vertData.subarray(0, floatsUsed));
    gl.drawElements(gl.TRIANGLES, this.quadCount * INDICES_PER_QUAD, gl.UNSIGNED_SHORT, 0);
    this.quadCount = 0;
    this.frameDrawCalls++;
  }

  public end(): void {
    this.flush();
    this.lastDrawCalls = this.frameDrawCalls;
    this.gl.bindVertexArray(null);
  }

  public destroy(): void {
    const gl = this.gl;
    this.deleteFbo(this.fboA);
    this.deleteFbo(this.fboB);
    gl.deleteTexture(this.whiteTex.tex);
    gl.deleteTexture(this.lineTex.tex);
    for (let i = 0; i < this.vbos.length; i++) {
      gl.deleteBuffer(this.vbos[i]);
      gl.deleteVertexArray(this.vaos[i]);
    }
    gl.deleteBuffer(this.ebo);
    gl.deleteProgram(this.program);
  }
}
