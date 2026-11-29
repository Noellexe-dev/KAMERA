const VERTEX_SHADER = `#version 300 es
in vec2 a_pos;
out vec2 v_uv;
void main() {
  v_uv = a_pos * 0.5 + 0.5;
  gl_Position = vec4(a_pos, 0.0, 1.0);
}`;

const FRAGMENT_SHADER = `#version 300 es
precision highp float;

uniform sampler2D u_tex0;
uniform sampler2D u_tex1;
uniform sampler2D u_tex2;
uniform sampler2D u_tex3;
uniform sampler2D u_tex4;
uniform float u_gain0;
uniform float u_gain1;
uniform float u_gain2;
uniform float u_gain3;
uniform float u_gain4;
uniform int u_count;
uniform float u_sigma;
uniform float u_mirror;
uniform float u_cine;
uniform vec3 u_wb;

in vec2 v_uv;
out vec4 fragColor;

float luminance(vec3 c) {
  return dot(c, vec3(0.2126, 0.7152, 0.0722));
}

vec3 toLinear(vec3 c) {
  return pow(c, vec3(2.2));
}

vec3 toSRGB(vec3 c) {
  return pow(max(c, vec3(0.0)), vec3(1.0 / 2.2));
}

// ACES aplicado a la luminancia: evita el giro de tono que produce
// aplicar la curva por canal (azules y morados artificiales).
float acesScalar(float x) {
  const float a = 2.51;
  const float b = 0.03;
  const float c = 2.43;
  const float d = 0.59;
  const float e = 0.14;
  x = max(x, 0.0);
  return clamp((x * (a * x + b)) / (x * (c * x + d) + e), 0.0, 1.0);
}

vec3 fetch(int i, vec2 uv) {
  if (i == 0) return texture(u_tex0, uv).rgb;
  if (i == 1) return texture(u_tex1, uv).rgb;
  if (i == 2) return texture(u_tex2, uv).rgb;
  if (i == 3) return texture(u_tex3, uv).rgb;
  return texture(u_tex4, uv).rgb;
}

float gainAt(int i) {
  if (i == 0) return u_gain0;
  if (i == 1) return u_gain1;
  if (i == 2) return u_gain2;
  if (i == 3) return u_gain3;
  return u_gain4;
}

void main() {
  vec2 uv = v_uv;
  if (u_mirror > 0.5) uv.x = 1.0 - uv.x;

  vec3 accumulated = vec3(0.0);
  float weightSum = 0.0;

  for (int i = 0; i < 5; i++) {
    if (i >= u_count) break;
    vec3 sampleColor = min(toLinear(fetch(i, uv)) * gainAt(i), vec3(1.0));
    float l = clamp(luminance(sampleColor), 0.0, 1.0);
    float wellExposed = exp(-pow((l - 0.22) / u_sigma, 2.0));
    float weight = wellExposed / (0.12 + l);
    accumulated += sampleColor * weight;
    weightSum += weight;
  }

  vec3 merged = accumulated / max(weightSum, 0.0001);

  vec2 texel = 1.0 / vec2(textureSize(u_tex0, 0));
  vec3 center = toLinear(fetch(0, uv));
  vec3 blur = (
    toLinear(fetch(0, uv + vec2(texel.x, 0.0))) +
    toLinear(fetch(0, uv - vec2(texel.x, 0.0))) +
    toLinear(fetch(0, uv + vec2(0.0, texel.y))) +
    toLinear(fetch(0, uv - vec2(0.0, texel.y)))
  ) * 0.25;

  // Balance de blancos muy suave, estimado en JS sobre tonos medios.
  merged *= u_wb;

  float sharp = u_cine > 0.5 ? 0.18 : 0.12;
  merged = max(merged + (center - blur) * sharp, vec3(0.0));

  // Atmósfera cine: halo apenas perceptible en las zonas iluminadas.
  if (u_cine > 0.5) {
    merged += max(blur - vec3(0.30), vec3(0.0)) * 0.030;
  }

  // Curva de luz sobre la luminancia y reescalado cromático: mantiene
  // el matiz original mientras controla luces y sombras.
  float Y = max(luminance(merged), 0.0001);
  float exposure = u_cine > 0.5 ? 1.02 : 1.10;
  float Yg = acesScalar(Y * exposure);
  if (u_cine > 0.5) {
    float s = 2.0 * Yg - 1.0;
    Yg = clamp(Yg + 0.10 * (Yg - 0.5) * (1.0 - s * s), 0.0, 1.0);
  }

  vec3 graded = merged * (Yg / Y);
  float highlightFade = smoothstep(0.45, 0.95, Yg);
  graded = mix(graded, vec3(Yg), highlightFade * (u_cine > 0.5 ? 0.20 : 0.12));

  float saturation = u_cine > 0.5 ? 0.94 : 0.985;
  float warm = smoothstep(0.0, 0.12, graded.r - graded.b);
  saturation = mix(saturation, saturation - 0.05, warm * 0.5);
  graded = mix(vec3(luminance(graded)), graded, saturation);

  // Tope suave de croma: evita azules y morados duros sin tocar tonos normales.
  float chroma = max(max(graded.r, graded.g), graded.b) - min(min(graded.r, graded.g), graded.b);
  float chromaCap = u_cine > 0.5 ? 0.52 : 0.62;
  if (chroma > chromaCap) {
    graded = mix(vec3(luminance(graded)), graded, chromaCap / chroma);
  }

  float blackPoint = u_cine > 0.5 ? 0.008 : 0.012;
  graded = clamp((graded - blackPoint) / (1.0 - blackPoint), 0.0, 1.0);
  float shadow = pow(1.0 - clamp(luminance(graded), 0.0, 1.0), 3.0);
  graded += vec3(u_cine > 0.5 ? 0.012 : 0.018) * shadow;
  float contrast = u_cine > 0.5 ? 1.02 : 1.01;
  graded = clamp((graded - 0.5) * contrast + 0.5, 0.0, 1.0);

  vec3 srgb = toSRGB(clamp(graded, 0.0, 1.0));

  // Split toning cine: frío en sombras, cálido en luces, casi imperceptible.
  if (u_cine > 0.5) {
    float sl = dot(srgb, vec3(0.299, 0.587, 0.114));
    vec3 tint = vec3(-0.003, 0.001, 0.008) * pow(1.0 - sl, 2.0)
              + vec3(0.008, 0.003, -0.003) * pow(sl, 2.0);
    srgb = clamp(srgb + tint, 0.0, 1.0);
  }

  fragColor = vec4(srgb, 1.0);
}`;

