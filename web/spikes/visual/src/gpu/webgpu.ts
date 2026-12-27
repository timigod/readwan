import type { Rgb } from '../fixtures/spec.ts';
import { pixelSource } from '../rules/camera.ts';
import { DIM, ENHANCE_STRENGTH, inkCode, type Backend, type Draw } from './types.ts';

const MAX_DRAWS = 16;
const UNIFORM_STRIDE = 256;
const UNIFORM_FLOATS = 12;

const SHADER = /* wgsl */ `
struct Params { dest: vec4f, source: vec4f, ink: f32, enhance: f32, texel: vec2f }
@group(0) @binding(0) var<uniform> p: Params;
@group(1) @binding(0) var image: texture_2d<f32>;
@group(1) @binding(1) var linear: sampler;
struct Corner { @builtin(position) position: vec4f, @location(0) uv: vec2f }

@vertex fn vertex(@builtin(vertex_index) i: u32) -> Corner {
  let c = vec2f(f32(i & 1u), f32(i >> 1u));
  let ndc = p.dest.xy + c * p.dest.zw;
  return Corner(vec4f(ndc.x * 2.0 - 1.0, 1.0 - ndc.y * 2.0, 0.0, 1.0), p.source.xy + c * p.source.zw);
}

@fragment fn fragment(in: Corner) -> @location(0) vec4f {
  var c = textureSampleLevel(image, linear, in.uv, 0.0).rgb;
  if (p.enhance > 0.0) {
    let n = textureSampleLevel(image, linear, in.uv - vec2f(0.0, p.texel.y), 0.0).rgb;
    let s = textureSampleLevel(image, linear, in.uv + vec2f(0.0, p.texel.y), 0.0).rgb;
    let w = textureSampleLevel(image, linear, in.uv - vec2f(p.texel.x, 0.0), 0.0).rgb;
    let e = textureSampleLevel(image, linear, in.uv + vec2f(p.texel.x, 0.0), 0.0).rgb;
    let lo = min(c, min(min(n, s), min(w, e)));
    let hi = max(c, max(max(n, s), max(w, e)));
    c = clamp(c + (c - (n + s + w + e) * 0.25) * p.enhance, lo, hi);
  }
  if (p.ink == 1.0) { c = 1.0 - c; }
  if (p.ink == 2.0) { c = c * ${DIM}; }
  return vec4f(c, 1.0);
}`;

export interface GpuImage {
  texture: GPUTexture;
  group: GPUBindGroup;
}

/** Some drivers offer a device that cannot take images. Find out now, while there is still a fallback. */
async function checkImageCopy(device: GPUDevice): Promise<void> {
  const bitmap = await createImageBitmap(new ImageData(1, 1));
  const texture = device.createTexture({
    size: [1, 1],
    format: 'rgba8unorm',
    usage: GPUTextureUsage.COPY_DST | GPUTextureUsage.RENDER_ATTACHMENT,
  });
  try {
    device.queue.copyExternalImageToTexture({ source: bitmap }, { texture }, [1, 1]);
  } finally {
    bitmap.close();
    texture.destroy();
  }
}

/** Rejects if the shader does not compile, unlike the synchronous call, which only logs it. */
function makePipeline(device: GPUDevice): Promise<GPURenderPipeline> {
  const module = device.createShaderModule({ code: SHADER });
  const uniforms = device.createBindGroupLayout({
    entries: [
      {
        binding: 0,
        visibility: GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT,
        buffer: { hasDynamicOffset: true, minBindingSize: UNIFORM_FLOATS * 4 },
      },
    ],
  });
  const image = device.createBindGroupLayout({
    entries: [
      { binding: 0, visibility: GPUShaderStage.FRAGMENT, texture: {} },
      { binding: 1, visibility: GPUShaderStage.FRAGMENT, sampler: {} },
    ],
  });
  return device.createRenderPipelineAsync({
    layout: device.createPipelineLayout({ bindGroupLayouts: [uniforms, image] }),
    vertex: { module },
    fragment: { module, targets: [{ format: navigator.gpu.getPreferredCanvasFormat() }] },
    primitive: { topology: 'triangle-strip' },
  });
}

export class WebGpuBackend implements Backend<GpuImage> {
  readonly kind = 'webgpu';
  readonly maxTextureSize: number;
  #canvas: HTMLCanvasElement;
  #device: GPUDevice;
  #context: GPUCanvasContext;
  #pipeline: GPURenderPipeline;
  #uniforms: GPUBuffer;
  #uniformGroup: GPUBindGroup;
  #sampler: GPUSampler;
  #scratch = new Float32Array((MAX_DRAWS * UNIFORM_STRIDE) / 4);

