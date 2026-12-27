import type { Rgb } from '../fixtures/spec.ts';
import { pixelSource } from '../rules/camera.ts';
import { DIM, ENHANCE_STRENGTH, inkCode, type Backend, type Draw } from './types.ts';

const VERTEX = `#version 300 es
uniform vec4 dest;
uniform vec4 source;
out vec2 uv;
void main() {
  vec2 c = vec2(gl_VertexID & 1, gl_VertexID >> 1);
  vec2 ndc = dest.xy + c * dest.zw;
  uv = source.xy + c * source.zw;
  gl_Position = vec4(ndc.x * 2.0 - 1.0, 1.0 - ndc.y * 2.0, 0.0, 1.0);
}`;

const FRAGMENT = `#version 300 es
precision highp float;
uniform sampler2D image;
uniform int ink;
uniform float enhance;
uniform vec2 texel;
in vec2 uv;
out vec4 color;
void main() {
  vec3 c = texture(image, uv).rgb;
  if (enhance > 0.0) {
    vec3 n = texture(image, uv - vec2(0.0, texel.y)).rgb;
    vec3 s = texture(image, uv + vec2(0.0, texel.y)).rgb;
    vec3 w = texture(image, uv - vec2(texel.x, 0.0)).rgb;
    vec3 e = texture(image, uv + vec2(texel.x, 0.0)).rgb;
    vec3 lo = min(c, min(min(n, s), min(w, e)));
    vec3 hi = max(c, max(max(n, s), max(w, e)));
    c = clamp(c + (c - (n + s + w + e) * 0.25) * enhance, lo, hi);
  }
  if (ink == 1) c = 1.0 - c;
  if (ink == 2) c *= ${DIM};
  color = vec4(c, 1.0);
}`;

export interface GlImage {
  texture: WebGLTexture;
  w: number;
  h: number;
}

/** Chromium hands out SwiftShader even when told to fail on slow GPUs. Safari hides the name and is taken at its word. */
function isSoftware(gl: WebGL2RenderingContext): boolean {
  const info = gl.getExtension('WEBGL_debug_renderer_info');
  const name = String(gl.getParameter(info ? info.UNMASKED_RENDERER_WEBGL : gl.RENDERER));
  return /swiftshader|llvmpipe|softpipe|basic render/i.test(name);
}

export class WebGl2Backend implements Backend<GlImage> {
  readonly kind = 'webgl2';
  readonly maxTextureSize: number;
  #canvas: HTMLCanvasElement;
  #gl: WebGL2RenderingContext;
  #program: WebGLProgram;
  #at: Record<'dest' | 'source' | 'ink' | 'enhance' | 'texel', WebGLUniformLocation | null>;
  #onLost: (e: Event) => void;

  static create(canvas: HTMLCanvasElement, forced: boolean, onLost: () => void): WebGl2Backend | null {
    const gl = canvas.getContext('webgl2', {
      alpha: false,
      antialias: false,
      depth: false,
      // A turn or a new size is drawn once, and then nothing moves. Without this WebKit goes on showing
      // the buffer from before that frame, or an empty one after a resize.
      preserveDrawingBuffer: true,
      powerPreference: 'low-power',
      failIfMajorPerformanceCaveat: !forced,
    });
    if (!gl || (!forced && isSoftware(gl))) return null;
    return new WebGl2Backend(canvas, gl, onLost);
  }

  constructor(canvas: HTMLCanvasElement, gl: WebGL2RenderingContext, onLost: () => void) {
    this.#canvas = canvas;
    this.#gl = gl;
    this.maxTextureSize = gl.getParameter(gl.MAX_TEXTURE_SIZE) as number;
    this.#onLost = () => onLost();
    canvas.addEventListener('webglcontextlost', this.#onLost);
    const program = gl.createProgram();
    for (const [type, code] of [
      [gl.VERTEX_SHADER, VERTEX],
      [gl.FRAGMENT_SHADER, FRAGMENT],
    ] as const) {
      const shader = gl.createShader(type) as WebGLShader;
      gl.shaderSource(shader, code);
      gl.compileShader(shader);
      gl.attachShader(program, shader);
      gl.deleteShader(shader);
    }
    gl.linkProgram(program);
    if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
      throw new Error(`Shader did not link: ${gl.getProgramInfoLog(program)}`);
    }
    gl.useProgram(program);
    this.#program = program;
    const at = (name: string) => gl.getUniformLocation(program, name);
    this.#at = { dest: at('dest'), source: at('source'), ink: at('ink'), enhance: at('enhance'), texel: at('texel') };
  }

  upload(bitmap: ImageBitmap): GlImage {
    const gl = this.#gl;
    const texture = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, texture);
    gl.texStorage2D(gl.TEXTURE_2D, 1, gl.RGBA8, bitmap.width, bitmap.height);
    gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, gl.RGBA, gl.UNSIGNED_BYTE, bitmap);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    const image = { texture, w: bitmap.width, h: bitmap.height };
    bitmap.close();
    return image;
  }

  destroy(image: GlImage): void {
    this.#gl.deleteTexture(image.texture);
  }

  resize(width: number, height: number): void {
    this.#canvas.width = width;
    this.#canvas.height = height;
    this.#gl.viewport(0, 0, width, height);
  }

  draw(draws: Draw<GlImage>[], [r, g, b]: Rgb, enhance: boolean): void {
    const gl = this.#gl;
    const at = this.#at;
    const { width, height } = this.#canvas;
    gl.clearColor(r / 255, g / 255, b / 255, 1);
    gl.clear(gl.COLOR_BUFFER_BIT);
    gl.uniform1f(at.enhance, enhance ? ENHANCE_STRENGTH : 0);
    for (const { image, dest, source, ink } of draws) {
      gl.bindTexture(gl.TEXTURE_2D, image.texture);
      gl.uniform4f(at.dest, dest.x / width, dest.y / height, dest.w / width, dest.h / height);
      const from = pixelSource(source, image.w, image.h, dest.w, dest.h);
      gl.uniform4f(at.source, from.x / image.w, from.y / image.h, from.w / image.w, from.h / image.h);
      gl.uniform1i(at.ink, inkCode[ink]);
      gl.uniform2f(at.texel, 1 / image.w, 1 / image.h);
      gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
    }
  }

  dispose(): void {
    this.#canvas.removeEventListener('webglcontextlost', this.#onLost);
    this.#gl.deleteProgram(this.#program);
    this.#gl.getExtension('WEBGL_lose_context')?.loseContext();
    this.resize(0, 0);
  }
}