function compileShader(gl, type, source) {
  const shader = gl.createShader(type);
  gl.shaderSource(shader, source);
  gl.compileShader(shader);
  if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
    const message = gl.getShaderInfoLog(shader);
    gl.deleteShader(shader);
    throw new Error(`Error compilando shader: ${message}`);
  }
  return shader;
}

export class HdrFuser {
  constructor() {
    this.canvas = null;
    this.gl = null;
    this.program = null;
    this.uniforms = {};
    this.textures = [];
  }

  init(width, height) {
    this.destroy();
    this.canvas = document.createElement('canvas');
    this.canvas.width = width;
    this.canvas.height = height;
    this.gl = this.canvas.getContext('webgl2', {
      preserveDrawingBuffer: true,
      premultipliedAlpha: false,
      alpha: false
    });
    if (!this.gl) throw new Error('WebGL2 no disponible en este dispositivo');

    const gl = this.gl;
    const vertex = compileShader(gl, gl.VERTEX_SHADER, VERTEX_SHADER);
    const fragment = compileShader(gl, gl.FRAGMENT_SHADER, FRAGMENT_SHADER);
    this.program = gl.createProgram();
    gl.attachShader(this.program, vertex);
    gl.attachShader(this.program, fragment);
    gl.linkProgram(this.program);
    gl.deleteShader(vertex);
    gl.deleteShader(fragment);
    if (!gl.getProgramParameter(this.program, gl.LINK_STATUS)) {
      throw new Error(`Error enlazando programa GL: ${gl.getProgramInfoLog(this.program)}`);
    }

    const buffer = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
    gl.bufferData(
      gl.ARRAY_BUFFER,
      new Float32Array([-1, -1, 1, -1, -1, 1, -1, 1, 1, -1, 1, 1]),
      gl.STATIC_DRAW
    );
    const position = gl.getAttribLocation(this.program, 'a_pos');
    gl.enableVertexAttribArray(position);
    gl.vertexAttribPointer(position, 2, gl.FLOAT, false, 0, 0);

    const names = [
      'u_tex0', 'u_tex1', 'u_tex2', 'u_tex3', 'u_tex4',
      'u_gain0', 'u_gain1', 'u_gain2', 'u_gain3', 'u_gain4',
      'u_count', 'u_sigma', 'u_mirror', 'u_cine', 'u_wb'
    ];
    for (const name of names) this.uniforms[name] = gl.getUniformLocation(this.program, name);

    // Texturas permanentes: se rellenan cada foto sin crear/destruir objetos GL.
    this.textures = [];
    for (let i = 0; i < 5; i++) {
      const texture = gl.createTexture();
      gl.activeTexture(gl.TEXTURE0 + i);
      gl.bindTexture(gl.TEXTURE_2D, texture);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      this.textures.push(texture);
    }
  }

  fuse(frames, gains, { sigma = 0.20, mirror = false, cine = false, wb = [1, 1, 1] } = {}) {
    if (!this.gl || !this.canvas) throw new Error('HdrFuser no inicializado');
    if (frames.length === 0 || frames.length > 5) throw new Error('Se requieren entre 1 y 5 fotogramas');

    const gl = this.gl;
    gl.viewport(0, 0, this.canvas.width, this.canvas.height);
    gl.useProgram(this.program);
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, true);

    for (let i = 0; i < 5; i++) {
      gl.activeTexture(gl.TEXTURE0 + i);
      gl.bindTexture(gl.TEXTURE_2D, this.textures[i]);
      if (i < frames.length) {
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, frames[i]);
      }
      gl.uniform1i(this.uniforms[`u_tex${i}`], i);
      gl.uniform1f(this.uniforms[`u_gain${i}`], gains[i] ?? 1);
    }

    gl.uniform1i(this.uniforms.u_count, frames.length);
    gl.uniform1f(this.uniforms.u_sigma, sigma);
    gl.uniform1f(this.uniforms.u_mirror, mirror ? 1 : 0);
    gl.uniform1f(this.uniforms.u_cine, cine ? 1 : 0);
    gl.uniform3f(this.uniforms.u_wb, wb[0] ?? 1, wb[1] ?? 1, wb[2] ?? 1);
    gl.drawArrays(gl.TRIANGLES, 0, 6);
    return this.canvas;
  }

  destroy() {
    if (this.program && this.gl) this.gl.deleteProgram(this.program);
    if (this.gl && this.textures.length) this.gl.deleteTextures(this.textures);
    this.program = null;
    this.gl = null;
    this.canvas = null;
    this.uniforms = {};
    this.textures = [];
  }
}