  static async create(canvas: HTMLCanvasElement, forced: boolean, onLost: () => void): Promise<WebGpuBackend | null> {
    const adapter = await navigator.gpu?.requestAdapter({ powerPreference: 'low-power' });
    if (!adapter) return null;
    const software = adapter.info.isFallbackAdapter || adapter.info.architecture === 'swiftshader';
    if (software && !forced) return null;
    const device = await adapter.requestDevice();
    const context = canvas.getContext('webgpu');
    if (!context) {
      device.destroy();
      return null;
    }
    let pipeline: GPURenderPipeline;
    try {
      await checkImageCopy(device);
      pipeline = await makePipeline(device);
    } catch (error) {
      device.destroy();
      throw error;
    }
    device.lost.then(({ reason }) => {
      if (reason !== 'destroyed') onLost();
    });
    return new WebGpuBackend(canvas, device, context, pipeline);
  }

  constructor(canvas: HTMLCanvasElement, device: GPUDevice, context: GPUCanvasContext, pipeline: GPURenderPipeline) {
    this.#canvas = canvas;
    this.#device = device;
    this.#context = context;
    this.maxTextureSize = device.limits.maxTextureDimension2D;
    this.#pipeline = pipeline;
    context.configure({ device, format: navigator.gpu.getPreferredCanvasFormat(), alphaMode: 'opaque' });
    this.#uniforms = device.createBuffer({
      size: MAX_DRAWS * UNIFORM_STRIDE,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
    });
    this.#uniformGroup = device.createBindGroup({
      layout: pipeline.getBindGroupLayout(0),
      entries: [{ binding: 0, resource: { buffer: this.#uniforms, size: UNIFORM_FLOATS * 4 } }],
    });
    this.#sampler = device.createSampler({ minFilter: 'linear', magFilter: 'linear' });
  }

  upload(bitmap: ImageBitmap): GpuImage {
    const size = [bitmap.width, bitmap.height];
    const texture = this.#device.createTexture({
      size,
      format: 'rgba8unorm',
      usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST | GPUTextureUsage.RENDER_ATTACHMENT,
    });
    this.#device.queue.copyExternalImageToTexture({ source: bitmap }, { texture }, size);
    bitmap.close();
    const group = this.#device.createBindGroup({
      layout: this.#pipeline.getBindGroupLayout(1),
      entries: [
        { binding: 0, resource: texture.createView() },
        { binding: 1, resource: this.#sampler },
      ],
    });
    return { texture, group };
  }

  destroy(image: GpuImage): void {
    image.texture.destroy();
  }

  resize(width: number, height: number): void {
    this.#canvas.width = width;
    this.#canvas.height = height;
  }

  draw(draws: Draw<GpuImage>[], [r, g, b]: Rgb, enhance: boolean): void {
    const { width, height } = this.#canvas;
    const list = draws.slice(0, MAX_DRAWS);
    list.forEach(({ image, dest, source, ink }, i) => {
      const { width: imageW, height: imageH } = image.texture;
      const from = pixelSource(source, imageW, imageH, dest.w, dest.h);
      this.#scratch.set(
        [
          dest.x / width,
          dest.y / height,
          dest.w / width,
          dest.h / height,
          from.x / imageW,
          from.y / imageH,
          from.w / imageW,
          from.h / imageH,
          inkCode[ink],
          enhance ? ENHANCE_STRENGTH : 0,
          1 / imageW,
          1 / imageH,
        ],
        (i * UNIFORM_STRIDE) / 4,
      );
    });
    this.#device.queue.writeBuffer(this.#uniforms, 0, this.#scratch, 0, (list.length * UNIFORM_STRIDE) / 4);
    const encoder = this.#device.createCommandEncoder();
    const pass = encoder.beginRenderPass({
      colorAttachments: [
        {
          view: this.#context.getCurrentTexture().createView(),
          loadOp: 'clear',
          storeOp: 'store',
          clearValue: [r / 255, g / 255, b / 255, 1],
        },
      ],
    });
    pass.setPipeline(this.#pipeline);
    list.forEach(({ image }, i) => {
      pass.setBindGroup(0, this.#uniformGroup, [i * UNIFORM_STRIDE]);
      pass.setBindGroup(1, image.group);
      pass.draw(4);
    });
    pass.end();
    this.#device.queue.submit([encoder.finish()]);
  }

  dispose(): void {
    this.#context.unconfigure();
    this.#uniforms.destroy();
    this.#device.destroy();
    this.resize(0, 0);
  }
}
